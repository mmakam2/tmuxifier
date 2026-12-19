import { test, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildServer } from '../src/server/server.js';
import { createStore } from '../src/server/store.js';
import { createDeviceStore } from '../src/server/deviceStore.js';
import { createLayoutStore, publicLayout } from '../src/server/layoutStore.js';
import { createLayoutActions } from '../src/server/layoutActions.js';
import { createLocalShellActions } from '../src/server/localShellActions.js';
import { LOCAL_BOX_ID } from '../src/server/localAgent.js';
import { LAYOUT_ROW_TAG, LAYOUT_READ_DONE, buildReadLayoutRemote, buildRestoreSplitsRemote } from '../src/server/boxActions.js';
import { hashPassword } from '../src/server/auth.js';

// The layout routes over a real box store, a real layout store and the real layout actions, whose
// transports (a box's `execCommand`, the Host Shell's `run`) are recording stand-ins that answer a
// read with the rows below and anything else with `answer`.

const THREE = '21be,200x50,0,0{100x50,0,0,0,99x50,101,0[99x25,101,0,1,99x24,101,26,2]}';
const ONE = 'b25d,200x50,0,0,4';
// The arrangement's size token. Every layout id and box id is a random uuid, which has no `x`, so
// this can only be in an answer if an arrangement string is.
const SIZE = '200x50';
// An arrangement a browser could claim for a pane: valid, so a store that took it would keep it.
const FORGED = 'abcd,80x24,0,0{40x24,0,0,7,39x24,41,0,8}';

const row = (session, index, id, active, panes, layout, name) => `${LAYOUT_ROW_TAG} ${session}:${index}:${id}:${active}:${panes}:${layout}:${name}`;
const isRead = (script) => script.endsWith(`echo ${LAYOUT_READ_DONE}`);

const LAYOUT_ROUTES = [['GET', '/api/layouts'], ['POST', '/api/layouts'], ['PATCH', '/api/layouts/x'], ['DELETE', '/api/layouts/x'], ['POST', '/api/layouts/x/panes/p1/create']];

let app, dir, boxStore, layoutStore, boxId, live, answer, calls, cookie;

function respond(key, script) {
  calls.push({ box: key, script });
  if (!isRead(script)) return answer;
  return { code: 0, stdout: `${(live[key] ?? []).join('\n')}\n${LAYOUT_READ_DONE}\n`, stderr: '' };
}
const reads = () => calls.filter((c) => isRead(c.script));
const writes = () => calls.filter((c) => !isRead(c.script));

async function build({ withStore = true, withActions = true } = {}) {
  const config = {
    bindAddress: '127.0.0.1', port: 0, hostKeyPolicy: 'accept-new', graceSeconds: 45,
    passwordHash: await hashPassword('pw'), cookieSecret: 'test-secret', dataDir: dir,
    localShell: 'none', configPath: path.join(dir, 'config.json'),
  };
  const sessions = { open() {}, attach() {}, write() {}, resize() {}, detach() {}, close() {}, onExit() {} };
  const statusChecker = { checkBox: async () => ({ reachable: true }), listSessions: async () => ({ reachable: true, sessions: [] }) };
  const layoutActions = createLayoutActions({
    boxStore,
    layoutStore,
    boxActions: { execCommand: async (box, script) => respond(box.id, script) },
    localShellActions: createLocalShellActions({ localSession: 'local', run: async (script) => respond(LOCAL_BOX_ID, script) }),
    localBoxId: LOCAL_BOX_ID,
    localSession: 'local',
  });
  const built = buildServer({
    config, store: boxStore, sessions, statusChecker, deviceStore: createDeviceStore({ dataDir: dir }),
    layoutStore: withStore ? layoutStore : null,
    layoutActions: withActions ? layoutActions : null,
  });
  await built.ready();
  return built;
}

async function login(server = app) {
  const res = await server.inject({ method: 'POST', url: '/api/login', payload: { password: 'pw' } });
  const c = res.cookies.find((x) => x.name === 'tmuxifier_session');
  return `${c.name}=${c.value}`;
}

