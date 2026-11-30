import { test, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildScopedNewSessionArgv, buildHasSessionArgv, buildNewSessionArgv, createLocalTmuxScope, HOST_SHELL_SOCKET_DIR_MISSING } from '../src/server/localTmuxScope.js';
import { HOST_RUNNER_DOWN } from '../src/server/hostRunner.js';

test('buildHasSessionArgv: exact-match target, never a prefix match', () => {
  // tmux target resolution prefix-matches bare names; `=` pins it exact so a
  // session named "local-scratch" can never satisfy the check for "local".
  expect(buildHasSessionArgv('local')).toEqual(['tmux', ['has-session', '-t', '=local']]);
});

test('buildScopedNewSessionArgv: systemd-run scope wraps a detached new-session', () => {
  const [cmd, args] = buildScopedNewSessionArgv('local', 'none');
  expect(cmd).toBe('systemd-run');
  // --scope: stay in the caller's environment, only the cgroup moves — that
  // cgroup move is the entire point (out of tmuxifier.service's kill radius).
  // --collect: a failed or emptied scope cleans itself up.
  expect(args.slice(0, 3)).toEqual(['--scope', '--collect', '--quiet']);
  const sep = args.indexOf('--');
  expect(sep).toBeGreaterThan(0);
  // -d: the server starts with no attached client; the pty only ever attaches.
  expect(args.slice(sep + 1)).toEqual(['tmux', '-u', 'new-session', '-d', '-s', 'local']);
});

test('buildScopedNewSessionArgv: shell frameworks map exactly as openLocal maps them', () => {
  const tail = (shell) => {
    const [, args] = buildScopedNewSessionArgv('local', shell);
    return args.slice(args.indexOf('--') + 1);
  };
  expect(tail('omz').at(-1)).toBe('exec zsh');
  expect(tail('omb').at(-1)).toBe('exec bash');
  expect(tail('nonsense').at(-1)).toBe('local'); // unknown shell adds no command
});

test('ensure: an alive session means no systemd-run call', async () => {
  const calls = [];
  const exec = async (cmd, args) => { calls.push([cmd, args]); };
  const scope = createLocalTmuxScope({ exec });
  const r = await scope.ensure('none');
  expect(r).toEqual({ created: false });
  expect(calls).toEqual([['tmux', ['has-session', '-t', '=local']]]);
});

test('ensure: a missing session is created inside a transient scope', async () => {
  const calls = [];
  const exec = async (cmd, args) => {
    calls.push([cmd, args]);
    if (cmd === 'tmux') throw new Error('no session');
  };
  const scope = createLocalTmuxScope({ exec });
  const r = await scope.ensure('omz');
  expect(r).toEqual({ created: true });
  expect(calls[1][0]).toBe('systemd-run');
  expect(calls[1][1].at(-1)).toBe('exec zsh');
});

test('ensure: never throws — a host without systemd-run falls back to the old path', async () => {
  const exec = async (cmd) => {
    const err = new Error(cmd === 'tmux' ? 'no session' : 'spawn systemd-run ENOENT');
    if (cmd === 'systemd-run') err.code = 'ENOENT';
    throw err;
  };
  const logged = [];
  const scope = createLocalTmuxScope({ exec, log: (m) => logged.push(m) });
  // The pty client's own new-session -A still auto-starts a server, so a
  // failed ensure costs restart-survival, never the terminal itself.
  await expect(scope.ensure('none')).resolves.toEqual({ created: false });
  expect(logged.length).toBe(1);
  // The fallback is remembered: later ensures skip straight to no-op instead
  // of re-probing systemd-run on every viewer connect.
  await expect(scope.ensure('none')).resolves.toEqual({ created: false });
  expect(logged.length).toBe(1);
});

test('ensure: concurrent viewers share one flight', async () => {
  const calls = [];
  let release;
  const gate = new Promise((res) => { release = res; });
  const exec = async (cmd, args) => {
    calls.push([cmd, args]);
    if (cmd === 'tmux') { await gate; throw new Error('no session'); }
  };
  const scope = createLocalTmuxScope({ exec });
  const a = scope.ensure('none');
  const b = scope.ensure('none');
  release();
  expect(await a).toEqual({ created: true });
  expect(await b).toEqual({ created: true });
  // One has-session probe and one systemd-run for two simultaneous viewers.
  expect(calls.length).toBe(2);
});

test('buildNewSessionArgv: the detached new-session, shell frameworks as openLocal maps them', () => {
  expect(buildNewSessionArgv('local', 'none')).toEqual(['tmux', ['-u', 'new-session', '-d', '-s', 'local']]);
  expect(buildNewSessionArgv('local', 'omz')).toEqual(['tmux', ['-u', 'new-session', '-d', '-s', 'local', 'exec zsh']]);
  expect(buildNewSessionArgv('local', 'omb')).toEqual(['tmux', ['-u', 'new-session', '-d', '-s', 'local', 'exec bash']]);
  // The scoped form wraps exactly this command.
  const [, scoped] = buildScopedNewSessionArgv('local', 'omz');
  expect(scoped.slice(scoped.indexOf('--') + 1)).toEqual(['tmux', ...buildNewSessionArgv('local', 'omz')[1]]);
});

