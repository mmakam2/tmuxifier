import { test, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { buildServer } from '../src/server/server.js';
import { createStore } from '../src/server/store.js';
import { createDeviceStore } from '../src/server/deviceStore.js';
import { hashPassword } from '../src/server/auth.js';
import { createMailHarness, mark } from './helpers/agentMailHarness.js';

// The browser routes over the real mail store, policy store and hub (the harness) and a real
// box store; only `forward` and `kick` are stubs, as they belong to the ssh layer.

let dir, h, store, app, kicks, logs;
const MAX_TOTAL = 5 * 1024 ** 3;
const route = (m, url, extra = {}) => app.inject({ method: m, url, headers: browser, ...extra });
let browser, bearer;

// `mailStore` wraps the harness's store for the one test that needs a catalogue the real store
// cannot hold (a name that fails the file name rule); every other test runs the real one.
async function boot({ withMail = true, kick = async () => { kicks++; }, mailStore = (s) => s } = {}) {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tmuxifier-mailr-'));
  h = await createMailHarness({}, { boxes: [], policies: {} });
  store = createStore({ dataDir: dir });
  // The harness hub reads h.boxes; keep it in step with the real box store.
  const mk = async (host, label) => {
    const b = await store.addBox({ host, label });
    h.boxes.push({ id: b.id, label: b.label, sessionName: b.sessionName ?? 'main' });
    return b;
  };
  const orders = await mk('192.168.1.10', 'orders');
  const billing = await mk('192.168.1.11', 'billing');
  const search = await mk('192.168.1.12', 'search');
  const config = {
    bindAddress: '127.0.0.1', port: 0, hostKeyPolicy: 'accept-new', graceSeconds: 45,
    passwordHash: await hashPassword('pw'), cookieSecret: 'test-secret', dataDir: dir,
    localShell: 'none', configPath: path.join(dir, 'config.json'),
  };
  const deviceStore = createDeviceStore({ dataDir: dir });
  kicks = 0;
  logs = [];
  const forward = { status: () => ({ state: 'up', installed: true, listening: 1 }) };
  app = buildServer({
    config, store, deviceStore,
    sessions: { open() {}, attach() {}, write() {}, resize() {}, detach() {}, close() {}, onExit() {} },
    statusChecker: { checkBox: async () => ({ reachable: true }) },
    agentMail: withMail ? { hub: h.hub, store: mailStore(h.store), policyStore: h.policyStore, forward, kick, files: h.files, maxTotalBytes: MAX_TOTAL } : null,
    log: (line) => logs.push(line),
  });
  const login = await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'pw' } });
  const c = login.cookies.find((x) => x.name === 'tmuxifier_session');
  browser = { cookie: `${c.name}=${c.value}` };
  const { token } = (await app.inject({ method: 'POST', url: '/api/devices/enroll', payload: { password: 'pw', name: 'Fold' } })).json();
  bearer = { authorization: `Bearer ${token}` };
  return { orders, billing, search };
}

afterEach(async () => {
  await app?.close();
  await h?.cleanup();
  await fs.rm(dir, { recursive: true, force: true });
});

const ROUTES = (id, tid) => [
  ['GET', '/api/mail/threads'],
  ['GET', `/api/mail/threads/${tid}`],
  ['POST', `/api/mail/threads/${tid}/close`],
  ['GET', '/api/mail/refusals'],
  ['GET', `/api/boxes/${id}/mail`],
  ['PUT', `/api/boxes/${id}/mail`],
  ['GET', '/api/mail/files'],
  ['GET', '/api/mail/files/f-aaaaaaaa'],
];

