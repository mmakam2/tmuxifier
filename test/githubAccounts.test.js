import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGithubAccounts } from '../src/server/githubAccounts.js';
import { createGithubAccountStore } from '../src/server/githubAccountStore.js';
import { createGithubApi, GithubError } from '../src/server/githubApi.js';
import { APP_PERMISSIONS, MAX_ACCOUNTS } from '../src/server/githubRules.js';
import { createSecretBox } from '../src/server/secretBox.js';
import { startFakeGithub } from './helpers/fakeGithub.js';

const pemPair = () => crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
});

const YOU = { id: 1001, login: 'you', type: 'User' };
const ORG = { id: 2002, login: 'your-org', type: 'Organization' };
const HOUR = 60 * 60 * 1000;

let keys;
let orgKeys;
let ecKey; // a private key, and none that can sign RS256
let dir;
let gh;
let apps;
let store;
let api;
let clock;
let disconnected;

beforeAll(() => {
  keys = pemPair();
  orgKeys = pemPair();
  ecKey = crypto.generateKeyPairSync('ec', {
    namedCurve: 'P-256', publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  }).privateKey;
});

const appOf = (publicKey, owner, installations, slug) => ({ publicKey, slug, name: slug, owner, installations });
const installation = (id, owner, repos, suspended = false) => ({
  id, account: { id: owner.id, login: owner.login }, suspended, repos,
});

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-accounts-svc-'));
  apps = {
    123456: appOf(keys.publicKey, YOU, [installation(987654, YOU, [
      { id: 1, full_name: 'you/billing-api', private: true },
      { id: 2, full_name: 'you/shared-protos', private: false },
    ])], 'tmuxifier-you'),
    223456: appOf(orgKeys.publicKey, ORG, [installation(887654, ORG, [
      { id: 3, full_name: 'your-org/site', private: true },
    ])], 'tmuxifier-org'),
  };
  gh = await startFakeGithub({ apps });
  store = createGithubAccountStore({ dataDir: dir, secretBox: createSecretBox('test-cookie'), log: () => {} });
  api = createGithubApi({ baseUrl: gh.url });
  clock = 1_800_000_000_000;
  disconnected = [];
});