// user-manager mode: the session is created by a transient service of the
// service user's own manager, outside the sandbox. Every test injects
// socketDirExists so none reads the real tmux socket directory of the machine
// that runs the suite.
test('user-manager: a missing session is created through the host runner as a forking service', async () => {
  const started = [];
  const scope = createLocalTmuxScope({
    mode: 'user-manager',
    socketDirExists: () => true,
    exec: async () => { throw new Error('no session'); },
    hostRunner: { start: async (argv, opts) => { started.push([argv, opts]); } },
  });
  expect(await scope.ensure('omz')).toEqual({ created: true });
  expect(started).toEqual([[['tmux', '-u', 'new-session', '-d', '-s', 'local', 'exec zsh'], { forking: true }]]);
});

test('user-manager: a runner failure is reported, never swallowed, and systemd-run --scope is never tried', async () => {
  const calls = [];
  const logged = [];
  const scope = createLocalTmuxScope({
    mode: 'user-manager',
    socketDirExists: () => true,
    exec: async (cmd) => { calls.push(cmd); throw new Error('no session'); },
    log: (m) => logged.push(m),
    hostRunner: { start: async () => { throw new Error(HOST_RUNNER_DOWN); } },
  });
  expect(await scope.ensure('none')).toEqual({ created: false, error: HOST_RUNNER_DOWN });
  expect(calls).toEqual(['tmux']);
  // Nothing is remembered: once the operator fixes the host, the next viewer
  // creates the session without a restart.
  expect(await scope.ensure('none')).toEqual({ created: false, error: HOST_RUNNER_DOWN });
  expect(calls).toEqual(['tmux', 'tmux']);
});

test('user-manager: an existing session needs no runner', async () => {
  let started = 0;
  const scope = createLocalTmuxScope({
    mode: 'user-manager',
    socketDirExists: () => true,
    exec: async () => {},
    hostRunner: { start: async () => { started += 1; } },
  });
  expect(await scope.ensure('none')).toEqual({ created: false });
  expect(started).toBe(0);
});

test('user-manager: a tmux socket directory the service cannot see is one line naming the step, and nothing runs', async () => {
  const execCalls = [];
  let started = 0;
  const scope = createLocalTmuxScope({
    mode: 'user-manager',
    socketDirExists: () => false,
    exec: async (cmd) => { execCalls.push(cmd); },
    hostRunner: { start: async () => { started += 1; } },
  });
  expect(HOST_SHELL_SOCKET_DIR_MISSING).toBe('the tmux socket directory is not visible to the service: create it (docs/DEPLOY.md, "Install the service") and restart the service');
  expect(await scope.ensure('omz')).toEqual({ created: false, error: HOST_SHELL_SOCKET_DIR_MISSING });
  // Not even the has-session probe: a session created outside could never be
  // attached from here, and tmux's own connection error would be the message.
  expect(execCalls).toEqual([]);
  expect(started).toBe(0);
});

test('user-manager: the default socket directory check reads <TMUX_TMPDIR>/tmux-<uid>', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tmuxifier-sockdir-'));
  try {
    const mk = () => createLocalTmuxScope({
      mode: 'user-manager',
      env: { TMUX_TMPDIR: tmp },
      exec: async () => {},
      hostRunner: { start: async () => {} },
    });
    expect(await mk().ensure('none')).toEqual({ created: false, error: HOST_SHELL_SOCKET_DIR_MISSING });
    fs.mkdirSync(path.join(tmp, `tmux-${process.getuid()}`));
    expect(await mk().ensure('none')).toEqual({ created: false }); // visible now: the has-session probe passes
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('user-manager without a host runner refuses to be built', () => {
  expect(() => createLocalTmuxScope({ mode: 'user-manager', exec: async () => {} })).toThrow(/host runner/);
});

test('direct: the socket directory check is never consulted, and the scope form is unchanged', async () => {
  const calls = [];
  let consulted = 0;
  const scope = createLocalTmuxScope({
    socketDirExists: () => { consulted += 1; return false; },
    exec: async (cmd, args) => { calls.push([cmd, args]); if (cmd === 'tmux') throw new Error('no session'); },
  });
  expect(await scope.ensure('omz')).toEqual({ created: true });
  expect(calls.map(([cmd]) => cmd)).toEqual(['tmux', 'systemd-run']);
  expect(calls[1]).toEqual(buildScopedNewSessionArgv('local', 'omz'));
  expect(consulted).toBe(0);
});
