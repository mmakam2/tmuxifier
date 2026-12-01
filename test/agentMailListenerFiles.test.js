import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createAgentMailListener } from '../src/server/agentMailListener.js';
import { refusalText, fmtSize } from '../src/server/agentMailText.js';
import { FILE_ID_RE } from '../src/server/agentMailStore.js';
import { createMailHarness } from './helpers/agentMailHarness.js';

// The listener's file routes (attachments design 5.2) over a real unix socket, in front of the
// real hub and files object from the harness (per-file limit 1 MiB). `counted` wraps the hub's
// request methods in pass-throughs that record each call, so a test can prove a request never
// reached the hub. Uploads that must stall, arrive short or be refused while their body is still
// coming are written byte by byte on a raw `net` socket; everything else is `node:http`.

const HUB_CALLS = ['who', 'send', 'reply', 'read', 'inbox', 'waitMail', 'waitReplies', 'ack', 'stageFile', 'fetchFile'];

function counted(hub) {
  const calls = [];
  const args = [];
  const wrapped = { ...hub };
  for (const name of HUB_CALLS) {
    wrapped[name] = (...a) => {
      calls.push(name);
      args.push([name, ...a]);
      return hub[name](...a);
    };
  }
  return { hub: wrapped, calls, args };
}

// One HTTP request over the socket. `form` is an object sent form-encoded; `body` raw.
function request(socketPath, method, urlPath, { form, body, headers = {}, agent = false } = {}) {
  return new Promise((resolve, reject) => {
    let payload = body;
    const h = { ...headers };
    if (form !== undefined) {
      payload = new URLSearchParams(form).toString();
      h['Content-Type'] ??= 'application/x-www-form-urlencoded';
    }
    if (payload !== undefined) h['Content-Length'] = Buffer.byteLength(payload);
    const req = http.request({ socketPath, method, path: urlPath, headers: h, agent }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        resolve({ status: res.statusCode, headers: res.headers, body: buf, text: buf.toString('utf8'), reused: req.reusedSocket });
      });
    });
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

// An upload as `tmx` makes it.
function upload(socketPath, data, { session = 'main', name = 'notes.txt', agent = false } = {}) {
  return request(socketPath, 'POST', '/v1/files', {
    body: data,
    agent,
    headers: { 'Content-Type': 'application/octet-stream', 'X-Mail-Session': session, 'X-Mail-Name': name },
  });
}

// A request head for POST /v1/files; a field given as null is left out.
function uploadHead({ target = '/v1/files', type = 'application/octet-stream', length = 10, session = 'main', name = 'notes.txt', extra = [] } = {}) {
  const lines = [`POST ${target} HTTP/1.1`, 'Host: x'];
  if (type !== null) lines.push(`Content-Type: ${type}`);
  if (length !== null) lines.push(`Content-Length: ${length}`);
  if (session !== null) lines.push(`X-Mail-Session: ${session}`);
  if (name !== null) lines.push(`X-Mail-Name: ${name}`);
  lines.push(...extra);
  return `${lines.join('\r\n')}\r\n\r\n`;
}

// What came back on a raw connection before it closed: { status, headers, text }, status null
// when nothing did.
function parseRaw(raw) {
  const m = /^HTTP\/1\.1 (\d{3}) [^\r]*\r\n([\s\S]*?)\r\n\r\n([\s\S]*)$/.exec(raw);
  if (!m) return { status: null, headers: {}, text: raw };
  const headers = {};
  for (const line of m[2].split('\r\n')) {
    const i = line.indexOf(':');
    headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  return { status: Number(m[1]), headers, text: m[3] };
}

// Writes `bytes` on a new connection; `closed` resolves with what came back once the server
// closed it.
function raw(socketPath, bytes) {
  const sock = net.connect(socketPath);
  sock.on('error', () => {});
  const chunks = [];
  sock.on('data', (c) => chunks.push(c));
  const closed = new Promise((resolve) => sock.on('close', () => resolve(parseRaw(Buffer.concat(chunks).toString('latin1')))));
  sock.write(bytes);
  return { sock, closed };
}

async function until(fn, ms = 2000) {
  const end = Date.now() + ms;
  while (!(await fn())) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 10));
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

let h; let dir; let sock; let bsock; let listener; let blistener; let c; let extra;
const onDisk = () => fs.readdirSync(path.join(h.dir, 'agent-mail', 'files'));