test('every mail route is 401 without a session, 403 for a device token, 404 when agentMail is null', async () => {
  const { orders } = await boot();
  const t = h.store.createThread({ starter: { boxId: orders.id, session: 'main' }, peer: { boxId: orders.id, session: 'other' } });
  for (const [m, url] of ROUTES(orders.id, t.id)) {
    expect((await app.inject({ method: m, url, payload: m === 'PUT' ? {} : undefined })).statusCode, `${m} ${url} anon`).toBe(401);
    const dev = await app.inject({ method: m, url, headers: bearer, payload: m === 'PUT' ? {} : undefined });
    expect(dev.statusCode, `${m} ${url} device`).toBe(403);
    expect(dev.json()).toEqual({ error: 'browser session required' });
  }
  // the device PUT wrote nothing
  expect(await h.policyStore.all()).toEqual({});
  await app.close(); await h.cleanup();
  const { orders: o2 } = await boot({ withMail: false });
  for (const [m, url] of ROUTES(o2.id, 't-abcdefgh')) {
    expect((await route(m, url, m === 'PUT' ? { payload: {} } : {})).statusCode, `${m} ${url} off`).toBe(404);
  }
});

test('PUT then GET round-trips the policy and returns pairs with the missing half named', async () => {
  const { orders, billing } = await boot();
  const put = await route('PUT', `/api/boxes/${orders.id}/mail`, { payload: { send: true, sendTo: [billing.id], receive: false, receiveFrom: [] } });
  expect(put.statusCode).toBe(200);
  const expected = {
    policy: { send: true, sendTo: [billing.id], receive: false, receiveFrom: [] },
    pairs: [{ boxId: billing.id, send: { ok: false, code: 'receive-off' }, receive: null }],
    status: { state: 'up', installed: true, listening: 1 },
  };
  expect(put.json()).toEqual(expected);
  expect((await route('GET', `/api/boxes/${orders.id}/mail`)).json()).toEqual(expected);
  expect(kicks).toBe(1);
  // an untouched box reads as the empty policy
  expect((await route('GET', `/api/boxes/${billing.id}/mail`)).json().policy).toEqual({ send: false, sendTo: [], receive: false, receiveFrom: [] });
  expect((await route('GET', '/api/boxes/nope/mail')).statusCode).toBe(404);
  expect((await route('PUT', '/api/boxes/nope/mail', { payload: {} })).statusCode).toBe(404);
});

test('PUT with mirror writes the counterpart on the other box in the same request', async () => {
  const { orders, billing } = await boot();
  const res = await route('PUT', `/api/boxes/${orders.id}/mail`, { payload: { send: true, sendTo: [billing.id], mirror: { sendTo: [billing.id] } } });
  expect(res.statusCode).toBe(200);
  expect((await h.policyStore.get(billing.id)).receiveFrom).toEqual([orders.id]);
  expect((await h.policyStore.get(billing.id)).receive).toBe(false);
});

test('PUT mirror is per list: a box ticked in sendTo and unticked in receiveFrom gains only the receive entry', async () => {
  const { orders, billing } = await boot();
  const payload = { send: true, sendTo: [billing.id], receive: true, receiveFrom: [billing.id], mirror: { sendTo: [billing.id], receiveFrom: [] } };
  expect((await route('PUT', `/api/boxes/${orders.id}/mail`, { payload })).statusCode).toBe(200);
  expect(await h.policyStore.get(billing.id)).toEqual({ send: false, sendTo: [], receive: false, receiveFrom: [orders.id] });
  // ...and the reverse, from billing's side towards orders.
  const back = { send: true, sendTo: [orders.id], receive: true, receiveFrom: [orders.id], mirror: { receiveFrom: [orders.id] } };
  expect((await route('PUT', `/api/boxes/${billing.id}/mail`, { payload: back })).statusCode).toBe(200);
  expect((await h.policyStore.get(orders.id)).sendTo).toEqual([billing.id]);
  expect((await h.policyStore.get(orders.id)).receiveFrom).toEqual([billing.id]); // unchanged from the first save
});

