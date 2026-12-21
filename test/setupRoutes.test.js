import { test, expect, beforeEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildServer } from '../src/server/server.js';
import { hashPassword } from '../src/server/auth.js';

const BOX = { id: 'b1', label: 'web', host: '192.168.1.10', user: 'root', sessionName: 'web', source: 'manual', tags: [] };

function fakeSetupManager() {
  const jobs = new Map();
  return {
    _started: [],
    start(box, options) {
      this._started.push({ box, options });
      const j = { id: 'j1', boxId: box.id, boxLabel: box.label, status: 'running', phase: 'running', options, log: '', error: null, createdAt: 'now', finishedAt: null };
      jobs.set(j.id, j);
      const { log, ...s } = j; return s;
    },
    getJob(id) { return jobs.get(id); },
    currentForBox(boxId) { return [...jobs.values()].find((j) => j.boxId === boxId) || null; },
    listJobs() { return [...jobs.values()].map(({ log, ...s }) => s); },
    markInteractiveResult() {}, cancelForBox() {},
  };
}

let app, sm;
beforeEach(async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tmuxifier-setupr-'));
  sm = fakeSetupManager();
  const config = {
    bindAddress: '127.0.0.1', port: 0, hostKeyPolicy: 'accept-new', graceSeconds: 45,
    passwordHash: await hashPassword('pw'), cookieSecret: 'test-secret', dataDir: dir,
    localShell: 'none', configPath: path.join(dir, 'config.json'),
  };
  const store = { getBox: async (id) => (id === BOX.id ? BOX : null), removeBox: async () => {} };
  const sessions = { open() {}, attach() {}, write() {}, resize() {}, detach() {}, close() {}, onExit() {} };
  const statusChecker = { checkBox: async () => ({ reachable: true }) };
  app = buildServer({ config, store, sessions, statusChecker, setupManager: sm });
});

async function headers() {
  const res = await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'pw' } });
  const c = res.cookies.find((x) => x.name === 'tmuxifier_session');
  return { cookie: `${c.name}=${c.value}` };
}

test('POST /api/boxes/:id/setup starts a job (201) with resolved tools', async () => {
  const h = await headers();
  const res = await app.inject({ method: 'POST', url: '/api/boxes/b1/setup', headers: h, payload: { ohMyTmux: true, tools: 'git,curl' } });
  expect(res.statusCode).toBe(201);
  expect(sm._started[0].options.ohMyTmux).toBe(true);
  expect(sm._started[0].options.tools).toEqual(expect.arrayContaining(['git', 'curl']));
});

test('POST rejects unknown tool ids with 400', async () => {
  const h = await headers();
  const res = await app.inject({ method: 'POST', url: '/api/boxes/b1/setup', headers: h, payload: { tools: 'not-a-real-tool' } });
  expect(res.statusCode).toBe(400);
});

test('POST 404 for an unknown box', async () => {
  const h = await headers();
  const res = await app.inject({ method: 'POST', url: '/api/boxes/nope/setup', headers: h, payload: { tools: '' } });
  expect(res.statusCode).toBe(404);
});

test('GET /api/boxes/:id/setup returns 204 when no job, then the job', async () => {
  const h = await headers();
  let res = await app.inject({ method: 'GET', url: '/api/boxes/b1/setup', headers: h });
  expect(res.statusCode).toBe(204);
  await app.inject({ method: 'POST', url: '/api/boxes/b1/setup', headers: h, payload: { tools: '' } });
  res = await app.inject({ method: 'GET', url: '/api/boxes/b1/setup', headers: h });
  expect(res.statusCode).toBe(200);
  expect(JSON.parse(res.body).boxId).toBe('b1');
});

test('setup routes require auth', async () => {
  expect((await app.inject({ method: 'GET', url: '/api/setup' })).statusCode).toBe(401);
  expect((await app.inject({ method: 'POST', url: '/api/boxes/b1/setup', payload: {} })).statusCode).toBe(401);
});

test('setup route forwards seedAiAuth', async () => {
  const h = await headers();
  const res = await app.inject({ method: 'POST', url: `/api/boxes/${BOX.id}/setup`, headers: h, payload: { seedAiAuth: true } });
  expect(res.statusCode).toBe(201);
  expect(sm._started[0].options.seedAiAuth).toBe(true);
});

test('setup route defaults seedAiAuth to false', async () => {
  const h = await headers();
  await app.inject({ method: 'POST', url: `/api/boxes/${BOX.id}/setup`, headers: h, payload: { ohMyTmux: true } });
  expect(sm._started[0].options.seedAiAuth).toBe(false);
});

// B1 (2026-07-29 review): the box modal's "Push Claude Code statusline"
// checkbox posts claudeStatusline, but the route never forwarded it, so
// normalizeOptions coerced the missing key to false and the statusline phase
// never ran — the checkbox had been a no-op since it shipped in v1.13.2.
test('setup route forwards claudeStatusline', async () => {
  const h = await headers();
  const res = await app.inject({ method: 'POST', url: `/api/boxes/${BOX.id}/setup`, headers: h, payload: { claudeStatusline: true } });
  expect(res.statusCode).toBe(201);
  expect(sm._started[0].options.claudeStatusline).toBe(true);
});

