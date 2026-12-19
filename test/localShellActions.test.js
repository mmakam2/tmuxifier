import { test, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildEnsureLocalShellScript, createLocalShellActions, runLocalScriptStdin } from '../src/server/localShellActions.js';
import { buildSelectWindowRemote, buildSelectPaneRemote, buildReadLayoutRemote, buildNewWindowRemote, buildRestoreSplitsRemote } from '../src/server/boxActions.js';
import { buildAgentHooksInstallScript } from '../src/server/claudeAgentHooks.js';
import { buildOpencodePluginInstallScript } from '../src/server/opencodeAgentPlugin.js';
import { buildOscReporterInstallScript } from '../src/server/oscReporter.js';
import { buildVoiceWriterRemote } from '../src/server/voiceWriter.js';
import { buildVoiceLinkInstallScript } from '../src/server/claudeVoiceLink.js';

test('buildEnsureLocalShellScript installs Oh My Zsh without creating a session or killing live windows', () => {
  const script = buildEnsureLocalShellScript('omz');

  expect(script).toContain('https://raw.github.com/ohmyzsh/ohmyzsh/master/tools/install.sh');
  expect(script).toContain('apt-get install -y --no-install-recommends zsh');
  expect(script).not.toContain('new-session');
  expect(script).not.toContain('respawn-window');
  expect(script).toContain('"$TMUX_BIN" has-session -t \'=local\'');
  expect(script).toContain('"$TMUX_BIN" set-option -t \'=local:\' default-shell "$ZSH_BIN"');
});

test('buildEnsureLocalShellScript installs Oh My Bash without creating a session or killing live windows', () => {
  const script = buildEnsureLocalShellScript('omb');

  expect(script).toContain('https://raw.githubusercontent.com/ohmybash/oh-my-bash/master/tools/install.sh');
  expect(script).not.toContain('new-session');
  expect(script).not.toContain('respawn-window');
  expect(script).toContain('"$TMUX_BIN" has-session -t \'=local\'');
  expect(script).toContain('"$TMUX_BIN" set-option -t \'=local:\' default-shell "$BASH_BIN"');
});

test('createLocalShellActions runs framework setup from the user home directory', async () => {
  const calls = [];
  const actions = createLocalShellActions({
    run: async (script, opts) => {
      calls.push({ script, opts });
      return { code: 0, stdout: '', stderr: '' };
    },
  });

  await expect(actions.ensureReady('omz')).resolves.toEqual({ ok: true });

  expect(calls).toHaveLength(1);
  expect(calls[0].script).toContain('ohmyzsh/ohmyzsh');
  expect(calls[0].opts.cwd).toBe(os.homedir());
  expect(calls[0].opts.timeout).toBe(120000);
});

test('createLocalShellActions skips setup for none', async () => {
  const calls = [];
  const actions = createLocalShellActions({
    run: async (script, opts) => {
      calls.push({ script, opts });
      return { code: 0, stdout: '', stderr: '' };
    },
  });

  await expect(actions.ensureReady('none')).resolves.toEqual({ ok: true });

  expect(calls).toEqual([]);
});

test('the ensure script targets the configured tmux session name with an exact = match', async () => {
  const custom = String(buildEnsureLocalShellScript('omz', 'sess42'));
  expect(custom).toContain("'=sess42'");
  const scripts = [];
  const actions = createLocalShellActions({
    run: async (script) => { scripts.push(String(script)); return { code: 0, stdout: '', stderr: '' }; },
    localSession: 'sess42',
  });
  await actions.ensureReady('omz');
  expect(scripts[0]).toContain("'=sess42'");
});

