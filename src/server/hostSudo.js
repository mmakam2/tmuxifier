import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

// The server's end of the host's passkey-approved `sudo`: a relay between the root helper
// (deploy/tmuxifier-sudo-helper.mjs, run by PAM) and a browser tab. The helper connects to a
// unix socket, sends one request line carrying a nonce and waits for one answer line; a tab
// claims the request, has the operator sign the nonce with a passkey and posts the signature
// back; this module hands that signature to the helper. The wire format is one JSON object and
// a newline each way (docs/architecture/server-core.md names every field).
//
// WHAT THIS MODULE IS NOT. It relays and it never verifies. There is no crypto here, no look at
// the passkey store, no check that the credential id in an answer is one the request listed:
// the helper verifies the signature against keys it holds itself, and that check is the whole
// argument that the signature is a passkey's over the helper's nonce. Nothing in this file is
// part of that argument. An answer that reaches the helper from here is exactly as trusted as
// one a process wrote to the socket itself, which is to say not at all until the helper has
// checked it.
//
// WHAT A PROMPT DOES NOT PROVE. `command` and `tty` are what the asker says, not evidence of
// what an approval will run. The socket is `0600` and owned by the service user, and so is the
// folder it sits in: anything running as the service user can connect to it, and can also stand
// in front of it. It can put its own socket at the path, take a real helper's request for one
// command, and present that request's nonce here under another command and tty; the operator
// then approves what they were shown, and the helper checks a signature that is valid. So an
// approval is root for whatever runs as the service user at that moment. The passkey proves the
// operator was present and tapped, not what they approved. The design
// (docs/superpowers/specs/2026-12-13-host-sudo-passkey-design.md) calls this text context, not a
// guarantee, since any process running as the service user can send a request with text of its
// choosing. It does not describe standing in front of the socket: this limit follows from the
// design's rule that the server is not trusted (it and the browser only carry messages). This
// module adds nothing to the limit and takes nothing away. The operator's statement of it, with the install,
// is docs/DEPLOY.md, section "Passkey approval for sudo (optional)". The text is cleaned again
// here (cleanText) and rendered as text, so it cannot move a cursor or reorder a prompt; that
// does not make it true.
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
// THE LIMITER (limiterEnded / limiterAnswered / isCooling, pure and tested alone). It protects
// against one thing, a flood of prompts raised at the operator in a loop, and it holds only while
// this server is intact: a compromised server does not apply it. It is no defence against a
// single misleading prompt. A request that was claimed and then ends with a denial, the deadline
// or the asker hanging up starts 30 s of cooling and adds one to a streak; the third in a row
// starts 5 min instead and the streak starts over. The hang-up counts, or a process could
// connect, flash a prompt, hang up and repeat without ever cooling. A relayed answer resets the
// streak and starts no cooling. A request nobody claimed (nobody connected, nobody looked in 3 s,
// a hang-up before a claim) never counts, so the limiter cannot be used to lock the operator out
// by sending nothing a person ever saw. Ten minutes with nothing that counts reset the streak;
// that is computed when the next one counts, from `now()`, so no timer holds it.
//
// WHAT THE SOCKET LETS A CLIENT COST. A connection must send its line within 2 s (a timer per
// connection, cleared as soon as the line is in), the line may not pass 4096 bytes (checked on
// what has been buffered, so a line with no newline is dropped as soon as it is too long), at
// most 32 connections are open at once (beyond that Node drops the connection as it is
// accepted), and bytes after the first line are read and discarded. Nothing from a request
// reaches `log`, a file name or an error message: the log lines are fixed strings.
//
// WHAT IS DROPPED, AND SAID. A line that is too long, is not JSON, is not an object or has a field
// the relay cannot use is malformed: the connection is closed with no answer (the helper takes
// that, like every other non-answer, as the password prompt) and LOG_MALFORMED is logged once. So
// is a request whose `rpId` is not the server's own (`rpId`, given to the factory), with
// LOG_OTHER_RP: after a change of domain the helper's configuration names the old one, and the
// log says so; and a peer on the socket cannot have the tab run a passkey ceremony for another
// relying party. A `v` other than 1 is answered `version` and LOG_VERSION names the fix. A
// connection that never sends a line is not a request and is closed without a word. The relay
// is looser than the helper on the sizes of an answer (4096 characters per field here, 1024 bytes
// of authenticator data and of signature in the helper): the helper decides, and refuses.
//
// THE SOCKET FILE. Created `0600`. The parent folder is the caller's to create (the server makes
// `data/`), so a missing one rejects. Only a socket at the path is replaced: a regular file, a
// directory or a symlink there is somebody's, and listen() rejects before it binds anything.
// That is a check made when listen() starts, not a guarantee: the service user owns the folder,
// and the rename below replaces a file or symlink put at the path after the check.
// libuv unlinks the name a server was bound to when that server closes, whatever file is there by
// then, so a server bound to the public name would delete a newer instance's socket when it
// closed. So listen() binds a name beside the public one that no other instance uses
// (`.hs-` and 8 random hex characters, fresh per listen()), sets `0600`, notes its `dev` and
// `ino`, and renames it onto the public path: one atomic step that also replaces a stale socket,
// so the path is never missing and never held by a half-made file. close() removes the public
// path only while it still has the noted `dev` and `ino`; libuv's own unlink then finds nothing
// at the temporary name. After close(), and after a listen() that failed, the folder holds
// no file of this instance; after a crash it holds the public socket, which the next listen()
// replaces, and a crash between the bind and the rename also leaves the temporary socket. Nothing
// removes that one (every listen() picks a fresh name) and nothing connects to it, so it is
// harmless. The socket path and the temporary name's path (the folder plus 13 bytes) must each
// fit 107 bytes, and both are checked before anything is bound.
//
// Tests: test/hostSudo.test.js (a real socket, an injected clock and timers).

