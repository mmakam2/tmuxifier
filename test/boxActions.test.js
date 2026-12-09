import { test, expect } from 'vitest';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildEnsureTmuxRemote, buildEnsureSessionRemote, buildKillTmuxRemote, buildFrameworkUpdateClamps, createBoxActions, resolveTools, TOOL_IDS, NODE_MAJOR, TMUX_CLIPBOARD_LINE } from '../src/server/boxActions.js';

// The generated script uses sed and grep (framework rc edits, and the always-on
// update clamps). The fake-PATH harnesses below are deliberately hermetic — no
// real curl, apt-get or git — so link in only those two rather than widening
// PATH to the system directories.
//
// Inert `chsh` and `sudo` stubs are a SAFETY NET, not a fixture: the script this
// runs calls `chsh -s "$ZSH_BIN" root`, so any future change that lets chsh
// resolve would set the developer's own login shell to a fake zsh inside a temp
// directory — which breaks every login on the machine once that directory is
// gone. Learned the hard way. The script tolerates a missing chsh (`|| true`),
// so stubbing it changes no assertion.
async function linkCoreutils(dir) {
  for (const bin of ['sed', 'grep']) {
    for (const candidate of [`/usr/bin/${bin}`, `/bin/${bin}`]) {
      try {
        await fs.access(candidate);
        await fs.symlink(candidate, path.join(dir, bin));
        break;
      } catch { /* try the next location */ }
    }
  }
  for (const bin of ['chsh', 'sudo']) {
    await fs.writeFile(path.join(dir, bin), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }
}

function runShell(script, env) {
  return new Promise((resolve) => {
    execFile('/bin/sh', ['-c', script], { env: { ...process.env, ...env }, timeout: 5000 }, (err, stdout, stderr) => {
      resolve({ code: err && typeof err.code === 'number' ? err.code : err ? 1 : 0, stdout, stderr });
    });
  });
}

// Syntax-check a script without executing it (`sh -n <file>`): catches quoting /
// unbalanced-block regressions in the generated setup script.
async function syntaxCheck(script) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tmuxifier-syntax-'));
  const file = path.join(dir, 'setup.sh');
  await fs.writeFile(file, script);
  return new Promise((resolve) => {
    execFile('/bin/sh', ['-n', file], { timeout: 5000 }, (err, stdout, stderr) => {
      resolve({ code: err && typeof err.code === 'number' ? err.code : err ? 1 : 0, stdout, stderr });
    });
  });
}

test('buildEnsureTmuxRemote installs tmux when missing and creates the session', () => {
  const remote = buildEnsureTmuxRemote('web', "echo 'hi'");
  expect(remote).toContain('command -v tmux');
  expect(remote).toContain('apt-get install -y --no-install-recommends tmux');
  expect(remote).toContain('apt-get update || true');
  expect(remote).toContain('dnf install -y tmux');
  expect(remote).toContain("\"$TMUX_BIN\" has-session -t '=web'");
  expect(remote).toContain("\"$TMUX_BIN\" new-session -d -s 'web' 'echo '\\''hi'\\'''");
});

test('buildEnsureTmuxRemote installs tmux before the optional tools', () => {
  // tmux is the one thing the terminal needs; the tools (esp. `upgrade`) are
  // slow and failure-prone under `set -eu`. Installing tmux first means a tool
  // failure or a mid-run interruption still leaves a terminal-usable box.
  const remote = buildEnsureTmuxRemote('web', undefined, { tools: ['upgrade', 'node'] });
  const tmuxIdx = remote.indexOf('--no-install-recommends tmux');
  const upgradeIdx = remote.indexOf('apt-get -y upgrade'); // the `upgrade` tool block
  expect(tmuxIdx).toBeGreaterThan(-1);
  expect(upgradeIdx).toBeGreaterThan(-1);
  expect(tmuxIdx).toBeLessThan(upgradeIdx);
});

test('buildEnsureTmuxRemote includes Oh My Tmux manual install steps when requested', () => {
  const remote = buildEnsureTmuxRemote('web', undefined, { installOhMyTmux: true });

  expect(remote).toContain('https://github.com/gpakosz/.tmux.git');
  expect(remote).toContain('git clone --single-branch https://github.com/gpakosz/.tmux.git .tmux');
  expect(remote).toContain('ln -s -f .tmux/.tmux.conf .tmux.conf');
  expect(remote).toContain('cp .tmux/.tmux.conf.local .tmux.conf.local');
  expect(remote).toContain("sed -i 's/^set -g mouse on/set -g mouse off/' .tmux.conf.local");
});

