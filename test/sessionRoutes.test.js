import { test, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { buildServer } from '../src/server/server.js';
import { createStore } from '../src/server/store.js';
import { createSessionStore } from '../src/server/sessionStore.js';
import { createDeviceStore } from '../src/server/deviceStore.js';
import { hashPassword } from '../src/server/auth.js';

// The session cookie used to be `ok.<issued-at>` signed with the cookie secret
// and nothing else: whoever read .env could sign one. These tests hold the
// replacement to its one promise, that the secret alone opens nothing.

const WEEK = 7 * 24 * 3600 * 1000;
let dir;
// A request made with a device token notes the device's lastSeen and does not wait for that write
// (requireAuth in server.js). A test that ends soon after its first such request could still have
// devices.json being written when the teardown removed the directory, and now and then that
// removal failed with ENOTEMPTY. So every device store made here is waited out first: a store
// runs its operations one at a time, and a touch of no device returns only after those before it.
const deviceStores = [];
function deviceStoreIn(dataDir) {
  const made = createDeviceStore({ dataDir });
  deviceStores.push(made);
  return made;
}
beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tmuxifier-sessr-')); });
afterEach(async () => {
  await Promise.all(deviceStores.splice(0).map((s) => s.touch('').catch(() => {})));
  await fs.rm(dir, { recursive: true, force: true });
});

async function build(dataDir, extra = {}) {
  const config = {
    bindAddress: '127.0.0.1', port: 0, hostKeyPolicy: 'accept-new', graceSeconds: 45,
    passwordHash: await hashPassword('pw'), cookieSecret: 'test-secret', dataDir,
    localShell: 'none', configPath: path.join(dataDir, 'config.json'),
  };
  const sessions = { open() {}, attach() {}, write() {}, resize() {}, detach() {}, close() {}, onExit() {} };
  const statusChecker = { checkBox: async () => ({ reachable: true }), listSessions: async () => ({ reachable: true, sessions: [] }) };
  const app = buildServer({ config, store: createStore({ dataDir }), sessions, statusChecker, ...extra });
  await app.ready();
  return app;
}
async function login(app) {
  const res = await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'pw' } });
  const c = res.cookies.find((x) => x.name === 'tmuxifier_session');
  return `${c.name}=${c.value}`;
}
const boxes = (app, cookie) => app.inject({ method: 'GET', url: '/api/boxes', headers: cookie ? { cookie } : {} });
const signedCookie = (app, value) => `tmuxifier_session=${encodeURIComponent(app.signCookie(value))}`;

test('a cookie ok.<now> signed with the server secret is refused', async () => {
  const app = await build(dir);
  const res = await boxes(app, signedCookie(app, `ok.${Math.floor(Date.now() / 1000)}`));
  expect(res.statusCode).toBe(401);
});

test('a signed token the store never issued is refused', async () => {
  const app = await build(dir);
  await login(app); // the store is not empty: it is THIS token it does not know
  const res = await boxes(app, signedCookie(app, randomBytes(32).toString('base64url')));
  expect(res.statusCode).toBe(401);
});

test.each(['', 'x'.repeat(10_000), `${'a'.repeat(42)}+`, 'a'.repeat(44), 'ok'])('a signed junk value (case %#) is 401, not 500', async (v) => {
  const app = await build(dir);
  expect((await boxes(app, signedCookie(app, v))).statusCode).toBe(401);
});

test('an unsigned copy of a real token is refused', async () => {
  const sessionStore = createSessionStore({ dataDir: dir });
  const app = await build(dir, { sessionStore });
  const token = sessionStore.create({ via: 'password' });
  expect((await boxes(app, `tmuxifier_session=${token}`)).statusCode).toBe(401);
});

test('when the cookie is sent twice the first one decides', async () => {
  const app = await build(dir);
  const good = await login(app);
  expect((await boxes(app, `tmuxifier_session=junk; ${good}`)).statusCode).toBe(401);
  expect((await boxes(app, `${good}; tmuxifier_session=junk`)).statusCode).toBe(200);
  expect((await boxes(app, `tmuxifier_session=%zz; ${good}`)).statusCode).toBe(401);
});

test('password login sets a session the store knows, with the unchanged cookie attributes', async () => {
  const sessionStore = createSessionStore({ dataDir: dir });
  const app = await build(dir, { sessionStore });
  const res = await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'pw' } });
  const c = res.cookies.find((x) => x.name === 'tmuxifier_session');
  expect(c).toMatchObject({ httpOnly: true, sameSite: 'Lax', path: '/', maxAge: 604800 });
  const token = app.unsignCookie(c.value).value;
  expect(sessionStore.find(token)?.via).toBe('password');
  expect((await boxes(app, `${c.name}=${c.value}`)).statusCode).toBe(200);
});

test('a session survives a rebuild of the server on the same data dir', async () => {
  const cookie = await login(await build(dir));
  expect((await boxes(await build(dir), cookie)).statusCode).toBe(200);
});

test('a session stops at 7 days', async () => {
  let t = Date.now();
  const sessionStore = createSessionStore({ dataDir: dir, now: () => t });
  const app = await build(dir, { sessionStore });
  const cookie = await login(app);
  t += WEEK - 1000;
  expect((await boxes(app, cookie)).statusCode).toBe(200);
  t += 1000;
  expect((await boxes(app, cookie)).statusCode).toBe(401);
});

