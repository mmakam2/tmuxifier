import { test, expect } from 'vitest';
import { buildScopedNewSessionArgv, buildHasSessionArgv, buildNewSessionArgv, createLocalTmuxScope, HOST_SHELL_SOCKET_DIR_MISSING, HOST_SHELL_START_FAILED } from '../src/server/localTmuxScope.js';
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
// service user's own manager, outside the sandbox, and whether the server can
// SEE it is judged after the start (a second has-session): the tmux socket
// directory always exists inside the sandbox's private /tmp, so only asking for
// the session just created tells the truth.
//
// An exec that answers each has-session in turn: true succeeds, false fails.
function scriptedHasSession(answers, calls = []) {
  const queue = [...answers];
  return async (cmd, args) => {
    calls.push([cmd, args]);
    if (cmd !== 'tmux') throw new Error(`unexpected command ${cmd}`);
    const ok = queue.length ? queue.shift() : false;
    if (!ok) throw new Error('no session');
  };
}
const HAS = ['tmux', ['has-session', '-t', '=local']];

test('user-manager: the two export lines are exactly what the operator reads', () => {
  expect(HOST_SHELL_SOCKET_DIR_MISSING).toBe('the Host Shell session was started but is not visible to the service: either its shell exited at once, or the tmux socket directory is not bound into the unit (docs/DEPLOY.md, "Install the service"); fix that and restart the service');
  expect(HOST_SHELL_START_FAILED).toBe('the Host Shell session could not be started, or exists but is not visible to the service: check the tmux socket directory bind and its tmpfiles entry (docs/DEPLOY.md, "Install the service"), then restart the service');
});

test('user-manager: a missing session is created through the host runner as a forking service, then seen', async () => {
  const started = [];
  const calls = [];
  const scope = createLocalTmuxScope({
    mode: 'user-manager',
    exec: scriptedHasSession([false, true], calls),
    hostRunner: { start: async (argv, opts) => { started.push([argv, opts]); } },
  });
  expect(await scope.ensure('omz')).toEqual({ created: true });
  expect(started).toEqual([[['tmux', '-u', 'new-session', '-d', '-s', 'local', 'exec zsh'], { forking: true }]]);
  // has-session before the start and again after it, both exact-target.
  expect(calls).toEqual([HAS, HAS]);
});

test('user-manager: a start that resolves but whose session the service cannot see names both causes', async () => {
  const calls = [];
  const logged = [];
  const scope = createLocalTmuxScope({
    mode: 'user-manager',
    exec: scriptedHasSession([false, false], calls),
    log: (m) => logged.push(m),
    hostRunner: { start: async () => {} },
  });
  expect(await scope.ensure('none')).toEqual({ created: false, error: HOST_SHELL_SOCKET_DIR_MISSING });
  expect(calls).toEqual([HAS, HAS]);
});

test('user-manager: a start that fails and leaves no visible session is one line, and the detail goes to the log', async () => {
  const calls = [];
  const logged = [];
  const scope = createLocalTmuxScope({
    mode: 'user-manager',
    exec: scriptedHasSession([false, false], calls),
    log: (m) => logged.push(m),
    hostRunner: { start: async () => { throw new Error('systemd-run exited with code 1'); } },
  });
  expect(await scope.ensure('none')).toEqual({ created: false, error: HOST_SHELL_START_FAILED });
  expect(calls).toEqual([HAS, HAS]);
  expect(logged).toHaveLength(1);
  expect(logged[0]).toContain('systemd-run exited with code 1');
  expect(logged[0]).toMatch(/^local tmux scope/);
  expect(logged[0]).not.toContain('\n');
});

test('user-manager: a start that fails while the session is visible means another viewer created it first', async () => {
  const logged = [];
  const scope = createLocalTmuxScope({
    mode: 'user-manager',
    exec: scriptedHasSession([false, true]),
    log: (m) => logged.push(m),
    hostRunner: { start: async () => { throw new Error('systemd-run exited with code 1'); } },
  });
  const r = await scope.ensure('none');
  expect(r).toEqual({ created: false });
  expect('error' in r).toBe(false);
  expect(logged).toEqual([]);
});

