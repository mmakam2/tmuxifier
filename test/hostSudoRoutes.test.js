import { test, expect, afterEach } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { buildServer } from '../src/server/server.js';
import { createStore } from '../src/server/store.js';
import { createDeviceStore } from '../src/server/deviceStore.js';
import { createHostSudo } from '../src/server/hostSudo.js';
import { hashPassword } from '../src/server/auth.js';
import { ROUTES as MCP_ROUTES } from '../src/mcp/apiClient.js';

// The three host-sudo approval routes (GET /api/host-sudo, POST /api/host-sudo/claim and
// /answer) over the real server and the real relay on a real unix socket in a temp folder. The
// "helper" is a plain net client that writes the request line a real helper would (a 32-byte
// nonce, rpId localhost) and reads the one answer line back. The routes are browser-session
// only: nothing here may be reachable with a device token or without a login.

const URLS = { pending: '/api/host-sudo', claim: '/api/host-sudo/claim', answer: '/api/host-sudo/answer' };
const THREE = [['GET', URLS.pending], ['POST', URLS.claim], ['POST', URLS.answer]];
const b64u = (n) => crypto.randomBytes(n).toString('base64url');
const CRED = b64u(32);
const RESPONSE = { clientDataJSON: b64u(120), authenticatorData: b64u(37), signature: b64u(70) };

let app = null;
let hostSudo = null;
let dirs = [];
let published = [];
let browser = null;
let bearer = null;
const socks = [];

afterEach(async () => {
  for (const s of socks.splice(0)) s.destroy();
  await app?.close();
  await hostSudo?.close();
  app = null;
  hostSudo = null;
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

// `withRelay: false` boots the server as index.js does when the knob is off (hostSudo null).
async function boot({ withRelay = true, config: configOverrides = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmuxifier-hsr-'));
  const sockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-'));
  dirs.push(dir, sockDir);
  published = [];
  const socketPath = path.join(sockDir, 'host-sudo.sock');
  if (withRelay) {
    // Long claim and deadline windows: a test that is slow must not see its request expire.
    hostSudo = createHostSudo({
      socketPath, rpId: 'localhost', liveClients: () => 1, publish: () => published.push('/live'), log: () => {}, claimMs: 60_000, deadlineMs: 120_000,
    });
    await hostSudo.listen();
  }
  const config = {
    bindAddress: '127.0.0.1', port: 0, hostKeyPolicy: 'accept-new', graceSeconds: 45,
    passwordHash: await hashPassword('pw'), cookieSecret: 'test-secret', dataDir: dir,
    localShell: 'none', configPath: path.join(dir, 'config.json'),
    ...configOverrides,
  };
  const store = createStore({ dataDir: dir });
  const deviceStore = createDeviceStore({ dataDir: dir });
  const sessions = { open() {}, attach() {}, write() {}, resize() {}, detach() {}, close() {}, onExit() {}, closeGroup() {} };
  app = buildServer({
    config, store, deviceStore, sessions, hostSudo: withRelay ? hostSudo : null,
    statusChecker: { checkBox: async () => ({ reachable: true }), listSessions: async () => ({ reachable: true, sessions: [] }) },
    log: () => {},
  });
  const login = await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'pw' } });
  const c = login.cookies.find((x) => x.name === 'tmuxifier_session');
  browser = { cookie: `${c.name}=${c.value}` };
  const { token } = (await app.inject({ method: 'POST', url: '/api/devices/enroll', payload: { password: 'pw', name: 'Fold' } })).json();
  bearer = { authorization: `Bearer ${token}` };
  return { socketPath };
}

const call = (method, url, { headers = browser, payload } = {}) => app.inject({ method, url, headers, payload });
const get = () => call('GET', URLS.pending);
const claim = (payload, opts) => call('POST', URLS.claim, { ...opts, payload });
const answer = (payload, opts) => call('POST', URLS.answer, { ...opts, payload });
// A body sent as JSON whatever its type (inject would turn a bare string into text/plain).
const rawJson = (url, body) => app.inject({
  method: 'POST', url, headers: { ...browser, 'content-type': 'application/json' }, payload: JSON.stringify(body),
});

