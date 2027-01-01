import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { createGithubAccountStore } from '../src/server/githubAccountStore.js';
import { MAX_ACCOUNTS, normalizeBoxRepos } from '../src/server/githubRules.js';
import { createSecretBox } from '../src/server/secretBox.js';

const { privateKey: PEM } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
});
const STORED_PEM = PEM.trim();
const secretBox = createSecretBox('test-cookie');

let dir, logged;
const file = () => path.join(dir, 'github-accounts.json');
const onDisk = () => JSON.parse(fs.readFileSync(file(), 'utf8'));
const make = (opts = {}) => createGithubAccountStore({ dataDir: dir, secretBox, log: (m) => logged.push(m), ...opts });
const spec = (n = 1, extra = {}) => ({
  appId: '123456',
  slug: 'tmuxifier-you',
  name: 'Tmuxifier for you',
  privateKey: PEM,
  ownerId: n,
  ownerLogin: n === 1 ? 'you' : `your-org-${n}`,
  ownerType: n === 1 ? 'User' : 'Organization',
  ...extra,
});

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-accounts-')); logged = []; });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('githubAccountStore', () => {
  test('an empty store lists nothing and writes no file', async () => {
    const s = make();
    expect(await s.list()).toEqual([]);
    expect(await s.get('nope')).toBeNull();
    expect(await s.get('nope', { withSecret: true })).toBeNull();
    expect(await s.setInstallation('nope', 987654)).toBeNull();
    expect(await s.remove('nope')).toBe(false);
    expect(fs.existsSync(file())).toBe(false);
  });

  test('add returns the account without its key, and a new store reads it back', async () => {
    const s = make({ now: () => '2026-01-02T03:04:05.000Z', makeId: () => 'acc-1' });
    const want = {
      id: 'acc-1', appId: '123456', slug: 'tmuxifier-you', name: 'Tmuxifier for you',
      ownerId: 1, ownerLogin: 'you', ownerType: 'User', installationId: null, createdAt: '2026-01-02T03:04:05.000Z',
    };
    expect(await s.add({ ...spec(), junk: 'dropped', installationId: 5 })).toStrictEqual(want);
    expect(await s.list()).toStrictEqual([want]);
    expect(await s.get('acc-1')).toStrictEqual(want);
    expect(await make().list()).toStrictEqual([want]);
    expect(onDisk().version).toBe(1);
  });

  test('the file is 0600 and holds the key sealed, never as PEM', async () => {
    await make().add(spec());
    const raw = fs.readFileSync(file(), 'utf8');
    expect(raw).not.toContain('BEGIN');
    expect(raw).not.toContain(STORED_PEM.split('\n')[1]);
    expect(secretBox.isSealed(onDisk().accounts[0].privateKey)).toBe(true);
    expect(fs.statSync(file()).mode & 0o777).toBe(0o600);
  });

  test('only get with withSecret returns the key, trimmed and with plain newlines', async () => {
    const s = make();
    const { id } = await s.add(spec(1, { privateKey: `\r\n  ${PEM.replace(/\n/g, '\r\n')}\r\n` }));
    expect((await s.list())[0]).not.toHaveProperty('privateKey');
    expect(await s.get(id)).not.toHaveProperty('privateKey');
    expect((await s.get(id, { withSecret: true })).privateKey).toBe(STORED_PEM);
    expect((await make().get(id, { withSecret: true })).privateKey).toBe(STORED_PEM);
  });

  test('returned accounts are copies', async () => {
    const s = make();
    const added = await s.add(spec());
    added.ownerLogin = 'changed';
    (await s.list())[0].slug = 'changed';
    const secret = await s.get(added.id, { withSecret: true });
    secret.privateKey = 'changed';
    expect((await s.get(added.id)).ownerLogin).toBe('you');
    expect((await s.get(added.id)).slug).toBe('tmuxifier-you');
    expect((await s.get(added.id, { withSecret: true })).privateKey).toBe(STORED_PEM);
  });

  test('a numeric app id is stored as its decimal string', async () => {
    expect((await make().add(spec(1, { appId: 123456 }))).appId).toBe('123456');
    expect(onDisk().accounts[0].appId).toBe('123456');
  });

  test('a second add for the same owner is refused', async () => {
    const s = make();
    await s.add(spec());
    await expect(s.add(spec(1, { appId: '654321' }))).rejects.toThrow('already connected');
    expect(await s.list()).toHaveLength(1);
  });

  test('the id is the owner\'s, so an owner connected again keeps it, and a box\'s list can hold it', async () => {
    const s = make();
    const { id } = await s.add(spec(1001));
    expect(id).toBe('gh-1001');
    expect((await s.add(spec(2002))).id).toBe('gh-2002');
    await s.remove(id);
    expect((await s.add(spec(1001, { appId: '654321', slug: 'another-app' }))).id).toBe(id);
    expect((await make().get(id)).appId).toBe('654321');
    const largest = (await s.add(spec(Number.MAX_SAFE_INTEGER))).id;
    const repos = [id, largest].map((accountId, i) => ({ repoId: i + 1, accountId, level: 'read', fullName: 'you/billing-api' }));
    expect(normalizeBoxRepos({ repos }).repos).toEqual(repos);
  });

  test('makeId is given the app', async () => {
    const s = make({ makeId: ({ ownerLogin }) => `acc-${ownerLogin}` });
    expect((await s.add(spec())).id).toBe('acc-you');
  });

  test('the account limit is enforced, also between overlapping adds', async () => {
    const s = make();
    const results = await Promise.allSettled(
      Array.from({ length: MAX_ACCOUNTS + 1 }, (_, i) => s.add(spec(i + 1))),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(MAX_ACCOUNTS);
    expect(results.at(-1).reason.message).toBe('account limit');
    expect(await s.list()).toHaveLength(MAX_ACCOUNTS);
    expect(await make().list()).toHaveLength(MAX_ACCOUNTS);
  });

  test.each([
    ['appId', undefined], ['appId', ''], ['appId', '12a'], ['appId', -1], ['appId', 1.5],
    ['slug', ''], ['slug', 'x'.repeat(101)], ['slug', 5],
    ['name', ''], ['name', 'x'.repeat(101)], ['name', null],
    ['ownerId', 0], ['ownerId', '7'], ['ownerId', 2 ** 53],
    ['ownerLogin', 'not a login'], ['ownerLogin', undefined],
    ['ownerType', 'Bot'],
    ['privateKey', ''], ['privateKey', ' \r\n '], ['privateKey', 42],
  ])('add refuses %s = %j and changes nothing', async (field, value) => {
    const s = make();
    await s.add(spec());
    const before = fs.readFileSync(file(), 'utf8');
    await expect(s.add(spec(2, { [field]: value }))).rejects.toThrow(`invalid ${field}`);
    expect(fs.readFileSync(file(), 'utf8')).toBe(before);
    expect(await s.list()).toHaveLength(1);
  });

  test('setInstallation sets and clears the id, and refuses anything else', async () => {
    const s = make();
    const { id } = await s.add(spec());
    expect((await s.setInstallation(id, 987654)).installationId).toBe(987654);
    expect(await s.setInstallation(id, 987654)).not.toHaveProperty('privateKey');
    expect((await make().get(id)).installationId).toBe(987654);
    for (const bad of [0, -1, 1.5, '987654', undefined]) {
      await expect(s.setInstallation(id, bad)).rejects.toThrow('invalid installationId');
    }
    expect((await s.get(id)).installationId).toBe(987654);
    expect((await s.setInstallation(id, null)).installationId).toBeNull();
    expect((await make().get(id)).installationId).toBeNull();
    expect((await s.get(id, { withSecret: true })).privateKey).toBe(STORED_PEM);
  });

  test('remove drops the account from memory and file', async () => {
    const s = make();
    const a = await s.add(spec(1));
    const b = await s.add(spec(2));
    expect(await s.remove(a.id)).toBe(true);
    expect(await s.get(a.id)).toBeNull();
    expect(await s.get(a.id, { withSecret: true })).toBeNull();
    expect(onDisk().accounts.map((x) => x.id)).toEqual([b.id]);
  });

  test('a write that fails is not adopted, and the chain stays usable', async () => {
    const s = make();
    await s.add(spec(1));
    fs.rmSync(dir, { recursive: true, force: true });
    fs.writeFileSync(dir, 'a file where the data directory should be');
    try {
      await expect(s.add(spec(2))).rejects.toThrow();
      expect(await s.list()).toHaveLength(1);
    } finally {
      fs.rmSync(dir, { force: true });
      fs.mkdirSync(dir);
    }
    await s.add(spec(3));
    expect((await make().list()).map((a) => a.ownerId)).toEqual([1, 3]);
  });

  test('a corrupt file is quarantined and reads as no accounts', async () => {
    fs.writeFileSync(file(), '{ not json');
    const errors = [];
    const saved = console.error;
    console.error = (m) => errors.push(m);
    try {
      expect(await make().list()).toEqual([]);
    } finally { console.error = saved; }
    expect(errors).toHaveLength(1);
    expect(fs.readdirSync(dir).some((f) => f.startsWith('github-accounts.json.corrupt-'))).toBe(true);
  });

  test('a key sealed under another cookie secret leaves the account out, logged once', async () => {
    const { id } = await make().add(spec());
    const s = make({ secretBox: createSecretBox('another-cookie') });
    const [list, got, secret] = await Promise.all([s.list(), s.get(id), s.get(id, { withSecret: true })]);
    expect([list, got, secret]).toEqual([[], null, null]);
    await s.list();
    expect(logged).toEqual([`[tmuxifier] github accounts: left out stored account "${id}": its key cannot be opened`]);
    // It no longer counts as connected, so the owner can be connected again.
    await s.add(spec());
    expect(await s.list()).toHaveLength(1);
    expect(onDisk().accounts).toHaveLength(1);
  });

  test('a stored entry that breaks the rules is left out and logged without key material', async () => {
    const sealed = secretBox.seal(STORED_PEM);
    const good = { id: 'good', appId: '123456', slug: 's', name: 'n', privateKey: sealed, ownerId: 1, ownerLogin: 'you', ownerType: 'User', installationId: 987654, createdAt: '2026-01-02T03:04:05.000Z' };
    fs.writeFileSync(file(), JSON.stringify({
      version: 1,
      accounts: [
        { ...good, id: 'bad-login', ownerId: 2, ownerLogin: '../x' },
        { ...good, id: 'bad-inst', ownerId: 3, installationId: 'x' },
        { ...good, id: 'plain-key', ownerId: 4, privateKey: STORED_PEM },
        null,
        good,
      ],
    }));
    const s = make();
    expect((await s.list()).map((a) => a.id)).toEqual(['good']);
    expect(logged).toEqual([
      '[tmuxifier] github accounts: left out stored account "bad-login": invalid ownerLogin',
      '[tmuxifier] github accounts: left out stored account "bad-inst": invalid installationId',
      '[tmuxifier] github accounts: left out stored account "plain-key": its key cannot be opened',
      '[tmuxifier] github accounts: left out stored account (no id): invalid entry',
    ]);
  });
});