beforeEach(async () => {
  h = await createMailHarness({ holdMs: 60_000 });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmx-lf-'));
  sock = path.join(dir, 'mail', 'o.sock');
  bsock = path.join(dir, 'mail', 'b.sock');
  c = counted(h.hub);
  listener = createAgentMailListener({ hub: c.hub, boxId: 'o', socketPath: sock, maxFileBytes: h.maxFile });
  blistener = createAgentMailListener({ hub: h.hub, boxId: 'b', socketPath: bsock, maxFileBytes: h.maxFile });
  await listener.listen();
  await blistener.listen();
  extra = [];
});
afterEach(async () => {
  for (const l of [listener, blistener, ...extra]) await l.close();
  await h.cleanup();
  fs.rmSync(dir, { recursive: true, force: true });
});

// An upload by orders/main, sent to billing in a new thread: { id, thread }.
async function attachOne(data, name = 'notes.txt') {
  const up = await upload(sock, data, { name });
  expect(up.status, up.text).toBe(200);
  const id = up.text.trim();
  const sent = await request(sock, 'POST', '/v1/threads', { form: { session: 'main', to: 'billing', body: 'see the file', files: id } });
  expect(sent.status, sent.text).toBe(200);
  return { id, thread: h.store.threads()[0], sent };
}

