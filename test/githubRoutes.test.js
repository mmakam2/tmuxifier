import { afterEach, beforeAll, beforeEach, expect, test } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildServer } from '../src/server/server.js';
import { createStore } from '../src/server/store.js';
import { createBoxRemoval } from '../src/server/boxRemoval.js';
import { createDeviceStore } from '../src/server/deviceStore.js';
import { hashPassword } from '../src/server/auth.js';
import { createGithubAccounts } from '../src/server/githubAccounts.js';
import { createGithubAccountStore } from '../src/server/githubAccountStore.js';
import { createGithubApi, GithubError } from '../src/server/githubApi.js';
import { createGithubBoxRepoStore } from '../src/server/githubBoxRepoStore.js';
import { createGithubKeeper } from '../src/server/githubKeeper.js';
import { createSecretBox } from '../src/server/secretBox.js';
import { ROUTES as MCP_ROUTES } from '../src/mcp/apiClient.js';
import { startFakeGithub } from './helpers/fakeGithub.js';

// The GitHub account and box repo routes over the real service, stores, keeper and client,
// pointed at the stand-in server (test/helpers/fakeGithub.js). Only ssh is played: the keeper's
// `runStdin` records what it was given.

const YOU = { id: 1001, login: 'you', type: 'User' };
const HOST = 'tmux.example.com';
const ORIGIN = `https://${HOST}`;

let keys;
let dir, gh, apps, accountStore, app, browser, bearer, passwordHash;
let store, accounts, repoStore, keeper;
let bodies, logs, pushes, kicks;

beforeAll(async () => {
  keys = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  });
  passwordHash = await hashPassword('pw');
});

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tmuxifier-githubr-'));
  apps = {
    123456: {
      publicKey: keys.publicKey, slug: 'tmuxifier-you', name: 'tmuxifier-you', owner: YOU,
      installations: [{
        id: 987654, account: { id: YOU.id, login: YOU.login }, suspended: false,
        repos: [{ id: 1, full_name: 'you/billing-api', private: true }],
      }],
    },
  };
  gh = await startFakeGithub({ apps });
  bodies = [];
  logs = [];
  pushes = [];
  kicks = [];
});

afterEach(async () => {
  if (app) await app.close();
  app = null;
  await Promise.allSettled(kicks.map((k) => k.done));
  await gh.close();
  await fs.rm(dir, { recursive: true, force: true });
});

async function login() {
  const res = await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'pw' } });
  const c = res.cookies.find((x) => x.name === 'tmuxifier_session');
  return { cookie: `${c.name}=${c.value}` };
}

const asset = (name) => fs.readFile(new URL(`../src/server/assets/${name}`, import.meta.url), 'utf8');
const REPORT_LINE = '__GHACCESS__ gh=1 git=1 wrapper=installed path=1 login=0 include=ok\n';

// The real keeper; `kicks` notes what the routes asked of it, and when each was done.
function realKeeper(api) {
  const real = createGithubKeeper({
    repoStore, accounts, api,
    runStdin: async (box, script, input) => {
      pushes.push({ box, stdin: input.toString() });
      return { ok: true, code: 0, stdout: REPORT_LINE, stderr: '' };
    },
    controlPathOf: async (b) => `/run/cm/${b.host}`,
    setupRunning: () => false,
    readAssets: async () => ({ helper: await asset('tmuxifier-git-credential.sh'), wrapper: await asset('tmuxifier-gh-wrapper.sh') }),
    log: (line) => logs.push(String(line)),
  });
  return {
    ...real,
    kick(box) {
      const done = real.kick(box);
      kicks.push({ box, done });
      return done;
    },
  };
}

