import { test, expect, beforeEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createLayoutActions, LAYOUT_CREATE_KINDS } from '../src/server/layoutActions.js';
import { createLayoutStore } from '../src/server/layoutStore.js';
import { createLocalShellActions } from '../src/server/localShellActions.js';
import {
  buildReadLayoutRemote, buildNewWindowRemote, buildRestoreSplitsRemote, buildEnsureSessionRemote,
  LAYOUT_ROW_TAG, LAYOUT_READ_DONE,
} from '../src/server/boxActions.js';
import { isWindowLayout } from '../src/server/tmuxLayout.js';

const THREE = '21be,200x50,0,0{100x50,0,0,0,99x50,101,0[99x25,101,0,1,99x24,101,26,2]}';
const ONE = 'b25d,200x50,0,0,4';
// 32 panes side by side, over 300 characters: a 300-character cut of tmux's echo of it still
// holds a long prefix of it.
const LONG = `abcd,3200x50,0,0{${Array.from({ length: 32 }, (_, i) => `99x50,${i * 100},0,${i}`).join(',')}}`;

// One row of the read's answer, as tmux prints it.
const row = (session, index, id, active, panes, layout, name) => `${LAYOUT_ROW_TAG} ${session}:${index}:${id}:${active}:${panes}:${layout}:${name}`;

const BOXES = {
  b1: { id: 'b1', label: 'web01', host: '192.168.1.10', user: 'ops', startupCommand: 'htop' },
  b2: { id: 'b2', label: 'lab02', host: '192.168.1.11', user: 'ops' },
  b3: { id: 'b3', label: 'lab03', host: '192.168.1.12', user: 'ops' },
  b4: { id: 'b4', label: 'lab04', host: '192.168.1.13', user: 'ops' },
};

// The saved pane most tests start from: window 2 "logs" of api on web01, split in three.
const P1 = { box: 'b1', boxName: 'web01', session: 'api', window: { index: 2, name: 'logs' }, splits: { panes: 3, layout: THREE } };

// A real layout store on a temp dir, the real Host Shell actions over a recording `run`, and
// recording stand-ins for the other transports. Both transports answer by what the script is: a
// read returns the box's `live` rows and the marker (b2's read throws, b3's prints its rows
// without the marker, and `readAs` changes that per box; `exit` prints rows and marker and still
// exits 255, so the exit status is the only thing wrong with it); any other script returns
// `answer`.
async function harness(opts = {}) {
  const { readTimeoutMs, layoutStore } = opts;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tmuxifier-layout-actions-'));
  const h = {
    calls: [],
    live: {
      b1: [row('api', 0, '@1', 0, 1, 'b25d,200x50,0,0,1', 'shell'), row('api', 2, '@4', 1, 3, THREE, 'logs'), row('web', 0, '@7', 1, 1, ONE, 'main')],
      b3: [row('api', 1, '@3', 1, 1, ONE, 'build')],
      b4: [row('api', 1, '@3', 1, 1, ONE, 'build')],
      __local__: [row('local', 1, '@2', 1, 1, ONE, 'zsh')],
    },
    readAs: { b2: 'throw', b3: 'unmarked' },
    answer: { code: 0, stdout: '', stderr: '' },
    onRead: async () => {},
    running: new Set(),
    probed: [],
    refreshed: [],
    store: layoutStore ?? createLayoutStore({ dataDir: dir }),
  };
  const isRead = (script) => script.endsWith(`echo ${LAYOUT_READ_DONE}`);
  async function respond(boxId, script) {
    if (!isRead(script)) return h.answer;
    await h.onRead(boxId);
    const rows = (h.live[boxId] ?? []).join('\n');
    if (h.readAs[boxId] === 'throw') throw new Error('ssh: connect to host 192.168.1.11 port 22: Connection timed out');
    if (h.readAs[boxId] === 'exit') return { code: 255, stdout: `${rows}\n${LAYOUT_READ_DONE}\n`, stderr: 'Connection closed by 192.168.1.13 port 22' };
    if (h.readAs[boxId] === 'unmarked') return { code: 0, stdout: rows, stderr: '' };
    return { code: 0, stdout: `${rows}\n${LAYOUT_READ_DONE}\n`, stderr: '' };
  }
  const boxActions = {
    async execCommand(box, script, { timeoutMs } = {}) {
      h.calls.push({ box: box.id, script, timeoutMs });
      return respond(box.id, script);
    },
  };
  const localShellActions = createLocalShellActions({
    localSession: 'local',
    run: async (script, { timeout } = {}) => {
      h.calls.push({ box: '__local__', script, timeoutMs: timeout });
      return respond('__local__', script);
    },
  });
  h.actions = createLayoutActions({
    boxStore: { getBox: async (boxId) => BOXES[boxId] ?? null },
    layoutStore: h.store,
    boxActions,
    localShellActions,
    setupManager: { currentForBox: (boxId) => ({ id: 'job-1', status: h.running.has(boxId) ? 'running' : 'done' }) },
    statusPoller: 'statusPoller' in opts ? opts.statusPoller : {
      probeOne: async (boxId) => { h.probed.push(boxId); },
      refreshAgents: async (boxId) => { h.refreshed.push(boxId); },
    },
    localBoxId: '__local__',
    localSession: 'local',
    ...(readTimeoutMs === undefined ? {} : { readTimeoutMs }),
  });
  h.reads = (boxId) => h.calls.filter((c) => isRead(c.script) && (boxId === undefined || c.box === boxId)).map((c) => c.script);
  h.writes = (boxId) => h.calls.filter((c) => !isRead(c.script) && (boxId === undefined || c.box === boxId)).map((c) => c.script);
  // A saved layout of these panes, through the store's own add.
  let n = 0;
  h.save = async (panes) => {
    const slots = Object.keys(panes);
    const root = slots.length === 1 ? slots[0] : { orientation: 'row', children: slots, ratios: slots.map(() => 1 / slots.length) };
    n += 1;
    return h.store.addLayout({ name: `Layout ${n}`, root, focused: slots[0], panes });
  };
  // A one-pane layout: P1 with `over` laid on it. Returns its id.
  h.one = async (over = {}) => (await h.save({ p1: { ...P1, ...over } })).id;
  return h;
}