async function until(cond, what) {
  const stop = Date.now() + 5000;
  while (!cond()) {
    if (Date.now() > stop) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setImmediate(r));
  }
}

// The helper's side: connect, write one request line, and resolve with the answer line (the
// parsed object, or 'closed' when the connection ended with nothing) once the server ends it.
function helperRequest(socketPath, extra = {}) {
  const sock = net.connect({ path: socketPath });
  socks.push(sock);
  const chunks = [];
  sock.on('data', (d) => chunks.push(d));
  sock.on('error', () => {});
  sock.write(`${JSON.stringify({
    v: 1, nonce: b64u(32), rpId: 'localhost', credentialIds: [CRED], command: '/usr/bin/id', tty: '/dev/pts/3', ...extra,
  })}\n`);
  const line = new Promise((resolve) => {
    sock.on('close', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      const nl = text.indexOf('\n');
      resolve(nl < 0 ? 'closed' : JSON.parse(text.slice(0, nl)));
    });
  });
  return { sock, line };
}

// A request left pending, and the pending view of it.
async function startRequest(socketPath, extra) {
  const req = helperRequest(socketPath, extra);
  await until(() => hostSudo.pending() !== null, 'a pending request');
  return { ...req, p: hostSudo.pending() };
}

test('404 on all three routes when the feature is not built, after the auth and device checks', async () => {
  await boot({ withRelay: false });
  for (const [m, url] of THREE) {
    const payload = m === 'GET' ? undefined : { id: 'x' };
    const res = await call(m, url, { payload });
    expect([res.statusCode, res.json()], `${m} ${url}`).toEqual([404, { error: 'not found' }]);
    // The feature's presence is not disclosed to the public or to a device.
    expect((await call(m, url, { headers: {}, payload })).statusCode, `${m} ${url} anon`).toBe(401);
    expect((await call(m, url, { headers: bearer, payload })).statusCode, `${m} ${url} device`).toBe(403);
  }
});

test('GET returns { pending: null } when idle and the request when one is pending', async () => {
  const { socketPath } = await boot();
  const idle = await get();
  expect(idle.statusCode).toBe(200);
  expect(idle.json()).toEqual({ pending: null });
  expect(idle.headers['cache-control']).toBe('no-store');

  const nonce = b64u(32);
  const { p } = await startRequest(socketPath, { nonce, command: '/usr/bin/apt', tty: '/dev/pts/7', credentialIds: [CRED, 'second_Credential-id'] });
  expect(published).toEqual(['/live']); // the tabs were nudged once, by the relay
  const res = await get();
  expect(res.statusCode).toBe(200);
  const { pending } = res.json();
  expect(Object.keys(pending).sort()).toEqual(['challenge', 'command', 'credentialIds', 'expiresInMs', 'id', 'rpId', 'tty']);
  expect(pending).toMatchObject({
    id: p.id, challenge: nonce, rpId: 'localhost', credentialIds: [CRED, 'second_Credential-id'], command: '/usr/bin/apt', tty: '/dev/pts/7',
  });
  expect(pending.expiresInMs).toBeGreaterThan(0);
  expect(pending.expiresInMs).toBeLessThanOrEqual(120_000);
});

test('claim then answer relays to the helper and returns 200', async () => {
  const { socketPath } = await boot();
  const { p, line } = await startRequest(socketPath);

  const claimed = await claim({ id: p.id });
  expect([claimed.statusCode, claimed.json()]).toEqual([200, { ok: true }]);
  expect(hostSudo.pending()?.id).toBe(p.id); // claimed, not answered: still pending

  const res = await answer({ id: p.id, credentialId: CRED, response: RESPONSE });
  expect([res.statusCode, res.json()]).toEqual([200, { ok: true }]);
  expect(await line).toEqual({ v: 1, status: 'answer', id: CRED, ...RESPONSE });
  expect((await get()).json()).toEqual({ pending: null });
});

