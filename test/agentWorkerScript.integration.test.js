import { test, expect, afterEach } from 'vitest';
import { mkdirSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createWorkerBench } from './helpers/workerBench.js';
import {
  WORKER_CODES, CLOSE_CODES, CLOSE_TIMEOUT_MS,
  buildWorkerStartRemote, buildWorkerCloseRemote, parseWorkerResult, parseWorkerCloseResult,
} from '../src/server/agentWorkers.js';

// The worker start script against a REAL tmux server, under every pairing of the shell the
// script runs in (the box's login shell: sh, bash, zsh) and tmux's default-shell (bash, zsh).
// The launch line's `"$SHELL"` is expanded inside tmux, which sets SHELL to its default-shell
// for the command it runs; only a real server shows that, and only a real interactive shell
// reading the box's rc files shows that the agent is found and the token is exported.
//
// Isolation: test/helpers/workerBench.js (a private tmux server on its own -L socket under a
// private TMUX_TMPDIR and HOME, an environment built from scratch). A missing shell fails the
// suite loudly instead of skipping, as a missing sshd does in localBox.js.
//
// `no-tmux` is not exercised behaviourally: every machine this suite runs on has
// /usr/bin/tmux, which the script's fallback sweep finds. It is pinned by parseWorkerResult
// and by the branch's presence in the built script.

const SESSION = 'worker-api-1';
const SCRIPT_SHELLS = ['sh', 'bash', 'zsh'];
const DEFAULT_SHELLS = ['bash', 'zsh'];

const benches = [];
afterEach(async () => {
  for (const b of benches.splice(0)) await b.cleanup();
});

function bench(defaultShell) {
  const b = createWorkerBench({ defaultShell });
  benches.push(b);
  return b;
}

// A `tmux` first on PATH that answers any call whose arguments hold `needle` with the shell text
// `answer`, and passes every other call to the bench's wrapper. `tag` names its folder.
function tmuxAnswering(b, tag, needle, answer) {
  const dir = path.join(b.home, `tmux-answers-${tag}`);
  mkdirSync(dir);
  const wrapper = path.join(b.env.PATH.split(':')[0], 'tmux');
  writeFileSync(path.join(dir, 'tmux'), `#!/bin/sh\ncase "$*" in *'${needle}'*) ${answer};; esac\nexec '${wrapper}' "$@"\n`);
  chmodSync(path.join(dir, 'tmux'), 0o755);
  return `PATH=${dir}:$PATH; export PATH\n`;
}

// A project directory inside the bench's temp tree (always a path isWorkerDir accepts).
function projectDir(b) {
  const dir = path.join(b.home, 'billing-api');
  mkdirSync(dir, { recursive: true });
  return dir;
}

const sessionsOf = (b) => {
  let out = '';
  try { out = b.tmux('list-sessions', '-F', '#{session_name}'); } catch { return []; }
  return out.split('\n').filter(Boolean);
};

// The session's `@tmuxifier-worker`, read on the bench's private server ('' when unset).
const originOf = (b, session) => b.tmux('show-options', '-t', `=${session}:`, '-qv', '@tmuxifier-worker').trim();

// A real client attached to `session` on the bench's private server: a control-mode client
// whose stdin the test keeps open. Resolves once tmux counts it; the caller kills it.
async function attachClient(b, session) {
  const wrapper = path.join(b.env.PATH.split(':')[0], 'tmux');
  const child = spawn(wrapper, ['-C', 'attach', '-t', `=${session}`], { env: b.env, stdio: ['pipe', 'ignore', 'ignore'] });
  try {
    await waitFor(() => b.tmux('display-message', '-p', '-t', `=${session}:`, '#{session_attached}').trim() === '1',
      { what: `a client attached to ${session}` });
  } catch (e) { child.kill('SIGKILL'); throw e; }
  return child;
}

