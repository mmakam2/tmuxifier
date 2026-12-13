// The root-run helper behind passkey approval of `sudo` on the host (see
// docs/superpowers/specs/2026-12-13-host-sudo-passkey-design.md). PAM runs it for
// each `sudo`; it sends a fresh nonce to the Tmuxifier server, a browser signs
// that nonce with a WebAuthn passkey, and THIS file decides whether the answer
// is good, against keys in a root-owned config. The server only relays: it never
// verifies and its data directory is never trusted.
//
// One file, `node:` built-ins only, nothing from the checkout: it is copied to
// a root-owned directory and must keep working when the checkout is replaced,
// moved or tampered with. Do not import from src/server/ even though the login
// verifier (src/server/webauthn.js) has the same rules; a test pins this.
//
// The file has two parts: the verification core, and below it the `auth` run
// that PAM executes (configuration, the once-per-`sudo` mark, the socket
// exchange, the records).
//
// The verification core mirrors `makeOriginCheck` and
// `verifyAssertion` of src/server/webauthn.js:
//   - the origin's hostname must equal the relying party id (case-insensitive);
//     https, or http only for localhost; the port is ignored;
//   - clientData must be a JSON object of type `webauthn.get` carrying exactly
//     this run's nonce as its challenge;
//   - authenticator data must hash this relying party and carry user presence
//     and user verification; bytes after the 37 byte head are covered by the
//     signature and otherwise ignored;
//   - the signature must verify under the enrolled key of the named credential;
//   - the sign count must rise whenever either count is above zero (synced
//     passkeys report 0 forever and pass).
//
// Everything in an answer came over a socket from a process this helper does
// not trust, so every field is type-checked and size-capped before use, any
// failed check throws, and nothing falls through to success. Error messages are
// FIXED strings: they never carry text that was received.
import { createHash, createPublicKey, randomBytes, verify as cryptoVerify } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PROTOCOL_VERSION = 1;
export const HELPER_VERSION = 1;

// ES256, EdDSA, RS256: the algorithms the login verifier accepts.
const SUPPORTED_ALGS = new Set([-7, -8, -257]);

const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const AUTH_DATA_HEAD = 37; // rpIdHash (32) + flags (1) + signCount (4)
const MAX_AUTH_DATA_BYTES = 1024;
const MAX_SIGNATURE_BYTES = 1024; // an RSA-8192 signature
const MAX_ID_BYTES = 1023; // WebAuthn's own ceiling on a credential id
const MAX_CLIENT_DATA_CHARS = 4096;
// A real nonce is 32 bytes; a shorter one means the caller lost track of it,
// and a zero-length one would match any undecodable challenge.
const MIN_NONCE_BYTES = 16;

const b64uChars = (bytes) => Math.ceil((bytes * 4) / 3);
const B64U = /^[A-Za-z0-9_-]+$/;

// Same rule as `makeOriginCheck` in src/server/webauthn.js, plus a refusal of
// any origin that is not a string (a one-element array would otherwise be
// stringified into a URL).
export function originOk(origin, rpId) {
  if (typeof origin !== 'string') return false;
  let url;
  try { url = new URL(origin); } catch { return false; }
  const host = url.hostname.toLowerCase();
  if (host !== String(rpId).toLowerCase()) return false;
  return url.protocol === 'https:' || (url.protocol === 'http:' && host === 'localhost');
}