test('an answer that was not claimed first still relays: answering is claiming', async () => {
  const { socketPath } = await boot();
  const { p, line } = await startRequest(socketPath);
  const res = await answer({ id: p.id, credentialId: CRED, response: RESPONSE });
  expect(res.statusCode).toBe(200);
  expect(await line).toMatchObject({ v: 1, status: 'answer', id: CRED });
});

test('deny relays denied', async () => {
  const { socketPath } = await boot();
  const { p, line } = await startRequest(socketPath);
  const res = await answer({ id: p.id, deny: true });
  expect([res.statusCode, res.json()]).toEqual([200, { ok: true }]);
  expect(await line).toEqual({ v: 1, status: 'denied' });
  expect((await get()).json()).toEqual({ pending: null });
});

test('deny wins over any answer fields sent with it, and nothing but the boolean true denies', async () => {
  const { socketPath } = await boot();
  const { p, line } = await startRequest(socketPath);
  for (const deny of ['true', 1, 'yes', {}, [], null]) {
    const res = await answer({ id: p.id, deny });
    expect([res.statusCode, res.json()], JSON.stringify(deny)).toEqual([400, { error: 'bad request' }]);
    expect(hostSudo.pending()?.id).toBe(p.id);
  }
  expect((await answer({ id: p.id, deny: true, credentialId: CRED, response: RESPONSE })).statusCode).toBe(200);
  expect(await line).toEqual({ v: 1, status: 'denied' });
});

test('a second answer is 409, and so is a second claim or deny of the same request', async () => {
  const { socketPath } = await boot();
  const { p, line } = await startRequest(socketPath);
  expect((await answer({ id: p.id, credentialId: CRED, response: RESPONSE })).statusCode).toBe(200);
  expect(await line).toMatchObject({ status: 'answer' });
  for (const res of [
    await answer({ id: p.id, credentialId: CRED, response: RESPONSE }),
    await answer({ id: p.id, deny: true }),
    await claim({ id: p.id }),
  ]) {
    expect([res.statusCode, res.json()]).toEqual([409, { error: 'gone' }]);
  }
});

test('an unknown id is 409 on claim and on answer and deny, idle or not, and disturbs nothing', async () => {
  const { socketPath } = await boot();
  const wrong = b64u(16);
  const forms = () => [
    ['claim', claim({ id: wrong })],
    ['answer', answer({ id: wrong, credentialId: CRED, response: RESPONSE })],
    ['deny', answer({ id: wrong, deny: true })],
  ];
  for (const [what, p] of forms()) {
    const res = await p;
    expect([res.statusCode, res.json()], `${what} idle`).toEqual([409, { error: 'gone' }]);
  }
  const { p, line } = await startRequest(socketPath);
  for (const [what, pr] of forms()) {
    const res = await pr;
    expect([res.statusCode, res.json()], `${what} pending`).toEqual([409, { error: 'gone' }]);
  }
  // The real request is still there, and the real id still works.
  expect(hostSudo.pending()?.id).toBe(p.id);
  expect((await answer({ id: p.id, deny: true })).statusCode).toBe(200);
  expect(await line).toEqual({ v: 1, status: 'denied' });
});

