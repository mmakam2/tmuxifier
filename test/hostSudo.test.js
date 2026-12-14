import { describe, test, expect, afterEach } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  createHostSudo, cleanText, newLimiter, isCooling, limiterEnded, limiterAnswered,
} from '../src/server/hostSudo.js';

// The host-sudo approval relay over a real unix socket. Time is a manual clock the test
// advances (real socket I/O keeps flowing, nothing sleeps through real seconds); the asker is
// a plain net client that writes one line and reads until the server ends the connection.
// Characters that are unsafe in a source file are written as numbers.

const MIN = 60_000;
const CUT = String.fromCharCode(0x2026);
const NONE = { v: 1, status: 'none' };

function makeClock(start = 1_000_000) {
  let t = start;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => t,
    setTimeoutFn(fn, ms) {
      seq += 1;
      timers.set(seq, { at: t + ms, fn });
      return seq;
    },
    clearTimeoutFn(handle) { timers.delete(handle); },
    advance(ms) {
      const target = t + ms;
      for (;;) {
        let nextId = null;
        for (const [id, tm] of timers) {
          if (tm.at <= target && (nextId === null || tm.at < timers.get(nextId).at)) nextId = id;
        }
        if (nextId === null) break;
        const tm = timers.get(nextId);
        timers.delete(nextId);
        t = Math.max(t, tm.at);
        tm.fn();
      }
      t = target;
    },
    count: () => timers.size,
  };
}

const b64u = (n) => crypto.randomBytes(n).toString('base64url');
const CRED = b64u(32);
const RPID = 'tmuxifier.example.com';

// The relay's log lines, exactly: fixed strings, nothing from a request in them.
const LOG_VERSION = 'host sudo: refused a request with an unsupported version: the installed helper and this server disagree; install the helper of this release again (docs/DEPLOY.md, "Keeping it working")';
const LOG_MALFORMED = 'host sudo: dropped a malformed request';
const LOG_OTHER_RP = 'host sudo: dropped a request for another relying party id: the helper was enrolled for another domain; run its enroll again (docs/DEPLOY.md, step 4)';

function validRequest(extra = {}) {
  return {
    v: 1, nonce: b64u(32), rpId: RPID, credentialIds: [CRED], command: '/usr/bin/id', tty: '/dev/pts/3', ...extra,
  };
}

const ANSWER = {
  credentialId: CRED, clientDataJSON: b64u(120), authenticatorData: b64u(37), signature: b64u(70),
};