test('PUT with an unknown box id in a list is 400 and writes nothing; a bad mirror is 400', async () => {
  const { orders, billing } = await boot();
  const bad = await route('PUT', `/api/boxes/${orders.id}/mail`, { payload: { send: true, sendTo: ['ghost'] } });
  expect(bad.statusCode).toBe(400);
  expect(bad.json().error).toMatch(/unknown box: ghost/);
  expect(await h.policyStore.all()).toEqual({});
  // The bare-array form is refused too, as is a wrong inner type or an unknown key.
  for (const mirror of ['x', [1], [billing.id], null, { sendTo: 'x' }, { sendTo: [1] }, { receiveFrom: [billing.id, 2] }, { a: [] }]) {
    expect((await route('PUT', `/api/boxes/${orders.id}/mail`, { payload: { send: true, sendTo: [billing.id], mirror } })).statusCode).toBe(400);
  }
  expect((await route('PUT', `/api/boxes/${orders.id}/mail`, { payload: { send: 'yes', sendTo: 'x' } })).statusCode).toBe(400);
  expect(await h.policyStore.all()).toEqual({});
  expect(kicks).toBe(0);
});

test('PUT that removes a permission closes the thread it allowed', async () => {
  const { orders, billing } = await boot();
  await route('PUT', `/api/boxes/${orders.id}/mail`, { payload: { send: true, sendTo: [billing.id], mirror: { sendTo: [billing.id] } } });
  await route('PUT', `/api/boxes/${billing.id}/mail`, { payload: { receive: true, receiveFrom: [orders.id] } });
  const t = h.store.createThread({ starter: { boxId: orders.id, session: 'main' }, peer: { boxId: billing.id, session: 'main' } });
  h.store.addMessage(t.id, { from: 'starter', body: 'hi' });
  await route('PUT', `/api/boxes/${orders.id}/mail`, { payload: { send: true, sendTo: [], receive: false, receiveFrom: [] } });
  const after = h.store.thread(t.id);
  expect(after.state).toBe('closed');
  expect(after.reason).toBe('permission withdrawn');
});

test('threads list is newest first and carries no bodies; one thread carries them', async () => {
  const { orders, billing } = await boot();
  const mk = () => h.store.createThread({ starter: { boxId: orders.id, session: 'main' }, peer: { boxId: billing.id, session: 'main' } });
  const a = mk();
  h.clock += 10;
  const b = mk();
  h.store.addMessage(a.id, { from: 'starter', body: 'SECRET-BODY' });
  h.clock += 10;
  h.store.addMessage(b.id, { from: 'starter', body: 'other' });
  h.clock += 10;
  h.store.addMessage(a.id, { from: 'peer', body: '<b>x</b>' });
  const list = (await route('GET', '/api/mail/threads')).json();
  expect(list.threads.map((x) => x.id)).toEqual([a.id, b.id]);
  expect(JSON.stringify(list)).not.toMatch(/SECRET-BODY/);
  expect(list.threads[0]).toEqual({
    id: a.id,
    starter: { boxId: orders.id, session: 'main' }, peer: { boxId: billing.id, session: 'main' },
    state: 'open', reason: null, createdAt: a.createdAt, activeAt: expect.any(Number), count: 2, dropped: 0,
    status: expect.any(String), phase: 'active', reportedAt: null,
  });
  const one = (await route('GET', `/api/mail/threads/${a.id}`)).json().thread;
  expect(one.messages.map((m) => m.body)).toEqual(['SECRET-BODY', '<b>x</b>']);
  expect(one.messages[0]).toMatchObject({ id: expect.stringMatching(/^m-/), kind: 'task', from: 'starter', state: 'queued' });
  expect((await route('GET', '/api/mail/threads/t-aaaaaaaa')).statusCode).toBe(404);
});

