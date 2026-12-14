import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

// The server's end of the host's passkey-approved `sudo`: a relay between the root helper
// (deploy/tmuxifier-sudo-helper.mjs, run by PAM) and a browser tab. The helper connects to a
// unix socket, sends one request line carrying a nonce and waits for one answer line; a tab
// claims the request, has the operator sign the nonce with a passkey and posts the signature
// back; this module hands that signature to the helper. The wire format is one JSON object and
// a newline each way (shared-context.md of the plan names every field).
//
// WHAT THIS MODULE IS NOT. It relays and it never verifies. There is no crypto here, no look at
// the passkey store, no check that the credential id in an answer is one the request listed:
// the helper verifies the signature against keys it holds itself, and that check is the whole
// argument that an approval is genuine. Nothing in this file is part of that argument. An
// answer that reaches the helper from here is exactly as trusted as one a process wrote to the
// socket itself, which is to say not at all until the helper has checked it.
//
// WHO CAN TALK TO IT. The socket is `0600` and owned by the service user, so anything running
// as the service user can connect, and `command` and `tty` are claims, not facts: they are
// shown to the operator as what the helper says is asking, and a process that connects directly
// can word them as it likes. They are cleaned again here (cleanText) and rendered as text
// only. Forging them proves nothing and unlocks nothing; at worst it makes a prompt misleading,
// which is what the limiter below exists to keep from becoming a flood.
//
// ONE REQUEST AT A TIME. The state is idle or one pending request. A request that arrives while
// one is pending, while nobody has Tmuxifier open (`liveClients()` is 0) or while a cooling
// period runs is answered `none` before anything is published, on its own connection, and
// touches nothing else. The pending request's connection is the only place its answer is ever
// written. A pending request ends exactly one way, and ending it clears both of its timers:
//   - answer(): the helper gets the `answer` line;
//   - deny(): the helper gets `denied`;
//   - nobody claims it within `claimMs`, or `deadlineMs` after it arrived (the helper has its
//     own 60 s): the helper gets `none`;
//   - the asker hangs up: nothing is written;
//   - close(): the helper gets `none`.
// After any answer line the connection is ended. A tab that answers or denies a request nobody
// claimed has, in effect, claimed it. claim(), answer() and deny() take strings from a route
// and answer false for anything that is not the pending id; they never throw.
//
// THE LIMITER (limiterEnded / limiterAnswered / isCooling, pure and tested alone). Its one job
// is to keep a process from raising prompts at the operator in a loop, and it only holds while
// this server is intact: a compromised server can simply not apply it. A request that was
// claimed and then ends with a denial, the deadline or the asker hanging up starts 30 s of
// cooling and adds one to a streak; the third in a row starts 5 min instead and the streak
// starts over. The hang-up counts, or a process could connect, flash a prompt, hang up and
// repeat without ever cooling. A relayed answer resets the streak and starts no cooling. A
// request nobody claimed (nobody connected, nobody looked in 3 s, a hang-up before a claim)
// never counts, so the limiter cannot be used to lock the operator out by sending nothing a
// person ever saw. Ten minutes with nothing that counts reset the streak; that is computed
// when the next one counts, from `now()`, so no timer holds it.
//
// WHAT THE SOCKET LETS A CLIENT COST. A connection must send its line within 2 s (a timer per
// connection, cleared as soon as the line is in), the line may not pass 4096 bytes (checked on
// what has been buffered, so a line with no newline is dropped as soon as it is too long), at
// most 32 connections are open at once (beyond that Node drops the connection as it is accepted), and bytes
// after the first line are read and discarded. Nothing from a request reaches `log`, a file
// name or an error message: the log lines are fixed strings.
//
// THE SOCKET FILE. Created `0600`; a stale non-directory at the path is replaced and a
// directory never is; the parent folder is the caller's to create (the server makes `data/`),
// so a missing one rejects. libuv unlinks the path a server was bound to when that server
// closes, whatever file is there by then, which would delete a newer instance's socket. So the
// server binds a private name beside the public one (`.<name>`), and the public name is a hard
// link to the same socket: libuv removes the private name, and close() removes the public one
// only while it is still that same file (same `dev` and `ino`).
//
// Tests: test/hostSudo.test.js (a real socket, an injected clock and timers).

