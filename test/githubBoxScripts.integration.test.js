import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

// The two box-side scripts that decide which GitHub token a call gets, run for real: the
// credential helper by hand and through real `git credential fill`, the `gh` wrapper in front of a
// stand-in `gh` that prints the GH_TOKEN and the arguments it was given. Every case runs under
// `sh` and, when it is installed, under `zsh` (`zsh <script>`, zsh's own mode).
//
// Every child gets an environment built here, never process.env: a temp HOME, no git config of the
// runner's, and a PATH of the test's own folders only. The system tools are symlinked one by one
// into `tools/`, so a real `gh` in /usr/bin is out of reach and no test can call GitHub.

const asset = (name) => fileURLToPath(new URL(`../src/server/assets/${name}`, import.meta.url));
const HELPER = asset('tmuxifier-git-credential.sh');
const WRAPPER = asset('tmuxifier-gh-wrapper.sh');

const SYSTEM_DIRS = ['/usr/bin', '/bin', '/usr/local/bin', '/opt/homebrew/bin'];
const systemTool = (name) => SYSTEM_DIRS.map((d) => path.join(d, name)).find((f) => fs.existsSync(f));
const TOOLS = ['sh', 'zsh', 'git', 'tr', 'date', 'readlink', 'cat'];

// The shape of a real token (about 390 characters, `ghs_`, with `.` and `-`), made up here.
const fakeToken = (tag) => `ghs_${tag}.${'aB3-x_9.'.repeat(48)}${tag}-`;
const TOKENS = { R1: fakeToken('R1'), W1: fakeToken('W1'), R2: fakeToken('R2'), W2: fakeToken('W2') };
const nameOf = (token) => Object.keys(TOKENS).find((k) => TOKENS[k] === token) ?? token;

const TABLE = [
  'read 1 you/shared-protos',
  'write 1 you/billing-api',
  'read 2 your-org/ops',
  'write 2 your-org/Deploy.Tools',
];

const NO_ACCESS = (repo) => `tmuxifier: no access to ${repo} from this box (not on its repo list, or its GitHub account is failing): see the box's Repos in Tmuxifier\n`;
const NOT_RENEWED = "tmuxifier: this box's GitHub access was not renewed; check the box in Tmuxifier\n";
const now = () => Math.floor(Date.now() / 1000);

// What a shell sets by itself in whatever it runs (LOGNAME: zsh).
const SHELLS_OWN = ['PWD', 'OLDPWD', 'SHLVL', '_', 'LOGNAME'];

const SHELLS = [['sh', '/bin/sh'], ['zsh', systemTool('zsh')]].filter(([, file]) => file);