let h, id;
beforeEach(async () => {
  h = await harness();
  id = await h.one();
});

test('capture reads each box once and records the window in front and its splits', async () => {
  const r = await h.actions.capture({ p1: { box: 'b1', session: 'api' }, p2: { box: 'b1', session: 'web' }, p3: { box: '__local__', session: 'anything' } });
  expect(h.reads('b1')).toHaveLength(1);
  expect(r.panes.p1).toEqual({ box: 'b1', boxName: 'web01', session: 'api', window: { index: 2, name: 'logs' }, splits: { panes: 3, layout: THREE } });
  expect(r.panes.p3).toMatchObject({ box: '__local__', boxName: 'Host Shell', session: 'local' });
  expect(r.unread).toEqual([]);
});

test('a box that does not answer, a read without its marker and a session that is not there are saved without window or splits', async () => {
  // b2: execCommand rejects; b3: stdout lacks the marker; b1/nope: no row
  const r = await h.actions.capture({ p1: { box: 'b2', session: 'api' }, p2: { box: 'b3', session: 'api' }, p3: { box: 'b1', session: 'nope' } });
  for (const s of ['p1', 'p2', 'p3']) expect(r.panes[s]).toMatchObject({ window: null, splits: null });
  expect(r.unread.sort()).toEqual(['p1', 'p2', 'p3']);
});

test('capture refuses a box that is not in Tmuxifier', async () => {
  await expect(h.actions.capture({ p1: { box: 'gone', session: 'api' } })).rejects.toMatchObject({ status: 400, message: 'box not found' });
});

test('create runs exactly one script, built from the stored record', async () => {
  // layout: p1 on b1, session api, window 2 "logs", 3 panes; live: api has window 2 with 1 pane, id @4
  h.live.b1 = [row('api', 0, '@1', 0, 1, 'b25d,200x50,0,0,1', 'shell'), row('api', 2, '@4', 1, 1, ONE, 'logs')];
  expect(await h.actions.create(id, 'p1', 'splits')).toEqual({ status: 200, body: { ok: true, what: 'splits' } });
  expect(h.writes('b1')).toEqual([buildRestoreSplitsRemote('api', '@4', { add: 2, panes: 3, layout: THREE })]);
  expect(h.probed).toEqual(['b1']);
});