// A `tmux` first on PATH that fails `verb` and passes every other call to the bench's wrapper.
function tmuxFailing(b, verb) {
  const dir = path.join(b.home, `tmux-fails-${verb}`);
  mkdirSync(dir);
  const wrapper = path.join(b.env.PATH.split(':')[0], 'tmux');
  writeFileSync(path.join(dir, 'tmux'), `#!/bin/sh\nif [ "$1" = '${verb}' ]; then exit 1; fi\nexec '${wrapper}' "$@"\n`);
  chmodSync(path.join(dir, 'tmux'), 0o755);
  return `PATH=${dir}:$PATH; export PATH\n`;
}

const benchSession = (b, name) => b.tmux('new-session', '-d', '-s', name, 'sleep 600');
const markSession = (b, name, origin) => b.tmux('set-option', '-t', `=${name}:`, '@tmuxifier-worker', origin);

async function waitFor(fn, { ms = 5000, what = 'condition' } = {}) {
  const end = Date.now() + ms;
  for (;;) {
    let v;
    try { v = fn(); } catch { v = undefined; }
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

for (const scriptShell of SCRIPT_SHELLS) {
  for (const defaultShell of DEFAULT_SHELLS) {
    test(`script under ${scriptShell}, tmux default-shell ${defaultShell}: started, then exists`, async () => {
      const b = bench(defaultShell);
      const dir = projectDir(b);
      const remote = buildWorkerStartRemote({ session: SESSION, dir });

      const first = b.run(scriptShell, remote);
      expect(first).toEqual({ code: 0, stdout: 'WORKER: started\n' });
      expect(parseWorkerResult(first.stdout)).toBe('started');
      const expected = `token=set cwd=${dir} tty=yes`;
      await waitFor(() => b.standInLog(SESSION) === expected, { what: `stand-in log ${expected}` });
      expect(sessionsOf(b)).toEqual([SESSION]);
      // No origin given: the session is marked as the operator's.
      expect(originOf(b, SESSION)).toBe('operator');

      const second = b.run(scriptShell, remote);
      expect(second).toEqual({ code: 0, stdout: 'WORKER: exists\n' });
      expect(parseWorkerResult(second.stdout)).toBe('exists');
      expect(sessionsOf(b)).toEqual([SESSION]);
      expect(b.tmux('list-panes', '-a', '-F', '#{pane_id}').split('\n').filter(Boolean)).toHaveLength(1);
    });
  }
}

for (const scriptShell of SCRIPT_SHELLS) {
  for (const defaultShell of DEFAULT_SHELLS) {
    test(`script under ${scriptShell}, tmux default-shell ${defaultShell}: the agent starts with the model and effort asked for`, async () => {
      const b = bench(defaultShell);
      const r = b.run(scriptShell, buildWorkerStartRemote({ session: SESSION, dir: projectDir(b), model: 'opus', effort: 'high' }));
      expect(r).toEqual({ code: 0, stdout: 'WORKER: started\n' });
      await waitFor(() => (b.standInLog(SESSION) ?? '').endsWith(' args=--model opus --effort high'), { what: 'the stand-in started with both options' });
    });
  }
}

// A KNOWN LIMITATION, pinned as it is today (the launch line is not changed for it): with tmux's
// default-shell `sh` (dash on Debian and Ubuntu), the launch line's `"$SHELL" -ic` is an
// interactive dash, which reads no rc file (only $ENV), so a `claude` found only through the rc
// files' ~/.local/bin line is not found and the pane ends. The script still answers `started`:
// its own check finds the agent in ~/.local/bin. The operator guide says to use bash or zsh.
test('known limitation: tmux default-shell sh prints started, but the agent found only via ~/.local/bin never comes up', async () => {
  const b = bench('sh');
  const dir = projectDir(b);
  const r = b.run('sh', buildWorkerStartRemote({ session: SESSION, dir }));
  expect(r).toEqual({ code: 0, stdout: 'WORKER: started\n' });
  // Give the pane the time the other cases need to write their line (they do it well inside 5 s).
  await new Promise((res) => setTimeout(res, 2000));
  expect(b.standInLog(SESSION)).toBeNull();
  expect(sessionsOf(b)).toEqual([]); // the pane's shell exited, and the session with it
});

for (const scriptShell of SCRIPT_SHELLS) {
  test(`script under ${scriptShell}: a missing directory is no-dir, a missing agent is no-agent-binary`, () => {
    const b = bench('bash');
    const missing = path.join(b.home, 'not-there');
    const noDir = b.run(scriptShell, buildWorkerStartRemote({ session: SESSION, dir: missing }));
    expect(noDir).toEqual({ code: 0, stdout: 'WORKER: no-dir\n' });
    expect(parseWorkerResult(noDir.stdout)).toBe('no-dir');
    expect(sessionsOf(b)).toEqual([]);

    rmSync(path.join(b.home, '.local', 'bin', 'claude'));
    const noAgent = b.run(scriptShell, buildWorkerStartRemote({ session: SESSION, dir: projectDir(b) }));
    expect(noAgent).toEqual({ code: 0, stdout: 'WORKER: no-agent-binary\n' });
    expect(parseWorkerResult(noAgent.stdout)).toBe('no-agent-binary');
    expect(sessionsOf(b)).toEqual([]);
  });
}

test('a tmux failure on the launch exits non-zero with no WORKER line', () => {
  const b = bench('bash');
  // A `tmux` that fails every call, first on PATH: has-session reads as "no such session" and
  // the launch fails. It runs no real tmux at all. (Not a bad TMUX_TMPDIR: tmux 3.6 falls back
  // to /tmp when TMUX_TMPDIR is unusable, which would put a server outside the bench.)
  const failing = path.join(b.home, 'failing-tmux');
  mkdirSync(failing);
  writeFileSync(path.join(failing, 'tmux'), '#!/bin/sh\nexit 1\n');
  chmodSync(path.join(failing, 'tmux'), 0o755);
  const remote = `PATH=${failing}:$PATH; export PATH\n`
    + buildWorkerStartRemote({ session: SESSION, dir: projectDir(b) });
  for (const shell of SCRIPT_SHELLS) {
    const r = b.run(shell, remote);
    expect(r.code).not.toBe(0);
    expect(r.stdout).toBe('');
    expect(parseWorkerResult(r.stdout)).toBeNull();
  }
  expect(sessionsOf(b)).toEqual([]);
});

test('buildWorkerStartRemote refuses a bad session, directory or agent', () => {
  const ok = { session: SESSION, dir: '/opt/billing-api' };
  expect(() => buildWorkerStartRemote(ok)).not.toThrow();
  for (const session of ['a b', '=x', '']) {
    expect(() => buildWorkerStartRemote({ ...ok, session })).toThrow(Error);
  }
  for (const dir of ["/opt/x'", '/opt/x y', '/opt/../x']) {
    expect(() => buildWorkerStartRemote({ ...ok, dir })).toThrow(Error);
  }
  expect(() => buildWorkerStartRemote({ ...ok, agent: 'codex' })).toThrow(Error);
  // An own key only: a name inherited from Object.prototype is not an agent.
  expect(() => buildWorkerStartRemote({ ...ok, agent: 'toString' })).toThrow(Error);
});

test('a model or an effort is a key into its closed list, one flag each, and none leaves the launch line as it was', () => {
  const ok = { session: SESSION, dir: '/opt/billing-api' };
  const launch = (o) => buildWorkerStartRemote({ ...ok, ...o }).match(/exec "\$SHELL" -ic '\\''(.*?)'\\''/)[1];
  expect(launch({})).toBe('exec claude');
  expect(launch({ model: undefined, effort: undefined })).toBe('exec claude');
  for (const model of ['haiku', 'sonnet', 'opus']) expect(launch({ model })).toBe(`exec claude --model ${model}`);
  for (const effort of ['low', 'medium', 'high']) expect(launch({ effort })).toBe(`exec claude --effort ${effort}`);
  expect(launch({ model: 'sonnet', effort: 'low' })).toBe('exec claude --model sonnet --effort low');
  for (const bad of ['fable', 'Opus', 'opus; id', 'opus\n', '', '__proto__', 'length', null, ['opus'], 0]) {
    expect(() => buildWorkerStartRemote({ ...ok, model: bad }), JSON.stringify(bad)).toThrow('unknown model');
  }
  for (const bad of ['max', 'xhigh', 'high --dangerously-skip-permissions', '', null, ['high']]) {
    expect(() => buildWorkerStartRemote({ ...ok, effort: bad }), JSON.stringify(bad)).toThrow('unknown effort');
  }
});

test('the built script names the session only as an exact, quoted target', () => {
  const remote = buildWorkerStartRemote({ session: SESSION, dir: '/opt/billing-api' });
  expect(remote).toContain(`has-session -t '=${SESSION}'`);
  expect(remote).not.toMatch(/-t worker-api-1/);
  const rest = remote.replaceAll(`'=${SESSION}'`, '').replaceAll(`'=${SESSION}:'`, '').replaceAll(`'${SESSION}'`, '');
  expect(rest).not.toContain(SESSION);
});

// The origin mark (design 8.2). tmux 3.6's set-option takes a target-pane, where a bare
// `=name` is refused ("no such session"), so the exact form is `=name:`.
test('the start script marks the session with its origin, exact target, after new-session and never failing the start', () => {
  for (const origin of ['mail', 'operator']) {
    const remote = buildWorkerStartRemote({ session: SESSION, dir: '/opt/billing-api', origin });
    const line = `"$TMUX_BIN" set-option -t '=${SESSION}:' @tmuxifier-worker '${origin}' 2>/dev/null || true`;
    const lines = remote.split('\n');
    const at = lines.indexOf(line);
    expect(at).toBeGreaterThan(-1);
    expect(lines[at - 1]).toMatch(/^"\$TMUX_BIN" new-session /);
    expect(lines[at + 1]).toBe("echo 'WORKER: started'");
  }
  expect(buildWorkerStartRemote({ session: SESSION, dir: '/opt/billing-api' }))
    .toContain(`set-option -t '=${SESSION}:' @tmuxifier-worker 'operator'`);
});

test('the start script refuses an origin outside WORKER_ORIGINS', () => {
  const ok = { session: SESSION, dir: '/opt/billing-api' };
  for (const origin of ['lead', 'toString', 'Mail', "mail' x", '', null, ['mail'], 1]) {
    expect(() => buildWorkerStartRemote({ ...ok, origin })).toThrow(Error);
  }
});

for (const scriptShell of SCRIPT_SHELLS) {
  test(`start script under ${scriptShell}: origin mail is readable on the session`, () => {
    const b = bench('bash');
    const r = b.run(scriptShell, buildWorkerStartRemote({ session: SESSION, dir: projectDir(b), origin: 'mail' }));
    expect(r).toEqual({ code: 0, stdout: 'WORKER: started\n' });
    expect(originOf(b, SESSION)).toBe('mail');
  });
}

test('a failed origin mark does not fail the start', () => {
  const b = bench('bash');
  const r = b.run('sh', tmuxFailing(b, 'set-option') + buildWorkerStartRemote({ session: SESSION, dir: projectDir(b), origin: 'mail' }));
  expect(r).toEqual({ code: 0, stdout: 'WORKER: started\n' });
  expect(sessionsOf(b)).toEqual([SESSION]);
  expect(originOf(b, SESSION)).toBe('');
});

// The close script (design 8.4).
test('the close script names the session only as an exact, quoted target', () => {
  const remote = buildWorkerCloseRemote(SESSION);
  expect(remote).toContain(`has-session -t '=${SESSION}'`);
  expect(remote).toContain(`show-options -t '=${SESSION}:' -qv @tmuxifier-worker`);
  expect(remote).toContain(`display-message -p -t '=${SESSION}:' '#{session_attached}'`);
  expect(remote).toContain(`display-message -p -t '=${SESSION}:' '#{session_grouped}:#{session_group_size}'`);
  expect(remote).toContain(`list-windows -t '=${SESSION}' -F '#{window_linked}'`);
  expect(remote).toContain(`kill-session -t '=${SESSION}'`);
  expect(remote).toContain("echo 'WORKER-CLOSE: no-tmux'");
  const rest = remote.replaceAll(`'=${SESSION}'`, '').replaceAll(`'=${SESSION}:'`, '');
  expect(rest).not.toContain(SESSION);
  // The checks in the design's order.
  const order = ['WORKER-CLOSE: no-tmux', 'has-session', 'WORKER-CLOSE: gone', 'show-options', 'WORKER-CLOSE: not-mail',
    'session_attached', 'WORKER-CLOSE: attached', 'session_grouped', 'WORKER-CLOSE: shared', 'list-windows',
    'kill-session', 'WORKER-CLOSE: closed'].map((s) => remote.indexOf(s));
  expect(remote.split("echo 'WORKER-CLOSE: shared'")).toHaveLength(3);
  expect(order.every((i, k) => i > -1 && (k === 0 || i > order[k - 1]))).toBe(true);
});

test('buildWorkerCloseRemote refuses anything that is not a worker session name', () => {
  expect(() => buildWorkerCloseRemote('worker-api-1')).not.toThrow();
  for (const s of ['web', 'worker-api-1; rm -rf ~', "worker-api-1'", 'worker-api-0', 'worker-api-01', 'worker-x',
    '=worker-api-1', 'worker-api-1:', `worker-${'a'.repeat(60)}-1`, '', null, undefined, ['worker-api-1'], 7]) {
    expect(() => buildWorkerCloseRemote(s)).toThrow(Error);
  }
});

test('CLOSE_CODES is the closed, frozen list and CLOSE_TIMEOUT_MS is 12 s', () => {
  expect(CLOSE_CODES).toEqual(['no-tmux', 'gone', 'not-mail', 'attached', 'shared', 'closed']);
  expect(Object.isFrozen(CLOSE_CODES)).toBe(true);
  expect(CLOSE_TIMEOUT_MS).toBe(12000);
});

test('parseWorkerCloseResult reads only the last exact WORKER-CLOSE line with a known code', () => {
  expect(parseWorkerCloseResult('WORKER-CLOSE: closed\n')).toBe('closed');
  expect(parseWorkerCloseResult('WORKER-CLOSE: shared\n')).toBe('shared');
  expect(parseWorkerCloseResult('noise\nWORKER-CLOSE: gone\nWORKER-CLOSE: attached\n')).toBe('attached');
  expect(parseWorkerCloseResult('WORKER-CLOSE: closed\nWORKER-CLOSE: rm\n')).toBe('closed');
  expect(parseWorkerCloseResult('WORKER-CLOSE: rm')).toBeNull();
  expect(parseWorkerCloseResult('WORKER-CLOSE: closed extra')).toBeNull();
  expect(parseWorkerCloseResult(' WORKER-CLOSE: closed')).toBeNull();
  expect(parseWorkerCloseResult('WORKER-CLOSE: closed\r\n')).toBeNull();
  expect(parseWorkerCloseResult('WORKER: started\n')).toBeNull();
  expect(parseWorkerCloseResult('WORKER-CLOSE: toString')).toBeNull();
  expect(parseWorkerCloseResult('')).toBeNull();
  expect(parseWorkerCloseResult(undefined)).toBeNull();
  expect(parseWorkerCloseResult(null)).toBeNull();
});

for (const scriptShell of SCRIPT_SHELLS) {
  test(`close script under ${scriptShell}: gone, not-mail, attached, closed`, async () => {
    const b = bench('bash');
    const close = (s) => b.run(scriptShell, buildWorkerCloseRemote(s));
    expect(close('worker-api-1')).toEqual({ code: 0, stdout: 'WORKER-CLOSE: gone\n' });

    benchSession(b, 'worker-api-9'); // made by hand: no option at all
    expect(close('worker-api-9')).toEqual({ code: 0, stdout: 'WORKER-CLOSE: not-mail\n' });
    benchSession(b, 'worker-api-2');
    markSession(b, 'worker-api-2', 'operator');
    expect(close('worker-api-2')).toEqual({ code: 0, stdout: 'WORKER-CLOSE: not-mail\n' });

    benchSession(b, 'worker-api-1');
    markSession(b, 'worker-api-1', 'mail');
    const client = await attachClient(b, 'worker-api-1');
    try {
      expect(close('worker-api-1')).toEqual({ code: 0, stdout: 'WORKER-CLOSE: attached\n' });
    } finally { client.kill('SIGKILL'); }
    expect(sessionsOf(b)).toContain('worker-api-1');
    await waitFor(() => b.tmux('display-message', '-p', '-t', '=worker-api-1:', '#{session_attached}').trim() === '0',
      { what: 'the client to detach' });

    expect(close('worker-api-1')).toEqual({ code: 0, stdout: 'WORKER-CLOSE: closed\n' });
    expect(sessionsOf(b).sort()).toEqual(['worker-api-2', 'worker-api-9']);
  });
}

test('closing worker-api-1 leaves worker-api-10 alone, whether or not worker-api-1 exists', () => {
  const b = bench('bash');
  benchSession(b, 'worker-api-10');
  markSession(b, 'worker-api-10', 'mail');
  // A bare target would prefix-match worker-api-10 here.
  expect(b.run('sh', buildWorkerCloseRemote('worker-api-1'))).toEqual({ code: 0, stdout: 'WORKER-CLOSE: gone\n' });
  benchSession(b, 'worker-api-1');
  markSession(b, 'worker-api-1', 'mail');
  expect(b.run('sh', buildWorkerCloseRemote('worker-api-1'))).toEqual({ code: 0, stdout: 'WORKER-CLOSE: closed\n' });
  expect(sessionsOf(b)).toEqual(['worker-api-10']);
  expect(originOf(b, 'worker-api-10')).toBe('mail');
});

test('an option the box cannot read is not-mail, and the session is kept', () => {
  const b = bench('bash');
  benchSession(b, 'worker-api-1');
  markSession(b, 'worker-api-1', 'mail');
  const r = b.run('sh', tmuxFailing(b, 'show-options') + buildWorkerCloseRemote('worker-api-1'));
  expect(r).toEqual({ code: 0, stdout: 'WORKER-CLOSE: not-mail\n' });
  expect(sessionsOf(b)).toEqual(['worker-api-1']);
});

test('an attached count the box cannot read is attached, and the session is kept', () => {
  const b = bench('bash');
  benchSession(b, 'worker-api-1');
  markSession(b, 'worker-api-1', 'mail');
  const r = b.run('sh', tmuxFailing(b, 'display-message') + buildWorkerCloseRemote('worker-api-1'));
  expect(r).toEqual({ code: 0, stdout: 'WORKER-CLOSE: attached\n' });
  expect(sessionsOf(b)).toEqual(['worker-api-1']);
});

// A window another session also holds (issue #46). An operator who wants a worker's windows in a
// session of their own makes a grouped session (`new-session -t`) or links one window
// (`link-window`). tmux then counts their client on THEIR session, so the worker's own
// `session_attached` stays 0, and kill-session on the worker ends only the worker's name: the
// window and the agent in it go on in the other session.
//
// Two reads, because tmux versions disagree (measured: 3.6 on this bench, 3.5a on a real box;
// format.c and session.c of 2.6, 3.0a, 3.5a, 3.6). `window_linked` up to 3.5a compares the
// window's link count with the size of the session's group, so inside a group it reads 0; 3.6
// reads 1 for any window more than one session holds. The group itself is `session_grouped`
// (every version) with `session_group_size` (2.9 and later).
const attachedTo = (b, session) => b.tmux('display-message', '-p', '-t', `=${session}:`, '#{session_attached}').trim();
// Each pane's process once: `list-panes -a` lists a shared pane under every session that holds it.
const panePids = (b) => [...new Set(b.tmux('list-panes', '-a', '-F', '#{pane_pid}').split('\n').filter(Boolean))].sort();
const SHARED = { code: 0, stdout: 'WORKER-CLOSE: shared\n' };
const CLOSED = { code: 0, stdout: 'WORKER-CLOSE: closed\n' };

test('tmux itself: a client on a grouped session is not counted on the worker, and killing the worker keeps its pane', async () => {
  const b = bench('bash');
  benchSession(b, 'worker-api-1');
  const [pid] = panePids(b);
  b.tmux('new-session', '-d', '-s', 'mine', '-t', '=worker-api-1');
  expect(b.tmux('list-windows', '-t', '=worker-api-1', '-F', '#{window_linked}')).toBe('1\n');
  const client = await attachClient(b, 'mine');
  try {
    expect(attachedTo(b, 'worker-api-1')).toBe('0');
    b.tmux('kill-session', '-t', '=worker-api-1');
    expect(sessionsOf(b)).toEqual(['mine']);
    expect(panePids(b)).toEqual([pid]);
  } finally { client.kill('SIGKILL'); }
});

for (const scriptShell of SCRIPT_SHELLS) {
  test(`close script under ${scriptShell}: a worker in a grouped session is shared, with a client there or not`, async () => {
    const b = bench('bash');
    const close = () => b.run(scriptShell, buildWorkerCloseRemote('worker-api-1'));
    benchSession(b, 'worker-api-1');
    markSession(b, 'worker-api-1', 'mail');
    const pids = panePids(b);
    b.tmux('new-session', '-d', '-s', 'mine', '-t', '=worker-api-1');

    const client = await attachClient(b, 'mine');
    try {
      // The worker's own count does not show the operator looking at its window.
      expect(attachedTo(b, 'worker-api-1')).toBe('0');
      expect(close()).toEqual(SHARED);
    } finally { client.kill('SIGKILL'); }
    await waitFor(() => attachedTo(b, 'mine') === '0', { what: 'the client to detach' });

    // Nobody anywhere now, and still not closed: the kill would not end the agent.
    expect(close()).toEqual(SHARED);
    expect(sessionsOf(b).sort()).toEqual(['mine', 'worker-api-1']);
    expect(panePids(b)).toEqual(pids);

    // The operator's session ends: the worker is its window's only holder again.
    b.tmux('kill-session', '-t', '=mine');
    expect(close()).toEqual(CLOSED);
    expect(sessionsOf(b)).toEqual([]);
  });
}

test('one window of the worker linked into another session is shared, until it is unlinked', () => {
  const b = bench('bash');
  const close = () => b.run('sh', buildWorkerCloseRemote('worker-api-1'));
  benchSession(b, 'worker-api-1');
  markSession(b, 'worker-api-1', 'mail');
  // The worker's second window, not its current one: every window counts.
  const second = b.tmux('new-window', '-d', '-P', '-F', '#{window_id}', '-t', '=worker-api-1:', 'sleep 600').trim();
  benchSession(b, 'mine');
  b.tmux('link-window', '-d', '-s', `=worker-api-1:${second}`, '-t', '=mine:9');
  expect(b.tmux('list-windows', '-t', '=worker-api-1', '-F', '#{window_linked}')).toBe('0\n1\n');

  expect(close()).toEqual(SHARED);
  expect(sessionsOf(b).sort()).toEqual(['mine', 'worker-api-1']);

  b.tmux('unlink-window', '-t', '=mine:9');
  expect(close()).toEqual(CLOSED);
  expect(sessionsOf(b)).toEqual(['mine']);
});

// The bench's tmux is 3.6, where the window listing alone would catch a group. These stand in for
// what older ones answer, so each read is shown to be needed.
test('tmux up to 3.5a (window_linked 0 inside a group): a grouped worker is still shared', () => {
  const b = bench('bash');
  benchSession(b, 'worker-api-1');
  markSession(b, 'worker-api-1', 'mail');
  b.tmux('new-session', '-d', '-s', 'mine', '-t', '=worker-api-1');
  const old = tmuxAnswering(b, 'old-linked', 'window_linked', 'echo 0; exit 0');
  for (const shell of SCRIPT_SHELLS) {
    expect(b.run(shell, old + buildWorkerCloseRemote('worker-api-1'))).toEqual(SHARED);
  }
  expect(sessionsOf(b).sort()).toEqual(['mine', 'worker-api-1']);
  // Alone again (the group stays, with one session in it): closed, with that same tmux.
  b.tmux('kill-session', '-t', '=mine');
  expect(b.tmux('display-message', '-p', '-t', '=worker-api-1:', '#{session_grouped}:#{session_group_size}')).toBe('1:1\n');
  expect(b.run('sh', old + buildWorkerCloseRemote('worker-api-1'))).toEqual(CLOSED);
});

test('a group the box cannot read, or cannot size (tmux before 2.9), is shared, and the session is kept', () => {
  const b = bench('bash');
  benchSession(b, 'worker-api-1');
  markSession(b, 'worker-api-1', 'mail');
  const unreadable = tmuxAnswering(b, 'no-group', 'session_grouped', 'exit 1');
  const unsized = tmuxAnswering(b, 'no-size', 'session_grouped', "echo '1:'; exit 0");
  const odd = tmuxAnswering(b, 'odd-group', 'session_grouped', "echo '0:2'; exit 0");
  for (const shell of SCRIPT_SHELLS) {
    for (const prefix of [unreadable, unsized, odd]) {
      expect(b.run(shell, prefix + buildWorkerCloseRemote('worker-api-1'))).toEqual(SHARED);
    }
  }
  expect(sessionsOf(b)).toEqual(['worker-api-1']);
});

test('a window listing the box cannot read is shared, and the session is kept', () => {
  const b = bench('bash');
  benchSession(b, 'worker-api-1');
  markSession(b, 'worker-api-1', 'mail');
  const failingList = tmuxFailing(b, 'list-windows');
  for (const shell of SCRIPT_SHELLS) {
    expect(b.run(shell, failingList + buildWorkerCloseRemote('worker-api-1'))).toEqual(SHARED);
  }
  expect(sessionsOf(b)).toEqual(['worker-api-1']);
});

test('a failed kill exits non-zero with no WORKER-CLOSE line', () => {
  const b = bench('bash');
  benchSession(b, 'worker-api-1');
  markSession(b, 'worker-api-1', 'mail');
  const failingKill = tmuxFailing(b, 'kill-session');
  for (const shell of SCRIPT_SHELLS) {
    const r = b.run(shell, failingKill + buildWorkerCloseRemote('worker-api-1'));
    expect(r.code).not.toBe(0);
    expect(r.stdout).toBe('');
    expect(parseWorkerCloseResult(r.stdout)).toBeNull();
  }
  expect(sessionsOf(b)).toEqual(['worker-api-1']);
});

test('the built script carries the launch line verbatim and a no-tmux branch', () => {
  const remote = buildWorkerStartRemote({ session: SESSION, dir: '/opt/billing-api' });
  expect(remote).toContain(
    `new-session -d -s '${SESSION}' -c '/opt/billing-api' 'exec "$SHELL" -ic '\\''exec claude'\\'''`,
  );
  expect(remote).toContain("echo 'WORKER: no-tmux'");
  expect(remote.split('\n')[0]).toBe('set -eu');
});

test('WORKER_CODES is the closed, frozen list', () => {
  expect(WORKER_CODES).toEqual(['started', 'exists', 'no-tmux', 'no-dir', 'no-agent-binary']);
  expect(Object.isFrozen(WORKER_CODES)).toBe(true);
});

test('parseWorkerResult reads only the last exact WORKER line with a known code', () => {
  expect(parseWorkerResult('noise\nWORKER: started\n')).toBe('started');
  expect(parseWorkerResult('WORKER: started extra')).toBeNull();
  expect(parseWorkerResult('WORKER: rm -rf')).toBeNull();
  expect(parseWorkerResult('')).toBeNull();
  expect(parseWorkerResult('WORKER: exists\nWORKER: started\n')).toBe('started');
  expect(parseWorkerResult('WORKER: started\nWORKER: no-dir')).toBe('no-dir');
  expect(parseWorkerResult('WORKER: no-tmux\n')).toBe('no-tmux');
  // The last valid line wins over a later invalid one, and nothing is trimmed into a match.
  expect(parseWorkerResult('WORKER: started\nWORKER: bogus\n')).toBe('started');
  expect(parseWorkerResult(' WORKER: started')).toBeNull();
  expect(parseWorkerResult('WORKER: started\r\n')).toBeNull();
  expect(parseWorkerResult('WORKER: toString')).toBeNull();
  expect(parseWorkerResult(undefined)).toBeNull();
  expect(parseWorkerResult(null)).toBeNull();
});