function decodeField(value, maxChars) {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxChars) throw new Error('malformed answer');
  // A dangling single character cannot be base64url; Buffer.from would drop it
  // silently instead of refusing.
  if (value.length % 4 === 1 || !B64U.test(value)) throw new Error('malformed answer');
  return Buffer.from(value, 'base64url');
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// answer: the parsed `status:"answer"` object from the server.
// nonce: the 32 random bytes this run sent. config: the helper's configuration.
// storedSignCount: the last count accepted for the credential (0 when none).
// Returns the matched credential entry and the authenticator's new count, or
// throws; the caller stores the count only after a return.
export function verifyApproval({ answer, nonce, config, storedSignCount }) {
  // What the helper itself supplies comes first: a wiring or file fault must
  // read as that, never be mistaken for a bad answer.
  if (!Buffer.isBuffer(nonce) || nonce.length < MIN_NONCE_BYTES) throw new Error('bad nonce');
  if (!isObject(config) || typeof config.rpId !== 'string' || config.rpId === '' || !Array.isArray(config.credentials)) {
    throw new Error('bad configuration');
  }
  // Same bounds as the login verifier: a count a real authenticator cannot
  // report (a 32-bit field) would otherwise make every later approval look
  // like a cloned key.
  if (!Number.isInteger(storedSignCount) || storedSignCount < 0 || storedSignCount > 0xffffffff) {
    throw new Error('invalid stored sign count');
  }

  // Field shapes and caps, before anything is looked up or parsed.
  if (!isObject(answer)) throw new Error('malformed answer');
  const credentialId = decodeField(answer.id, b64uChars(MAX_ID_BYTES));
  const clientData = decodeField(answer.clientDataJSON, MAX_CLIENT_DATA_CHARS);
  const authData = decodeField(answer.authenticatorData, b64uChars(MAX_AUTH_DATA_BYTES));
  const signature = decodeField(answer.signature, b64uChars(MAX_SIGNATURE_BYTES));
  if (credentialId.length === 0 || authData.length < AUTH_DATA_HEAD || authData.length > MAX_AUTH_DATA_BYTES) {
    throw new Error('malformed answer');
  }

  // Only an enrolled credential with a supported algorithm can approve. The
  // id is compared as the string the enrolment wrote.
  const credential = config.credentials.find((c) => isObject(c) && c.id === answer.id && SUPPORTED_ALGS.has(c.alg));
  if (!credential) throw new Error('unknown credential');

  let client;
  try { client = JSON.parse(clientData.toString('utf8')); } catch { throw new Error('bad client data'); }
  if (!isObject(client) || client.type !== 'webauthn.get') throw new Error('bad client data');
  if (client.challenge !== nonce.toString('base64url')) throw new Error('challenge mismatch');
  if (!originOk(client.origin, config.rpId)) throw new Error('untrusted origin');

  const rpIdHash = createHash('sha256').update(config.rpId.toLowerCase()).digest();
  if (!authData.subarray(0, 32).equals(rpIdHash)) throw new Error('bad authenticator data');
  if ((authData[32] & (FLAG_UP | FLAG_UV)) !== (FLAG_UP | FLAG_UV)) throw new Error('bad authenticator data');
  const signCount = authData.readUInt32BE(33);

  // Ed25519 signs the message itself; ES256 and RS256 prehash with SHA-256.
  // A key that will not import, or a signature crypto cannot even parse, is a
  // refusal like any other: only a plain `true` passes.
  const signed = Buffer.concat([authData, createHash('sha256').update(clientData).digest()]);
  let valid = false;
  try {
    const key = createPublicKey({ key: credential.jwk, format: 'jwk' });
    valid = cryptoVerify(credential.alg === -8 ? null : 'sha256', signed, key, signature);
  } catch {
    valid = false;
  }
  if (valid !== true) throw new Error('bad signature');

  // A count that fails to rise means the key was cloned. A pair of zeroes is
  // not a regression: many authenticators never implement the counter.
  if (storedSignCount > 0 && signCount <= storedSignCount) throw new Error('sign count did not increase');
  return { credential, signCount };
}

// ---------------------------------------------------------------------------
// The `auth` run: what PAM executes for each `sudo`.
//
// Under `auth sufficient pam_exec.so` exit status 0 means "approved, become
// root without a password" and any other status means "ask for the password".
// So every path through this run ends in 1 except one: a verified answer whose
// new sign count and approval line are both on disk. An exception, a refused
// check, a timeout, a signal, a peer that misbehaves: all are 1, and nothing in
// here prints what the peer sent (the one line it ever prints is a fixed
// string). The run never reads stdin: under pam_exec it is a pipe already at
// end-of-file, which would otherwise look like "the caller went away".
// ---------------------------------------------------------------------------