// `githubAccess` undefined builds the real one; anything else (null too) is passed as given.
// `parts` replaces some of the real one's parts: a function of them.
async function boot({ githubAccess, parts = () => ({}), onDisconnected } = {}) {
  accountStore = createGithubAccountStore({ dataDir: dir, secretBox: createSecretBox('test-secret'), log: () => {} });
  const api = createGithubApi({ baseUrl: gh.url });
  accounts = createGithubAccounts({ store: accountStore, api, onDisconnected });
  store = createStore({ dataDir: dir });
  repoStore = createGithubBoxRepoStore({ dataDir: dir, log: () => {} });
  keeper = realKeeper(api);
  const real = { accounts, repoStore, keeper };
  const config = {
    bindAddress: '127.0.0.1', port: 0, hostKeyPolicy: 'accept-new', graceSeconds: 45,
    passwordHash, cookieSecret: 'test-secret', dataDir: dir,
    localShell: 'none', configPath: path.join(dir, 'config.json'),
  };
  app = buildServer({
    config,
    store,
    deviceStore: createDeviceStore({ dataDir: dir }),
    sessions: { open() {}, attach() {}, write() {}, resize() {}, detach() {}, close() {}, onExit() {} },
    statusChecker: { checkBox: async () => ({ reachable: true }) },
    githubAccess: githubAccess === undefined ? { ...real, ...parts(real) } : githubAccess,
    log: (line) => logs.push(String(line)),
  });
  browser = await login();
  const { token } = (await app.inject({ method: 'POST', url: '/api/devices/enroll', payload: { password: 'pw', name: 'Fold' } })).json();
  bearer = { authorization: `Bearer ${token}` };
}

async function call(method, url, { as = browser, payload, origin = ORIGIN } = {}) {
  const res = await app.inject({
    method, url, payload,
    headers: { ...as, host: HOST, ...(origin ? { origin } : {}) },
  });
  bodies.push(res.body);
  return res;
}
const answer = async (...args) => {
  const res = await call(...args);
  return [res.statusCode, res.json()];
};

const paste = (body = { appId: '123456', privateKey: keys.privateKey }) => answer('POST', '/api/github/accounts', { payload: body });

const ALL = [
  ['GET', '/api/github/accounts'],
  ['POST', '/api/github/accounts/manifest'],
  ['POST', '/api/github/accounts/convert'],
  ['POST', '/api/github/accounts'],
  ['DELETE', '/api/github/accounts/some-id'],
  ['GET', '/api/github/repos'],
  ['GET', '/api/boxes/some-id/repos'],
  ['PUT', '/api/boxes/some-id/repos'],
];
const payloadFor = (m) => (m === 'POST' || m === 'PUT' ? {} : undefined);

test('every route: 401 anonymous, 403 for a device token', async () => {
  await boot();
  for (const [m, url] of ALL) {
    expect((await call(m, url, { as: {}, payload: payloadFor(m) })).statusCode, `${m} ${url}`).toBe(401);
    expect(await answer(m, url, { as: bearer, payload: payloadFor(m) }), `${m} ${url}`)
      .toEqual([403, { error: 'browser session required' }]);
  }
  expect(gh.state.requests).toBe(0);
});

test('every route is 503 when GitHub access is not wired', async () => {
  for (const githubAccess of [null, { accounts: null, repoStore: null, keeper: null }]) {
    await boot({ githubAccess });
    for (const [m, url] of ALL) {
      expect(await answer(m, url, { payload: payloadFor(m) }), `${m} ${url}`)
        .toEqual([503, { error: 'GitHub access is unavailable' }]);
      expect((await call(m, url, { as: bearer, payload: payloadFor(m) })).statusCode).toBe(403);
    }
    await app.close(); app = null;
  }
});

test('paste, list, repos and disconnect', async () => {
  await boot();
  expect(await answer('GET', '/api/github/accounts')).toEqual([200, { accounts: [], max: 5 }]);
  const [status, { account }] = await paste();
  expect(status).toBe(201);
  expect(account).toMatchObject({ ownerLogin: 'you', appSlug: 'tmuxifier-you', installed: true, repoCount: 1 });
  expect(await answer('GET', '/api/github/accounts')).toEqual([200, { accounts: [account], max: 5 }]);
  expect(await answer('GET', '/api/github/repos')).toEqual([200, {
    accounts: [{ accountId: account.id, ownerLogin: 'you', error: null, truncated: false,
      repos: [{ repoId: 1, fullName: 'you/billing-api', private: true }] }],
  }]);
  expect(await paste()).toEqual([409, { error: 'already connected' }]);
  expect(await answer('DELETE', `/api/github/accounts/${account.id}`)).toEqual([200, { ok: true }]);
  expect(await answer('DELETE', `/api/github/accounts/${account.id}`)).toEqual([404, { error: 'not found' }]);
  expect(bodies.join('\n')).not.toContain('PRIVATE KEY');
});