test('ensureReady against an isolated tmux socket neither spawns an un-scoped server nor kills a live window in =local', async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'lsa-tmux-'));
  const home = path.join(dir, 'home');
  const tmuxTmp = path.join(dir, 'tmux');
  await fs.promises.mkdir(home, { recursive: true });
  await fs.promises.mkdir(tmuxTmp, { recursive: true, mode: 0o700 });
  // Pre-seed framework dirs so ensureReady skips network clones and exercises
  // the real shell + tmux commands end-to-end.
  await fs.promises.mkdir(path.join(home, '.tmux'), { recursive: true });
  await fs.promises.writeFile(path.join(home, '.tmux', '.tmux.conf'), '');
  await fs.promises.writeFile(path.join(home, '.tmux.conf.local'), '');
  await fs.promises.mkdir(path.join(home, '.oh-my-bash'), { recursive: true });
  await fs.promises.writeFile(path.join(home, '.bashrc'), 'source "$OSH"/oh-my-bash.sh\n');
  // Inert `chsh`/`sudo` first on PATH, as test/helpers/localBox.js does for its
  // fixture. The framework script's last resort is `chsh -s <shell> "$(whoami)"`:
  // for root that succeeds silently, for any other account it asks for a
  // password and blocks while stdin is open (this test timed out at 20 s for a
  // non-root developer). It also keeps the test off the real account.
  const stubBin = path.join(dir, 'bin');
  await fs.promises.mkdir(stubBin, { recursive: true });
  for (const stub of ['chsh', 'sudo']) {
    await fs.promises.writeFile(path.join(stubBin, stub), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }
  const { TMUX: _drop, ...cleanEnv } = process.env;
  const env = { ...cleanEnv, HOME: home, TMUX_TMPDIR: tmuxTmp, PATH: `${stubBin}:${cleanEnv.PATH ?? ''}` };
  const actions = createLocalShellActions({ cwd: home, env, localSession: 'local' });

  try {
    // 1. With no =local session running, ensureReady must NOT start a tmux server
    //    (that is localTmuxScope's job under systemd-run --scope).
    await actions.ensureReady('omb');
    expect(() => execFileSync('tmux', ['has-session', '-t', '=local'], { env, stdio: 'ignore' })).toThrow();

    // 2. With only a prefix-twin =local2 running, ensureReady must not create
    //    =local or touch =local2.
    execFileSync('tmux', ['-f', '/dev/null', 'new-session', '-d', '-s', 'local2', 'sleep 60'], { env });
    await actions.ensureReady('omb');
    expect(() => execFileSync('tmux', ['has-session', '-t', '=local'], { env, stdio: 'ignore' })).toThrow();
    expect(execFileSync('tmux', ['show-options', '-t', '=local2:', '-v', 'default-shell'], { env, encoding: 'utf8' }).trim()).toBe('');

    // 3. With a live =local session, ensureReady leaves window 1's PID untouched
    //    and sets default-shell only on =local.
    execFileSync('tmux', ['new-session', '-d', '-s', 'local', 'sleep 60'], { env });
    const pidBefore = execFileSync('tmux', ['list-panes', '-t', '=local', '-F', '#{pane_pid}'], { env, encoding: 'utf8' }).trim();

    await actions.ensureReady('omb');

    const pidAfter = execFileSync('tmux', ['list-panes', '-t', '=local', '-F', '#{pane_pid}'], { env, encoding: 'utf8' }).trim();
    const localShellAfter = execFileSync('tmux', ['show-options', '-t', '=local:', '-v', 'default-shell'], { env, encoding: 'utf8' }).trim();
    const local2ShellAfter = execFileSync('tmux', ['show-options', '-t', '=local2:', '-v', 'default-shell'], { env, encoding: 'utf8' }).trim();
    expect(pidAfter).toBe(pidBefore);
    expect(localShellAfter).toMatch(/bash$/);
    expect(local2ShellAfter).toBe('');
  } finally {
    try { execFileSync('tmux', ['kill-server'], { env, stdio: 'ignore' }); } catch { /* already gone */ }
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

test('installAgentHooks runs the standard install script locally with the hook bytes on stdin', async () => {
  const calls = [];
  const actions = createLocalShellActions({
    runStdin: async (script, input, opts) => {
      calls.push({ script, input, opts });
      return { code: 0, stdout: 'AGENTHOOKS: applied\n', stderr: '' };
    },
    readHookAsset: async () => Buffer.from('#!/bin/sh\nhook-body\n'),
  });

  await expect(actions.installAgentHooks()).resolves.toEqual({ target: 'agent-hooks', ok: true });
  expect(calls).toHaveLength(1);
  // The exact same installer the SSH pusher sends — local transport, zero drift.
  expect(calls[0].script).toBe(buildAgentHooksInstallScript());
  expect(calls[0].input.toString()).toContain('hook-body');
  expect(calls[0].opts.cwd).toBe(os.homedir());
});

test('installAgentHooks maps skipped-no-claude', async () => {
  const actions = createLocalShellActions({
    runStdin: async () => ({ code: 0, stdout: 'AGENTHOOKS: skipped-no-claude\n', stderr: '' }),
    readHookAsset: async () => Buffer.from('x'),
  });
  const res = await actions.installAgentHooks();
  expect(res.ok).toBe(false);
  expect(res.skipped).toBeTruthy();
});

test('installAgentHooks reports a failed run as an error result, never a throw', async () => {
  const actions = createLocalShellActions({
    runStdin: async () => ({ code: 4, stdout: '', stderr: 'jq: not found' }),
    readHookAsset: async () => Buffer.from('x'),
  });
  const res = await actions.installAgentHooks();
  expect(res.ok).toBe(false);
  expect(res.error).toBeTruthy();
});

test('installOpencodePlugin runs the install script locally with the plugin bytes on stdin', async () => {
  const calls = [];
  const actions = createLocalShellActions({
    runStdin: async (script, input, opts) => {
      calls.push({ script, input, opts });
      return { code: 0, stdout: 'OPENCODEPLUGIN: version 2.3.0\nOPENCODEPLUGIN: applied\n', stderr: '' };
    },
    readOpencodeAsset: async () => Buffer.from('plugin-body'),
  });

  await expect(actions.installOpencodePlugin()).resolves.toEqual({ target: 'opencode-plugin', ok: true });
  expect(calls).toHaveLength(1);
  expect(calls[0].script).toBe(buildOpencodePluginInstallScript());
  expect(calls[0].input.toString()).toContain('plugin-body');
  expect(calls[0].opts.cwd).toBe(os.homedir());
});

test('installOpencodePlugin maps skipped-no-opencode', async () => {
  const actions = createLocalShellActions({
    runStdin: async () => ({ code: 0, stdout: 'OPENCODEPLUGIN: skipped-no-opencode\n', stderr: '' }),
    readOpencodeAsset: async () => Buffer.from('x'),
  });
  const res = await actions.installOpencodePlugin();
  expect(res.ok).toBe(false);
  expect(res.skipped).toBeTruthy();
});

// --- the default spawn transport --------------------------------------------
// Every test above injects `runStdin`, so the real transport — the only
// production I/O path in this module — was never executed by the suite. These
// two run it against a real /bin/sh.

test('runLocalScriptStdin feeds stdin to a real shell and collects its output', async () => {
  const res = await runLocalScriptStdin('cat', Buffer.from('x'), { timeout: 5000 });
  expect(res).toEqual({ code: 0, stdout: 'x', stderr: '' });
});

// The timer used to kill the child and then wait for 'close', which fires on
// stdio EOF — not on exit. A grandchild holding the inherited stdout would
// leave this promise (and the HTTP request awaiting it) pending forever, so
// the timeout must settle the promise itself.
test('runLocalScriptStdin settles on timeout instead of hanging', async () => {
  const started = Date.now();
  const res = await runLocalScriptStdin('sleep 30', Buffer.from(''), { timeout: 100 });
  expect(res.code).not.toBe(0);
  expect(Date.now() - started).toBeLessThan(5000);
});

test('installVoiceLink runs the standard voice-link installer locally with empty stdin', async () => {
  const calls = [];
  const actions = createLocalShellActions({
    runStdin: async (script, input, opts) => { calls.push({ script, input, opts }); return { code: 0, stdout: 'VOICELINK: applied settings=kept\n', stderr: '' }; },
  });
  await expect(actions.installVoiceLink()).resolves.toEqual({ target: 'voice-link', ok: true, settings: 'kept' });
  expect(calls[0].script).toBe(buildVoiceLinkInstallScript());
  expect(calls[0].input.length).toBe(0);
  expect(calls[0].opts.cwd).toBe(os.homedir());
});

test('openAudioSink runs the writer remote under /bin/sh with the factory env', () => {
  const calls = [];
  const handle = { stdin: {}, done: Promise.resolve({ code: 0 }), kill() {} };
  const actions = createLocalShellActions({ env: { HOME: '/tmp/x', PATH: '/usr/bin' }, pipe: (argv, opts) => { calls.push({ argv, opts }); return handle; } });
  expect(actions.openAudioSink()).toBe(handle);
  expect(calls[0].argv).toEqual(['-c', buildVoiceWriterRemote()]);
  expect(calls[0].opts.cmd).toBe('/bin/sh');
  expect(calls[0].opts.env).toEqual({ HOME: '/tmp/x', PATH: '/usr/bin' });
});

test('installOscReporter runs the OSC reporter install script locally with the asset on stdin', async () => {
  const calls = [];
  const actions = createLocalShellActions({
    runStdin: async (script, input, opts) => {
      calls.push({ script, input, opts });
      return { code: 0, stdout: 'OSCREPORTER: applied\n', stderr: '' };
    },
    readOscAsset: async () => Buffer.from('osc-body'),
  });
  await expect(actions.installOscReporter()).resolves.toEqual({ target: 'osc-reporter', ok: true });
  expect(calls).toHaveLength(1);
  expect(calls[0].script).toBe(buildOscReporterInstallScript());
  expect(calls[0].input.toString()).toContain('osc-body');
  expect(calls[0].opts.cwd).toBe(os.homedir());
});

test('paneSnapshot reads the local session of the tmux server its env points at', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tmuxifier-lsp-'));
  const env = { ...process.env, TMUX_TMPDIR: tmp };
  delete env.TMUX;
  execFileSync('tmux', ['new-session', '-d', '-s', 'local', '-x', '80', '-y', '24', "printf 'SWITCHER_PREVIEW_OK\\n'; sleep 30"], { env });
  try {
    let snap;
    // The pane's printf races the first capture: poll up to 2 s.
    await expect.poll(async () => {
      snap = await createLocalShellActions({ env }).paneSnapshot({ lines: 40 });
      return snap.content;
    }, { timeout: 2000 }).toContain('SWITCHER_PREVIEW_OK');
    expect(snap.ok).toBe(true);
    expect(snap.width).toBe(80);
  } finally {
    try { execFileSync('tmux', ['kill-server'], { env }); } catch { /* already gone */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('paneSnapshot with no local session fails cleanly and does not create one', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tmuxifier-lsp-'));
  const env = { ...process.env, TMUX_TMPDIR: tmp };
  delete env.TMUX;
  try {
    const snap = await createLocalShellActions({ env }).paneSnapshot({ lines: 40 });
    expect(snap.ok).toBe(false);
    let listing = '';
    try { listing = execFileSync('tmux', ['ls'], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); } catch { /* no server: nothing listed */ }
    expect(listing).toBe('');
  } finally {
    try { execFileSync('tmux', ['kill-server'], { env, stdio: 'ignore' }); } catch { /* none running */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// Everything below runs the REAL actions over a recording `run`: the Host Shell's
// tmux is the machine's default server in production, so no test here may start
// or talk to one.
function recordingActions(result = { code: 0, stdout: '', stderr: '' }, extra = {}) {
  const calls = [];
  const actions = createLocalShellActions({
    run: async (script, opts) => { calls.push({ script, opts }); return typeof result === 'function' ? result(script) : result; },
    cwd: '/work', env: { A: 'b' },
    ...extra,
  });
  return { actions, calls };
}

test('selectWindow selects the local session\'s window, then the pane, by the box builders\' exact targets', async () => {
  const { actions, calls } = recordingActions();
  await expect(actions.selectWindow({ windowId: '@1', paneId: '%4' })).resolves.toEqual({ ok: true });
  expect(calls).toHaveLength(1);
  const { script, opts } = calls[0];
  // The one script the boxes use, not a second one.
  expect(script).toBe(buildSelectPaneRemote('local', '@1', '%4'));
  expect(script).toContain("select-window -t '=local:@1'");
  expect(script).toContain("select-pane -Z -t '=local:@1.%4'");
  expect(script.indexOf("select-window -t '=local:@1'")).toBeLessThan(script.indexOf("select-pane -Z -t '=local:@1.%4'"));
  expect(script).not.toMatch(/new-session|has-session|respawn|kill-|send-keys/);
  expect(opts).toEqual({ cwd: '/work', env: { A: 'b' }, timeout: 15000 });
});

test('selectWindow with no pane only selects the window', async () => {
  const { actions, calls } = recordingActions();
  await expect(actions.selectWindow({ windowId: '@1' })).resolves.toEqual({ ok: true });
  expect(calls[0].script).toBe(buildSelectWindowRemote('local', '@1'));
  expect(calls[0].script).toContain("select-window -t '=local:@1'");
  expect(calls[0].script).not.toContain('select-pane');
  expect(calls[0].script).not.toContain('new-session');
});

test('selectWindow targets the configured local session, exactly', async () => {
  const { actions, calls } = recordingActions(undefined, { localSession: 'sess42' });
  await actions.selectWindow({ windowId: '@2', paneId: '%9' });
  expect(calls[0].script).toContain("select-window -t '=sess42:@2'");
  expect(calls[0].script).toContain("select-pane -Z -t '=sess42:@2.%9'");
});

test('selectWindow rejects a bad id without running anything', async () => {
  const { actions, calls } = recordingActions();
  const bad = [
    {}, { windowId: '7' }, { windowId: '@' }, { windowId: '@1;id' }, { windowId: 7 }, { windowId: null },
    { windowId: '@1', paneId: '4' }, { windowId: '@1', paneId: '%' }, { windowId: '@1', paneId: "%4'; id" },
    { windowId: '@1', paneId: 4 }, { windowId: '@1', paneId: null },
  ];
  for (const args of bad) await expect(actions.selectWindow(args), JSON.stringify(args)).rejects.toThrow(/invalid (window|pane) id/);
  await expect(actions.selectWindow()).rejects.toThrow(/invalid window id/);
  expect(calls).toEqual([]);
  // A configured session name that cannot be an exact target is refused too, never rewritten.
  const odd = recordingActions(undefined, { localSession: 'my work' });
  await expect(odd.actions.selectWindow({ windowId: '@1' })).rejects.toThrow(/invalid session name/);
  expect(odd.calls).toEqual([]);
});

test('selectWindow reports tmux\'s own words when the command fails', async () => {
  const gone = recordingActions({ code: 1, stdout: '', stderr: "can't find pane: %4\n" });
  await expect(gone.actions.selectWindow({ windowId: '@1', paneId: '%4' })).resolves.toEqual({ ok: false, error: "can't find pane: %4" });
  const silent = recordingActions({ code: 1, stdout: '', stderr: '' });
  await expect(silent.actions.selectWindow({ windowId: '@1' })).resolves.toEqual({ ok: false, error: 'failed to select window' });
  await expect(silent.actions.selectWindow({ windowId: '@1', paneId: '%4' })).resolves.toEqual({ ok: false, error: 'failed to select pane' });
  const nothing = recordingActions(() => undefined);
  await expect(nothing.actions.selectWindow({ windowId: '@1' })).resolves.toEqual({ ok: false, error: 'failed to select window' });
});

test('paneSnapshot with a window and pane captures exactly that pane of the local session, and names it', async () => {
  const { actions, calls } = recordingActions({ code: 0, stdout: '80 24 3 4 0 0 0 %4\nrow one\nrow two\n', stderr: '' });
  const snap = await actions.paneSnapshot({ lines: 40, windowId: '@1', paneId: '%4' });
  expect(snap).toEqual({ ok: true, width: 80, height: 24, cursorX: 3, cursorY: 4, alt: false, mouse: false, pane: '%4', content: 'row one\nrow two' });
  expect(calls[0].script).toContain("display-message -p -t '=local:@1.%4'");
  expect(calls[0].script).toContain("capture-pane -e -p -t '=local:@1.%4' -S -40");
  expect(calls[0].script).not.toMatch(/select-|new-session|has-session/);
});

test('paneSnapshot validates an explicit target and never rewrites it', async () => {
  const { actions, calls } = recordingActions();
  await expect(actions.paneSnapshot({ windowId: '@1', paneId: 'x' })).rejects.toThrow(/invalid pane id/);
  await expect(actions.paneSnapshot({ windowId: 'x', paneId: '%1' })).rejects.toThrow(/invalid window id/);
  await expect(actions.paneSnapshot({ paneId: '%1' })).rejects.toThrow(/invalid window id/);
  expect(calls).toEqual([]);
});

test('paneSnapshot concurrent captures share one run only when window, pane and depth all match', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const { actions, calls } = recordingActions(async () => { await gate; return { code: 0, stdout: '80 24 0 0 0 0 0 %4\nx\n', stderr: '' }; });
  const same = [actions.paneSnapshot({ lines: 40, windowId: '@1', paneId: '%4' }), actions.paneSnapshot({ lines: 40, windowId: '@1', paneId: '%4' })];
  const others = [
    actions.paneSnapshot({ lines: 40, windowId: '@1', paneId: '%5' }),   // another pane
    actions.paneSnapshot({ lines: 40, windowId: '@2', paneId: '%4' }),   // the pane in another window
    actions.paneSnapshot({ lines: 80, windowId: '@1', paneId: '%4' }),   // another depth
    actions.paneSnapshot({ lines: 40 }),                                  // the active pane
  ];
  await expect.poll(() => calls.length).toBe(5);
  release();
  await Promise.all([...same, ...others]);
  expect(calls).toHaveLength(5);
});

// Home-touching actions take their own transport (the sandboxed server hands
// them the host runner; tmux-socket-only actions stay direct children). Four
// recording fakes for the two pairs, plus a recording homePipe, say which
// transport each action reaches and with which `leaveResident`.
function transports() {
  const calls = [];
  const ok = { code: 0, stdout: 'AGENTHOOKS: applied\nOPENCODEPLUGIN: applied\nOSCREPORTER: applied\nVOICELINK: applied settings=kept\n', stderr: '' };
  const rec = (name) => async (...args) => { calls.push({ name, args }); return name === 'run' || name === 'homeRun' ? { code: 0, stdout: '80 24 0 0 0 0 0 %1\nx\n', stderr: '' } : ok; };
  const handle = { stdin: {}, done: Promise.resolve({ code: 0 }), kill() {} };
  const homePipe = (script, opts) => { calls.push({ name: 'homePipe', args: [script, opts] }); return handle; };
  const actions = createLocalShellActions({
    run: rec('run'), runStdin: rec('runStdin'), homeRun: rec('homeRun'), homeRunStdin: rec('homeRunStdin'), homePipe,
    // The default pipe would start the real voice writer on this machine's own
    // ~/.tmuxifier-voice: a regression must fail here, never reach that.
    pipe: () => { throw new Error('the direct pipe must not be used when a homePipe is given'); },
    readHookAsset: async () => Buffer.from('hook'), readOpencodeAsset: async () => Buffer.from('plugin'), readOscAsset: async () => Buffer.from('osc'),
    cwd: '/work', env: { A: 'b' },
  });
  return { actions, calls, handle, names: () => calls.map((c) => c.name) };
}

test('paneSnapshot and selectWindow stay on run: they only talk to the tmux socket', async () => {
  const t = transports();
  await t.actions.paneSnapshot();
  await t.actions.selectWindow({ windowId: '@1' });
  expect(t.names()).toEqual(['run', 'run']);
});

test('ensureReady runs on homeRun alone, without leaveResident', async () => {
  const t = transports();
  await t.actions.ensureReady('omz');
  expect(t.names()).toEqual(['homeRun']);
  const [script, opts] = t.calls[0].args;
  expect(script).toBe(buildEnsureLocalShellScript('omz'));
  expect(opts).toMatchObject({ cwd: '/work', env: { A: 'b' }, timeout: 120000 });
  expect(opts.leaveResident).not.toBe(true);
});

test('the hooks, OpenCode plugin and OSC reporter pushers run on homeRunStdin alone, without leaveResident', async () => {
  for (const [method, script] of [
    ['installAgentHooks', buildAgentHooksInstallScript()],
    ['installOpencodePlugin', buildOpencodePluginInstallScript()],
    ['installOscReporter', buildOscReporterInstallScript()],
  ]) {
    const t = transports();
    await t.actions[method]();
    expect(t.names(), method).toEqual(['homeRunStdin']);
    const [sent, , opts] = t.calls[0].args;
    expect(sent, method).toBe(script);
    expect(opts, method).toMatchObject({ cwd: '/work', env: { A: 'b' } });
    expect(opts.leaveResident, method).not.toBe(true);
  }
});

test('the voice-link installer runs on homeRunStdin with leaveResident: its silence feeder outlives the script', async () => {
  const t = transports();
  await t.actions.installVoiceLink();
  expect(t.names()).toEqual(['homeRunStdin']);
  const [script, input, opts] = t.calls[0].args;
  expect(script).toBe(buildVoiceLinkInstallScript());
  expect(input.length).toBe(0);
  expect(opts).toMatchObject({ cwd: '/work', env: { A: 'b' }, leaveResident: true });
});

test('openAudioSink hands the writer script to homePipe with leaveResident and returns its handle', () => {
  const t = transports();
  expect(t.actions.openAudioSink()).toBe(t.handle);
  expect(t.names()).toEqual(['homePipe']);
  expect(t.calls[0].args).toEqual([buildVoiceWriterRemote(), { leaveResident: true }]);
});

test('without home transports the home actions use run and runStdin, as before', async () => {
  const calls = [];
  const actions = createLocalShellActions({
    run: async (script, opts) => { calls.push(['run', opts]); return { code: 0, stdout: '', stderr: '' }; },
    runStdin: async (script, input, opts) => { calls.push(['runStdin', opts]); return { code: 0, stdout: 'AGENTHOOKS: applied\nVOICELINK: applied settings=kept\n', stderr: '' }; },
    readHookAsset: async () => Buffer.from('hook'),
    cwd: '/work', env: { A: 'b' },
  });
  await actions.ensureReady('omb');
  await actions.installAgentHooks();
  await actions.installVoiceLink();
  expect(calls.map(([name]) => name)).toEqual(['run', 'runStdin', 'runStdin']);
  expect(calls.every(([, opts]) => opts.cwd === '/work' && opts.env.A === 'b')).toBe(true);
  // openAudioSink, with no homePipe, is still `pipe` under /bin/sh with the factory env.
  const pipeCalls = [];
  const sink = createLocalShellActions({ env: { HOME: '/tmp/x' }, pipe: (argv, opts) => { pipeCalls.push({ argv, opts }); return {}; } });
  sink.openAudioSink();
  expect(pipeCalls).toEqual([{ argv: ['-c', buildVoiceWriterRemote()], opts: { cmd: '/bin/sh', env: { HOME: '/tmp/x' } } }]);
});

// The layout manager's three scripts, run against the Host Shell's own one session. The builders
// are the boxes' own (boxActions.js); what is pinned here is that the Host Shell hands them its
// session and nothing else, bounds each run, and shapes the answer.
test('the Host Shell reads, creates a window and restores splits in its own session only', async () => {
  const { actions, calls } = recordingActions();
  expect(await actions.readLayout()).toEqual({ ok: true, stdout: '' });
  expect(await actions.newWindow({ index: 3 })).toEqual({ ok: true });
  expect(await actions.restoreSplits({ windowId: '@2', add: 1, panes: 2, layout: 'b65d,80x24,0,0{40x24,0,0,0,39x24,41,0,1}' })).toEqual({ ok: true });
  expect(calls[0].script).toContain("list-windows -t '=local'");
  expect(calls[1].script).toContain("new-window -t '=local:3'");
  expect(calls[2].script).toContain("split-window -d -t '=local:@2'");
  expect(calls.map((c) => c.opts.timeout)).toEqual([8000, 15000, 15000]);
});

test('a failed script is an error with a bounded message, and a bad argument rejects', async () => {
  const { actions } = recordingActions({ code: 1, stdout: '', stderr: `create window failed: index 3 in use${'x'.repeat(400)}` });
  const r = await actions.newWindow({ index: 3 });
  expect(r.ok).toBe(false);
  expect(r.error.length).toBeLessThanOrEqual(300);
  expect((await recordingActions({ code: 1, stdout: '', stderr: '' }).actions.restoreSplits({ windowId: '@2', add: 1, panes: 2, layout: 'b65d,80x24,0,0{40x24,0,0,0,39x24,41,0,1}' })).error).toBe('failed to restore splits');
  await expect(actions.newWindow({ index: -1 })).rejects.toThrow();
});

const TWO_PANES = 'b65d,80x24,0,0{40x24,0,0,0,39x24,41,0,1}';

test('the layout actions run the boxes\' own scripts over run, with the factory\'s cwd and env, and the read returns what the script printed', async () => {
  const printed = '__LAY__ local:0:@1:1:1:b65d,80x24,0,0,0:sh\n__LAY_DONE__\n';
  const { actions, calls } = recordingActions({ code: 0, stdout: printed, stderr: '' });
  await expect(actions.readLayout()).resolves.toEqual({ ok: true, stdout: printed });
  await actions.newWindow({ index: 7 });
  await actions.restoreSplits({ windowId: '@2', add: 1, panes: 2, layout: TWO_PANES });
  expect(calls[0].script).toBe(buildReadLayoutRemote(['local']));
  expect(calls[1].script).toBe(buildNewWindowRemote('local', 7));
  expect(calls[2].script).toBe(buildRestoreSplitsRemote('local', '@2', { add: 1, panes: 2, layout: TWO_PANES }));
  for (const c of calls) expect(c.opts).toMatchObject({ cwd: '/work', env: { A: 'b' } });
  // Nothing here creates a session or reaches another one.
  for (const c of calls) expect(c.script).not.toMatch(/new-session|has-session|kill-|send-keys/);
});

test('the layout actions target the configured local session, exactly', async () => {
  const { actions, calls } = recordingActions(undefined, { localSession: 'sess42' });
  await actions.readLayout();
  await actions.newWindow({ index: 0 });
  await actions.restoreSplits({ windowId: '@9', add: 1, panes: 2, layout: TWO_PANES });
  expect(calls[0].script).toContain("list-windows -t '=sess42'");
  expect(calls[1].script).toContain("new-window -t '=sess42:0'");
  expect(calls[2].script).toContain("split-window -d -t '=sess42:@9'");
  expect(calls[2].script).toContain("select-layout -t '=sess42:@9' 'b65d,");
  // A configured session name that cannot be an exact target is refused, never rewritten.
  const odd = recordingActions(undefined, { localSession: 'my work' });
  await expect(odd.actions.readLayout()).rejects.toThrow(/invalid session name/);
  await expect(odd.actions.newWindow({ index: 1 })).rejects.toThrow(/invalid session name/);
  expect(odd.calls).toEqual([]);
});

test('each layout action falls back to its own words when the script fails silently, and trims what it reports', async () => {
  const silent = recordingActions({ code: 1, stdout: '', stderr: '' }).actions;
  await expect(silent.readLayout()).resolves.toEqual({ ok: false, error: 'failed to read layout' });
  await expect(silent.newWindow({ index: 3 })).resolves.toEqual({ ok: false, error: 'failed to create window' });
  const nothing = recordingActions(() => undefined).actions;
  await expect(nothing.readLayout()).resolves.toEqual({ ok: false, error: 'failed to read layout' });
  await expect(nothing.restoreSplits({ windowId: '@2', add: 1, panes: 2, layout: TWO_PANES })).resolves.toEqual({ ok: false, error: 'failed to restore splits' });
  // stderr first, trimmed; stdout when stderr is empty; both capped at 300 characters.
  const words = recordingActions({ code: 1, stdout: 'from stdout', stderr: "  can't find window: @2\n" }).actions;
  await expect(words.restoreSplits({ windowId: '@2', add: 1, panes: 2, layout: TWO_PANES })).resolves.toEqual({ ok: false, error: "can't find window: @2" });
  const out = recordingActions({ code: 1, stdout: `${'y'.repeat(500)}\n`, stderr: '' }).actions;
  await expect(out.readLayout()).resolves.toEqual({ ok: false, error: 'y'.repeat(300) });
});

test('a bad argument rejects each layout action before anything runs', async () => {
  const { actions, calls } = recordingActions();
  for (const index of [-1, 1.5, '3', null, undefined, 1000000]) await expect(actions.newWindow({ index }), String(index)).rejects.toThrow(/invalid window index/);
  await expect(actions.newWindow()).rejects.toThrow(/invalid window index/);
  for (const windowId of ['2', '@', '@2;id', 2, null]) await expect(actions.restoreSplits({ windowId, add: 1, panes: 2, layout: TWO_PANES }), String(windowId)).rejects.toThrow(/invalid window id/);
  await expect(actions.restoreSplits({ windowId: '@2', add: 0, panes: 2, layout: TWO_PANES })).rejects.toThrow(/invalid split count/);
  await expect(actions.restoreSplits({ windowId: '@2', add: 1, panes: 33, layout: TWO_PANES })).rejects.toThrow(/invalid pane count/);
  await expect(actions.restoreSplits({ windowId: '@2', add: 1, panes: 2, layout: "b65d,80x24,0,0'; id" })).rejects.toThrow(/invalid layout/);
  await expect(actions.restoreSplits()).rejects.toThrow();
  expect(calls).toEqual([]);
});

test('the layout actions stay on run: they only talk to the tmux socket', async () => {
  const t = transports();
  await t.actions.readLayout();
  await t.actions.newWindow({ index: 2 });
  await t.actions.restoreSplits({ windowId: '@2', add: 1, panes: 2, layout: TWO_PANES });
  expect(t.names()).toEqual(['run', 'run', 'run']);
});