test('buildEnsureTmuxRemote skips package managers when tmux is already installed', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tmuxifier-actions-'));
  const tmuxLog = path.join(dir, 'tmux.log');
  const aptLog = path.join(dir, 'apt.log');
  await fs.writeFile(path.join(dir, 'tmux'), '#!/bin/sh\necho "$*" >> "$TMUXIFIER_TMUX_LOG"\nexit 0\n', { mode: 0o755 });
  await fs.writeFile(path.join(dir, 'apt-get'), '#!/bin/sh\necho "$*" >> "$TMUXIFIER_APT_LOG"\nexit 88\n', { mode: 0o755 });

  await fs.writeFile(path.join(dir, 'git'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await linkCoreutils(dir);

  const res = await runShell(buildEnsureTmuxRemote('web'), {
    PATH: dir,
    TMUXIFIER_TMUX_LOG: tmuxLog,
    TMUXIFIER_APT_LOG: aptLog,
  });

  expect(res.code).toBe(0);
  await expect(fs.readFile(tmuxLog, 'utf8')).resolves.toContain('has-session -t =web');
  await expect(fs.stat(aptLog)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('buildEnsureTmuxRemote includes zsh and Oh My Zsh install steps when requested', () => {
  const remote = buildEnsureTmuxRemote('web', undefined, { installOhMyZsh: true });

  // Installs zsh via package manager detection
  expect(remote).toContain('command -v zsh');
  expect(remote).toContain('apt-get install -y --no-install-recommends zsh');
  expect(remote).toContain('dnf install -y zsh');

  // Fetches upstream Oh My Zsh install script
  expect(remote).toContain('https://raw.github.com/ohmyzsh/ohmyzsh/master/tools/install.sh');
  expect(remote).toContain('OHMYZSH="$(curl');
  expect(remote).toContain('RUNZSH=no');
  expect(remote).toContain('</dev/null');
  expect(remote).toContain('ZSH_THEME="blinks"');
  expect(remote).toContain('chsh -s "$ZSH_BIN"');
  expect(remote).toContain('default-shell');
});

test('buildEnsureTmuxRemote omits Oh My Zsh steps when not requested', () => {
  const remote = buildEnsureTmuxRemote('web', undefined, {});
  expect(remote).not.toContain('command -v zsh');
  expect(remote).not.toContain('https://raw.github.com/ohmyzsh/ohmyzsh/master/tools/install.sh');
  expect(remote).not.toContain('RUNZSH=no');
});

test('buildEnsureTmuxRemote skips Oh My Zsh clone when .oh-my-zsh exists', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tmuxifier-oh-my-zsh-'));
  await fs.mkdir(path.join(dir, '.oh-my-zsh'));
  await fs.writeFile(path.join(dir, 'zsh'), '#!/bin/sh\necho "$*" >> "$TMUXIFIER_ZSH_LOG"\nexit 0\n', { mode: 0o755 });
  await fs.writeFile(path.join(dir, 'tmux'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await fs.writeFile(path.join(dir, 'git'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await linkCoreutils(dir);
  await fs.writeFile(path.join(dir, 'curl'), '#!/bin/sh\necho curled >> "$TMUXIFIER_CURL_LOG"\nexit 0\n', { mode: 0o755 });
  const curlLog = path.join(dir, 'curl.log');

  const res = await runShell(`cd ${JSON.stringify(dir)}
${buildEnsureTmuxRemote('web', undefined, { installOhMyZsh: true })}`, {
    PATH: dir,
    TMUXIFIER_CURL_LOG: curlLog,
  });

  expect(res.code).toBe(0);
  await expect(fs.stat(curlLog)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('buildEnsureTmuxRemote includes Oh My Bash install steps when requested', () => {
  const remote = buildEnsureTmuxRemote('web', undefined, { installOhMyBash: true });

  // Detects bash binary
  expect(remote).toContain('command -v bash');

  // Fetches upstream Oh My Bash install script
  expect(remote).toContain('https://raw.githubusercontent.com/ohmybash/oh-my-bash/master/tools/install.sh');
  expect(remote).toContain('OMB="$(curl');
  expect(remote).toContain('</dev/null');

  // Runs chsh to set default shell to bash (mirrors OMZ pattern)
  expect(remote).toContain('chsh -s "$BASH_BIN"');

  // Sets tmux default-shell to bash and respawns
  expect(remote).toContain('default-shell');
  expect(remote).toContain('BASH_BIN');
});

test('buildEnsureTmuxRemote omits Oh My Bash steps when not requested', () => {
  const remote = buildEnsureTmuxRemote('web', undefined, {});
  expect(remote).not.toContain('command -v bash');
  expect(remote).not.toContain('https://raw.githubusercontent.com/ohmybash/oh-my-bash/master/tools/install.sh');
  // BASH_BIN appears in the unconditional default-shell line (same pattern as ZSH_BIN), so we don't assert its absence
});

test('buildEnsureTmuxRemote skips Oh My Bash clone when .oh-my-bash exists', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tmuxifier-oh-my-bash-'));
  await fs.mkdir(path.join(dir, '.oh-my-bash'));
  await fs.writeFile(path.join(dir, 'bash'), '#!/bin/sh\necho "$*" >> "$TMUXIFIER_BASH_LOG"\nexit 0\n', { mode: 0o755 });
  await fs.writeFile(path.join(dir, 'tmux'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await fs.writeFile(path.join(dir, 'git'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await linkCoreutils(dir);
  await fs.writeFile(path.join(dir, 'curl'), '#!/bin/sh\necho curled >> "$TMUXIFIER_CURL_LOG"\nexit 0\n', { mode: 0o755 });
  const curlLog = path.join(dir, 'curl.log');

  const res = await runShell(`cd ${JSON.stringify(dir)}
${buildEnsureTmuxRemote('web', undefined, { installOhMyBash: true })}`, {
    PATH: dir,
    TMUXIFIER_CURL_LOG: curlLog,
  });

  expect(res.code).toBe(0);
  await expect(fs.stat(curlLog)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('buildEnsureTmuxRemote skips Oh My Tmux clone when config exists', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tmuxifier-oh-my-tmux-'));
  await fs.mkdir(path.join(dir, '.tmux'));
  await fs.writeFile(path.join(dir, '.tmux', '.tmux.conf'), '# existing\n');
  await fs.writeFile(path.join(dir, 'tmux'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await fs.writeFile(path.join(dir, 'git'), '#!/bin/sh\necho cloned > "$TMUXIFIER_GIT_LOG"\nexit 0\n', { mode: 0o755 });
  await linkCoreutils(dir);
  const gitLog = path.join(dir, 'git.log');

  const res = await runShell(`cd ${JSON.stringify(dir)}
${buildEnsureTmuxRemote('web', undefined, { installOhMyTmux: true })}`, {
    HOME: dir,
    PATH: dir,
    TMUXIFIER_GIT_LOG: gitLog,
  });

  expect(res.code).toBe(0);
  await expect(fs.stat(gitLog)).rejects.toMatchObject({ code: 'ENOENT' });
});

// --- the shipped tmux config lets a pane's program set the clipboard ---------
// tmux's default `set-clipboard external` drops an OSC 52 that a program in a
// pane prints, which is how Claude Code copies a selection when it cannot see
// $TMUX (under sudo). The Oh My Tmux step states `on` in the config it ships.
async function ohMyTmuxHome(localConf) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tmuxifier-clipboard-'));
  await fs.mkdir(path.join(dir, '.tmux'));
  await fs.writeFile(path.join(dir, '.tmux', '.tmux.conf'), '# existing\n');
  await fs.writeFile(path.join(dir, '.tmux.conf.local'), localConf);
  await fs.writeFile(path.join(dir, 'tmux'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await fs.writeFile(path.join(dir, 'git'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await linkCoreutils(dir);
  const setup = async () => {
    const res = await runShell(`cd ${JSON.stringify(dir)}
${buildEnsureTmuxRemote('web', undefined, { installOhMyTmux: true })}`, { HOME: dir, PATH: dir });
    expect(res.code).toBe(0);
    return (await fs.readFile(path.join(dir, '.tmux.conf.local'), 'utf8')).split('\n');
  };
  return { dir, setup };
}
const clipboardLines = (lines) => lines.filter((l) => /set-clipboard/.test(l));

test('the Oh My Tmux step turns set-clipboard on in .tmux.conf.local, once however often setup runs', async () => {
  // No trailing newline on purpose: the line must not be glued onto the last one.
  const { setup } = await ohMyTmuxHome('set -g mouse on\ntmux_conf_copy_to_os_clipboard=true\n# EOF');
  expect(TMUX_CLIPBOARD_LINE).toBe('set -s set-clipboard on');
  const first = await setup();
  expect(clipboardLines(first)).toEqual([TMUX_CLIPBOARD_LINE]);
  expect(first).toContain('# EOF');
  const second = await setup();
  expect(clipboardLines(second)).toEqual([TMUX_CLIPBOARD_LINE]);
  expect(second).toEqual(first);
});

test('an operator\'s own set-clipboard line is left alone, whatever it says', async () => {
  for (const own of ['set -s set-clipboard off', '  set-option -g set-clipboard external', 'set -sg set-clipboard on']) {
    const { setup } = await ohMyTmuxHome(`set -g mouse off\n${own}\n`);
    expect(clipboardLines(await setup())).toEqual([own]);
  }
});

test('a commented-out set-clipboard line is not the operator\'s setting', async () => {
  const { setup } = await ohMyTmuxHome('#set -s set-clipboard off\n# about set-clipboard\n');
  expect(clipboardLines(await setup())).toEqual(['#set -s set-clipboard off', '# about set-clipboard', TMUX_CLIPBOARD_LINE]);
});

test('without Oh My Tmux nothing is written to a tmux config', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tmuxifier-clipboard-'));
  await fs.writeFile(path.join(dir, '.tmux.conf.local'), 'set -g mouse on\n');
  await fs.writeFile(path.join(dir, '.tmux.conf'), 'set -g mouse on\n');
  await fs.writeFile(path.join(dir, 'tmux'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await linkCoreutils(dir);
  const res = await runShell(`cd ${JSON.stringify(dir)}\n${buildEnsureTmuxRemote('web', undefined, {})}`, { HOME: dir, PATH: dir });
  expect(res.code).toBe(0);
  expect(await fs.readFile(path.join(dir, '.tmux.conf.local'), 'utf8')).toBe('set -g mouse on\n');
  expect(await fs.readFile(path.join(dir, '.tmux.conf'), 'utf8')).toBe('set -g mouse on\n');
});

test('buildKillTmuxRemote ignores absent tmux sessions', () => {
  // '=' forces an exact target: bare -t prefix-matches when no exact name
  // exists, so killing 'web' with only 'web2' present would kill 'web2'.
  expect(buildKillTmuxRemote('we b')).toBe(
    "if command -v tmux >/dev/null 2>&1; then tmux kill-session -t '=we-b' 2>/dev/null || true; fi",
  );
});

test('killSession is best effort', async () => {
  const actions = createBoxActions({
    run: async () => { throw new Error('offline'); },
  });

  await expect(actions.killSession({ host: 'h', sessionName: 'web' })).resolves.toEqual({ ok: true });
});

test('exitMaster runs ssh -O exit over the box control path', async () => {
  const calls = [];
  const actions = createBoxActions({
    run: async (argv) => { calls.push(argv); return { code: 0, stdout: 'Exit request sent.', stderr: '' }; },
    controlDir: '/run/cm',
  });
  await actions.exitMaster({ host: 'h', user: 'me' });
  const exitCall = calls.find((a) => a.includes('-O') && a.includes('exit'));
  expect(exitCall).toBeTruthy();
  expect(exitCall).toContain('ControlPath=/run/cm/%C');
});

test('exitMaster force-removes the orphan socket a dead master left behind', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tmuxifier-cm-'));
  const socket = path.join(dir, 'deadbeef');
  await fs.writeFile(socket, ''); // stand-in for the orphaned master socket
  const actions = createBoxActions({
    run: async (argv) => {
      if (argv.includes('-G')) return { code: 0, stdout: `controlpath ${socket}\n`, stderr: '' };
      // `ssh -O exit` against a dead master fails and leaves the socket behind.
      return { code: 255, stdout: '', stderr: 'Control socket connect: No such file or directory' };
    },
    controlDir: dir,
  });
  await actions.exitMaster({ host: 'h', user: 'me' });
  await expect(fs.stat(socket)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('reapStaleMaster removes an orphaned socket when no live master is running', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tmuxifier-cm-'));
  const socket = path.join(dir, 'orphan');
  await fs.writeFile(socket, '');
  const actions = createBoxActions({
    run: async (argv) => {
      if (argv.includes('check')) return { code: 255, stdout: '', stderr: 'Control socket connect: Connection refused' };
      if (argv.includes('-G')) return { code: 0, stdout: `controlpath ${socket}\n`, stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    },
    controlDir: dir,
  });
  const res = await actions.reapStaleMaster({ host: 'h', user: 'me' });
  expect(res.reaped).toBe(true);
  await expect(fs.stat(socket)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('reapStaleMaster leaves a healthy live master untouched', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tmuxifier-cm-'));
  const socket = path.join(dir, 'live');
  await fs.writeFile(socket, '');
  let resolvedPath = false;
  const actions = createBoxActions({
    run: async (argv) => {
      if (argv.includes('check')) return { code: 0, stdout: 'Master running (pid=123)', stderr: '' };
      if (argv.includes('-G')) { resolvedPath = true; return { code: 0, stdout: `controlpath ${socket}\n` }; }
      return { code: 0, stdout: '', stderr: '' };
    },
    controlDir: dir,
  });
  const res = await actions.reapStaleMaster({ host: 'h', user: 'me' });
  expect(res.reaped).toBe(false);
  expect(resolvedPath).toBe(false); // never even resolves/unlinks a live master
  await expect(fs.stat(socket)).resolves.toBeTruthy();
});

test('reapStaleMaster is a no-op when multiplexing is disabled', async () => {
  let called = false;
  const actions = createBoxActions({ run: async () => { called = true; return { code: 0 }; } });
  const res = await actions.reapStaleMaster({ host: 'h' });
  expect(called).toBe(false);
  expect(res).toEqual({ ok: true, reaped: false });
});

test('isMasterAlive is true when -O check reports a running master', async () => {
  const actions = createBoxActions({
    run: async (argv) => (argv.includes('check') ? { code: 0, stdout: 'Master running', stderr: '' } : { code: 0 }),
    controlDir: '/run/cm',
  });
  expect(await actions.isMasterAlive({ host: 'h', user: 'me' })).toBe(true);
});

test('isMasterAlive is false when no master is listening', async () => {
  const actions = createBoxActions({
    run: async (argv) => (argv.includes('check') ? { code: 255, stdout: '', stderr: 'Control socket connect: No such file' } : { code: 0 }),
    controlDir: '/run/cm',
  });
  expect(await actions.isMasterAlive({ host: 'h', user: 'me' })).toBe(false);
});

test('isMasterAlive is false when multiplexing is disabled (no control dir)', async () => {
  let called = false;
  const actions = createBoxActions({ run: async () => { called = true; return { code: 0 }; } });
  expect(await actions.isMasterAlive({ host: 'h' })).toBe(false);
  expect(called).toBe(false);
});

test('exitMaster is a no-op when multiplexing is disabled', async () => {
  let called = false;
  const actions = createBoxActions({ run: async () => { called = true; return { code: 0 }; } });
  const res = await actions.exitMaster({ host: 'h' });
  expect(called).toBe(false);
  expect(res).toEqual({ ok: true });
});

test('exitMaster is best effort (swallows ssh errors)', async () => {
  const actions = createBoxActions({
    run: async () => { throw new Error('no master'); },
    controlDir: '/run/cm',
  });
  await expect(actions.exitMaster({ host: 'h' })).resolves.toEqual({ ok: true });
});

test('execCommand runs the command verbatim as the final ssh arg, capturing output', async () => {
  let argv;
  const actions = createBoxActions({
    run: async (a) => { argv = a; return { code: 0, stdout: 'hi\n', stderr: '' }; },
    controlDir: '/run/cm',
  });
  const res = await actions.execCommand({ host: 'h', user: 'me' }, 'df -h /', { timeoutMs: 1000 });
  expect(res).toEqual({ code: 0, stdout: 'hi\n', stderr: '' });
  expect(argv[argv.length - 1]).toBe('df -h /'); // command is the last argv element, verbatim (NOT quoted)
  expect(argv).toContain('me@h');
  expect(argv).toContain('BatchMode=yes');
});

test('execCommand rejects an unsafe box before running ssh', async () => {
  let called = false;
  const actions = createBoxActions({ run: async () => { called = true; return { code: 0 }; } });
  await expect(actions.execCommand({ host: '-bad' }, 'echo hi', {})).rejects.toThrow(/unsafe/);
  expect(called).toBe(false);
});

// L1: the default-shell dedup used `sed -i '#^set-option…#d'` — a '#'-led sed
// script is a COMMENT, so nothing was ever deleted and every omz/omb ensure
// run appended another `set-option -g default-shell` line to .tmux.conf.local
// (and appended it even when oh-my-tmux — the only thing that sources that
// file — was never installed).
test('default-shell dedup sed uses a real address, not a #-comment, and is guarded by file existence', () => {
  const z = buildEnsureTmuxRemote('web', undefined, { installOhMyZsh: true });
  expect(z).toContain("sed -i '/^set-option -g default-shell/d'");
  expect(z).not.toContain("sed -i '#^set-option");
  expect(z).toContain('if [ -f .tmux.conf.local ]');
  const b = buildEnsureTmuxRemote('web', undefined, { installOhMyBash: true });
  expect(b).toContain("sed -i '/^set-option -g default-shell/d'");
  expect(b).not.toContain("sed -i '#^set-option");
});

test('omz ensure replaces prior default-shell lines instead of appending another (verified with real sed)', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tmuxifier-dedup-'));
  for (const bin of ['zsh', 'tmux', 'git', 'curl']) {
    await fs.writeFile(path.join(dir, bin), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }
  await fs.mkdir(path.join(dir, '.oh-my-zsh')); // installer skipped
  // Real sed via a wrapper so the dedup actually executes under the fake PATH.
  const realSed = await fs.stat('/usr/bin/sed').then(() => '/usr/bin/sed').catch(() => '/bin/sed');
  await fs.writeFile(path.join(dir, 'sed'), `#!/bin/sh\nexec ${realSed} "$@"\n`, { mode: 0o755 });
  // Two stale lines from previous ensure runs, plus an unrelated keeper.
  await fs.writeFile(path.join(dir, '.tmux.conf.local'),
    'set -g history-limit 5000\nset-option -g default-shell "/usr/bin/oldzsh"\nset-option -g default-shell "/usr/bin/olderzsh"\n');

  const res = await runShell(`cd ${JSON.stringify(dir)}
${buildEnsureTmuxRemote('web', undefined, { installOhMyZsh: true })}`, { PATH: dir });

  expect(res.code).toBe(0);
  const conf = await fs.readFile(path.join(dir, '.tmux.conf.local'), 'utf8');
  const shellLines = conf.split('\n').filter((l) => l.startsWith('set-option -g default-shell'));
  expect(shellLines).toHaveLength(1);                          // deduped, not appended
  expect(shellLines[0]).toContain(path.join(dir, 'zsh'));      // points at the detected zsh
  expect(conf).toContain('set -g history-limit 5000');         // unrelated config untouched
});

test('omz ensure without oh-my-tmux does not create a stray .tmux.conf.local', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tmuxifier-nostray-'));
  for (const bin of ['zsh', 'tmux', 'git', 'curl']) {
    await fs.writeFile(path.join(dir, bin), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }
  await fs.mkdir(path.join(dir, '.oh-my-zsh'));
  await linkCoreutils(dir);

  const res = await runShell(`cd ${JSON.stringify(dir)}
${buildEnsureTmuxRemote('web', undefined, { installOhMyZsh: true })}`, { PATH: dir });

  expect(res.code).toBe(0);
  await expect(fs.stat(path.join(dir, '.tmux.conf.local'))).rejects.toMatchObject({ code: 'ENOENT' });
});

test('resolveTools returns [] for empty input', () => {
  expect(resolveTools(undefined)).toEqual([]);
  expect(resolveTools(null)).toEqual([]);
  expect(resolveTools('')).toEqual([]);
  expect(resolveTools([])).toEqual([]);
});

test('resolveTools rejects unknown ids', () => {
  expect(() => resolveTools(['curl', 'rm -rf /'])).toThrow(/unknown tool/);
  expect(() => resolveTools('curl,$(reboot)')).toThrow(/unknown tool/);
});

test('resolveTools parses CSV, dedupes, and orders by TOOL_IDS', () => {
  expect(resolveTools('git,curl,git')).toEqual(['curl', 'git']);
  expect(resolveTools(['bubblewrap', 'upgrade'])).toEqual(['upgrade', 'bubblewrap']);
});

test('resolveTools applies dependency implications', () => {
  // node's NodeSource fetch is a curl, and implications are not followed
  // transitively: codex alone once left a curl-less box failing at that fetch.
  expect(resolveTools(['codex'])).toEqual(['curl', 'node', 'codex']);
  expect(resolveTools(['pi'])).toEqual(['curl', 'node', 'pi']);
  expect(resolveTools(['claude'])).toEqual(['curl', 'claude']);
  expect(resolveTools(['agy'])).toEqual(['curl', 'agy']);
  expect(resolveTools(['gh'])).toEqual(['curl', 'gh']);
});

test('TOOL_IDS lists every tool in install order', () => {
  expect(TOOL_IDS).toEqual(['upgrade', 'curl', 'git', 'gh', 'node', 'bubblewrap', 'codex', 'claude', 'agy', 'opencode', 'pi']);
});

// pi is an npm global like codex, from the package that replaced the deprecated
// @mariozechner one. Its engines field moves with its releases, so the Node
// floor is npm's to enforce (--engine-strict), never a number copied in here:
// without the flag npm installs it with a warning and pi then fails to start.
test('the pi tool installs the npm package only when pi is missing, with node implied and the engine check on', () => {
  const remote = buildEnsureTmuxRemote('web', undefined, { tools: ['pi'] });
  expect(remote).toContain('if ! command -v pi >/dev/null 2>&1; then');
  expect(remote).toContain('$SUDO npm install -g --engine-strict @earendil-works/pi-coding-agent');
  expect(remote).not.toContain('@mariozechner');
  expect(remote.indexOf('deb.nodesource.com')).toBeLessThan(remote.indexOf('npm install -g --engine-strict @earendil-works/pi-coding-agent'));
  // A refusal says why in the job log and fails the install, as every other tool does.
  expect(remote).toMatch(/pi-coding-agent \|\| \{ echo 'tmuxifier: pi was not installed[^']*' >&2; exit 1; \}/);
  expect(buildEnsureTmuxRemote('web', undefined, { tools: ['codex'] })).not.toContain('pi-coding-agent');
});

test('the opencode tool downloads the v2 installer, runs it with --no-modify-path only when opencode is missing, and owns the PATH line', () => {
  const remote = buildEnsureTmuxRemote('web', undefined, { tools: ['opencode'] });
  expect(remote).toContain('command -v opencode'); expect(remote).toContain('"$HOME/.opencode/bin/opencode"');
  expect(remote).toContain('https://opencode.ai/v2/install'); expect(remote).toContain('--no-modify-path');
  expect(remote).toContain('# tmuxifier-opencode-bin'); expect(remote).toContain('$HOME/.opencode/bin:$PATH');
  expect(remote).not.toContain('tmuxifier-local-bin'); // claude/agy block not dragged in
  expect(resolveTools(['opencode'])).toEqual(['curl', 'opencode']);
});

test('each bin dir gets exactly its own tagged PATH line, and claude + opencode emit both', () => {
  const LOCAL = `echo 'export PATH="$HOME/.local/bin:$PATH" # tmuxifier-local-bin' >> "$rc"`;
  const OPENCODE = `echo 'export PATH="$HOME/.opencode/bin:$PATH" # tmuxifier-opencode-bin' >> "$rc"`;
  const count = (hay, needle) => hay.split(needle).length - 1;
  const claude = buildEnsureTmuxRemote('web', undefined, { tools: ['claude'] });
  expect(count(claude, LOCAL)).toBe(1);
  expect(claude).toContain(`sed -i '/# tmuxifier-local-bin$/d' "$rc"`);
  expect(claude).not.toContain('tmuxifier-opencode-bin');
  const opencode = buildEnsureTmuxRemote('web', undefined, { tools: ['opencode'] });
  expect(count(opencode, OPENCODE)).toBe(1);
  expect(opencode).toContain(`sed -i '/# tmuxifier-opencode-bin$/d' "$rc"`);
  const both = buildEnsureTmuxRemote('web', undefined, { tools: ['claude', 'opencode'] });
  expect(count(both, LOCAL)).toBe(1);
  expect(count(both, OPENCODE)).toBe(1);
});

test('buildEnsureTmuxRemote includes system upgrade block when requested', () => {
  const remote = buildEnsureTmuxRemote('web', undefined, { tools: ['upgrade'] });
  expect(remote).toContain('apt-get -y upgrade');
  expect(remote).toContain('dnf -y upgrade');
  expect(remote).toContain('pacman -Syu --noconfirm');
  expect(remote).toContain('apk upgrade --update-cache');
  expect(remote).toContain('zypper --non-interactive update');
});

test('buildEnsureTmuxRemote installs distro packages with command guards', () => {
  const remote = buildEnsureTmuxRemote('web', undefined, { tools: ['curl', 'bubblewrap'] });
  expect(remote).toContain('if ! command -v curl >/dev/null 2>&1; then');
  expect(remote).toContain('apt-get install -y --no-install-recommends curl');
  expect(remote).toContain('if ! command -v bwrap >/dev/null 2>&1; then');
  expect(remote).toContain('apt-get install -y --no-install-recommends bubblewrap');
});

test('buildEnsureTmuxRemote sets up the GitHub apt repo for gh', () => {
  const remote = buildEnsureTmuxRemote('web', undefined, { tools: ['gh'] });
  expect(remote).toContain('https://cli.github.com/packages/githubcli-archive-keyring.gpg');
  expect(remote).toContain('/etc/apt/sources.list.d/github-cli.list');
  expect(remote).toContain('apt-get install -y --no-install-recommends gh');
  expect(remote).toContain('pacman -Sy --noconfirm github-cli');
  // gh implies curl (fetches the keyring with it)
  expect(remote).toContain('if ! command -v curl >/dev/null 2>&1; then');
});

// RHEL/CentOS carry no gh package — GitHub's rpm repo must be added before
// dnf/yum install, same temp-file-first shape as the apt keyring (a failed
// curl aborts before anything under /etc is mutated).
test('buildEnsureTmuxRemote sets up the GitHub rpm repo for gh on dnf/yum', () => {
  const remote = buildEnsureTmuxRemote('web', undefined, { tools: ['gh'] });
  expect(remote).toContain('https://cli.github.com/packages/rpm/gh-cli.repo');
  expect(remote).toContain('/etc/yum.repos.d/gh-cli.repo');
  const repoAt = remote.indexOf('/etc/yum.repos.d/gh-cli.repo');
  expect(repoAt).toBeLessThan(remote.indexOf('dnf install -y gh'));
  expect(repoAt).toBeLessThan(remote.indexOf('yum install -y gh'));
});

test('buildEnsureTmuxRemote installs codex via npm with node implied', () => {
  const remote = buildEnsureTmuxRemote('web', undefined, { tools: ['codex'] });
  expect(remote).toContain(`https://deb.nodesource.com/setup_${NODE_MAJOR}.x`);
  expect(remote).toContain('npm install -g @openai/codex');
  expect(remote.indexOf('deb.nodesource.com')).toBeLessThan(remote.indexOf('npm install -g @openai/codex'));
});

// Distro archives lag Node by years (Ubuntu 24.04 and Debian 12 both ship 18)
// and the agent CLIs this catalog exists for want a current runtime, so Node
// comes from NodeSource at a pinned major on the apt and rpm families.
test('the node tool installs a pinned NodeSource major, download-then-execute, with curl implied', () => {
  expect(Number.isInteger(NODE_MAJOR)).toBe(true);
  expect(NODE_MAJOR).toBeGreaterThanOrEqual(26);
  expect(resolveTools(['node'])).toEqual(['curl', 'node']);
  const remote = buildEnsureTmuxRemote('web', undefined, { tools: ['node'] });
  expect(remote).toContain(`curl -fsSL https://deb.nodesource.com/setup_${NODE_MAJOR}.x -o "$t"`);
  expect(remote).toContain(`curl -fsSL https://rpm.nodesource.com/setup_${NODE_MAJOR}.x -o "$t"`);
  expect(remote).toContain('$SUDO bash "$t"');
  expect(remote).not.toMatch(/setup_\d+\.x\s*\|/);
  // The NodeSource package bundles npm, so apt no longer installs the distro's
  // `nodejs npm` pair; the rolling distros (whose archives track upstream) still do.
  expect(remote).toContain('apt-get install -y --no-install-recommends nodejs\n');
  expect(remote).not.toContain('apt-get install -y --no-install-recommends nodejs npm');
  expect(remote).toContain('pacman -Sy --noconfirm nodejs npm');
  expect(remote).toContain('dnf install -y nodejs');
  expect(remote).toContain('yum install -y nodejs');
  // curl is implied and its block precedes the NodeSource fetch.
  expect(remote).toContain('if ! command -v curl >/dev/null 2>&1; then');
  expect(remote.indexOf('command -v curl')).toBeLessThan(remote.indexOf('deb.nodesource.com'));
});

// NodeSource's nodejs Conflicts: with the distro's npm and libnode-dev, and a box
// with no node can still carry them, so the install drops those first — remove,
// never purge, and only when dpkg says they are installed.
test('the node tool clears distro packages that conflict with a NodeSource install', () => {
  const remote = buildEnsureTmuxRemote('web', undefined, { tools: ['node'] });
  expect(remote).toContain('if ! command -v node >/dev/null 2>&1; then');
  expect(remote).toContain('for p in npm libnode-dev; do');
  expect(remote).toContain('if dpkg -s "$p" >/dev/null 2>&1; then $SUDO env DEBIAN_FRONTEND=noninteractive apt-get remove -y "$p"; fi');
  expect(remote).not.toContain('apt-get purge');
  expect(remote).not.toContain('autoremove');
});

test('buildEnsureTmuxRemote installs claude and agy via their curl installers', () => {
  const remote = buildEnsureTmuxRemote('web', undefined, { tools: ['claude', 'agy'] });
  // Download-then-execute (not pipe-to-bash): a curl failure is a plain command
  // that `set -e` catches, so a network error can't report success with the tool
  // absent (pipefail can't be assumed — the remote may run dash).
  expect(remote).toContain('curl -fsSL https://claude.ai/install.sh -o "$t"');
  expect(remote).toContain('curl -fsSL https://antigravity.google/cli/install.sh -o "$t"');
  expect(remote).not.toContain('install.sh | bash');
  expect(remote).toContain('$HOME/.local/bin:$PATH');
});

test('the claude tool also installs alsa-utils for the voice link, guarded on arecord', () => {
  const s = buildEnsureTmuxRemote('web', '', { tools: ['claude'] });
  expect(s).toContain('command -v arecord');
  expect(s).toContain('apt-get install -y --no-install-recommends alsa-utils');
  expect(s).toContain('apk add alsa-utils');
  const g = buildEnsureTmuxRemote('web', '', { tools: ['git'] });
  expect(g).not.toContain('alsa-utils');
});

test('buildEnsureTmuxRemote keeps upgrade first AMONG the tools (fresh indexes for later tool installs)', () => {
  // The tools now run after the tmux bootstrap (see the tmux-before-tools test),
  // but upgrade must still lead the tool blocks so curl/git/gh/node see fresh
  // package indexes.
  const remote = buildEnsureTmuxRemote('web', undefined, { tools: ['upgrade', 'node'] });
  expect(remote.indexOf('apt-get -y upgrade')).toBeLessThan(remote.indexOf('deb.nodesource.com'));
});

test('buildEnsureTmuxRemote omits tool blocks and PATH line when no tools selected', () => {
  const remote = buildEnsureTmuxRemote('web', undefined, {});
  expect(remote).not.toContain('@openai/codex');
  expect(remote).not.toContain('cli.github.com');
  expect(remote).not.toContain('.local/bin');
  expect(remote).not.toContain('apt-get -y upgrade');
});

test('buildEnsureTmuxRemote rejects unknown tool ids', () => {
  expect(() => buildEnsureTmuxRemote('web', undefined, { tools: ['evil'] })).toThrow(/unknown tool/);
});

test('local-bin PATH line is delete-then-append idempotent (real sed)', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tmuxifier-path-'));
  const remote = buildEnsureTmuxRemote('web', undefined, { tools: ['claude'] });
  // Extract just the PATH-maintenance block (from the .profile guard through done).
  const lines = remote.split('\n');
  const start = lines.findIndex((l) => l.includes('$HOME/.profile'));
  const end = lines.findIndex((l, i) => i > start && l === 'done');
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const block = lines.slice(start, end + 1).join('\n');
  const env = { HOME: dir };
  await runShell(block, env);
  await runShell(block, env);
  const profile = await fs.readFile(path.join(dir, '.profile'), 'utf8');
  const count = profile.split('\n').filter((l) => l.includes('.local/bin')).length;
  expect(count).toBe(1);
});

// The Oh My Zsh / Oh My Bash installers REPLACE .zshrc / .bashrc, so the
// ~/.local/bin PATH block must run after the framework blocks or the line the
// claude/agy installers rely on is wiped (or never written — the loop skips rc
// files that don't exist yet).
test('local-bin PATH block runs after the shell-framework installs', () => {
  const remote = buildEnsureTmuxRemote('web', undefined, {
    tools: ['claude'],
    installOhMyZsh: true,
    installOhMyBash: true,
  });
  const pathAt = remote.indexOf('tmuxifier-local-bin');
  expect(pathAt).toBeGreaterThan(-1);
  expect(pathAt).toBeGreaterThan(remote.indexOf('.oh-my-zsh'));
  expect(pathAt).toBeGreaterThan(remote.indexOf('.oh-my-bash'));
});

// Important #1: the claude/agy installers must fail loudly. Piping `curl | bash`
// under `set -eu` (no pipefail) reports success on a curl network failure —
// bash on empty stdin exits 0, so the pipeline exits 0 and the tool is silently
// absent. Download-then-execute makes the fetch a plain command `set -e` catches.
test('claude installer fails loudly when the download fails (real shell, curl exit 7)', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tmuxifier-claude-fail-'));
  // PATH holds ONLY our stubs, so `command -v claude` deterministically misses
  // (claude is often on the test host's PATH) and the install body runs.
  await fs.writeFile(path.join(dir, 'curl'), '#!/bin/sh\nexit 7\n', { mode: 0o755 }); // simulate a network failure
  // Passthrough real mktemp/bash/rm by restoring the original PATH first.
  for (const name of ['mktemp', 'bash', 'rm']) {
    await fs.writeFile(path.join(dir, name), `#!/bin/sh\nexport PATH="$ORIG_PATH"\nexec ${name} "$@"\n`, { mode: 0o755 });
  }
  const remote = buildEnsureTmuxRemote('web', undefined, { tools: ['claude'] });
  const lines = remote.split('\n');
  const start = lines.findIndex((l) => /command -v claude/.test(l));
  const end = lines.findIndex((l, i) => i > start && l.trim() === 'fi');
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const block = `set -eu\n${lines.slice(start, end + 1).join('\n')}`;
  const res = await runShell(block, { PATH: dir, ORIG_PATH: process.env.PATH, HOME: dir });
  // A curl failure must abort the block — not report success with claude absent.
  expect(res.code).not.toBe(0);
});

// Important #2: the gh apt branch must fetch the keyring to a temp file BEFORE
// any /etc mutation. The old `curl … | $SUDO tee /etc/apt/keyrings/…` wrote an
// EMPTY keyring on curl failure (tee exits 0), and the sources list still
// landed — poisoning every later `apt-get update` on the box.
test('gh keyring fetch aborts before writing the keyring when curl fails (real shell)', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tmuxifier-gh-fail-'));
  const keyrings = path.join(dir, 'keyrings');
  const sources = path.join(dir, 'sources');
  await fs.mkdir(keyrings);
  await fs.mkdir(sources);
  await fs.writeFile(path.join(dir, 'curl'), '#!/bin/sh\nexit 7\n', { mode: 0o755 }); // simulate a network failure
  await fs.writeFile(path.join(dir, 'apt-get'), '#!/bin/sh\nexit 0\n', { mode: 0o755 }); // present => apt branch taken
  await fs.writeFile(path.join(dir, 'id'), '#!/bin/sh\necho 0\n', { mode: 0o755 }); // "root" => SUDO=''
  // Passthrough the real tools that would actually touch the (redirected) dirs.
  for (const name of ['mkdir', 'mktemp', 'install', 'tee', 'rm', 'chmod', 'dpkg']) {
    await fs.writeFile(path.join(dir, name), `#!/bin/sh\nexport PATH="$ORIG_PATH"\nexec ${name} "$@"\n`, { mode: 0o755 });
  }
  const remote = buildEnsureTmuxRemote('web', undefined, { tools: ['gh'] });
  const lines = remote.split('\n');
  const start = lines.findIndex((l) => /command -v gh/.test(l));
  // Find the matching OUTER `fi` (ignore self-balanced one-line `if …; fi`).
  let depth = 0, end = -1;
  for (let i = start; i < lines.length; i++) {
    const t = lines[i].trim();
    if (/^if\b.*;\s*fi$/.test(t)) continue;
    if (/^if\b/.test(t)) depth++;
    else if (t === 'fi') { depth--; if (depth === 0) { end = i; break; } }
  }
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const block = `set -eu\n${lines.slice(start, end + 1).join('\n')}`
    .replaceAll('/etc/apt/keyrings', keyrings)
    .replaceAll('/etc/apt/sources.list.d', sources);
  const res = await runShell(block, { PATH: dir, ORIG_PATH: process.env.PATH, HOME: dir });
  // curl failed, so the keyring must never have been written — an empty/broken
  // keyring would poison every later apt-get update on the box.
  expect(res.code).not.toBe(0);
  await expect(fs.readdir(keyrings)).resolves.toEqual([]);
});

// Suite-level lock: the full script (every tool + every framework) must parse
// cleanly. Catches quoting / unbalanced-block regressions from future edits.
test('generated setup script is syntactically valid with all tools and frameworks (sh -n)', async () => {
  const remote = buildEnsureTmuxRemote('web', "echo 'hi'", {
    tools: TOOL_IDS,
    installOhMyTmux: true,
    installOhMyZsh: true,
    installOhMyBash: true,
  });
  const res = await syntaxCheck(remote);
  expect(res.stderr).toBe('');
  expect(res.code).toBe(0);
});

test('the git bootstrap is included only when a selected option needs git', () => {
  const GIT_APT = 'apt-get install -y --no-install-recommends git';
  const bare = String(buildEnsureTmuxRemote('web', null, {}));
  expect(bare).not.toContain(GIT_APT);
  expect(String(buildEnsureTmuxRemote('web', null, { installOhMyZsh: true }))).toContain(GIT_APT);
  expect(String(buildEnsureTmuxRemote('web', null, { installOhMyTmux: true }))).toContain(GIT_APT);
  expect(String(buildEnsureTmuxRemote('web', null, { installOhMyBash: true }))).toContain(GIT_APT);
});

test('execScriptStdin pipes input on stdin and never embeds it in argv', async () => {
  const calls = [];
  const actions = createBoxActions({
    run: async () => ({ code: 0, stdout: '', stderr: '' }),
    runStdin: async (argv, input) => { calls.push({ argv, input }); return { code: 0, stdout: '', stderr: '' }; },
  });
  const res = await actions.execScriptStdin({ host: 'h1' }, 'umask 077; cat > /tmp/x', Buffer.from('SECRET'));
  expect(res.ok).toBe(true);
  expect(calls).toHaveLength(1);
  expect(String(calls[0].input)).toBe('SECRET');
  expect(calls[0].argv.join(' ')).not.toContain('SECRET');
});

test('execScriptStdin reports failure without throwing', async () => {
  const actions = createBoxActions({
    run: async () => ({ code: 0, stdout: '', stderr: '' }),
    runStdin: async () => ({ code: 1, stdout: '', stderr: 'boom' }),
  });
  const res = await actions.execScriptStdin({ host: 'h1' }, 'cat > /dev/null', Buffer.from('x'));
  expect(res).toEqual({ ok: false, code: 1, stdout: '', stderr: 'boom', error: 'boom' });
});

// Auto-updates are clamped on EVERY setup, not only when Tmuxifier installs the
// framework: a box carrying a hand-installed oh-my-* is exactly the box that
// never ticks a framework checkbox, and it was never reached before. The two
// `bare` assertions here used to be negative — they encoded the older "a bare
// setup touches nothing" policy, and were inverted deliberately, not repaired.
// See docs/superpowers/specs/2026-07-30-framework-update-clamps-design.md.
test('framework auto-update clamps apply on every setup, bare included (updates happen deliberately, via Fleet Command)', () => {
  for (const options of [{}, { installOhMyZsh: true }, { installOhMyBash: true }, { installOhMyTmux: true }]) {
    const script = String(buildEnsureTmuxRemote('web', null, options));
    expect(script).toContain("zstyle ':omz:update' mode disabled");
    expect(script).toContain('DISABLE_AUTO_UPDATE="true"');
    expect(script).toContain('tmux_conf_update_plugins_on_launch=false');
    expect(script).toContain('tmux_conf_update_plugins_on_reload=false');
  }
});

test('the clamps appear once, not once per framework', () => {
  const all = String(buildEnsureTmuxRemote('web', null, {
    installOhMyZsh: true, installOhMyBash: true, installOhMyTmux: true,
  }));
  const count = (needle) => all.split(needle).length - 1;
  expect(count("i zstyle ':omz:update' mode disabled")).toBe(1);
  expect(count('i DISABLE_AUTO_UPDATE="true"')).toBe(1);
  expect(count('tmux_conf_update_plugins_on_launch=false')).toBe(1);
});

// The clamps must land AFTER the framework installers, which replace .zshrc and
// .bashrc wholesale — clamping first would be overwritten.
test('the clamps run after the framework installers that rewrite rc files', () => {
  const s = String(buildEnsureTmuxRemote('web', null, { installOhMyZsh: true }));
  expect(s.indexOf('oh-my-zsh/master/tools/install.sh')).toBeLessThan(s.indexOf("i zstyle ':omz:update' mode disabled"));
});

// --- the regression test for the bug this work exists to fix -----------------
// oh-my-zsh's installer writes a .zshrc carrying its own commented template:
//   # zstyle ':omz:update' mode disabled  # disable automatic updates
// The old guard was `grep -q "zstyle ':omz:update' mode disabled"` — unanchored,
// so it matched that COMMENT, concluded the clamp was already applied, and never
// inserted the real line. The clamp therefore never fired on any box or host.
test('the omz clamp is not satisfied by oh-my-zsh\'s commented template line', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'tmuxifier-clamp-'));
  // A faithful stock .zshrc: the commented template block, then the source line.
  await fs.writeFile(path.join(home, '.zshrc'), [
    'ZSH=$HOME/.oh-my-zsh',
    "# zstyle ':omz:update' mode disabled  # disable automatic updates",
    "# zstyle ':omz:update' mode auto      # update automatically without asking",
    "# zstyle ':omz:update' mode reminder  # just remind me to update when it's time",
    'source $ZSH/oh-my-zsh.sh',
  ].join('\n') + '\n');
  await fs.writeFile(path.join(home, '.bashrc'), 'source $OSH/oh-my-bash.sh\n');
  await fs.writeFile(path.join(home, '.tmux.conf.local'), [
    'tmux_conf_update_plugins_on_launch=true',
    'tmux_conf_update_plugins_on_reload=true',
  ].join('\n') + '\n');

  const clamps = buildFrameworkUpdateClamps();
  const res = await runShell(`cd ${JSON.stringify(home)}\nset -eu\n${clamps}`);
  expect(res.code).toBe(0);

  const zshrc = await fs.readFile(path.join(home, '.zshrc'), 'utf8');
  // The real, uncommented setting is now present...
  expect(zshrc).toMatch(/^zstyle ':omz:update' mode disabled$/m);
  // ...and it precedes the source line, which is what makes zsh honour it.
  expect(zshrc.indexOf("\nzstyle ':omz:update' mode disabled")).toBeLessThan(zshrc.indexOf('source $ZSH/oh-my-zsh.sh'));

  const bashrc = await fs.readFile(path.join(home, '.bashrc'), 'utf8');
  expect(bashrc).toMatch(/^DISABLE_AUTO_UPDATE="true"$/m);

  const tmuxLocal = await fs.readFile(path.join(home, '.tmux.conf.local'), 'utf8');
  expect(tmuxLocal).toContain('tmux_conf_update_plugins_on_launch=false');
  expect(tmuxLocal).toContain('tmux_conf_update_plugins_on_reload=false');
  expect(tmuxLocal).not.toContain('=true');

  // Idempotent: a second run must not add a second line.
  const again = await runShell(`cd ${JSON.stringify(home)}\nset -eu\n${clamps}`);
  expect(again.code).toBe(0);
  const zshrc2 = await fs.readFile(path.join(home, '.zshrc'), 'utf8');
  expect(zshrc2.split("\nzstyle ':omz:update' mode disabled").length - 1).toBe(1);
  expect(zshrc2).toEqual(zshrc);
});

test('the clamps leave an rc file that does not use the framework untouched', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'tmuxifier-clamp-none-'));
  // A hand-rolled .zshrc with no oh-my-zsh source line: the insert matches
  // nothing, so the file must come back byte-identical.
  const original = 'export PATH="$HOME/bin:$PATH"\nautoload -Uz compinit && compinit\n';
  await fs.writeFile(path.join(home, '.zshrc'), original);

  const res = await runShell(`cd ${JSON.stringify(home)}\nset -eu\n${buildFrameworkUpdateClamps()}`);
  expect(res.code).toBe(0); // absent .bashrc/.tmux.conf.local must not fail the run
  expect(await fs.readFile(path.join(home, '.zshrc'), 'utf8')).toEqual(original);
});

test('buildEnsureTmuxRemote can omit session creation, deferring it past the seed', () => {
  // A session's shell reads rc once, at creation. Creating it inside the setup
  // script means it predates the AI-auth seed, which appends the token export
  // to the rc files — so the setup run must be able to skip it.
  const remote = buildEnsureTmuxRemote('web', "echo 'hi'", { createSession: false });
  expect(remote).not.toContain('new-session');
  expect(remote).not.toContain('respawn-window');
  expect(remote).toContain('command -v tmux'); // still installs tmux
});

test('buildEnsureTmuxRemote still creates the session by default and uses exact =session targets on window queries', () => {
  const remote = buildEnsureTmuxRemote('web', "echo 'hi'", { installOhMyZsh: true, installOhMyBash: true });
  expect(remote).toContain("\"$TMUX_BIN\" has-session -t '=web'");
  expect(remote).toContain("\"$TMUX_BIN\" new-session -d -s 'web' 'echo '\\''hi'\\'''");
  expect(remote).toContain("list-windows -t '=web'");
  expect(remote).toContain("respawn-window -t '=web':$W");
  expect(remote).not.toContain("list-windows -t 'web'");
  expect(remote).not.toContain("respawn-window -t 'web':$W");
});

test('buildEnsureSessionRemote creates the session and quotes the startup command', () => {
  const remote = buildEnsureSessionRemote('web', "echo 'hi'");
  // Exact-match guard: a bare -t would prefix-match 'web2' and skip creating
  // 'web' entirely (the '=local' lesson from localTmuxScope.js).
  expect(remote).toContain("\"$TMUX_BIN\" has-session -t '=web'");
  expect(remote).toContain("\"$TMUX_BIN\" new-session -d -s 'web' 'echo '\\''hi'\\'''");
});

test('buildEnsureSessionRemote sets the default shell BEFORE creating the session', () => {
  // Setting it first means the session's very first shell is already the right
  // one — no respawn, so nothing running in the pane is ever killed.
  const remote = buildEnsureSessionRemote('web', null, { installOhMyZsh: true });
  const setOpt = remote.indexOf('default-shell');
  const create = remote.indexOf('new-session');
  expect(setOpt).toBeGreaterThan(-1);
  expect(create).toBeGreaterThan(-1);
  expect(setOpt).toBeLessThan(create);
});

test('buildEnsureSessionRemote sanitizes the session name', () => {
  const remote = buildEnsureSessionRemote('we b;rm -rf /', null);
  expect(remote).not.toContain('rm -rf /');
});

test('execScriptStdin surfaces code/stdout/stderr on success', async () => {
  const box = { id: 'b1', label: 'x', host: '192.168.1.10', user: 'root', sessionName: 'web' };
  const actions = createBoxActions({
    run: async () => ({ code: 0 }),
    runStdin: async () => ({ code: 0, stdout: 'OUT', stderr: '' }),
  });
  const res = await actions.execScriptStdin(box, 'echo OUT', Buffer.from('x'));
  expect(res.ok).toBe(true);
  expect(res.code).toBe(0);
  expect(res.stdout).toBe('OUT');
  expect(res.stderr).toBe('');
});

test('execScriptStdin surfaces code/stdout/stderr on non-zero exit and sets ok=false', async () => {
  const box = { id: 'b1', label: 'x', host: '192.168.1.10', user: 'root', sessionName: 'web' };
  const actions = createBoxActions({
    run: async () => ({ code: 0 }),
    runStdin: async () => ({ code: 4, stdout: 'MARKER', stderr: 'boom' }),
  });
  const res = await actions.execScriptStdin(box, 'exit 4', Buffer.from('x'));
  expect(res.ok).toBe(false);
  expect(res.code).toBe(4);
  expect(res.stdout).toBe('MARKER');
  expect(res.stderr).toBe('boom');
});

import { buildKillSessionRemote, buildKillWindowRemote } from '../src/server/boxActions.js';

test('kill-session targets the exact session name, never a prefix match', () => {
  // A bare `-t web` prefix-matches when no exact 'web' exists, so on a box
  // holding only 'web2' this would kill a stranger's session. Unrecoverable,
  // unlike the same mistake in has-session.
  expect(buildKillSessionRemote('web')).toContain("kill-session -t '=web'");
});

test('kill-window targets a SESSION-QUALIFIED exact window', () => {
  // A window id is unique per window OBJECT, not per session: a grouped session
  // (`new-session -t web -s webclone`) shares those objects, so a bare `@7`
  // names two windows and tmux resolves whichever it finds first.
  expect(buildKillWindowRemote('web', '@7')).toContain("kill-window -t '=web:@7'");
});

test('the kill builders reject bad names and ids rather than rewriting them', () => {
  // buildKillTmuxRemote sanitizes (silently rewrites); these must throw. An
  // explicit user kill that quietly retargets is worse than one that fails.
  for (const bad of ['', 'my session', "web'", 'web:1', 'a'.repeat(65), 42, null, undefined]) {
    expect(() => buildKillSessionRemote(bad)).toThrow();
    expect(() => buildKillWindowRemote(bad, '@1')).toThrow();
  }
  for (const bad of ['', '7', '@1;rm -rf /', "@1'", '@' + '9'.repeat(10), 42, null, undefined]) {
    expect(() => buildKillWindowRemote('web', bad)).toThrow();
  }
});

test('the kill builders do not swallow a failure the way the teardown builder does', () => {
  // buildKillTmuxRemote ends in `|| true` because box removal must not be
  // blocked by an unreachable host. These report, so the route can 502.
  expect(buildKillSessionRemote('web')).not.toContain('|| true');
  expect(buildKillWindowRemote('web', '@1')).not.toContain('|| true');
});

import { buildSelectPaneRemote } from '../src/server/boxActions.js';

test('selects the window, then the pane, by exact qualified targets', () => {
  const s = buildSelectPaneRemote('main', '@3', '%12');
  expect(s).toContain(`"$TMUX_BIN" select-window -t '=main:@3'`);
  expect(s).toContain(`"$TMUX_BIN" select-pane -Z -t '=main:@3.%12'`);
  expect(s.indexOf('select-window')).toBeLessThan(s.indexOf('select-pane'));
});

test('the pane select is chained to the window select, so a failed window select skips it', () => {
  // Joined with `&&`, not left to `set -e` alone: the script's exit status is the first
  // failure's, and the second command never runs after a first one that failed.
  const s = buildSelectPaneRemote('main', '@3', '%12');
  expect(s).toMatch(/select-window -t '=main:@3' && .*select-pane -Z -t '=main:@3\.%12'/);
});

test('select-pane -Z falls back to the same exact target without -Z, for a tmux older than 3.1', () => {
  // -Z first (keeps a zoomed window zoomed), then the plain select on the SAME quoted target.
  // The first form's stderr is discarded (a usage error on an old tmux must not reach the
  // route's 502 when the fallback succeeds); the fallback's is not (a vanished pane's
  // "can't find pane" is what the 502 shows).
  const s = buildSelectPaneRemote('main', '@3', '%12');
  const forms = [...s.matchAll(/select-pane( -Z)? -t ('[^']*')( 2>\/dev\/null)?/g)];
  expect(forms.map((m) => [!!m[1], m[2], !!m[3]])).toEqual([
    [true, "'=main:@3.%12'", true],
    [false, "'=main:@3.%12'", false],
  ]);
  expect(s).toContain(`"$TMUX_BIN" select-pane -Z -t '=main:@3.%12' 2>/dev/null || "$TMUX_BIN" select-pane -t '=main:@3.%12'`);
  // Both selects stay behind the window select, and the capture-pane resolve stays first.
  expect(s.indexOf('capture-pane')).toBeLessThan(s.indexOf('select-window'));
  expect(s.indexOf('select-window')).toBeLessThan(s.indexOf('select-pane -Z'));
  expect(s.indexOf('select-pane -Z')).toBeLessThan(s.indexOf('select-pane -t'));
  expect(s.split('\n')[0]).toBe('set -eu');
});

test('the pane target is resolved by a read-only command before anything is focused', () => {
  // select-window first would drag the operator to the named window even when the pane is
  // not in it; the strict capture-pane resolves the whole target first (display-message
  // would not: it resolves leniently and exits 0 for a pane that is not there).
  const s = buildSelectPaneRemote('main', '@3', '%12');
  expect(s).toContain(`"$TMUX_BIN" capture-pane -p -t '=main:@3.%12' >/dev/null`);
  expect(s.indexOf('capture-pane')).toBeLessThan(s.indexOf('select-window'));
  expect(s).not.toContain('display-message');
});

test('the pane select throws on a bad id, rewriting nothing', () => {
  expect(() => buildSelectPaneRemote('main', '@3', '%12; id')).toThrow('invalid pane id');
  expect(() => buildSelectPaneRemote('ma in', '@3', '%12')).toThrow('invalid session name');
  expect(() => buildSelectPaneRemote('main', '3', '%12')).toThrow('invalid window id');
  for (const bad of ['', '12', '%', '%1;rm -rf /', "%1'", '%' + '9'.repeat(10), '@3', 12, null, undefined]) {
    expect(() => buildSelectPaneRemote('main', '@3', bad)).toThrow('invalid pane id');
  }
  // typeof checks, not String(x): String(42) / String(null) read as valid session names.
  for (const bad of [42, null, undefined]) {
    expect(() => buildSelectPaneRemote(bad, '@3', '%12')).toThrow('invalid session name');
  }
});

test('the pane select does not swallow a failure', () => {
  expect(buildSelectPaneRemote('main', '@3', '%12')).not.toContain('|| true');
});

test('knownHostsFile reaches a command and a stdin script; without it neither names a file', async () => {
  const KH = 'UserKnownHostsFile=/srv/t/data/known_hosts';
  const argvs = async (opts) => {
    const seen = [];
    const ok = { code: 0, stdout: '', stderr: '' };
    const actions = createBoxActions({
      run: async (argv) => { seen.push(argv); return ok; },
      runStdin: async (argv) => { seen.push(argv); return ok; },
      ...opts,
    });
    await actions.execCommand({ host: 'h' }, 'true');
    await actions.execScriptStdin({ host: 'h' }, 'cat >/dev/null', 'input');
    return seen;
  };
  const withFile = await argvs({ knownHostsFile: '/srv/t/data/known_hosts' });
  expect(withFile).toHaveLength(2);
  for (const argv of withFile) expect(argv).toContain(KH);
  const without = await argvs({});
  expect(without).toHaveLength(2);
  for (const argv of without) expect(argv.some((a) => String(a).includes('UserKnownHostsFile'))).toBe(false);
});