test('a malformed claim or answer is 400 before the relay is asked, and the request stays pending', async () => {
  const { socketPath } = await boot();
  const { p } = await startRequest(socketPath);

  for (const body of [undefined, null, 'x', 7, [], {}, { id: 7 }, { id: null }, { id: ['a'] }, { id: { a: 1 } }, { ID: p.id }]) {
    const res = await rawJson(URLS.claim, body);
    expect(res.statusCode, `claim ${JSON.stringify(body)}`).toBe(400);
    if (body !== undefined) expect(res.json(), `claim ${JSON.stringify(body)}`).toEqual({ error: 'bad request' });
  }
  // No JSON body at all, a body that is not JSON, and a body that is not an object.
  expect((await app.inject({ method: 'POST', url: URLS.claim, headers: browser })).statusCode).toBe(400);
  expect((await app.inject({ method: 'POST', url: URLS.claim, headers: { ...browser, 'content-type': 'application/json' }, payload: '{nope' })).statusCode).toBe(400);
  expect((await app.inject({ method: 'POST', url: URLS.answer, headers: browser })).statusCode).toBe(400);

  const id = p.id;
  const answers = [
    undefined, null, 'x', 7, [], {}, { id: 7 }, { id: null }, { credentialId: CRED, response: RESPONSE },
    { id },
    { id, credentialId: CRED },
    { id, response: RESPONSE },
    { id, credentialId: 7, response: RESPONSE },
    { id, credentialId: CRED, response: null },
    { id, credentialId: CRED, response: 'x' },
    { id, credentialId: CRED, response: [] },
    { id, credentialId: CRED, response: {} },
    { id, credentialId: CRED, response: { ...RESPONSE, clientDataJSON: 7 } },
    { id, credentialId: CRED, response: { ...RESPONSE, authenticatorData: null } },
    { id, credentialId: CRED, response: { ...RESPONSE, signature: undefined } },
    { id, credentialId: CRED, response: { ...RESPONSE, signature: ['a'] } },
  ];
  for (const body of answers) {
    const res = await rawJson(URLS.answer, body);
    expect(res.statusCode, `answer ${JSON.stringify(body)}`).toBe(400);
    // An empty body is Fastify's own 400 (its words); every other body reached the route.
    if (body !== undefined) expect(res.json(), `answer ${JSON.stringify(body)}`).toEqual({ error: 'bad request' });
  }
  expect(hostSudo.pending()?.id).toBe(id);
  // Keys the route does not know are ignored: a good body still relays.
  expect((await answer({ id, credentialId: CRED, response: RESPONSE, extra: 1 })).statusCode).toBe(200);
  expect(hostSudo.pending()).toBeNull();
});

test('a body past the routes\' cap is 413 and relays nothing', async () => {
  const { socketPath } = await boot();
  const { p } = await startRequest(socketPath);
  const huge = 'A'.repeat(40 * 1024);
  expect((await claim({ id: p.id, pad: huge })).statusCode).toBe(413);
  expect((await answer({ id: p.id, deny: true, pad: huge })).statusCode).toBe(413);
  // A large answer the relay accepts (three 4096-character fields and a 1024-character credential id) is well inside the cap.
  const max = 'A'.repeat(4096);
  const res = await answer({ id: p.id, credentialId: 'B'.repeat(1024), response: { clientDataJSON: max, authenticatorData: max, signature: max } });
  expect([res.statusCode, res.json()]).toEqual([200, { ok: true }]);
});

test('fields the relay cannot use are 400 and the request stays pending, so the tab can still deny', async () => {
  const { socketPath } = await boot();
  const { p, line } = await startRequest(socketPath);
  for (const response of [
    { ...RESPONSE, signature: 'not base64url!' },
    { ...RESPONSE, signature: '' },
    { ...RESPONSE, clientDataJSON: 'A'.repeat(4097) },
  ]) {
    const res = await answer({ id: p.id, credentialId: CRED, response });
    expect([res.statusCode, res.json()]).toEqual([400, { error: 'bad request' }]);
    expect(hostSudo.pending()?.id).toBe(p.id);
  }
  const badCred = await answer({ id: p.id, credentialId: 'has spaces', response: RESPONSE });
  expect([badCred.statusCode, badCred.json()]).toEqual([400, { error: 'bad request' }]);
  expect(hostSudo.pending()?.id).toBe(p.id);
  expect((await answer({ id: p.id, deny: true })).statusCode).toBe(200);
  expect(await line).toEqual({ v: 1, status: 'denied' });
});