const MAX_REQUEST_BYTES = 4096; // the request line, newline included
const MAX_ANSWER_BYTES = 16384; // the answer line, newline included
const DEADLINE_MS = 60_000;
const CONNECT_TIMEOUT_MS = 2000;
const WAITING_AFTER_MS = 400; // print the waiting line only if no answer came by then
const PARENT_CHECK_MS = 500;
const MARK_MAX_AGE_MS = 10 * 60_000;
const MAX_CONFIG_BYTES = 1 << 20;
const MAX_COMMAND_CHARS = 256;
const MAX_TTY_CHARS = 64;
const MAX_LABEL_CHARS = 64;
const WAITING_LINE = 'waiting for approval in Tmuxifier\n';
const MARK_NAME = /^[0-9]+-[0-9]+$/;

// C0 and C1 controls, DEL, the line and paragraph separators, and the bidi
// embeddings, overrides and isolates: nothing that moves the cursor, reorders
// text or ends a line may come out of a process name or a terminal name. All
// of them are single UTF-16 units. Compared by number, not written out as
// characters: a literal bidi override in a source file is itself a hazard.
function isUnsafeContextUnit(code) {
  return code < 0x20 || (code >= 0x7f && code <= 0x9f)
    || code === 0x2028 || code === 0x2029
    || (code >= 0x202a && code <= 0x202e)
    || (code >= 0x2066 && code <= 0x2069);
}

// What a cut line ends in: the operator approves what the prompt shows, and
// only this helper knows that part of a command line never reached it. Written
// by number, like the ranges above, so the file stays plain ASCII.
const CUT_MARK = String.fromCharCode(0x2026);

// Drops the characters above; a result of more than `max` characters is then
// cut to `max - 1` and ends in CUT_MARK, so it is still `max` at most. A result
// of `max` or fewer is returned as it is: dropping controls alone adds no mark.
export function cleanContext(text, max) {
  if (typeof text !== 'string') return '';
  let out = '';
  // One past `max` is enough to know that a cut is due.
  for (let i = 0; i < text.length && out.length <= max; i += 1) {
    if (!isUnsafeContextUnit(text.charCodeAt(i))) out += text[i];
  }
  if (out.length <= max) return out;
  out = out.slice(0, max - 1);
  // A cut through the middle of a surrogate pair would leave half a character.
  const last = out.charCodeAt(out.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1);
  return out + CUT_MARK;
}

// The key type each supported algorithm needs (`null`: any curve or size).
const KEY_TYPES = new Map([[-7, ['EC', 'P-256']], [-8, ['OKP', 'Ed25519']], [-257, ['RSA', null]]]);

function checkCredential(c) {
  const bad = () => new Error('bad configuration');
  if (!isObject(c) || typeof c.id !== 'string' || typeof c.label !== 'string') throw bad();
  if (!B64U.test(c.id) || c.id.length > b64uChars(MAX_ID_BYTES)) throw bad();
  const want = KEY_TYPES.get(c.alg);
  if (!want || !isObject(c.jwk) || c.jwk.kty !== want[0] || (want[1] !== null && c.jwk.crv !== want[1])) throw bad();
  // A key that will not import is a fault of the file, found now and not in
  // the middle of an approval.
  try { createPublicKey({ key: c.jwk, format: 'jwk' }); } catch { throw bad(); }
}