test('the thread list describes the thread\'s newest message whoever sent it, and a closed thread by its short phrase', async () => {
  const { orders, billing } = await boot();
  await h.setPolicy(orders.id, { send: true, sendTo: [billing.id] });
  await h.setPolicy(billing.id, { receive: true, receiveFrom: [orders.id] });
  h.marks[orders.id] = { main: mark('working') };
  h.marks[billing.id] = { main: mark('working') };
  const O = { boxId: orders.id, session: 'main' };
  const B = { boxId: billing.id, session: 'main' };
  const sent = await h.hub.send(O, 'billing/main', 'ping');
  expect(sent).toMatchObject({ ok: true });
  await h.hub.reply(B, sent.threadId, 'pong');
  await h.hub.inbox(O); // the starter has the reply
  h.clock += 12_000;
  const row = async () => (await route('GET', '/api/mail/threads')).json().threads[0];
  const reportedAt = h.clock - 12_000;
  // An agent on orders would read "nothing new since the last reply"; the operator reads that the
  // other side reported back, and when.
  expect(await row()).toMatchObject({ status: 'billing/main reported back', phase: 'active', reportedAt });
  h.clock += 7_200_000;
  expect(await row()).toMatchObject({ state: 'open', status: 'billing/main reported back', phase: 'finished', reportedAt });
  await route('POST', `/api/mail/threads/${sent.threadId}/close`);
  expect(await row()).toMatchObject({ status: 'closed by the operator', phase: 'finished', reportedAt: null });
});

test('the thread list counts messages, never Tmuxifier\'s own notes', async () => {
  const { orders, billing } = await boot();
  const t = h.store.createThread({ starter: { boxId: orders.id, session: 'main' }, peer: { boxId: billing.id, session: 'main' } });
  h.store.addMessage(t.id, { from: 'starter', body: 'ping' });
  h.store.addMessage(t.id, { from: 'peer', body: 'pong' });
  h.store.addNote(t.id, 'turn-ended');
  const [row] = (await route('GET', '/api/mail/threads')).json().threads;
  expect(row.count).toBe(2);
  // the thread itself still shows the note
  expect((await route('GET', `/api/mail/threads/${t.id}`)).json().thread.messages).toHaveLength(3);
});

test('close is 200 once and 404 the second time; a malformed id is 404 without a lookup', async () => {
  const { orders, billing } = await boot();
  const t = h.store.createThread({ starter: { boxId: orders.id, session: 'main' }, peer: { boxId: billing.id, session: 'main' } });
  const first = await route('POST', `/api/mail/threads/${t.id}/close`);
  expect(first.statusCode).toBe(200);
  expect(first.json()).toEqual({ ok: true });
  expect(h.store.thread(t.id)).toMatchObject({ state: 'closed', reason: 'operator' });
  expect((await route('POST', `/api/mail/threads/${t.id}/close`)).statusCode).toBe(404);
  for (const bad of ['..%2Fx', '__proto__', 'T-ABCDEFGH', 't-short']) {
    expect((await route('POST', `/api/mail/threads/${bad}/close`)).statusCode, bad).toBe(404);
    expect((await route('GET', `/api/mail/threads/${bad}`)).statusCode, bad).toBe(404);
  }
});

test('refusals are listed newest first', async () => {
  const { orders } = await boot();
  const from = { boxId: orders.id, session: 'main' };
  h.store.addRefusal({ from, target: 'one', reason: 'send-off' });
  h.clock += 5;
  h.store.addRefusal({ from, target: 'two', reason: 'receive-off' });
  const { refusals } = (await route('GET', '/api/mail/refusals')).json();
  expect(refusals.map((r) => r.target)).toEqual(['two', 'one']);
  expect(refusals[0]).toEqual({ at: expect.any(Number), from, target: 'two', reason: 'receive-off' });
});

test('ui-config reports agentMail true when wired and false when not', async () => {
  await boot();
  expect((await route('GET', '/api/ui-config')).json().agentMail).toBe(true);
  await app.close(); await h.cleanup();
  await boot({ withMail: false });
  expect((await route('GET', '/api/ui-config')).json().agentMail).toBe(false);
});

test('GET /api/boxes carries no mail policy', async () => {
  const { orders, billing } = await boot();
  await route('PUT', `/api/boxes/${orders.id}/mail`, { payload: { send: true, sendTo: [billing.id] } });
  const body = (await route('GET', '/api/boxes')).body;
  expect(body).not.toMatch(/sendTo|receiveFrom|"send"|mail/i);
});

