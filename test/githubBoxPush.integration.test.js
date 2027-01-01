import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { setupLocalBox } from './helpers/localBox.js';
import { sshRun, sshRunStdin } from '../src/server/sshRun.js';
import { createBoxActions } from '../src/server/boxActions.js';
import { GH_DIR, buildPushScript, encodePushInput, parsePushReport } from '../src/server/githubBoxPush.js';

// The push for real. First over ssh, on the isolated box of test/helpers/localBox.js: the script in
// argv, the tokens on stdin, real `git` asking the installed helper. Then the same script run by
// each shell a box may have as its login shell, with an environment built here: the cases that
// need another HOME, a box without `gh`, or a write that breaks half-way.

const asset = (name) => fs.readFileSync(new URL(`../src/server/assets/${name}`, import.meta.url), 'utf8');
const HELPER = asset('tmuxifier-git-credential.sh');
const WRAPPER = asset('tmuxifier-gh-wrapper.sh');

// The shape of a real token (about 390 characters, `ghs_`, with `.` and `-`), made up here.
const fakeToken = (tag) => `ghs_${tag}.${'aB3-x_9.'.repeat(48)}${tag}-`;
const TOKENS = { R1: fakeToken('R1'), W1: fakeToken('W1'), R2: fakeToken('R2'), W2: fakeToken('W2') };
const token = (key) => ({ slot: Number(key[1]), level: key[0] === 'W' ? 'write' : 'read', token: TOKENS[key] });

const FULL = {
  ttlSec: 3000,
  sshRewrite: true,
  tokens: ['R1', 'W1', 'R2', 'W2'].map(token),
  table: [
    { level: 'write', slot: 1, fullName: 'you/billing-api' },
    { level: 'read', slot: 1, fullName: 'you/shared-protos' },
    { level: 'write', slot: 2, fullName: 'your-org/deploy.tools' },
  ],
};
const EMPTY = { sshRewrite: true, tokens: [], table: [] };

const ENTRY = '[include] # tmuxifier-github\npath = ~/.tmuxifier-auth/github/gitconfig # tmuxifier-github\n';
const OPERATOR = '[user]\n\tname = You\n\temail = you@example.com # mine\n\n; a comment\n[alias]\n\tst = status\n';
// What `gh auth login` and `gh auth setup-git` leave behind (F13), with a helper that answers.
const GH_BLOCK = '[credential "https://github.com"]\n\thelper = \n\thelper = "!f() { echo username=own; echo password=own-login; }; f"\n';
const STAND_IN_GH = '#!/bin/sh\nprintf \'GH_TOKEN=%s\\n\' "${GH_TOKEN-<unset>}"\nfor a in "$@"; do printf \'arg=%s\\n\' "$a"; done\n';

const now = () => Math.floor(Date.now() / 1000);
const mode = (file) => fs.statSync(file).mode & 0o777;
const exe = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode: 0o755 });
};
// Every file under the folder, with what a change would show in.
const snapshot = (dir) => Object.fromEntries(fs.readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter((e) => !e.isDirectory())
  .map((e) => {
    const file = path.join(e.parentPath, e.name);
    const st = fs.lstatSync(file);
    return [path.relative(dir, file), `${st.mode} ${st.mtimeMs} ${st.ino} ${fs.existsSync(file) ? fs.readFileSync(file, 'latin1') : 'dangling'}`];
  }));
const noTokenIn = (text) => { for (const t of Object.values(TOKENS)) expect(text).not.toContain(t.slice(0, 12)); };
const isRoot = process.getuid() === 0;

