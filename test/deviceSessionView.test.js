import { test, expect, beforeEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildServer } from '../src/server/server.js';
import { createStore } from '../src/server/store.js';
import { createBoxActions } from '../src/server/boxActions.js';
import { hashPassword } from '../src/server/auth.js';
import { createDeviceStore } from '../src/server/deviceStore.js';
import { createPasskeyStore } from '../src/server/passkeyStore.js';
import { terminalKey } from '../src/server/sessions.js';

// A device's session switch is that device's own view of the box.
//
// The phone app can only show "the box's session", so it switches session with
// PATCH /api/boxes/:id { sessionName }, and it does that on its own whenever an
// agent in another session is opened from a row or a notification. That PATCH
// used to rewrite the box's default: tapping a notification about a worker made
// `worker-<project>-<n>` the default for every browser pane, and the pane's
// Reconnect then led there. Now the server keeps the choice with the device.
// The box's default changes only through a browser session (Edit Box).

let app, dir, store, deviceStore, boxId, remotes, gone, closed, sizedCalls, snapshot;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tmuxifier-view-'));
  remotes = [];
  // Sessions whose capture fails as tmux fails it for a session that is not there.
  gone = new Set();
  // Real createBoxActions over a fake ssh transport: the argv building, quoting
  // and parsing are the real code, and the screen names the session it came from.
  const run = async (argv) => {
    const remote = argv[argv.length - 1];
    remotes.push(remote);
    const target = /-t '=([A-Za-z0-9_-]+):/.exec(remote)?.[1];
    if (remote.includes('capture-pane')) {
      if (gone.has(target)) return { code: 1, stdout: '', stderr: `can't find session: ${target}` };
      return { code: 0, stdout: `80 24 0 0 0 0 0 %1\nscreen of ${target}\n`, stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  const boxActions = createBoxActions({ run, runStdin: run, hostKeyPolicy: 'accept-new', controlDir: dir });
  store = createStore({ dataDir: dir });
  boxId = (await store.addBox({ label: 'b1', host: '192.168.1.10', user: 'u', sessionName: 'main' })).id;
  closed = { groups: [], keys: [] };
  sizedCalls = [];
  const sessions = {
    open() {}, attach() {}, write() {}, resize() {}, detach() {}, close() {}, onExit() {},
    closeGroup(group, kind) { closed.groups.push([group, kind]); },
    closeKey(key) { closed.keys.push(key); },
    ensureSizedViewer(args) { sizedCalls.push(args); return {}; },
  };
  snapshot = {};
  deviceStore = createDeviceStore({ dataDir: dir });
  app = buildServer({
    config: {
      bindAddress: '127.0.0.1', port: 0, hostKeyPolicy: 'accept-new', graceSeconds: 45,
      passwordHash: await hashPassword('pw'), cookieSecret: 'test-secret', dataDir: dir,
      localShell: 'none', configPath: path.join(dir, 'config.json'),
    },
    store, sessions, boxActions, deviceStore,
    statusChecker: { checkBox: async () => ({ reachable: true }), listSessions: async () => ({ reachable: true, sessions: [] }) },
    statusPoller: { getSnapshot: () => snapshot },
    setupManager: { currentForBox: () => null },
    passkeyStore: createPasskeyStore({ dataDir: dir }),
  });
});

async function browser() {
  const res = await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'pw' } });
  const c = res.cookies.find((x) => x.name === 'tmuxifier_session');
  return { cookie: `${c.name}=${c.value}` };
}
async function device(name) {
  const res = await app.inject({ method: 'POST', url: '/api/devices/enroll', payload: { password: 'pw', name } });
  return { id: res.json().id, h: { authorization: `Bearer ${res.json().token}` } };
}
const sessionOfBox = async (h) => (await app.inject({ method: 'GET', url: '/api/boxes', headers: h })).json().find((b) => b.id === boxId).sessionName;
const switchTo = (h, sessionName) => app.inject({ method: 'PATCH', url: `/api/boxes/${boxId}`, headers: h, payload: { sessionName } });
const pane = (h, q = '') => app.inject({ method: 'GET', url: `/api/boxes/${boxId}/pane${q}`, headers: h });