// One refusal: its status and body, no write, and `reads` reads of the box (0 for a refusal the
// table makes before the box is read).
async function refused([layoutId, slot, what], status, error, reads) {
  h.calls.length = 0;
  expect(await h.actions.create(layoutId, slot, what)).toEqual({ status, body: { error } });
  expect(h.writes()).toEqual([]);
  expect(h.calls).toHaveLength(reads);
}

test('each refusal of the table, in its order', async () => {
  const gone = await h.one({ box: 'gone', boxName: 'old01' });
  const local = await h.one({ box: '__local__', boxName: 'Host Shell', session: 'local', window: { index: 1, name: 'zsh' }, splits: null });
  const worker = await h.one({ session: 'worker-api-1' });
  const silent = await h.one({ box: 'b2', boxName: 'lab02' });
  const absent = await h.one({ session: 'nope' });
  const noWindow = await h.one({ window: null, splits: null });
  const noSplits = await h.one({ window: { index: 5, name: 'build' }, splits: null });
  const elsewhere = await h.one({ window: { index: 5, name: 'build' } });

  await refused([id, 'p1', 'nuke'], 400, 'unknown action', 0);
  await refused(['ly-nope', 'p1', 'window'], 404, 'layout not found', 0);
  await refused([id, 'p2', 'window'], 404, 'pane not found', 0);
  await refused([gone, 'p1', 'window'], 409, 'box is no longer in Tmuxifier', 0);
  h.running.add('b1');
  await refused([id, 'p1', 'splits'], 409, 'box setup is still running', 0);
  h.running.clear();
  await refused([local, 'p1', 'session'], 400, 'the Host Shell session is not created here', 0);
  await refused([worker, 'p1', 'session'], 400, 'a worker session is started by the worker starter', 0);
  await refused([silent, 'p1', 'window'], 502, 'box did not answer', 1);
  await refused([id, 'p1', 'session'], 409, 'nothing to create', 1);
  await refused([absent, 'p1', 'window'], 409, 'session first', 1);
  await refused([absent, 'p1', 'splits'], 409, 'session first', 1);
  await refused([noWindow, 'p1', 'window'], 409, 'nothing to create', 1);
  await refused([id, 'p1', 'window'], 409, 'nothing to create', 1);
  await refused([noSplits, 'p1', 'splits'], 409, 'nothing to create', 1);
  await refused([elsewhere, 'p1', 'splits'], 409, 'window first', 1);
  await refused([id, 'p1', 'splits'], 409, 'nothing to create', 1);
});

test('where two refusals could both apply, the one earlier in the table answers', async () => {
  const gone = await h.one({ box: 'gone', boxName: 'old01' });
  const workerSilent = await h.one({ box: 'b2', boxName: 'lab02', session: 'worker-api-1' });
  const worker = await h.one({ session: 'worker-api-1' });
  const absentNoWindow = await h.one({ session: 'nope', window: null, splits: null });
  const silent = await h.one({ box: 'b2', boxName: 'lab02' });
  const local = await h.one({ box: '__local__', boxName: 'Host Shell', session: 'local', window: null, splits: null });

  await refused(['ly-nope', 'p9', 'nuke'], 400, 'unknown action', 0);
  await refused(['ly-nope', 'p9', 'window'], 404, 'layout not found', 0);
  await refused([gone, 'p2', 'window'], 404, 'pane not found', 0);
  h.running.add('gone');
  await refused([gone, 'p1', 'window'], 409, 'box is no longer in Tmuxifier', 0);
  h.running.add('b1');
  await refused([worker, 'p1', 'session'], 409, 'box setup is still running', 0);
  h.running.clear();
  h.readAs.__local__ = 'throw';
  await refused([local, 'p1', 'session'], 400, 'the Host Shell session is not created here', 0);
  await refused([workerSilent, 'p1', 'session'], 400, 'a worker session is started by the worker starter', 0);
  await refused([silent, 'p1', 'session'], 502, 'box did not answer', 1);
  await refused([absentNoWindow, 'p1', 'window'], 409, 'session first', 1);
  await refused([absentNoWindow, 'p1', 'splits'], 409, 'session first', 1);
});