const get = (url) => app.inject({ method: 'GET', url, headers: { cookie } });
const post = (url, payload) => app.inject({ method: 'POST', url, headers: { cookie }, payload });
const patch = (url, payload) => app.inject({ method: 'PATCH', url, headers: { cookie }, payload });
const del = (url) => app.inject({ method: 'DELETE', url, headers: { cookie } });

const morning = () => ({ name: 'Morning', root: 'p1', focused: 'p1', panes: { p1: { box: boxId, session: 'api' } } });

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tmuxifier-layout-routes-'));
  boxStore = createStore({ dataDir: dir });
  boxId = (await boxStore.addBox({ label: 'web01', host: '192.168.1.10', user: 'ops' })).id;
  layoutStore = createLayoutStore({ dataDir: dir });
  live = {
    [boxId]: [row('api', 0, '@1', 0, 1, 'b25d,200x50,0,0,1', 'shell'), row('api', 2, '@4', 1, 3, THREE, 'logs'), row('web', 0, '@7', 1, 1, ONE, 'main')],
    [LOCAL_BOX_ID]: [row('local', 1, '@2', 1, 1, ONE, 'zsh')],
  };
  answer = { code: 0, stdout: '', stderr: '' };
  calls = [];
  app = await build();
  cookie = await login();
});

afterEach(async () => {
  await app.close();
  // maxRetries: a device's lastSeen is written in the background and can still be landing.
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

test('every layout route wants a login', async () => {
  for (const [method, url] of LAYOUT_ROUTES) {
    expect((await app.inject({ method, url })).statusCode).toBe(401);
  }
});

test('a device token is refused on every layout route', async () => {
  const enrolled = await app.inject({ method: 'POST', url: '/api/devices/enroll', payload: { password: 'pw', name: 'Fold' } });
  expect(enrolled.statusCode).toBe(200);
  const { token } = enrolled.json();
  for (const [method, url] of LAYOUT_ROUTES) {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, payload: {} });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: 'browser session required' });
  }
  // And with a real layout and bodies that would work for a browser: nothing is read, written or
  // changed.
  const saved = (await post('/api/layouts', morning())).json().layout;
  calls.length = 0;
  for (const [method, url, payload] of [
    ['GET', '/api/layouts'],
    ['POST', '/api/layouts', { ...morning(), name: 'Phone' }],
    ['PATCH', `/api/layouts/${saved.id}`, { name: 'Phone', stage: { root: 'p1', focused: 'p1', panes: { p1: { box: boxId, session: 'web' } } } }],
    ['DELETE', `/api/layouts/${saved.id}`],
    ['POST', `/api/layouts/${saved.id}/panes/p1/create`, { what: 'window', stamp: saved.updatedAt }],
  ]) {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload } : {}) });
    expect(res.statusCode, `${method} ${url}`).toBe(403);
    expect(res.json()).toEqual({ error: 'browser session required' });
  }
  expect(calls).toEqual([]);
  expect((await layoutStore.listLayouts()).map((l) => publicLayout(l))).toEqual([saved]);
});

test('the device allowlist and the MCP route table name no layout route', async () => {
  const src = await fs.readFile(new URL('../src/server/server.js', import.meta.url), 'utf8');
  const block = /const DEVICE_ALLOWED_ROUTES = Object\.freeze\(new Set\(\[([\s\S]*?)\]\)\);/.exec(src)[1];
  expect(block.split('\n').length).toBeGreaterThan(10);
  expect(block).not.toContain('/api/layouts');
  const { ROUTES } = await import('../src/mcp/apiClient.js');
  expect(JSON.stringify(ROUTES)).not.toContain('layouts');
});

test('a save reads the box, stores the layout and answers with shapes, never the string', async () => {
  const res = await post('/api/layouts', { name: 'Morning', root: 'p1', focused: 'p1', panes: { p1: { box: boxId, session: 'api' } } });
  expect(res.statusCode).toBe(201);
  expect(res.json().layout.panes.p1).toMatchObject({ box: boxId, session: 'api', window: { index: 2, name: 'logs' }, splits: { panes: 3 } });
  expect(res.json().unread).toEqual([]);
  expect(res.body).not.toContain(SIZE);
  expect(res.json().layout.panes.p1.splits).not.toHaveProperty('layout');
  const listed = await get('/api/layouts');
  expect(listed.body).not.toContain(SIZE);
  expect(listed.json()[0].panes.p1.splits).not.toHaveProperty('layout');

  // One read of the box, naming its one session; the store holds the string the read gave.
  expect(reads()).toEqual([{ box: boxId, script: buildReadLayoutRemote(['api']) }]);
  expect(writes()).toEqual([]);
  const stored = await layoutStore.getLayout(res.json().layout.id);
  expect(stored.panes.p1).toEqual({ box: boxId, boxName: 'web01', session: 'api', window: { index: 2, name: 'logs' }, splits: { panes: 3, layout: THREE } });
  expect(res.json().layout).toEqual(publicLayout(stored));
  expect(listed.json()).toEqual([res.json().layout]);
});