test('a box PATCH that changes a connection field kicks a mail sync at once; any other change does not', async () => {
  const { orders } = await boot();
  const patch = (payload) => route('PATCH', `/api/boxes/${orders.id}`, { payload });
  expect((await patch({ label: 'orders-renamed' })).statusCode).toBe(200);
  expect((await patch({ sessionName: 'work' })).statusCode).toBe(200);
  expect((await patch({ host: '192.168.1.10' })).statusCode).toBe(200); // the same host: not a change
  await new Promise((r) => setImmediate(r));
  expect(kicks).toBe(0);
  let n = 0;
  for (const change of [{ host: '192.168.1.20' }, { user: 'deploy' }, { port: 2222 }, { proxyJump: 'jump.example.com' }]) {
    const res = await patch(change);
    expect(res.statusCode, JSON.stringify(change)).toBe(200);
    await new Promise((r) => setImmediate(r));
    expect(kicks, JSON.stringify(change)).toBe(++n);
  }
  // A rejected patch changes nothing and kicks nothing.
  expect((await patch({ host: 'bad host;id' })).statusCode).toBe(400);
  await new Promise((r) => setImmediate(r));
  expect(kicks).toBe(4);
});

test('a box PATCH that changes a connection field clears the hub\'s observations of the box before the kick', async () => {
  const calls = [];
  const { orders } = await boot({ kick: async () => { calls.push(['kick']); } });
  const real = h.hub.boxReaddressed;
  h.hub.boxReaddressed = (id) => { calls.push(['readdressed', id]); return real(id); };
  const patch = (payload) => route('PATCH', `/api/boxes/${orders.id}`, { payload });
  expect((await patch({ label: 'orders-renamed' })).statusCode).toBe(200);
  expect((await patch({ sessionName: 'work' })).statusCode).toBe(200);
  await new Promise((r) => setImmediate(r));
  expect(calls).toEqual([]);
  expect((await patch({ port: 2222 })).statusCode).toBe(200);
  await new Promise((r) => setImmediate(r));
  expect(calls).toEqual([['readdressed', orders.id], ['kick']]);
});

test('a box PATCH answers normally when the mail kick fails, and when messaging is off', async () => {
  const { orders: o2 } = await boot({ kick: async () => { kicks++; throw new Error('boxes unreadable'); } });
  const res = await route('PATCH', `/api/boxes/${o2.id}`, { payload: { host: '192.168.1.21' } });
  expect(res.statusCode).toBe(200);
  expect(res.json().host).toBe('192.168.1.21');
  await new Promise((r) => setImmediate(r));
  expect(kicks).toBe(1);
  expect(logs).toEqual(['[tmuxifier] agent mail kick failed: boxes unreadable']);
  await app.close(); await h.cleanup();
  const { orders: o3 } = await boot({ withMail: false });
  expect((await route('PATCH', `/api/boxes/${o3.id}`, { payload: { host: '192.168.1.22' } })).statusCode).toBe(200);
});

test('none of the mail routes is in DEVICE_ALLOWED_ROUTES', async () => {
  const src = await fs.readFile(new URL('../src/server/server.js', import.meta.url), 'utf8');
  const m = /const DEVICE_ALLOWED_ROUTES = Object\.freeze\(new Set\(\[([\s\S]*?)\]\)\);/.exec(src);
  expect(m).not.toBeNull();
  const entries = [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
  expect(entries.length).toBeGreaterThan(10);
  expect(entries.filter((e) => e.includes('/mail'))).toEqual([]);
});

// ---- attached files: the catalogue and the download (attachments design 5.7) ----
// Files come from agents on other machines. They reach the stores through the real hub (staged,
// then sent or replied), so the routes are read over the same entries the agents made.

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(Array.from({ length: 300 }, (_, i) => i % 256))]);
const HTML = Buffer.from('<!doctype html><html><body><script>document.title = "pwned"</script><h1>report</h1></body></html>\n');
const PATCH = Buffer.from('--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new\n');
const FILE_KEYS = ['at', 'fetchCount', 'from', 'id', 'lastFetchAt', 'messageId', 'name', 'removed', 'sha256', 'size', 'state', 'threadId', 'to', 'type'];
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