const MAX_SOCKET_PATH_BYTES = 107; // sun_path is 108 bytes on Linux, NUL included
const TEMP_PREFIX = '.hs-'; // the bind name beside the socket: this, then 8 random hex characters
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

// The three log lines a request can cause: fixed strings, nothing from the socket in them. The
// install guide's troubleshooting greps for `unsupported version`.
const LOG_VERSION = 'host sudo: refused a request with an unsupported version: the installed helper and this server disagree; install the helper of this release again (docs/DEPLOY.md, "Keeping it working")';
const LOG_MALFORMED = 'host sudo: dropped a malformed request';
const LOG_OTHER_RP = 'host sudo: dropped a request for another relying party id: the helper was enrolled for another domain; run its enroll again (docs/DEPLOY.md, step 4)';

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
// literal bidi override in a source file is itself a hazard. This is the helper's rule (its
// isUnsafeContextUnit, the same list; it cleans first), kept here as its own copy because the
// server must not trust that the text came through the helper.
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

const isRpId = (v) => typeof v === 'string' && v.length >= 1 && v.length <= 253 && RPID_RE.test(v);

// The fields of a request that is `v: 1`, validated and cleaned; null for anything malformed.
function parseRequest(req) {
  const { nonce, rpId, credentialIds, command = '', tty = '' } = req;
  if (!isB64url(nonce, 64) || Buffer.from(nonce, 'base64url').length !== NONCE_BYTES) return null;
  if (!isRpId(rpId)) return null;
  if (!Array.isArray(credentialIds) || credentialIds.length < 1 || credentialIds.length > MAX_CREDENTIAL_IDS) return null;
  if (!credentialIds.every((id) => isB64url(id, MAX_CREDENTIAL_ID_CHARS))) return null;
  if (typeof command !== 'string' || typeof tty !== 'string') return null;
  return {
    nonce, rpId, credentialIds: [...credentialIds], command: cleanText(command, COMMAND_MAX), tty: cleanText(tty, TTY_MAX),
  };
}

// ---- the relay -----------------------------------------------------------------------------

// `rpId` is the server's own relying party id (config.rpId): a request for any other is dropped.
// The relay is not built without one.
export function createHostSudo({ socketPath, rpId, liveClients, publish, now = () => Date.now(),
  setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout, log = (m) => console.error(m),
  claimMs = 3000, deadlineMs = 60000, coolMs = 30000, longCoolMs = 300000, streak = 3, quietMs = 600000 }) {
  if (!isRpId(rpId)) throw new Error('host sudo: the relay needs the server\'s rpId');
  const ownRpId = rpId;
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

  // A request the relay will not answer: closed with no answer line, and one fixed line logged.
  function drop(c, message) {
    say(message);
    c.sock.destroy();
  }

  function handleLine(c, line) {
    let req;
    try { req = JSON.parse(line.toString('utf8')); } catch { drop(c, LOG_MALFORMED); return; }
    if (!isPlainObject(req)) { drop(c, LOG_MALFORMED); return; }
    if (req.v !== 1) {
      say(LOG_VERSION);
      reply(c, VERSION);
      return;
    }
    const parsed = parseRequest(req);
    if (!parsed) { drop(c, LOG_MALFORMED); return; }
    if (parsed.rpId !== ownRpId) { drop(c, LOG_OTHER_RP); return; }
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
    if (nl < 0 ? c.buf.length >= MAX_REQUEST_BYTES : nl + 1 > MAX_REQUEST_BYTES) {
      c.handled = true; // one line logged per connection, however many more bytes arrive before it closes
      c.buf = null;
      drop(c, LOG_MALFORMED);
      return;
    }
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

  // A name beside the public one that no other instance uses, chosen fresh per listen().
  const tempPath = () => path.join(path.dirname(socketPath), `${TEMP_PREFIX}${crypto.randomBytes(4).toString('hex')}`);

  async function listen() {
    if (closed) throw new Error('closed');
    if (server || starting) throw new Error('already listening');
    const own = tempPath();
    if (Buffer.byteLength(socketPath) > MAX_SOCKET_PATH_BYTES || Buffer.byteLength(own) > MAX_SOCKET_PATH_BYTES) {
      throw new Error('socket path too long');
    }
    starting = true;
    let s = null;
    try {
      // Only a socket is replaced: a file, a directory or a symlink at the path is somebody's.
      try {
        if (!fs.lstatSync(socketPath).isSocket()) throw new Error('socket path exists and is not a socket');
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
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
      fs.renameSync(own, socketPath); // atomic: the path is never missing, and a stale socket goes in the same step
      bound = { dev: st.dev, ino: st.ino };
      server = s;
    } catch (e) {
      // libuv unlinks the name the server was bound to as it closes: the temporary one, if it is still there.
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