test('what the box said is stored, and nothing the body claimed for window and splits', async () => {
  const claim = { boxName: 'forged', window: { index: 7, name: 'claimed' }, splits: { panes: 2, layout: FORGED } };
  const res = await post('/api/layouts', {
    name: 'Claims',
    root: { orientation: 'row', children: ['p1', 'p2'], ratios: [0.5, 0.5] },
    focused: 'p1',
    // p1's session is on the box; p2's is not, so the read says nothing for it.
    panes: { p1: { box: boxId, session: 'api', ...claim }, p2: { box: boxId, session: 'nope', ...claim } },
  });
  expect(res.statusCode).toBe(201);
  expect(res.json().unread).toEqual(['p2']);
  const stored = await layoutStore.getLayout(res.json().layout.id);
  expect(stored.panes).toEqual({
    p1: { box: boxId, boxName: 'web01', session: 'api', window: { index: 2, name: 'logs' }, splits: { panes: 3, layout: THREE } },
    p2: { box: boxId, boxName: 'web01', session: 'nope', window: null, splits: null },
  });
  expect(await fs.readFile(path.join(dir, 'layouts.json'), 'utf8')).not.toContain('80x24');

  // The same for a stage replaced by PATCH.
  const changed = await patch(`/api/layouts/${stored.id}`, { stage: { root: 'p1', focused: 'p1', panes: { p1: { box: boxId, session: 'web', ...claim } } } });
  expect(changed.statusCode).toBe(200);
  expect((await layoutStore.getLayout(stored.id)).panes).toEqual({
    p1: { box: boxId, boxName: 'web01', session: 'web', window: { index: 0, name: 'main' }, splits: { panes: 1, layout: ONE } },
  });
  expect(await fs.readFile(path.join(dir, 'layouts.json'), 'utf8')).not.toContain('80x24');
});

test('a taken name is 409, a bad tree or an unknown box is 400, and neither reads a box for the name', async () => {
  expect((await post('/api/layouts', morning())).statusCode).toBe(201);
  expect(reads()).toHaveLength(1);

  const taken = await post('/api/layouts', { ...morning(), name: 'morning' });
  expect(taken.statusCode).toBe(409);
  expect(taken.json()).toEqual({ error: 'a layout named "morning" already exists' });
  expect(reads()).toHaveLength(1);

  // The name is checked before the tree: a taken name with a bad tree is still the 409.
  const both = await post('/api/layouts', { ...morning(), name: ' MORNING ', root: 'web01#1' });
  expect(both.statusCode).toBe(409);

  const badTree = await post('/api/layouts', { ...morning(), name: 'Evening', root: 'web01#1' });
  expect(badTree.statusCode).toBe(400);
  expect(badTree.json()).toEqual({ error: 'invalid layout' });
  expect(reads()).toHaveLength(1);

  const noName = await post('/api/layouts', { ...morning(), name: undefined });
  expect(noName.statusCode).toBe(400);
  expect(noName.json()).toEqual({ error: 'layout name is required' });
  expect(reads()).toHaveLength(1);

  const gone = await post('/api/layouts', { ...morning(), name: 'Evening', panes: { p1: { box: 'gone', session: 'api' } } });
  expect(gone.statusCode).toBe(400);
  expect(gone.json()).toEqual({ error: 'box not found' });
  expect(reads()).toHaveLength(1);

  expect((await get('/api/layouts')).json().map((l) => l.name)).toEqual(['Morning']);
});