test('user-manager: an unreachable host runner is reported as it is, with no second has-session, and retried next time', async () => {
  const calls = [];
  const logged = [];
  const scope = createLocalTmuxScope({
    mode: 'user-manager',
    exec: scriptedHasSession([], calls),
    log: (m) => logged.push(m),
    hostRunner: { start: async () => { throw new Error(HOST_RUNNER_DOWN); } },
  });
  expect(await scope.ensure('none')).toEqual({ created: false, error: HOST_RUNNER_DOWN });
  expect(calls).toEqual([HAS]);
  // Nothing is remembered and systemd-run --scope is never tried: once the
  // operator fixes the host, the next viewer creates the session without a restart.
  expect(await scope.ensure('none')).toEqual({ created: false, error: HOST_RUNNER_DOWN });
  expect(calls).toEqual([HAS, HAS]);
  expect(logged).toEqual([]);
});

test('user-manager: an existing session needs no runner', async () => {
  let started = 0;
  const calls = [];
  const scope = createLocalTmuxScope({
    mode: 'user-manager',
    exec: scriptedHasSession([true], calls),
    hostRunner: { start: async () => { started += 1; } },
  });
  expect(await scope.ensure('none')).toEqual({ created: false });
  expect(started).toBe(0);
  expect(calls).toEqual([HAS]);
});

test('user-manager: concurrent viewers share one flight', async () => {
  let started = 0;
  const calls = [];
  const scope = createLocalTmuxScope({
    mode: 'user-manager',
    exec: scriptedHasSession([false, true], calls),
    hostRunner: { start: async () => { started += 1; } },
  });
  const [a, b] = await Promise.all([scope.ensure('none'), scope.ensure('none')]);
  expect(a).toEqual({ created: true });
  expect(b).toEqual({ created: true });
  expect(started).toBe(1);
  expect(calls).toEqual([HAS, HAS]);
});

// A hung tmux must not hold the shared flight either: in user-manager mode each has-session
// carries a bound. The direct form's call is exactly as it was.
test('user-manager: every has-session carries a 5 s timeout', async () => {
  const env = { TMUX_TEST: '1' };
  const seen = [];
  let n = 0;
  const scope = createLocalTmuxScope({
    mode: 'user-manager',
    env,
    exec: async (cmd, args, opts) => { seen.push([cmd, args, opts]); n += 1; if (n === 1) throw new Error('no session'); },
    hostRunner: { start: async () => {} },
  });
  expect(await scope.ensure('none')).toEqual({ created: true });
  expect(seen).toEqual([[...HAS, { env, timeout: 5000 }], [...HAS, { env, timeout: 5000 }]]);
});

test('direct: no call carries a timeout', async () => {
  const env = { TMUX_TEST: '1' };
  const seen = [];
  const scope = createLocalTmuxScope({
    env,
    exec: async (cmd, args, opts) => { seen.push([cmd, opts]); if (cmd === 'tmux') throw new Error('no session'); },
  });
  expect(await scope.ensure('none')).toEqual({ created: true });
  expect(seen).toEqual([['tmux', { env }], ['systemd-run', { env }]]);
  for (const [, opts] of seen) expect('timeout' in opts).toBe(false);
});

test('user-manager without a host runner refuses to be built', () => {
  expect(() => createLocalTmuxScope({ mode: 'user-manager', exec: async () => {} })).toThrow(/host runner/);
});

test('direct: one has-session, then the scope form, exactly as before', async () => {
  const calls = [];
  const scope = createLocalTmuxScope({
    exec: async (cmd, args) => { calls.push([cmd, args]); if (cmd === 'tmux') throw new Error('no session'); },
  });
  expect(await scope.ensure('omz')).toEqual({ created: true });
  expect(calls).toEqual([HAS, buildScopedNewSessionArgv('local', 'omz')]);
});