test('a device\'s session switch leaves the box\'s default, the browser and other devices where they were', async () => {
  const phone = await device('Fold');
  const tablet = await device('Tab');
  const res = await switchTo(phone.h, 'worker-site-1');
  expect(res.statusCode).toBe(200);
  // The app reads the answer as the box it now shows.
  expect(res.json()).toMatchObject({ id: boxId, label: 'b1', sessionName: 'worker-site-1' });

  expect((await store.getBox(boxId)).sessionName).toBe('main');
  expect(await sessionOfBox(await browser())).toBe('main');
  expect(await sessionOfBox(tablet.h)).toBe('main');
  expect(await sessionOfBox(phone.h)).toBe('worker-site-1');
  // No browser terminal is dropped: they never left their session.
  expect(closed.groups).toEqual([]);
  // The phone's own sizing client is, so it never keeps the session it left at phone size.
  expect(closed.keys).toEqual([terminalKey(boxId, `app-${phone.id}`)]);
});

test('a device with a view reads and types into that session, and nobody else does', async () => {
  const phone = await device('Fold');
  const tablet = await device('Tab');
  const b = await browser();
  await switchTo(phone.h, 'worker-site-1');

  const mine = (await pane(phone.h)).json();
  expect(mine).toMatchObject({ content: 'screen of worker-site-1', sessionName: 'worker-site-1' });
  expect((await pane(tablet.h)).json()).toMatchObject({ content: 'screen of main', sessionName: 'main' });
  expect((await pane(b)).json()).toMatchObject({ content: 'screen of main', sessionName: 'main' });

  const keysOf = async (h, payload) => {
    remotes.length = 0;
    const r = await app.inject({ method: 'POST', url: `/api/boxes/${boxId}/keys`, headers: h, payload });
    expect(r.statusCode).toBe(200);
    return remotes.join('\n');
  };
  expect(await keysOf(phone.h, { text: 'hello' })).toContain("'=worker-site-1:");
  expect(await keysOf(phone.h, { key: 'Enter' })).toContain("'=worker-site-1:");
  expect(await keysOf(phone.h, { wheel: 'up' })).toContain("'=worker-site-1:");
  for (const h of [tablet.h, b]) {
    const sent = await keysOf(h, { text: 'hello' });
    expect(sent).toContain("'=main:");
    expect(sent).not.toContain('worker-site-1');
  }
});

test('switching back to the box\'s default clears the view', async () => {
  const phone = await device('Fold');
  await switchTo(phone.h, 'worker-site-1');
  const back = await switchTo(phone.h, 'main');
  expect(back.statusCode).toBe(200);
  expect(back.json().sessionName).toBe('main');
  expect(await deviceStore.views(phone.id)).toEqual({});
  expect((await pane(phone.h)).json().sessionName).toBe('main');
});

test('a device may send nothing but a valid sessionName, and a refused switch stores nothing', async () => {
  const phone = await device('Fold');
  for (const sessionName of ['two words', "x'; id", '', 'x'.repeat(65), 7, null]) {
    const res = await switchTo(phone.h, sessionName);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/session name/);
  }
  const more = await app.inject({ method: 'PATCH', url: `/api/boxes/${boxId}`, headers: phone.h, payload: { sessionName: 'ops', startupCommand: 'id' } });
  expect(more.statusCode).toBe(403);
  const none = await app.inject({ method: 'PATCH', url: '/api/boxes/nope', headers: phone.h, payload: { sessionName: 'ops' } });
  expect(none.statusCode).toBe(400);
  expect(none.json().error).toBe('box not found');
  expect(await deviceStore.views(phone.id)).toEqual({});
  expect((await store.getBox(boxId)).sessionName).toBe('main');
});

test('a browser session still changes the box\'s default, for every pane and for a device with no view', async () => {
  const phone = await device('Fold');
  const b = await browser();
  const res = await switchTo(b, 'ops');
  expect(res.statusCode).toBe(200);
  expect((await store.getBox(boxId)).sessionName).toBe('ops');
  expect(closed.groups).toEqual([[boxId, 'terminal']]);
  expect(await sessionOfBox(phone.h)).toBe('ops');
  expect((await pane(phone.h)).json().sessionName).toBe('ops');
});

