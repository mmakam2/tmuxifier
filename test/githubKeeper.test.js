import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGithubKeeper } from '../src/server/githubKeeper.js';
import { createGithubAccounts } from '../src/server/githubAccounts.js';
import { createGithubAccountStore } from '../src/server/githubAccountStore.js';
import { GithubError, createGithubApi } from '../src/server/githubApi.js';
import { createGithubBoxRepoStore } from '../src/server/githubBoxRepoStore.js';
import { TOKEN_PERMISSIONS } from '../src/server/githubRules.js';
import { createSecretBox } from '../src/server/secretBox.js';
import { startFakeGithub } from './helpers/fakeGithub.js';

// The keeper over the real rules, stores, accounts service and API client, against the stand-in
// GitHub. Only ssh is played: `runStdin` records what it was given and answers what the test says.
// Pushes and GitHub's requests go into one list (`gh.state.log`), so their order can be read.

const MIN = 60 * 1000;
const asset = (name) => fs.readFileSync(new URL(`../src/server/assets/${name}`, import.meta.url), 'utf8');
const ASSETS = { helper: asset('tmuxifier-git-credential.sh'), wrapper: asset('tmuxifier-gh-wrapper.sh') };
const REPORT_LINE = '__GHACCESS__ gh=1 git=1 wrapper=installed path=1 login=0 include=ok\n';
const REPORT = { gh: true, git: true, wrapper: 'installed', pathLine: true, ownLogin: false, include: 'ok' };
const OFF = { state: 'off', renewedAt: null, reason: null, account: null, notGranted: [], notConnected: [], report: null };
const DONE = { ok: true, code: 0, stdout: REPORT_LINE, stderr: '' };
const TIMED_OUT = { ok: false, code: 124, stdout: '', stderr: '', error: 'ssh exited 124' };
const refused = (word) => ({ ok: false, code: 1, stdout: '', stderr: `${word}\n`, error: word });

const pemPair = () => crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
});
const YOU = { id: 1001, login: 'you', type: 'User' };
const ORG = { id: 2002, login: 'your-org', type: 'Organization' };

let keys;
let orgKeys;
beforeAll(() => {
  keys = pemPair();
  orgKeys = pemPair();
});

let dir;
let gh;
let api;
let accounts;
let repoStore;
let you; // account ids
let org;
let clock;
let life; // how long a token lives, on the test's clock
let down; // GitHub is unreachable
let settingUp;
let paths; // box id -> ControlPath, when it is not the host's own
let pushes; // { box, script, stdin }
let answers; // what the next pushes answer; DONE after that
let onPush; // runs inside a push
let onLeaving; // instead of telling the keeper that an account leaves
let betweenRemovals; // runs after `accountRemoved`, before the account is deleted
let logged;
let opened; // how often a sealed key was opened
let keeper;

const box = { id: 'b1', label: 'billing', host: '192.168.1.10', user: 'you' };
const box2 = { id: 'b2', label: 'second', host: '192.168.1.11', user: 'you' };

async function runStdin(target, script, input) {
  const push = { box: target, script, stdin: input.toString() };
  pushes.push(push);
  gh.state.log.push({ method: 'PUSH', path: target.id });
  await onPush?.(push);
  return answers.shift() ?? DONE;
}