describe('over ssh, on an isolated box', () => {
  let lb;
  let actions;
  let box;
  let gitconfig;
  const file = (name) => path.join(lb.home, GH_DIR, name);
  const names = () => fs.readdirSync(path.join(lb.home, GH_DIR)).sort();

  beforeEach(async () => {
    lb = await setupLocalBox();
    actions = createBoxActions({
      run: (argv, opts) => sshRun(argv, { ...opts, env: lb.env }),
      runStdin: (argv, input, opts) => sshRunStdin(argv, input, { ...opts, env: lb.env }),
      sshConfigFile: lb.sshConfigFile,
    });
    box = { id: 'b1', label: 'local', host: lb.box.host, sessionName: lb.session };
    gitconfig = path.join(lb.home, '.gitconfig');
    exe(path.join(lb.home, 'bin/gh'), STAND_IN_GH); // first on the fixture's non-interactive PATH
  });
  afterEach(() => lb.cleanup());

  const send = async (stdin, opts = {}) => {
    const res = await actions.execScriptStdin(box, buildPushScript({ helper: HELPER, wrapper: WRAPPER, ...opts }), stdin);
    noTokenIn(res.stdout + res.stderr);
    return res;
  };
  const push = async (over = {}, opts) => {
    const res = await send(encodePushInput({ ...FULL, ...over }), opts);
    expect(res).toMatchObject({ ok: true, stderr: '' });
    expect(res.stdout).toMatch(/^__GHACCESS__ [^\n]*\n$/);
    return parsePushReport(res.stdout);
  };
  // On the box: no system git config, and never a prompt.
  const onBox = async (cmd, input = '') => {
    const res = await actions.execScriptStdin(box, `export GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=true; ${cmd}`, Buffer.from(input));
    return res.stdout;
  };
  const passwordFor = async (repo) => /^password=(.*)$/m.exec(await onBox('git credential fill', `url=https://github.com/${repo}\n\n`))?.[1];

  test('after a push, git credential fill on the box answers with the pushed token', async () => {
    expect(await push()).toEqual({ gh: true, git: true, wrapper: 'installed', pathLine: false, ownLogin: false, include: 'moved' });
    expect(await passwordFor('you/billing-api.git')).toBe(TOKENS.W1);
    expect(await passwordFor('you/shared-protos.git')).toBe(TOKENS.R1);
    expect(await passwordFor('your-org/deploy.tools')).toBe(TOKENS.W2);
    expect(await passwordFor('you/not-listed')).toBeUndefined();
  });

  test('files are 0600, the directory 0700, and no token is in any rc file or in ~/.gitconfig', async () => {
    fs.writeFileSync(gitconfig, OPERATOR, { mode: 0o644 });
    await push({}, { rc: true });
    expect(mode(path.join(lb.home, '.tmuxifier-auth'))).toBe(0o700);
    expect(mode(path.join(lb.home, GH_DIR))).toBe(0o700);
    expect(names()).toEqual(['expires', 'git-credential', 'gitconfig', 'repos', 'token-1-read', 'token-1-write', 'token-2-read', 'token-2-write']);
    for (const n of names()) expect(mode(file(n)), n).toBe(n === 'git-credential' ? 0o700 : 0o600);
    expect(mode(path.join(lb.home, '.local/bin/gh'))).toBe(0o700);
    expect(fs.readFileSync(file('token-2-write'), 'utf8')).toBe(`${TOKENS.W2}\n`);
    expect(fs.readFileSync(file('repos'), 'utf8')).toBe('write 1 you/billing-api\nread 1 you/shared-protos\nwrite 2 your-org/deploy.tools\n');
    // Everything of the home but the four token files.
    for (const [name, text] of Object.entries(snapshot(lb.home))) {
      if (!/\/token-\d-(read|write)$/.test(name)) noTokenIn(text);
    }
    expect(mode(gitconfig)).toBe(0o644);
    expect(fs.readFileSync(gitconfig, 'utf8')).toBe(OPERATOR + ENTRY);
  });

  test('the include file is exactly the documented one', async () => {
    await push();
    const head = `[credential "https://github.com"]\n\thelper =\n\thelper = "!'${file('git-credential')}'"\n\tuseHttpPath = true\n`;
    expect(fs.readFileSync(file('gitconfig'), 'utf8'))
      .toBe(`${head}[url "https://github.com/"]\n\tinsteadOf = git@github.com:\n\tinsteadOf = ssh://git@github.com/\n`);
    await push({ sshRewrite: false });
    expect(fs.readFileSync(file('gitconfig'), 'utf8')).toBe(head);
  });

  test('a gh credential block written after our include is overtaken at the next push (include=moved)', async () => {
    fs.writeFileSync(gitconfig, OPERATOR);
    expect((await push()).include).toBe('moved');
    fs.appendFileSync(gitconfig, GH_BLOCK);
    expect(await passwordFor('you/billing-api')).toBe('own-login');
    expect((await push()).include).toBe('moved');
    expect(await passwordFor('you/billing-api')).toBe(TOKENS.W1);
    expect(fs.readFileSync(gitconfig, 'utf8')).toBe(OPERATOR + GH_BLOCK + ENTRY);
  });

  test('a second identical push writes nothing but the new expiry (include=ok)', async () => {
    fs.writeFileSync(gitconfig, OPERATOR);
    await push();
    const before = snapshot(lb.home);
    expect((await push()).include).toBe('ok');
    const after = snapshot(lb.home);
    const expires = path.join(GH_DIR, 'expires');
    delete before[expires];
    delete after[expires];
    expect(after).toEqual(before);
  });

  test('a symlinked ~/.gitconfig stays a symlink and its target gains the include', async () => {
    const target = path.join(lb.home, 'dotfiles/gitconfig');
    fs.mkdirSync(path.dirname(target));
    fs.writeFileSync(target, OPERATOR, { mode: 0o640 });
    fs.symlinkSync('dotfiles/gitconfig', gitconfig);
    expect((await push()).include).toBe('moved');
    expect(fs.readlinkSync(gitconfig)).toBe('dotfiles/gitconfig');
    expect(fs.readFileSync(target, 'utf8')).toBe(OPERATOR + ENTRY);
    expect(mode(target)).toBe(0o640);
    expect(await passwordFor('you/billing-api')).toBe(TOKENS.W1);
  });

  test.skipIf(isRoot)('a read-only ~/.gitconfig reports include=failed and the push still succeeds', async () => {
    fs.writeFileSync(gitconfig, OPERATOR, { mode: 0o444 });
    expect((await push()).include).toBe('failed');
    expect(fs.readFileSync(gitconfig, 'utf8')).toBe(OPERATOR);
    expect(mode(gitconfig)).toBe(0o444);
    expect(names()).toEqual(['expires', 'git-credential', 'gitconfig', 'repos', 'token-1-read', 'token-1-write', 'token-2-read', 'token-2-write']);
  });

  test('git@github.com: remotes are rewritten only with rewrite on', async () => {
    const urls = () => onBox('git ls-remote --get-url git@github.com:you/billing-api.git; git ls-remote --get-url ssh://git@github.com/you/billing-api.git');
    await push();
    expect(await urls()).toBe('https://github.com/you/billing-api.git\nhttps://github.com/you/billing-api.git\n');
    await push({ sshRewrite: false });
    expect(await urls()).toBe('git@github.com:you/billing-api.git\nssh://git@github.com/you/billing-api.git\n');
  });

  test("an empty push removes tokens and table, empties the include file, and the operator's own helper answers again", async () => {
    fs.writeFileSync(gitconfig, OPERATOR + GH_BLOCK);
    await push();
    expect(await passwordFor('you/billing-api')).toBe(TOKENS.W1);
    expect(await push(EMPTY)).toMatchObject({ wrapper: 'installed', include: 'ok' });
    expect(names()).toEqual(['git-credential', 'gitconfig']);
    expect(fs.readFileSync(file('gitconfig'), 'utf8')).toBe('');
    expect(fs.readFileSync(gitconfig, 'utf8')).toBe(OPERATOR + GH_BLOCK + ENTRY);
    expect(await passwordFor('you/billing-api')).toBe('own-login');
    expect(await onBox('git ls-remote --get-url git@github.com:you/x.git')).toBe('git@github.com:you/x.git\n');
  });

  test('an empty push to a box that never had access installs nothing', async () => {
    const before = snapshot(lb.home);
    expect(await push(EMPTY)).toMatchObject({ wrapper: 'none', include: 'ok' });
    expect(snapshot(lb.home)).toEqual(before);
    expect(fs.existsSync(path.join(lb.home, '.tmuxifier-auth'))).toBe(false);
  });

  test('a slot no longer sent loses its token files, a dropped write level its write token', async () => {
    await push();
    await push({ tokens: [token('R1')], table: [{ level: 'read', slot: 1, fullName: 'you/billing-api' }] });
    expect(names().filter((n) => n.startsWith('token-'))).toEqual(['token-1-read']);
    expect(await passwordFor('you/billing-api')).toBe(TOKENS.R1);
    expect(await passwordFor('your-org/deploy.tools')).toBeUndefined();
  });

  test('gh through the installed wrapper reaches the real gh with the token of the repo', async () => {
    expect((await push()).wrapper).toBe('installed');
    const gh = (args) => onBox(`"$HOME/.local/bin/gh" ${args}`);
    expect(await gh('pr list -R you/billing-api')).toBe(`GH_TOKEN=${TOKENS.W1}\narg=pr\narg=list\narg=-R\narg=you/billing-api\n`);
    expect(await gh('pr list -R you/shared-protos')).toContain(`GH_TOKEN=${TOKENS.R1}\n`);
  });

  test('a foreign ~/.local/bin/gh is left alone (wrapper=foreign)', async () => {
    const own = path.join(lb.home, '.local/bin/gh');
    exe(own, '#!/bin/sh\necho mine\n');
    expect(await push()).toMatchObject({ gh: true, wrapper: 'foreign' });
    expect(fs.readFileSync(own, 'utf8')).toBe('#!/bin/sh\necho mine\n');
    // A link to nowhere is somebody's as well.
    fs.rmSync(own);
    fs.symlinkSync('/nowhere/gh', own);
    expect((await push()).wrapper).toBe('foreign');
    expect(fs.readlinkSync(own)).toBe('/nowhere/gh');
  });

  test('an older wrapper of ours, and an older helper, are replaced', async () => {
    exe(path.join(lb.home, '.local/bin/gh'), '#!/bin/sh\n# tmuxifier-gh-wrapper\necho old\n');
    exe(file('git-credential'), '#!/bin/sh\necho old\n');
    expect((await push()).wrapper).toBe('installed');
    expect(fs.readFileSync(path.join(lb.home, '.local/bin/gh'), 'utf8')).toBe(WRAPPER);
    expect(fs.readFileSync(file('git-credential'), 'utf8')).toBe(HELPER);
  });

  test('a stream cut before "end" changes no file', async () => {
    const whole = encodePushInput(FULL).toString();
    const before = snapshot(lb.home);
    // After every line, inside a token, inside `end` itself, and before end's newline.
    const cuts = [...whole.matchAll(/\n/g)].map((m) => m.index + 1).filter((i) => i < whole.length);
    for (const at of [0, ...cuts, 200, whole.length - 2, whole.length - 1]) {
      const res = await send(Buffer.from(whole.slice(0, at)));
      expect(res, `cut at ${at}`).toMatchObject({ ok: false, code: 1, stdout: '', stderr: 'incomplete\n' });
    }
    expect(snapshot(lb.home)).toEqual(before);
    expect(fs.existsSync(path.join(lb.home, '.tmuxifier-auth'))).toBe(false);
  });

  test("expires is the box's own clock plus ttl", async () => {
    const from = now();
    await push({ ttlSec: 1234 });
    const text = fs.readFileSync(file('expires'), 'utf8');
    expect(text).toMatch(/^\d+\n$/);
    expect(Number(text)).toBeGreaterThanOrEqual(from + 1234);
    expect(Number(text)).toBeLessThanOrEqual(now() + 1234);
  });

  test("reports the PATH line of the rc files and gh's own login", async () => {
    const hosts = path.join(lb.home, '.config/gh/hosts.yml');
    fs.mkdirSync(path.dirname(hosts), { recursive: true });
    fs.writeFileSync(hosts, 'ghe.example.com:\n    user: you\n');
    expect(await push()).toMatchObject({ pathLine: false, ownLogin: false });
    fs.appendFileSync(hosts, 'github.com:\n    user: you\n');
    fs.writeFileSync(path.join(lb.home, '.bashrc'), 'alias ll="ls -l"'); // no newline at the end
    expect(await push({}, { rc: true })).toMatchObject({ pathLine: true, ownLogin: true });
    const line = 'export PATH="$HOME/.local/bin:$PATH" # tmuxifier-local-bin\n';
    for (let i = 0; i < 2; i += 1) {
      expect(fs.readFileSync(path.join(lb.home, '.bashrc'), 'utf8')).toBe(`alias ll="ls -l"\n${line}`);
      expect(fs.readFileSync(path.join(lb.home, '.profile'), 'utf8')).toBe(line);
      await push({}, { rc: true });
    }
  });
});