test('the fifty-first layout is 409 before any box is read', async () => {
  for (let i = 0; i < 50; i += 1) {
    await layoutStore.addLayout({ name: `L${i}`, root: 'p1', focused: 'p1', panes: { p1: { box: boxId, boxName: 'web01', session: 'api', window: null, splits: null } } });
  }
  const res = await post('/api/layouts', morning());
  expect(res.statusCode).toBe(409);
  expect(res.json()).toEqual({ error: 'at most 50 layouts' });
  expect(calls).toEqual([]);
});

test('PATCH renames without reading a box, replaces the stage by reading again, and 404s an unknown id', async () => {
  const saved = (await post('/api/layouts', morning())).json().layout;
  expect((await post('/api/layouts', { ...morning(), name: 'Other' })).statusCode).toBe(201);
  expect(reads()).toHaveLength(2);

  // A rename: the same panes, no read.
  const renamed = await patch(`/api/layouts/${saved.id}`, { name: '  Evening ' });
  expect(renamed.statusCode).toBe(200);
  expect(renamed.json().unread).toEqual([]);
  expect(renamed.json().layout).toMatchObject({ id: saved.id, name: 'Evening', root: 'p1', focused: 'p1', panes: saved.panes });
  expect(renamed.body).not.toContain(SIZE);
  expect(renamed.json().layout.panes.p1.splits).not.toHaveProperty('layout');
  // Its own name, in another case, is not taken.
  const recased = await patch(`/api/layouts/${saved.id}`, { name: 'evening' });
  expect(recased.statusCode).toBe(200);
  expect(recased.json().layout.name).toBe('evening');
  expect(reads()).toHaveLength(2);

  // A new stage: one read of the box for its two sessions and one of the Host Shell, whatever
  // session the body named for it.
  live[boxId] = [row('web', 0, '@7', 1, 1, ONE, 'main'), row('api', 2, '@4', 1, 3, THREE, 'logs')];
  const stage = {
    root: { orientation: 'row', children: ['p1', 'p2', 'p3'], ratios: [0.3333, 0.3333, 0.3334] },
    focused: 'p2',
    panes: { p1: { box: boxId, session: 'web' }, p2: { box: boxId, session: 'nope' }, p3: { box: LOCAL_BOX_ID, session: 'anything' } },
  };
  const restaged = await patch(`/api/layouts/${saved.id}`, { name: 'Evening', stage });
  expect(restaged.statusCode).toBe(200);
  expect(reads()).toHaveLength(4);
  expect(reads().slice(2)).toEqual(expect.arrayContaining([
    { box: boxId, script: buildReadLayoutRemote(['web', 'nope']) },
    { box: LOCAL_BOX_ID, script: buildReadLayoutRemote(['local']) },
  ]));
  expect(restaged.json().unread).toEqual(['p2']);
  expect(restaged.json().layout).toMatchObject({ id: saved.id, name: 'Evening', focused: 'p2', root: stage.root });
  expect(restaged.json().layout.panes).toMatchObject({
    p1: { box: boxId, boxName: 'web01', session: 'web', window: { index: 0, name: 'main' }, splits: { panes: 1, shape: true } },
    p2: { box: boxId, session: 'nope', window: null, splits: null },
    p3: { box: LOCAL_BOX_ID, boxName: 'Host Shell', session: 'local', window: { index: 1, name: 'zsh' }, splits: { panes: 1, shape: true } },
  });
  expect(restaged.body).not.toContain(SIZE);
  expect(restaged.json().layout.panes.p1.splits).not.toHaveProperty('layout');
  expect((await get('/api/layouts')).body).not.toContain(SIZE);
  expect(writes()).toEqual([]);
  calls.length = 0;

  // Unknown id: 404 before anything else, also before a name it would refuse.
  for (const body of [{ name: 'X' }, { name: '' }, { stage }, { name: 'Other', stage: { root: 'web01#1' } }]) {
    const res = await patch('/api/layouts/ly-nope', body);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: 'layout not found' });
  }
  expect(calls).toEqual([]);

  // The name before the stage, and the stage before the read: none of these reads a box, and none
  // changes the layout.
  const before = await layoutStore.getLayout(saved.id);
  const taken = await patch(`/api/layouts/${saved.id}`, { name: 'other', stage });
  expect(taken.statusCode).toBe(409);
  expect(taken.json()).toEqual({ error: 'a layout named "other" already exists' });
  const takenAndBad = await patch(`/api/layouts/${saved.id}`, { name: 'other', stage: { root: 'web01#1' } });
  expect(takenAndBad.statusCode).toBe(409);
  const badStage = await patch(`/api/layouts/${saved.id}`, { name: 'Night', stage: { root: 'web01#1', panes: {} } });
  expect(badStage.statusCode).toBe(400);
  expect(badStage.json()).toEqual({ error: 'invalid layout' });
  const nullStage = await patch(`/api/layouts/${saved.id}`, { stage: null });
  expect(nullStage.statusCode).toBe(400);
  expect(calls).toEqual([]);
  const gone = await patch(`/api/layouts/${saved.id}`, { name: 'Night', stage: { root: 'p1', focused: 'p1', panes: { p1: { box: 'gone', session: 'api' } } } });
  expect(gone.statusCode).toBe(400);
  expect(gone.json()).toEqual({ error: 'box not found' });
  expect(await layoutStore.getLayout(saved.id)).toEqual(before);
});