test('manifest then convert connects the App, and the state belongs to the session that began it', async () => {
  await boot();
  const res = await call('POST', '/api/github/accounts/manifest', { payload: {} });
  expect(res.statusCode).toBe(200);
  const { action, manifest, state } = res.json();
  expect(action).toBe(`https://github.com/settings/apps/new?state=${state}`);
  expect(manifest).toMatchObject({ url: ORIGIN, redirect_url: `${ORIGIN}/`, public: false });
  gh.state.codes.set('the-code_1', { appId: '123456', pem: keys.privateKey });
  const payload = { code: 'the-code_1', state };
  const other = await login();
  expect(await answer('POST', '/api/github/accounts/convert', { as: other, payload })).toEqual([400, { error: 'bad state' }]);
  const [status, body] = await answer('POST', '/api/github/accounts/convert', { payload });
  expect(status).toBe(201);
  expect(body.account).toMatchObject({ ownerLogin: 'you', installed: true });
  expect(await answer('POST', '/api/github/accounts/convert', { payload })).toEqual([400, { error: 'bad state' }]);
  expect(bodies.join('\n')).not.toContain('PRIVATE KEY');
});

test('manifest: the organization form, and the refusals', async () => {
  await boot();
  const url = '/api/github/accounts/manifest';
  for (const org of [null, '']) {
    expect((await call('POST', url, { payload: { org } })).json().action).toContain('https://github.com/settings/apps/new?');
  }
  expect((await call('POST', url, { payload: { org: 'your-org' } })).json().action)
    .toContain('https://github.com/organizations/your-org/settings/apps/new?');
  for (const org of ['bad name', 7, ['your-org']]) {
    expect(await answer('POST', url, { payload: { org } }), JSON.stringify(org))
      .toEqual([400, { error: 'invalid organization name' }]);
  }
  expect(await answer('POST', url, { payload: {}, origin: null })).toEqual([400, { error: 'origin required' }]);
  // a foreign origin never reaches the route
  expect((await call('POST', url, { payload: {}, origin: 'https://other.example.com' })).statusCode).toBe(403);
});

test('manifest answers account limit once five accounts are stored', async () => {
  await boot();
  for (let i = 1; i <= 5; i += 1) {
    await accountStore.add({
      appId: String(i), slug: `app-${i}`, name: `app-${i}`, privateKey: keys.privateKey,
      ownerId: i, ownerLogin: `you-${i}`, ownerType: 'User',
    });
  }
  expect(await answer('POST', '/api/github/accounts/manifest', { payload: {} })).toEqual([409, { error: 'account limit' }]);
  expect(await paste()).toEqual([409, { error: 'account limit' }]);
});

test('bad bodies are refused before GitHub is asked', async () => {
  await boot();
  const pem = keys.privateKey;
  for (const appId of [undefined, '', 'abc', '1'.repeat(21), 123456]) {
    expect(await paste({ appId, privateKey: pem }), String(appId)).toEqual([400, { error: 'invalid appId' }]);
  }
  for (const privateKey of [undefined, 5, `${pem}${' '.repeat(16385)}`, 'not a key']) {
    expect(await paste({ appId: '123456', privateKey })).toEqual([400, { error: 'not a private key' }]);
  }
  const url = '/api/github/accounts/convert';
  for (const code of [undefined, '', 'a/b', 'a'.repeat(101), 4]) {
    expect(await answer('POST', url, { payload: { code, state: 'x' } }), String(code)).toEqual([400, { error: 'invalid code' }]);
  }
  for (const state of [undefined, '', 'x'.repeat(101), 4]) {
    expect(await answer('POST', url, { payload: { code: 'abc', state } }), String(state)).toEqual([400, { error: 'bad state' }]);
  }
  for (const u of [url, '/api/github/accounts']) expect((await call('POST', u)).statusCode).toBe(400);
  expect(gh.state.requests).toBe(0);
  expect(bodies.join('\n')).not.toContain('PRIVATE KEY');
});