const SYSTEM_DIRS = ['/usr/bin', '/bin', '/usr/local/bin', '/opt/homebrew/bin'];
const systemTool = (name) => SYSTEM_DIRS.map((d) => path.join(d, name)).find((f) => fs.existsSync(f));
const SHELLS = [['sh', []], ['bash', []], ['zsh', []], ['busybox', ['sh']]]
  .map(([name, args]) => [name, systemTool(name), args]).filter(([, bin]) => bin);
// Every program the script may start. Each is a stand-in that notes its arguments and its
// environment, then becomes the real one. Busybox runs its own applets instead of what is on PATH,
// so the tests that work through a stand-in leave it out.
const PROGRAMS = ['cat', 'chmod', 'cksum', 'cp', 'date', 'grep', 'ls', 'mkdir', 'mv', 'readlink', 'rm', 'sed', 'tail', 'touch', 'tr'];

describe.each(SHELLS)('run by %s', (name, shell, shellArgs) => {
  const ownApplets = name === 'busybox';
  let root;
  let home;
  let bin;
  let seen;
  let gitconfig;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tmx-ghpush-')));
    home = path.join(root, 'home');
    bin = path.join(root, 'bin');
    seen = path.join(root, 'seen');
    gitconfig = path.join(home, '.gitconfig');
    fs.mkdirSync(home);
    fs.mkdirSync(bin);
    for (const p of PROGRAMS) {
      exe(path.join(bin, p), `#!/bin/sh\n{ echo "${p} $*"; ${systemTool('env')}; } >> '${seen}'\nexec ${systemTool(p)} "$@"\n`);
    }
  });
  afterEach(() => {
    if (fs.existsSync(seen)) noTokenIn(fs.readFileSync(seen, 'utf8'));
    fs.rmSync(root, { recursive: true, force: true });
  });

  // The search folders are a test's own, so a real gh or git in /usr/bin is out of reach.
  const run = (stdin, { rc = false, before = '' } = {}) => {
    const script = before + buildPushScript({ helper: HELPER, wrapper: WRAPPER, rc, toolDirs: [path.join(root, 'more')] });
    const r = spawnSync(shell, [...shellArgs, '-c', script], {
      input: stdin, encoding: 'utf8', timeout: 15000, cwd: root, env: { HOME: home, PATH: bin },
    });
    expect(r.error).toBeUndefined();
    noTokenIn(r.stdout + r.stderr);
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  const push = (over = {}, opts) => {
    const r = run(encodePushInput({ ...FULL, ...over }), opts);
    expect(r).toMatchObject({ status: 0, stderr: '' });
    expect(r.stdout).toMatch(/^__GHACCESS__ [^\n]*\n$/);
    return parsePushReport(r.stdout);
  };
  const git = (args, input = '') => {
    const r = spawnSync(systemTool('git'), args, {
      input, encoding: 'utf8', timeout: 15000, cwd: root, detached: true,
      env: { HOME: home, PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'true' },
    });
    return r.stdout;
  };
  const passwordFor = (repo) => /^password=(.*)$/m.exec(git(['credential', 'fill'], `url=https://github.com/${repo}\n\n`))?.[1];
  const listing = () => fs.readdirSync(path.join(home, GH_DIR)).sort();
  const ALL = ['expires', 'git-credential', 'gitconfig', 'repos', 'token-1-read', 'token-1-write', 'token-2-read', 'token-2-write'];

  test('the whole push, its repeat and its removal', () => {
    fs.writeFileSync(gitconfig, OPERATOR + GH_BLOCK);
    exe(path.join(root, 'more/gh'), STAND_IN_GH);
    exe(path.join(root, 'more/git'), '');
    expect(push({}, { rc: true })).toEqual({ gh: true, git: true, wrapper: 'installed', pathLine: true, ownLogin: false, include: 'moved' });
    expect(listing()).toEqual(ALL);
    expect(fs.readFileSync(path.join(home, GH_DIR, 'git-credential'), 'utf8')).toBe(HELPER);
    expect(fs.readFileSync(path.join(home, '.local/bin/gh'), 'utf8')).toBe(WRAPPER);
    expect(passwordFor('you/billing-api')).toBe(TOKENS.W1);
    expect(push()).toMatchObject({ include: 'ok', pathLine: true });
    expect(push(EMPTY)).toMatchObject({ include: 'ok', wrapper: 'installed' });
    expect(listing()).toEqual(['git-credential', 'gitconfig']);
    expect(passwordFor('you/billing-api')).toBe('own-login');
    expect(fs.readFileSync(gitconfig, 'utf8')).toBe(OPERATOR + GH_BLOCK + ENTRY);
  });

  test.skipIf(ownApplets)('no program is given a token, in its arguments or its environment, whatever the rc files set', () => {
    // allexport, xtrace and noclobber, as a shell start-up file may leave them.
    const r = run(encodePushInput(FULL), { before: 'set -axC\n', rc: true });
    expect(r.status).toBe(0);
    expect(listing()).toEqual(ALL);
    const log = fs.readFileSync(seen, 'utf8');
    for (const p of ['cat', 'chmod', 'mv']) expect(log).toContain(`\n${p} `);
    noTokenIn(log);
    fs.appendFileSync(gitconfig, OPERATOR); // noclobber: over a file that exists
    expect(parsePushReport(run(encodePushInput(FULL), { before: 'set -axC\n' }).stdout).include).toBe('moved');
  });

  test('an invalid line writes nothing, exits non-zero and is not echoed', () => {
    const ok = encodePushInput(FULL).toString();
    const at = (line, instead) => { expect(ok).toContain(line); return ok.replace(line, instead); };
    const bad = [
      at('ttl 3000', 'ttl 3601'), at('ttl 3000', 'ttl 030'), at('ttl 3000', 'ttl -1'), at('ttl 3000', 'ttl '),
      at('ttl 3000', 'ttl 99999999999999999999'), at('ttl 3000', 'ttl 1;id'), at('ttl 3000\n', ''),
      at('rewrite 1', 'rewrite 2'), at('rewrite 1', 'rewrite'), at('rewrite 1\n', ''),
      at('token 1 read ', 'token 6 read '), at('token 1 read ', 'token 0 read '), at('token 1 read ', 'token 11 read '),
      at('token 1 read ', 'token 1 admin '), at('token 1 read ', 'token  1 read '), at('token 1 read ', 'token ../x read '),
      at(TOKENS.R1, ''), at(TOKENS.R1, 'two words'), at(TOKENS.R1, 'tab\there'), at(TOKENS.R1, 'quo"te'), at(TOKENS.R1, 'cr\r'),
      at('repo write 1 you/', 'repo write 6 you/'), at('repo write 1 you/', 'repo admin 1 you/'),
      at('you/billing-api', 'you/billing api'), at('you/billing-api', 'you'), at('you/billing-api', 'you/a/b'),
      at('you/billing-api', '/b'), at('you/billing-api', 'you/'), at('you/billing-api', 'you/$(id)'), at('you/billing-api', 'y_u/b'),
      at('you/billing-api', 'you/.'), at('you/billing-api', 'you/..'),
      at('end', 'include 1\nend'), at('end', '\nend'), at('end', 'ending\nend'), at('end', ' end\nend'), at('end', '\u001b[31m\nend'),
    ];
    for (const text of bad) {
      expect(run(text), JSON.stringify(text.slice(0, 40))).toEqual({ status: 1, stdout: '', stderr: 'invalid\n' });
    }
    expect(fs.readdirSync(home)).toEqual([]);
  });

  test('zero repo lines are the removal, whatever ttl and tokens came with them', () => {
    push();
    expect(run(`ttl 3000\nrewrite 1\ntoken 1 read ${TOKENS.R1}\nend\n`).status).toBe(0);
    expect(listing()).toEqual(['git-credential', 'gitconfig']);
    expect(fs.readFileSync(path.join(home, GH_DIR, 'gitconfig'), 'utf8')).toBe('');
  });

  test('without a real gh no wrapper is installed; our own wrapper is not a real gh', () => {
    expect(push()).toMatchObject({ gh: false, git: false, wrapper: 'none' });
    expect(fs.existsSync(path.join(home, '.local'))).toBe(false);
    exe(path.join(root, 'more/gh'), WRAPPER);
    expect(push()).toMatchObject({ gh: false, wrapper: 'none' });
    fs.writeFileSync(path.join(root, 'more/gh'), STAND_IN_GH, { mode: 0o755 });
    fs.chmodSync(path.join(root, 'more/gh'), 0o644); // not a program
    expect(push()).toMatchObject({ gh: false, wrapper: 'none' });
    fs.chmodSync(path.join(root, 'more/gh'), 0o755);
    expect(push()).toMatchObject({ gh: true, wrapper: 'installed' });
    // gh was removed from the box later: the wrapper stays, and is not counted.
    fs.rmSync(path.join(root, 'more/gh'));
    expect(push()).toMatchObject({ gh: false, wrapper: 'none' });
    expect(fs.existsSync(path.join(home, '.local/bin/gh'))).toBe(true);
  });

  test('~/.local/bin is made as any program would make it, and a folder that exists keeps its mode', () => {
    exe(path.join(root, 'more/gh'), STAND_IN_GH);
    const local = path.join(home, '.local');
    const made = () => [mode(local), mode(path.join(local, 'bin')), mode(path.join(local, 'bin/gh'))];
    expect(push().wrapper).toBe('installed');
    expect(made()).toEqual([0o755, 0o755, 0o700]);
    expect(mode(path.join(home, GH_DIR))).toBe(0o700);
    fs.rmSync(local, { recursive: true });
    fs.mkdirSync(local);
    fs.chmodSync(local, 0o700);
    expect(push().wrapper).toBe('installed');
    expect(made()).toEqual([0o700, 0o755, 0o700]);
    fs.chmodSync(path.join(local, 'bin'), 0o700);
    fs.rmSync(path.join(local, 'bin/gh'));
    expect(push().wrapper).toBe('installed');
    expect(made()).toEqual([0o700, 0o700, 0o700]);
  });

  test('a HOME with a space works, one with a quote is include=failed', () => {
    home = path.join(root, 'my home');
    gitconfig = path.join(home, '.gitconfig');
    fs.mkdirSync(home);
    fs.writeFileSync(gitconfig, OPERATOR);
    exe(path.join(root, 'more/gh'), STAND_IN_GH);
    expect(push({}, { rc: true })).toMatchObject({ include: 'moved', wrapper: 'installed', pathLine: true });
    expect(passwordFor('you/billing-api')).toBe(TOKENS.W1);
    for (const odd of ["it's", 'say "hi"', 'back\\slash', 'new\nline']) {
      home = path.join(root, odd);
      gitconfig = path.join(home, '.gitconfig');
      fs.mkdirSync(home);
      fs.writeFileSync(gitconfig, OPERATOR);
      expect(push().include, odd).toBe('failed');
      expect(fs.readFileSync(gitconfig, 'utf8')).toBe(OPERATOR);
      expect(listing()).toEqual(ALL.filter((n) => n !== 'gitconfig'));
    }
  });

  test('a ~/.gitconfig that is no readable file is include=failed and left as it is', () => {
    fs.symlinkSync('nowhere', gitconfig);
    expect(push().include).toBe('failed');
    expect(fs.readlinkSync(gitconfig)).toBe('nowhere');
    expect(fs.existsSync(path.join(home, 'nowhere'))).toBe(false);
    fs.rmSync(gitconfig);
    fs.mkdirSync(gitconfig);
    expect(push().include).toBe('failed');
    expect(fs.readdirSync(gitconfig)).toEqual([]);
    fs.rmdirSync(gitconfig);
    if (!isRoot) {
      fs.writeFileSync(gitconfig, OPERATOR, { mode: 0o200 });
      expect(push().include).toBe('failed');
      fs.chmodSync(gitconfig, 0o600);
      expect(fs.readFileSync(gitconfig, 'utf8')).toBe(OPERATOR);
    }
    expect(listing()).toEqual(ALL);
  });

  test('a missing ~/.gitconfig is made for its owner only', () => {
    expect(push().include).toBe('moved');
    expect(fs.readFileSync(gitconfig, 'utf8')).toBe(ENTRY);
    expect(mode(gitconfig)).toBe(0o600);
  });

  test("the operator's lines come through byte for byte", () => {
    const every = Buffer.from(Array.from({ length: 255 }, (_, i) => i + 1)); // all bytes but NUL
    const files = [
      Buffer.concat([Buffer.from('[a]\n\tb = "x"\r\n;  \\t %s $(id) `id` '), every, Buffer.from('\n\n\n\t\n')]),
      Buffer.from('\ufeff[user]\n\tname = Zoë  \n'),
      Buffer.from('\n\n'),
    ];
    for (const bytes of files) {
      fs.writeFileSync(gitconfig, bytes);
      expect(push().include).toBe('moved');
      expect(fs.readFileSync(gitconfig).equals(Buffer.concat([bytes, Buffer.from(ENTRY)]))).toBe(true);
      expect(push().include).toBe('ok');
    }
    // A last line without its newline gets one.
    fs.writeFileSync(gitconfig, '[user]\n\tname = You');
    expect(push().include).toBe('moved');
    expect(fs.readFileSync(gitconfig, 'utf8')).toBe(`[user]\n\tname = You\n${ENTRY}`);
    // One that ends in a continuation would swallow our first line: an empty line ends it.
    fs.writeFileSync(gitconfig, '[user]\n\tname = You\\\n');
    expect(push().include).toBe('moved');
    expect(fs.readFileSync(gitconfig, 'utf8')).toBe(`[user]\n\tname = You\\\n\n${ENTRY}`);
    expect(git(['config', '--global', 'user.name'])).toBe('You\n');
    expect(passwordFor('you/billing-api')).toBe(TOKENS.W1);
    // A shell cannot carry a NUL, so such a file is not touched.
    fs.writeFileSync(gitconfig, '[a]\n\tb = x\0y\n');
    expect(push().include).toBe('failed');
    expect(fs.readFileSync(gitconfig, 'latin1')).toBe('[a]\n\tb = x\0y\n');
  });

  test('blank lines after our entry are still the end of the file; duplicates and strays are cleaned up', () => {
    fs.writeFileSync(gitconfig, `${OPERATOR}${ENTRY}\n  \n`);
    expect(push().include).toBe('ok');
    expect(fs.readFileSync(gitconfig, 'utf8')).toBe(`${OPERATOR}${ENTRY}\n  \n`);
    fs.writeFileSync(gitconfig, `${ENTRY}${OPERATOR}${ENTRY}[core]\n\tpager = less\n`);
    expect(push().include).toBe('moved');
    expect(fs.readFileSync(gitconfig, 'utf8')).toBe(`${OPERATOR}[core]\n\tpager = less\n${ENTRY}`);
  });

  // `git config --global include.path X` writes X under the last [include] header, which is ours.
  // Dropping that header alone would hand the operator's line to the section before it.
  test("an include of the operator's that git filed under our header keeps a header", () => {
    fs.writeFileSync(path.join(home, 'mine'), '[user]\n\tname = Included\n');
    for (const how of [['--add'], []]) {
      fs.writeFileSync(gitconfig, OPERATOR);
      push();
      git(['config', '--global', ...how, 'include.path', '~/mine']);
      expect(push().include).toBe('moved');
      expect(fs.readFileSync(gitconfig, 'utf8')).toBe(`${OPERATOR}[include]\n\tpath = ~/mine\n${ENTRY}`);
      expect(git(['config', '--global', '--includes', 'user.name'])).toBe('Included\n');
      expect(push().include).toBe('ok');
    }
  });

  // The write of ~/.gitconfig goes the way of git's own: a lock file beside the real file, filled
  // and checked there, then renamed over it.
  const lock = () => `${gitconfig}.lock`;
  const record = () => path.join(home, GH_DIR, 'gitconfig-lock');
  // `program` does `first` before its work when its first two arguments match the pattern.
  const standIn = (program, pattern, first) => exe(path.join(bin, program), `#!/bin/sh\ncase "$1$2" in ${pattern}) ${first} ;; esac\nexec ${systemTool(program)} "$@"\n`);
  const plain = (...programs) => { for (const p of programs) exe(path.join(bin, p), `#!/bin/sh\nexec ${systemTool(p)} "$@"\n`); };
  // The live file as it was: the bytes, the mode, and not even replaced by an equal one.
  const live = () => { const st = fs.statSync(gitconfig); return `${st.ino} ${st.mtimeMs} ${st.mode} ${fs.readFileSync(gitconfig, 'latin1')}`; };

  test.skipIf(ownApplets)('a push killed at any step of the write leaves ~/.gitconfig whole, and the next one clears up', () => {
    const steps = [
      ['cp', '*', 'kill -9 $PPID; exit 1'],
      ['cat', '*/gitconfig-after.*', `${systemTool('head')} -c 20 "$1"; kill -9 $PPID; exit 1`],
      ['mv', '*.gitconfig.lock*', 'kill -9 $PPID; exit 1'],
    ];
    for (const [program, pattern, first] of steps) {
      for (const next of [{}, EMPTY]) {
        fs.rmSync(gitconfig, { force: true });
        fs.writeFileSync(gitconfig, OPERATOR);
        const before = live();
        standIn(program, pattern, first);
        const r = spawnSync(shell, [...shellArgs, '-c', buildPushScript({ helper: HELPER, wrapper: WRAPPER, toolDirs: ['/none'] })], {
          input: encodePushInput(FULL), timeout: 15000, cwd: root, env: { HOME: home, PATH: bin },
        });
        expect(r.signal, program).toBe('SIGKILL');
        expect(live(), program).toBe(before);
        expect(fs.existsSync(lock()), program).toBe(true);
        expect(fs.readFileSync(record(), 'utf8')).toBe(`${lock()}\n`);
        plain(program);
        expect(push(next).include).toBe(next === EMPTY ? 'ok' : 'moved');
        expect(fs.readFileSync(gitconfig, 'utf8')).toBe(next === EMPTY ? OPERATOR : OPERATOR + ENTRY);
        expect(fs.existsSync(lock())).toBe(false);
        expect(listing()).toEqual(next === EMPTY ? ['git-credential', 'gitconfig'] : ALL);
      }
    }
  });

  test.skipIf(ownApplets)('a push told to stop during the write gives its lock up itself', () => {
    fs.writeFileSync(gitconfig, OPERATOR);
    const before = live();
    standIn('cat', '*/gitconfig-after.*', 'kill -TERM $PPID');
    expect(run(encodePushInput(FULL))).toMatchObject({ status: 1, stdout: '' });
    expect(live()).toBe(before);
    expect(fs.existsSync(lock())).toBe(false);
    expect(listing()).toEqual(ALL);
  });

  test.skipIf(ownApplets)('a write that breaks half-way never reaches ~/.gitconfig', () => {
    fs.writeFileSync(gitconfig, OPERATOR, { mode: 0o640 });
    const before = live();
    const breaks = [
      ['cat', '*/gitconfig-after.*', "printf '[us'; exit 1"], // the disk fills up
      ['cat', '*/gitconfig-after.*', "printf '[us'; exit 0"], // a short write nobody reports
      ['cp', '*', 'exit 1'],
      ['mv', '*.gitconfig.lock*', 'exit 1'],
    ];
    for (const [program, pattern, first] of breaks) {
      standIn(program, pattern, first);
      expect(push().include, `${program}: ${first}`).toBe('failed');
      expect(live()).toBe(before);
      expect(fs.existsSync(lock())).toBe(false);
      expect(listing()).toEqual(ALL);
      plain(program);
    }
    expect(push().include).toBe('moved');
    // Nor is a file made that was not there.
    fs.rmSync(gitconfig);
    standIn('cat', '*/gitconfig-after.*', "printf '[us'; exit 1");
    expect(push().include).toBe('failed');
    expect(fs.readdirSync(home).filter((n) => n.startsWith('.gitconfig'))).toEqual([]);
  });

  test("somebody else's ~/.gitconfig.lock is waited for, never removed", () => {
    fs.writeFileSync(gitconfig, OPERATOR);
    fs.writeFileSync(lock(), 'theirs');
    const before = live();
    for (let i = 0; i < 2; i += 1) { // also at the second push: no record was left behind
      expect(push().include).toBe('failed');
      expect(live()).toBe(before);
      expect(fs.readFileSync(lock(), 'utf8')).toBe('theirs');
      expect(listing()).toEqual(ALL);
    }
    fs.rmSync(lock());
    expect(push().include).toBe('moved');
    // With our entry last there is nothing to write, so no lock is asked for.
    fs.writeFileSync(lock(), 'theirs');
    expect(push().include).toBe('ok');
    expect(fs.readFileSync(lock(), 'utf8')).toBe('theirs');
  });

  test("somebody else's lock stays whatever stands around our entry in the file", () => {
    fs.writeFileSync(gitconfig, OPERATOR);
    push();
    git(['config', '--global', '--unset', 'include.path']);
    const bareHeader = fs.readFileSync(gitconfig, 'utf8'); // what git itself makes of our entry
    expect(bareHeader).toBe(`${OPERATOR}[include] # tmuxifier-github\n`);
    const files = {
      'a comment after it': [`${OPERATOR}${ENTRY}# a comment of mine\n`, `${OPERATOR}# a comment of mine\n${ENTRY}`],
      'its bare header last': [bareHeader, OPERATOR + ENTRY],
      'a section after it': [`${OPERATOR}${ENTRY}[core]\n\tpager = less\n`, `${OPERATOR}[core]\n\tpager = less\n${ENTRY}`],
    };
    for (const [what, [text, moved]] of Object.entries(files)) {
      fs.writeFileSync(gitconfig, text);
      fs.writeFileSync(lock(), 'theirs\n\u00e9');
      const [file, theirs] = [live(), fs.readFileSync(lock())];
      expect(push().include, what).toBe('failed');
      expect(fs.existsSync(lock()), what).toBe(true);
      expect(fs.readFileSync(lock()).equals(theirs), what).toBe(true);
      expect(live(), what).toBe(file);
      expect(listing()).toEqual(ALL);
      fs.rmSync(lock());
      expect(push().include, what).toBe('moved');
      expect(fs.readFileSync(gitconfig, 'utf8'), what).toBe(moved);
    }
  });

  test.skipIf(ownApplets)('a lock taken by somebody the moment ours is renamed away is theirs', () => {
    fs.writeFileSync(gitconfig, OPERATOR);
    standIn('mv', '*.gitconfig.lock*', `${systemTool('mv')} "$@"; echo theirs > '${lock()}'; exit 0`);
    expect(push().include).toBe('moved');
    expect(fs.readFileSync(lock(), 'utf8')).toBe('theirs\n');
    expect(listing()).toEqual(ALL);
  });

  test('a record that names another path removes nothing but itself', () => {
    push();
    fs.writeFileSync(gitconfig, OPERATOR);
    const other = path.join(home, 'other.lock');
    for (const [named, theirs] of [[other, other], [gitconfig, lock()], [`${lock()}x`, lock()], ['', lock()]]) {
      fs.writeFileSync(theirs, 'theirs');
      fs.writeFileSync(record(), `${named}\n`);
      expect(push().include, named).toBe(theirs === other ? 'moved' : 'failed');
      expect(fs.readFileSync(theirs, 'utf8')).toBe('theirs');
      expect(fs.existsSync(record())).toBe(false);
      fs.rmSync(theirs);
      fs.writeFileSync(gitconfig, OPERATOR);
    }
  });

  test('git writes the file right after a push: no lock is left', () => {
    fs.writeFileSync(gitconfig, OPERATOR);
    push();
    git(['config', '--global', 'user.x', 'y']);
    expect(git(['config', '--global', 'user.x'])).toBe('y\n');
    expect(fs.existsSync(lock())).toBe(false);
  });

  test('links are followed to the real file, whose mode stays', () => {
    const real = path.join(home, 'dot files/git/config');
    fs.mkdirSync(path.dirname(real), { recursive: true });
    fs.mkdirSync(path.join(home, 'links'));
    const chains = [
      { '.gitconfig': 'dot files/git/config' },
      { '.gitconfig': real },
      { '.gitconfig': 'links/one', 'links/one': '../dot files/git/config' },
      { '.gitconfig': path.join(home, 'links/one'), 'links/one': 'two', 'links/two': real },
    ];
    for (const chain of chains) {
      for (const bits of [0o644, 0o600]) {
        fs.rmSync(real, { force: true });
        fs.writeFileSync(real, OPERATOR);
        fs.chmodSync(real, bits);
        for (const [at, to] of Object.entries(chain)) {
          fs.rmSync(path.join(home, at), { force: true });
          fs.symlinkSync(to, path.join(home, at));
        }
        // The lock is the real file's, as git's is.
        fs.writeFileSync(`${real}.lock`, '');
        expect(push().include).toBe('failed');
        fs.rmSync(`${real}.lock`);
        expect(push().include).toBe('moved');
        for (const [at, to] of Object.entries(chain)) expect(fs.readlinkSync(path.join(home, at))).toBe(to);
        expect(fs.readFileSync(real, 'utf8')).toBe(OPERATOR + ENTRY);
        expect(mode(real)).toBe(bits);
        expect(fs.readdirSync(path.dirname(real))).toEqual(['config']);
        expect(passwordFor('you/billing-api')).toBe(TOKENS.W1);
        expect(push().include).toBe('ok');
      }
    }
    // A loop ends, as a failure.
    fs.rmSync(gitconfig);
    fs.symlinkSync('.gitconfig', gitconfig);
    expect(push().include).toBe('failed');
    expect(fs.readlinkSync(gitconfig)).toBe('.gitconfig');
  });

  test.skipIf(isRoot)('a folder that takes no new file is include=failed, and nothing in it changes', () => {
    const dir = path.join(home, 'dotfiles');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'gitconfig'), OPERATOR);
    fs.symlinkSync('dotfiles/gitconfig', gitconfig);
    const before = live();
    fs.chmodSync(dir, 0o500);
    try {
      expect(push().include).toBe('failed');
      expect(live()).toBe(before);
      expect(fs.readdirSync(dir)).toEqual(['gitconfig']);
      expect(listing()).toEqual(ALL);
    } finally { fs.chmodSync(dir, 0o700); }
  });

  test.skipIf(ownApplets)('an edit made while the push writes is kept, and the next push builds on it', () => {
    for (const text of [OPERATOR, null]) {
      fs.rmSync(gitconfig, { force: true });
      if (text) fs.writeFileSync(gitconfig, text);
      // Between the preparation and the rename, by something that knows no lock (an editor).
      standIn('cat', '*/gitconfig-after.*', `echo '# edited' >> '${gitconfig}'`);
      expect(push().include).toBe('failed');
      expect(fs.readFileSync(gitconfig, 'utf8')).toBe(`${text ?? ''}# edited\n`);
      expect(fs.existsSync(lock())).toBe(false);
      expect(listing()).toEqual(ALL);
      plain('cat');
      expect(push().include).toBe('moved');
      expect(fs.readFileSync(gitconfig, 'utf8')).toBe(`${text ?? ''}# edited\n${ENTRY}`);
    }
  });

  test.skipIf(ownApplets || isRoot)('when the new content cannot even be prepared, nothing is written', () => {
    fs.writeFileSync(gitconfig, OPERATOR);
    const before = live();
    const dir = path.join(home, GH_DIR);
    // Our folder takes no new file from the moment the file was looked at.
    standIn('tr', '*', `${systemTool('chmod')} 500 '${dir}'`);
    const r = run(encodePushInput(FULL));
    fs.chmodSync(dir, 0o700);
    expect(r.status).toBe(0);
    expect(parsePushReport(r.stdout).include).toBe('failed');
    expect(live()).toBe(before);
    expect(fs.existsSync(lock())).toBe(false);
  });

  test.skipIf(isRoot)('an rc file that cannot be written does not fail the push', () => {
    fs.writeFileSync(path.join(home, '.bashrc'), 'alias ll="ls -l"', { mode: 0o444 });
    expect(push({}, { rc: true }).pathLine).toBe(true); // .profile took it
  });

  test('a file of ours that cannot be written fails the push, with one word', () => {
    fs.mkdirSync(path.join(home, GH_DIR, 'repos'), { recursive: true });
    expect(run(encodePushInput(FULL))).toEqual({ status: 1, stdout: '', stderr: 'failed\n' });
    expect(fs.existsSync(gitconfig)).toBe(false);
    fs.rmSync(path.join(home, '.tmuxifier-auth'), { recursive: true });
    fs.writeFileSync(path.join(home, '.tmuxifier-auth'), '');
    const r = run(encodePushInput(FULL));
    expect(r.status).toBe(1);
    expect(r.stdout).toBe('');
  });

  test('a leftover of a push that was killed is removed by the next one, also by a removal', () => {
    for (const over of [{}, EMPTY]) {
      push();
      for (const n of ['push.tmp.4711', 'gitconfig-after.4711', 'gitconfig-before.4711']) fs.writeFileSync(path.join(home, GH_DIR, n), TOKENS.R1);
      push(over);
      expect(listing().filter((n) => n.endsWith('.4711'))).toEqual([]);
    }
  });

  test('a ~/.local/bin that cannot be written costs the wrapper only', () => {
    exe(path.join(root, 'more/gh'), STAND_IN_GH);
    fs.writeFileSync(path.join(home, '.local'), '');
    const r = run(encodePushInput(FULL));
    expect(r.status).toBe(0);
    expect(parsePushReport(r.stdout)).toMatchObject({ gh: true, wrapper: 'none', include: 'moved' });
    if (!isRoot) {
      fs.rmSync(path.join(home, '.local'));
      fs.mkdirSync(path.join(home, '.local/bin'), { recursive: true });
      fs.chmodSync(path.join(home, '.local/bin'), 0o500);
      expect(push()).toMatchObject({ gh: true, wrapper: 'none', include: 'ok' });
      fs.chmodSync(path.join(home, '.local/bin'), 0o700);
    }
  });
});