const MAX_SOCKET_PATH_BYTES = 107; // sun_path is 108 bytes on Linux, NUL included
const MAX_REQUEST_BYTES = 4096; // the request line, newline included: the helper's own cap
const MAX_ANSWER_BYTES = 16384; // the answer line, newline included: the most the helper reads
const MAX_ANSWER_FIELD = 4096;
const MAX_CONNECTIONS = 32;
const LINE_MS = 2000; // a connection has this long to send its line
const COMMAND_MAX = 256;
const TTY_MAX = 64;
const MAX_CREDENTIAL_IDS = 16;
const MAX_CREDENTIAL_ID_CHARS = 1024;
const NONCE_BYTES = 32;
const RPID_RE = /^[a-z0-9.-]+$/;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;

const NONE = '{"v":1,"status":"none"}';
const DENIED = '{"v":1,"status":"denied"}';
const VERSION = '{"v":1,"status":"version"}';

// What a cut line ends in, so the operator can tell it was cut. The helper marks a cut command
// the same way, so a mark that is already there is just text. By number: see cleanText.
const CUT_MARK = String.fromCharCode(0x2026);

// ---- the limiter: plain values in, plain values out ----------------------------------------

export function newLimiter() {
  return { streak: 0, coolUntil: -Infinity, lastAt: -Infinity };
}

export function isCooling(state, t) {
  return t < state.coolUntil;
}

// A claimed request ended without an answer being relayed (denied, expired, hung up).
// `cfg` is `{ coolMs, longCoolMs, streak, quietMs }`.
export function limiterEnded(state, t, cfg) {
  const quiet = t - state.lastAt >= cfg.quietMs;
  const run = (quiet ? 0 : state.streak) + 1;
  if (run >= cfg.streak) return { streak: 0, coolUntil: t + cfg.longCoolMs, lastAt: t };
  return { streak: run, coolUntil: t + cfg.coolMs, lastAt: t };
}

// An answer was relayed: the streak is over, and no cooling starts (one already running stays).
export function limiterAnswered(state, t) {
  return { streak: 0, coolUntil: state.coolUntil, lastAt: t };
}

// ---- text from the host --------------------------------------------------------------------

// C0 and C1 controls, DEL, the line and paragraph separators, the Arabic letter mark, the
// left-to-right and right-to-left marks, and the bidi embeddings, overrides and isolates:
// nothing that moves the cursor, reorders text or ends a line may reach the operator's screen
// from a process name or a terminal name. All are single UTF-16 units, compared by number: a
// literal bidi override in a source file is itself a hazard. This is the helper's rule (it
// cleans first) with the three marks added, kept here as its own copy because the server must
// not trust that the text came through the helper.
function isUnsafeUnit(code) {
  return code < 0x20 || (code >= 0x7f && code <= 0x9f)
    || code === 0x2028 || code === 0x2029 || code === 0x061c || code === 0x200e || code === 0x200f
    || (code >= 0x202a && code <= 0x202e)
    || (code >= 0x2066 && code <= 0x2069);
}

// Drops the units above; a result of more than `max` units is then cut to `max - 1` and ends in
// the cut mark, so it is `max` at most. A result of `max` or fewer is returned as it is:
// dropping controls alone adds no mark.
export function cleanText(text, max) {
  if (typeof text !== 'string') return '';
  let out = '';
  // One past `max` is enough to know that a cut is due.
  for (let i = 0; i < text.length && out.length <= max; i += 1) {
    if (!isUnsafeUnit(text.charCodeAt(i))) out += text[i];
  }
  if (out.length <= max) return out;
  out = out.slice(0, max - 1);
  // A cut through the middle of a surrogate pair would leave half a character.
  const last = out.charCodeAt(out.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1);
  return out + CUT_MARK;
}

// ---- the request line ----------------------------------------------------------------------

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isB64url = (v, max) => typeof v === 'string' && v.length >= 1 && v.length <= max && B64URL_RE.test(v);

// The fields of a request that is `v: 1`, validated and cleaned; null for anything malformed.
function parseRequest(req) {
  const { nonce, rpId, credentialIds, command = '', tty = '' } = req;
  if (!isB64url(nonce, 64) || Buffer.from(nonce, 'base64url').length !== NONCE_BYTES) return null;
  if (typeof rpId !== 'string' || rpId.length < 1 || rpId.length > 253 || !RPID_RE.test(rpId)) return null;
  if (!Array.isArray(credentialIds) || credentialIds.length < 1 || credentialIds.length > MAX_CREDENTIAL_IDS) return null;
  if (!credentialIds.every((id) => isB64url(id, MAX_CREDENTIAL_ID_CHARS))) return null;
  if (typeof command !== 'string' || typeof tty !== 'string') return null;
  return {
    nonce, rpId, credentialIds: [...credentialIds], command: cleanText(command, COMMAND_MAX), tty: cleanText(tty, TTY_MAX),
  };
}