test('what GitHub refuses or answers unusably is 502', async () => {
  await boot();
  expect(await paste({ appId: '999', privateKey: keys.privateKey }))
    .toEqual([502, { error: 'A JSON web token could not be decoded' }]);
  apps[123456].slug = '';
  expect(await paste()).toEqual([502, { error: 'unexpected answer from GitHub' }]);
  expect(await accountStore.list()).toEqual([]);
});

test('any other failure is 500 with one log line that holds no key', async () => {
  await fs.mkdir(path.join(dir, 'github-accounts.json'));
  await boot();
  expect(await paste()).toEqual([500, { error: 'GitHub access failed' }]);
  expect(logs).toHaveLength(1);
  expect(logs[0]).toContain('github access');
  expect(`${logs[0]}\n${bodies.join('\n')}`).not.toContain('PRIVATE KEY');
});

test('a disconnect whose revoke fails answers the failure and keeps the account', async () => {
  let failureToThrow = new GithubError(503, 'Server Error');
  await boot({ onDisconnected: async () => { throw failureToThrow; } });
  const [, { account }] = await paste();
  const url = `/api/github/accounts/${account.id}`;
  expect(await answer('DELETE', url)).toEqual([502, { error: 'Server Error' }]);
  failureToThrow = new Error('box unreachable');
  expect(await answer('DELETE', url)).toEqual([500, { error: 'GitHub access failed' }]);
  expect(await accountStore.list()).toHaveLength(1);
});

test('the MCP server has no code path to these routes', () => {
  for (const [name, [, route]] of Object.entries(MCP_ROUTES)) {
    expect(route.includes('/github') || route.endsWith('/repos'), name).toBe(false);
  }
});

test('GET accounts?refresh=1 reads GitHub again; a plain GET keeps the 60 s read', async () => {
  await boot();
  expect((await paste())[0]).toBe(201);
  const count = async (url) => (await call('GET', url)).json().accounts[0].repoCount;
  expect(await count('/api/github/accounts')).toBe(1);
  apps[123456].installations[0].repos.push({ id: 2, full_name: 'you/shared-protos', private: true });
  expect(await count('/api/github/accounts')).toBe(1);
  expect(await count('/api/github/accounts?refresh=true')).toBe(1);
  expect(await count('/api/github/accounts?refresh=1')).toBe(2);
});

// --- What each box may reach ---

const OFF = { state: 'off', renewedAt: null, reason: null, account: null, notGranted: [], notConnected: [], report: null };
const GRANTED = [
  { id: 1, full_name: 'you/billing-api', private: true },
  { id: 2, full_name: 'you/shared-protos', private: true },
];
let box, you;

// A signed-in server with one box and the account `you`, whose App sees repos 1 and 2.
async function bootBox(opts) {
  apps[123456].installations[0].repos = GRANTED.map((r) => ({ ...r }));
  await boot(opts);
  box = await store.addBox({ label: 'billing', host: '192.168.1.10', user: 'you' });
  you = (await paste())[1].account.id;
}
const url = (id = box.id) => `/api/boxes/${id}/repos`;
const entry = (repoId, level = 'read', accountId = you) => ({ repoId, accountId, level });
const put = (repos, sshRewrite = true) => answer('PUT', url(), { payload: { repos, sshRewrite } });
const stored = async () => (await repoStore.all())[box.id];
// GitHub gives no answer from here on, and the accounts service holds none.
async function githubDown() {
  accounts.invalidate();
  await gh.close();
}