// orders and billing may message each other, and both have an agent on `main`.
async function pair({ orders, billing }) {
  await h.setPolicy(orders.id, { send: true, sendTo: [billing.id], receive: true, receiveFrom: [billing.id] });
  await h.setPolicy(billing.id, { send: true, sendTo: [orders.id], receive: true, receiveFrom: [orders.id] });
  h.marks[orders.id] = { main: mark('working') };
  h.marks[billing.id] = { main: mark('working') };
  return { O: { boxId: orders.id, session: 'main' }, B: { boxId: billing.id, session: 'main' } };
}
async function sendFiles(O, target, body, files) {
  const ids = [];
  for (const [name, bytes] of files) ids.push(await h.stage(O, name, bytes));
  const r = await h.hub.send(O, target, body, { files: ids });
  expect(r.ok, r.text).toBe(true);
  return { threadId: r.threadId, ids };
}
async function replyFiles(B, threadId, body, files) {
  const ids = [];
  for (const [name, bytes] of files) ids.push(await h.stage(B, name, bytes));
  const r = await h.hub.reply(B, threadId, body, { files: ids });
  expect(r.ok, r.text).toBe(true);
  return ids;
}

test('GET /api/mail/files lists every file newest first, with the sender and the receiver of its message, the pool used and the limit', async () => {
  const boxes = await boot();
  const { O, B } = await pair(boxes);
  expect((await route('GET', '/api/mail/files')).json()).toEqual({ used: 0, limit: MAX_TOTAL, files: [] });

  const first = await sendFiles(O, 'billing/main', 'the screenshot and the report', [['shot.png', PNG], ['report.html', HTML]]);
  const sentAt = h.clock;
  h.clock += 5_000;
  const [patchId] = await replyFiles(B, first.threadId, 'here is the fix', [['fix.patch', PATCH]]);
  const repliedAt = h.clock;
  h.clock += 5_000;
  h.store.noteFetch(first.ids[0], B);
  const fetchedAt = h.clock;
  h.clock += 5_000;
  h.store.noteFetch(first.ids[0], B);
  const refetchedAt = h.clock;

  const res = await route('GET', '/api/mail/files');
  expect(res.statusCode).toBe(200);
  const body = res.json();
  expect(body.used).toBe(PNG.length + HTML.length + PATCH.length);
  expect(body.limit).toBe(MAX_TOTAL);
  // newest message first; a message's files keep their order
  expect(body.files.map((f) => f.id)).toEqual([patchId, first.ids[0], first.ids[1]]);
  expect(body.files[0]).toEqual({
    id: patchId, name: 'fix.patch', size: PATCH.length, type: 'text', sha256: sha(PATCH),
    removed: null, fetchCount: 0, lastFetchAt: null,
    threadId: first.threadId, messageId: h.store.thread(first.threadId).messages[1].id, at: repliedAt,
    from: B, to: O, state: expect.stringMatching(/^(queued|handed|delivered|dropped)$/),
  });
  expect(body.files[1]).toEqual({
    id: first.ids[0], name: 'shot.png', size: PNG.length, type: 'image/png', sha256: sha(PNG),
    removed: null, fetchCount: 2, lastFetchAt: refetchedAt,
    threadId: first.threadId, messageId: h.store.thread(first.threadId).messages[0].id, at: sentAt,
    from: O, to: B, state: expect.stringMatching(/^(queued|handed|delivered|dropped)$/),
  });
  expect(fetchedAt).toBeLessThan(refetchedAt);
  expect(body.files[1].state).toBe(h.store.thread(first.threadId).messages[0].state);
  expect(body.files[2]).toMatchObject({ id: first.ids[1], name: 'report.html', from: O, to: B });
  // nothing beyond the listed keys: not the fetch log, no path
  for (const f of body.files) expect(Object.keys(f).sort()).toEqual(FILE_KEYS);
  expect(JSON.stringify(body)).not.toContain(h.dir);
});