test('a second press finds nothing to create', async () => {
  // live: api already has window 2 with 3 panes
  expect(await h.actions.create(id, 'p1', 'splits')).toEqual({ status: 409, body: { error: 'nothing to create' } });
  expect(await h.actions.create(id, 'p1', 'window')).toEqual({ status: 409, body: { error: 'nothing to create' } });
  expect(h.writes('b1')).toEqual([]);
});

test('a worker name and the Host Shell session are never created', async () => {
  for (const session of ['worker-api-1', 'worker-web-front-12']) {
    const workerId = await h.one({ session, window: null, splits: null });
    h.calls.length = 0;
    expect(await h.actions.create(workerId, 'p1', 'session')).toEqual({ status: 400, body: { error: 'a worker session is started by the worker starter' } });
    expect(h.calls).toEqual([]);
  }
  // The Host Shell has no session at all here, and still nothing runs.
  h.live.__local__ = [];
  const local = await h.one({ box: '__local__', boxName: 'Host Shell', session: 'local', window: null, splits: null });
  h.calls.length = 0;
  expect(await h.actions.create(local, 'p1', 'session')).toEqual({ status: 400, body: { error: 'the Host Shell session is not created here' } });
  expect(h.calls).toEqual([]);
  expect(h.probed).toEqual([]);
  expect(h.refreshed).toEqual([]);
});

test('tmux saying no is a 502 with its own words, bounded', async () => {
  // The read finds no window 2, but tmux says the number is taken by the time new-window runs.
  h.live.b1 = [row('api', 0, '@1', 1, 1, 'b25d,200x50,0,0,1', 'shell')];
  h.answer = { code: 1, stdout: '', stderr: 'create window failed: index 2 in use\n' };
  expect(await h.actions.create(id, 'p1', 'window')).toEqual({ status: 502, body: { error: 'create window failed: index 2 in use' } });
  expect(h.writes('b1')).toEqual([buildNewWindowRemote('api', 2)]);
  h.answer = { code: 1, stdout: '', stderr: `  ${'x'.repeat(400)}` };
  expect(await h.actions.create(id, 'p1', 'window')).toEqual({ status: 502, body: { error: 'x'.repeat(300) } });
  h.answer = { code: 127, stdout: 'sh: tmux: not found\n', stderr: '' };
  expect(await h.actions.create(id, 'p1', 'window')).toEqual({ status: 502, body: { error: 'sh: tmux: not found' } });
  h.answer = { code: 1, stdout: ' \n', stderr: '\n' };
  expect(await h.actions.create(id, 'p1', 'window')).toEqual({ status: 502, body: { error: 'failed' } });
  // A session create that fails answers the same way.
  const fresh = await h.one({ session: 'jobs', window: null, splits: null });
  h.answer = { code: 1, stdout: '', stderr: 'error connecting to /tmp/tmux-1000/default (Permission denied)' };
  expect(await h.actions.create(fresh, 'p1', 'session')).toEqual({ status: 502, body: { error: 'error connecting to /tmp/tmux-1000/default (Permission denied)' } });
  expect(h.probed).toEqual([]);
});

// Additional tests.

test('LAYOUT_CREATE_KINDS is the closed list of the three, frozen', () => {
  expect(LAYOUT_CREATE_KINDS).toEqual(['session', 'window', 'splits']);
  expect(Object.isFrozen(LAYOUT_CREATE_KINDS)).toBe(true);
});

test('capture names each session once in its box\'s read, under the read timeout, and reads the Host Shell through its own read', async () => {
  const quick = await harness({ readTimeoutMs: 3000 });
  const r = await quick.actions.capture({
    p1: { box: 'b1', session: 'api' }, p2: { box: 'b1', session: 'api' }, p3: { box: 'b1', session: 'web' }, p4: { box: '__local__', session: 'api' },
  });
  expect(quick.calls).toEqual(expect.arrayContaining([
    { box: 'b1', script: buildReadLayoutRemote(['api', 'web']), timeoutMs: 3000 },
    { box: '__local__', script: buildReadLayoutRemote(['local']), timeoutMs: 8000 },
  ]));
  expect(quick.calls).toHaveLength(2);
  expect(r.panes.p2).toEqual(r.panes.p1);
  expect(r.panes.p3).toEqual({ box: 'b1', boxName: 'web01', session: 'web', window: { index: 0, name: 'main' }, splits: { panes: 1, layout: ONE } });
  expect(r.panes.p4).toEqual({ box: '__local__', boxName: 'Host Shell', session: 'local', window: { index: 1, name: 'zsh' }, splits: { panes: 1, layout: ONE } });
  expect(r.unread).toEqual([]);
  // The default read timeout is 8000 ms.
  await h.actions.capture({ p1: { box: 'b1', session: 'api' } });
  expect(h.calls.map((c) => c.timeoutMs)).toEqual([8000]);
});