// ---- the relay -----------------------------------------------------------------------------

export function createHostSudo({ socketPath, liveClients, publish, now = () => Date.now(),
  setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout, log = (m) => console.error(m),
  claimMs = 3000, deadlineMs = 60000, coolMs = 30000, longCoolMs = 300000, streak = 3, quietMs = 600000 }) {
  const limits = { coolMs, longCoolMs, streak, quietMs };
  let server = null;
  let bound = null; // dev/ino of the socket this instance made
  let closed = null;
  let starting = false; // listen() is under way
  let current = null; // the one pending request, or null
  let limiter = newLimiter();
  const conns = new Set();

  const say = (message) => { try { log(message); } catch { /* a logger that throws must not take the relay down */ } };

  // Runs an event handler so that nothing it throws leaves it: an uncaught exception in a
  // socket or timer callback would end the server.
  function guard(fn, onFail) {
    try {
      fn();
    } catch {
      say('host sudo: internal error');
      if (onFail) { try { onFail(); } catch { /* already failing */ } }
    }
  }

  function hasClients() {
    try { return Number(liveClients()) > 0; } catch { return false; }
  }

  // One answer line, then the connection ends. It is closed once the line has been flushed,
  // so a peer that never reads or never closes cannot hold the socket.
  function reply(c, text) {
    const s = c.sock;
    if (s.destroyed || !s.writable) { s.destroy(); return; }
    s.end(`${text}\n`, () => s.destroy());
  }

  const ANSWERED = 'answered'; // an answer was relayed
  const ENDED = 'ended'; // denied, past its deadline or hung up: counts if it had been claimed
  const DROPPED = 'dropped'; // never claimed, or the relay is closing: never counts

  // The one way a pending request ends. `line` is null when nobody is left to write to.
  function finish(r, line, kind) {
    if (current !== r) return false;
    current = null;
    clearTimeoutFn(r.claimTimer);
    clearTimeoutFn(r.deadlineTimer);
    if (kind === ANSWERED) limiter = limiterAnswered(limiter, now());
    else if (kind === ENDED && r.claimed) limiter = limiterEnded(limiter, now(), limits);
    if (line === null) r.conn.sock.destroy(); else reply(r.conn, line);
    return true;
  }

  function markClaimed(r) {
    if (r.claimed) return;
    r.claimed = true;
    clearTimeoutFn(r.claimTimer);
    r.claimTimer = null;
  }

  // The asker's connection ended or closed. Only the pending request's own connection matters.
  function gone(c) {
    const r = c.req;
    if (r && current === r) finish(r, null, ENDED);
  }

  function handleLine(c, line) {
    let req;
    try { req = JSON.parse(line.toString('utf8')); } catch { c.sock.destroy(); return; }
    if (!isPlainObject(req)) { c.sock.destroy(); return; }
    if (req.v !== 1) {
      say('host sudo: refused a request with an unsupported version');
      reply(c, VERSION);
      return;
    }
    const parsed = parseRequest(req);
    if (!parsed) { c.sock.destroy(); return; }
    if (current || isCooling(limiter, now()) || !hasClients()) { reply(c, NONE); return; }

    const r = {
      ...parsed,
      id: crypto.randomBytes(16).toString('base64url'),
      conn: c,
      arrivedAt: now(),
      claimed: false,
      claimTimer: null,
      deadlineTimer: null,
    };
    current = r;
    c.req = r;
    r.claimTimer = setTimeoutFn(() => guard(() => { if (!r.claimed) finish(r, NONE, DROPPED); }), claimMs);
    r.deadlineTimer = setTimeoutFn(() => guard(() => finish(r, NONE, ENDED)), deadlineMs);
    try { publish(); } catch { say('host sudo: could not announce a request'); }
  }

  function onData(c, chunk) {
    if (c.handled) return; // bytes after the first line are read and dropped
    c.buf = c.buf ? Buffer.concat([c.buf, chunk]) : chunk;
    const nl = c.buf.indexOf(0x0a);
    // The cap is on the line with its newline, as the helper counts it.
    if (nl < 0 ? c.buf.length >= MAX_REQUEST_BYTES : nl + 1 > MAX_REQUEST_BYTES) { c.sock.destroy(); return; }
    if (nl < 0) return;
    c.handled = true;
    clearTimeoutFn(c.timer);
    c.timer = null;
    const line = c.buf.subarray(0, nl);
    c.buf = null;
    handleLine(c, line);
  }

  function onConnection(sock) {
    const c = { sock, buf: null, handled: false, timer: null, req: null };
    conns.add(c);
    c.timer = setTimeoutFn(() => guard(() => sock.destroy()), LINE_MS);
    sock.on('data', (chunk) => guard(() => onData(c, chunk), () => sock.destroy()));
    sock.on('end', () => guard(() => gone(c)));
    sock.on('error', () => sock.destroy());
    sock.on('close', () => guard(() => {
      conns.delete(c);
      clearTimeoutFn(c.timer);
      gone(c);
    }));
  }

  // ---- what the routes call ----

  function pending() {
    const r = current;
    if (!r) return null;
    return {
      id: r.id,
      challenge: r.nonce,
      rpId: r.rpId,
      credentialIds: [...r.credentialIds],
      command: r.command,
      tty: r.tty,
      expiresInMs: Math.max(0, r.arrivedAt + deadlineMs - now()),
    };
  }

  function claim(id) {
    const r = current;
    if (!r || typeof id !== 'string' || id !== r.id) return false;
    markClaimed(r);
    return true;
  }

  function answer(id, fields) {
    const r = current;
    if (!r || typeof id !== 'string' || id !== r.id) return false;
    if (fields === null || typeof fields !== 'object') return false;
    const { credentialId, clientDataJSON, authenticatorData, signature } = fields;
    if (![credentialId, clientDataJSON, authenticatorData, signature].every((v) => isB64url(v, MAX_ANSWER_FIELD))) return false;
    const line = JSON.stringify({
      v: 1, status: 'answer', id: credentialId, clientDataJSON, authenticatorData, signature,
    });
    if (Buffer.byteLength(line) + 1 > MAX_ANSWER_BYTES) return false; // the helper would refuse it
    markClaimed(r);
    return finish(r, line, ANSWERED);
  }

  function deny(id) {
    const r = current;
    if (!r || typeof id !== 'string' || id !== r.id) return false;
    markClaimed(r);
    return finish(r, DENIED, ENDED);
  }

  // ---- the socket ----

  const privateName = () => path.join(path.dirname(socketPath), `.${path.basename(socketPath)}`);

  // Removes what is at `p` unless it is a directory (a directory is left, and the bind fails).
  function clearStale(p) {
    try {
      if (!fs.lstatSync(p).isDirectory()) fs.unlinkSync(p);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  }

  async function listen() {
    if (closed) throw new Error('closed');
    if (server || starting) throw new Error('already listening');
    const own = privateName();
    if (Buffer.byteLength(socketPath) > MAX_SOCKET_PATH_BYTES || Buffer.byteLength(own) > MAX_SOCKET_PATH_BYTES) {
      throw new Error('socket path too long');
    }
    starting = true;
    let s = null;
    try {
      clearStale(own);
      s = net.createServer(onConnection);
      s.maxConnections = MAX_CONNECTIONS;
      await new Promise((resolve, reject) => {
        s.once('error', reject);
        s.listen(own, () => { s.off('error', reject); resolve(); });
      });
      s.on('error', () => say('host sudo: listener error'));
      if (closed) throw new Error('closed'); // close() came in while the bind was under way
      fs.chmodSync(own, 0o600);
      const st = fs.lstatSync(own);
      clearStale(socketPath);
      fs.linkSync(own, socketPath);
      bound = { dev: st.dev, ino: st.ino };
      server = s;
    } catch (e) {
      // libuv removes the private name as the server closes.
      if (s && s.listening) await new Promise((resolve) => s.close(() => resolve()));
      throw e;
    } finally {
      starting = false;
    }
  }

  function close() {
    if (closed) return closed;
    closed = (async () => {
      if (current) finish(current, NONE, DROPPED);
      for (const c of conns) {
        clearTimeoutFn(c.timer);
        c.timer = null;
        // A connection that has been answered ends itself once its line is flushed.
        if (!c.sock.writableEnded) c.sock.destroy();
      }
      if (!server) return;
      await new Promise((resolve) => server.close(() => resolve()));
      try {
        const st = fs.lstatSync(socketPath);
        if (bound && st.dev === bound.dev && st.ino === bound.ino) fs.unlinkSync(socketPath);
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
    })();
    return closed;
  }

  return { listen, close, pending, claim, answer, deny };
}