test('a removed file stays in the list with its reason, and no longer counts as used', async () => {
  const boxes = await boot();
  const { O } = await pair(boxes);
  const old = await sendFiles(O, 'billing/main', 'first', [['shot.png', PNG]]);
  h.clock += 2 * 60 * 60 * 1000;
  const young = await sendFiles(O, 'billing/main', 'second', [['notes.txt', PATCH]]);
  // room for one more byte under a limit the pool already fills: the old file goes, the young one stays
  const room = h.store.makeFileRoom(1, PNG.length + PATCH.length);
  expect(room).toEqual({ ok: true, removed: [old.ids[0]] });
  const body = (await route('GET', '/api/mail/files')).json();
  expect(body.used).toBe(PATCH.length);
  expect(body.files.map((f) => [f.id, f.removed])).toEqual([[young.ids[0], null], [old.ids[0], 'storage limit']]);
});

test('GET /api/mail/threads/:id carries the full file entries of its messages', async () => {
  const boxes = await boot();
  const { O, B } = await pair(boxes);
  const sent = await sendFiles(O, 'billing/main', 'look at this', [['shot.png', PNG]]);
  await h.hub.reply(B, sent.threadId, 'no files here');
  h.store.noteFetch(sent.ids[0], B);
  const { messages } = (await route('GET', `/api/mail/threads/${sent.threadId}`)).json().thread;
  expect(messages[0].files).toEqual([{
    id: sent.ids[0], name: 'shot.png', size: PNG.length, type: 'image/png', sha256: sha(PNG),
    fetches: [{ boxId: B.boxId, session: 'main', at: h.clock }], fetchCount: 1,
  }]);
  expect(Object.hasOwn(messages[1], 'files')).toBe(false);
});

test('a download is the stored bytes, as an attachment with an opaque type, uncacheable and unsniffable', async () => {
  const boxes = await boot();
  const { O } = await pair(boxes);
  // Larger than one stream chunk and every byte value, so the body is not a string in disguise.
  const big = Buffer.concat([PNG, crypto.randomBytes(700 * 1024)]);
  const { ids: [id] } = await sendFiles(O, 'billing/main', 'a big one', [['shot.png', big]]);
  const res = await route('GET', `/api/mail/files/${id}`);
  expect(res.statusCode).toBe(200);
  expect(res.headers['content-type']).toBe('application/octet-stream');
  expect(res.headers['content-disposition']).toBe('attachment; filename="shot.png"');
  expect(res.headers['x-content-type-options']).toBe('nosniff');
  expect(res.headers['content-length']).toBe(String(big.length));
  expect(res.headers['cache-control']).toBe('no-store');
  expect(Buffer.compare(res.rawPayload, big)).toBe(0);
});

test('an HTML file downloads as an opaque attachment, never as a page', async () => {
  const boxes = await boot();
  const { O } = await pair(boxes);
  const { ids: [id] } = await sendFiles(O, 'billing/main', 'the report', [['report.html', HTML]]);
  const res = await route('GET', `/api/mail/files/${id}`);
  expect(res.statusCode).toBe(200);
  expect(res.headers['content-type']).toBe('application/octet-stream');
  expect(res.headers['content-disposition']).toBe('attachment; filename="report.html"');
  expect(res.headers['content-disposition']).not.toMatch(/inline/i);
  expect(res.headers['x-content-type-options']).toBe('nosniff');
  expect(Buffer.compare(res.rawPayload, HTML)).toBe(0);
});