describe('agentMailListener: upload', () => {
  test('an upload is stored and answered with its id; send with files= attaches it', async () => {
    const data = Buffer.from('hello, billing\n');
    const up = await upload(sock, data);
    expect(up.status).toBe(200);
    expect(up.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(up.text).toMatch(/^f-[a-hj-km-np-z2-9]{8}\n$/);
    const id = up.text.trim();
    expect(FILE_ID_RE.test(id)).toBe(true);
    expect(fs.readFileSync(h.files.pathOf(id))).toEqual(data);
    expect(c.args).toEqual([['stageFile', { boxId: 'o', session: 'main' }, { name: 'notes.txt', size: data.length }, expect.anything()]]);

    const sent = await request(sock, 'POST', '/v1/threads', { form: { session: 'main', to: 'billing', body: 'see the file', files: id } });
    expect(sent.status, sent.text).toBe(200);
    expect(sent.text).toContain(`attached ${id}  notes.txt  ${fmtSize(data.length)}`);
    expect(c.args[1]).toEqual(['send', { boxId: 'o', session: 'main' }, 'billing', 'see the file', { fresh: undefined, files: [id] }]);
    const [thread] = h.store.threads();
    expect(thread.messages[0].files).toEqual([expect.objectContaining({ id, name: 'notes.txt', size: data.length, type: 'text', sha256: sha(data) })]);

    // and on a reply, from the other side
    const up2 = await upload(bsock, Buffer.from('answer'), { name: 'answer.txt' });
    expect(up2.status).toBe(200);
    const id2 = up2.text.trim();
    const replied = await request(bsock, 'POST', `/v1/threads/${thread.id}/messages`, { form: { session: 'main', body: 'here', files: id2 } });
    expect(replied.status, replied.text).toBe(200);
    expect(h.store.thread(thread.id).messages[1].files).toEqual([expect.objectContaining({ id: id2, name: 'answer.txt' })]);
  });

  test('a name with a space travels in the header and is stored as given', async () => {
    const data = Buffer.from('x'.repeat(100));
    const { id, thread } = await attachOne(data, 'big file.bin');
    expect(thread.messages[0].files[0]).toMatchObject({ id, name: 'big file.bin' });
    const down = await request(bsock, 'GET', `/v1/files/${id}?session=main`);
    expect(down.headers['x-mail-name']).toBe('big file.bin');
  });

  test('Content-Length over the limit is 413 naming the limit, and nothing is written', async () => {
    // the head and the first bytes of a body that would be 1 MiB + 1: answered at once, closed
    const conn = raw(sock, uploadHead({ length: h.maxFile + 1 }) + 'a'.repeat(1000));
    const r = await conn.closed;
    expect(r.status).toBe(413);
    expect(r.text).toBe('too large: a file is at most 1 MB\n');
    expect(r.headers.connection).toBe('close');
    expect(c.calls).toEqual([]);
    expect(onDisk()).toEqual([]);
    expect(h.files.stagedBytes()).toBe(0);

    // exactly the limit is not over it
    const at = await upload(sock, Buffer.alloc(h.maxFile, 1));
    expect(at.status, at.text).toBe(200);
  });

  test('a refused upload is 403 with the hub\'s text, the connection closed and the body unread', async () => {
    // a session that runs no agent stages nothing
    const conn = raw(sock, uploadHead({ session: 'other', length: 1000 }) + 'a'.repeat(100));
    const r = await conn.closed;
    expect(r.status).toBe(403);
    expect(r.text).toBe(`${refusalText('no-agent', { who: 'orders/other' })}\n`);
    expect(r.headers.connection).toBe('close');
    expect(c.calls).toEqual(['stageFile']);
    expect(onDisk()).toEqual([]);
  });

  test('an upload whose hub call rejects is 500 internal error, logged, closed, and frees its slot', async () => {
    const failing = { ...h.hub, stageFile: async () => { throw new Error('statfs failed'); } };
    const fsock = path.join(dir, 'mail', 'f.sock');
    const fl = createAgentMailListener({ hub: failing, boxId: 'o', socketPath: fsock, maxFileBytes: h.maxFile });
    extra.push(fl);
    await fl.listen();
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      // three in a row: with two upload slots, a slot that was not freed would make the third a 503
      for (let i = 0; i < 3; i++) {
        const r = await raw(fsock, `${uploadHead()}0123456789`).closed;
        expect(r.status).toBe(500);
        expect(r.text).toBe('internal error\n');
        expect(r.headers.connection).toBe('close');
      }
      expect(err).toHaveBeenCalledTimes(3);
      expect(err.mock.calls[0][0]).toContain('statfs failed');
    } finally {
      err.mockRestore();
    }
  });

  test('a missing or non-numeric Content-Length, a wrong content type, a bad session, a hidden name, a query string are 400 and never reach the hub', async () => {
    // [what, head, body]; the body is 10 bytes unless given
    const ours = [
      ['no Content-Length', uploadHead({ length: null }), ''],
      ['13 digits', uploadHead({ length: '1000000000000' })],
      ['text/plain', uploadHead({ type: 'text/plain' })],
      ['a form', uploadHead({ type: 'application/x-www-form-urlencoded' })],
      ['no content type', uploadHead({ type: null })],
      ['session a b', uploadHead({ session: 'a b' })],
      ['session x;rm', uploadHead({ session: 'x;rm' })],
      ['session too long', uploadHead({ session: 'a'.repeat(65) })],
      ['no session', uploadHead({ session: null })],
      ['hidden name', uploadHead({ name: '.env' })],
      ['a path', uploadHead({ name: '../notes.txt' })],
      ['a slash', uploadHead({ name: 'a/b.txt' })],
      ['a non-ASCII name', uploadHead({ name: 'né.txt' })],
      ['no name', uploadHead({ name: null })],
      ['a query string', uploadHead({ target: '/v1/files?session=main' })],
      ['an empty query string', uploadHead({ target: '/v1/files?' })],
      ['session twice', uploadHead({ extra: ['X-Mail-Session: main'] })],
      ['name twice', uploadHead({ extra: ['X-Mail-Name: notes.txt'] })],
      ['content type twice', uploadHead({ extra: ['Content-Type: application/octet-stream'] })],
      ['chunked', uploadHead({ length: null, extra: ['Transfer-Encoding: chunked'] }), 'a\r\n0123456789\r\n0\r\n\r\n'],
    ];
    for (const [what, head, body = '0123456789'] of ours) {
      const r = await raw(sock, `${head}${body}`).closed;
      expect(r.status, what).toBe(400);
      expect(r.text, what).toMatch(/^bad request: [^\n]+\n$/);
      expect(r.headers.connection, what).toBe('close');
    }
    // refused by Node's own parser before the listener sees a request: still 400, still closed
    const nodes = [
      ['letters', uploadHead({ length: 'abc' })],
      ['negative', uploadHead({ length: '-1' })],
      ['a fraction', uploadHead({ length: '1.5' })],
      ['Content-Length twice', uploadHead({ extra: ['Content-Length: 10'] })],
    ];
    for (const [what, head] of nodes) {
      const r = await raw(sock, `${head}0123456789`).closed;
      expect(r.status, what).toBe(400);
    }
    expect(c.calls).toEqual([]);
    expect(h.store.refusals()).toEqual([]);
    expect(onDisk()).toEqual([]);
    // the texts name what is wrong
    expect((await raw(sock, uploadHead({ length: null })).closed).text).toBe('bad request: Content-Length is required, in digits\n');
    expect((await raw(sock, `${uploadHead({ extra: ['X-Mail-Session: other'] })}0123456789`).closed).text).toBe('bad request: X-Mail-Session is given more than once\n');
  });

  test('a body shorter than its Content-Length (client closes) leaves no file and no staged entry', async () => {
    const conn = raw(sock, uploadHead({ length: 1000 }) + 'a'.repeat(500));
    await until(() => h.files.stagedBytes() === 1000); // the upload is under way
    conn.sock.end();
    await conn.closed; // (Node's own parser answers a request cut short; that is not the listener's)
    await until(() => h.files.stagedBytes() === 0);
    expect(onDisk()).toEqual([]);
    // the slot is free again and the listener still serves
    expect((await upload(sock, Buffer.from('whole'))).status).toBe(200);
  });

  test('a third concurrent upload is 503', async () => {
    const one = raw(sock, uploadHead({ length: 1000 }) + 'a'.repeat(10));
    const two = raw(sock, uploadHead({ length: 1000, name: 'two.txt' }) + 'a'.repeat(10));
    await until(() => h.files.stagedBytes() === 2000);
    const three = await raw(sock, uploadHead({ name: 'three.txt' }) + '0123456789').closed;
    expect(three.status).toBe(503);
    expect(three.text).toBe('busy: too many files are being uploaded, try again later\n');
    expect(three.headers.connection).toBe('close');
    expect(c.calls).toEqual(['stageFile', 'stageFile']);
    // other requests are not uploads and still pass
    expect((await request(sock, 'GET', '/v1/ping')).status).toBe(200);

    one.sock.destroy();
    two.sock.destroy();
    await until(() => h.files.stagedBytes() === 0);
    expect((await upload(sock, Buffer.from('now'))).status).toBe(200);
  });

  test('a 300 KB upload passes although text requests stay capped at 262144 bytes', async () => {
    const data = crypto.randomBytes(300 * 1024);
    const up = await upload(sock, data, { name: 'shot.png' });
    expect(up.status, up.text).toBe(200);
    expect(fs.readFileSync(h.files.pathOf(up.text.trim()))).toEqual(data);

    const head = 'session=main&to=billing&body=';
    const over = head + 'a'.repeat(262145 - head.length);
    const r = await request(sock, 'POST', '/v1/threads', { body: over, headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
    expect(r.status).toBe(413);
    expect(r.text).toBe('request too large: a message is at most 65536 bytes\n');
  });

  test('close() during an upload ends it and leaves nothing on disk', async () => {
    const conn = raw(sock, uploadHead({ length: 1000 }) + 'a'.repeat(10));
    await until(() => h.files.stagedBytes() === 1000);
    const started = Date.now();
    await listener.close();
    expect(Date.now() - started).toBeLessThan(1000);
    // close() waited for the upload to end: nothing staged, nothing on disk, at once
    expect(h.files.stagedBytes()).toBe(0);
    expect(onDisk()).toEqual([]);
    expect((await conn.closed).status).toBe(null);
    expect(fs.existsSync(sock)).toBe(false);
  });

  test('a stalled upload ends after the idle time, frees its slot and leaves nothing on disk', async () => {
    // The idle time is 10 times the gap between the slow upload's bytes, and far longer than the
    // 503 check below takes, so neither half races a loaded machine (at 200 ms both could).
    const IDLE_MS = 1000;
    const isock = path.join(dir, 'mail', 'i.sock');
    const il = createAgentMailListener({ hub: h.hub, boxId: 'o', socketPath: isock, maxFileBytes: h.maxFile, maxUploads: 1, uploadIdleMs: IDLE_MS });
    extra.push(il);
    await il.listen();

    // body bytes that keep coming, each well within the idle time, keep it alive: 15 gaps of
    // 100 ms, so the upload lasts longer than the idle time and passes only if bytes reset it
    const slowStart = Date.now();
    const slow = raw(isock, uploadHead({ length: 16, extra: ['Connection: close'] }) + 'a');
    for (let i = 0; i < 15; i++) {
      await sleep(100);
      slow.sock.write('a');
    }
    expect((await slow.closed).status).toBe(200);
    expect(Date.now() - slowStart).toBeGreaterThan(IDLE_MS);
    const base = h.files.stagedBytes(); // the slow one, staged

    const stalled = raw(isock, uploadHead({ length: 1000 }) + 'a'.repeat(10));
    await until(() => h.files.stagedBytes() === base + 1000);
    // its slot is taken while it stalls
    expect((await raw(isock, `${uploadHead({ name: 'next.txt' })}0123456789`).closed).status).toBe(503);
    const r = await stalled.closed;
    expect(r.status).toBe(null);
    await until(() => h.files.stagedBytes() === base);
    expect(onDisk().filter((f) => f.endsWith('.tmp'))).toEqual([]);
    expect(onDisk()).toHaveLength(1); // the slow one's
    expect((await upload(isock, Buffer.from('fits'), { name: 'next.txt' })).status).toBe(200);

    // an upload that finished leaves no idle timer on its connection: a held wait that follows on
    // the same keep-alive connection is not cut
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    try {
      expect((await upload(isock, Buffer.from('first'), { agent })).status).toBe(200);
      const held = http.request({ socketPath: isock, method: 'GET', path: '/v1/wait?session=main&pane=%251', agent });
      held.on('error', () => {});
      held.end();
      await until(() => h.hub.listening('o').main === 1);
      expect(held.reusedSocket).toBe(true);
      await sleep(IDLE_MS + 500); // past the idle time, which must not cut the wait
      expect(h.hub.listening('o').main).toBe(1);
      held.destroy();
      await until(() => h.hub.listening('o').main === undefined);
    } finally {
      agent.destroy();
    }

    // nor when the wait is pipelined behind the upload, where Node sets no keep-alive timer of its
    // own that would replace it
    const files = onDisk().length;
    const piped = raw(isock, `${uploadHead({ length: 5, name: 'piped.txt' })}piped`
      + 'GET /v1/wait?session=main&pane=%251 HTTP/1.1\r\nHost: x\r\n\r\n');
    await until(() => h.hub.listening('o').main === 1 && onDisk().length === files + 1);
    await sleep(IDLE_MS + 500);
    expect(h.hub.listening('o').main).toBe(1);
    piped.sock.destroy();
    await until(() => h.hub.listening('o').main === undefined);
  });
});

describe('agentMailListener: the files field', () => {
  test('files= with six ids, a repeated id, or a non-id is 400 before any hub call', async () => {
    const ids = (n) => Array.from({ length: n }, (_, i) => `f-abcdefg${'abcdefgh'[i]}`);
    const bad = [
      ids(6).join(','),
      [ids(1)[0], ids(1)[0]].join(','),
      'f-ABCDEFGH',
      'f-abcdefgi', // i is not in the alphabet
      't-abcdefgh',
      '',
      `${ids(2).join(',')},`,
      `${ids(2).join(', ')}`,
      'f-abcdefgh/../x',
    ];
    for (const files of bad) {
      const s = await request(sock, 'POST', '/v1/threads', { form: { session: 'main', to: 'billing', body: 'x', files } });
      expect(s.status, files).toBe(400);
      expect(s.text, files).toBe('bad request: files is not a list of file ids\n');
      const r = await request(sock, 'POST', '/v1/threads/t-abcdefgh/messages', { form: { session: 'main', body: 'x', files } });
      expect(r.status, files).toBe(400);
      expect(r.text, files).toBe('bad request: files is not a list of file ids\n');
    }
    const twice = await request(sock, 'POST', '/v1/threads', {
      body: `session=main&to=billing&body=x&files=${ids(1)[0]}&files=${ids(2)[1]}`,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    });
    expect(twice.status).toBe(400);
    expect(twice.text).toBe('bad request: files is given more than once\n');
    expect(c.calls).toEqual([]);
    expect(h.store.refusals()).toEqual([]);

    // five well-formed ids is the limit, not four: they reach the hub, which has none of them staged
    const five = await request(sock, 'POST', '/v1/threads', { form: { session: 'main', to: 'billing', body: 'x', files: ids(5).join(',') } });
    expect(five.status).toBe(403);
    expect(five.text).toBe(`${refusalText('file-not-staged')}\n`);
    expect(c.args).toEqual([['send', { boxId: 'o', session: 'main' }, 'billing', 'x', { fresh: undefined, files: ids(5) }]]);
    expect(h.store.threads()).toEqual([]);
  });
});

describe('agentMailListener: download', () => {
  test('a download streams the bytes with name, size and sha256, and logs the fetch when the body was written', async () => {
    const data = crypto.randomBytes(200 * 1024);
    const { id } = await attachOne(data, 'shot.png');
    const r = await request(bsock, 'GET', `/v1/files/${id}?session=main`);
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toBe('application/octet-stream');
    expect(r.headers['content-length']).toBe(String(data.length));
    expect(r.headers['x-mail-name']).toBe('shot.png');
    expect(r.headers['x-mail-sha256']).toBe(sha(data));
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.body.equals(data)).toBe(true);
    await until(() => h.store.findFile(id).file.fetchCount === 1);
    expect(h.store.findFile(id).file.fetches).toEqual([{ boxId: 'b', session: 'main', at: h.clock }]);

    // the sender may fetch its own file too
    const own = await request(sock, 'GET', `/v1/files/${id}?session=main`);
    expect(own.status).toBe(200);
    expect(own.body.equals(data)).toBe(true);
    await until(() => h.store.findFile(id).file.fetchCount === 2);
  });

  test('a download the client abandons half-way logs no fetch', async () => {
    // 1 MiB: far more than the socket buffers hold, so the response cannot finish unread
    const data = crypto.randomBytes(h.maxFile);
    const { id } = await attachOne(data, 'big.bin');
    const conn = net.connect(bsock);
    conn.on('error', () => {});
    let got = 0;
    conn.on('data', (chunk) => {
      got += chunk.length;
      conn.destroy();
    });
    conn.write(`GET /v1/files/${id}?session=main HTTP/1.1\r\nHost: x\r\n\r\n`);
    await until(() => got > 0);
    await sleep(200);
    expect(h.store.findFile(id).file.fetchCount).toBe(0);

    // a whole download after it is the first fetch logged
    const whole = await request(bsock, 'GET', `/v1/files/${id}?session=main`);
    expect(whole.body.equals(data)).toBe(true);
    await until(() => h.store.findFile(id).file.fetchCount === 1);
    await sleep(100);
    expect(h.store.findFile(id).file.fetchCount).toBe(1);
  });

  test('a client that reads the whole body and closes at once is a fetch, every time', async () => {
    // What curl does: read Content-Length bytes, then close. Its EOF can reach the server before
    // the response's own end, so the response closes without `finish` (measured with curl: 40
    // fetches in a row recorded 21 to 34 times). The client runs in its own process, as curl
    // does: in this process it would share the server's event loop, which narrows the race.
    const data = crypto.randomBytes(200 * 1024);
    const { id } = await attachOne(data, 'shot.png');
    const N = 40;
    const client = `
      const net = require('node:net');
      const [sock, path, n] = process.argv.slice(1);
      const once = () => new Promise((resolve, reject) => {
        const conn = net.connect(sock);
        conn.on('error', reject);
        let buf = Buffer.alloc(0);
        conn.on('data', (chunk) => {
          buf = Buffer.concat([buf, chunk]);
          const at = buf.indexOf('\\r\\n\\r\\n');
          if (at === -1) return;
          const length = Number(/\\r\\ncontent-length: (\\d+)\\r\\n/i.exec(buf.subarray(0, at).toString('latin1'))[1]);
          if (buf.length - at - 4 < length) return;
          conn.destroy();
          resolve(buf.length - at - 4);
        });
        conn.write('GET ' + path + ' HTTP/1.1\\r\\nHost: x\\r\\n\\r\\n');
      });
      (async () => { const got = []; for (let i = 0; i < Number(n); i++) got.push(await once()); console.log(got.join(',')); })();
    `;
    const out = await new Promise((resolve, reject) => {
      execFile(process.execPath, ['-e', client, bsock, `/v1/files/${id}?session=main`, String(N)], (e, stdout) => (e ? reject(e) : resolve(stdout)));
    });
    expect(out.trim().split(',').map(Number)).toEqual(Array(N).fill(data.length));
    await until(() => h.store.findFile(id).file.fetchCount === N).catch(() => {});
    expect(h.store.findFile(id).file.fetchCount).toBe(N);
  });

  test('GET /v1/files/<not an id> is 400; an unknown id is 403 with the participant refusal', async () => {
    for (const p of ['/v1/files/f-ABCDEFGH?session=main', '/v1/files/f-abcdefgi?session=main', '/v1/files/t-abcdefgh?session=main', '/v1/files/f-abcdefgh?session=a%20b', '/v1/files/f-abcdefgh']) {
      const r = await request(sock, 'GET', p);
      expect(r.status, p).toBe(400);
      expect(r.text, p).toMatch(/^bad request: [^\n]+\n$/);
    }
    expect((await request(sock, 'GET', '/v1/files/f-ABCDEFGH?session=main')).text).toBe('bad request: not a file id\n');
    expect(c.calls).toEqual([]);

    const r = await request(sock, 'GET', '/v1/files/f-abcdefgh?session=main');
    expect(r.status).toBe(403);
    expect(r.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(r.text).toBe(`${refusalText('not-a-participant')}\n`);
    expect(c.calls).toEqual(['fetchFile']);

    // not a download route
    for (const [method, p] of [['GET', '/v1/files'], ['POST', '/v1/files/f-abcdefgh'], ['GET', '/v1/files/f-abcdefgh/x'], ['HEAD', '/v1/files/f-abcdefgh?session=main']]) {
      expect((await request(sock, method, p)).status, `${method} ${p}`).toBe(404);
    }
  });

  test('a file whose bytes vanished after the grant is 403 removed: missing, never a 500', async () => {
    const { id } = await attachOne(Buffer.from('soon gone'));
    fs.unlinkSync(h.files.pathOf(id)); // behind the catalogue's back, as a removal racing the fetch
    const r = await request(bsock, 'GET', `/v1/files/${id}?session=main`);
    expect(r.status).toBe(403);
    expect(r.text).toBe(`${refusalText('file-removed', { reason: 'missing' })}\n`);
    await sleep(50);
    expect(h.store.findFile(id).file.fetchCount).toBe(0);
  });

  test('a grant whose name, size or sha256 fails its rule on the way out is a logged 500: no file header, no fetch', async () => {
    const { id } = await attachOne(Buffer.from('bytes'));
    const real = await h.hub.fetchFile({ boxId: 'b', session: 'main' }, id);
    let over = {};
    let done = 0;
    const odd = { ...h.hub, fetchFile: async () => ({ ...real, ...over, done: () => { done += 1; } }) };
    const osock = path.join(dir, 'mail', 'x.sock');
    const ol = createAgentMailListener({ hub: odd, boxId: 'b', socketPath: osock, maxFileBytes: h.maxFile });
    extra.push(ol);
    await ol.listen();
    // Every name and digest here but the last name is a value Node's writeHead sends as it is (no
    // CR or LF), so only the listener's own re-check stands between it and a 200 that carries it.
    // A bad size would also fail the size check against the disk, so the log line, which names the
    // rule that refused, is what pins the size re-check.
    const NAME = 'its name does not pass the file name rule';
    const SIZE = 'its size is not a whole number';
    const SHA = 'its sha256 is not 64 lowercase hex digits';
    const cases = [
      [{ name: '.env' }, NAME],
      [{ name: 'a/b' }, NAME],
      [{ name: 'x (1).png' }, NAME],
      [{ name: 'evil\r\nX-Injected: 1' }, NAME],
      [{ size: 5.5 }, SIZE],
      [{ size: -1 }, SIZE],
      [{ size: '5' }, SIZE],
      [{ sha256: real.sha256.toUpperCase() }, SHA],
      [{ sha256: real.sha256.slice(1) }, SHA],
      [{ sha256: `${real.sha256} ` }, SHA],
    ];
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const [bad, rule] of cases) {
        over = bad;
        err.mockClear();
        const r = await request(osock, 'GET', `/v1/files/${id}?session=main`);
        const what = JSON.stringify(bad);
        expect(r.status, what).toBe(500);
        expect(r.text, what).toBe('internal error\n');
        expect(r.headers['content-type'], what).toBe('text/plain; charset=utf-8');
        expect(r.headers['x-mail-name'], what).toBeUndefined();
        expect(r.headers['x-mail-sha256'], what).toBeUndefined();
        expect(r.headers['x-injected'], what).toBeUndefined();
        expect(err, what).toHaveBeenCalledTimes(1);
        expect(err.mock.calls[0][0], what).toBe(`[tmuxifier] agent mail listener: file ${id}: ${rule}`);
      }
    } finally {
      err.mockRestore();
    }
    await sleep(50);
    expect(done).toBe(0);
    expect(h.store.findFile(id).file.fetchCount).toBe(0);
    // the same grant, unaltered, is a whole download
    over = {};
    const ok = await request(osock, 'GET', `/v1/files/${id}?session=main`);
    expect(ok.status).toBe(200);
    expect(ok.text).toBe('bytes');
  });
});
