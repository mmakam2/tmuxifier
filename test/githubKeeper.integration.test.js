import { afterEach, beforeEach, expect, test } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setupLocalBox } from './helpers/localBox.js';
import { startFakeGithub } from './helpers/fakeGithub.js';
import { sshRun, sshRunStdin } from '../src/server/sshRun.js';
import { createBoxActions } from '../src/server/boxActions.js';
import { createSecretBox } from '../src/server/secretBox.js';
import { createControlPathResolver } from '../src/server/sshControlPath.js';
import { createGithubAccountStore } from '../src/server/githubAccountStore.js';
import { createGithubAccounts } from '../src/server/githubAccounts.js';
import { createGithubApi } from '../src/server/githubApi.js';
import { createGithubBoxRepoStore } from '../src/server/githubBoxRepoStore.js';
import { createGithubKeeper } from '../src/server/githubKeeper.js';
import { GH_DIR } from '../src/server/githubBoxPush.js';
import { TOKEN_PERMISSIONS } from '../src/server/githubRules.js';

// The whole way: a status sweep, the stand-in GitHub, real ssh to the isolated box of
// test/helpers/localBox.js, and real `git` there asking the installed helper.

const asset = (name) => fs.readFileSync(new URL(`../src/server/assets/${name}`, import.meta.url), 'utf8');

let lb;
let gh;
let box;
let actions;
let repoStore;
let accountId;
let keeper;

beforeEach(async () => {
  lb = await setupLocalBox();
  const pair = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  });
  const owner = { id: 1001, login: 'you', type: 'User' };
  gh = await startFakeGithub({
    apps: {
      123456: {
        publicKey: pair.publicKey, slug: 'tmuxifier-you', name: 'tmuxifier-you', owner,
        installations: [{
          id: 987654, account: owner, suspended: false,
          repos: [
            { id: 1, full_name: 'you/billing-api', private: true },
            { id: 2, full_name: 'you/shared-protos', private: true },
          ],
        }],
      },
    },
  });
  const run = (argv, opts) => sshRun(argv, { ...opts, env: lb.env });
  // The isolated box brings its own ssh config; ssh -G opens no connection for this path.
  const sshOpts = { sshConfigFile: lb.sshConfigFile, controlDir: path.join(lb.home, 'cm') };
  actions = createBoxActions({
    run,
    runStdin: (argv, input, opts) => sshRunStdin(argv, input, { ...opts, env: lb.env }),
    sshConfigFile: lb.sshConfigFile,
  });
  box = { id: 'b1', label: 'local', host: lb.box.host, sessionName: lb.session };
  const dataDir = path.join(lb.home, 'server-data');
  const api = createGithubApi({ baseUrl: gh.url });
  const accounts = createGithubAccounts({
    store: createGithubAccountStore({ dataDir, secretBox: createSecretBox('test-cookie') }), api,
  });
  accountId = (await accounts.connectPasted({ appId: '123456', privateKey: pair.privateKey })).id;
  repoStore = createGithubBoxRepoStore({ dataDir });
  keeper = createGithubKeeper({
    repoStore,
    accounts,
    api,
    runStdin: actions.execScriptStdin,
    controlPathOf: createControlPathResolver({ run, sshOpts }),
    setupRunning: () => false,
    readAssets: async () => ({ helper: asset('tmuxifier-git-credential.sh'), wrapper: asset('tmuxifier-gh-wrapper.sh') }),
  });
});
afterEach(async () => {
  await gh?.close();
  await lb?.cleanup();
});

const passwordFor = async (repo) => {
  const cmd = 'export GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=true; git credential fill';
  const res = await actions.execScriptStdin(box, cmd, Buffer.from(`url=https://github.com/${repo}\n\n`));
  return /^password=(.*)$/m.exec(res.stdout)?.[1];
};
const sweep = () => keeper.sync([box], { b1: { reachable: true } });

test('one sweep puts tokens on the box that git there answers with; an emptied list takes them away', async () => {
  await repoStore.set('b1', {
    repos: [
      { repoId: 1, accountId, level: 'write', fullName: 'you/billing-api' },
      { repoId: 2, accountId, level: 'read', fullName: 'you/shared-protos' },
    ],
  });
  await sweep();
  expect(keeper.status('b1')).toMatchObject({ state: 'fresh', reason: null, report: { git: true, include: 'moved' } });

  const write = gh.state.tokens.get(await passwordFor('you/billing-api.git'));
  expect(write).toMatchObject({ repoIds: [1], permissions: TOKEN_PERMISSIONS.write, revoked: false });
  const read = gh.state.tokens.get(await passwordFor('you/shared-protos.git'));
  expect(read).toMatchObject({ repoIds: [1, 2], permissions: TOKEN_PERMISSIONS.read, revoked: false });

  await repoStore.set('b1', { repos: [] });
  await sweep();
  expect(keeper.status('b1').state).toBe('off');
  expect([write.revoked, read.revoked]).toEqual([true, true]);
  expect(await passwordFor('you/billing-api.git')).toBe(''); // the askpass stand-in's, not a helper's
  expect(fs.readdirSync(path.join(lb.home, GH_DIR)).sort()).toEqual(['git-credential', 'gitconfig']);
  expect(await repoStore.all()).toEqual({});
}, 30000);