// Reads and validates the root-owned configuration. `euid` is the uid that
// must own the file, its directory and this script: root under PAM, the
// current user in tests, so the one rule serves both with no test switch. None
// of the three may be writable by group or others. The file is opened without
// following a symlink and checked on the descriptor it is read from.
export function loadConfig(configPath, { euid }) {
  const bad = () => new Error('bad configuration');
  if (typeof configPath !== 'string' || !path.isAbsolute(configPath) || !Number.isInteger(euid)) throw bad();
  const closed = (st) => st.uid === euid && (st.mode & 0o022) === 0;

  if (!closed(fs.statSync(fileURLToPath(import.meta.url)))) throw new Error('unsafe helper file');
  const dir = fs.statSync(path.dirname(configPath));
  if (!dir.isDirectory() || !closed(dir)) throw new Error('unsafe configuration directory');

  let text;
  const fd = fs.openSync(configPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || !closed(st) || st.size > MAX_CONFIG_BYTES) throw new Error('unsafe configuration file');
    text = fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }

  const config = JSON.parse(text);
  if (!isObject(config) || config.version !== 1) throw bad();
  const nonEmpty = (v) => typeof v === 'string' && v !== '' && !v.includes('\0');
  if (!nonEmpty(config.serviceUser) || !nonEmpty(config.rpId)) throw bad();
  if (!nonEmpty(config.socketPath) || !path.isAbsolute(config.socketPath)) throw bad();
  if (!nonEmpty(config.stateDir) || !path.isAbsolute(config.stateDir)) throw bad();
  if (!Array.isArray(config.credentials) || config.credentials.length === 0) throw bad();
  for (const c of config.credentials) checkCredential(c);
  return config;
}

function parseAuthArgs(args) {
  const out = { config: undefined, deadlineMs: DEADLINE_MS };
  let deadlineSeen = false;
  for (let i = 0; i < args.length; i += 2) {
    const [key, value] = [args[i], args[i + 1]];
    if (typeof value !== 'string') throw new Error('bad arguments');
    if (key === '--config' && out.config === undefined) {
      out.config = value;
    } else if (key === '--deadline-ms' && !deadlineSeen) {
      // Only the tests pass this, and only to shorten the wait; the PAM line
      // never carries it.
      if (!/^[0-9]{1,5}$/.test(value) || Number(value) < 1 || Number(value) > DEADLINE_MS) throw new Error('bad arguments');
      out.deadlineMs = Number(value);
      deadlineSeen = true;
    } else {
      throw new Error('bad arguments');
    }
  }
  if (out.config === undefined) throw new Error('bad arguments');
  return out;
}

// Field 22 of /proc/<pid>/stat (clock ticks since boot at which the process
// started), parsed after the last `)` because the command name may hold spaces
// and parentheses. With the pid it names one process for good: pids are reused.
function processStartTicks(pid) {
  const stat = fs.readFileSync(`/proc/${pid}/stat`, 'latin1');
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  if (!/^[0-9]+$/.test(fields[19] ?? '')) throw new Error('no start time');
  return fields[19];
}

// The parent's command line, for the browser prompt. Display only: a hostile
// process can name itself anything, so it is cleaned and capped here and the
// browser shows it as text. Two things can cut it, and both leave the mark:
// the length cap (cleanContext) and this read, which stops at 4096 bytes.
function commandOf(pid) {
  let fd;
  try {
    fd = fs.openSync(`/proc/${pid}/cmdline`, 'r');
    const buf = Buffer.alloc(4096);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const text = buf.subarray(0, n).toString('utf8').replaceAll('\0', ' ');
    // Controls go first (a cap of the whole length cuts nothing), then the
    // padding they leave at the ends, then the cap.
    const cleaned = cleanContext(cleanContext(text, text.length).trim(), MAX_COMMAND_CHARS);
    // A read that filled the buffer may have left more of the command line
    // behind, which could be all of what matters when the part read is mostly
    // controls and spaces.
    if (n < buf.length || cleaned.endsWith(CUT_MARK)) return cleaned;
    return cleanContext(`${cleaned}${CUT_MARK}`, MAX_COMMAND_CHARS);
  } catch {
    return '';
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* nothing to do */ } }
  }
}