test('capture reads the boxes in parallel', async () => {
  // Neither read answers until both have started: a capture that read one box after the other
  // would never finish.
  let release;
  const both = new Promise((resolve) => { release = resolve; });
  h.onRead = async () => { if (h.reads().length === 2) release(); await both; };
  const r = await h.actions.capture({ p1: { box: 'b1', session: 'api' }, p2: { box: 'b4', session: 'api' } });
  expect(r.panes.p2).toMatchObject({ boxName: 'lab04', window: { index: 1, name: 'build' } });
  expect(r.unread).toEqual([]);
});

test('capture refuses an unknown box before it reads any box', async () => {
  await expect(h.actions.capture({ p1: { box: 'b1', session: 'api' }, p2: { box: 'gone', session: 'api' } })).rejects.toMatchObject({ status: 400, message: 'box not found' });
  expect(h.calls).toEqual([]);
});

test('capture leaves a slot unread when its read exits non-zero or its session\'s rows contradict each other', async () => {
  h.readAs.b4 = 'exit';
  // A window name with a raw newline forged a second active row for api; web is untouched.
  h.live.b1 = [...h.live.b1, row('api', 9, '@9', 1, 1, ONE, 'forged')];
  const r = await h.actions.capture({ p1: { box: 'b4', session: 'api' }, p2: { box: 'b1', session: 'api' }, p3: { box: 'b1', session: 'web' } });
  expect(r.panes.p1).toEqual({ box: 'b4', boxName: 'lab04', session: 'api', window: null, splits: null });
  expect(r.panes.p2).toEqual({ box: 'b1', boxName: 'web01', session: 'api', window: null, splits: null });
  expect(r.panes.p3).toMatchObject({ window: { index: 0, name: 'main' } });
  expect(r.unread.sort()).toEqual(['p1', 'p2']);
});

test('a window whose arrangement fails the rule is saved with its window and no splits, and is not unread', async () => {
  h.live.b1 = [row('api', 2, '@4', 1, 3, 'not-a-layout', 'logs')];
  const r = await h.actions.capture({ p1: { box: 'b1', session: 'api' } });
  expect(r.panes.p1).toEqual({ box: 'b1', boxName: 'web01', session: 'api', window: { index: 2, name: 'logs' }, splits: null });
  expect(r.unread).toEqual([]);
});

test('a session is created with the session route\'s own script and the box\'s startup command', async () => {
  const fresh = await h.one({ session: 'jobs', window: null, splits: null });
  expect(await h.actions.create(fresh, 'p1', 'session')).toEqual({ status: 200, body: { ok: true, what: 'session' } });
  expect(h.calls).toEqual([
    { box: 'b1', script: buildReadLayoutRemote(['jobs']), timeoutMs: 8000 },
    { box: 'b1', script: buildEnsureSessionRemote('jobs', 'htop'), timeoutMs: 20000 },
  ]);
  expect(h.probed).toEqual(['b1']);
  expect(h.refreshed).toEqual([]);
});