test('box repos: 503 when the store or the keeper is not wired, though the accounts are', async () => {
  for (const parts of [() => ({ repoStore: null }), () => ({ keeper: null })]) {
    await bootBox({ parts });
    expect(await answer('GET', url())).toEqual([503, { error: 'GitHub access is unavailable' }]);
    expect(await put([])).toEqual([503, { error: 'GitHub access is unavailable' }]);
    expect((await call('GET', '/api/github/accounts')).statusCode).toBe(200);
    await app.close(); app = null;
    await fs.rm(dir, { recursive: true, force: true });
    await fs.mkdir(dir);
  }
});

test('box repos: an unknown box is 404, before the body is looked at', async () => {
  await bootBox();
  expect(await answer('GET', url('nope'))).toEqual([404, { error: 'box not found' }]);
  expect(await answer('PUT', url('nope'), { payload: { repos: 'x' } })).toEqual([404, { error: 'box not found' }]);
  expect(await repoStore.all()).toEqual({});
});

test('box repos: a box with no list reads empty and off', async () => {
  await bootBox();
  expect(await answer('GET', url())).toEqual([200, { repos: [], sshRewrite: true, status: OFF }]);
});

test('box repos: PUT stores the list under GitHub\'s names, and the keeper serves the box', async () => {
  await bootBox();
  const payload = {
    repos: [{ ...entry(1, 'write'), fullName: 'other/evil', private: false }, entry(2)],
    sshRewrite: false, cleanup: true, fullName: 'other/evil',
  };
  const listed = [{ ...entry(1, 'write'), fullName: 'you/billing-api' }, { ...entry(2), fullName: 'you/shared-protos' }];
  const [status, body] = await answer('PUT', url(), { payload });
  expect([status, Object.keys(body), body.repos, body.sshRewrite]).toEqual([200, ['repos', 'sshRewrite', 'status'], listed, false]);
  expect(await stored()).toEqual({ repos: listed, sshRewrite: false, cleanup: false });
  expect(kicks.map((k) => k.box)).toEqual([box]);
  await kicks[0].done;
  expect(pushes.map((p) => p.box.id)).toEqual([box.id]);
  expect(pushes[0].stdin).toContain('repo write 1 you/billing-api\nrepo read 1 you/shared-protos\n');
  const [, now] = await answer('GET', url());
  expect(now).toMatchObject({ repos: listed, sshRewrite: false, status: { state: 'fresh', reason: null } });
  for (const token of gh.state.tokens.keys()) expect(`${bodies.join('\n')}${logs.join('\n')}`).not.toContain(token);
});

test('box repos: a body the rules refuse is 400 with the rule\'s words, and nothing is written', async () => {
  await bootBox();
  const many = (n) => Array.from({ length: n }, (_, i) => entry(i + 1));
  const requests = gh.state.requests;
  for (const [payload, error] of [
    [undefined, 'repos must be a list'],
    [{ sshRewrite: true }, 'repos must be a list'],
    [{ repos: { length: 1 }, sshRewrite: true }, 'repos must be a list'],
    [{ repos: many(51), sshRewrite: true }, 'at most 50 repos per box'],
    [{ repos: [null], sshRewrite: true }, 'invalid repo id'],
    [{ repos: [entry('1')], sshRewrite: true }, 'invalid repo id'],
    [{ repos: [entry(1, 'read', '../x')], sshRewrite: true }, 'invalid account id'],
    [{ repos: [entry(1, 'admin')], sshRewrite: true }, 'level must be read or write'],
    [{ repos: [entry(1), entry(1, 'write')], sshRewrite: true }, 'repo listed twice'],
    [{ repos: [], sshRewrite: 'yes' }, 'sshRewrite must be true or false'],
    [{ repos: [], sshRewrite: null }, 'sshRewrite must be true or false'],
    [{ repos: [] }, 'sshRewrite must be true or false'],
  ]) {
    expect(await answer('PUT', url(), { payload }), error).toEqual([400, { error }]);
  }
  expect(gh.state.requests).toBe(requests);
  expect(await repoStore.all()).toEqual({});
  expect(kicks).toEqual([]);
});