test("the operator's download is not an agent fetch: the file's fetch log does not change", async () => {
  const boxes = await boot();
  const { O } = await pair(boxes);
  const { ids: [id] } = await sendFiles(O, 'billing/main', 'a file', [['shot.png', PNG]]);
  expect((await route('GET', `/api/mail/files/${id}`)).statusCode).toBe(200);
  expect(h.store.findFile(id).file).toMatchObject({ fetches: [], fetchCount: 0 });
  expect((await route('GET', '/api/mail/files')).json().files[0]).toMatchObject({ fetchCount: 0, lastFetchAt: null });
});

test('a download is 404 for a malformed id, an unknown one, a removed one and bytes gone from the disk', async () => {
  const boxes = await boot();
  const { O } = await pair(boxes);
  const gone = await sendFiles(O, 'billing/main', 'one', [['shot.png', PNG]]);
  h.clock += 2 * 60 * 60 * 1000;
  const kept = await sendFiles(O, 'billing/main', 'two', [['notes.txt', PATCH]]);
  const lost = await sendFiles(O, 'billing/main', 'three', [['lost.txt', PATCH]]);
  const cutOff = await sendFiles(O, 'billing/main', 'four', [['cut.txt', PATCH]]);
  const unknown = { error: 'unknown file' };
  const get = (id) => route('GET', `/api/mail/files/${id}`);

  for (const bad of ['..%2Fx', '..%2F..%2Fetc%2Fpasswd', 't-abcdefgh', 'm-abcdefgh', 'F-ABCDEFGH', 'f-short', 'f-abcdefghi', '__proto__', 'f-lllllll1']) {
    const res = await get(bad);
    expect(res.statusCode, bad).toBe(404);
    expect(res.json(), bad).toEqual(unknown);
  }
  // well formed, but no message names it
  const nobody = await get('f-aaaaaaaa');
  expect(nobody.statusCode).toBe(404);
  expect(nobody.json()).toEqual(unknown);

  // removed for space: the entry says so even though the bytes are still on disk here
  expect(h.store.makeFileRoom(1, PNG.length + 3 * PATCH.length)).toEqual({ ok: true, removed: [gone.ids[0]] });
  expect(await fs.stat(h.files.pathOf(gone.ids[0]))).toBeTruthy();
  const removed = await get(gone.ids[0]);
  expect(removed.statusCode).toBe(404);
  expect(removed.json()).toEqual(unknown);

  // the entry is live but its bytes are not there
  await fs.unlink(h.files.pathOf(lost.ids[0]));
  const missing = await get(lost.ids[0]);
  expect(missing.statusCode).toBe(404);
  expect(missing.json()).toEqual(unknown);
  expect(missing.headers['content-disposition']).toBeUndefined();

  // ...or are not the bytes its entry names (a length that disagrees would break the response)
  await fs.writeFile(h.files.pathOf(cutOff.ids[0]), PATCH.subarray(0, 5));
  const cut = await get(cutOff.ids[0]);
  expect(cut.statusCode).toBe(404);
  expect(cut.json()).toEqual(unknown);
  expect(logs).toEqual([`[tmuxifier] agent mail: the bytes of ${cutOff.ids[0]} are not the ${PATCH.length} its catalogue entry names`]);

  // and a file that is there still downloads
  expect((await get(kept.ids[0])).statusCode).toBe(200);
});

test('a download whose stored name does not pass the file name rule is 404, never a header', async () => {
  const hostile = { id: 'f-aaaaaaaa', name: 'x"; filename*=UTF-8\'\'evil.html', size: 3, type: 'text', sha256: 'a'.repeat(64), fetches: [], fetchCount: 0 };
  await boot({
    mailStore: (s) => ({ ...s, findFile: (id) => (id === hostile.id ? { threadId: 't-aaaaaaaa', messageId: 'm-aaaaaaaa', from: 'starter', state: 'queued', file: hostile } : s.findFile(id)) }),
  });
  await fs.writeFile(h.files.pathOf(hostile.id), 'abc');
  const res = await route('GET', `/api/mail/files/${hostile.id}`);
  expect(res.statusCode).toBe(404);
  expect(res.json()).toEqual({ error: 'unknown file' });
  expect(res.headers['content-disposition']).toBeUndefined();
});