test('a window is created at its saved number, and the scripts that create run under 15000 ms', async () => {
  h.live.b1 = [row('api', 0, '@1', 1, 1, 'b25d,200x50,0,0,1', 'shell')];
  expect(await h.actions.create(id, 'p1', 'window')).toEqual({ status: 200, body: { ok: true, what: 'window' } });
  h.live.b1 = [row('api', 0, '@1', 0, 1, 'b25d,200x50,0,0,1', 'shell'), row('api', 2, '@12', 1, 2, 'b65d,80x24,0,0{40x24,0,0,0,39x24,41,0,1}', 'logs')];
  expect(await h.actions.create(id, 'p1', 'splits')).toEqual({ status: 200, body: { ok: true, what: 'splits' } });
  expect(h.calls.filter((c) => c.script !== buildReadLayoutRemote(['api']))).toEqual([
    { box: 'b1', script: buildNewWindowRemote('api', 2), timeoutMs: 15000 },
    { box: 'b1', script: buildRestoreSplitsRemote('api', '@12', { add: 1, panes: 3, layout: THREE }), timeoutMs: 15000 },
  ]);
  expect(h.reads('b1')).toEqual([buildReadLayoutRemote(['api']), buildReadLayoutRemote(['api'])]);
  expect(h.probed).toEqual(['b1', 'b1']);
});

test('the Host Shell\'s window and splits run through its own actions against its own session, and refresh its agents', async () => {
  const local = await h.one({ box: '__local__', boxName: 'Host Shell', session: 'local', window: { index: 3, name: 'build' }, splits: { panes: 3, layout: THREE } });
  expect(await h.actions.create(local, 'p1', 'window')).toEqual({ status: 200, body: { ok: true, what: 'window' } });
  h.live.__local__ = [row('local', 1, '@2', 0, 1, ONE, 'zsh'), row('local', 3, '@9', 1, 1, ONE, 'build')];
  expect(await h.actions.create(local, 'p1', 'splits')).toEqual({ status: 200, body: { ok: true, what: 'splits' } });
  expect(h.writes('__local__')).toEqual([buildNewWindowRemote('local', 3), buildRestoreSplitsRemote('local', '@9', { add: 2, panes: 3, layout: THREE })]);
  expect(h.reads('__local__')).toEqual([buildReadLayoutRemote(['local']), buildReadLayoutRemote(['local'])]);
  expect(h.refreshed).toEqual(['__local__', '__local__']);
  expect(h.probed).toEqual([]);
});

test('a session whose rows contradict each other is a read that failed, for every kind', async () => {
  // A forged row repeats window number 2 with another id.
  h.live.b1 = [row('api', 0, '@1', 0, 1, 'b25d,200x50,0,0,1', 'shell'), row('api', 2, '@4', 1, 1, ONE, 'logs'), row('api', 2, '@66', 0, 1, ONE, 'forged')];
  const fresh = await h.one({ session: 'api', window: { index: 7, name: 'new' }, splits: null });
  await refused([id, 'p1', 'splits'], 502, 'box did not answer', 1);
  await refused([fresh, 'p1', 'window'], 502, 'box did not answer', 1);
  await refused([id, 'p1', 'session'], 502, 'box did not answer', 1);
});

test('a refused arrangement never reaches the answer, from a box or from the Host Shell', async () => {
  expect(LONG.length).toBeGreaterThan(300);
  expect(isWindowLayout(LONG, 32)).toBe(true);
  const clean = (res) => {
    expect(res).toEqual({ status: 502, body: { error: 'tmux refused the saved arrangement' } });
    expect(JSON.stringify(res.body)).not.toContain(LONG);
    expect(JSON.stringify(res.body)).not.toContain(LONG.slice(0, 16));
  };
  const onBox = await h.one({ window: { index: 2, name: 'logs' }, splits: { panes: 32, layout: LONG } });
  h.live.b1 = [row('api', 2, '@4', 1, 1, ONE, 'logs')];
  h.answer = { code: 1, stdout: '', stderr: `invalid layout: ${LONG}\n` };
  clean(await h.actions.create(onBox, 'p1', 'splits'));
  expect(h.writes('b1')).toEqual([buildRestoreSplitsRemote('api', '@4', { add: 31, panes: 32, layout: LONG })]);
  // The marker alone, in any case, and the string's start alone each give the same answer.
  h.answer = { code: 1, stdout: '', stderr: 'Invalid Layout' };
  clean(await h.actions.create(onBox, 'p1', 'splits'));
  h.answer = { code: 1, stdout: `select-layout: ${LONG.slice(0, 40)}`, stderr: '' };
  clean(await h.actions.create(onBox, 'p1', 'splits'));

  // The Host Shell's own action has already cut tmux's words at 300 characters.
  const onHost = await h.one({ box: '__local__', boxName: 'Host Shell', session: 'local', window: { index: 1, name: 'zsh' }, splits: { panes: 32, layout: LONG } });
  h.answer = { code: 1, stdout: '', stderr: `invalid layout: ${LONG}\n` };
  clean(await h.actions.create(onHost, 'p1', 'splits'));
  expect(h.writes('__local__')).toEqual([buildRestoreSplitsRemote('local', '@2', { add: 31, panes: 32, layout: LONG })]);
  h.answer = { code: 1, stdout: '', stderr: `layout ${LONG}` };
  clean(await h.actions.create(onHost, 'p1', 'splits'));
  expect(h.probed).toEqual([]);
  expect(h.refreshed).toEqual([]);
});

