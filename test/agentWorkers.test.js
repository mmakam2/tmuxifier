import { test, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createWorkerBench } from './helpers/workerBench.js';
import { createAgentWorkerStore } from '../src/server/agentWorkerStore.js';
import { createAgentWorkers, START_ANSWER_MS, START_SETTLE_MS, START_TIMEOUT_MS } from '../src/server/agentWorkers.js';

// The starter (design section 5.2) over the real start script: `execCommand` runs each remote
// through the worker bench (test/helpers/workerBench.js: a private tmux server on its own -L
// socket under a private TMUX_TMPDIR and HOME), under `sh` as a box's login shell would, and
// the settings come from a real store in a temp dir. Only the box's listing (`sessionsOf`)
// and the setup gate are plain functions, because they are what a test has to hold still.

const BOX = { id: 'b1', host: 'box.example.com' };

let bench;
let dataDir;
let store;
let calls;

beforeEach(() => {
  bench = createWorkerBench({ defaultShell: 'bash' });
  dataDir = mkdtempSync(path.join(tmpdir(), 'agent-workers-'));
  store = createAgentWorkerStore({ dataDir });
  calls = [];
});

afterEach(async () => {
  await bench.cleanup();
  rmSync(dataDir, { recursive: true, force: true });
});

function projectDir(name) {
  const dir = path.join(bench.home, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

// The production result shape is { code, stdout, stderr }; the bench returns { code, stdout }.
const benchExec = async (box, remote, opts) => {
  calls.push({ box: box.id, opts });
  const r = bench.run('sh', remote);
  return { code: r.code, stdout: r.stdout, stderr: '' };
};

function starter(overrides = {}) {
  return createAgentWorkers({
    execCommand: benchExec,
    workerStore: store,
    setupRunning: () => false,
    sessionsOf: () => [],
    ...overrides,
  });
}

async function saveDefault(extra = {}) {
  await store.set(BOX.id, {
    projects: [{ name: 'api', dir: projectDir('api') }, { name: 'web', dir: projectDir('web') }],
    ...extra,
  });
}

const hasSession = (name) => {
  try { bench.tmux('has-session', '-t', `=${name}`); return true; } catch { return false; }
};

test('no project name starts the first project, with the 12 s script timeout', async () => {
  await saveDefault();
  const r = await starter().start(BOX);
  expect(r).toEqual({ ok: true, session: 'worker-api-1', project: 'api', trust: null });
  expect(hasSession('worker-api-1')).toBe(true);
  expect(calls).toEqual([{ box: 'b1', opts: { timeoutMs: 12000 } }]);
});

test('a named project starts that project', async () => {
  await saveDefault();
  const r = await starter().start(BOX, { project: 'web' });
  expect(r).toMatchObject({ ok: true, session: 'worker-web-1', project: 'web' });
  expect(hasSession('worker-web-1')).toBe(true);
});

test('a model and an effort reach the agent it starts; a word outside the lists starts nothing', async () => {
  await saveDefault();
  const r = await starter().start(BOX, { model: 'haiku', effort: 'low' });
  expect(r).toMatchObject({ ok: true, session: 'worker-api-1' });
  await expect.poll(() => bench.standInLog('worker-api-1')).toMatch(/ args=--model haiku --effort low$/);
  expect(await starter().start(BOX, { model: 'fable' })).toEqual({ ok: false, code: 'start-failed' });
  expect(hasSession('worker-api-2')).toBe(false);
});

test('a project with trust on reports the trust result', async () => {
  await store.set(BOX.id, { projects: [{ name: 'api', dir: projectDir('api'), trust: true }] });
  const r = await starter().start(BOX);
  expect(r).toEqual({ ok: true, session: 'worker-api-1', project: 'api', trust: 'written' });
});

test('an unknown project is no-project and nothing is executed', async () => {
  await saveDefault();
  expect(await starter().start(BOX, { project: 'nope' })).toEqual({ ok: false, code: 'no-project' });
  expect(calls).toHaveLength(0);
});

test('a box with no record is no-project and nothing is executed', async () => {
  expect(await starter().start(BOX)).toEqual({ ok: false, code: 'no-project' });
  expect(calls).toHaveLength(0);
});

test('a running setup job is setup-running and nothing is executed', async () => {
  await saveDefault();
  const seen = [];
  const r = await starter({ setupRunning: (id) => { seen.push(id); return true; } }).start(BOX);
  expect(r).toEqual({ ok: false, code: 'setup-running' });
  expect(seen).toEqual(['b1']);
  expect(calls).toHaveLength(0);
});

test('a box that is not reachable is unreachable and nothing is executed', async () => {
  await saveDefault();
  const r = await starter({ sessionsOf: () => null }).start(BOX);
  expect(r).toEqual({ ok: false, code: 'unreachable' });
  expect(calls).toHaveLength(0);
});

test('a mode outside the closed list is bad-mode, checked before anything else', async () => {
  await saveDefault();
  const r = await starter({ setupRunning: () => true, sessionsOf: () => null }).start(BOX, { mode: 'headless' });
  expect(r).toEqual({ ok: false, code: 'bad-mode' });
  expect(calls).toHaveLength(0);
});

test('checks run in order: setup before reachable before project', async () => {
  // No record (no-project), not reachable, setup running: setup wins.
  expect(await starter({ setupRunning: () => true, sessionsOf: () => null }).start(BOX)).toEqual({ ok: false, code: 'setup-running' });
  expect(await starter({ sessionsOf: () => null }).start(BOX)).toEqual({ ok: false, code: 'unreachable' });
});

// With no pane listing (`panesOf` not given, as here, or null) the session rows' active panes count.
test('max running workers is worker-cap; leftover shells do not count and keep their numbers', async () => {
  await saveDefault({ max: 2 });
  const two = (paneCmd) => [
    { name: 'worker-api-1', paneCmd },
    { name: 'worker-api-2', paneCmd },
  ];
  expect(await starter({ sessionsOf: () => two('claude') }).start(BOX)).toEqual({ ok: false, code: 'worker-cap' });
  expect(calls).toHaveLength(0);

  const r = await starter({ sessionsOf: () => two('zsh') }).start(BOX);
  expect(r).toMatchObject({ ok: true, session: 'worker-api-3' });
});

test('the running count reads the pane rows: any pane of a worker session running claude counts it once', async () => {
  await saveDefault({ max: 2 });
  // The session rows show each worker's active pane, a shell; the pane rows show what runs behind it.
  const sessions = [{ name: 'worker-api-1', paneCmd: 'zsh' }, { name: 'worker-api-2', paneCmd: 'zsh' }];
  const pane = (session, id, cmd, active) => ({ session, windowId: '@1', pane: id, index: 0, active, zoomed: false, cmd });
  const both = [
    pane('worker-api-1', '%1', 'zsh', true), pane('worker-api-1', '%2', 'claude', false), pane('worker-api-1', '%3', 'claude', false),
    pane('worker-api-2', '%4', 'zsh', true), pane('worker-api-2', '%5', 'claude', false),
  ];
  expect(await starter({ sessionsOf: () => sessions, panesOf: () => both }).start(BOX)).toEqual({ ok: false, code: 'worker-cap' });
  expect(calls).toHaveLength(0);
  // One worker left on claude: room for one more, and the names come from the session rows.
  const one = both.filter((p) => p.session === 'worker-api-1');
  expect(await starter({ sessionsOf: () => sessions, panesOf: () => [...one, pane('worker-api-2', '%4', 'zsh', true)] }).start(BOX))
    .toMatchObject({ ok: true, session: 'worker-api-3' });
  // A pane listing that is not known falls back to the session rows: both shells, nothing running.
  expect(await starter({ sessionsOf: () => [...sessions, { name: 'worker-api-3', paneCmd: 'zsh' }], panesOf: () => null }).start(BOX))
    .toMatchObject({ ok: true, session: 'worker-api-4' });
});

test('Review Focus 2: two starts made together get two names, one script each', async () => {
  await saveDefault();
  const workers = starter({ sessionsOf: () => [] });
  const [a, b] = await Promise.all([workers.start(BOX), workers.start(BOX)]);
  expect(a).toMatchObject({ ok: true, session: 'worker-api-1' });
  expect(b).toMatchObject({ ok: true, session: 'worker-api-2' });
  expect(hasSession('worker-api-1')).toBe(true);
  expect(hasSession('worker-api-2')).toBe(true);
  // The second took the next name from the first's start, not from a lost race (`exists`).
  expect(calls).toHaveLength(2);
});

test('a just-started worker counts against the cap before the listing shows it', async () => {
  await saveDefault({ max: 1 });
  const workers = starter({ sessionsOf: () => [] });
  expect(await workers.start(BOX)).toMatchObject({ ok: true, session: 'worker-api-1' });
  expect(await workers.start(BOX)).toEqual({ ok: false, code: 'worker-cap' });
  expect(calls).toHaveLength(1);
});

test('a just-started name is not counted twice once the listing shows it', async () => {
  await saveDefault({ max: 2 });
  let listing = [];
  const workers = starter({ sessionsOf: () => listing });
  expect(await workers.start(BOX)).toMatchObject({ ok: true, session: 'worker-api-1' });
  listing = [{ name: 'worker-api-1', paneCmd: 'claude' }];
  expect(await workers.start(BOX)).toMatchObject({ ok: true, session: 'worker-api-2' });
});

test('after 60 s a start no longer counts on its own; an existing name is retried with the next', async () => {
  await saveDefault({ max: 1 });
  let t = 1_000_000;
  const workers = starter({ sessionsOf: () => [], now: () => t });
  expect(await workers.start(BOX)).toMatchObject({ ok: true, session: 'worker-api-1' });
  t += 61_000;
  // The listing still shows nothing, so worker-api-1 is tried, the script reports `exists`,
  // and the one retry takes worker-api-2.
  expect(await workers.start(BOX)).toMatchObject({ ok: true, session: 'worker-api-2' });
  expect(calls).toHaveLength(3);
});

// The listing clock (statusPoller.listingSeq): how many status reads of the box have been
// applied. Two applied after a start mean the listing was read after the session existed, so
// the listing, not the starter's memory, says what runs.
function listingClock(start = 7) {
  let n = start;
  return { listingSeq: () => n, advance: (k) => { n += k; } };
}

test('START_SETTLE_MS is 15 s', () => {
  expect(START_SETTLE_MS).toBe(15000);
});

test('with a listing clock, a start still counts while the listing has not been read twice since', async () => {
  await saveDefault({ max: 1 });
  const clock = listingClock();
  const workers = starter({ sessionsOf: () => [], listingSeq: clock.listingSeq });
  expect(await workers.start(BOX)).toMatchObject({ ok: true, session: 'worker-api-1' });
  expect(await workers.start(BOX)).toEqual({ ok: false, code: 'worker-cap' });
  clock.advance(1);
  expect(await workers.start(BOX)).toEqual({ ok: false, code: 'worker-cap' });
  expect(calls).toHaveLength(1);
});

test('two reads after a start, a name the listing does not show is forgotten: the next start reuses it', async () => {
  await saveDefault({ max: 1 });
  const clock = listingClock();
  const workers = starter({ sessionsOf: () => [], listingSeq: clock.listingSeq });
  expect(await workers.start(BOX)).toMatchObject({ ok: true, session: 'worker-api-1' });
  bench.tmux('kill-session', '-t', '=worker-api-1');
  clock.advance(2);
  expect(await workers.start(BOX)).toMatchObject({ ok: true, session: 'worker-api-1' });
  expect(hasSession('worker-api-1')).toBe(true);
  expect(calls).toHaveLength(2);
});

test('two reads after a start, a listed name whose pane runs claude counts against the cap', async () => {
  await saveDefault({ max: 1 });
  const clock = listingClock();
  let listing = [];
  const workers = starter({ sessionsOf: () => listing, listingSeq: clock.listingSeq });
  expect(await workers.start(BOX)).toMatchObject({ ok: true, session: 'worker-api-1' });
  listing = [{ name: 'worker-api-1', paneCmd: 'claude' }];
  clock.advance(2);
  expect(await workers.start(BOX)).toEqual({ ok: false, code: 'worker-cap' });
  expect(calls).toHaveLength(1);
});

test('two reads after a start, a listed name still at its shell counts for 15 s, then only as a taken name', async () => {
  await saveDefault({ max: 1 });
  const clock = listingClock();
  let t = 1_000_000;
  let listing = [];
  const workers = starter({ sessionsOf: () => listing, listingSeq: clock.listingSeq, now: () => t });
  expect(await workers.start(BOX)).toMatchObject({ ok: true, session: 'worker-api-1' });
  listing = [{ name: 'worker-api-1', paneCmd: 'zsh' }];
  clock.advance(2);
  t += 5_000;
  expect(await workers.start(BOX)).toEqual({ ok: false, code: 'worker-cap' });
  t += 15_000;
  // The shell is a leftover (design 5.8): it keeps its number and does not use up the cap.
  expect(await workers.start(BOX)).toMatchObject({ ok: true, session: 'worker-api-2' });
  expect(calls).toHaveLength(2);
});

test('the clock is read with the listing: a read applied while the start runs does not vouch for the older listing', async () => {
  await saveDefault({ max: 1 });
  const clock = listingClock();
  let readLands = false;
  // A status read applied while the start awaits the store, after it took the listing.
  const workerStore = { get: async (id) => { if (readLands) clock.advance(1); return store.get(id); } };
  const workers = starter({ workerStore, sessionsOf: () => [], listingSeq: clock.listingSeq });
  expect(await workers.start(BOX)).toMatchObject({ ok: true, session: 'worker-api-1' });
  clock.advance(1);
  readLands = true;
  expect(await workers.start(BOX)).toEqual({ ok: false, code: 'worker-cap' });
  expect(calls).toHaveLength(1);
});

test('a second exists is start-failed', async () => {
  await saveDefault();
  const dir = path.join(bench.home, 'api');
  bench.tmux('new-session', '-d', '-s', 'worker-api-1', '-c', dir, 'sleep 600');
  bench.tmux('new-session', '-d', '-s', 'worker-api-2', '-c', dir, 'sleep 600');
  expect(await starter().start(BOX)).toEqual({ ok: false, code: 'start-failed' });
  expect(calls).toHaveLength(2);
  expect(hasSession('worker-api-3')).toBe(false);
});

test('a project whose directory is missing on the box is no-dir', async () => {
  await store.set(BOX.id, { projects: [{ name: 'api', dir: path.join(bench.home, 'gone') }] });
  expect(await starter().start(BOX)).toEqual({ ok: false, code: 'no-dir' });
});

test('a box without the agent is no-agent-binary', async () => {
  await saveDefault();
  rmSync(path.join(bench.home, '.local', 'bin', 'claude'));
  expect(await starter().start(BOX)).toEqual({ ok: false, code: 'no-agent-binary' });
});

test('a non-zero exit, an unparseable result, a failed transport or store are start-failed', async () => {
  await saveDefault();
  const exec = (res) => starter({ execCommand: async () => res });
  expect(await exec({ code: 1, stdout: '', stderr: 'duplicate session' }).start(BOX)).toEqual({ ok: false, code: 'start-failed' });
  // A `started` line on a failed exit is still a failure.
  expect(await exec({ code: 255, stdout: 'WORKER: started\n', stderr: '' }).start(BOX)).toEqual({ ok: false, code: 'start-failed' });
  expect(await exec({ code: 0, stdout: 'WORKER: started-ish\n', stderr: '' }).start(BOX)).toEqual({ ok: false, code: 'start-failed' });
  expect(await starter({ execCommand: async () => { throw new Error('ssh died'); } }).start(BOX)).toEqual({ ok: false, code: 'start-failed' });
  const brokenStore = { get: async () => { throw new Error('disk'); } };
  expect(await starter({ workerStore: brokenStore }).start(BOX)).toEqual({ ok: false, code: 'start-failed' });
});

test('a failed start does not hold the box: the next start runs', async () => {
  await saveDefault();
  let fail = true;
  const workers = starter({
    execCommand: async (box, remote, opts) => {
      if (fail) { fail = false; throw new Error('ssh died'); }
      return benchExec(box, remote, opts);
    },
  });
  const [a, b] = await Promise.all([workers.start(BOX), workers.start(BOX)]);
  expect(a).toEqual({ ok: false, code: 'start-failed' });
  expect(b).toMatchObject({ ok: true, session: 'worker-api-1' });
});

test('starts on different boxes do not wait for each other', async () => {
  await saveDefault();
  await store.set('b2', { projects: [{ name: 'api', dir: projectDir('api') }] });
  let release;
  const gate = new Promise((r) => { release = r; });
  const order = [];
  const workers = starter({
    execCommand: async (box, remote, opts) => {
      if (box.id === 'b1') await gate;
      order.push(box.id);
      return { code: 0, stdout: 'WORKER: started\n', stderr: '' };
    },
  });
  const first = workers.start(BOX);
  const second = await workers.start({ id: 'b2', host: 'box2.example.com' });
  expect(second).toMatchObject({ ok: true, session: 'worker-api-1' });
  release();
  expect(await first).toMatchObject({ ok: true, session: 'worker-api-1' });
  expect(order).toEqual(['b2', 'b1']);
});

// The origin mark and the close (design 8.2 and 8.4).

const originOf = (name) => bench.tmux('show-options', '-t', `=${name}:`, '-qv', '@tmuxifier-worker').trim();
const handMade = (name, origin) => {
  bench.tmux('new-session', '-d', '-s', name, 'sleep 600');
  if (origin) bench.tmux('set-option', '-t', `=${name}:`, '@tmuxifier-worker', origin);
};

async function waitUntil(fn, what) {
  const end = Date.now() + 5000;
  for (;;) {
    let v;
    try { v = fn(); } catch { v = false; }
    if (v) return;
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

// A real client on the bench's private server: control mode, stdin held open by the test.
async function attachClient(name) {
  const wrapper = path.join(bench.env.PATH.split(':')[0], 'tmux');
  const child = spawn(wrapper, ['-C', 'attach', '-t', `=${name}`], { env: bench.env, stdio: ['pipe', 'ignore', 'ignore'] });
  try {
    await waitUntil(() => bench.tmux('display-message', '-p', '-t', `=${name}:`, '#{session_attached}').trim() === '1', `a client on ${name}`);
  } catch (e) { child.kill('SIGKILL'); throw e; }
  return child;
}

test('marks a started worker with its origin', async () => {
  await saveDefault();
  const workers = starter();
  expect(await workers.start(BOX, { origin: 'mail' })).toMatchObject({ ok: true, session: 'worker-api-1' });
  expect(originOf('worker-api-1')).toBe('mail');
  expect(await workers.start(BOX)).toMatchObject({ ok: true, session: 'worker-api-2' });
  expect(originOf('worker-api-2')).toBe('operator');
  expect(await workers.start(BOX, { origin: 'operator' })).toMatchObject({ ok: true, session: 'worker-api-3' });
  expect(originOf('worker-api-3')).toBe('operator');
});

test('an origin outside the closed list is start-failed and nothing is executed', async () => {
  await saveDefault();
  for (const origin of ['lead', 'toString', null]) {
    expect(await starter().start(BOX, { origin })).toEqual({ ok: false, code: 'start-failed' });
  }
  expect(calls).toHaveLength(0);
});

test('close answers gone, not-mail, attached, closed', async () => {
  const workers = starter();
  expect(await workers.close(BOX, 'worker-api-1')).toEqual({ ok: false, code: 'gone' });

  handMade('worker-api-2', 'operator');
  expect(await workers.close(BOX, 'worker-api-2')).toEqual({ ok: false, code: 'not-mail' });
  expect(hasSession('worker-api-2')).toBe(true);

  handMade('worker-api-9'); // no option at all, as a worker started before this version
  expect(await workers.close(BOX, 'worker-api-9')).toEqual({ ok: false, code: 'not-mail' });
  expect(hasSession('worker-api-9')).toBe(true);

  handMade('worker-api-1', 'mail');
  const client = await attachClient('worker-api-1');
  try {
    expect(await workers.close(BOX, 'worker-api-1')).toEqual({ ok: false, code: 'attached' });
  } finally { client.kill('SIGKILL'); }
  expect(hasSession('worker-api-1')).toBe(true);
  await waitUntil(() => bench.tmux('display-message', '-p', '-t', '=worker-api-1:', '#{session_attached}').trim() === '0', 'the client to go');

  expect(await workers.close(BOX, 'worker-api-1')).toEqual({ ok: true });
  expect(hasSession('worker-api-1')).toBe(false);
  expect(calls).toHaveLength(5);
  expect(calls.every((c) => c.box === 'b1' && c.opts.timeoutMs === 12000)).toBe(true);
});

test('a worker the starter started by mail is closed by the same starter', async () => {
  await saveDefault();
  const workers = starter();
  expect(await workers.start(BOX, { origin: 'mail' })).toMatchObject({ ok: true, session: 'worker-api-1' });
  expect(await workers.close(BOX, 'worker-api-1')).toEqual({ ok: true });
  expect(hasSession('worker-api-1')).toBe(false);
});

test('closing worker-api-1 leaves worker-api-10 alone', async () => {
  handMade('worker-api-10', 'mail');
  const workers = starter();
  expect(await workers.close(BOX, 'worker-api-1')).toEqual({ ok: false, code: 'gone' });
  expect(hasSession('worker-api-10')).toBe(true);
  handMade('worker-api-1', 'mail');
  expect(await workers.close(BOX, 'worker-api-1')).toEqual({ ok: true });
  expect(hasSession('worker-api-1')).toBe(false);
  expect(hasSession('worker-api-10')).toBe(true);
});

test('close refuses while setup runs and never reaches the box', async () => {
  handMade('worker-api-1', 'mail');
  const seen = [];
  const r = await starter({ setupRunning: (id) => { seen.push(id); return true; } }).close(BOX, 'worker-api-1');
  expect(r).toEqual({ ok: false, code: 'setup-running' });
  expect(seen).toEqual(['b1']);
  expect(calls).toHaveLength(0);
  expect(hasSession('worker-api-1')).toBe(true);
});

test('close refuses a name that is not a worker session, before anything else', async () => {
  const seen = [];
  const workers = starter({ setupRunning: (id) => { seen.push(id); return true; } });
  for (const s of ['web', 'worker-api-1; rm -rf ~', "worker-api-1'", 'worker-api-0', '=worker-api-1', '', null, undefined, ['worker-api-1']]) {
    expect(await workers.close(BOX, s)).toEqual({ ok: false, code: 'bad-session' });
  }
  expect(seen).toEqual([]);
  expect(calls).toHaveLength(0);
});

test('a non-zero exit, an unparseable result, a failed transport or a timeout are close-failed', async () => {
  const exec = (res) => starter({ execCommand: async () => res }).close(BOX, 'worker-api-1');
  expect(await exec({ code: 1, stdout: '', stderr: '' })).toEqual({ ok: false, code: 'close-failed' });
  // A `closed` line on a failed exit is still a failure; so is a timed-out run (no exit code).
  expect(await exec({ code: 255, stdout: 'WORKER-CLOSE: closed\n', stderr: '' })).toEqual({ ok: false, code: 'close-failed' });
  expect(await exec({ code: null, stdout: 'WORKER-CLOSE: closed\n', stderr: '' })).toEqual({ ok: false, code: 'close-failed' });
  expect(await exec({ code: 0, stdout: 'WORKER-CLOSE: rm\n', stderr: '' })).toEqual({ ok: false, code: 'close-failed' });
  expect(await exec({ code: 0, stdout: 'WORKER: started\n', stderr: '' })).toEqual({ ok: false, code: 'close-failed' });
  expect(await exec(null)).toEqual({ ok: false, code: 'close-failed' });
  expect(await starter({ execCommand: async () => { throw new Error('ssh died'); } }).close(BOX, 'worker-api-1'))
    .toEqual({ ok: false, code: 'close-failed' });
  expect(await starter({ setupRunning: () => { throw new Error('store'); } }).close(BOX, 'worker-api-1'))
    .toEqual({ ok: false, code: 'close-failed' });
  expect(await starter().close(null, 'worker-api-1')).toEqual({ ok: false, code: 'close-failed' });
});

// Starts and closes of one box share one chain, and a close never waits on it (issues #45, #49).

// An execCommand over the bench that records each script's begin and end, and holds the kind in
// `held` ('start' or 'close') until `release()`.
function gated(held) {
  let release;
  const gate = new Promise((r) => { release = r; });
  const order = [];
  const execCommand = async (box, remote, opts) => {
    const kind = remote.includes('WORKER-CLOSE:') ? 'close' : 'start';
    order.push(`${kind}:begin`);
    if (kind === held) await gate;
    const r = await benchExec(box, remote, opts);
    order.push(`${kind}:end`);
    return r;
  };
  return { execCommand, order, release };
}
const tick = () => new Promise((r) => setTimeout(r, 100));

test('a start waits for a close that is running', async () => {
  await saveDefault();
  const g = gated('close');
  const workers = starter({ execCommand: g.execCommand });
  handMade('worker-api-7', 'mail');
  const closed = workers.close(BOX, 'worker-api-7');
  const started = workers.start(BOX);
  await tick();
  expect(g.order).toEqual(['close:begin']);
  g.release();
  expect(await closed).toEqual({ ok: true });
  expect(await started).toMatchObject({ ok: true, session: 'worker-api-1' });
  expect(g.order).toEqual(['close:begin', 'close:end', 'start:begin', 'start:end']);
});

test('a close asked while a start runs is busy at once: nothing reaches the box for it', async () => {
  await saveDefault();
  const g = gated('start');
  const workers = starter({ execCommand: g.execCommand });
  handMade('worker-api-7', 'mail');
  const started = workers.start(BOX);
  await tick();
  expect(await workers.close(BOX, 'worker-api-7')).toEqual({ ok: false, code: 'busy' });
  expect(g.order).toEqual(['start:begin']);
  g.release();
  expect(await started).toMatchObject({ ok: true, session: 'worker-api-1' });
  expect(g.order).toEqual(['start:begin', 'start:end']);
  expect(hasSession('worker-api-7')).toBe(true);
  // with nothing under way the same close runs
  expect(await workers.close(BOX, 'worker-api-7')).toEqual({ ok: true });
  expect(hasSession('worker-api-7')).toBe(false);
});

// Issue #49: the name a close was asked for is handed out again by a start that was ahead of it.
test('a close asked while a start is queued never closes the worker that start then puts under its name', async () => {
  await saveDefault();
  const g = gated('start');
  const workers = starter({ execCommand: g.execCommand });
  const first = workers.start(BOX, { project: 'web' });
  const second = workers.start(BOX, { origin: 'mail' });
  await tick();
  // asked for the earlier holder of worker-api-1, which has just ended
  expect(await workers.close(BOX, 'worker-api-1')).toEqual({ ok: false, code: 'busy' });
  g.release();
  expect(await first).toMatchObject({ ok: true, session: 'worker-web-1' });
  expect(await second).toMatchObject({ ok: true, session: 'worker-api-1' });
  expect(hasSession('worker-api-1')).toBe(true);
  expect(g.order.filter((o) => o.startsWith('close'))).toEqual([]);
});

test('a close asked while another close runs is busy', async () => {
  const g = gated('close');
  const workers = starter({ execCommand: g.execCommand });
  handMade('worker-api-1', 'mail');
  handMade('worker-api-2', 'mail');
  const one = workers.close(BOX, 'worker-api-1');
  await tick();
  expect(await workers.close(BOX, 'worker-api-2')).toEqual({ ok: false, code: 'busy' });
  g.release();
  expect(await one).toEqual({ ok: true });
  expect(hasSession('worker-api-2')).toBe(true);
});

test('a busy box does not hide a bad name, and another box is not busy', async () => {
  await saveDefault();
  const g = gated('start');
  const workers = starter({ execCommand: g.execCommand });
  const started = workers.start(BOX);
  await tick();
  expect(await workers.close(BOX, 'web')).toEqual({ ok: false, code: 'bad-session' });
  expect(await workers.close({ id: 'b2', host: 'box2.example.com' }, 'worker-api-1')).toEqual({ ok: false, code: 'gone' });
  g.release();
  await started;
});

// A lead's `tmx send` waits 30 s for its answer. A start that could not answer inside that time
// starts nothing (issue #45): the clock here is the test's, and each script takes what it adds.
test('START_ANSWER_MS is 26 s: two script runs fit in it, and it is inside the 30 s tmx waits for a send', () => {
  expect(START_ANSWER_MS).toBe(26000);
  expect(START_ANSWER_MS).toBeGreaterThanOrEqual(2 * START_TIMEOUT_MS);
  const tmx = readFileSync(new URL('../src/server/assets/tmuxifier-mail.sh', import.meta.url), 'utf8');
  expect(tmx).toContain('request POST /v1/threads 30 "$@"');
});

function clocked(take) {
  const c = { t: 1_000_000, ran: [] };
  c.now = () => c.t;
  c.execCommand = async (box, remote, opts) => {
    const kind = remote.includes('WORKER-CLOSE:') ? 'close' : 'start';
    c.ran.push(kind);
    c.t += take(kind, c.ran.length);
    return benchExec(box, remote, opts);
  };
  return c;
}

test('a start whose turn comes within 14 s of being asked runs', async () => {
  await saveDefault();
  const c = clocked((kind) => (kind === 'close' ? 14000 : 1000));
  const workers = starter({ execCommand: c.execCommand, now: c.now });
  const closed = workers.close(BOX, 'worker-api-9');
  const started = workers.start(BOX);
  expect(await closed).toEqual({ ok: false, code: 'gone' });
  expect(await started).toMatchObject({ ok: true, session: 'worker-api-1' });
  expect(c.ran).toEqual(['close', 'start']);
});

test('a start whose turn comes later than that is busy: no script runs and nothing is started', async () => {
  await saveDefault();
  const c = clocked((kind) => (kind === 'close' ? 14001 : 1000));
  const reported = [];
  const workers = starter({ execCommand: c.execCommand, now: c.now, onStarted: (...a) => reported.push(a) });
  const closed = workers.close(BOX, 'worker-api-9');
  const started = workers.start(BOX);
  await closed;
  expect(await started).toEqual({ ok: false, code: 'busy' });
  expect(c.ran).toEqual(['close']);
  expect(hasSession('worker-api-1')).toBe(false);
  expect(reported).toEqual([]);
  // nothing is held against the box: the next start, asked now, runs
  expect(await workers.start(BOX)).toMatchObject({ ok: true, session: 'worker-api-1' });
});

test('starts queued behind slow starts: each is judged from when it was asked', async () => {
  await saveDefault();
  const c = clocked(() => 8000);
  const workers = starter({ execCommand: c.execCommand, now: c.now });
  const [a, b, d] = await Promise.all([workers.start(BOX), workers.start(BOX), workers.start(BOX)]);
  expect(a).toMatchObject({ ok: true, session: 'worker-api-1' });
  expect(b).toMatchObject({ ok: true, session: 'worker-api-2' }); // waited 8 s
  expect(d).toEqual({ ok: false, code: 'busy' }); // waited 16 s
  expect(c.ran).toEqual(['start', 'start']);
});

test('after an exists answer the second run is not begun when it could no longer end in time', async () => {
  await saveDefault();
  handMade('worker-api-1'); // a session the listing does not show
  const c = clocked((kind) => (kind === 'close' ? 5000 : 10000));
  const workers = starter({ execCommand: c.execCommand, now: c.now });
  const closed = workers.close(BOX, 'worker-api-9');
  const started = workers.start(BOX);
  await closed;
  // 5 s waiting and 10 s for the run that answered `exists`: 15 s, past 14
  expect(await started).toEqual({ ok: false, code: 'busy' });
  expect(c.ran).toEqual(['close', 'start']);
  expect(hasSession('worker-api-2')).toBe(false);
});

test('with no wait the retry after exists still runs, as before', async () => {
  await saveDefault();
  handMade('worker-api-1');
  const c = clocked(() => 12000);
  const workers = starter({ execCommand: c.execCommand, now: c.now });
  expect(await workers.start(BOX)).toMatchObject({ ok: true, session: 'worker-api-2' });
  expect(c.ran).toEqual(['start', 'start']);
});

test('a failed close does not hold the box: the next start runs', async () => {
  await saveDefault();
  const workers = starter({
    execCommand: async (box, remote, opts) => {
      if (remote.includes('WORKER-CLOSE:')) throw new Error('ssh died');
      return benchExec(box, remote, opts);
    },
  });
  const [a, b] = await Promise.all([workers.close(BOX, 'worker-api-1'), workers.start(BOX)]);
  expect(a).toEqual({ ok: false, code: 'close-failed' });
  expect(b).toMatchObject({ ok: true, session: 'worker-api-1' });
});

// mailNames: a worker name an open mail thread still names is not handed out again.
test('a name an open mail thread still names is taken: the first start is worker-api-2', async () => {
  await saveDefault();
  const seen = [];
  const workers = starter({ mailNames: (id) => { seen.push(id); return ['worker-api-1']; } });
  expect(await workers.start(BOX)).toMatchObject({ ok: true, session: 'worker-api-2' });
  expect(seen).toEqual(['b1']);
  expect(hasSession('worker-api-1')).toBe(false);
  expect(calls).toHaveLength(1);
});

test('a throwing or garbage mailNames starts worker-api-1', async () => {
  await saveDefault();
  const answers = [
    () => { throw new Error('hub'); },
    () => null,
    () => 'worker-api-1',
    () => new Set(['worker-api-1']),
    () => ({ 0: 'worker-api-1', length: 1 }),
    () => Promise.resolve(['worker-api-1']),
    'worker-api-1', // not a function at all
  ];
  for (const mailNames of answers) {
    expect(await starter({ mailNames }).start(BOX)).toMatchObject({ ok: true, session: 'worker-api-1' });
    bench.tmux('kill-session', '-t', '=worker-api-1');
  }
});

test('mailNames entries are only lookups: one that is not a worker session name is ignored', async () => {
  await saveDefault();
  const workers = starter({ mailNames: () => [['worker-api-1'], 'worker-api-1 ', 'web', 7, null, 'worker-api-2'] });
  expect(await workers.start(BOX)).toMatchObject({ ok: true, session: 'worker-api-1' });
  expect(await workers.start(BOX)).toMatchObject({ ok: true, session: 'worker-api-3' });
});

test('a mail-held name does not count toward max', async () => {
  await saveDefault({ max: 1 });
  const workers = starter({ mailNames: () => ['worker-api-1', 'worker-api-2', 'worker-web-1'] });
  expect(await workers.start(BOX)).toMatchObject({ ok: true, session: 'worker-api-3' });
  expect(await workers.start(BOX)).toEqual({ ok: false, code: 'worker-cap' });
});

// `onStarted` (issue #44): the starter reports each name it hands out, so whoever keeps mail by
// session name can stop reading the earlier holder's threads as the new one's.
test('onStarted is called once with the box and the session of a start', async () => {
  await saveDefault();
  const seen = [];
  // Called after the script answered: the session exists by then (the third value).
  const workers = starter({ onStarted: (...a) => { seen.push([...a, hasSession(a[1])]); } });
  expect(await workers.start(BOX)).toMatchObject({ ok: true, session: 'worker-api-1' });
  expect(seen).toEqual([['b1', 'worker-api-1', true]]);
  expect(await workers.start(BOX, { project: 'web' })).toMatchObject({ ok: true, session: 'worker-web-1' });
  expect(seen).toEqual([['b1', 'worker-api-1', true], ['b1', 'worker-web-1', true]]);
});

test('onStarted is called before start resolves', async () => {
  await saveDefault();
  const order = [];
  const workers = starter({ onStarted: () => { order.push('reported'); } });
  await workers.start(BOX).then(() => order.push('resolved'));
  expect(order).toEqual(['reported', 'resolved']);
});

test('an existing name is not reported: only the name the retry started is', async () => {
  await saveDefault();
  bench.tmux('new-session', '-d', '-s', 'worker-api-1', '-c', path.join(bench.home, 'api'), 'sleep 600');
  const seen = [];
  const workers = starter({ onStarted: (...a) => { seen.push(a); } });
  expect(await workers.start(BOX)).toMatchObject({ ok: true, session: 'worker-api-2' });
  expect(calls).toHaveLength(2);
  expect(seen).toEqual([['b1', 'worker-api-2']]);
});

test('a start that does not start reports nothing', async () => {
  const seen = [];
  const report = { onStarted: (...a) => { seen.push(a); } };
  await store.set(BOX.id, { projects: [{ name: 'api', dir: path.join(bench.home, 'gone') }] });
  expect(await starter(report).start(BOX)).toEqual({ ok: false, code: 'no-dir' });
  await saveDefault({ max: 1 });
  expect(await starter({ ...report, sessionsOf: () => [{ name: 'worker-web-1', paneCmd: 'claude' }] }).start(BOX)).toEqual({ ok: false, code: 'worker-cap' });
  expect(await starter({ ...report, execCommand: async () => ({ code: 1, stdout: '', stderr: '' }) }).start(BOX)).toEqual({ ok: false, code: 'start-failed' });
  expect(await starter({ ...report, setupRunning: () => true }).start(BOX)).toEqual({ ok: false, code: 'setup-running' });
  expect(seen).toEqual([]);
});

test('an onStarted that throws does not fail the start, and is logged once', async () => {
  await saveDefault();
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const workers = starter({ onStarted: () => { throw new Error('the hub fell over'); } });
    expect(await workers.start(BOX)).toEqual({ ok: true, session: 'worker-api-1', project: 'api', trust: null });
    expect(hasSession('worker-api-1')).toBe(true);
    expect(logged).toHaveBeenCalledTimes(1);
    expect(String(logged.mock.calls[0][0])).toMatch(/worker-api-1.*the hub fell over/);
    // The start is still remembered: the next one takes the next name.
    expect(await workers.start(BOX)).toMatchObject({ ok: true, session: 'worker-api-2' });
  } finally {
    logged.mockRestore();
  }
});

test('an onStarted that is not a function is ignored', async () => {
  await saveDefault();
  expect(await starter({ onStarted: 'nope' }).start(BOX)).toMatchObject({ ok: true, session: 'worker-api-1' });
});