test('logout ends the caller\'s session and not another one', async () => {
  const app = await build(dir);
  const a = await login(app); const b = await login(app);
  const out = await app.inject({ method: 'POST', url: '/api/logout', headers: { cookie: a } });
  expect(out.statusCode).toBe(200);
  expect(out.cookies.find((x) => x.name === 'tmuxifier_session')?.value).toBe('');
  expect((await boxes(app, a)).statusCode).toBe(401);
  expect((await boxes(app, b)).statusCode).toBe(200);
  // It stays ended across a restart, and the other one stays alive.
  const again = await build(dir);
  expect((await boxes(again, a)).statusCode).toBe(401);
  expect((await boxes(again, b)).statusCode).toBe(200);
});

test('a logout with no cookie, a junk one or a forged one answers 200 and ends nobody', async () => {
  const app = await build(dir);
  const b = await login(app);
  for (const cookie of [undefined, 'tmuxifier_session=forged', signedCookie(app, `ok.${Math.floor(Date.now() / 1000)}`), signedCookie(app, randomBytes(32).toString('base64url'))]) {
    const res = await app.inject({ method: 'POST', url: '/api/logout', headers: cookie ? { cookie } : {} });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
  }
  expect((await boxes(app, b)).statusCode).toBe(200);
});

test('auth-state.json is byte-identical after boot, login and logout', async () => {
  const file = path.join(dir, 'auth-state.json');
  const before = '{"sessionsInvalidBeforeMs":1700000000000}\n';
  await fs.writeFile(file, before);
  const app = await build(dir);
  const c = await login(app);
  await app.inject({ method: 'POST', url: '/api/logout', headers: { cookie: c } });
  expect(await fs.readFile(file, 'utf8')).toBe(before);
});

test('a watermark left by the old code does not end new sessions', async () => {
  await fs.writeFile(path.join(dir, 'auth-state.json'), JSON.stringify({ sessionsInvalidBeforeMs: Date.now() + WEEK }));
  const app = await build(dir);
  expect((await boxes(app, await login(app))).statusCode).toBe(200);
});

test('a login still answers 200 when the data dir cannot be written', async () => {
  await fs.writeFile(path.join(dir, 'blocker'), 'x');
  const lines = [];
  const app = await build(dir, { sessionStore: createSessionStore({ dataDir: path.join(dir, 'blocker', 'sub'), log: (m) => lines.push(m) }) });
  const cookie = await login(app);
  expect((await boxes(app, cookie)).statusCode).toBe(200);
  expect(lines).toHaveLength(1);
});

// --- sign out everywhere ----------------------------------------------------

test('logout/all ends every session and clears the caller\'s cookie', async () => {
  const app = await build(dir);
  const a = await login(app); const b = await login(app);
  const out = await app.inject({ method: 'POST', url: '/api/logout/all', headers: { cookie: a } });
  expect(out.statusCode).toBe(200);
  expect(out.json()).toEqual({ ok: true });
  expect(out.cookies.find((x) => x.name === 'tmuxifier_session')?.value).toBe('');
  for (const c of [a, b]) expect((await boxes(app, c)).statusCode).toBe(401);
  // It holds across a restart, and a new sign-in works straight away.
  const again = await build(dir);
  for (const c of [a, b]) expect((await boxes(again, c)).statusCode).toBe(401);
  expect((await boxes(again, await login(again))).statusCode).toBe(200);
});

test('logout/all with no session, a junk cookie or a forged one is 401 and ends nobody', async () => {
  const app = await build(dir);
  const b = await login(app);
  for (const cookie of [undefined, 'tmuxifier_session=forged', signedCookie(app, `ok.${Math.floor(Date.now() / 1000)}`)]) {
    const res = await app.inject({ method: 'POST', url: '/api/logout/all', headers: cookie ? { cookie } : {} });
    expect(res.statusCode).toBe(401);
  }
  expect((await boxes(app, b)).statusCode).toBe(200);
});

test('logout/all refuses a device token with 403 and ends nobody', async () => {
  const app = await build(dir, { deviceStore: deviceStoreIn(dir) });
  const b = await login(app);
  const enrolled = await app.inject({ method: 'POST', url: '/api/devices/enroll', payload: { password: 'pw', name: 'Fold' } });
  expect(enrolled.statusCode).toBe(200);
  const res = await app.inject({ method: 'POST', url: '/api/logout/all', headers: { authorization: `Bearer ${enrolled.json().token}` } });
  expect(res.statusCode).toBe(403);
  expect(res.json()).toEqual({ error: 'browser session required' });
  expect((await boxes(app, b)).statusCode).toBe(200);
});

test('logout/all refuses a foreign Origin and ends nobody', async () => {
  const app = await build(dir);
  const a = await login(app);
  const res = await app.inject({ method: 'POST', url: '/api/logout/all', headers: { cookie: a, origin: 'https://evil.example.com' } });
  expect(res.statusCode).toBe(403);
  expect((await boxes(app, a)).statusCode).toBe(200);
});

test('a device token still works after logout/all', async () => {
  const app = await build(dir, { deviceStore: deviceStoreIn(dir) });
  const a = await login(app);
  const { token } = (await app.inject({ method: 'POST', url: '/api/devices/enroll', payload: { password: 'pw', name: 'Fold' } })).json();
  await app.inject({ method: 'POST', url: '/api/logout/all', headers: { cookie: a } });
  expect((await app.inject({ method: 'GET', url: '/api/boxes', headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(200);
});