test('a device token gets 403 on all three, and none of them reaches the relay', async () => {
  const { socketPath } = await boot();
  const { p } = await startRequest(socketPath);
  const calls = [
    ['GET', URLS.pending, undefined],
    ['POST', URLS.claim, { id: p.id }],
    ['POST', URLS.answer, { id: p.id, deny: true }],
    ['POST', URLS.answer, { id: p.id, credentialId: CRED, response: RESPONSE }],
  ];
  for (const [m, url, payload] of calls) {
    const res = await call(m, url, { headers: bearer, payload });
    expect([res.statusCode, res.json()], `${m} ${url}`).toEqual([403, { error: 'browser session required' }]);
  }
  // The request was neither answered, denied nor shown to the device.
  expect(hostSudo.pending()?.id).toBe(p.id);
});

test('unauthenticated gets 401 on all three, and none of them reaches the relay', async () => {
  const { socketPath } = await boot();
  const { p } = await startRequest(socketPath);
  const calls = [
    ['GET', URLS.pending, undefined],
    ['POST', URLS.claim, { id: p.id }],
    ['POST', URLS.answer, { id: p.id, deny: true }],
    ['POST', URLS.answer, { id: p.id, credentialId: CRED, response: RESPONSE }],
  ];
  const forged = { cookie: 'tmuxifier_session=forged.value' };
  for (const [m, url, payload] of calls) {
    for (const headers of [{}, forged, { authorization: 'Bearer nope' }]) {
      const res = await call(m, url, { headers, payload });
      expect([res.statusCode, res.json()], `${m} ${url}`).toEqual([401, { error: 'unauthorized' }]);
    }
  }
  expect(hostSudo.pending()?.id).toBe(p.id);
});

test('other methods, trailing slashes and other paths are not routes, and show nothing of a pending request', async () => {
  const { socketPath } = await boot();
  const { p } = await startRequest(socketPath);
  for (const [m, url] of [
    ['PUT', URLS.pending], ['POST', URLS.pending], ['DELETE', URLS.pending], ['PATCH', URLS.pending],
    ['GET', URLS.claim], ['PUT', URLS.claim], ['GET', URLS.answer], ['DELETE', URLS.answer],
    ['GET', '/api/host-sudo/'], ['POST', '/api/host-sudo/claim/'], ['POST', '/api/host-sudo/answer/'],
    ['GET', '/api/host-sudo/pending'], ['GET', '/api/host-sudo/claim/x'],
  ]) {
    for (const headers of [browser, bearer, {}]) {
      const res = await call(m, url, { headers, payload: m === 'GET' ? undefined : { id: p.id, deny: true } });
      expect(res.statusCode, `${m} ${url}`).toBe(404);
      expect(res.body).not.toContain(p.id);
    }
  }
  expect(hostSudo.pending()?.id).toBe(p.id);
});