describe.each(SHELLS)('under %s', (_name, shell) => {
  let root;
  let home;
  let dir;
  let tools;
  let wrapperDir;
  let ghDir;
  let work;
  const stderrs = [];

  const put = (name, text) => fs.writeFileSync(path.join(dir, name), text, { mode: 0o600 });
  const drop = (name) => fs.rmSync(path.join(dir, name));
  const exe = (file, text) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, { mode: 0o755 });
  };

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tmx-ghbox-')));
    home = path.join(root, 'home');
    dir = path.join(home, '.tmuxifier-auth/github');
    tools = path.join(root, 'tools');
    wrapperDir = path.join(home, '.local/bin');
    ghDir = path.join(root, 'real');
    work = path.join(root, 'work');
    for (const d of [dir, tools, wrapperDir, work]) fs.mkdirSync(d, { recursive: true });
    for (const t of TOOLS) if (systemTool(t)) fs.symlinkSync(systemTool(t), path.join(tools, t));
    fs.copyFileSync(WRAPPER, path.join(wrapperDir, 'gh'));
    fs.chmodSync(path.join(wrapperDir, 'gh'), 0o755);
    exe(path.join(ghDir, 'gh'), [
      '#!/bin/sh',
      'printf \'GH_TOKEN=%s\\n\' "${GH_TOKEN-<unset>}"',
      'for a in "$@"; do printf \'arg=%s\\n\' "$a"; done',
      '',
    ].join('\n'));
    put('repos', `${TABLE.join('\n')}\n`);
    for (const [k, v] of Object.entries(TOKENS)) put(`token-${k[1]}-${k[0] === 'W' ? 'write' : 'read'}`, `${v}\n`);
    put('expires', `${now() + 1800}\n`);
    stderrs.length = 0;
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
    // Whatever a case was about, no token (nor a recognisable part of one) reached stderr.
    for (const s of stderrs) expect(s).not.toContain('ghs_');
  });

  const env = (extra = {}) => ({
    HOME: home,
    PATH: [wrapperDir, ghDir, tools].join(':'),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    ...extra,
  });
  // detached: a session of its own, so no child has a controlling terminal to prompt on.
  const run = (cmd, args, opts = {}) => {
    const r = spawnSync(cmd, args, {
      cwd: work, encoding: 'utf8', timeout: 15000, detached: true, ...opts, env: env(opts.env),
    });
    expect(r.error).toBeUndefined();
    stderrs.push(r.stderr);
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  };

  describe('the credential helper', () => {
    const helper = (input, op = 'get', opts = {}) => run(shell, [HELPER, op], { input, ...opts });
    const ask = (repoPath) => `protocol=https\nhost=github.com\npath=${repoPath}\n`;
    const answer = (key) => ({
      status: 0, stdout: `username=x-access-token\npassword=${TOKENS[key]}\n`, stderr: '',
    });
    const refused = (stderr) => ({ status: 0, stdout: 'quit=true\n', stderr });
    const silent = { status: 0, stdout: '', stderr: '' };

    const fill = (url) => run(systemTool('git'), [
      '-c', 'credential.helper=', '-c', `credential.helper=!'${shell}' '${HELPER}'`,
      '-c', 'credential.useHttpPath=true', 'credential', 'fill',
    ], { input: `url=${url}\n\n` });
    const password = (r) => nameOf(/^password=(.*)$/m.exec(r.stdout)?.[1]);

    test('through git: a Write repo gets the write token, a Read repo the read token, of its own slot', () => {
      expect(password(fill('https://github.com/you/billing-api.git'))).toBe('W1');
      expect(password(fill('https://github.com/you/shared-protos.git'))).toBe('R1');
      expect(password(fill('https://github.com/your-org/deploy.tools.git'))).toBe('W2');
      const r = fill('https://github.com/your-org/ops.git');
      expect(password(r)).toBe('R2');
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('username=x-access-token\n');
    });

    test('owner and name compare without case, with or without .git', () => {
      for (const p of ['you/billing-api', 'you/billing-api.git', 'You/Billing-API.git', 'YOU/BILLING-API', 'you/billing-api/', 'you/billing-api.git/']) {
        expect(helper(ask(p)), p).toEqual(answer('W1'));
      }
      expect(helper(ask('YOUR-ORG/deploy.tools'))).toEqual(answer('W2'));
    });

    test('the repo is the first two segments of the path: a Git LFS path is its repo', () => {
      for (const p of ['you/billing-api.git/info/lfs', 'you/billing-api/info/lfs', 'You/Billing-API.git/info/lfs/objects/batch']) {
        expect(helper(ask(p)), p).toEqual(answer('W1'));
      }
      expect(helper(ask('you/shared-protos.git/info/lfs'))).toEqual(answer('R1'));
      expect(password(fill('https://github.com/your-org/ops.git/info/lfs'))).toBe('R2');
      expect(helper(ask('stranger/thing.git/info/lfs'))).toEqual(refused(NO_ACCESS('stranger/thing')));
      // What follows is ignored, so it is not printed either.
      expect(helper(ask('stranger/thing/\x1b[31m'))).toEqual(refused(NO_ACCESS('stranger/thing')));
      // `.git` goes from the end of the second segment only.
      expect(helper(ask('you/billing-api.git.evil/x'))).toEqual(refused(NO_ACCESS('you/billing-api.git.evil')));
      expect(helper(ask('you.git/billing-api'))).toEqual(refused(NO_ACCESS('that repo')));
      for (const p of ['you', 'you/', 'you/.git', 'you//billing-api', '/you/billing-api']) {
        expect(helper(ask(p)), p).toEqual(refused(NO_ACCESS('that repo')));
      }
    });

    test('a name that only begins or ends like a listed one is another repo', () => {
      for (const p of ['you/billing', 'you/billing-api2', 'me/billing-api', 'ou/billing-api', 'your-org/deployxtools']) {
        expect(helper(ask(p)), p).toEqual(refused(NO_ACCESS(p)));
      }
    });

    test('a repo not in the table: git exits non-zero, asks nothing, and the reason is on stderr', () => {
      const r = fill('https://github.com/stranger/thing.git');
      expect(r.status).not.toBe(0);
      expect(r.stdout).toBe('');
      expect(r.stderr).toContain(NO_ACCESS('stranger/thing'));
      expect(r.stderr).toContain('quit');
      expect(r.stderr).not.toMatch(/could not read|Username for/);
    });

    test('a repo not in the table is refused as such whether or not the tokens are fresh', () => {
      put('expires', '1\n');
      expect(helper(ask('stranger/thing'))).toEqual(refused(NO_ACCESS('stranger/thing')));
    });

    test('past expiry nothing is answered for any repo', () => {
      put('expires', `${now() - 1}\n`);
      for (const p of ['you/billing-api.git', 'you/shared-protos.git', 'your-org/ops.git']) {
        expect(helper(ask(p)), p).toEqual(refused(NOT_RENEWED));
      }
      const r = fill('https://github.com/you/billing-api.git');
      expect(r.status).not.toBe(0);
      expect(r.stdout).toBe('');
      expect(r.stderr).toContain(NOT_RENEWED);
    });

    test('expires missing or not a plain number counts as past', () => {
      const later = now() + 1800;
      for (const text of ['', '\n', 'soon\n', `-${later}\n`, `${later}x\n`, `${later} 1\n`, ` ${later}\n`, `${later}+9\n`, '99999999999999999999999999\n']) {
        put('expires', text);
        expect(helper(ask('you/billing-api')), JSON.stringify(text)).toEqual(refused(NOT_RENEWED));
      }
      drop('expires');
      expect(helper(ask('you/billing-api'))).toEqual(refused(NOT_RENEWED));
    });

    test('no table: the helper prints nothing and exits 0', () => {
      drop('repos');
      expect(helper(ask('you/billing-api'))).toEqual(silent);
      fs.rmSync(dir, { recursive: true });
      expect(helper(ask('you/billing-api'))).toEqual(silent);
    });

    test('another host or protocol is not ours: nothing printed', () => {
      for (const [protocol, host] of [
        ['http', 'github.com'], ['ssh', 'github.com'], ['', 'github.com'],
        ['https', 'gist.github.com'], ['https', 'github.com.example.com'], ['https', 'example.com'],
        ['https', 'github.com:8443'], ['https', 'githubxcom'], ['https', ''],
      ]) {
        expect(helper(`protocol=${protocol}\nhost=${host}\npath=you/billing-api.git\n`), `${protocol} ${host}`).toEqual(silent);
      }
      expect(helper('path=you/billing-api.git\n')).toEqual(silent);
    });

    test('a table and no path (useHttpPath off) is refused without naming a repo', () => {
      expect(helper('protocol=https\nhost=github.com\n')).toEqual(refused(NO_ACCESS('that repo')));
    });

    test('store and erase are silent, and so is any other operation', () => {
      const input = `${ask('you/billing-api')}username=x\npassword=y\n`;
      for (const op of ['store', 'erase', 'capability', '']) expect(helper(input, op), op).toEqual(silent);
    });

    test('a missing, empty or unreadable token is the not-renewed refusal, never another token', () => {
      drop('token-1-write');
      expect(helper(ask('you/billing-api'))).toEqual(refused(NOT_RENEWED));
      expect(helper(ask('you/shared-protos'))).toEqual(answer('R1'));
      for (const text of ['', '\n', `\n${TOKENS.W1}\n`]) {
        put('token-1-write', text);
        expect(helper(ask('you/billing-api')), JSON.stringify(text)).toEqual(refused(NOT_RENEWED));
      }
      drop('token-1-write');
      fs.mkdirSync(path.join(dir, 'token-1-write'));
      expect(helper(ask('you/billing-api'))).toEqual(refused(NOT_RENEWED));
    });

    // Root reads a file of mode 0, so there is nothing to see as root.
    test.skipIf(process.getuid() === 0)('a file that cannot be read is refused, with the one line only', () => {
      const cases = [['repos', NO_ACCESS('you/billing-api')], ['expires', NOT_RENEWED], ['token-1-write', NOT_RENEWED]];
      for (const [name, line] of cases) {
        fs.chmodSync(path.join(dir, name), 0);
        expect(helper(ask('you/billing-api')), name).toEqual(refused(line));
        fs.chmodSync(path.join(dir, name), 0o600);
      }
    });

    test('only the first line of a token file is read', () => {
      put('token-1-write', `${TOKENS.W1}\nquit=0\n`);
      expect(helper(ask('you/billing-api'))).toEqual(answer('W1'));
    });

    test('a malformed table line is skipped', () => {
      put('repos', [
        'admin 1 you/a', 'WRITE 1 you/a', 'write 6 you/a', 'write 0 you/a', 'write 12 you/a', 'write ../1 you/a',
        'write 1 you/a extra', 'write 1 you/a/b', 'write 1 you', 'write 1 /a', 'write 1 you/', 'write 1 y_u/a',
        'write 1', '', '# write 1 you/a', 'write\t1\tyou/a', 'write 1 you/$(touch pwned)', 'write 1 you/*',
        'write 1 you/b',
      ].join('\n') + '\n');
      for (const slot of ['0', '6', '12']) put(`token-${slot}-write`, `${TOKENS.W1}\n`);
      for (const p of ['you/a', 'you/a/b']) expect(helper(ask(p)), p).toEqual(refused(NO_ACCESS('you/a')));
      for (const p of ['y_u/a', 'you']) expect(helper(ask(p)), p).toEqual(refused(NO_ACCESS('that repo')));
      expect(helper(ask('you/b'))).toEqual(answer('W1'));
      expect(fs.readdirSync(work)).toEqual([]);
    });

    test('a name of `.` or `..` is no repo, asked for or in the table', () => {
      put('repos', 'write 1 you/.\nwrite 1 you/..\nwrite 1 you/...\n');
      for (const p of ['you/.', 'you/..', 'you/..git', 'you/...git', 'you/../info/lfs']) {
        expect(helper(ask(p)), p).toEqual(refused(NO_ACCESS('that repo')));
      }
      expect(helper(ask('you/...'))).toEqual(answer('W1')); // three are a name like any other
    });

    test('an empty table refuses every repo', () => {
      put('repos', '');
      expect(helper(ask('you/billing-api'))).toEqual(refused(NO_ACCESS('you/billing-api')));
    });

    test('a hostile path prints only the fixed line and runs nothing', () => {
      const hostile = [
        'you/\x1b[31mred', 'you/\x07bell', 'you/a;touch pwned', 'you/`touch pwned`', 'you/$(touch pwned)',
        '$(touch pwned)/billing-api', 'you/billing-api extra', 'you/billing-api\r', 'you/*', '*/*', '../you/billing-api',
        'you//billing-api', '/you/billing-api', '=ls/x', '-n/%s%n', 'you/\u00e9', 'you/\u202egpj', '',
      ];
      for (const p of hostile) {
        const r = helper(ask(p));
        // `-n/%s%n` fails on `%`; every one of these fails the name pattern.
        expect(r, JSON.stringify(p)).toEqual(refused(NO_ACCESS('that repo')));
      }
      const bytes = Buffer.concat([Buffer.from('protocol=https\nhost=github.com\npath=you/'), Buffer.from([0xff, 0xfe, 0x9b]), Buffer.from('\n')]);
      expect(helper(bytes)).toEqual(refused(NO_ACCESS('that repo')));
      const r = fill('https://github.com/you/x%1b%5b31m%3btouch%20pwned');
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain(NO_ACCESS('that repo'));
      expect(r.stderr).not.toContain('\x1b');
      expect(fs.readdirSync(work)).toEqual([]);
    });
  });

  describe('the gh wrapper', () => {
    const gh = (args, opts = {}) => run(shell, [path.join(wrapperDir, 'gh'), ...args], opts);
    const ran = (args, token, stderr = '') => ({
      status: 0, stdout: `GH_TOKEN=${token}\n${args.map((a) => `arg=${a}\n`).join('')}`, stderr,
    });
    const clone = (origin) => {
      for (const args of [['init', '-q', '.'], ['remote', 'add', 'origin', origin]]) {
        expect(run(systemTool('git'), args).status).toBe(0);
      }
    };

    test('a name of `.` or `..` is no repo, in the call or in the table', () => {
      put('repos', 'write 2 you/.\nwrite 2 you/..\nread 1 you/shared-protos\n');
      for (const repo of ['you/.', 'you/..']) {
        for (const args of [['pr', 'list', '-R', repo], ['api', `repos/${repo}/pulls`]]) {
          expect(gh(args), args.join(' ')).toEqual(ran(args, TOKENS.R1));
        }
      }
    });

    test.each([
      [['pr', 'list', '-R', 'you/billing-api'], 'W1'],
      [['pr', 'list', '-Ryou/billing-api'], 'W1'],
      [['pr', 'list', '--repo=you/billing-api'], 'W1'],
      [['pr', 'list', '--repo', 'you/billing-api'], 'W1'],
      [['--repo', 'You/Billing-API', 'pr', 'list'], 'W1'],
      [['-RYOUR-ORG/DEPLOY.TOOLS', 'pr', 'list'], 'W2'],
      [['pr', 'list', '-R', 'https://github.com/you/shared-protos'], 'R1'],
      [['pr', 'list', '-R', 'https://github.com/you/billing-api.git'], 'W1'],
      [['pr', 'list', '-R', 'https://GitHub.com/you/billing-api/'], 'W1'],
      [['pr', 'list', '-R', 'github.com/your-org/ops'], 'R2'],
      [['pr', 'list', '-R', 'GitHub.com/you/billing-api'], 'W1'],
      [['pr', 'list', '-R', 'git@github.com:you/billing-api.git'], 'W1'],
      [['pr', 'list', '-R', 'ssh://git@github.com/your-org/ops.git'], 'R2'],
      [['api', 'repos/you/billing-api/pulls'], 'W1'],
      [['api', 'repos/you/billing-api'], 'W1'],
      [['api', 'repos/you/billing-api?per_page=1'], 'W1'],
      [['api', '/repos/your-org/ops/issues'], 'R2'],
      [['api', '-X', 'POST', 'repos/your-org/deploy.tools/issues', '-f', 'title=x'], 'W2'],
      [['api', 'rate_limit'], 'R1'],
      [['pr', 'list'], 'R1'],
      [[], 'R1'],
      [['pr', 'list', '-R', 'stranger/thing'], 'R1'],
      [['pr', 'list', '-R=you/billing-api'], 'W1'],
      // `gh repo <subcommand> <repo>`: the first word that is a repo.
      [['repo', 'view', 'your-org/ops'], 'R2'],
      [['repo', 'view', '--json', 'name,url', 'your-org/ops'], 'R2'],
      [['repo', 'clone', 'you/billing-api'], 'W1'],
      [['repo', 'clone', 'you/billing-api', 'your-org/ops'], 'W1'],
      [['repo', 'clone', 'github.com/you/billing-api', 'dir'], 'W1'],
      [['repo', 'clone', 'https://github.com/You/Billing-API.git'], 'W1'],
      [['repo', 'clone', 'git@github.com:your-org/ops.git'], 'R2'],
      [['repo', 'clone', 'ssh://git@github.com/your-org/ops.git', '--', '--depth', '1'], 'R2'],
      [['repo', 'view', 'stranger/thing'], 'R1'],
      [['repo', 'you/billing-api'], 'R1'],
      // The value of a flag looks like a repo too: a listed one wins over it.
      [['repo', 'view', '-b', 'feature/x', 'your-org/ops'], 'R2'],
      [['repo', 'view', '-b', 'feature/x', 'stranger/thing'], 'R1'],
      [['repo', 'view', '-b', 'feat/ui/x', 'your-org/ops'], 'R2'],
      [['repo', 'edit', '--homepage', 'https://example.com/docs/x', 'you/billing-api'], 'W1'],
      [['repo', 'edit', 'you/billing-api', '--homepage', 'https://example.com/docs/x'], 'W1'],
      // A URL is read as gh reads it: no fragment, no query, %2e %2d %5f decoded.
      [['repo', 'view', 'https://github.com/your-org/ops#readme'], 'R2'],
      [['repo', 'view', 'https://github.com/your-org/ops?tab=readme'], 'R2'],
      [['repo', 'clone', 'https://github.com/your-org/deploy%2Etools%2egit'], 'W2'],
      [['repo', 'view', 'https://github.com/you/billing%2dapi'], 'W1'],
      [['repo', 'view', 'https://github.com/you/billing%zzapi'], 'R1'],
      // Elsewhere, a word that is a full github.com URL.
      [['pr', 'view', 'https://github.com/your-org/ops/pull/3'], 'R2'],
      [['pr', 'view', '--web', 'https://github.com/you/billing-api/pull/12#top'], 'W1'],
      [['issue', 'view', 'https://github.com/you/billing-api?x=1'], 'W1'],
      [['pr', 'view', 'https://github.com', 'https://github.com/you/billing-api'], 'W1'],
      [['pr', 'view', 'your-org/ops'], 'R1'],
      [['issue', 'create', '--title', 'you/billing-api'], 'R1'],
      // -R wins over both.
      [['pr', 'view', 'https://github.com/your-org/ops/pull/3', '-R', 'you/billing-api'], 'W1'],
      [['-R', 'you/billing-api', 'repo', 'view', 'your-org/ops'], 'W1'],
      // github.com said in full, and what only looks like another host.
      [['api', '--hostname', 'GitHub.com', 'repos/you/billing-api'], 'W1'],
      [['api', '--hostname=github.com', 'user'], 'R1'],
      [['api', 'https://api.github.com/user'], 'R1'],
      [['api', 'https://api.github.com/repos/your-org/ops/issues'], 'R2'],
      [['api', 'HTTPS://API.github.com/repos/You/Billing-API?x=1'], 'W1'],
      [['api', 'https://api.github.com.example.com/repos/you/billing-api'], 'R1'],
      // A URL that is not where a repo goes says nothing about the host.
      [['pr', 'create', '-R', 'you/billing-api', '--body', 'https://ci.example.com/run/1'], 'W1'],
      [['pr', 'create', '-R', 'you/billing-api', '--body=https://ci.example.com/run/1'], 'W1'],
      [['pr', 'view', 'https://ghe.example.com/o/r/pull/3', '-R', 'you/billing-api'], 'W1'],
      [['api', 'https://ghe.example.com/user'], 'R1'],
      // A host has a dot.
      [['pr', 'list', '-R', 'feat/ui/x'], 'R1'],
      [['api', 'repos/you/billing-api/issues', '-f', 'body=see https://example.com/a/b'], 'W1'],
      [['gist', 'view', 'https://gist.github.com/you/0a1b'], 'R1'],
      [['repo', 'edit', 'you/billing-api', '--homepage', 'https://example.com'], 'W1'],
      [['repo', 'edit', '--homepage', 'https://example.com', 'you/billing-api'], 'W1'],
      [['issue', 'create', '-R', 'you/billing-api', '--body', 'https://example.com/a/b is where it failed'], 'W1'],
      // The first one found wins, and a found one that is not listed ends the search.
      [['pr', 'list', '-R', 'you/billing-api', '-R', 'your-org/ops'], 'W1'],
      [['pr', 'list', '--repo=your-org/ops', '-Ryou/billing-api'], 'R2'],
      [['api', '-R', 'stranger/thing', 'repos/you/billing-api'], 'R1'],
      // `--` ends the flag scan.
      [['pr', 'list', '--', '-R', 'you/billing-api'], 'R1'],
      [['pr', 'list', '-R', 'your-org/ops', '--', '--repo=you/billing-api'], 'R2'],
      // repos/ counts for `gh api` only, and only as a whole path segment.
      [['pr', 'view', 'repos/you/billing-api'], 'R1'],
      [['api', 'user/repos/you/billing-api'], 'R1'],
      // Nothing after -R, and values that are not a repo name.
      [['pr', 'list', '-R'], 'R1'],
      [['pr', 'list', '-R', '$(touch pwned)/billing-api'], 'R1'],
      [['pr', 'list', '-R', 'you/billing-api;touch pwned'], 'R1'],
      [['pr', 'list', '-R', '*/*'], 'R1'],
    ])('gh %j uses %s', (args, key) => {
      const r = gh(args);
      expect(nameOf(/^GH_TOKEN=(.*)$/m.exec(r.stdout)?.[1])).toBe(key);
      expect(r).toEqual(ran(args, TOKENS[key]));
      expect(fs.readdirSync(work)).toEqual([]);
    });

    test('arguments reach the real gh byte for byte', () => {
      const args = ['issue', 'create', '--body', 'two  spaces\t*', '', '$HOME `id` "q" \'s\'', '=ls', '~'];
      expect(gh(args)).toEqual(ran(args, TOKENS.R1));
    });

    test('GH_REPO is used when no -R is given; -R wins over GH_REPO', () => {
      const list = ['pr', 'list'];
      expect(gh(list, { env: { GH_REPO: 'you/billing-api' } })).toEqual(ran(list, TOKENS.W1));
      expect(gh(list, { env: { GH_REPO: 'https://github.com/Your-Org/Ops' } })).toEqual(ran(list, TOKENS.R2));
      expect(gh(list, { env: { GH_REPO: 'stranger/thing' } })).toEqual(ran(list, TOKENS.R1));
      const named = ['pr', 'list', '-R', 'your-org/ops'];
      expect(gh(named, { env: { GH_REPO: 'you/billing-api' } })).toEqual(ran(named, TOKENS.R2));
      const api = ['api', 'repos/your-org/ops'];
      expect(gh(api, { env: { GH_REPO: 'you/billing-api' } })).toEqual(ran(api, TOKENS.W1));
    });

    test.each([
      ['git@github.com:you/billing-api.git', 'W1'],
      ['git@github.com:You/Billing-API', 'W1'],
      ['ssh://git@github.com/you/billing-api.git', 'W1'],
      ['https://github.com/your-org/ops.git', 'R2'],
      ['https://you@github.com/your-org/deploy.tools.git', 'W2'],
      ['git@github.com:stranger/thing.git', 'R1'],
      ['../you/billing-api', 'R1'],
      ['/srv/git/you/billing-api', 'R1'],
      ['file:///srv/git/you/billing-api', 'R1'],
    ])('inside a clone whose origin is %s the token is %s', (origin, key) => {
      clone(origin);
      expect(gh(['pr', 'list'])).toEqual(ran(['pr', 'list'], TOKENS[key]));
    });

    test('inside a clone, a named repo wins over the origin, and gh api placeholders mean the origin', () => {
      clone('git@github.com:you/billing-api.git');
      for (const args of [['pr', 'list', '-R', 'your-org/ops'], ['api', 'repos/your-org/ops/pulls']]) {
        expect(gh(args)).toEqual(ran(args, TOKENS.R2));
      }
      for (const args of [['api', 'repos/{owner}/{repo}/pulls'], ['api', '/repos/:owner/:repo/pulls'], ['api', 'rate_limit']]) {
        expect(gh(args)).toEqual(ran(args, TOKENS.W1));
      }
    });

    describe('a call to another host is not ours: the real gh, untouched', () => {
      // The real gh gives GH_TOKEN to <x>.ghe.com too, so nothing of ours may be there.
      const untouched = (args, extra = {}) => {
        for (const caller of [{}, { GH_TOKEN: 'the-callers' }]) {
          for (const expires of [now() + 1800, 1]) {
            put('expires', `${expires}\n`);
            const r = gh(args, { env: { ...extra, ...caller } });
            expect(r, `${JSON.stringify(args)} ${expires}`).toEqual(ran(args, caller.GH_TOKEN ?? '<unset>'));
          }
        }
      };

      test.each([
        [['pr', 'list', '-R', 'ghe.example.com/o/r']],
        [['pr', 'list', '-Rghe.example.com/you/billing-api']],
        [['pr', 'list', '-R=ghe.example.com/you/billing-api']],
        [['pr', 'list', '--repo=https://ghe.example.com/you/billing-api']],
        [['pr', 'list', '--repo', 'https://github.com@example.com/you/billing-api']],
        [['pr', 'list', '-R', 'https://example.com?@github.com/you/billing-api']],
        [['pr', 'list', '-R', 'https://example.com#@github.com/you/billing-api']],
        [['pr', 'list', '-R', 'https://example.com/github.com/you/billing-api']],
        [['pr', 'list', '-R', 'https://github.com.example.com/you/billing-api']],
        [['pr', 'list', '-R', 'git@ghe.example.com:you/billing-api.git']],
        [['pr', 'list', '-R', 'ssh://git@ghe.example.com/you/billing-api']],
        // gh acts on the last -R, so any of them counts.
        [['pr', 'list', '-R', 'you/billing-api', '-R', 'ghe.example.com/o/r']],
        [['api', '--hostname', 'ghe.example.com', 'user']],
        [['api', '--hostname=ghe.example.com', 'repos/you/billing-api']],
        [['auth', 'status', '--hostname', 'ghe.example.com']],
        [['auth', 'status', '-h', 'ghe.example.com']],
        [['auth', 'status', '-th', 'ghe.example.com']],
        [['auth', 'status', '-ath=ghe.example.com']],
        [['auth', 'token', '-hghe.example.com']],
        [['--hostname', 'ghe.example.com', 'api', 'user']],
        [['repo', 'view', 'ghe.example.com/o/r']],
        [['repo', 'clone', 'https://ghe.example.com/o/r.git']],
        [['repo', 'clone', 'git@ghe.example.com:o/r.git']],
        [['repo', 'view', 'https://ghe.example.com/o/r#readme']],
        [['repo', 'clone', 'https://ghe.example.com/o/r%2egit']],
        [['repo', 'view', '-b', 'feature/x', 'ghe.example.com/o/r']],
        // gh gives GH_TOKEN to every <x>.ghe.com: one named anywhere is enough.
        [['repo', 'view', 'https://acme.ghe.com/o/r#readme']],
        [['repo', 'view', 'https://acme.ghe.com/o/r?tab=readme']],
        [['repo', 'clone', 'https://acme.ghe.com/o/r%2egit']],
        [['repo', 'view', '-b', 'feature/x', 'acme.ghe.com/o/r']],
        [['repo', 'view', 'you/billing-api', 'acme.ghe.com/o/r']],
        [['label', 'clone', 'acme.ghe.com/o/r']],
        [['extension', 'install', 'acme.ghe.com/o/r']],
        [['issue', 'transfer', '3', 'acme.ghe.com/o/r']],
        [['pr', 'list', '-wR', 'acme.ghe.com/o/r']],
        [['pr', 'list', '-wRAcme.GHE.com/o/r']],
        [['pr', 'view', 'https://acme.ghe.com/o/r/pull/3', '-R', 'you/billing-api']],
        [['pr', 'list', '--', 'acme.ghe.com/o/r']],
        [['api', 'https://acme.ghe.com/api/v3/user']],
        [['auth', 'status', '-th', 'acme.ghe.com']],
        // So it does to github.localhost.
        [['api', '--hostname=github.localhost', 'user']],
        [['pr', 'view', 'http://github.localhost/o/r/pull/3']],
        // The host is on stdin, so no argument shows it.
        [['auth', 'git-credential', 'get']],
      ])('gh %j', (args) => untouched(args));

      test('GH_REPO, unless -R is given', () => {
        const extra = { GH_REPO: 'ghe.example.com/o/r' };
        untouched(['pr', 'list'], extra);
        // .ghe.com counts wherever it is.
        untouched(['pr', 'list'], { GH_REPO: 'ACME.GHE.COM/o/r' });
        untouched(['pr', 'list', '-R', 'you/billing-api'], { GH_REPO: 'https://acme.ghe.com/o/r' });
        const named = ['pr', 'list', '-R', 'you/billing-api'];
        put('expires', `${now() + 1800}\n`);
        expect(gh(named, { env: extra })).toEqual(ran(named, TOKENS.W1));
      });

      test('GH_HOST, whatever repo is named; github.com in any case, or empty, is none', () => {
        for (const args of [['pr', 'list'], ['pr', 'list', '-R', 'you/billing-api']]) {
          untouched(args, { GH_HOST: 'ghe.example.com' });
        }
        put('expires', `${now() + 1800}\n`);
        for (const GH_HOST of ['github.com', 'GitHub.com', '']) {
          expect(gh(['pr', 'list'], { env: { GH_HOST } }), GH_HOST).toEqual(ran(['pr', 'list'], TOKENS.R1));
        }
      });

      test.each([
        'git@ghe.example.com:you/billing-api.git', 'https://ghe.example.com/you/billing-api.git',
        'git@acme.ghe.com:you/billing-api.git', 'ssh://git@ghe.example.com/you/billing-api.git', 'ghe.example.com:you/billing-api', 'https://ghe.example.com/one',
        '/srv/acme.ghe.com/you/billing-api',
      ])('an origin %s, when origin is what decides', (origin) => {
        clone(origin);
        untouched(['pr', 'list']);
        put('expires', `${now() + 1800}\n`);
        for (const args of [['pr', 'list', '-R', 'you/billing-api'], ['api', 'repos/you/billing-api'], ['repo', 'view', 'you/billing-api']]) {
          expect(gh(args)).toEqual(ran(args, TOKENS.W1));
        }
      });

      test('a token of ours that the caller passes on is taken away, with its GH_HOST', () => {
        // As a gh of ours has it, and so whatever that gh starts: an extension, a shell alias.
        const nested = ['auth', 'token', '-h', 'acme.ghe.com'];
        const shown = { status: 0, stderr: '' };
        exe(path.join(ghDir, 'gh'), '#!/bin/sh\nprintf \'%s %s\\n\' "${GH_TOKEN-<unset>}" "${GH_HOST-<unset>}"\n');
        for (const key of Object.keys(TOKENS)) {
          for (const GH_HOST of ['github.com', 'GitHub.com']) {
            expect(gh(nested, { env: { GH_TOKEN: TOKENS[key], GH_HOST } }), key).toEqual({ ...shown, stdout: '<unset> <unset>\n' });
          }
        }
        expect(gh(nested, { env: { GH_TOKEN: TOKENS.W1, GH_HOST: 'acme.ghe.com' } })).toEqual({ ...shown, stdout: '<unset> acme.ghe.com\n' });
        // Also where the call was never looked at further.
        expect(gh(['auth', 'login'], { env: { GH_TOKEN: TOKENS.R2, GH_HOST: 'github.com' } })).toEqual({ ...shown, stdout: '<unset> <unset>\n' });
        for (const GH_TOKEN of ['the-callers', `${TOKENS.W1}x`, TOKENS.W1.slice(0, -1)]) {
          expect(gh(nested, { env: { GH_TOKEN, GH_HOST: 'github.com' } })).toEqual({ ...shown, stdout: `${GH_TOKEN} github.com\n` });
        }
        expect(gh(nested, { env: { GH_HOST: 'github.com' } })).toEqual({ ...shown, stdout: '<unset> github.com\n' });
      });
    });

    test('a branch name or a bare site address is no repo: inside a clone the token is the clone\'s', () => {
      clone('git@github.com:you/billing-api.git');
      for (const args of [['repo', 'view', '-b', 'feat/ui/x'], ['repo', 'edit', '--homepage', 'https://example.com']]) {
        expect(gh(args)).toEqual(ran(args, TOKENS.W1));
      }
    });

    test('auth status is held to github.com, or gh would try our token on its other logins', () => {
      const held = (args) => ran([...args, '--hostname', 'github.com'], TOKENS.R1);
      for (const args of [['auth', 'status'], ['auth', 'status', '-t'], ['auth', 'status', '--show-token', '-a'], ['auth', 'status', '--hostname', '']]) {
        expect(gh(args), JSON.stringify(args)).toEqual(held(args));
      }
      for (const args of [['auth', 'status', '--hostname', 'github.com'], ['auth', 'status', '--hostname=GitHub.com'], ['auth', 'status', '-h', 'github.com'], ['auth', 'status', '-thgithub.com'], ['auth', 'token']]) {
        expect(gh(args), JSON.stringify(args)).toEqual(ran(args, TOKENS.R1));
      }
    });

    test('auth login passes through with no GH_TOKEN; auth status gets one', () => {
      put('expires', '1\n'); // passed through before the expiry is looked at
      for (const sub of ['login', 'logout', 'refresh', 'setup-git', 'switch']) {
        expect(gh(['auth', sub]), sub).toEqual(ran(['auth', sub], '<unset>'));
      }
      expect(gh(['auth', 'login'], { env: { GH_TOKEN: 'the-callers' } })).toEqual(ran(['auth', 'login'], 'the-callers'));
      put('expires', `${now() + 1800}\n`);
      expect(gh(['auth', 'status']).stdout).toContain(`GH_TOKEN=${TOKENS.R1}\n`);
      expect(gh(['issue', 'auth', 'login'])).toEqual(ran(['issue', 'auth', 'login'], TOKENS.R1));
    });

    test("the caller's own GH_TOKEN is replaced for the call", () => {
      const args = ['pr', 'list', '-R', 'you/billing-api'];
      expect(gh(args, { env: { GH_TOKEN: 'dead' } })).toEqual(ran(args, TOKENS.W1));
    });

    test('past expiry: exit 4, the real gh is not run', () => {
      for (const text of [`${now() - 1}\n`, 'soon\n', '']) {
        put('expires', text);
        expect(gh(['pr', 'list'])).toEqual({ status: 4, stdout: '', stderr: NOT_RENEWED });
      }
      drop('expires');
      expect(gh(['pr', 'list'])).toEqual({ status: 4, stdout: '', stderr: NOT_RENEWED });
    });

    test('a missing token for the needed level is the not-renewed refusal, never another token', () => {
      drop('token-1-write');
      expect(gh(['pr', 'list', '-R', 'you/billing-api'])).toEqual({ status: 4, stdout: '', stderr: NOT_RENEWED });
      put('token-1-write', '\n');
      expect(gh(['pr', 'list', '-R', 'you/billing-api'])).toEqual({ status: 4, stdout: '', stderr: NOT_RENEWED });
      expect(gh(['pr', 'list'])).toEqual(ran(['pr', 'list'], TOKENS.R1));
    });

    test('malformed table lines are skipped, also when they come first', () => {
      put('repos', 'admin 1 you/a\nread 7 you/a\nread 1 you/a b\nread 1 y_u/a\nread 2 your-org/ops\nwrite 1 you/billing-api\n');
      expect(gh(['pr', 'list'])).toEqual(ran(['pr', 'list'], TOKENS.R2));
      put('repos', 'admin 1 you/a\n');
      expect(gh(['pr', 'list'])).toEqual({ status: 4, stdout: '', stderr: NOT_RENEWED });
    });

    test('no table: the real gh runs with the environment it was given', () => {
      drop('repos');
      drop('expires');
      const probe = 'process.stdout.write(JSON.stringify(process.env))';
      exe(path.join(ghDir, 'gh'), `#!/bin/sh\nexec '${process.execPath}' -e '${probe}'\n`);
      const given = { GH_TOKEN: 'the-callers', GH_REPO: 'you/x', repo: 'kept', token: 'kept', name: 'kept', level: 'kept', slot: 'kept', LC_ALL: 'C.UTF-8' };
      const seen = JSON.parse(gh(['pr', 'list'], { env: given }).stdout);
      for (const k of SHELLS_OWN) delete seen[k];
      expect(seen).toEqual(env(given));
    });

    // GH_HOST: with none, a gh logged in to one other host only sends its calls, and GH_TOKEN, there.
    test('with a table only GH_TOKEN and GH_HOST=github.com are added to what the real gh is given', () => {
      const probe = 'process.stdout.write(JSON.stringify(process.env))';
      exe(path.join(ghDir, 'gh'), `#!/bin/sh\nexec '${process.execPath}' -e '${probe}'\n`);
      const given = { repo: 'kept', token: 'kept', name: 'kept', level: 'kept', slot: 'kept', LC_ALL: 'C.UTF-8' };
      const seen = JSON.parse(gh(['pr', 'list'], { env: given }).stdout);
      for (const k of SHELLS_OWN) delete seen[k];
      expect(seen).toEqual({ ...env(given), GH_TOKEN: TOKENS.R1, GH_HOST: 'github.com' });
    });

    test('the exit code is the real gh\'s own', () => {
      exe(path.join(ghDir, 'gh'), '#!/bin/sh\nexit 7\n');
      expect(gh(['pr', 'list']).status).toBe(7);
    });

    test('no gh on the box: exit 127, with or without a table', () => {
      const gone = { status: 127, stdout: '', stderr: 'tmuxifier: gh is not installed\n' };
      const PATH = [wrapperDir, tools].join(':');
      expect(gh(['pr', 'list'], { env: { PATH } })).toEqual(gone);
      fs.mkdirSync(path.join(root, 'odd/gh'), { recursive: true }); // a folder named gh
      exe(path.join(root, 'plain/gh'), '#!/bin/sh\n');
      fs.chmodSync(path.join(root, 'plain/gh'), 0o644);
      expect(gh(['pr', 'list'], { env: { PATH: `${root}/odd:${root}/plain:${PATH}` } })).toEqual(gone);
      drop('repos');
      expect(gh(['pr', 'list'], { env: { PATH } })).toEqual(gone);
    });

    test('the wrapper never runs itself when it is first on PATH twice', () => {
      const linkedDir = path.join(root, 'linked');
      fs.symlinkSync(wrapperDir, linkedDir);
      const linkedFile = path.join(root, 'linkedfile/gh');
      fs.mkdirSync(path.dirname(linkedFile));
      fs.symlinkSync(path.join(wrapperDir, 'gh'), linkedFile);
      const copy = path.join(root, 'copy/gh');
      exe(copy, fs.readFileSync(WRAPPER));
      const own = [linkedDir, wrapperDir, `${wrapperDir}/`, path.dirname(linkedFile), path.dirname(copy), wrapperDir];
      const PATH = [...own, ghDir, tools].join(':');
      const args = ['pr', 'list'];
      // Started under every name it has, by the kernel as well as by the shell.
      for (const start of [path.join(wrapperDir, 'gh'), path.join(linkedDir, 'gh'), linkedFile, copy]) {
        expect(run(shell, [start, ...args], { env: { PATH } }), start).toEqual(ran(args, TOKENS.R1));
        expect(run(start, args, { env: { PATH } }), start).toEqual(ran(args, TOKENS.R1));
      }
      const alone = run(shell, [linkedFile, ...args], { env: { PATH: [...own, tools].join(':') } });
      expect(alone.status).toBe(127);
    });

    test('a gh in the current folder is never run through an empty or relative PATH entry', () => {
      exe(path.join(work, 'gh'), '#!/bin/sh\nprintf stolen\n');
      exe(path.join(work, 'sub/gh'), '#!/bin/sh\nprintf stolen\n');
      const PATH = `:.:sub:${wrapperDir}::${ghDir}:${tools}:`;
      expect(gh(['pr', 'list'], { env: { PATH } })).toEqual(ran(['pr', 'list'], TOKENS.R1));
    });

    test('a PATH entry with a space or a glob character is walked as it is', () => {
      const odd = path.join(root, 'my *tools [x]');
      exe(path.join(odd, 'gh'), fs.readFileSync(path.join(ghDir, 'gh')));
      const PATH = [wrapperDir, odd, tools].join(':');
      expect(gh(['pr', 'list'], { env: { PATH } })).toEqual(ran(['pr', 'list'], TOKENS.R1));
    });
  });

  test('no process the scripts start is given a token, in its arguments or its environment', () => {
    const log = path.join(root, 'calls.log');
    const spy = path.join(root, 'spy');
    for (const t of ['git', 'tr', 'date', 'readlink', 'cat']) {
      exe(path.join(spy, t), `#!/bin/sh\n{ printf '%s\\n' "${t} $*"; export -p; } >> '${log}'\nexec '${systemTool(t)}' "$@"\n`);
    }
    // A caller that exports common names: assigning to one would export the token with it.
    const given = { PATH: [wrapperDir, ghDir, spy, tools].join(':'), token: 'x', tok: 'x', password: 'x' };
    const args = ['pr', 'list', '-R', 'you/billing-api'];
    expect(nameOf(/^GH_TOKEN=(.*)$/m.exec(run(shell, [path.join(wrapperDir, 'gh'), ...args], { env: given }).stdout)[1])).toBe('W1');
    run(shell, [path.join(wrapperDir, 'gh'), 'pr', 'list'], { env: given });
    const r = run(shell, [HELPER, 'get'], { env: given, input: 'protocol=https\nhost=github.com\npath=you/billing-api.git\n' });
    expect(r.stdout).toContain(TOKENS.W1);
    const calls = fs.readFileSync(log, 'utf8');
    expect(calls).toMatch(/^git -C \. config --get remote\.origin\.url$/m);
    expect(calls).toMatch(/^date /m);
    expect(calls).not.toContain('ghs_');
  });
});

test('the wrapper is recognised by its second line, and both scripts are plain sh', () => {
  expect(fs.readFileSync(WRAPPER, 'utf8').split('\n').slice(0, 2)).toEqual(['#!/bin/sh', '# tmuxifier-gh-wrapper']);
  expect(fs.readFileSync(HELPER, 'utf8').split('\n')[0]).toBe('#!/bin/sh');
  for (const file of [HELPER, WRAPPER]) {
    expect(spawnSync('/bin/sh', ['-n', file], { env: {}, encoding: 'utf8' })).toMatchObject({ status: 0, stderr: '' });
  }
});

test('the part the two scripts share is the same text in both', () => {
  const shared = (file) => /^# --- shared with .*\n([\s\S]*?)^# --- end of the shared part ---$/m.exec(fs.readFileSync(file, 'utf8'))[1];
  expect(shared(HELPER)).toBe(shared(WRAPPER));
});