afterEach(async () => {
  await gh.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const make = (extra = {}) => createGithubAccounts({ store, api, nowMs: () => clock, ...extra });
const pasteYou = (accounts) => accounts.connectPasted({ appId: '123456', privateKey: keys.privateKey });
const pasteOrg = (accounts) => accounts.connectPasted({ appId: '223456', privateKey: orgKeys.privateKey });
const failure = (promise) => promise.then(() => { throw new Error('expected a failure'); }, (e) => e);
const keyLines = (pem) => pem.split('\n').filter((l) => l && !l.startsWith('-----'));
const installationReads = () => gh.state.log.filter((r) => r.path === '/app/installations').length;

describe('connectPasted', () => {
  test('answers the row list() gives, and no key', async () => {
    const accounts = make();
    const row = await pasteYou(accounts);
    expect(row).toEqual({
      id: expect.any(String), ownerLogin: 'you', ownerType: 'User', appName: 'tmuxifier-you',
      appSlug: 'tmuxifier-you', installed: true, repoCount: 2, ignoredInstallations: 0, error: null,
    });
    expect(await accounts.list()).toEqual([row]);
    expect(await store.get(row.id)).toMatchObject({ appId: '123456', ownerId: 1001, installationId: 987654 });
  });

  test('CRLF line ends and surrounding blank lines connect', async () => {
    const accounts = make();
    const pasted = `\r\n \n  ${keys.privateKey.replace(/\n/g, '\r\n')}\r\n\r\n  `;
    const row = await accounts.connectPasted({ appId: '123456', privateKey: pasted });
    expect(row).toMatchObject({ ownerLogin: 'you', installed: true });
    expect((await accounts.credsFor(row.id)).creds.privateKey).toBe(keys.privateKey.trim());
  });

  test('text that is not a key is refused, nothing stored, no request made', async () => {
    const accounts = make();
    const broken = '-----BEGIN RSA PRIVATE KEY-----\nbm90IGEga2V5\n-----END RSA PRIVATE KEY-----';
    for (const privateKey of ['hello', '', undefined, 42, keys.publicKey, broken, ecKey]) {
      const error = await failure(accounts.connectPasted({ appId: '123456', privateKey }));
      expect(error.message).toBe('not a private key');
    }
    expect(await store.list()).toEqual([]);
    expect(gh.state.requests).toBe(0);
  });

  test('an app id that is not digits is refused before any request', async () => {
    const accounts = make();
    for (const appId of ['', 'abc', '12a', ' 123456', undefined, -1, ['123456']]) {
      await expect(accounts.connectPasted({ appId, privateKey: keys.privateKey })).rejects.toThrow('invalid appId');
    }
    expect(gh.state.requests).toBe(0);
  });

  test('a key GitHub does not know is its refusal, without the key, and nothing stored', async () => {
    const accounts = make();
    const error = await failure(accounts.connectPasted({ appId: '123456', privateKey: orgKeys.privateKey }));
    expect(error).toBeInstanceOf(GithubError);
    for (const line of keyLines(orgKeys.privateKey)) expect(error.message).not.toContain(line);
    expect(await store.list()).toEqual([]);
  });

  test('the same owner is not connected twice', async () => {
    const accounts = make();
    await pasteYou(accounts);
    apps['323456'] = appOf(orgKeys.publicKey, YOU, [], 'second');
    await expect(accounts.connectPasted({ appId: '323456', privateKey: orgKeys.privateKey }))
      .rejects.toThrow('already connected');
  });

  test('the same app is not connected twice, also when its owner has changed', async () => {
    const accounts = make();
    await pasteYou(accounts);
    apps['123456'].owner = ORG;
    await expect(pasteYou(accounts)).rejects.toThrow('already connected');
    expect(await store.list()).toHaveLength(1);
  });

  test('the stored app id is GitHub\'s own, so leading zeros do not pass for another app', async () => {
    const accounts = make();
    apps['0123456'] = apps['123456']; // GitHub reads the digits as a number
    const row = await accounts.connectPasted({ appId: '0123456', privateKey: keys.privateKey });
    expect(await store.get(row.id)).toMatchObject({ appId: '123456' });
    apps['00123456'] = { ...apps['123456'], owner: ORG };
    await expect(accounts.connectPasted({ appId: '00123456', privateKey: keys.privateKey })).rejects.toThrow('already connected');
    expect(await store.list()).toHaveLength(1);
  });

  test('the account limit comes through from the store', async () => {
    const accounts = make();
    await fill(MAX_ACCOUNTS);
    await expect(pasteYou(accounts)).rejects.toThrow('account limit');
  });
});

// Accounts put straight into the store, for the limit.
async function fill(count) {
  for (let i = 0; i < count; i += 1) {
    await store.add({
      appId: String(500000 + i), slug: `app-${i}`, name: `app-${i}`, privateKey: keys.privateKey,
      ownerId: 5000 + i, ownerLogin: `owner-${i}`, ownerType: 'User',
    });
  }
}

describe('installations', () => {
  test('one on another account is ignored and its repos never offered', async () => {
    apps['123456'].installations.unshift(installation(111, ORG, [{ id: 9, full_name: 'your-org/other', private: true }]));
    const accounts = make();
    const row = await pasteYou(accounts);
    expect(row).toMatchObject({ installed: true, repoCount: 2, ignoredInstallations: 1 });
    expect([...await accounts.visible(row.id)]).toEqual([[1, 'you/billing-api'], [2, 'you/shared-protos']]);
    expect((await accounts.repos()).accounts[0].repos.map((r) => r.repoId)).toEqual([1, 2]);
    expect((await accounts.credsFor(row.id)).installationId).toBe(987654);
  });

  test('none on the owner\'s account reads as not installed', async () => {
    apps['123456'].installations = [installation(111, ORG, [{ id: 9, full_name: 'your-org/other', private: true }])];
    const accounts = make();
    const row = await pasteYou(accounts);
    expect(row).toMatchObject({ installed: false, repoCount: null, ignoredInstallations: 1, error: null });
    await expect(accounts.visible(row.id)).rejects.toThrow('app not installed');
    expect(await accounts.credsFor(row.id)).toBeNull();
    expect((await accounts.repos()).accounts).toEqual([
      { accountId: row.id, ownerLogin: 'you', error: null, truncated: false, repos: [] },
    ]);
  });

  test('a suspended installation reads as not installed, and its id is forgotten', async () => {
    const accounts = make();
    const row = await pasteYou(accounts);
    apps['123456'].installations[0].suspended = true;
    accounts.invalidate();
    expect((await accounts.list())[0]).toMatchObject({ installed: false, repoCount: null, error: null });
    await expect(accounts.visible(row.id)).rejects.toThrow('app not installed');
    expect(await accounts.credsFor(row.id)).toBeNull();
  });

  test('visible() of an unknown account is account not connected', async () => {
    await expect(make().visible('nope')).rejects.toThrow('account not connected');
    expect(gh.state.requests).toBe(0);
  });
});

describe('list and repos', () => {
  test('repos() gives each account\'s repos with its owner', async () => {
    const accounts = make();
    const you = await pasteYou(accounts);
    const org = await pasteOrg(accounts);
    expect(await accounts.repos()).toEqual({ accounts: [
      { accountId: you.id, ownerLogin: 'you', error: null, truncated: false, repos: [
        { repoId: 1, fullName: 'you/billing-api', private: true },
        { repoId: 2, fullName: 'you/shared-protos', private: false },
      ] },
      { accountId: org.id, ownerLogin: 'your-org', error: null, truncated: false, repos: [
        { repoId: 3, fullName: 'your-org/site', private: true },
      ] },
    ] });
  });

  test('one account failing does not hide the other', async () => {
    const accounts = make();
    const you = await pasteYou(accounts);
    const org = await pasteOrg(accounts);
    delete apps['123456'];
    accounts.invalidate();

    const [first, second] = await accounts.list();
    expect(first).toMatchObject({
      id: you.id, installed: false, repoCount: null, ignoredInstallations: 0,
      error: 'A JSON web token could not be decoded',
    });
    expect(second).toMatchObject({ id: org.id, installed: true, repoCount: 1, error: null });

    const [a, b] = (await accounts.repos()).accounts;
    expect(a).toEqual({ accountId: you.id, ownerLogin: 'you', error: first.error, truncated: false, repos: [] });
    expect(b.repos).toHaveLength(1);
    await expect(accounts.visible(you.id)).rejects.toBeInstanceOf(GithubError);
    // A failed read is no word about the installation: the saved id stays.
    expect((await accounts.credsFor(you.id)).installationId).toBe(987654);
  });

  test('a refused repo listing leaves the account installed with its error', async () => {
    const accounts = make();
    apps['123456'].permissions = {};
    const row = await pasteYou(accounts);
    expect(row).toMatchObject({
      installed: true, repoCount: null, error: 'The permissions requested are not granted to this installation.',
    });
    // A failed read is not kept: the next call asks again.
    apps['123456'].permissions = APP_PERMISSIONS;
    expect((await accounts.list())[0]).toMatchObject({ repoCount: 2, error: null });
  });

  // The account of an owner whose stored key cannot sign, beside one that works.
  const withBadKey = async (accounts) => {
    const bad = await store.add({
      appId: '323456', slug: 'tmuxifier-old', name: 'tmuxifier-old', privateKey: ecKey,
      ownerId: 3003, ownerLogin: 'old-org', ownerType: 'Organization',
    });
    return { bad, you: await pasteYou(accounts) };
  };

  test('an account whose key cannot sign is a row with its error, hides no other and can be disconnected', async () => {
    const accounts = make();
    const { bad, you } = await withBadKey(accounts);
    expect(await accounts.list()).toEqual([
      {
        id: bad.id, ownerLogin: 'old-org', ownerType: 'Organization', appName: 'tmuxifier-old', appSlug: 'tmuxifier-old',
        installed: false, repoCount: null, ignoredInstallations: 0, error: 'not a private key',
      },
      you,
    ]);
    const [first, second] = (await accounts.repos()).accounts;
    expect(first).toEqual({ accountId: bad.id, ownerLogin: 'old-org', error: 'not a private key', truncated: false, repos: [] });
    expect(second.repos).toHaveLength(2);
    // Shaped like GitHub's refusals, so the routes and the keeper treat it as that account's failure.
    expect(await failure(accounts.visible(bad.id))).toBeInstanceOf(GithubError);
    expect(await accounts.disconnect(bad.id)).toBe(true);
    expect(await accounts.list()).toEqual([you]);
  });

  test('an installation that cannot be saved is that row\'s error, in fixed words', async () => {
    const accounts = make({ store: { ...store, setInstallation: async () => { throw new Error('EROFS: /secret/place'); } } });
    const row = await pasteYou(accounts);
    expect(row).toMatchObject({ installed: true, repoCount: null, error: 'could not save the installation' });
    expect(await accounts.list()).toEqual([row]);
    expect((await accounts.repos()).accounts).toEqual([
      { accountId: row.id, ownerLogin: 'you', error: 'could not save the installation', truncated: false, repos: [] },
    ]);
  });

  test('anything else that fails in one account\'s read is its error, never the thrown words', async () => {
    const accounts = make({ api: { ...api, listInstallations: async (creds) => {
      if (creds.appId === '123456') throw new TypeError(`cannot read ${creds.privateKey}`);
      return api.listInstallations(creds);
    } } });
    await pasteYou(accounts);
    await pasteOrg(accounts);
    expect((await accounts.list()).map((a) => a.error)).toEqual(['the account could not be read', null]);
  });

  test('one read serves list, repos and visible for 60 s', async () => {
    const accounts = make();
    const row = await pasteYou(accounts);
    const after = installationReads();
    await Promise.all([accounts.list(), accounts.repos(), accounts.visible(row.id)]);
    clock += 59_999;
    await accounts.list();
    expect(installationReads()).toBe(after);
    apps['123456'].installations[0].repos.pop();
    clock += 1;
    expect((await accounts.list())[0].repoCount).toBe(1);
    expect(installationReads()).toBe(after + 1);
  });

  test('callers at once share one read', async () => {
    const accounts = make();
    const row = await pasteYou(accounts);
    accounts.invalidate();
    const before = installationReads();
    await Promise.all([accounts.list(), accounts.repos(), accounts.visible(row.id)]);
    expect(installationReads()).toBe(before + 1);
  });

  test('invalidate() makes the next call read again', async () => {
    const accounts = make();
    await pasteYou(accounts);
    apps['123456'].installations[0].repos.pop();
    expect((await accounts.list())[0].repoCount).toBe(2);
    accounts.invalidate();
    expect((await accounts.list())[0].repoCount).toBe(1);
  });
});

describe('credsFor', () => {
  test('gives the key and installation from the store without a request', async () => {
    const row = await pasteYou(make());
    const before = gh.state.requests;
    expect(await make().credsFor(row.id)).toEqual({
      creds: { appId: '123456', privateKey: keys.privateKey.trim() }, installationId: 987654, ownerLogin: 'you',
    });
    expect(gh.state.requests).toBe(before);
  });

  test('is null for an unknown account', async () => {
    expect(await make().credsFor('nope')).toBeNull();
  });
});

describe('identityOf', () => {
  test('gives the app and its installation, asking neither GitHub nor for the key', async () => {
    const row = await pasteYou(make());
    const before = gh.state.requests;
    const asked = [];
    const accounts = make({ store: { ...store, get: (...args) => { asked.push(args); return store.get(...args); } } });
    expect(await accounts.identityOf(row.id)).toEqual({ appId: '123456', installationId: 987654 });
    expect(asked).toEqual([[row.id]]);
    expect(gh.state.requests).toBe(before);
  });

  test('is null for an unknown account and for an app without an installation, as credsFor is', async () => {
    apps['123456'].installations = [];
    const accounts = make();
    const row = await pasteYou(accounts);
    expect(await accounts.identityOf(row.id)).toBeNull();
    expect(await accounts.identityOf('nope')).toBeNull();
  });
});

describe('manifest flow', () => {
  const begin = (accounts, extra = {}) => accounts.beginManifest({
    org: null, origin: 'https://example.com', session: 'session-a', ...extra,
  });
  const issueCode = (code) => gh.state.codes.set(code, { appId: '123456', pem: keys.privateKey });

  test('beginManifest gives the form address, the manifest and a state', async () => {
    const accounts = make();
    const own = await begin(accounts);
    expect(own.state).toMatch(/^tmxgh-[0-9a-f]{48}$/);
    expect(own.action).toBe(`https://github.com/settings/apps/new?state=${own.state}`);
    expect(own.manifest.name).toMatch(/^tmuxifier-[0-9a-f]{6}$/);
    expect(own.manifest).toMatchObject({ public: false, redirect_url: 'https://example.com/' });
    for (const org of [undefined, '']) {
      expect((await begin(accounts, { org })).action).toMatch(/^https:\/\/github\.com\/settings\/apps\/new\?/);
    }
    const org = await begin(accounts, { org: 'your-org' });
    expect(org.action).toBe(`https://github.com/organizations/your-org/settings/apps/new?state=${org.state}`);
    expect(gh.state.requests).toBe(0);
  });

  test('beginManifest refuses a bad organization name, a missing session and a full store', async () => {
    const accounts = make();
    for (const org of ['bad/org', '-x', 7]) {
      await expect(begin(accounts, { org })).rejects.toThrow('invalid organization name');
    }
    for (const session of ['', undefined]) {
      await expect(begin(accounts, { session })).rejects.toThrow('invalid session');
    }
    await fill(MAX_ACCOUNTS);
    await expect(begin(accounts)).rejects.toThrow('account limit');
  });

  test('the state is single use', async () => {
    const accounts = make();
    const { state } = await begin(accounts);
    issueCode('code-1');
    const row = await accounts.finishManifest({ code: 'code-1', state, session: 'session-a' });
    expect(row).toEqual((await accounts.list())[0]);
    expect(row).toMatchObject({ ownerLogin: 'you', installed: true, repoCount: 2 });
    issueCode('code-2');
    await expect(accounts.finishManifest({ code: 'code-2', state, session: 'session-a' })).rejects.toThrow('bad state');
    expect(gh.state.codes.has('code-2')).toBe(true);
  });

  test('two finishes at once exchange one code', async () => {
    const accounts = make();
    const { state } = await begin(accounts);
    issueCode('code-1');
    const results = await Promise.allSettled([1, 2].map(() => accounts.finishManifest({ code: 'code-1', state, session: 'session-a' })));
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(results.find((r) => r.status === 'rejected').reason.message).toBe('bad state');
  });

  test('the state is bound to the session, which keeps it after another one tried', async () => {
    const accounts = make();
    const { state } = await begin(accounts);
    issueCode('code-1');
    await expect(accounts.finishManifest({ code: 'code-1', state, session: 'session-b' })).rejects.toThrow('bad state');
    expect(gh.state.requests).toBe(0);
    await expect(accounts.finishManifest({ code: 'code-1', state, session: 'session-a' })).resolves.toBeTruthy();
  });

  test('the state is gone after an hour', async () => {
    const accounts = make();
    const { state } = await begin(accounts);
    issueCode('code-1');
    clock += HOUR;
    await expect(accounts.finishManifest({ code: 'code-1', state, session: 'session-a' })).rejects.toThrow('bad state');
    await expect(accounts.finishManifest({ code: 'code-1', state: 'unknown', session: 'session-a' })).rejects.toThrow('bad state');
    await expect(accounts.finishManifest({ code: 'code-1', session: 'session-a' })).rejects.toThrow('bad state');
    expect(gh.state.requests).toBe(0);
  });

  test('at most 20 states are pending: the oldest is dropped', async () => {
    let n = 0;
    const accounts = make({ makeState: () => `state-${n += 1}`, makeName: () => 'tmuxifier-test' });
    for (let i = 0; i < 21; i += 1) await begin(accounts);
    issueCode('code-1');
    await expect(accounts.finishManifest({ code: 'code-1', state: 'state-1', session: 'session-a' })).rejects.toThrow('bad state');
    await expect(accounts.finishManifest({ code: 'code-1', state: 'state-2', session: 'session-a' })).resolves.toBeTruthy();
  });

  test('keeps id, slug, key and owner and nothing else of GitHub\'s answer', async () => {
    const accounts = make();
    const { state } = await begin(accounts);
    issueCode('code-1');
    const row = await accounts.finishManifest({ code: 'code-1', state, session: 'session-a' });
    const text = fs.readFileSync(path.join(dir, 'github-accounts.json'), 'utf8');
    for (const word of ['client_id', 'client_secret', 'webhook_secret', 'fake-client-secret', 'fake-webhook-secret', 'Iv1.fake', 'PRIVATE KEY']) {
      expect(text).not.toContain(word);
    }
    expect(Object.keys(JSON.parse(text).accounts[0]).sort()).toEqual([
      'appId', 'createdAt', 'id', 'installationId', 'name', 'ownerId', 'ownerLogin', 'ownerType', 'privateKey', 'slug',
    ]);
    expect(JSON.stringify(row)).not.toContain(keyLines(keys.privateKey)[0]);
  });

  test('a key GitHub sends that cannot sign for the app is refused, and nothing is stored', async () => {
    const accounts = make();
    for (const [i, pem] of ['no key', ecKey, keys.publicKey].entries()) {
      const { state } = await begin(accounts);
      gh.state.codes.set(`code-${i}`, { appId: '123456', pem });
      const error = await failure(accounts.finishManifest({ code: `code-${i}`, state, session: 'session-a' }));
      expect(error.message).toBe('not a private key');
    }
    expect(await store.list()).toEqual([]);
  });

  test('a code GitHub does not know stores nothing', async () => {
    const accounts = make();
    const { state } = await begin(accounts);
    await expect(accounts.finishManifest({ code: 'nope', state, session: 'session-a' })).rejects.toBeInstanceOf(GithubError);
    expect(await store.list()).toEqual([]);
  });
});

describe('disconnect', () => {
  test('calls onDisconnected before the key is deleted', async () => {
    let accounts;
    accounts = make({ onDisconnected: async (id) => { disconnected.push([id, await accounts.credsFor(id)]); } });
    const row = await pasteYou(accounts);
    expect(await accounts.disconnect(row.id)).toBe(true);
    expect(disconnected).toEqual([[row.id, expect.objectContaining({ installationId: 987654 })]]);
    expect(await store.list()).toEqual([]);
    expect(await accounts.list()).toEqual([]);
    await expect(accounts.visible(row.id)).rejects.toThrow('account not connected');
  });

  test('an owner connected again, with the same app or a new one, is the same account', async () => {
    const accounts = make();
    const { id } = await pasteYou(accounts);
    const org = await pasteOrg(accounts);
    expect(org.id).not.toBe(id);
    await accounts.disconnect(id);
    expect((await pasteYou(accounts)).id).toBe(id);
    await accounts.disconnect(id);
    apps['323456'] = appOf(orgKeys.publicKey, YOU, [installation(987655, YOU, [{ id: 1, full_name: 'you/billing-api', private: true }])], 'second');
    const again = await accounts.connectPasted({ appId: '323456', privateKey: orgKeys.privateKey });
    expect(again).toMatchObject({ id, appSlug: 'second', repoCount: 1 });
    expect((await accounts.credsFor(id)).installationId).toBe(987655);
  });

  test('a read begun before the disconnect says nothing about the account connected after it', async () => {
    const gate = {};
    gate.promise = new Promise((resolve) => { gate.open = resolve; });
    let hold = false;
    const writes = [];
    const accounts = make({
      store: { ...store, setInstallation: async (...args) => { writes.push(args[1]); return store.setInstallation(...args); } },
      api: { ...api, listInstallations: async (creds) => {
        const answer = await api.listInstallations(creds);
        if (hold) { hold = false; await gate.promise; }
        return answer;
      } },
    });
    const { id } = await pasteYou(accounts);
    accounts.invalidate();
    apps['123456'].installations[0].id = 987655;
    hold = true;
    const old = accounts.list();
    await new Promise((resolve) => { setTimeout(resolve, 50); }); // it holds GitHub's answer now
    expect(hold).toBe(false);
    await accounts.disconnect(id);
    await store.add({ // connected again, and not read yet
      appId: '323456', slug: 'second', name: 'second', privateKey: keys.privateKey, ownerId: YOU.id, ownerLogin: 'you', ownerType: 'User',
    });
    gate.open();
    await old;
    expect(writes).toEqual([987654]);
    expect((await store.get(id)).installationId).toBeNull();
  });

  test('an unknown account is false and calls nothing', async () => {
    const accounts = make({ onDisconnected: async (id) => { disconnected.push(id); } });
    expect(await accounts.disconnect('nope')).toBe(false);
    expect(disconnected).toEqual([]);
  });
});