test('the three routes are absent from DEVICE_ALLOWED_ROUTES and from src/mcp/apiClient.js ROUTES', async () => {
  const src = fs.readFileSync(new URL('../src/server/server.js', import.meta.url), 'utf8');
  const m = /const DEVICE_ALLOWED_ROUTES = Object\.freeze\(new Set\(\[([\s\S]*?)\]\)\);/.exec(src);
  expect(m, 'DEVICE_ALLOWED_ROUTES was not found in server.js').not.toBeNull();
  const entries = [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
  expect(entries.length).toBeGreaterThan(10);
  expect(entries.filter((e) => /host-sudo/i.test(e))).toEqual([]);
  for (const [method, url] of THREE) expect(entries, `${method} ${url} in DEVICE_ALLOWED_ROUTES`).not.toContain(`${method} ${url}`);

  const mcp = Object.values(MCP_ROUTES);
  expect(mcp.length).toBeGreaterThan(10);
  expect(mcp.filter(([, p]) => /host-sudo/i.test(p))).toEqual([]);
  for (const [method, url] of THREE) expect(mcp, `${method} ${url} in the MCP ROUTES`).not.toContainEqual([method, url]);
  // ...and the MCP server's source names no such path anywhere.
  for (const f of fs.readdirSync(new URL('../src/mcp/', import.meta.url))) {
    expect(fs.readFileSync(new URL(`../src/mcp/${f}`, import.meta.url), 'utf8'), `src/mcp/${f}`).not.toMatch(/host-sudo/i);
  }
});

test('a POST from an untrusted Origin is refused 403 and relays nothing; the same origin is accepted', async () => {
  const { socketPath } = await boot({ config: { publicUrl: 'https://tmux.example.com' } });
  const { p, line } = await startRequest(socketPath);
  const evil = { ...browser, origin: 'https://evil.example' };
  for (const [url, payload] of [
    [URLS.claim, { id: p.id }],
    [URLS.answer, { id: p.id, deny: true }],
    [URLS.answer, { id: p.id, credentialId: CRED, response: RESPONSE }],
  ]) {
    const res = await call('POST', url, { headers: evil, payload });
    expect([res.statusCode, res.json()], url).toEqual([403, { error: 'forbidden origin' }]);
  }
  expect(hostSudo.pending()?.id).toBe(p.id);

  const good = { ...browser, origin: 'https://tmux.example.com' };
  expect((await call('POST', URLS.claim, { headers: good, payload: { id: p.id } })).statusCode).toBe(200);
  expect((await call('POST', URLS.answer, { headers: good, payload: { id: p.id, deny: true } })).statusCode).toBe(200);
  expect(await line).toEqual({ v: 1, status: 'denied' });
});

// index.js is the one place the relay is built, and it runs only as the entrypoint, so the
// wiring is pinned from its source (as test/knownHostsWiring.test.js does for ssh): built only
// when the knob is on and passkeys have a domain name, a listen() that fails leaves the feature
// off with one line and the server up, the same object goes to buildServer, the relay gets the
// server's own rpId (index.js guarantees one is set before it builds; the factory refuses to be
// built without one), and a clean stop closes it so the socket file goes, without a failure there
// failing the flush of the job stores beside it.
test('index.js builds the relay only for the knob with an rpId, survives a failed listen, and closes it on shutdown', () => {
  const src = fs.readFileSync(new URL('../src/server/index.js', import.meta.url), 'utf8');
  expect(src).toContain("if (config.hostSudoApproval && !config.rpId) {\n  console.error('host sudo approval is off: passkeys need a domain name (see TMUXIFIER_RP_ID)');");
  expect(src).toContain('} else if (config.hostSudoApproval) {\n  const relay = createHostSudo({');
  expect(src).toContain("socketPath: path.join(config.dataDir, 'host-sudo.sock'),\n    rpId: config.rpId,");
  expect(src).toContain('liveClients: () => liveHub.size(),');
  expect(src).toContain('publish: () => liveHub.publish(LOCAL_BOX_ID),');
  expect(src).toContain('  try {\n    await relay.listen();\n    hostSudo = relay;\n  } catch (err) {\n    console.error(`host sudo approval is off: ${err?.message || err}`);\n  }');
  expect(src).toMatch(/buildServer\(\{[^\n]*\bhostSudo \}\);/);
  // The shutdown flushers run under one Promise.all: a rejection there would end the process
  // before the job stores beside it had flushed, so the relay's close is caught and logged.
  expect(src).not.toContain('() => (hostSudo ? hostSudo.close() : Promise.resolve()),');
  expect(src).toContain("...(hostSudo ? [async () => {\n          try { await hostSudo.close(); } catch { console.error('host sudo: could not remove the socket file on shutdown'); }\n        }] : []),");
  // Only that block builds one.
  expect(src.match(/createHostSudo\(/g)).toHaveLength(1);
});