test('box repos: a repo the App was not given is 400, one stored before included', async () => {
  await bootBox();
  const refused = [400, { error: 'repo not granted to the app' }];
  expect(await put([entry(1), entry(99)])).toEqual(refused);
  expect(await stored()).toBeUndefined();
  expect((await put([entry(1), entry(2)]))[0]).toBe(200);
  // GitHub answers, and repo 2 is not in its answer any more.
  apps[123456].installations[0].repos.pop();
  accounts.invalidate();
  // The box has that entry, so the refusal names it: by the stored name, never one the request sent.
  const gone = [400, { error: 'repo not granted to the app: you/shared-protos' }];
  expect(await put([entry(1), { ...entry(2), fullName: 'you/from-the-request' }])).toEqual(gone);
  expect((await stored()).repos).toHaveLength(2);
  // The same repo asked of another account is not the box's entry.
  expect((await put([entry(2, 'read', 'no-such-account')]))[1]).toEqual({ error: 'account not connected' });
  expect(kicks).toHaveLength(1);
});

test('box repos: a suspended or uninstalled App keeps what the box has of it, and does not block the other accounts', async () => {
  await bootBox();
  apps[223456] = {
    publicKey: keys.publicKey, slug: 'tmuxifier-org', name: 'tmuxifier-org', owner: { id: 2002, login: 'your-org', type: 'Organization' },
    installations: [{ id: 887654, account: { id: 2002, login: 'your-org' }, suspended: false, repos: [{ id: 3, full_name: 'your-org/site', private: true }] }],
  };
  const org = (await paste({ appId: '223456', privateKey: keys.privateKey }))[1].account.id;
  expect((await put([entry(1, 'write'), entry(3, 'write', org)]))[0]).toBe(200);
  const installations = apps[123456].installations;
  const lowered = [
    { ...entry(1, 'read'), fullName: 'you/billing-api' },
    { ...entry(3, 'read', org), fullName: 'your-org/site' },
  ];
  for (const unusable of [[{ ...installations[0], suspended: true }], []]) {
    apps[123456].installations = unusable;
    accounts.invalidate();
    const [status, body] = await put([entry(1, 'read'), entry(3, 'read', org)]);
    expect([status, body.repos]).toEqual([200, lowered]);
    expect(await put([entry(1), entry(2), entry(3, 'read', org)])).toEqual([400, { error: 'app not installed' }]);
    expect((await stored()).repos).toEqual(lowered);
  }
  // Installed again, without the stored repo: now GitHub has answered.
  apps[123456].installations = installations;
  installations[0].repos.shift();
  accounts.invalidate();
  expect(await put([entry(1), entry(3, 'read', org)])).toEqual([400, { error: 'repo not granted to the app: you/billing-api' }]);
});

test('box repos: an account that is not connected is 400, except for an entry the box already has', async () => {
  await bootBox();
  const refused = [400, { error: 'account not connected' }];
  expect(await put([entry(1, 'read', 'no-such-account')])).toEqual(refused);
  expect((await put([entry(1, 'write')]))[0]).toBe(200);
  await accounts.disconnect(you);
  const [status, body] = await put([entry(1, 'read')]);
  expect([status, body.repos]).toEqual([200, [{ ...entry(1, 'read'), fullName: 'you/billing-api' }]]);
  expect(await put([entry(1), entry(2)])).toEqual(refused); // another repo of that account
  expect(await put([entry(1, 'read', 'no-such-account')])).toEqual(refused); // that repo as another account's
  expect((await stored()).repos).toEqual(body.repos);
});