// Connects, writes `payload` (an object becomes one JSON line) and reads until the server
// closes. `raw` is everything received; `result` the parsed first line, or 'closed' with none.
function open(socketPath, payload) {
  const sock = net.connect({ path: socketPath });
  const chunks = [];
  sock.on('data', (d) => chunks.push(d));
  sock.on('error', () => {});
  if (payload !== undefined) {
    sock.write(typeof payload === 'object' && !Buffer.isBuffer(payload) ? `${JSON.stringify(payload)}\n` : payload);
  }
  const raw = new Promise((resolve) => {
    sock.on('close', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
  const result = raw.then((text) => {
    const nl = text.indexOf('\n');
    return nl < 0 ? 'closed' : JSON.parse(text.slice(0, nl));
  });
  return { sock, raw, result };
}

const ask = (socketPath, payload) => open(socketPath, payload).result;

async function until(cond, what = 'condition') {
  const stop = Date.now() + 5000;
  while (!cond()) {
    if (Date.now() > stop) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setImmediate(r));
  }
}

const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

async function fixture(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-'));
  const socketPath = path.join(dir, 'hs.sock');
  const clock = makeClock();
  const f = { dir, socketPath, clock, published: 0, logs: [], live: 1 };
  f.hs = createHostSudo({
    socketPath,
    rpId: RPID,
    liveClients: () => f.live,
    publish: () => { f.published += 1; },
    now: clock.now,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    log: (m) => f.logs.push(m),
    ...overrides,
  });
  cleanups.push(async () => {
    await f.hs.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await f.hs.listen();
  // A request left pending: a connection that has sent a valid line and waits.
  f.start = async (extra) => {
    const req = validRequest(extra);
    const conn = open(socketPath, req);
    await until(() => f.hs.pending() !== null, 'a pending request');
    return { req, conn, p: f.hs.pending() };
  };
  return f;
}

describe('the relay', () => {
  test('nobody connected to /live: answered none at once, nothing published', async () => {
    const f = await fixture();
    f.live = 0;
    expect(await ask(f.socketPath, validRequest())).toEqual(NONE);
    expect(f.published).toBe(0);
    expect(f.hs.pending()).toBeNull();
    expect(f.clock.count()).toBe(0);
  });

  test('published, unclaimed for 3 s: answered none', async () => {
    const f = await fixture();
    const { conn } = await f.start();
    expect(f.published).toBe(1);
    f.clock.advance(2999);
    expect(f.hs.pending()).not.toBeNull();
    f.clock.advance(1);
    expect(await conn.result).toEqual(NONE);
    expect(f.hs.pending()).toBeNull();
    expect(f.clock.count()).toBe(0);
  });

  test('claimed then answered: the helper gets the answer verbatim, once, and pending() is null', async () => {
    const f = await fixture();
    const { conn, p } = await f.start();
    expect(f.hs.claim(p.id)).toBe(true);
    f.clock.advance(10_000); // a claimed request is no longer on the 3 s clock
    expect(f.hs.pending()).not.toBeNull();
    expect(f.hs.answer(p.id, ANSWER)).toBe(true);
    expect(await conn.result).toEqual({
      v: 1,
      status: 'answer',
      id: ANSWER.credentialId,
      clientDataJSON: ANSWER.clientDataJSON,
      authenticatorData: ANSWER.authenticatorData,
      signature: ANSWER.signature,
    });
    expect((await conn.raw).split('\n')).toHaveLength(2); // one line, then the connection ended
    expect(f.hs.pending()).toBeNull();
    expect(f.hs.answer(p.id, ANSWER)).toBe(false);
    expect(f.hs.deny(p.id)).toBe(false);
    expect(f.clock.count()).toBe(0);
  });

  test('claimed then denied: the helper gets denied', async () => {
    const f = await fixture();
    const { conn, p } = await f.start();
    expect(f.hs.claim(p.id)).toBe(true);
    expect(f.hs.deny(p.id)).toBe(true);
    expect(await conn.result).toEqual({ v: 1, status: 'denied' });
    expect(f.hs.pending()).toBeNull();
    expect(f.clock.count()).toBe(0);
  });

  test('a tab that answers or denies a request nobody claimed has, in effect, claimed it', async () => {
    const f = await fixture();
    const a = await f.start();
    expect(f.hs.answer(a.p.id, ANSWER)).toBe(true);
    expect((await a.conn.result).status).toBe('answer');
    const b = await f.start();
    expect(f.hs.deny(b.p.id)).toBe(true);
    expect((await b.conn.result).status).toBe('denied');
    // The denial counted: the unclaimed-by-name request cooled like a claimed one.
    expect(await ask(f.socketPath, validRequest())).toEqual(NONE);
  });

  test('a second claim of the same request is true, and the first cancels the 3 s clock', async () => {
    const f = await fixture();
    const { conn, p } = await f.start();
    expect(f.hs.claim(p.id)).toBe(true);
    expect(f.hs.claim(p.id)).toBe(true);
    f.clock.advance(5000);
    expect(f.hs.pending()).not.toBeNull();
    f.hs.deny(p.id);
    await conn.result;
  });

  test('pending() carries challenge = the nonce, the ids, command, tty and a falling expiresInMs', async () => {
    const f = await fixture();
    const { req, p } = await f.start({ credentialIds: [CRED, b64u(16)] });
    f.hs.claim(p.id); // a claimed request runs on its own 60 s deadline, not the 3 s claim window
    expect(p).toEqual({
      id: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/),
      challenge: req.nonce,
      rpId: RPID,
      credentialIds: req.credentialIds,
      command: '/usr/bin/id',
      tty: '/dev/pts/3',
      expiresInMs: 60_000,
    });
    f.clock.advance(12_000);
    expect(f.hs.pending().expiresInMs).toBe(48_000);
    // A fresh object each call: a caller that edits it changes nothing.
    const mine = f.hs.pending();
    mine.credentialIds.push('x');
    mine.command = 'changed';
    expect(f.hs.pending().credentialIds).toEqual(req.credentialIds);
    expect(f.hs.pending().command).toBe('/usr/bin/id');
    expect(f.hs.pending()).not.toBe(f.hs.pending());
  });

  test('request ids are random and differ between requests', async () => {
    const f = await fixture();
    const a = await f.start();
    f.hs.deny(a.p.id);
    await a.conn.result;
    f.clock.advance(30_000);
    const b = await f.start();
    expect(b.p.id).not.toBe(a.p.id);
  });

  test('a missing command or tty reads as an empty string', async () => {
    const f = await fixture();
    const req = validRequest();
    delete req.command;
    delete req.tty;
    open(f.socketPath, req);
    await until(() => f.hs.pending() !== null);
    expect(f.hs.pending()).toMatchObject({ command: '', tty: '' });
  });

  test('a second request while one is pending is answered none and disturbs nothing', async () => {
    const f = await fixture();
    const { conn, p } = await f.start();
    expect(await ask(f.socketPath, validRequest())).toEqual(NONE);
    expect(f.published).toBe(1);
    expect(f.hs.pending().id).toBe(p.id);
    expect(f.hs.claim(p.id)).toBe(true);
    expect(f.hs.answer(p.id, ANSWER)).toBe(true);
    expect((await conn.result).status).toBe('answer');
  });

  test('the helper hangs up: pending() becomes null and a late answer() is false', async () => {
    const f = await fixture();
    const { conn, p } = await f.start();
    conn.sock.destroy();
    await until(() => f.hs.pending() === null, 'the hang-up');
    expect(f.hs.answer(p.id, ANSWER)).toBe(false);
    expect(f.hs.claim(p.id)).toBe(false);
    expect(f.clock.count()).toBe(0);
  });

  test('its own deadline: a claimed request is ended with none after 60 s', async () => {
    const f = await fixture();
    const { conn, p } = await f.start();
    f.hs.claim(p.id);
    f.clock.advance(59_999);
    expect(f.hs.pending()).not.toBeNull();
    f.clock.advance(1);
    expect(await conn.result).toEqual(NONE);
    expect(f.hs.pending()).toBeNull();
    expect(f.clock.count()).toBe(0);
  });

  test('the deadline counts from the request\'s arrival, not from the claim', async () => {
    const f = await fixture();
    const { conn, p } = await f.start();
    f.clock.advance(2000);
    f.hs.claim(p.id);
    f.clock.advance(57_999);
    expect(f.hs.pending()).not.toBeNull();
    f.clock.advance(1);
    expect(await conn.result).toEqual(NONE);
  });

  test('a non-string or unknown id is false for claim, answer and deny, never a throw', async () => {
    const f = await fixture();
    expect(f.hs.claim('nothing')).toBe(false); // nothing pending
    const { p } = await f.start();
    for (const bad of [undefined, null, 5, {}, [], ['x'], true, 'nope', p.id.toUpperCase(), `${p.id}x`, '']) {
      expect(f.hs.claim(bad)).toBe(false);
      expect(f.hs.answer(bad, ANSWER)).toBe(false);
      expect(f.hs.deny(bad)).toBe(false);
    }
    expect(f.hs.pending()).not.toBeNull();
  });
});

describe('the limiter', () => {
  const endWith = {
    deny: (f, p) => f.hs.deny(p.id),
    expire: (f, p) => { f.hs.claim(p.id); f.clock.advance(60_000); },
    hangup: (f, p, c) => { f.hs.claim(p.id); c.sock.destroy(); },
  };

  // Runs one claimed request to the given ending and waits until it is over.
  async function claimedAnd(f, how) {
    const { conn, p } = await f.start();
    f.hs.claim(p.id);
    endWith[how](f, p, conn);
    await until(() => f.hs.pending() === null, 'the request to end');
    await conn.raw;
  }

  test('cooling: after a claimed denial, a request within 30 s is none without a publish', async () => {
    const f = await fixture();
    await claimedAnd(f, 'deny');
    expect(f.published).toBe(1);
    f.clock.advance(29_999);
    expect(await ask(f.socketPath, validRequest())).toEqual(NONE);
    expect(f.published).toBe(1);
    expect(f.hs.pending()).toBeNull();
    f.clock.advance(1);
    await f.start();
    expect(f.published).toBe(2);
  });

  test('a claimed expiry cools like a denial', async () => {
    const f = await fixture();
    await claimedAnd(f, 'expire');
    expect(await ask(f.socketPath, validRequest())).toEqual(NONE);
    expect(f.published).toBe(1);
  });

  test('a hang-up after a claim cools like an expiry; a hang-up before any claim does not', async () => {
    const f = await fixture();
    const a = await f.start();
    a.conn.sock.destroy();
    await until(() => f.hs.pending() === null);
    await f.start(); // not cooling: accepted at once
    expect(f.published).toBe(2);

    const g = await fixture();
    await claimedAnd(g, 'hangup');
    expect(await ask(g.socketPath, validRequest())).toEqual(NONE);
    expect(g.published).toBe(1);
  });

  test('three claimed denials or expiries in a row cool for 5 min, then the count starts over', async () => {
    const f = await fixture();
    await claimedAnd(f, 'deny');
    f.clock.advance(30_000);
    await claimedAnd(f, 'expire');
    f.clock.advance(30_000);
    await claimedAnd(f, 'hangup');
    expect(f.published).toBe(3);
    f.clock.advance(5 * MIN - 1);
    expect(await ask(f.socketPath, validRequest())).toEqual(NONE);
    expect(f.published).toBe(3);
    f.clock.advance(1);
    await claimedAnd(f, 'deny'); // the first of a new streak: 30 s, not 5 min
    f.clock.advance(30_000);
    await f.start();
    expect(f.published).toBe(5);
  });

  test('a relayed answer resets the streak and starts no cooling', async () => {
    const f = await fixture();
    await claimedAnd(f, 'deny');
    f.clock.advance(30_000);
    await claimedAnd(f, 'deny');
    f.clock.advance(30_000);
    const a = await f.start();
    f.hs.claim(a.p.id);
    f.hs.answer(a.p.id, ANSWER);
    await a.conn.result;
    // No cooling after an answer, and the streak is back to 0: two more denials make 30 s each.
    const b = await f.start();
    f.hs.claim(b.p.id);
    f.hs.deny(b.p.id);
    await b.conn.result;
    f.clock.advance(30_000);
    await claimedAnd(f, 'deny');
    f.clock.advance(30_000);
    await f.start(); // would be refused for 5 min had the streak survived the answer
    expect(f.published).toBe(6);
  });

  test('10 quiet minutes reset the streak', async () => {
    const f = await fixture();
    await claimedAnd(f, 'deny');
    f.clock.advance(30_000);
    await claimedAnd(f, 'deny');
    f.clock.advance(10 * MIN);
    await claimedAnd(f, 'deny'); // a first, not a third
    f.clock.advance(30_000);
    await f.start();
    expect(f.published).toBe(4);
  });

  test('9 minutes 59 seconds of quiet do not reset the streak', async () => {
    const f = await fixture();
    await claimedAnd(f, 'deny');
    f.clock.advance(30_000);
    await claimedAnd(f, 'deny');
    f.clock.advance(10 * MIN - 1);
    await claimedAnd(f, 'deny'); // the third: 5 min
    f.clock.advance(5 * MIN - 1);
    expect(await ask(f.socketPath, validRequest())).toEqual(NONE);
  });

  test('unclaimed requests never start a cooling period or touch the streak', async () => {
    const f = await fixture();
    for (let i = 0; i < 5; i += 1) {
      const { conn } = await f.start();
      f.clock.advance(3000); // nobody claimed in 3 s
      expect(await conn.result).toEqual(NONE);
    }
    expect(f.published).toBe(5);
    // Two claimed denials after them are still a first and a second.
    await claimedAnd(f, 'deny');
    f.clock.advance(30_000);
    await claimedAnd(f, 'deny');
    f.clock.advance(30_000);
    await f.start();
    expect(f.published).toBe(8);
  });

  test('requests refused for another reason (no clients, another pending, cooling) do not extend anything', async () => {
    const f = await fixture();
    await claimedAnd(f, 'deny');
    f.clock.advance(20_000);
    expect(await ask(f.socketPath, validRequest())).toEqual(NONE); // refused while cooling
    f.clock.advance(10_000);
    await f.start(); // 30 s after the denial: not 30 s after the refused try
    expect(f.published).toBe(2);
  });

  describe('the arithmetic on its own', () => {
    const cfg = { coolMs: 30_000, longCoolMs: 300_000, streak: 3, quietMs: 600_000 };

    test('a fresh limiter is not cooling', () => {
      expect(isCooling(newLimiter(), 0)).toBe(false);
      expect(isCooling(newLimiter(), 1_000_000)).toBe(false);
    });

    test('an ending starts cooling for coolMs, the third in a row for longCoolMs and restarts the streak', () => {
      let s = limiterEnded(newLimiter(), 1000, cfg);
      expect(isCooling(s, 30_999)).toBe(true);
      expect(isCooling(s, 31_000)).toBe(false);
      s = limiterEnded(s, 40_000, cfg);
      expect(isCooling(s, 69_999)).toBe(true);
      expect(isCooling(s, 70_000)).toBe(false);
      s = limiterEnded(s, 80_000, cfg);
      expect(isCooling(s, 379_999)).toBe(true);
      expect(isCooling(s, 380_000)).toBe(false);
      s = limiterEnded(s, 400_000, cfg);
      expect(isCooling(s, 429_999)).toBe(true);
      expect(isCooling(s, 430_000)).toBe(false);
    });

    test('an answer resets the streak and leaves the cooling clock alone', () => {
      let s = limiterEnded(limiterEnded(newLimiter(), 0, cfg), 40_000, cfg);
      s = limiterAnswered(s, 80_000);
      expect(isCooling(s, 80_000)).toBe(false);
      s = limiterEnded(limiterEnded(s, 90_000, cfg), 130_000, cfg);
      expect(isCooling(s, 130_000 + 30_000)).toBe(false); // still only the second
    });

    test('the quiet reset is computed at the next ending, from the last one that counted', () => {
      let s = limiterEnded(limiterEnded(newLimiter(), 0, cfg), 40_000, cfg);
      s = limiterEnded(s, 40_000 + 600_000, cfg);
      expect(isCooling(s, 40_000 + 600_000 + 30_000)).toBe(false);
      expect(isCooling(s, 40_000 + 600_000 + 29_999)).toBe(true);
    });

    test('the inputs are not modified', () => {
      const s = newLimiter();
      const copy = { ...s };
      limiterEnded(s, 5, cfg);
      limiterAnswered(s, 5);
      expect(s).toEqual(copy);
    });
  });
});

describe('the request line', () => {
  test('a request with another v is answered {"status":"version"} and logs one fixed line', async () => {
    const f = await fixture();
    const req = validRequest({ v: 2, command: 'a-secret-command' });
    expect(await ask(f.socketPath, req)).toEqual({ v: 1, status: 'version' });
    // One fixed line that names the fix, and keeps the words the install guide greps for.
    expect(f.logs).toEqual([LOG_VERSION]);
    expect(f.logs[0]).toContain('unsupported version');
    for (const text of [req.nonce, req.command, req.rpId, req.tty]) expect(f.logs[0]).not.toContain(text);
    expect(f.published).toBe(0);
    expect(f.hs.pending()).toBeNull();
    // Whatever else is in the object, a request that is not v 1 is a version mismatch.
    expect(await ask(f.socketPath, { v: '1' })).toEqual({ v: 1, status: 'version' });
    expect(await ask(f.socketPath, {})).toEqual({ v: 1, status: 'version' });
  });

  test('an oversize request line (> 4096 bytes) is dropped: socket closed, nothing pending', async () => {
    const f = await fixture();
    const long = `${JSON.stringify(validRequest({ command: 'x'.repeat(5000) }))}\n`;
    expect(await ask(f.socketPath, long)).toBe('closed');
    expect(f.published).toBe(0);
    expect(f.hs.pending()).toBeNull();
    expect(f.logs).toEqual([LOG_MALFORMED]);
  });

  test('an oversize line with no newline is dropped as soon as the limit is passed, not after 2 s', async () => {
    const f = await fixture();
    const c = open(f.socketPath, Buffer.alloc(4200, 0x61));
    expect(await c.result).toBe('closed'); // the clock never moved
    expect(f.hs.pending()).toBeNull();
    expect(f.logs).toEqual([LOG_MALFORMED]);
    // Slow growth is caught too: the limit is on what has been buffered, whatever the chunking.
    const d = open(f.socketPath);
    for (let i = 0; i < 5; i += 1) {
      d.sock.write(Buffer.alloc(1000, 0x61));
      await new Promise((r) => setImmediate(r));
    }
    expect(await d.result).toBe('closed');
  });

  test('a request line of 4096 bytes with its newline (the helper\'s own limit) is read; one byte more is not', async () => {
    const f = await fixture();
    const req = validRequest({ command: '' });
    const padded = (n) => `${JSON.stringify({ ...req, command: 'c'.repeat(n) })}\n`;
    const room = 4096 - Buffer.byteLength(padded(0));
    expect(Buffer.byteLength(padded(room))).toBe(4096);
    expect(await ask(f.socketPath, padded(room + 1))).toBe('closed');
    expect(f.hs.pending()).toBeNull();
    open(f.socketPath, padded(room));
    await until(() => f.hs.pending() !== null);
    expect(f.hs.pending().command).toBe(`${'c'.repeat(255)}${CUT}`); // the server's own cap still applies
  });

  test('a connection that sends no complete line within 2 s is closed', async () => {
    const f = await fixture();
    const silent = open(f.socketPath);
    const half = open(f.socketPath, '{"v":1,"nonce":');
    await new Promise((r) => setTimeout(r, 30)); // let both connect
    f.clock.advance(1999);
    expect(f.clock.count()).toBe(2);
    f.clock.advance(1);
    expect(await silent.result).toBe('closed');
    expect(await half.result).toBe('closed');
    expect(f.clock.count()).toBe(0);
    expect(f.logs).toEqual([]); // a connection that never sent a line is not a request
  });

  test('bytes after the first line are ignored', async () => {
    const f = await fixture();
    const first = validRequest();
    const second = validRequest();
    const c = open(f.socketPath, `${JSON.stringify(first)}\n${JSON.stringify(second)}\ngarbage\n`);
    await until(() => f.hs.pending() !== null);
    expect(f.hs.pending().challenge).toBe(first.nonce);
    expect(f.published).toBe(1);
    c.sock.write(Buffer.alloc(100_000, 0x61)); // and later bytes are read and dropped too
    await new Promise((r) => setTimeout(r, 30));
    expect(f.hs.pending().challenge).toBe(first.nonce);
    f.hs.deny(f.hs.pending().id);
    await c.result;
  });

  test('a request split over several writes is assembled', async () => {
    const f = await fixture();
    const line = `${JSON.stringify(validRequest())}\n`;
    const c = open(f.socketPath);
    c.sock.write(line.slice(0, 20));
    await new Promise((r) => setTimeout(r, 20));
    c.sock.write(line.slice(20));
    await until(() => f.hs.pending() !== null);
  });

  test('command and tty are capped to 256 / 64 and stripped of control characters again', async () => {
    const f = await fixture();
    const u = (...codes) => String.fromCharCode(...codes);
    const command = `${u(0x1b)}[31mls${u(0x07, 0x7f, 0x85, 0x2028, 0x202e, 0x2066)} -la ${'y'.repeat(400)}`;
    const tty = `${u(0x09)}${'t'.repeat(100)}`;
    open(f.socketPath, validRequest({ command, tty }));
    await until(() => f.hs.pending() !== null);
    const p = f.hs.pending();
    expect(p.command).toBe(`[31mls -la ${'y'.repeat(256 - 1 - '[31mls -la '.length)}${CUT}`);
    expect(p.command).toHaveLength(256);
    expect(p.tty).toBe(`${'t'.repeat(63)}${CUT}`);
    expect(p.tty).toHaveLength(64);
  });

  // A malformed request is dropped with one fixed line in the log, so a helper whose
  // configuration the relay cannot use is not silence. Nothing from the request is in it.
  describe('malformed requests close the socket with no answer line, and log one fixed line', () => {
    const cases = {
      'bad JSON': '{"v":1,\n',
      'an empty line': '\n',
      'not an object (array)': '[1]\n',
      'not an object (string)': '"x"\n',
      'null': 'null\n',
      'nonce not 32 bytes': validRequest({ nonce: b64u(16) }),
      'nonce 33 bytes': validRequest({ nonce: b64u(33) }),
      'nonce not base64url': validRequest({ nonce: `${b64u(32).slice(0, 42)}+` }),
      'nonce padded': validRequest({ nonce: `${b64u(32)}=` }),
      'nonce a number': validRequest({ nonce: 5 }),
      'no nonce': (() => { const r = validRequest(); delete r.nonce; return r; })(),
      'rpId not a string': validRequest({ rpId: 5 }),
      'rpId empty': validRequest({ rpId: '' }),
      'rpId with a slash': validRequest({ rpId: 'a.example.com/x' }),
      'rpId upper case': validRequest({ rpId: 'Example.com' }),
      'rpId over 253 characters': validRequest({ rpId: `${'a'.repeat(250)}.com` }),
      'no credential ids': validRequest({ credentialIds: [] }),
      'more than 16 credential ids': validRequest({ credentialIds: Array.from({ length: 17 }, () => b64u(8)) }),
      'credential ids not an array': validRequest({ credentialIds: CRED }),
      'a credential id that is not a string': validRequest({ credentialIds: [5] }),
      'a credential id that is not base64url': validRequest({ credentialIds: ['a b'] }),
      'an empty credential id': validRequest({ credentialIds: [''] }),
      'a credential id over 1024 characters': validRequest({ credentialIds: ['a'.repeat(1025)] }),
      'command not a string': validRequest({ command: 5 }),
      'tty not a string': validRequest({ tty: ['x'] }),
    };
    for (const [name, payload] of Object.entries(cases)) {
      test(name, async () => {
        const f = await fixture();
        expect(await ask(f.socketPath, payload)).toBe('closed');
        expect(f.published).toBe(0);
        expect(f.hs.pending()).toBeNull();
        expect(f.logs).toEqual([LOG_MALFORMED]);
      });
    }

    test('16 credential ids and a 1024 character id are the largest accepted', async () => {
      const f = await fixture();
      const ids = Array.from({ length: 15 }, () => b64u(8));
      ids.push('a'.repeat(1024));
      open(f.socketPath, validRequest({ credentialIds: ids }));
      await until(() => f.hs.pending() !== null);
      expect(f.hs.pending().credentialIds).toHaveLength(16);
    });
  });

  // The relay is built with the server's own relying party id and relays nothing for another:
  // after a change of domain the cause is in the log, and a peer on the socket cannot make the
  // tab run a passkey ceremony for some other relying party.
  describe('the relying party id', () => {
    test('a request for another rpId is dropped like a malformed one and logged once, with nothing from it', async () => {
      const f = await fixture();
      const req = validRequest({ rpId: 'other.example.com', command: 'a-secret-command' });
      expect(await ask(f.socketPath, req)).toBe('closed');
      expect(f.published).toBe(0);
      expect(f.hs.pending()).toBeNull();
      expect(f.logs).toEqual([LOG_OTHER_RP]);
      for (const text of [req.nonce, req.command, req.rpId, req.tty]) expect(f.logs[0]).not.toContain(text);
    });

    test('it is dropped whatever else holds: nobody connected, or another request pending', async () => {
      const f = await fixture();
      f.live = 0;
      expect(await ask(f.socketPath, validRequest({ rpId: 'other.example.com' }))).toBe('closed');
      f.live = 1;
      const { conn } = await f.start();
      expect(await ask(f.socketPath, validRequest({ rpId: `x${RPID}` }))).toBe('closed');
      expect(f.logs).toEqual([LOG_OTHER_RP, LOG_OTHER_RP]);
      f.hs.deny(f.hs.pending().id);
      expect(await conn.result).toEqual({ v: 1, status: 'denied' });
    });

    test('a request for this server\'s own rpId is relayed', async () => {
      const f = await fixture();
      const { p } = await f.start();
      expect(p.rpId).toBe(RPID);
      expect(f.published).toBe(1);
      expect(f.logs).toEqual([]);
    });

    test('the relay is not built without a usable rpId of its own', () => {
      const base = { socketPath: '/nonexistent/hs.sock', liveClients: () => 0, publish: () => {}, log: () => {} };
      for (const rpId of [undefined, null, '', 7, 'Example.com', 'a/b', 'x'.repeat(254)]) {
        expect(() => createHostSudo({ ...base, rpId }), String(rpId)).toThrow(/rpId/);
      }
      expect(() => createHostSudo({ ...base, rpId: 'localhost' })).not.toThrow();
    });
  });

  test('many connections at once cost a bounded number of sockets, and the relay keeps working', async () => {
    const f = await fixture();
    const idle = Array.from({ length: 60 }, () => open(f.socketPath));
    const refused = () => idle.filter((c) => c.sock.destroyed).length;
    // Every connection is either one of the (at most 32) the server holds, each with its 2 s timer, or refused.
    await until(() => f.clock.count() + refused() === 60, 'every connection to be accepted or refused');
    expect(f.clock.count()).toBeLessThanOrEqual(32);
    expect(refused()).toBeGreaterThanOrEqual(28);
    f.clock.advance(2000);
    await Promise.all(idle.map((c) => c.result));
    expect(f.clock.count()).toBe(0);
    await f.start();
  });
});

describe('answer()', () => {
  test('refuses fields that are not base64url or exceed 4096 chars, and the request stays pending', async () => {
    const f = await fixture();
    const { conn, p } = await f.start();
    f.hs.claim(p.id);
    const bad = [
      { ...ANSWER, signature: 'ab+cd' },
      { ...ANSWER, signature: 'ab=' },
      { ...ANSWER, signature: 'ab\ncd' },
      { ...ANSWER, signature: '' },
      { ...ANSWER, signature: 'a'.repeat(4097) },
      { ...ANSWER, clientDataJSON: 'not base64url!' },
      { ...ANSWER, authenticatorData: 5 },
      { ...ANSWER, authenticatorData: undefined },
      { ...ANSWER, credentialId: 'a b' },
      { ...ANSWER, credentialId: '' },
      { ...ANSWER, credentialId: 'a'.repeat(4097) },
      { ...ANSWER, credentialId: null },
      { clientDataJSON: ANSWER.clientDataJSON, authenticatorData: ANSWER.authenticatorData, signature: ANSWER.signature },
      null,
      undefined,
      'a string',
      [],
    ];
    for (const fields of bad) {
      expect(f.hs.answer(p.id, fields)).toBe(false);
      expect(f.hs.pending()).not.toBeNull();
    }
    // Four fields that are each fine, but whose line is more than the helper reads (16384).
    const big = {
      credentialId: 'c'.repeat(4096), clientDataJSON: 'd'.repeat(4096), authenticatorData: 'a'.repeat(4096), signature: 's'.repeat(4096),
    };
    expect(f.hs.answer(p.id, big)).toBe(false);
    expect(f.hs.pending()).not.toBeNull();
    // The request is still there to be answered properly.
    expect(f.hs.answer(p.id, { ...ANSWER, signature: 'a'.repeat(4096) })).toBe(true);
    const got = await conn.result;
    expect(got.signature).toBe('a'.repeat(4096));
  });

  test('the largest line the helper reads, 16384 bytes with its newline, is relayed; one byte more is not', async () => {
    const f = await fixture();
    const { conn, p } = await f.start();
    const frame = `${JSON.stringify({ v: 1, status: 'answer', id: '', clientDataJSON: '', authenticatorData: '', signature: '' })}\n`;
    const room = 16384 - Buffer.byteLength(frame);
    const fits = {
      credentialId: 'c'.repeat(4096), clientDataJSON: 'd'.repeat(4096), authenticatorData: 'a'.repeat(4096), signature: 's'.repeat(room - 3 * 4096),
    };
    expect(f.hs.answer(p.id, { ...fits, signature: 's'.repeat(room - 3 * 4096 + 1) })).toBe(false);
    expect(f.hs.answer(p.id, fits)).toBe(true);
    const raw = await conn.raw;
    expect(Buffer.byteLength(raw)).toBe(16384);
  });

  test('base64url values arrive unchanged, whatever they hold', async () => {
    const f = await fixture();
    const { conn, p } = await f.start();
    const odd = { credentialId: '-_-_', clientDataJSON: 'A', authenticatorData: '__', signature: '0-9a-zA-Z_' };
    expect(f.hs.answer(p.id, odd)).toBe(true);
    expect(await conn.result).toEqual({
      v: 1, status: 'answer', id: '-_-_', clientDataJSON: 'A', authenticatorData: '__', signature: '0-9a-zA-Z_',
    });
  });

  test('the server does not look at whether the credential id is one the request listed', async () => {
    const f = await fixture();
    const { conn, p } = await f.start();
    expect(f.hs.answer(p.id, { ...ANSWER, credentialId: b64u(32) })).toBe(true);
    expect((await conn.result).status).toBe('answer');
  });
});

describe('cleanText', () => {
  const u = (...codes) => String.fromCharCode(...codes);

  test('drops controls, C1, DEL, separators and bidi controls, and nothing else', () => {
    const dropped = [
      0x00, 0x09, 0x0a, 0x0d, 0x1b, 0x1f, 0x7f, 0x80, 0x85, 0x9f, 0x2028, 0x2029, 0x061c, 0x200e, 0x200f,
      0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069,
    ];
    for (const code of dropped) expect(cleanText(`a${u(code)}b`, 256)).toBe('ab');
    const kept = [0x20, 0x7e, 0xa0, 0xe9, 0x200b, 0x2027, 0x202f, 0x2065, 0x206a, 0x3042, 0xfeff];
    for (const code of kept) expect(cleanText(`a${u(code)}b`, 256)).toBe(`a${u(code)}b`);
  });

  test('keeps an astral character whole', () => {
    expect(cleanText(`a${u(0xd83d, 0xde00)}b`, 256)).toBe(`a${u(0xd83d, 0xde00)}b`);
  });

  test('a result over the cap is cut to cap - 1 units and ends in the cut mark', () => {
    const out = cleanText('a'.repeat(300), 256);
    expect(out).toBe(`${'a'.repeat(255)}${CUT}`);
    expect(out).toHaveLength(256);
    expect(cleanText('b'.repeat(65), 64)).toBe(`${'b'.repeat(63)}${CUT}`);
  });

  test('a result of the cap or fewer is returned as it is, controls dropped without a mark', () => {
    expect(cleanText('a'.repeat(256), 256)).toBe('a'.repeat(256));
    expect(cleanText(`${'a'.repeat(256)}${u(0x07, 0x1b, 0x202e)}`, 256)).toBe('a'.repeat(256));
    expect(cleanText(`${'a'.repeat(255)}${CUT}`, 256)).toBe(`${'a'.repeat(255)}${CUT}`); // the helper's own mark
  });

  test('a cut never leaves half of a surrogate pair', () => {
    const smile = u(0xd83d, 0xde00);
    // max 10: the cut keeps 9 units, the ninth of which would be the pair's first half.
    expect(cleanText(`${'a'.repeat(8)}${smile}bb`, 10)).toBe(`${'a'.repeat(8)}${CUT}`);
    // A pair that fits whole before the cut is kept.
    expect(cleanText(`${'a'.repeat(7)}${smile}bbb`, 10)).toBe(`${'a'.repeat(7)}${smile}${CUT}`);
  });

  test('a long input is cut without reading all of it into the result', () => {
    expect(cleanText('z'.repeat(1_000_000), 64)).toBe(`${'z'.repeat(63)}${CUT}`);
  });

  test('anything that is not a string is the empty string', () => {
    for (const v of [undefined, null, 5, {}, ['a']]) expect(cleanText(v, 64)).toBe('');
  });
});

describe('the socket', () => {
  test('is 0600, a stale socket file is replaced, close() removes only the file it bound', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const socketPath = path.join(dir, 'hs.sock');

    // A real stale socket: bound by a process that was killed before it could unlink it.
    const child = spawnSync(process.execPath, ['-e',
      `require('node:net').createServer().listen(${JSON.stringify(socketPath)}, () => process.kill(process.pid, 'SIGKILL'))`]);
    expect(child.signal).toBe('SIGKILL');
    expect(fs.lstatSync(socketPath).isSocket()).toBe(true);
    const staleIno = fs.lstatSync(socketPath).ino;

    const make = () => createHostSudo({ socketPath, rpId: RPID, liveClients: () => 0, publish: () => {}, log: () => {} });
    const hs = make();
    await hs.listen();
    const st = fs.lstatSync(socketPath);
    expect(st.isSocket()).toBe(true);
    expect(st.mode & 0o777).toBe(0o600);
    expect(st.ino).not.toBe(staleIno);
    expect(await ask(socketPath, validRequest())).toEqual(NONE); // and it is live: the default clock works too
    await hs.close();
    expect(fs.existsSync(socketPath)).toBe(false);

    // Something else took the path in the meantime: close() leaves it.
    const again = make();
    await again.listen();
    fs.unlinkSync(socketPath);
    fs.writeFileSync(socketPath, 'not ours');
    await again.close();
    expect(fs.readFileSync(socketPath, 'utf8')).toBe('not ours');
  });

  test('a path longer than the platform allows is refused, as is a missing parent folder and a second listen', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const create = (socketPath) => createHostSudo({ socketPath, rpId: RPID, liveClients: () => 0, publish: () => {}, log: () => {} });
    await expect(create(path.join(dir, 'x'.repeat(120))).listen()).rejects.toThrow(/too long/);
    await expect(create(path.join(dir, 'missing', 'hs.sock')).listen()).rejects.toThrow();
    expect(fs.existsSync(path.join(dir, 'missing'))).toBe(false); // the caller makes data/, not this
    const hs = create(path.join(dir, 'hs.sock'));
    await hs.listen();
    await expect(hs.listen()).rejects.toThrow(/already/);
    await hs.close();
    await expect(hs.listen()).rejects.toThrow();
  });

  test('two listen() calls at once bind once; a close() that lands during listen() leaves nothing behind', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const create = () => createHostSudo({ socketPath: path.join(dir, 'hs.sock'), rpId: RPID, liveClients: () => 0, publish: () => {}, log: () => {} });
    const a = create();
    const settled = await Promise.allSettled([a.listen(), a.listen()]);
    expect(settled.map((s) => s.status).sort()).toEqual(['fulfilled', 'rejected']);
    await a.close();
    expect(fs.readdirSync(dir)).toEqual([]);

    const b = create();
    const listening = b.listen();
    const closing = b.close();
    await expect(listening).rejects.toThrow(/closed/);
    await closing;
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  // The socket tests make their own folders: a folder holds exactly the files this module leaves.
  const folder = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
  };
  const make = (socketPath) => createHostSudo({ socketPath, rpId: RPID, liveClients: () => 0, publish: () => {}, log: () => {} });

  test('a newer instance replaces the socket; the older one closing leaves it, and the folder holds one entry', async () => {
    const dir = folder();
    const socketPath = path.join(dir, 'hs.sock');
    const a = make(socketPath);
    await a.listen();
    expect(fs.readdirSync(dir)).toEqual(['hs.sock']);
    const b = make(socketPath);
    await b.listen(); // replaces A's socket file
    expect(fs.readdirSync(dir)).toEqual(['hs.sock']);
    await a.close();
    expect(await ask(socketPath, validRequest())).toEqual(NONE); // B still answers on the public path
    expect(fs.readdirSync(dir)).toEqual(['hs.sock']);
    await b.close();
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  test('listen() then close() leaves the folder empty, and listening again after a close of another instance works', async () => {
    const dir = folder();
    const socketPath = path.join(dir, 'hs.sock');
    const a = make(socketPath);
    await a.listen();
    await a.close();
    expect(fs.readdirSync(dir)).toEqual([]);
    const b = make(socketPath);
    await b.listen();
    expect(await ask(socketPath, validRequest())).toEqual(NONE);
    await b.close();
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  test('a process killed while listening leaves one stale file, and a new instance listens over it', async () => {
    const dir = folder();
    const socketPath = path.join(dir, 'hs.sock');
    const moduleUrl = new URL('../src/server/hostSudo.js', import.meta.url).href;
    const script = `import(${JSON.stringify(moduleUrl)}).then(async ({ createHostSudo }) => {
      const hs = createHostSudo({ socketPath: ${JSON.stringify(socketPath)}, rpId: ${JSON.stringify(RPID)}, liveClients: () => 0, publish() {}, log() {} });
      await hs.listen();
      process.kill(process.pid, 'SIGKILL');
    })`;
    const child = spawnSync(process.execPath, ['-e', script]);
    expect(child.signal).toBe('SIGKILL');
    expect(fs.readdirSync(dir)).toEqual(['hs.sock']);
    expect(fs.lstatSync(socketPath).isSocket()).toBe(true);
    const staleIno = fs.lstatSync(socketPath).ino;

    const hs = make(socketPath);
    await hs.listen();
    expect(fs.lstatSync(socketPath).ino).not.toBe(staleIno);
    expect(fs.readdirSync(dir)).toEqual(['hs.sock']);
    expect(await ask(socketPath, validRequest())).toEqual(NONE);
    await hs.close();
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  describe('something at the path that is not a socket is refused and left alone', () => {
    const cases = {
      'a directory': (dir, target) => {
        fs.mkdirSync(target);
        fs.writeFileSync(path.join(target, 'inside'), 'keep');
      },
      'a regular file': (dir, target) => fs.writeFileSync(target, 'keep'),
      'a symlink to a file': (dir, target) => {
        fs.writeFileSync(path.join(dir, 'elsewhere'), 'keep');
        fs.symlinkSync('elsewhere', target);
      },
      'a dangling symlink': (dir, target) => fs.symlinkSync('nowhere', target),
    };
    const snapshot = (dir) => fs.readdirSync(dir, { recursive: true }).sort().map((name) => {
      const st = fs.lstatSync(path.join(dir, name));
      return [name, st.ino, st.isSymbolicLink() ? fs.readlinkSync(path.join(dir, name)) : st.isFile() ? fs.readFileSync(path.join(dir, name), 'utf8') : st.isDirectory() ? 'dir' : 'other'];
    });
    for (const [name, setup] of Object.entries(cases)) {
      test(name, async () => {
        const dir = folder();
        const target = path.join(dir, 'hs.sock');
        setup(dir, target);
        const before = snapshot(dir);
        await expect(make(target).listen()).rejects.toThrow(/not a socket/);
        expect(snapshot(dir)).toEqual(before); // nothing added, nothing removed, nothing changed
      });
    }

    test('a symlink to a live socket', async () => {
      const dir = folder();
      const other = path.join(dir, 'other.sock');
      const live = net.createServer().listen(other);
      await new Promise((resolve) => live.once('listening', resolve));
      cleanups.push(() => new Promise((resolve) => live.close(() => resolve())));
      fs.symlinkSync('other.sock', path.join(dir, 'hs.sock'));
      const before = snapshot(dir);
      await expect(make(path.join(dir, 'hs.sock')).listen()).rejects.toThrow(/not a socket/);
      expect(snapshot(dir)).toEqual(before);
    });
  });

  describe('the path length limit (sun_path is 108 bytes, NUL included)', () => {
    test('a socket path of 107 bytes listens and answers; 108 is refused with nothing left on disk', async () => {
      const dir = folder();
      const longest = path.join(dir, 'x'.repeat(106 - dir.length));
      expect(Buffer.byteLength(longest)).toBe(107);
      const hs = make(longest);
      await hs.listen();
      expect(await ask(longest, validRequest())).toEqual(NONE);
      await hs.close();
      expect(fs.readdirSync(dir)).toEqual([]);
      await expect(make(`${longest}x`).listen()).rejects.toThrow(/too long/);
      expect(fs.readdirSync(dir)).toEqual([]);
    });

    test('the private name beside the socket is a bind too: a folder of 94 bytes works, 95 does not', async () => {
      const base = folder();
      const deep = (bytes) => {
        const dir = path.join(base, 'd'.repeat(bytes - base.length - 1));
        fs.mkdirSync(dir);
        expect(Buffer.byteLength(dir)).toBe(bytes);
        return dir;
      };
      const fits = deep(94);
      const hs = make(path.join(fits, 'hs.sock')); // 102 bytes itself: only the private name is near the limit
      await hs.listen();
      expect(await ask(path.join(fits, 'hs.sock'), validRequest())).toEqual(NONE);
      await hs.close();
      expect(fs.readdirSync(fits)).toEqual([]);
      const tooDeep = deep(95);
      await expect(make(path.join(tooDeep, 'hs.sock')).listen()).rejects.toThrow(/too long/);
      expect(fs.readdirSync(tooDeep)).toEqual([]);
    });
  });

  test('close() ends a pending request with none, drops open connections and clears every timer', async () => {
    const f = await fixture();
    const { conn, p } = await f.start();
    f.hs.claim(p.id);
    const idle = open(f.socketPath);
    await new Promise((r) => setTimeout(r, 30));
    await f.hs.close();
    expect(await conn.result).toEqual(NONE);
    expect(await idle.result).toBe('closed');
    expect(f.hs.pending()).toBeNull();
    expect(f.hs.claim(p.id)).toBe(false);
    expect(f.hs.answer(p.id, ANSWER)).toBe(false);
    expect(f.clock.count()).toBe(0);
    expect(fs.existsSync(f.socketPath)).toBe(false);
    await f.hs.close(); // twice is fine
  });
});