test('setup route defaults claudeStatusline to false', async () => {
  const h = await headers();
  await app.inject({ method: 'POST', url: `/api/boxes/${BOX.id}/setup`, headers: h, payload: { ohMyTmux: true } });
  expect(sm._started[0].options.claudeStatusline).toBe(false);
});

// The route builds its options object by hand, field by field — the same shape
// of omission that once let the Add/Edit Box modal's statusline checkbox run a
// job that never pushed anything (see the setupStartPayload comment). This test
// is the guard for the two newest fields on that list.
test('a selected saved script rides the setup body through to the manager', async () => {
  const h = await headers();
  const res = await app.inject({
    method: 'POST', url: `/api/boxes/${BOX.id}/setup`, headers: h,
    payload: { tools: [], scriptId: 'fs-1', scriptName: 'bootstrap' },
  });
  expect(res.statusCode).toBe(201);
  expect(sm._started[0].options.scriptId).toBe('fs-1');
  expect(sm._started[0].options.scriptName).toBe('bootstrap');
});

test('a setup body with no script selection forwards undefined, not a stray value', async () => {
  const h = await headers();
  const res = await app.inject({
    method: 'POST', url: `/api/boxes/${BOX.id}/setup`, headers: h,
    payload: { tools: [] },
  });
  expect(res.statusCode).toBe(201);
  expect(sm._started[0].options.scriptId).toBeUndefined();
  expect(sm._started[0].options.scriptName).toBeUndefined();
});

// #63: a box whose linked Proxmox guest is powered off cannot be set up, and the server can know
// that before it runs ssh. Only a guest read as `stopped` just now skips the job: a guest whose
// state cannot be read, or that is gone, must keep reporting a real failure.
const LINKED = { ...BOX, id: 'b2', proxmox: { hostId: 'h1', node: 'pve-a', vmid: 140, kind: 'qemu' } };

async function linkedApp(refreshBox, { boxes = [BOX, LINKED], ...extra } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tmuxifier-setupr-'));
  const manager = fakeSetupManager();
  const asked = [];
  const held = new Map(boxes.map((b) => [b.id, b]));
  const linked = buildServer({
    config: {
      bindAddress: '127.0.0.1', port: 0, hostKeyPolicy: 'accept-new', graceSeconds: 45,
      passwordHash: await hashPassword('pw'), cookieSecret: 'test-secret', dataDir: dir,
      localShell: 'none', configPath: path.join(dir, 'config.json'),
    },
    store: { getBox: async (id) => held.get(id) ?? null, removeBox: async () => {} },
    sessions: { open() {}, attach() {}, write() {}, resize() {}, detach() {}, close() {}, onExit() {} },
    statusChecker: { checkBox: async () => ({ reachable: true }) },
    setupManager: manager,
    proxmoxInventory: { refreshBox: async (box) => { asked.push(box.id); return refreshBox(box, held); } },
    ...extra,
  });
  const login = await linked.inject({ method: 'POST', url: '/api/login', payload: { password: 'pw' } });
  const c = login.cookies.find((x) => x.name === 'tmuxifier_session');
  const setup = (id) => linked.inject({ method: 'POST', url: `/api/boxes/${id}/setup`, headers: { cookie: `${c.name}=${c.value}` }, payload: { tools: ['git'] } });
  return { setup, manager, asked };
}

test('a linked box whose guest is stopped is refused with 409 and no job is started', async () => {
  const { setup, manager } = await linkedApp(async () => ({ state: 'stopped' }));
  const res = await setup('b2');
  expect(res.statusCode).toBe(409);
  expect(res.json().error).toBe('the box is stopped, so setup did not run: start it, then run setup again');
  expect(manager._started).toEqual([]);
});

test.each(['running', 'unknown', 'missing', 'mismatch'])('a linked box whose guest reads %s runs setup', async (state) => {
  const { setup, manager } = await linkedApp(async () => ({ state }));
  expect((await setup('b2')).statusCode).toBe(201);
  expect(manager._started.length).toBe(1);
});

test('a power state that cannot be read runs setup', async () => {
  const { setup, manager } = await linkedApp(async () => { throw new Error('PVE is down'); });
  expect((await setup('b2')).statusCode).toBe(201);
  expect(manager._started.length).toBe(1);
});

test('a power state that does not arrive in time runs setup', async () => {
  const { setup, manager } = await linkedApp(() => new Promise(() => {}), { setupPowerCheckMs: 20 });
  expect((await setup('b2')).statusCode).toBe(201);
  expect(manager._started.length).toBe(1);
});

test('a box with no Proxmox link is never asked about', async () => {
  const { setup, manager, asked } = await linkedApp(async () => ({ state: 'stopped' }));
  expect((await setup('b1')).statusCode).toBe(201);
  expect(asked).toEqual([]);
  expect(manager._started.length).toBe(1);
});

test('a setup job already running is answered as it is, without asking Proxmox', async () => {
  let state = 'running';
  const { setup, asked } = await linkedApp(async () => ({ state }));
  await setup('b2');
  state = 'stopped';
  const res = await setup('b2');
  expect(res.statusCode).toBe(201);
  expect(res.json().id).toBe('j1');
  expect(asked).toEqual(['b2']);
});

test('a box removed while its guest is being read starts no job', async () => {
  const { setup, manager } = await linkedApp(async (box, held) => { held.delete(box.id); return { state: 'running' }; });
  expect((await setup('b2')).statusCode).toBe(404);
  expect(manager._started).toEqual([]);
});