test('box repos: an account whose key cannot sign blocks nothing but itself', async () => {
  await bootBox();
  const { privateKey: ecKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'P-256', publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const bad = (await accountStore.add({
    appId: '323456', slug: 'tmuxifier-old', name: 'tmuxifier-old', privateKey: ecKey,
    ownerId: 3003, ownerLogin: 'old-org', ownerType: 'Organization',
  })).id;
  const old = { ...entry(9, 'write', bad), fullName: 'old-org/tool' };
  await repoStore.set(box.id, { repos: [old] });
  const [listed, { accounts: rows }] = await answer('GET', '/api/github/accounts');
  expect([listed, rows.map((a) => a.error)]).toEqual([200, [null, 'not a private key']]);
  expect((await answer('GET', '/api/github/repos'))[0]).toBe(200);
  const [status, body] = await put([entry(1), entry(9, 'read', bad)]);
  expect([status, body.repos.map((r) => r.fullName)]).toEqual([200, ['you/billing-api', 'old-org/tool']]);
  expect(await put([entry(8, 'read', bad)])).toEqual([502, { error: 'not a private key' }]);
  expect(await answer('DELETE', `/api/github/accounts/${bad}`)).toEqual([200, { ok: true }]);
});

test('box repos: with GitHub down a stored entry can still be changed or dropped; a new one is 502', async () => {
  await bootBox();
  expect((await put([entry(1, 'write')]))[0]).toBe(200);
  await kicks[0].done;
  await githubDown();
  const [status, body] = await put([entry(1, 'read')]);
  expect([status, body.repos]).toEqual([200, [{ ...entry(1, 'read'), fullName: 'you/billing-api' }]]);
  expect(await put([entry(1), entry(2)])).toEqual([502, { error: 'could not reach GitHub' }]);
  expect((await stored()).repos).toEqual(body.repos);
  expect((await put([]))[0]).toBe(200);
});

test('box repos: GET shows a renamed repo\'s new name, and the stored one while GitHub is down', async () => {
  await bootBox();
  expect((await put([entry(1)]))[0]).toBe(200);
  await kicks[0].done;
  const name = async () => {
    const [status, body] = await answer('GET', url());
    expect(status).toBe(200);
    return body.repos.map((r) => r.fullName);
  };
  apps[123456].installations[0].repos[0].full_name = 'you/renamed-api';
  accounts.invalidate();
  expect(await name()).toEqual(['you/renamed-api']);
  await githubDown();
  expect(await name()).toEqual(['you/billing-api']);
  await accounts.disconnect(you);
  expect(await name()).toEqual(['you/billing-api']);
});

test('box repos: an empty list takes the access away, and reads empty while the box still has to hear of it', async () => {
  await bootBox();
  await put([entry(1)]);
  await kicks[0].done;
  const [status, body] = await put([], false);
  expect([status, body.repos, body.sshRewrite]).toEqual([200, [], false]);
  expect(kicks).toHaveLength(2);
  await kicks[1].done;
  expect(pushes.at(-1).stdin).toBe('ttl 0\nrewrite 0\nend\n');
  expect(await stored()).toBeUndefined();
  // An entry the box has not confirmed yet.
  await repoStore.set(box.id, { repos: [{ ...entry(1), fullName: 'you/billing-api' }] });
  await repoStore.set(box.id, { repos: [] });
  expect((await stored()).cleanup).toBe(true);
  expect(await answer('GET', url())).toEqual([200, { repos: [], sshRewrite: true, status: OFF }]);
});

test('box repos: PUT neither waits for the keeper nor shows its failure (a stand-in keeper)', async () => {
  const asked = [];
  let kick;
  await bootBox({ parts: () => ({ keeper: { status: () => OFF, kick: (b) => { asked.push(b); return kick(); } } }) });
  kick = () => new Promise(() => {});
  expect((await put([entry(1)]))[0]).toBe(200);
  kick = () => Promise.reject(new Error('boom'));
  expect((await put([]))[0]).toBe(200);
  expect(asked).toEqual([box, box]);
  expect(logs).toEqual([]);
});

test('box repos: a box removed while its list is written keeps no list and is not served', async () => {
  await bootBox({ parts: (real) => ({
    repoStore: { ...real.repoStore, set: async (...args) => {
      const written = await real.repoStore.set(...args);
      await store.removeBox(box.id);
      return written;
    } },
  }) });
  expect(await put([entry(1)])).toEqual([404, { error: 'box not found' }]);
  expect(await repoStore.all()).toEqual({});
  expect(kicks).toEqual([]);
});

// index.js runs only as the entrypoint, so its wiring is pinned from its source.
test('index.js wires the keeper to the sweep, the removal of a box, an account that leaves and setup', async () => {
  const src = await fs.readFile(new URL('../src/server/index.js', import.meta.url), 'utf8');
  expect(src).toContain('const githubAccess = { accounts: githubAccounts, repoStore: githubRepoStore, keeper: githubKeeper };');
  expect(src).toMatch(/buildServer\(\{[^\n]*\bgithubAccess, hostSudo \}\);/);
  expect(src).toContain('onDisconnected: (id) => githubKeeper.accountRemoved(id),');
  // The store's boxes of that moment, never the sweep's own copy; nothing awaited, nothing thrown.
  expect(src).toContain('try { void store.listBoxes().then((now) => githubKeeper.sync(now, snapshot)).catch(() => {}); } catch { /* never breaks the sweep */ }');
  expect(src).toMatch(/try \{ await githubRepoStore\.removeBox\(box\.id\); \} catch \(err\) \{ console\.error\(/);
  expect(src).toMatch(/try \{ void githubKeeper\.boxRemoved\(box\.id\)\.catch\(tokensLeft\); \} catch \(err\) \{ tokensLeft\(err\); \}/);
  expect(src).toContain('wantsGithubAccess: (boxId) => githubKeeper.wants(boxId),');
  expect(src).toContain('pushGithubAccess: (box) => githubKeeper.pushForSetup(box),');
  const built = src.slice(src.indexOf('createGithubKeeper({'), src.indexOf('const githubAccess ='));
  expect(built).toContain('listBoxes: () => store.listBoxes(),');
  expect(built).toContain("setupRunning: (boxId) => setupManager.currentForBox(boxId)?.status === 'running',");
  expect(built).toContain('runStdin: (box, script, input, opts) => boxActions.execScriptStdin(box, script, input, opts),');
  for (const name of ['tmuxifier-git-credential.sh', 'tmuxifier-gh-wrapper.sh']) expect(built).toContain(`./assets/${name}`);
  expect(src.match(/createGithubKeeper\(/g)).toHaveLength(1);
});

// The lines of index.js's own onRemoved, run over a real store and a keeper that misbehaves.
test('removing a box waits for no revoke, and a keeper that fails is one log line', async () => {
  await bootBox();
  const src = await fs.readFile(new URL('../src/server/index.js', import.meta.url), 'utf8');
  const lines = src.split('\n').filter((l) => /\b(githubRepoStore\.removeBox|githubKeeper\.boxRemoved|tokensLeft = )/.test(l));
  expect(lines).toHaveLength(3);
  const AsyncFunction = (async () => {}).constructor;
  const onRemovedLines = new AsyncFunction('githubRepoStore', 'githubKeeper', 'console', 'box', lines.join('\n'));
  for (const [boxRemoved, logged] of [
    [() => new Promise(() => {}), []],
    [() => Promise.reject(new Error('boom')), ["[tmuxifier] github access: revoking a removed box's tokens failed: boom"]],
    [() => { throw new Error('boom'); }, ["[tmuxifier] github access: revoking a removed box's tokens failed: boom"]],
  ]) {
    const gone = await store.addBox({ label: 'gone', host: '192.168.1.11', user: 'you' });
    await repoStore.set(gone.id, { repos: [{ ...entry(1), fullName: 'you/billing-api' }] });
    const told = [];
    const errors = [];
    const removeBox = createBoxRemoval({
      store,
      onRemoved: (b) => onRemovedLines(repoStore, { boxRemoved: (id) => { told.push(id); return boxRemoved(); } }, { error: (line) => errors.push(line) }, b),
    });
    expect(await removeBox(gone.id)).toEqual({ ok: true });
    await new Promise((resolve) => { setImmediate(resolve); });
    expect(told).toEqual([gone.id]);
    expect(errors).toEqual(logged);
    expect(await repoStore.all()).toEqual({});
  }
}, 5000);