test('DELETE removes it, and create passes the action\'s status and body through', async () => {
  const saved = (await post('/api/layouts', morning())).json().layout;
  calls.length = 0;
  const stamp = saved.updatedAt;
  const create = (layoutId, slot, payload) => post(`/api/layouts/${layoutId}/panes/${slot}/create`, { stamp, ...payload });

  // The box's window 2 now has one pane of the three saved. Whatever else the body says, the
  // script is built from the stored record and the read made just before it.
  live[boxId] = [row('api', 0, '@1', 0, 1, 'b25d,200x50,0,0,1', 'shell'), row('api', 2, '@4', 1, 1, ONE, 'logs')];
  const made = await create(saved.id, 'p1', { what: 'splits', session: 'web', windowId: '@7', layout: FORGED, panes: 2 });
  expect(made.statusCode).toBe(200);
  expect(made.json()).toEqual({ ok: true, what: 'splits' });
  expect(writes()).toEqual([{ box: boxId, script: buildRestoreSplitsRemote('api', '@4', { add: 2, panes: 3, layout: THREE }) }]);
  calls.length = 0;

  const kind = await create(saved.id, 'p1', { what: 'everything' });
  expect([kind.statusCode, kind.json()]).toEqual([400, { error: 'unknown action' }]);
  const slot = await create(saved.id, 'p2', { what: 'window' });
  expect([slot.statusCode, slot.json()]).toEqual([404, { error: 'pane not found' }]);
  const there = await create(saved.id, 'p1', { what: 'window' });
  expect([there.statusCode, there.json()]).toEqual([409, { error: 'nothing to create' }]);
  live[boxId] = [row('api', 0, '@1', 1, 1, 'b25d,200x50,0,0,1', 'shell')];
  answer = { code: 1, stdout: '', stderr: 'create window failed: index 2 in use' };
  const failed = await create(saved.id, 'p1', { what: 'window' });
  expect([failed.statusCode, failed.json()]).toEqual([502, { error: 'create window failed: index 2 in use' }]);
  expect(writes()).toHaveLength(1);

  const removed = await del(`/api/layouts/${saved.id}`);
  expect(removed.statusCode).toBe(200);
  expect(removed.json()).toEqual({ ok: true });
  expect((await get('/api/layouts')).json()).toEqual([]);
  expect(await layoutStore.getLayout(saved.id)).toBeNull();
  expect((await del(`/api/layouts/${saved.id}`)).json()).toEqual({ ok: true });

  calls.length = 0;
  const afterDelete = await create(saved.id, 'p1', { what: 'window' });
  expect(afterDelete.statusCode).toBe(404);
  expect(afterDelete.json()).toEqual({ error: 'layout not found' });
  expect(calls).toEqual([]);
});