test('a splits failure with other words answers with those words, from a box or from the Host Shell', async () => {
  const onBox = await h.one({ window: { index: 2, name: 'logs' }, splits: { panes: 32, layout: LONG } });
  h.live.b1 = [row('api', 2, '@4', 1, 1, ONE, 'logs')];
  h.answer = { code: 1, stdout: '', stderr: 'no space for new pane\n' };
  expect(await h.actions.create(onBox, 'p1', 'splits')).toEqual({ status: 502, body: { error: 'no space for new pane' } });
  const onHost = await h.one({ box: '__local__', boxName: 'Host Shell', session: 'local', window: { index: 1, name: 'zsh' }, splits: { panes: 32, layout: LONG } });
  expect(await h.actions.create(onHost, 'p1', 'splits')).toEqual({ status: 502, body: { error: 'no space for new pane' } });
  // A restore that ends short of the saved count prints nothing: the Host Shell's action words it.
  h.answer = { code: 1, stdout: '', stderr: '' };
  expect(await h.actions.create(onBox, 'p1', 'splits')).toEqual({ status: 502, body: { error: 'failed' } });
  expect(await h.actions.create(onHost, 'p1', 'splits')).toEqual({ status: 502, body: { error: 'failed to restore splits' } });
});

test('a read row the restore script refuses fails the create and runs nothing', async () => {
  // A forged inactive row with a fresh number and id says window 5 has 0 panes.
  h.live.b1 = [...h.live.b1, row('api', 5, '@55', 0, 0, 'x', 'forged')];
  const five = await h.one({ window: { index: 5, name: 'build' } });
  await refused([five, 'p1', 'splits'], 502, 'failed', 1);
  expect(h.probed).toEqual([]);
});

test('a stored session name that fails the rule is refused before anything runs', async () => {
  // The real store never returns such a name (it refuses the record), so this store hands one out.
  const record = { id: 'ly-x', name: 'Odd', root: 'p1', focused: 'p1', panes: { p1: { ...P1, session: 'api web', window: null, splits: null } } };
  const odd = await harness({ layoutStore: { getLayout: async (layoutId) => (layoutId === 'ly-x' ? record : null) } });
  for (const what of LAYOUT_CREATE_KINDS) {
    expect(await odd.actions.create('ly-x', 'p1', what)).toEqual({ status: 400, body: { error: 'invalid layout' } });
  }
  expect(odd.calls).toEqual([]);
});

test('a slot is looked up as an own key of the record', async () => {
  for (const slot of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', ['p1'], undefined]) {
    await refused([id, slot, 'window'], 404, 'pane not found', 0);
  }
});

test('a refresh that fails, or no poller at all, still answers 200 once the script ran', async () => {
  const throwing = { probeOne: async () => { throw new Error('probe failed'); }, refreshAgents: () => { throw new Error('refresh failed'); } };
  for (const statusPoller of [throwing, null]) {
    const hh = await harness({ statusPoller });
    const fresh = await hh.one({ session: 'jobs', window: null, splits: null });
    expect(await hh.actions.create(fresh, 'p1', 'session')).toEqual({ status: 200, body: { ok: true, what: 'session' } });
    const local = await hh.one({ box: '__local__', boxName: 'Host Shell', session: 'local', window: { index: 3, name: 'build' }, splits: null });
    expect(await hh.actions.create(local, 'p1', 'window')).toEqual({ status: 200, body: { ok: true, what: 'window' } });
    expect(hh.writes()).toEqual([buildEnsureSessionRemote('jobs', 'htop'), buildNewWindowRemote('local', 3)]);
  }
});