// A directory under the state dir that this run writes into: ours, and closed
// to group and others. `lstat`: a symlink in its place is never followed.
function checkPrivateDir(st, euid) {
  if (!st.isDirectory() || st.uid !== euid || (st.mode & 0o022) !== 0) throw new Error('unsafe state directory');
}

function prepareAskedDir(stateDir, euid) {
  checkPrivateDir(fs.statSync(stateDir), euid);
  const asked = path.join(stateDir, 'asked');
  try { fs.mkdirSync(asked, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  checkPrivateDir(fs.lstatSync(asked), euid);
  return asked;
}

function sweepMarks(askedDir, now) {
  for (const name of fs.readdirSync(askedDir)) {
    if (!MARK_NAME.test(name)) continue;
    const file = path.join(askedDir, name);
    try {
      if (now - fs.lstatSync(file).mtimeMs > MARK_MAX_AGE_MS) fs.unlinkSync(file);
    } catch { /* another run got there first */ }
  }
}

// Creates the mark; false when it already exists, which means this `sudo` has
// asked once already. Exclusive create, so check and write are one step.
function claimMark(file) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
  } catch (e) {
    if (e.code === 'EEXIST') return false;
    throw e;
  }
  fs.closeSync(fd);
  return true;
}

// `{ "<credential id>": <last accepted count> }`; no file is an empty record,
// a file that cannot be read as one is a fault (never read as zeroes: that
// would switch clone detection off).
function readCounters(file) {
  let text;
  try {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try { text = fs.readFileSync(fd, 'utf8'); } finally { fs.closeSync(fd); }
  } catch (e) {
    if (e.code === 'ENOENT') return new Map();
    throw e;
  }
  const parsed = JSON.parse(text);
  if (!isObject(parsed)) throw new Error('bad counters');
  const counters = new Map();
  for (const [id, count] of Object.entries(parsed)) {
    if (!Number.isInteger(count) || count < 0 || count > 0xffffffff) throw new Error('bad counters');
    counters.set(id, count);
  }
  return counters;
}

function writeFileAtomic(dir, name, text) {
  const tmp = path.join(dir, `.${name}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`);
  let fd;
  try {
    fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, path.join(dir, name));
  } catch (e) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* nothing to do */ } }
    try { fs.unlinkSync(tmp); } catch { /* it may not exist */ }
    throw e;
  }
}