// The stamp is compared with the stored record and is never an argument of a builder: a body
// whose stamp is not exactly a stamp is refused before the layout is looked up, and one that is a
// stamp but not the record's is refused before the box is read.
test('a create\'s stamp is required and exact, and a stale one is 409 with nothing run', async () => {
  const saved = (await post('/api/layouts', morning())).json().layout;
  live[boxId] = [row('api', 0, '@1', 1, 1, 'b25d,200x50,0,0,1', 'shell')];
  calls.length = 0;
  const url = `/api/layouts/${saved.id}/panes/p1/create`;
  for (const stamp of [undefined, "$(tmux kill-server)", `${saved.updatedAt}'; reboot; '`, saved.updatedAt.replace('Z', '+00:00'), 42, [saved.updatedAt]]) {
    const res = await post(url, { what: 'window', ...(stamp === undefined ? {} : { stamp }) });
    expect([res.statusCode, res.json()], String(stamp)).toEqual([400, { error: 'invalid stamp' }]);
  }
  expect(calls).toEqual([]);
  const stale = await post(url, { what: 'window', stamp: new Date(0).toISOString() });
  expect([stale.statusCode, stale.json()]).toEqual([409, { error: 'layout changed' }]);
  expect(calls).toEqual([]);
  const made = await post(url, { what: 'window', stamp: saved.updatedAt });
  expect([made.statusCode, made.json()]).toEqual([200, { ok: true, what: 'window' }]);
  expect(writes()).toHaveLength(1);
  expect(JSON.stringify(calls)).not.toContain(saved.updatedAt);
  // A rename moves the stamp; a PATCH that changes nothing does not.
  const same = await patch(`/api/layouts/${saved.id}`, { name: 'Morning' });
  expect([same.statusCode, same.json().layout.updatedAt]).toEqual([200, saved.updatedAt]);
  await new Promise((resolve) => { setTimeout(resolve, 2); });
  const renamed = (await patch(`/api/layouts/${saved.id}`, { name: 'Evening' })).json().layout;
  expect(renamed.updatedAt).not.toBe(saved.updatedAt);
  calls.length = 0;
  const old = await post(url, { what: 'window', stamp: saved.updatedAt });
  expect([old.statusCode, old.json()]).toEqual([409, { error: 'layout changed' }]);
  expect(calls).toEqual([]);
});

test('without the layout store or the layout actions every route answers 503, after the login check', async () => {
  const saved = await layoutStore.addLayout({ name: 'Kept', root: 'p1', focused: 'p1', panes: { p1: { box: boxId, boxName: 'web01', session: 'api', window: null, splits: null } } });
  for (const parts of [{ withStore: false }, { withActions: false }]) {
    const off = await build(parts);
    try {
      const offCookie = await login(off);
      for (const [method, url, payload] of [
        ['GET', '/api/layouts'],
        ['POST', '/api/layouts', morning()],
        ['PATCH', `/api/layouts/${saved.id}`, { name: 'Renamed' }],
        ['DELETE', `/api/layouts/${saved.id}`],
        ['POST', `/api/layouts/${saved.id}/panes/p1/create`, { what: 'window' }],
      ]) {
        const anon = await off.inject({ method, url, ...(payload ? { payload } : {}) });
        expect(anon.statusCode, `${method} ${url}`).toBe(401);
        const res = await off.inject({ method, url, headers: { cookie: offCookie }, ...(payload ? { payload } : {}) });
        expect(res.statusCode, `${method} ${url} ${JSON.stringify(parts)}`).toBe(503);
        expect(res.json()).toEqual({ error: 'layouts unavailable' });
      }
    } finally {
      await off.close();
    }
  }
  expect(calls).toEqual([]);
  expect(await layoutStore.listLayouts()).toEqual([saved]);
});

// index.js runs only as the entrypoint, so its wiring is pinned from its source: a server built
// without the two would answer 503 on every layout route and nothing else would notice.
test('index.js builds the layout store and actions and hands both to buildServer', async () => {
  const src = await fs.readFile(new URL('../src/server/index.js', import.meta.url), 'utf8');
  expect(src).toContain('const layoutStore = createLayoutStore({ dataDir: config.dataDir });');
  expect(src).toContain("const layoutActions = createLayoutActions({ boxStore: store, layoutStore, boxActions, localShellActions, setupManager, statusPoller, localBoxId: LOCAL_BOX_ID, localSession: 'local' });");
  expect(src).toMatch(/buildServer\(\{[^\n]*\blayoutStore, layoutActions\b[^\n]*\}\);/);
});