const makeKeeper = (over = {}) => createGithubKeeper({
  repoStore,
  accounts,
  api,
  runStdin,
  controlPathOf: async (b) => (paths.has(b.id) ? paths.get(b.id) : `/run/cm/${b.host}`),
  setupRunning: (id) => settingUp.has(id),
  readAssets: async () => ASSETS,
  nowMs: () => clock,
  log: (line) => logged.push(line),
  ...over,
});

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-keeper-'));
  clock = 1_800_000_000_000;
  life = 60 * MIN;
  down = false;
  settingUp = new Set();
  paths = new Map();
  pushes = [];
  answers = [];
  onPush = null;
  onLeaving = null;
  betweenRemovals = null;
  logged = [];
  opened = 0;
  gh = await startFakeGithub({
    apps: {
      123456: {
        publicKey: keys.publicKey, slug: 'tmuxifier-you', name: 'tmuxifier-you', owner: YOU,
        installations: [{ id: 987654, account: YOU, suspended: false, repos: [
          { id: 1, full_name: 'you/billing-api', private: true },
          { id: 2, full_name: 'you/shared-protos', private: true },
        ] }],
      },
      223456: {
        publicKey: orgKeys.publicKey, slug: 'tmuxifier-org', name: 'tmuxifier-org', owner: ORG,
        installations: [{ id: 887654, account: ORG, suspended: false, repos: [
          { id: 3, full_name: 'your-org/site', private: true },
          { id: 4, full_name: 'your-org/docs', private: true },
        ] }],
      },
    },
  });
  const client = createGithubApi({
    baseUrl: gh.url,
    fetchFn: (...args) => (down ? Promise.reject(new Error('no route')) : fetch(...args)),
  });
  // The real client; only the expiry is moved onto the test's clock.
  api = { ...client, mintToken: async (...args) => ({ ...await client.mintToken(...args), expiresAtMs: clock + life }) };
  const secretBox = createSecretBox('test-cookie');
  accounts = createGithubAccounts({
    store: createGithubAccountStore({
      dataDir: dir, secretBox: { ...secretBox, open: (sealed) => { opened += 1; return secretBox.open(sealed); } }, log: () => {},
    }),
    api,
    nowMs: () => clock,
    onDisconnected: async (id) => { await (onLeaving ?? keeper.accountRemoved)(id); await betweenRemovals?.(); },
  });
  repoStore = createGithubBoxRepoStore({ dataDir: dir, log: () => {} });
  you = (await accounts.connectPasted({ appId: '123456', privateKey: keys.privateKey })).id;
  org = (await accounts.connectPasted({ appId: '223456', privateKey: orgKeys.privateKey })).id;
  await accounts.list(); // the accounts service has just read both accounts
  keeper = makeKeeper();
  forget();
});
afterEach(async () => {
  await gh.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const youRepos = () => gh.state.apps['123456'].installations[0];
const orgRepos = () => gh.state.apps['223456'].installations[0];
const NAMES = { 1: 'you/billing-api', 2: 'you/shared-protos', 3: 'your-org/site', 4: 'your-org/docs' };
// `r(1, 'write')`: a list entry; 1 and 2 are you's, 3 and 4 the organization's.
const r = (repoId, level = 'read', accountId = repoId < 3 ? you : org) => ({ repoId, accountId, level, fullName: NAMES[repoId] });
const give = (id, repos, more = {}) => repoStore.set(id, { repos, ...more });
const sweep = (boxes = [box], down_ = []) => keeper.sync(boxes, Object.fromEntries(boxes.map((b) => [b.id, { reachable: !down_.includes(b.id) }])));

// Drops what setting the test up asked GitHub, listing tokens included.
function forget() {
  forgetLog();
  gh.state.tokens.clear();
  pushes.length = 0;
}
function forgetLog() { gh.state.log.length = 0; }
// The tokens made for a box: the client's own listing tokens ask for `metadata` alone.
const minted = () => [...gh.state.tokens].filter(([, t]) => Object.keys(t.permissions).length > 1)
  .map(([token, t]) => ({ token, ...t }));
const live = () => minted().filter((t) => !t.revoked);
const lastStdin = () => pushes.at(-1).stdin;
const tokensIn = (stdin) => [...stdin.matchAll(/^token (\d) (read|write) (\S+)$/gm)].map((m) => ({ slot: Number(m[1]), level: m[2], token: m[3] }));
const table = (stdin) => stdin.split('\n').filter((l) => l.startsWith('repo '));
const REMOVAL = 'ttl 0\nrewrite 0\nend\n';
const deferred = () => { let open; const promise = new Promise((res) => { open = res; }); return { promise, open }; };

describe('what a box gets', () => {
  test('a due box gets a read token for all its repos and a write token for its Write repos', async () => {
    await give('b1', [r(1, 'write'), r(2), r(3)]);
    await sweep();
    expect(minted().map(({ token, ...t }) => t)).toEqual([
      { appId: '123456', installationId: 987654, repoIds: [1, 2], permissions: TOKEN_PERMISSIONS.read, revoked: false },
      { appId: '123456', installationId: 987654, repoIds: [1], permissions: TOKEN_PERMISSIONS.write, revoked: false },
      { appId: '223456', installationId: 887654, repoIds: [3], permissions: TOKEN_PERMISSIONS.read, revoked: false },
    ]);
    const [youRead, youWrite, orgRead] = minted().map((t) => t.token);
    expect(pushes).toHaveLength(1);
    expect(pushes[0].box).toBe(box);
    expect(lastStdin()).toBe([
      'ttl 3540', 'rewrite 1',
      `token 1 read ${youRead}`, `token 1 write ${youWrite}`, `token 2 read ${orgRead}`,
      'repo write 1 you/billing-api', 'repo read 1 you/shared-protos', 'repo read 2 your-org/site',
      'end', '',
    ].join('\n'));
    expect(keeper.status('b1')).toEqual({
      state: 'fresh', renewedAt: clock, reason: null, account: null, notGranted: [], notConnected: [], report: REPORT,
    });
  });

  test('the script holds no token, and only setup\'s has the PATH lines', async () => {
    await give('b1', [r(1, 'write')]);
    await sweep();
    await keeper.pushForSetup(box);
    const [plain, setup] = pushes.map((p) => p.script);
    for (const { token } of minted()) for (const p of pushes) expect(p.script).not.toContain(token);
    expect(setup.length).toBeGreaterThan(plain.length);
  });

  test('the names are the mint answer\'s, never the stored ones; sshRewrite is passed on', async () => {
    youRepos().repos[0].full_name = 'you/renamed-api';
    accounts.invalidate();
    await give('b1', [r(1)], { sshRewrite: false });
    await sweep();
    expect(table(lastStdin())).toEqual(['repo read 1 you/renamed-api']);
    expect(lastStdin()).toContain('\nrewrite 0\n');
  });

  test('ttl counts to the earliest expiry, less a minute', async () => {
    const real = api.mintToken;
    const lives = [50 * MIN, 40 * MIN + 999];
    api.mintToken = async (...args) => ({ ...await real(...args), expiresAtMs: clock + lives.shift() });
    keeper = makeKeeper();
    await give('b1', [r(1, 'write')]);
    await sweep();
    expect(lastStdin()).toMatch(/^ttl 2340\n/);
  });

  test('a clock behind GitHub\'s never asks for more than a token can have left', async () => {
    life = 65 * MIN;
    await give('b1', [r(1)]);
    await sweep();
    expect(lastStdin()).toMatch(/^ttl 3540\n/);
  });

  test('tokens about to expire are not pushed: revoked, with a fixed reason; 60 seconds left will do', async () => {
    life = 2 * MIN - 1;
    await give('b1', [r(1, 'write')]);
    await sweep();
    expect(pushes).toEqual([]);
    expect(minted()).toHaveLength(2);
    expect(live()).toEqual([]);
    expect(keeper.status('b1')).toMatchObject({ state: 'failing', reason: 'token already expiring', renewedAt: null });
    life = 2 * MIN;
    await keeper.kick(box);
    expect(lastStdin()).toMatch(/^ttl 60\n/);
  });

  test('a level other than read or write never mints', async () => {
    const odd = { repos: [r(1), { ...r(2), level: 'admin' }], sshRewrite: true, cleanup: false };
    keeper = makeKeeper({ repoStore: { get: async () => odd, all: async () => ({ b1: odd }), cleaned: async () => {} } });
    await sweep();
    expect(minted()).toEqual([]);
    expect(pushes).toEqual([]);
    expect(keeper.status('b1')).toMatchObject({ state: 'failing', reason: 'invalid repo list' });
  });

  test('a box without repos reads off and gets nothing', async () => {
    await sweep();
    expect(keeper.status('b1')).toEqual(OFF);
    expect(keeper.status('nobody')).toEqual(OFF);
    expect(gh.state.log).toEqual([]);
  });

  test('status answers fresh objects', async () => {
    await give('b1', [r(1)]);
    await sweep();
    const first = keeper.status('b1');
    first.state = 'off';
    first.notGranted.push(9);
    first.notConnected.push(9);
    first.report.gh = false;
    expect(keeper.status('b1')).toMatchObject({ state: 'fresh', notGranted: [], notConnected: [], report: REPORT });
    keeper.status('nobody').notGranted.push(9);
    expect(keeper.status('nobody')).toEqual(OFF);
  });
});

describe('when it is due', () => {
  test('nothing is minted for a box renewed 29 minutes ago; it is at 30', async () => {
    await give('b1', [r(1)]);
    await sweep();
    clock += 29 * MIN;
    await sweep();
    expect(minted()).toHaveLength(1);
    clock += MIN;
    await sweep();
    expect(minted()).toHaveLength(2);
    expect(pushes).toHaveLength(2);
  });

  test('a plain renewal does not revoke what it replaces; a narrowing later revokes that too', async () => {
    await give('b1', [r(1), r(2)]);
    await sweep();
    clock += 30 * MIN;
    await sweep();
    expect(live()).toHaveLength(2);
    await give('b1', [r(1)]);
    await sweep();
    expect(minted().map((t) => [t.repoIds, t.revoked])).toEqual([[[1, 2], true], [[1, 2], true], [[1], false]]);
  });

  test('a wider list, or another sshRewrite, is pushed at once and revokes nothing', async () => {
    await give('b1', [r(1)]);
    await sweep();
    await give('b1', [r(1), r(2)]);
    await sweep();
    await give('b1', [r(1), r(2)], { sshRewrite: false });
    await sweep();
    expect(pushes).toHaveLength(3);
    expect(live()).toHaveLength(3);
  });

  test('a new installation of the account\'s app is due', async () => {
    await give('b1', [r(1)]);
    await sweep();
    youRepos().id = 987655;
    accounts.invalidate();
    await accounts.list();
    await sweep();
    expect(minted().map((t) => t.installationId)).toEqual([987654, 987655]);
  });

  test('a box whose setup job runs is skipped, then served at the next sync', async () => {
    await give('b1', [r(1)]);
    settingUp.add('b1');
    await sweep();
    await keeper.kick(box);
    expect(minted()).toEqual([]);
    settingUp.clear();
    await sweep();
    expect(keeper.status('b1').state).toBe('fresh');
  });

  test('a box without a token that still works does not read fresh', async () => {
    await give('b1', [r(1), r(2)]);
    await sweep();
    const renewedAt = clock;
    settingUp.add('b1');
    clock += 60 * MIN - 1;
    await sweep();
    expect(keeper.status('b1')).toMatchObject({ state: 'fresh', renewedAt });
    clock += 1; // the setup job outlasts the token
    expect(keeper.status('b1')).toMatchObject({ state: 'stale', renewedAt, reason: null });
    settingUp.clear();
    await sweep();
    expect(keeper.status('b1').state).toBe('fresh');
    settingUp.add('b1');
    await give('b1', [r(1)]); // revoked at the next visit, renewed only after the job
    down = true; // a token that is to go does not count, whether or not GitHub has confirmed it
    await sweep();
    expect(live()).toHaveLength(2);
    expect(keeper.status('b1')).toMatchObject({ state: 'stale', renewedAt: clock });
  });

  test('an unreachable box with tokens reads stale and is renewed when reached', async () => {
    await give('b1', [r(1)]);
    await sweep([box], ['b1']);
    expect(keeper.status('b1')).toMatchObject({ state: 'stale', renewedAt: null });
    await sweep();
    const renewedAt = clock;
    clock += MIN;
    await sweep([box], ['b1']);
    expect(keeper.status('b1')).toMatchObject({ state: 'stale', renewedAt });
    await sweep();
    expect(pushes).toHaveLength(2);
    expect(keeper.status('b1')).toMatchObject({ state: 'fresh', renewedAt: clock });
  });

  test('a kick does not try a box the last sweep could not reach, unless its connection changed since', async () => {
    await give('b1', [r(1)]);
    await keeper.sync([box], {}); // a box the snapshot does not know was not reached
    await keeper.kick(box);
    expect(pushes).toEqual([]);
    expect(keeper.status('b1').state).toBe('stale');
    await keeper.kick({ ...box, host: '192.168.1.99' });
    expect(pushes).toHaveLength(1);
    expect(keeper.status('b1').state).toBe('fresh');
  });

  test('the age counts from the mint, not from the end of the push', async () => {
    await give('b1', [r(1)]);
    onPush = () => { clock += MIN; };
    await sweep();
    clock += 29 * MIN;
    await sweep();
    expect(pushes).toHaveLength(2);
  });

  test('a token that has ended is not revoked any more', async () => {
    await give('b1', [r(1), r(2)]);
    await sweep();
    clock += 60 * MIN;
    await accounts.list();
    forgetLog();
    await give('b1', [r(1)]);
    await sweep();
    expect(gh.state.log.map((l) => l.method)).toEqual(['POST', 'PUSH']);
  });

  test('a sweep with nothing due opens no sealed key', async () => {
    await give('b1', [r(1, 'write'), r(3)]);
    await give('b2', [r(4)]);
    await sweep([box, box2]);
    expect(pushes).toHaveLength(2);
    expect(opened).toBeGreaterThan(0);
    opened = 0;
    clock += 29 * MIN;
    await sweep([box, box2]);
    expect(opened).toBe(0);
    expect(pushes).toHaveLength(2);
    clock += MIN; // for the mint it is opened
    await sweep([box, box2]);
    expect(opened).toBeGreaterThan(0);
  });

  test('a second sync while one runs is dropped', async () => {
    await give('b1', [r(1)]);
    const gate = deferred();
    onPush = () => gate.promise;
    const first = sweep();
    await sweep([box, box2], ['b1']);
    expect(keeper.status('b1').state).not.toBe('fresh');
    gate.open();
    await first;
    expect(pushes).toHaveLength(1);
    expect(keeper.status('b1').state).toBe('fresh');
  });
});

describe('narrowing', () => {
  test('removing a repo revokes the old tokens before the new push', async () => {
    await give('b1', [r(1, 'write'), r(2)]);
    await sweep();
    const old = live();
    forgetLog();
    await give('b1', [r(1, 'write')]);
    await sweep();
    expect(old.every((t) => gh.state.tokens.get(t.token).revoked)).toBe(true);
    const ops = gh.state.log.map((l) => l.method);
    expect(ops).toEqual(['DELETE', 'DELETE', 'POST', 'POST', 'PUSH']);
    expect(live().map((t) => t.repoIds)).toEqual([[1], [1]]);
  });

  test('a lowered level revokes', async () => {
    await give('b1', [r(1, 'write')]);
    await sweep();
    await give('b1', [r(1)]);
    await sweep();
    expect(live().map((t) => t.permissions)).toEqual([TOKEN_PERMISSIONS.read]);
  });

  test('a repo that is now another account\'s revokes', async () => {
    await give('b1', [r(1), r(2)]);
    await sweep();
    // GitHub keeps a transferred repo's id.
    orgRepos().repos.push({ id: 2, full_name: 'your-org/shared-protos', private: true });
    youRepos().repos.pop();
    accounts.invalidate();
    await give('b1', [r(1), r(2, 'read', org)]);
    await sweep();
    expect(live().map((t) => [t.appId, t.repoIds])).toEqual([['123456', [1]], ['223456', [2]]]);
    expect(table(lastStdin())).toEqual(['repo read 1 you/billing-api', 'repo read 2 your-org/shared-protos']);
  });

  test('changing the box\'s host revokes and renews; so do user, port and jump host', async () => {
    await give('b1', [r(1)]);
    await sweep();
    let now = box;
    let count = 1;
    for (const change of [{ host: '192.168.1.99' }, { user: 'root' }, { port: 2222 }, { proxyJump: 'jump.example.com' }]) {
      now = { ...now, ...change };
      await sweep([now]);
      count += 1;
      expect(pushes).toHaveLength(count);
      expect(pushes.at(-1).box).toBe(now);
      expect(live()).toHaveLength(1);
    }
    await sweep([{ ...now, label: 'renamed' }]);
    expect(pushes).toHaveLength(count);
  });

  test('it revokes at once, also for a box that cannot be reached', async () => {
    await give('b1', [r(1), r(2)]);
    await sweep();
    await give('b1', [r(1)]);
    await sweep([box], ['b1']);
    expect(live()).toEqual([]);
    expect(pushes).toHaveLength(1);
    expect(keeper.status('b1').state).toBe('stale');
  });

  test('a list put back as it was, after its tokens were revoked, is due', async () => {
    await give('b1', [r(1), r(2)]);
    await sweep();
    settingUp.add('b1');
    await give('b1', [r(1)]);
    await sweep();
    expect(live()).toEqual([]);
    await give('b1', [r(1), r(2)]);
    settingUp.clear();
    await sweep();
    expect(live()).toHaveLength(1);
    expect(pushes).toHaveLength(2);
  });

  test('a revoke GitHub did not answer is asked again', async () => {
    await give('b1', [r(1), r(2)]);
    await sweep();
    await give('b1', [r(1)]);
    down = true;
    await sweep();
    expect(live()).toHaveLength(1);
    down = false;
    clock += 30 * 1000 - 1;
    await sweep();
    expect(live()).toHaveLength(1);
    clock += 1;
    await sweep();
    expect(live().map((t) => t.repoIds)).toEqual([[1]]);
  });

  test('a token whose revoke GitHub keeps refusing is asked about on the backoff, until it ends', async () => {
    await accounts.disconnect(org); // reading it would revoke listing tokens in between
    await give('b1', [r(1), r(2)]);
    await give('b2', [r(1)]);
    await sweep([box, box2]);
    gh.state.apps['123456'].installations = []; // a dead token's revoke is a 401
    await give('b1', [r(1)]);
    await give('b2', []);
    accounts.invalidate();
    forgetLog();
    const deletes = () => gh.state.log.filter((l) => l.method === 'DELETE').length;
    const sweepFor = async (minutes) => {
      for (let i = 0; i < minutes * 2; i += 1) { await sweep([box, box2]); clock += 30 * 1000; }
    };
    await sweepFor(10);
    expect(deletes()).toBe(2 * 5); // at 0, 30, 90, 210 and 450 s, for each box's one token
    await sweepFor(110);
    expect(deletes()).toBe(2 * 7); // and at 930 and 1890 s; at 3690 s it has ended
  });
});

describe('the removal', () => {
  test('emptying the list revokes, pushes the removal once, reads off', async () => {
    await give('b1', [r(1)]);
    await sweep();
    await give('b1', []);
    await sweep();
    expect(live()).toEqual([]);
    expect(lastStdin()).toBe(REMOVAL);
    expect(keeper.status('b1')).toEqual(OFF);
    expect(await repoStore.all()).toEqual({});
    await sweep();
    expect(pushes).toHaveLength(2);
  });

  test('a removal that could not reach the box is pushed after a restart, then the entry is dropped', async () => {
    await give('b1', [r(1)]);
    await sweep();
    await give('b1', []);
    answers.push(refused('failed'));
    await sweep();
    expect(keeper.status('b1')).toEqual(OFF);
    expect(logged).toHaveLength(1);
    expect((await repoStore.get('b1')).cleanup).toBe(true);
    repoStore = createGithubBoxRepoStore({ dataDir: dir });
    keeper = makeKeeper();
    await sweep([box], ['b1']);
    expect(pushes).toHaveLength(2);
    expect(keeper.status('b1')).toEqual(OFF);
    await sweep();
    expect(pushes.slice(1).map((p) => p.stdin)).toEqual([REMOVAL, REMOVAL]);
    expect(await repoStore.all()).toEqual({});
  });

  test('a list filled again while its box waits in the queue is served, not removed', async () => {
    await give('b1', [r(1)]);
    const gate = deferred();
    onPush = () => gate.promise;
    const running = keeper.kick(box);
    await until(() => pushes.length === 1);
    await give('b1', []);
    const waiting = keeper.kick(box);
    await give('b1', [r(2)]);
    onPush = null;
    gate.open();
    await Promise.all([running, waiting]);
    expect(pushes.map((p) => table(p.stdin))).toEqual([['repo read 1 you/billing-api'], ['repo read 1 you/shared-protos']]);
    expect(live().map((t) => t.repoIds)).toEqual([[2]]);
  });

  test('a list filled again during the removal push is not dropped, and is served next', async () => {
    await give('b1', []);
    await give('b1', [r(1)]);
    await give('b1', []);
    onPush = async () => { onPush = null; await give('b1', [r(2)]); };
    await sweep();
    expect(pushes.map((p) => p.stdin)).toEqual([REMOVAL]);
    await sweep();
    expect(table(lastStdin())).toEqual(['repo read 1 you/shared-protos']);
  });

  test('on a connection another box now serves, the entry is dropped and nothing is pushed for it', async () => {
    paths.set('b1', '/run/cm/same').set('b2', '/run/cm/same');
    await give('b1', [r(1)]);
    await sweep([box, box2]);
    await give('b1', []);
    await give('b2', [r(2)]);
    await sweep([box, box2]);
    expect(pushes.map((p) => p.box.id)).toEqual(['b1', 'b2']);
    expect(Object.keys(await repoStore.all())).toEqual(['b2']);
    expect(live().map((t) => t.repoIds)).toEqual([[2]]);
    expect(keeper.status('b1')).toEqual(OFF);
  });
});

describe('repos and accounts that cannot serve', () => {
  test('a repo no longer in the installation is left out; the others still get tokens', async () => {
    await give('b1', [r(1, 'write'), r(2, 'write')]);
    await sweep();
    youRepos().repos = [{ id: 1, full_name: 'you/billing-api', private: true }];
    accounts.invalidate();
    await keeper.kick(box);
    expect(keeper.status('b1')).toMatchObject({ state: 'fresh', notGranted: [2] });
    expect(lastStdin()).toContain('repo write 1 you/billing-api');
    expect(lastStdin()).not.toContain('shared-protos');
  });

  test('a repo taken from the installation within the minute of a read costs its account nothing else', async () => {
    await give('b1', [r(1, 'write'), r(2, 'write'), r(3)]);
    await sweep();
    youRepos().repos = [{ id: 1, full_name: 'you/billing-api', private: true }];
    await keeper.kick(box);
    expect(keeper.status('b1')).toMatchObject({ state: 'fresh', reason: null, notGranted: [2] });
    expect(table(lastStdin())).toEqual(['repo write 1 you/billing-api', 'repo read 2 your-org/site']);
    expect(logged).toEqual([]);
  });

  test('an account that turns out to be gone, or uninstalled, at that second look is treated as such', async () => {
    await give('b1', [r(1), r(3)]);
    const real = api.mintToken;
    let change = () => { gh.state.apps['123456'].installations = []; };
    api.mintToken = async (creds, ...rest) => {
      if (creds.appId === '123456' && rest[1].repositoryIds) { await change(); throw new GithubError(422, 'no such repository'); }
      return real(creds, ...rest);
    };
    keeper = makeKeeper();
    await sweep();
    expect(keeper.status('b1')).toMatchObject({ state: 'failing', account: 'you', reason: 'app not installed' });
    accounts.invalidate();
    gh.state.apps['123456'].installations = [{ id: 987654, account: YOU, suspended: false, repos: [{ id: 1, full_name: 'you/billing-api', private: true }] }];
    onLeaving = () => {}; // the keeper is in the middle of a renewal here
    change = () => accounts.disconnect(you);
    await keeper.kick(box);
    expect(keeper.status('b1')).toMatchObject({ state: 'fresh', notConnected: [1] });
  });

  test('a repo the mint answer does not name is left out too, and a token with no repo is not pushed', async () => {
    const real = api.mintToken;
    api.mintToken = async (...args) => {
      const answer = await real(...args);
      return { ...answer, repositories: answer.repositories.filter((x) => x.id === 1) };
    };
    keeper = makeKeeper();
    await give('b1', [r(1), r(2), r(3)]);
    await sweep();
    expect(table(lastStdin())).toEqual(['repo read 1 you/billing-api']);
    expect(tokensIn(lastStdin()).map((t) => t.slot)).toEqual([1]);
    expect(live().map((t) => t.repoIds)).toEqual([[1, 2]]);
    expect(keeper.status('b1')).toMatchObject({ state: 'fresh', notGranted: [2, 3] });
  });

  test('when no repo is granted any more, the box is emptied and nothing is minted', async () => {
    youRepos().repos = [];
    accounts.invalidate();
    await give('b1', [r(1, 'write')]);
    await sweep();
    expect(minted()).toEqual([]);
    expect(lastStdin()).toBe(REMOVAL);
    const none = { state: 'failing', reason: 'no repo has access', account: null };
    expect(keeper.status('b1')).toEqual({ ...none, renewedAt: clock, notGranted: [1], notConnected: [], report: REPORT });
    // Nothing failed: no line in the log and no backoff, only the next renewal.
    expect(logged).toEqual([]);
    clock += 30 * MIN - 1;
    await sweep();
    expect(pushes).toHaveLength(1);
    clock += 1;
    await sweep();
    expect(pushes).toHaveLength(2);
    expect(await keeper.pushForSetup(box)).toEqual({ target: 'github-access', ok: false, error: 'no repo has access' });
    expect(lastStdin()).toBe(REMOVAL);
    // A changed list is looked at by the very next sweep.
    await give('b1', [{ ...r(1), accountId: 'gone' }, r(2)]);
    await sweep();
    expect(pushes).toHaveLength(4);
    expect(keeper.status('b1')).toMatchObject({ ...none, notGranted: [2], notConnected: [1] });
    await give('b1', [r(1), r(3)]);
    await sweep();
    expect(keeper.status('b1')).toMatchObject({ state: 'fresh', reason: null, notGranted: [1] });
    expect(logged).toEqual([]);
  });

  test('an uninstalled account fails alone: its name in the status, the other account\'s tokens pushed', async () => {
    await give('b1', [r(1, 'write'), r(3)]);
    await sweep();
    gh.state.apps['123456'].installations = [];
    // Within the minute the accounts service still answers from its last read: GitHub refuses the mint.
    await keeper.kick(box);
    expect(keeper.status('b1')).toMatchObject({ state: 'failing', account: 'you', reason: 'Not Found', renewedAt: clock });
    expect(table(lastStdin())).toEqual(['repo read 2 your-org/site']);
    clock += 2 * MIN;
    await sweep();
    expect(keeper.status('b1')).toMatchObject({ state: 'failing', account: 'you', reason: 'app not installed', notGranted: [], notConnected: [] });
    expect(table(lastStdin())).toEqual(['repo read 2 your-org/site']);
    expect(logged).toEqual([
      '[tmuxifier] github access: billing: you: Not Found',
      '[tmuxifier] github access: billing: you: app not installed',
    ]);
  });

  test('a suspended installation reads as GitHub\'s refusal and never throws into sync', async () => {
    await give('b1', [r(1), r(3)]);
    youRepos().suspended = true;
    await expect(sweep()).resolves.toBeUndefined();
    expect(keeper.status('b1')).toMatchObject({ state: 'failing', account: 'you', reason: 'This installation has been suspended' });
    expect(table(lastStdin())).toEqual(['repo read 2 your-org/site']);
  });

  test('with several failing accounts the first in slot order is named, and nothing is pushed', async () => {
    await give('b1', [r(3), r(1)]);
    await sweep();
    youRepos().suspended = true;
    orgRepos().suspended = true;
    await keeper.kick(box);
    expect(keeper.status('b1')).toMatchObject({ state: 'failing', account: 'your-org' });
    expect(pushes).toHaveLength(1);
    // What the box has still serves until it ends.
    expect(live()).toHaveLength(2);
  });

  test('a repo of a disconnected account is left out and listed in notConnected', async () => {
    const gone = Array.from({ length: 5 }, (_, i) => ({ repoId: 100 + i, accountId: `gone-${i}`, level: 'write', fullName: 'you/old' }));
    await give('b1', [...gone, r(1)]);
    await sweep();
    expect(keeper.status('b1')).toMatchObject({ state: 'fresh', account: null, notConnected: [100, 101, 102, 103, 104] });
    expect(table(lastStdin())).toEqual(['repo read 1 you/billing-api']);
  });

  test('a name GitHub sent that is no repo name never reaches a box', async () => {
    const real = api.mintToken;
    api.mintToken = async (...args) => {
      const answer = await real(...args);
      return { ...answer, repositories: answer.repositories.map((x) => (x.id === 2 ? { ...x, fullName: 'you/x\nrepo write 1 you/y' } : x)) };
    };
    keeper = makeKeeper();
    await give('b1', [r(1), r(2)]);
    await sweep();
    expect(table(lastStdin())).toEqual(['repo read 1 you/billing-api']);
    expect(keeper.status('b1')).toMatchObject({ state: 'fresh', notGranted: [2] });
  });

  test('an account that serves again is taken up after the backoff', async () => {
    await give('b1', [r(1), r(3)]);
    youRepos().suspended = true;
    await sweep();
    expect(keeper.status('b1').state).toBe('failing');
    youRepos().suspended = false;
    clock += 30 * 1000;
    await sweep();
    expect(keeper.status('b1').state).toBe('fresh');
    expect(table(lastStdin())).toHaveLength(2);
  });

  test('a failed write plan revokes the read token of its account', async () => {
    gh.state.apps['123456'].permissions = TOKEN_PERMISSIONS.read; // the app no longer has write
    await give('b1', [r(1, 'write'), r(3)]);
    await sweep();
    // Asked once more after a new look at the account, and no more than that.
    expect(minted().map((t) => [t.appId, t.revoked])).toEqual([['123456', true], ['123456', true], ['223456', false]]);
    expect(keeper.status('b1')).toMatchObject({ state: 'failing', account: 'you', reason: 'The permissions requested are not granted to this installation.' });
    expect(tokensIn(lastStdin())).toHaveLength(1);
  });

  test('GitHub unreachable: failing, backoff 30 s then 60 s, capped at 30 min, reset by a success', async () => {
    await give('b1', [r(1)]);
    down = true;
    let asked = 0;
    const real = accounts.visible;
    accounts.visible = (id) => { asked += 1; return real(id); };
    keeper = makeKeeper();
    await sweep();
    expect(keeper.status('b1')).toMatchObject({ state: 'failing', account: 'you', reason: 'could not reach GitHub', renewedAt: null });
    for (const wait of [30, 60, 120, 240, 480, 960, 1800, 1800]) {
      const before = asked;
      clock += wait * 1000 - 1;
      await sweep();
      expect(asked, `${wait} s, early`).toBe(before);
      clock += 1;
      await sweep();
      expect(asked, `${wait} s`).toBe(before + 1);
    }
    down = false;
    await keeper.kick(box); // does not wait for the backoff
    expect(keeper.status('b1').state).toBe('fresh');
    down = true;
    await keeper.kick(box);
    down = false;
    clock += 30 * 1000;
    await sweep(); // 30 s again
    expect(keeper.status('b1').state).toBe('fresh');
  });

  test('a failure in one box never stops the others', async () => {
    await give('b1', [r(1)]);
    await give('b2', [r(2)]);
    const real = repoStore.get;
    repoStore.get = (id) => (id === 'b1' ? Promise.reject(new Error('EIO /secret/place')) : real(id));
    keeper = makeKeeper({ concurrency: 1 });
    await expect(sweep([box, box2])).resolves.toBeUndefined();
    expect(keeper.status('b2').state).toBe('fresh');
    expect(keeper.status('b1')).toMatchObject({ state: 'failing', reason: 'renewal failed' });
    expect(logged.join()).not.toContain('/secret/place');
  });
});

describe('two boxes on one connection', () => {
  beforeEach(() => { paths.set('b1', '/run/cm/same').set('b2', '/run/cm/same'); });

  test('two boxes on one ControlPath: the first with repos is served, the second reads shared', async () => {
    await give('b2', [r(2)]);
    await sweep([box, box2]);
    expect(keeper.status('b2').state).toBe('fresh'); // the first in the list has no repos
    await give('b1', [r(1)]);
    await sweep([box, box2]);
    expect(keeper.status('b1').state).toBe('fresh');
    expect(keeper.status('b2')).toMatchObject({ state: 'shared', reason: 'shares a connection with billing' });
    expect(await keeper.pushForSetup(box2)).toEqual({ target: 'github-access', ok: false, error: 'shares a connection with billing' });
    await keeper.kick(box2);
    expect(pushes.map((p) => p.box.id)).toEqual(['b2', 'b1']);
  });

  test('before any sync the order is the list\'s, not the one the boxes were seen in', async () => {
    const listed = [box, box2];
    keeper = makeKeeper({ listBoxes: async () => listed });
    await give('b1', [r(1)]);
    await give('b2', [r(2)]);
    expect(await keeper.pushForSetup(box2)).toEqual({ target: 'github-access', ok: false, error: 'shares a connection with billing' });
    expect(await keeper.pushForSetup(box)).toEqual({ target: 'github-access', ok: true });
    expect(pushes.map((p) => p.box.id)).toEqual(['b1']);
    expect(keeper.status('b1').state).toBe('fresh');
    expect(keeper.status('b2')).toMatchObject({ state: 'shared', reason: 'shares a connection with billing' });
    // From the first sync on, its own order counts.
    await sweep([box2, box]);
    expect(keeper.status('b2').state).toBe('fresh');
    expect(keeper.status('b1').state).toBe('shared');
  });

  test('a box removed before any sync is no holder', async () => {
    let listed = [box, box2];
    keeper = makeKeeper({ listBoxes: async () => listed });
    await give('b1', [r(1)]);
    await give('b2', [r(2)]);
    await keeper.pushForSetup(box);
    listed = [box2];
    await keeper.boxRemoved('b1');
    expect(await keeper.pushForSetup(box2)).toEqual({ target: 'github-access', ok: true });
  });

  test('a box that stops being served loses its tokens, and is due when it is served again', async () => {
    await give('b2', [r(2)]);
    await sweep([box, box2]);
    await give('b1', [r(1)]);
    down = true; // the new holder cannot push yet
    await sweep([box, box2]);
    expect(keeper.status('b2')).toMatchObject({ state: 'shared', reason: 'shares a connection with billing' });
    down = false;
    clock += 30 * 1000;
    await sweep([box, box2]);
    expect(live().map((t) => t.repoIds)).toEqual([[1]]);
    clock += 10 * MIN;
    await give('b1', []);
    await sweep([box, box2]);
    expect(keeper.status('b2').state).toBe('fresh');
  });

  test('its tokens go at that very sync, and a holder that never pushed changes nothing', async () => {
    await give('b2', [r(2)]);
    await sweep([box, box2]);
    await give('b1', [r(1)]);
    answers.push(refused('failed'));
    settingUp.add('b1');
    await sweep([box, box2]);
    expect(keeper.status('b2').state).toBe('shared');
    expect(live()).toEqual([]);
    await give('b1', []);
    answers.length = 0;
    await sweep([box, box2]);
    expect(keeper.status('b2').state).toBe('fresh');
    expect(pushes.map((p) => p.box.id)).toEqual(['b2', 'b2']);
  });

  // Box `b2` has minted and not pushed when `b1`, before it in the list, gets repos.
  const overtake = async () => {
    const gate = deferred();
    const real = api.mintToken;
    api.mintToken = async (...args) => {
      const answer = await real(...args);
      if (args[2].repositoryIds?.[0] === 2) await gate.promise;
      return answer;
    };
    keeper = makeKeeper();
    await give('b2', [r(2)]);
    const syncing = sweep([box, box2]);
    await until(() => minted().length === 1);
    await give('b1', [r(1)]);
    await keeper.kick(box);
    return async () => { gate.open(); await syncing; };
  };

  test('a box overtaken while it was minting does not push over the holder', async () => {
    const finish = await overtake();
    await finish();
    expect(pushes.map((p) => p.box.id)).toEqual(['b1']);
    expect(live().map((t) => t.repoIds)).toEqual([[1]]);
    expect(keeper.status('b1').state).toBe('fresh');
    expect(keeper.status('b2')).toMatchObject({ state: 'shared', reason: 'shares a connection with billing' });
    expect(logged).toEqual([]);
  });

  test('a removal overtaken while it waited for its turn is dropped, not pushed', async () => {
    await give('b2', [r(2)]);
    await sweep([box, box2]);
    const gate = deferred();
    onPush = () => gate.promise;
    const slow = keeper.kick(box2);
    await until(() => pushes.length === 2);
    await give('b2', []);
    await give('b1', [r(1)]);
    await give('b1', []);
    const removing = keeper.kick(box); // queued behind the push of b2
    await settle();
    await give('b2', [r(2)]);
    onPush = null;
    gate.open();
    await Promise.all([slow, removing]);
    expect(pushes.map((p) => p.box.id)).toEqual(['b2', 'b2']);
    expect(Object.keys(await repoStore.all())).toEqual(['b2']);
    expect(keeper.status('b1')).toEqual(OFF);
  });

  test('a box served again pushes again, though its own tokens are young', async () => {
    await give('b2', [r(2)]);
    await sweep([box, box2]);
    await give('b1', [r(1)]);
    await sweep([box, box2]);
    await give('b1', []);
    await sweep([box, box2]);
    expect(pushes.map((p) => p.box.id)).toEqual(['b2', 'b1', 'b2']);
    expect(keeper.status('b2').state).toBe('fresh');
  });

  test('so does one whose files a failed push of the other may have touched', async () => {
    await give('b2', [r(2)]);
    await sweep([box, box2]);
    await give('b1', [r(1)]);
    answers.push(refused('failed'));
    await sweep([box, box2]);
    await give('b1', []);
    await sweep([box, box2]);
    expect(pushes.map((p) => p.box.id)).toEqual(['b2', 'b1', 'b2']);
  });

  test('they never push at once, and the wait after a timeout holds for both', async () => {
    await give('b1', [r(1)]);
    await sweep([box, box2]);
    const gate = deferred();
    onPush = () => gate.promise;
    answers.push(TIMED_OUT);
    const first = keeper.kick(box);
    await until(() => pushes.length === 2);
    await give('b1', []);
    await give('b2', [r(2)]);
    const second = keeper.kick(box2);
    await until(() => live().some((t) => t.repoIds[0] === 2));
    await settle();
    expect(pushes).toHaveLength(2);
    onPush = null;
    gate.open();
    await Promise.all([first, second]);
    expect(pushes).toHaveLength(2);
    clock += 2 * MIN;
    await sweep([box, box2]);
    expect(pushes.at(-1).box.id).toBe('b2');
  });

  test('an unresolved connection is not pushed to', async () => {
    paths.set('b1', null);
    await give('b1', [r(1)]);
    await sweep([box, box2]);
    expect(keeper.status('b1')).toMatchObject({ state: 'failing', reason: 'connection not resolved' });
    expect(minted()).toEqual([]);
  });
});

describe('the push', () => {
  test('a kick during a sync renewal does not mint twice at once', async () => {
    await give('b1', [r(1)]);
    const gate = deferred();
    onPush = () => gate.promise;
    const syncing = sweep();
    await until(() => pushes.length === 1);
    const kicked = keeper.kick(box);
    const setup = keeper.pushForSetup(box);
    await settle();
    expect(minted()).toHaveLength(1);
    onPush = null;
    gate.open();
    await Promise.all([syncing, kicked, setup]);
    expect(gh.state.log.filter((l) => l.method === 'PUSH' || l.path.endsWith('/access_tokens')).map((l) => l.method))
      .toEqual(['POST', 'PUSH', 'POST', 'PUSH', 'POST', 'PUSH']);
  });

  test('a failed push revokes the new tokens and remembers the old ones', async () => {
    await give('b1', [r(1), r(2)]);
    await sweep();
    const renewedAt = clock;
    clock += 30 * MIN;
    answers.push(refused('failed'));
    await sweep();
    expect(minted().map((t) => t.revoked)).toEqual([false, true]);
    expect(keeper.status('b1')).toMatchObject({ state: 'failing', reason: 'could not write on the box', renewedAt, report: REPORT });
    await keeper.boxRemoved('b1');
    expect(live()).toEqual([]);
  });

  test('a kick that failed leaves the box due, though its tokens are young', async () => {
    await give('b1', [r(1)]);
    await sweep();
    answers.push(refused('failed'));
    await keeper.kick(box);
    clock += 30 * 1000;
    await sweep();
    expect(pushes).toHaveLength(3);
    expect(keeper.status('b1').state).toBe('fresh');
  });

  test('after a timeout nothing is pushed to the box for 120 seconds', async () => {
    await give('b1', [r(1)]);
    answers.push(TIMED_OUT);
    await sweep();
    expect(live()).toEqual([]);
    const failing = keeper.status('b1');
    expect(failing).toMatchObject({ state: 'failing', reason: 'push timed out' });
    const count = minted().length;
    clock += 2 * MIN - 1;
    await sweep();
    await keeper.kick(box);
    expect(await keeper.pushForSetup(box)).toEqual({ target: 'github-access', ok: false, error: 'box busy' });
    // Another address may be the same machine: the wait is the box's as well as the connection's.
    await keeper.kick({ ...box, host: '192.168.1.99' });
    expect(minted()).toHaveLength(count);
    expect(keeper.status('b1')).toEqual(failing);
    await sweep([box], ['b1']);
    await keeper.pushForSetup(box);
    expect(keeper.status('b1').state).toBe('stale');
    clock += 1;
    await sweep();
    expect(pushes).toHaveLength(2);
    expect(keeper.status('b1').state).toBe('fresh');
  });

  test('nothing the box says reaches the status or the log', async () => {
    await give('b1', [r(1)]);
    const evil = '<img src=x> evil \u001b[31m';
    const cases = [
      [{ ok: false, code: 1, stdout: evil, stderr: evil, error: evil }, 'push failed'],
      [{ ok: false, code: 255, stdout: evil, stderr: `${evil}\nfailed\n`, error: evil }, 'push failed'],
      [{ ok: false, code: 1, stdout: evil, stderr: `${evil}\ntoString\n`, error: evil }, 'push failed'],
      [{ ok: false, code: 1, stdout: evil, stderr: `failed\n${evil}`, error: evil }, 'push failed'],
      [{ ok: false, code: 1, stdout: evil, stderr: `${evil}\nincomplete\n`, error: evil }, 'the push was cut off'],
      [refused('invalid'), 'the box refused the push'],
      [refused('unsupported'), 'the shell of the box cannot run the push'],
      [refused('failed'), 'could not write on the box'],
      [{ ok: false, error: evil }, 'push failed'],
      [{ ok: true, code: 0, stdout: evil, stderr: evil }, 'push failed'],
      [{ ok: true, code: 0, stdout: `${REPORT_LINE}__GHACCESS__ gh=${evil}\n`, stderr: '' }, 'push failed'],
      [{ ok: false, code: 124, stdout: evil, stderr: evil, error: evil }, 'push timed out'],
    ];
    for (const [answer, reason] of cases) {
      answers.push(answer);
      await keeper.kick(box);
      const status = keeper.status('b1');
      expect(status, reason).toMatchObject({ state: 'failing', reason, report: null });
      expect(JSON.stringify(status)).not.toContain('evil');
      expect(logged.at(-1)).toBe(`[tmuxifier] github access: billing: ${reason}`);
    }
    expect(logged).toHaveLength(cases.length);
    clock += 2 * MIN;
    answers.push({ ...DONE, stdout: `${evil}\n${REPORT_LINE}` });
    await keeper.kick(box);
    expect(keeper.status('b1')).toMatchObject({ state: 'fresh', report: REPORT });
  });

  test('a runStdin that throws, or box pieces that cannot be read, is a failed push', async () => {
    await give('b1', [r(1)]);
    onPush = () => { throw new Error('evil'); };
    await sweep();
    expect(keeper.status('b1')).toMatchObject({ state: 'failing', reason: 'push failed' });
    expect(live()).toEqual([]);
    onPush = null;
    let broken = true;
    keeper = makeKeeper({ readAssets: async () => { if (broken) throw new Error('ENOENT'); return ASSETS; } });
    await sweep();
    expect(keeper.status('b1')).toMatchObject({ state: 'failing', reason: 'push failed' });
    broken = false;
    await keeper.kick(box);
    expect(keeper.status('b1').state).toBe('fresh');
  });

  test('no token or key reaches the log or the status', async () => {
    await give('b1', [r(1, 'write'), r(3)]);
    await sweep();
    const seen = [JSON.stringify(keeper.status('b1'))];
    answers.push({ ok: false, code: 1, stdout: lastStdin(), stderr: lastStdin(), error: lastStdin() });
    await keeper.kick(box);
    seen.push(JSON.stringify(keeper.status('b1')));
    youRepos().suspended = true;
    await keeper.kick(box);
    down = true;
    await keeper.kick(box);
    seen.push(JSON.stringify(keeper.status('b1')), ...logged);
    expect(logged).toHaveLength(3);
    const text = seen.join('\n');
    for (const { token } of minted()) expect(text).not.toContain(token.slice(0, 20));
    expect(text).not.toContain('ghs_');
    expect(text).not.toContain('PRIVATE KEY');
  });
});

describe('setup', () => {
  test('wants: repos on the list, and one of their accounts connected', async () => {
    expect(await keeper.wants('b1')).toBe(false);
    await give('b1', [{ ...r(1), accountId: 'gone' }]);
    expect(await keeper.wants('b1')).toBe(false);
    await give('b1', [{ ...r(1), accountId: 'gone' }, r(2)]);
    expect(await keeper.wants('b1')).toBe(true);
    await give('b1', []);
    expect(await keeper.wants('b1')).toBe(false);
  });

  test('wants: a connected account counts though its app is suspended or GitHub is down', async () => {
    await give('b1', [r(1)]);
    youRepos().suspended = true;
    accounts.invalidate();
    await accounts.list(); // the saved installation is gone now
    expect(await accounts.credsFor(you)).toBeNull();
    expect(await keeper.wants('b1')).toBe(true);
    expect(await keeper.pushForSetup(box)).toEqual({ target: 'github-access', ok: false, error: 'app not installed' });
    accounts.invalidate();
    down = true;
    expect(await keeper.wants('b1')).toBe(true);
    await give('b1', [{ ...r(1), accountId: 'gone' }]);
    expect(await keeper.wants('b1')).toBe(false);
    await give('b1', [r(3)]);
    expect(await keeper.wants('b1')).toBe(true);
  });

  test('pushForSetup waits for neither the job, the backoff nor the sweep', async () => {
    await give('b1', [r(1)]);
    settingUp.add('b1');
    await sweep([box], ['b1']);
    expect(await keeper.pushForSetup(box)).toEqual({ target: 'github-access', ok: true });
    expect(keeper.status('b1').state).toBe('fresh');
    down = true;
    clock += 2 * MIN;
    expect(await keeper.pushForSetup(box)).toEqual({ target: 'github-access', ok: false, error: 'could not reach GitHub' });
    down = false;
    expect(await keeper.pushForSetup(box)).toEqual({ target: 'github-access', ok: true });
  });

  test('pushForSetup is not ok when one account failed, and never throws', async () => {
    await give('b1', [r(1), r(3)]);
    youRepos().suspended = true;
    expect(await keeper.pushForSetup(box)).toEqual({ target: 'github-access', ok: false, error: 'This installation has been suspended' });
    expect(pushes).toHaveLength(1);
    repoStore.get = async () => { throw new Error('EIO'); };
    expect(await keeper.pushForSetup(box)).toEqual({ target: 'github-access', ok: false, error: 'renewal failed' });
    expect(await keeper.pushForSetup(box2)).toMatchObject({ ok: false });
  });
});

describe('boxes and accounts that go', () => {
  test('boxRemoved revokes and runs nothing on the box', async () => {
    await give('b1', [r(1, 'write')]);
    await sweep();
    await repoStore.removeBox('b1');
    await keeper.boxRemoved('b1');
    expect(minted()).toHaveLength(2);
    expect(live()).toEqual([]);
    expect(pushes).toHaveLength(1);
    expect(keeper.status('b1')).toEqual(OFF);
    await expect(keeper.boxRemoved('nobody')).resolves.toBeUndefined();
  });

  const deletes = () => gh.state.log.filter((l) => l.method === 'DELETE').length;

  test('a revoke GitHub did not confirm at a removal is asked again on the backoff, by any sweep', async () => {
    await give('b1', [r(1, 'write')]);
    await give('b2', [r(3)]);
    await sweep([box, box2]);
    down = true;
    await expect(keeper.boxRemoved('b1')).resolves.toBeUndefined();
    await expect(keeper.accountRemoved(org)).resolves.toBeUndefined();
    expect(live()).toHaveLength(3);
    clock += 30 * 1000;
    await sweep([]); // refused a second time: the wait is a minute now
    down = false;
    forgetLog();
    clock += MIN - 1;
    await sweep([]);
    expect(deletes()).toBe(0);
    clock += 1;
    await sweep([]);
    expect(deletes()).toBe(3);
    expect(live()).toEqual([]);
    clock += 30 * MIN;
    await sweep([]); // confirmed: forgotten
    expect(deletes()).toBe(3);
    expect(logged).toEqual([]);
  });

  test('one that has ended by itself is dropped without a request', async () => {
    await give('b1', [r(1)]);
    await sweep();
    down = true;
    await keeper.boxRemoved('b1');
    down = false;
    forgetLog();
    clock += 60 * MIN;
    await sweep([]);
    expect(gh.state.log).toEqual([]);
    expect(live()).toHaveLength(1);
  });

  test('so is one made by a renewal that outlived its box', async () => {
    await give('b1', [r(1)]);
    const gate = deferred();
    const real = api.mintToken;
    api.mintToken = async (...args) => { const answer = await real(...args); await gate.promise; return answer; };
    keeper = makeKeeper();
    const syncing = sweep();
    await until(() => minted().length === 1);
    await keeper.boxRemoved('b1');
    down = true;
    gate.open();
    await syncing;
    expect(live()).toHaveLength(1);
    down = false;
    clock += 30 * 1000;
    await sweep([]);
    expect(live()).toEqual([]);
  });

  test('a removal and a sweep at once ask for a token once', async () => {
    await give('b1', [r(1)]);
    await sweep();
    forgetLog();
    await Promise.all([keeper.boxRemoved('b1'), sweep([])]);
    expect(deletes()).toBe(1);
    expect(live()).toEqual([]);
  });

  test('a box removed while its tokens are minted is not pushed to, and they are revoked', async () => {
    await give('b1', [r(1)]);
    const gate = deferred();
    const real = api.mintToken;
    api.mintToken = async (...args) => { const answer = await real(...args); await gate.promise; return answer; };
    keeper = makeKeeper();
    const syncing = sweep();
    await until(() => minted().length === 1);
    const removing = keeper.boxRemoved('b1');
    gate.open();
    await Promise.all([syncing, removing]);
    expect(pushes).toEqual([]);
    expect(live()).toEqual([]);
    expect(keeper.status('b1')).toEqual(OFF);
  });

  test('a removal forgets the backoff', async () => {
    await give('b1', [r(1)]);
    answers.push(refused('failed'));
    await sweep();
    await keeper.boxRemoved('b1');
    await sweep();
    expect(keeper.status('b1').state).toBe('fresh');
  });

  test('accountRemoved revokes only that account\'s tokens', async () => {
    await give('b1', [r(1, 'write'), r(3)]);
    await give('b2', [r(4)]);
    await sweep([box, box2]);
    await accounts.disconnect(you);
    expect(live().map((t) => t.appId)).toEqual(['223456', '223456']);
    await sweep([box, box2]);
    expect(pushes.map((p) => p.box.id).sort()).toEqual(['b1', 'b1', 'b2']);
    expect(table(lastStdin())).toEqual(['repo read 1 your-org/site']);
    expect(keeper.status('b1')).toMatchObject({ state: 'fresh', notConnected: [1] });
  });

  test('an account that leaves does not wait for a box that has nothing of it', async () => {
    await give('b1', [r(1)]);
    await give('b2', [r(4)]);
    await sweep([box, box2]);
    const gate = deferred();
    onPush = (push) => (push.box.id === 'b2' ? gate.promise : null);
    const hung = keeper.kick(box2);
    await until(() => pushes.length === 3);
    await keeper.accountRemoved(you);
    expect(live().every((t) => t.appId === '223456')).toBe(true);
    // Its own box is waited for: that renewal may be making one more token.
    let left = false;
    const leaving = keeper.accountRemoved(org).then(() => { left = true; });
    await settle();
    expect(left).toBe(false);
    gate.open();
    await Promise.all([hung, leaving]);
    expect(live()).toEqual([]);
  });

  test('a box whose list no longer names the account is waited for while it holds a token of it', async () => {
    await give('b1', [r(1), r(3)]);
    await sweep();
    settingUp.add('b1');
    down = true;
    await give('b1', [r(3)]);
    await sweep(); // the tokens are to go, and GitHub does not answer
    down = false;
    settingUp.clear();
    const gate = deferred();
    onPush = () => gate.promise;
    const pushing = keeper.kick(box);
    await until(() => pushes.length === 2);
    let left = false;
    const leaving = keeper.accountRemoved(you).then(() => { left = true; });
    await settle();
    expect(left).toBe(false);
    gate.open();
    await Promise.all([pushing, leaving]);
    expect(live().every((t) => t.appId === '223456')).toBe(true);
  });

  test('an account connected again serves the lists that still name it, at the next sweep', async () => {
    await give('b1', [r(1, 'write'), r(2)]);
    await sweep();
    await accounts.disconnect(you);
    await sweep();
    expect(keeper.status('b1')).toMatchObject({ state: 'failing', reason: 'no repo has access', notConnected: [1, 2] });
    expect(lastStdin()).toBe(REMOVAL);
    // A new app of the same owner, given one of the two repos: that is all the box gets.
    gh.state.apps['323456'] = {
      ...gh.state.apps['123456'], slug: 'second', name: 'second',
      installations: [{ id: 987655, account: YOU, suspended: false, repos: [{ id: 1, full_name: 'you/billing-api', private: true }] }],
    };
    forget();
    const again = await accounts.connectPasted({ appId: '323456', privateKey: keys.privateKey });
    expect(again.id).toBe(you);
    await sweep();
    expect(keeper.status('b1')).toMatchObject({ state: 'fresh', notGranted: [2], notConnected: [] });
    expect(table(lastStdin())).toEqual(['repo write 1 you/billing-api']);
    expect(live().map((t) => [t.appId, t.repoIds])).toEqual([['323456', [1]], ['323456', [1]]]);
  });

  test('an account leaves though GitHub refuses the revoke, and its boxes are due', async () => {
    await give('b1', [r(1)]);
    await sweep();
    down = true;
    await expect(keeper.accountRemoved(you)).resolves.toBeUndefined();
    down = false;
    forgetLog();
    await sweep(); // the account is still in the store here: due all the same
    expect(gh.state.log.map((l) => l.method)).toEqual(['POST', 'PUSH']);
  });

  test('a box that was long failing for the account is served at the next sweep', async () => {
    await give('b1', [r(1), r(3)]);
    await give('b2', [r(4)]);
    youRepos().suspended = true;
    for (const wait of [0, 30, 60, 120, 240, 480, 960]) {
      clock += wait * 1000;
      await sweep();
    }
    answers.push(refused('failed'));
    await keeper.kick(box2);
    expect(keeper.status('b1')).toMatchObject({ state: 'failing', account: 'you' });
    await accounts.disconnect(you);
    const count = pushes.length;
    await sweep([box, box2]);
    expect(keeper.status('b1')).toMatchObject({ state: 'fresh', account: null, notConnected: [1] });
    expect(pushes.slice(count).map((p) => p.box.id)).toEqual(['b1']); // the other box still backs off
  });

  test('so is one that never got a token', async () => {
    await give('b1', [r(1)]);
    youRepos().suspended = true;
    await sweep();
    await accounts.disconnect(you);
    await sweep();
    expect(keeper.status('b1')).toMatchObject({ state: 'failing', account: null, reason: 'no repo has access', notConnected: [1] });
  });

  test('a token minted while its account was leaving is revoked too', async () => {
    await give('b1', [r(1)]);
    const gate = deferred();
    const real = api.mintToken;
    api.mintToken = async (...args) => { const answer = await real(...args); await gate.promise; return answer; };
    keeper = makeKeeper();
    const syncing = sweep();
    await until(() => minted().length === 1);
    const leaving = accounts.disconnect(you);
    await settle();
    expect(live()).toHaveLength(1); // the keeper does not have it yet
    gate.open();
    await Promise.all([syncing, leaving]);
    expect(live()).toEqual([]);
    await sweep();
    expect(lastStdin()).toBe(REMOVAL);
  });

  test('a box whose tokens were revoked during their push is due again', async () => {
    await give('b1', [r(1)]);
    const gate = deferred();
    onPush = () => gate.promise;
    const syncing = sweep();
    await until(() => pushes.length === 1);
    const leaving = keeper.accountRemoved(you);
    await until(() => live().length === 0);
    onPush = null;
    gate.open();
    await Promise.all([syncing, leaving]);
    await sweep(); // the account could not be deleted after all, and serves on
    expect(pushes).toHaveLength(2);
    expect(live()).toHaveLength(1);
  });

  test('a token minted between accountRemoved and the end of the account goes at the next sweep', async () => {
    await give('b1', [r(1), r(3)]);
    await sweep();
    betweenRemovals = () => sweep();
    await accounts.disconnect(you);
    expect(live().filter((t) => t.appId === '123456')).toHaveLength(1);
    await sweep();
    expect(live().every((t) => t.appId === '223456')).toBe(true);
  });
});

// Real time: what is awaited here crosses a socket of the stand-in.
async function until(condition) {
  for (let i = 0; i < 400; i += 1) {
    if (condition()) return;
    await new Promise((res) => { setTimeout(res, 5); });
  }
  throw new Error('it never came to that');
}
const settle = () => new Promise((res) => { setTimeout(res, 50); });