function appendLine(file, line) {
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o600);
  try {
    fs.writeFileSync(fd, line);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

// Advisory: a failure to print it must never change the outcome.
function printWaiting() {
  try {
    process.stdout.on('error', () => {});
    process.stdout.write(WAITING_LINE);
  } catch { /* nobody is listening */ }
}

// Set while an exchange is open, so a stray exception can still close it.
let abortExchange = null;

// The only place this file connects to the socket. The socket sits in a
// directory the service user owns, so that user could replace it with a
// symlink to any other socket on the host, including one only root may open,
// and the request line (whose `command` it influences) would then be written
// there by root. So, while the connect call runs, this process holds the
// caller's group ids and the service user's uid: the kernel checks the
// socket's permissions as that user, and a symlink to a root-only socket fails
// with EACCES. Node issues the connect() of a path synchronously inside the
// call, so the drop and the restore bracket exactly that. If either the drop
// or the restore fails the exception propagates, the socket made in between
// (if any) is destroyed, and the run ends as a refusal. `callerIds` are the
// gid and groups the process held on entry (under pam_exec, the caller's),
// taken before the run replaced them with root's. Unprivileged (tests), none
// of this applies and the connect is the plain call.
function connectAsServiceUser(socketPath, serviceUser, callerIds) {
  const privileged = process.geteuid() === 0;
  if (privileged && !callerIds) throw new Error('no caller ids');
  let sock = null;
  try {
    if (privileged) {
      process.setgroups(callerIds.groups);
      process.setegid(callerIds.gid);
      process.seteuid(serviceUser);
    }
    sock = net.connect({ path: socketPath });
  } finally {
    if (privileged) {
      try {
        process.seteuid(0);
        process.setegid(0);
        process.setgroups([0]);
      } catch (e) {
        if (sock) sock.destroy();
        throw e;
      }
    }
  }
  return sock;
}

// One request line out, one answer line back (a Buffer, newline stripped), or
// a rejection. Every way out clears every timer and closes the socket, so the
// process has nothing left to keep it alive.
function exchange({ socketPath, serviceUser, callerIds, requestLine, deadlineMs, parentPid }) {
  return new Promise((resolve, reject) => {
    let sock = null;
    let done = false;
    let connectTimer;
    let waitTimer;
    let deadlineTimer;
    let parentTimer;
    let received = Buffer.alloc(0);

    const end = (err, line) => {
      if (done) return;
      done = true;
      clearTimeout(connectTimer);
      clearTimeout(waitTimer);
      clearTimeout(deadlineTimer);
      clearInterval(parentTimer);
      try { if (sock) sock.destroy(); } catch { /* already closed */ }
      if (err) reject(err); else resolve(line);
    };
    abortExchange = () => end(new Error('aborted'));

    deadlineTimer = setTimeout(() => end(new Error('deadline')), deadlineMs);
    // The `sudo` that started this run is its parent. When that process goes
    // away the helper is reparented and its parent pid changes.
    parentTimer = setInterval(() => { if (process.ppid !== parentPid) end(new Error('parent gone')); }, PARENT_CHECK_MS);
    connectTimer = setTimeout(() => end(new Error('connect timeout')), CONNECT_TIMEOUT_MS);

    try {
      sock = connectAsServiceUser(socketPath, serviceUser, callerIds);
    } catch {
      end(new Error('connect failed'));
      return;
    }
    sock.on('error', () => end(new Error('socket error')));
    sock.on('close', () => end(new Error('closed without an answer')));
    sock.on('connect', () => {
      clearTimeout(connectTimer);
      sock.write(requestLine, (err) => {
        if (err || done) return;
        waitTimer = setTimeout(printWaiting, WAITING_AFTER_MS);
      });
    });
    // One read loop, capped. The first newline ends the answer; anything the
    // peer sends after it is never looked at.
    sock.on('data', (chunk) => {
      if (done) return;
      received = Buffer.concat([received, chunk]);
      const nl = received.indexOf(0x0a);
      if (nl >= 0 && nl < MAX_ANSWER_BYTES) end(null, received.subarray(0, nl));
      else if (received.length >= MAX_ANSWER_BYTES) end(new Error('answer too long'));
    });
  });
}

async function runAuth(args) {
  // The very first thing: the pid of the process this run is for.
  const parentPid = process.ppid;
  const euid = process.geteuid();
  // pam_exec's `seteuid` makes the uid root but leaves the caller's gid and
  // groups (M7). They are remembered, for the one moment the socket is
  // connected to (connectAsServiceUser), before this run replaces them.
  const callerIds = euid === 0 ? { gid: process.getgid(), groups: process.getgroups() } : null;
  const { config: configPath, deadlineMs } = parseAuthArgs(args);

  // This process must not act with the caller's group.
  if (euid === 0) {
    process.setgroups([0]);
    process.setgid(0);
  }
  process.umask(0o077);
  process.chdir('/');

  const config = loadConfig(configPath, { euid });

  // Only the configured service user's own `sudo` is ever asked about. PAM_USER
  // alone is not enough: under a `targetpw` or `rootpw` policy it is the
  // account being authenticated, not the caller.
  const { PAM_TYPE, PAM_USER, PAM_RUSER, PAM_TTY } = process.env;
  if (PAM_TYPE !== 'auth' || PAM_USER !== config.serviceUser || PAM_RUSER !== config.serviceUser) return;

  // Once per `sudo`: the mark names this exact process (pid and start time).
  // It is written before anything is asked, so a run that dies half way still
  // counts as asked, and removed again only by an approval.
  const stateDir = config.stateDir;
  const askedDir = prepareAskedDir(stateDir, euid);
  sweepMarks(askedDir, Date.now());
  const mark = path.join(askedDir, `${parentPid}-${processStartTicks(parentPid)}`);
  if (!claimMark(mark)) return;

  // The display context comes from this host (the parent's command line and
  // PAM's terminal name), never from the socket.
  const command = commandOf(parentPid);
  const tty = cleanContext(PAM_TTY ?? '', MAX_TTY_CHARS);
  const nonce = randomBytes(32);
  const requestLine = `${JSON.stringify({
    v: PROTOCOL_VERSION,
    nonce: nonce.toString('base64url'),
    rpId: config.rpId,
    credentialIds: config.credentials.map((c) => c.id),
    command,
    tty,
  })}\n`;
  if (Buffer.byteLength(requestLine) > MAX_REQUEST_BYTES) return;

  const line = await exchange({
    socketPath: config.socketPath, serviceUser: config.serviceUser, callerIds, requestLine, deadlineMs, parentPid,
  });
  const answer = JSON.parse(line.toString('utf8'));
  if (!isObject(answer) || answer.v !== PROTOCOL_VERSION || answer.status !== 'answer') return;

  const counters = readCounters(path.join(stateDir, 'counters.json'));
  const storedSignCount = typeof answer.id === 'string' ? (counters.get(answer.id) ?? 0) : 0;
  const { credential, signCount } = verifyApproval({ answer, nonce, config, storedSignCount });

  counters.set(credential.id, signCount);
  writeFileAtomic(stateDir, 'counters.json', `${JSON.stringify(Object.fromEntries(counters))}\n`);
  appendLine(
    path.join(stateDir, 'approvals.log'),
    `${new Date().toISOString()} approved label=${JSON.stringify(cleanContext(credential.label, MAX_LABEL_CHARS))} tty=${JSON.stringify(tty)} command=${JSON.stringify(command)}\n`,
  );

  // An approved run leaves no mark; failing to remove it changes nothing.
  try { fs.unlinkSync(mark); } catch { /* the next run is merely refused once */ }
  // The one place in this file where the status becomes 0, and the last
  // statement of the run: verification passed and both records are written.
  process.exitCode = 0;
}

// Under `auth sufficient pam_exec.so` an exit status of 0 IS an approval, so
// the command line must fail closed. Node gives `import.meta.url` the resolved
// real path but leaves `process.argv[1]` as typed, so comparing them directly
// is false for a file reached through a symlinked directory or file, which
// would make the script do nothing and exit 0. Both sides are resolved; a path
// that cannot be resolved is "not the main script" and the `auth` / `enroll`
// argument still starts the run (PAM always passes `auth`). Importing the file
// from a test or another script runs nothing and leaves `process.exitCode`
// alone.
function isMainScript() {
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isMainScript() || process.argv[2] === 'auth' || process.argv[2] === 'enroll') {
  // Nothing below sets this to 0 unless a verified approval has been recorded
  // (or, for `enroll`, a config written); every other way out is a refusal.
  process.exitCode = 1;
  if (process.argv[2] === 'auth') {
    // An exception or rejection nobody caught would print a stack trace; it
    // is a refusal like any other, and it closes the exchange so the process
    // can end.
    const refuse = () => {
      process.exitCode = 1;
      if (abortExchange) abortExchange();
    };
    process.on('uncaughtException', refuse);
    process.on('unhandledRejection', refuse);
    // Not a top-level await: if nothing were left to run, Node would report an
    // unsettled await and say so on stderr.
    runAuth(process.argv.slice(3)).catch(refuse);
  }
  // The `enroll` run is added by a later task.
}