test('when the session a device was viewing has ended, its next read is the box\'s default and the view is gone', async () => {
  const phone = await device('Fold');
  await switchTo(phone.h, 'worker-site-1');
  gone.add('worker-site-1');
  // The box was read since: it is up, and the session is not on it.
  snapshot = { [boxId]: { reachable: true, tmux: true, sessions: [{ name: 'main' }] } };
  const res = await pane(phone.h);
  expect(res.statusCode).toBe(200);
  expect(res.json()).toMatchObject({ content: 'screen of main', sessionName: 'main' });
  expect(await deviceStore.views(phone.id)).toEqual({});
  expect(await sessionOfBox(phone.h)).toBe('main');
  expect((await store.getBox(boxId)).sessionName).toBe('main');
});

test('a failed read keeps the view unless the box was seen up without that session', async () => {
  const phone = await device('Fold');
  await switchTo(phone.h, 'worker-site-1');
  gone.add('worker-site-1');
  const kept = async (entry) => {
    snapshot = entry === undefined ? {} : { [boxId]: entry };
    expect((await pane(phone.h)).statusCode).toBe(502);
    expect({ ...(await deviceStore.views(phone.id)) }).toEqual({ [boxId]: 'worker-site-1' });
  };
  await kept(undefined);                                                                       // never read
  await kept({ reachable: true, tmux: true, sessions: [{ name: 'main' }, { name: 'worker-site-1' }] }); // still listed
  await kept({ reachable: false, sessions: [] });                                              // box down
  await kept({ reachable: true, tmux: true, inUse: true, sessions: [] });                      // not a real listing
  await kept({ reachable: true, needsAuth: true, sessions: [] });
  await kept({ reachable: true, tmux: true });                                                 // no listing at all
  await kept({ reachable: true, tmux: true, sessions: Array.from({ length: 200 }, (_, i) => ({ name: `s${i}` })) }); // capped
  // tmux not running on a box that answered: every session has ended.
  snapshot = { [boxId]: { reachable: true, tmux: false, sessions: [] } };
  gone.add('main');
  expect((await pane(phone.h)).statusCode).toBe(502); // the default is not there either
  expect(await deviceStore.views(phone.id)).toEqual({});
});

test('keys for a view whose session has ended fail; they are never typed into the box\'s default', async () => {
  const phone = await device('Fold');
  await switchTo(phone.h, 'worker-site-1');
  gone.add('worker-site-1');
  snapshot = { [boxId]: { reachable: true, tmux: true, sessions: [{ name: 'main' }] } };
  remotes.length = 0;
  await app.inject({ method: 'POST', url: `/api/boxes/${boxId}/keys`, headers: phone.h, payload: { text: 'rm -rf x' } });
  expect(remotes.join('\n')).toContain("'=worker-site-1:");
  expect(remotes.join('\n')).not.toContain("'=main:");
});

test('a device\'s sizing client attaches to a view without ever creating it', async () => {
  const phone = await device('Fold');
  await pane(phone.h, '?cols=48&rows=90');
  expect(sizedCalls.at(-1)).toMatchObject({ session: 'main', clientId: phone.id, attachOnly: false });
  await switchTo(phone.h, 'worker-site-1');
  await pane(phone.h, '?cols=48&rows=90');
  expect(sizedCalls.at(-1)).toMatchObject({ session: 'worker-site-1', clientId: phone.id, attachOnly: true });
});

test('a view that names the box\'s default again is no view: the default wins when it changes', async () => {
  const phone = await device('Fold');
  await switchTo(phone.h, 'ops');
  await switchTo(await browser(), 'ops');
  expect((await pane(phone.h)).json().sessionName).toBe('ops');
  expect(sizedCalls.length).toBe(0);
  await pane(phone.h, '?cols=48&rows=90');
  expect(sizedCalls.at(-1)).toMatchObject({ session: 'ops', attachOnly: false });
});
