import { test, expect, afterEach, describe } from 'vitest';
import { WebSocket } from 'ws';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildServer } from '../src/server/server.js';
import { createStore } from '../src/server/store.js';
import { createLiveHub } from '../src/server/liveHub.js';
import { createHealthHistory } from '../src/server/healthHistory.js';
import { createSessionStore } from '../src/server/sessionStore.js';
import { createSessionSockets } from '../src/server/sessionSockets.js';
import { hashPassword, COOKIE_NAME } from '../src/server/auth.js';

// A socket is authenticated once, at its upgrade, so a terminal used to outlive
// the logout of the session that opened it. Each of the three sockets now ends
// with its session, and only with its own.

const WEEK = 7 * 24 * 3600 * 1000;
let teardown;
afterEach(async () => { if (teardown) await teardown(); teardown = null; });

function fakeLinks() {
  return { open: (boxId, box, hooks) => ({ boxId, box, hooks, write: () => true, close: () => {} }) };
}

async function fixture(extra = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tmuxifier-sock-'));
  const config = {
    bindAddress: '127.0.0.1', port: 0, hostKeyPolicy: 'accept-new', graceSeconds: 5,
    passwordHash: await hashPassword('pw'), cookieSecret: 'sek', dataDir: dir,
    sshConfigPath: path.join(dir, 'nope'), localShell: 'none',
  };
  const store = createStore({ dataDir: dir, sshConfigPath: config.sshConfigPath });
  const saved = await store.addBox({ host: '192.168.1.10', sessionName: 'web' });
  const sessions = { open() { return {}; }, openLocal() { return {}; }, attach() {}, write() {}, resize() {}, detach() {}, close() {}, onExit() {} };
  const liveHub = createLiveHub();
  const app = buildServer({
    config, store, sessions, liveHub, voiceLinks: fakeLinks(), history: createHealthHistory({ now: () => 1 }),
    statusPoller: { getSnapshot: () => ({ [saved.id]: { reachable: true } }) },
    statusChecker: { checkBox: async () => ({ reachable: true }), listSessions: async () => ({ reachable: true, sessions: [] }) },
    ...extra,
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const { port } = app.server.address();
  const login = async () => {
    const res = await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'pw' } });
    const c = res.cookies.find((x) => x.name === COOKIE_NAME);
    return `${c.name}=${c.value}`;
  };
  const urls = {
    '/term': `ws://127.0.0.1:${port}/term?box=${saved.id}&cols=80&rows=24`,
    '/voice-link': `ws://127.0.0.1:${port}/voice-link?box=${saved.id}`,
    '/live': `ws://127.0.0.1:${port}/live`,
  };
  const open = (route, cookie) => new WebSocket(urls[route], { headers: { cookie } });
  teardown = async () => { liveHub.closeAll(); await app.close(); await fs.rm(dir, { recursive: true, force: true }); };
  return { app, port, login, open, a: await login(), b: await login() };
}

const closeOf = (ws) => new Promise((resolve, reject) => {
  ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() }));
  ws.on('error', reject);
});
const opened = (ws) => new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
const settle = (ms = 150) => new Promise((r) => setTimeout(r, ms));
const LOGGED_OUT = { code: 1008, reason: 'logged out' };

describe.each(['/term', '/voice-link', '/live'])('%s', (route) => {
  test('closes 1008 "logged out" when its session logs out, and the other session\'s stays open', async () => {
    const f = await fixture();
    const wa = f.open(route, f.a); const wb = f.open(route, f.b);
    await Promise.all([opened(wa), opened(wb)]);
    await settle(); // a socket that the handler itself closes would have closed by now
    expect(wa.readyState).toBe(WebSocket.OPEN);
    const closed = closeOf(wa);
    await f.app.inject({ method: 'POST', url: '/api/logout', headers: { cookie: f.a } });
    expect(await closed).toEqual(LOGGED_OUT);
    await settle();
    expect(wb.readyState).toBe(WebSocket.OPEN);
    wb.close();
  });

  test('closes for every session on logout/all', async () => {
    const f = await fixture();
    const wa = f.open(route, f.a); const wb = f.open(route, f.b);
    await Promise.all([opened(wa), opened(wb)]);
    const closed = Promise.all([closeOf(wa), closeOf(wb)]);
    const res = await f.app.inject({ method: 'POST', url: '/api/logout/all', headers: { cookie: f.a } });
    expect(res.statusCode).toBe(200);
    expect(await closed).toEqual([LOGGED_OUT, LOGGED_OUT]);
  });

  test('a signed ok.<now> cookie is refused "unauthorized"', async () => {
    const f = await fixture();
    const forged = `${COOKIE_NAME}=${encodeURIComponent(f.app.signCookie(`ok.${Math.floor(Date.now() / 1000)}`))}`;
    expect(await closeOf(f.open(route, forged))).toEqual({ code: 1008, reason: 'unauthorized' });
  });

  test('a logged-out cookie cannot open it again', async () => {
    const f = await fixture();
    await f.app.inject({ method: 'POST', url: '/api/logout', headers: { cookie: f.a } });
    expect(await closeOf(f.open(route, f.a))).toEqual({ code: 1008, reason: 'unauthorized' });
  });
});

test('a session evicted by the 65th login loses its socket', async () => {
  const f = await fixture();
  const ws = f.open('/live', f.a); // a is the oldest session; b is the second
  await opened(ws);
  const closed = closeOf(ws);
  for (let i = 0; i < 63; i++) await f.login(); // 65 sessions made in all: a goes
  expect(await closed).toEqual(LOGGED_OUT);
  expect((await f.app.inject({ method: 'GET', url: '/api/me', headers: { cookie: f.a } })).statusCode).toBe(401);
  expect((await f.app.inject({ method: 'GET', url: '/api/me', headers: { cookie: f.b } })).statusCode).toBe(200);
});

test('an expired session\'s socket closes at the next sweep', async () => {
  let t = Date.now();
  let sweep = null;
  const sessionStore = createSessionStore({ now: () => t });
  const sessionSockets = createSessionSockets({
    alive: (d) => sessionStore.alive(d),
    setIntervalFn: (fn) => { sweep = fn; return { unref() {} }; },
    clearIntervalFn: () => { sweep = null; },
  });
  const f = await fixture({ sessionStore, sessionSockets });
  const ws = f.open('/term', f.a);
  await opened(ws);
  const closed = closeOf(ws);
  expect(typeof sweep).toBe('function');
  sweep(); // not expired yet: nothing happens
  await settle();
  expect(ws.readyState).toBe(WebSocket.OPEN);
  t += WEEK;
  sweep();
  expect(await closed).toEqual(LOGGED_OUT);
});

test('closing the server stops the sweep timer', async () => {
  let cleared = 0;
  const sessionStore = createSessionStore({});
  const sessionSockets = createSessionSockets({
    alive: (d) => sessionStore.alive(d),
    setIntervalFn: () => ({ unref() {} }),
    clearIntervalFn: () => { cleared += 1; },
  });
  const f = await fixture({ sessionStore, sessionSockets });
  const ws = f.open('/live', f.a);
  await opened(ws);
  await f.app.close();
  expect(cleared).toBeGreaterThanOrEqual(1);
});
