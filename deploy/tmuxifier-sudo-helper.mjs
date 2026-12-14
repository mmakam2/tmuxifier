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
// The file has three parts: the verification core, and below it the `auth` run
// that PAM executes (configuration, the once-per-`sudo` mark, the socket
// exchange, the records); then the `enroll` run an operator starts once, with
// `sudo`, to write that configuration from the server's passkey store, and the
// COSE key reader it needs. The `auth` run reads no CBOR; a test pins that.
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
import readline from 'node:readline';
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
// Text that base64url can have written: its alphabet, and a length that leaves
// no dangling single character (Buffer.from would drop that silently).
const isB64u = (text) => typeof text === 'string' && B64U.test(text) && text.length % 4 !== 1;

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
  if (!isB64u(value)) throw new Error('malformed answer');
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
// What the relay (src/server/hostSudo.js) takes in a request. A configuration
// that could make a request the relay would drop is refused when it is read, so
// the auth run fails here, before it asks, and enroll never writes one.
const RELAY_MAX_CREDENTIALS = 16;
const RELAY_MAX_ID_CHARS = 1024; // below WebAuthn's own 1023-byte ceiling (1364 characters)
// A domain name in lower case: the relay takes no other, and nothing here
// rewrites one.
const RP_ID = /^(?=.{1,253}$)[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/;
// The UTF-16 unit JSON.stringify writes widest: a lone surrogate, as a six-byte
// \uXXXX escape. The longest request is counted with a command line and a
// terminal name made of it, whatever they can really hold.
const WIDEST_UNIT = String.fromCharCode(0xd800);
const NONCE_TEXT_CHARS = 43; // 32 bytes in base64url
const WAITING_LINE = 'waiting for approval in Tmuxifier\n';
const MARK_NAME = /^[0-9]+-[0-9]+$/;

// C0 and C1 controls, DEL, the line and paragraph separators, the Arabic
// letter mark, the left-to-right and right-to-left marks, and the bidi
// embeddings, overrides and isolates: nothing that moves the cursor, reorders
// text or ends a line may come out of a process name or a terminal name. All
// of them are single UTF-16 units. Compared by number, not written out as
// characters: a literal bidi override in a source file is itself a hazard. The
// relay (src/server/hostSudo.js, isUnsafeUnit) keeps the same list.
function isUnsafeContextUnit(code) {
  return code < 0x20 || (code >= 0x7f && code <= 0x9f)
    || code === 0x2028 || code === 0x2029 || code === 0x061c || code === 0x200e || code === 0x200f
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
  if (!isB64u(c.id) || c.id.length > RELAY_MAX_ID_CHARS) throw bad();
  const want = KEY_TYPES.get(c.alg);
  if (!want || !isObject(c.jwk) || c.jwk.kty !== want[0] || (want[1] !== null && c.jwk.crv !== want[1])) throw bad();
  // A key that will not import is a fault of the file, found now and not in
  // the middle of an approval.
  try { createPublicKey({ key: c.jwk, format: 'jwk' }); } catch { throw bad(); }
}

// Owned by `euid` and writable by neither group nor others: what the helper's
// own file, its configuration and that file's directory must be.
const isClosed = (st, euid) => st.uid === euid && (st.mode & 0o022) === 0;

// Reads and validates the root-owned configuration. `euid` is the uid that
// must own the file, its directory and this script: root under PAM, the
// current user in tests, so the one rule serves both with no test switch. None
// of the three may be writable by group or others. The file is opened without
// following a symlink and checked on the descriptor it is read from.
export function loadConfig(configPath, { euid }) {
  const bad = () => new Error('bad configuration');
  if (typeof configPath !== 'string' || !path.isAbsolute(configPath) || !Number.isInteger(euid)) throw bad();

  if (!isClosed(fs.statSync(fileURLToPath(import.meta.url)), euid)) throw new Error('unsafe helper file');
  const dir = fs.statSync(path.dirname(configPath));
  if (!dir.isDirectory() || !isClosed(dir, euid)) throw new Error('unsafe configuration directory');

  let text;
  const fd = fs.openSync(configPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || !isClosed(st, euid) || st.size > MAX_CONFIG_BYTES) throw new Error('unsafe configuration file');
    text = fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }

  const config = JSON.parse(text);
  if (!isObject(config) || config.version !== 1) throw bad();
  const nonEmpty = (v) => typeof v === 'string' && v !== '' && !v.includes('\0');
  if (!nonEmpty(config.serviceUser) || !nonEmpty(config.rpId) || !RP_ID.test(config.rpId)) throw bad();
  if (!nonEmpty(config.socketPath) || !path.isAbsolute(config.socketPath)) throw bad();
  if (!nonEmpty(config.stateDir) || !path.isAbsolute(config.stateDir)) throw bad();
  if (!Array.isArray(config.credentials) || config.credentials.length === 0) throw bad();
  if (config.credentials.length > RELAY_MAX_CREDENTIALS) throw bad();
  // Two entries with one id would leave it undefined which key approves.
  const ids = new Set();
  for (const c of config.credentials) {
    checkCredential(c);
    if (ids.has(c.id)) throw bad();
    ids.add(c.id);
  }
  if (!requestFits(config)) throw bad();
  return config;
}

// The request line, newline included: the one function that writes it, for the
// auth run and for the check of what a configuration could make.
function requestLineOf({ nonce, rpId, credentialIds, command, tty }) {
  return `${JSON.stringify({ v: PROTOCOL_VERSION, nonce, rpId, credentialIds, command, tty })}\n`;
}

// Whether the longest request this configuration could make fits the relay's
// 4096 bytes: its relying party id and ids, a nonce, and a command line and a
// terminal name at their longest and widest.
function requestFits(config) {
  const longest = requestLineOf({
    nonce: 'A'.repeat(NONCE_TEXT_CHARS),
    rpId: config.rpId,
    credentialIds: config.credentials.map((c) => c.id),
    command: WIDEST_UNIT.repeat(MAX_COMMAND_CHARS),
    tty: WIDEST_UNIT.repeat(MAX_TTY_CHARS),
  });
  return Buffer.byteLength(longest) <= MAX_REQUEST_BYTES;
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

// Signals that, pending on the `sudo` that started this run, mean it was told
// to stop: SIGHUP, SIGINT, SIGQUIT, SIGTERM. Measured on a real host (build
// notes of 2026-12-13): sudo-rs and classic sudo both BLOCK SIGINT and SIGQUIT
// while PAM runs, so Ctrl-C at the terminal leaves `sudo` alive, with the
// interrupt pending, until this helper returns. It never reaches this process,
// which has its own session and no terminal. So the parent watch also reads
// the parent's pending masks and stops waiting when one of these is there.
const STOP_SIGNALS = [1, 2, 3, 15];
// The kernel prints each mask as 16 hex digits (64 signals); 32 allows for an
// architecture with 128. Anything longer, or not hex, is not a mask.
const PENDING_LINE = /^(?:SigPnd|ShdPnd):[ \t]*([0-9a-fA-F]{1,32})[ \t]*$/;

// statusText: the text of /proc/<pid>/status. True when SigPnd (pending for
// that thread) or ShdPnd (pending for the process) has a stop signal's bit
// (bit n-1 for signal n) set. Read as a BigInt: as a float a 64-bit mask loses
// its low bits. Anything that cannot be read as those masks is false, so it
// changes nothing by itself.
export function pendingStopSignal(statusText) {
  if (typeof statusText !== 'string') return false;
  for (const line of statusText.split('\n')) {
    const m = PENDING_LINE.exec(line);
    if (!m) continue;
    const mask = BigInt(`0x${m[1]}`);
    if (STOP_SIGNALS.some((n) => ((mask >> BigInt(n - 1)) & 1n) === 1n)) return true;
  }
  return false;
}

// Whether the process `pid` has a stop signal pending. A status file that
// cannot be read is "no": the parent-gone check still decides.
function stopPendingOn(pid) {
  let text;
  try { text = fs.readFileSync(`/proc/${pid}/status`, 'latin1'); } catch { return false; }
  return pendingStopSignal(text);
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
    // away the helper is reparented and its parent pid changes. When it is
    // still there but holds Ctrl-C (or another stop signal) pending, the person
    // asked it to stop: the wait ends the same way, as a refusal. Only on this
    // tick: an answer that has already been read has cleared it. When a tick
    // and an unread answer are both ready, either may run first (it depends on
    // where the event loop is), and both are safe: the tick first ends the run
    // as a refusal with nothing written, and the answer first is verified like
    // any other, as if it had come a moment before the tick.
    parentTimer = setInterval(() => {
      if (process.ppid !== parentPid) end(new Error('parent gone'));
      else if (stopPendingOn(parentPid)) end(new Error('parent told to stop'));
    }, PARENT_CHECK_MS);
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
  const requestLine = requestLineOf({
    nonce: nonce.toString('base64url'),
    rpId: config.rpId,
    credentialIds: config.credentials.map((c) => c.id),
    command,
    tty,
  });
  // loadConfig refused any configuration whose longest request could not fit;
  // this stays as the last word on the line actually written.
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

// ---------------------------------------------------------------------------
// The COSE key reader. Only `enroll` uses it (the `auth` run reads no CBOR, and
// a test pins that): the server stores a passkey's public key as a COSE_Key,
// a CBOR map, and `enroll` turns it into the JWK the configuration holds.
//
// The bytes come out of the passkey store, which the service user can write,
// so nothing in them is trusted. The reader knows only what a COSE key for
// the three supported algorithms is made of: unsigned and negative integers,
// byte strings, text strings and maps. Everything else (arrays, tags, floats,
// simple values, indefinite lengths, eight-byte lengths) throws, and so does a
// map nested deeper than COSE_MAX_DEPTH. A declared length is compared with the
// bytes that are really there before anything is sliced or looped over, so no
// length a file claims can read past the buffer or make the reader do more work
// than the file has bytes. Errors are the one fixed string below.
// ---------------------------------------------------------------------------

const COSE_MAX_BYTES = 2048; // an RSA-8192 key is about 1050
const COSE_MAX_DEPTH = 8;
const RSA_MIN_MODULUS_BYTES = 256; // 2048 bits, the login verifier's floor
const RSA_MAX_MODULUS_BYTES = 1024;
const RSA_MAX_EXPONENT_BYTES = 8;

const badKey = () => new Error('bad key');

// The head of one data item: its major type and its argument (a value or a
// length). Only the forms that carry the argument in the head byte or in one,
// two or four bytes after it exist here; the eight-byte form, the
// indefinite-length form and the reserved ones throw.
function readCborHead(buf, pos) {
  if (pos >= buf.length) throw badKey();
  const major = buf[pos] >> 5;
  const info = buf[pos] & 0x1f;
  if (info < 24) return [major, info, pos + 1];
  const size = { 24: 1, 25: 2, 26: 4 }[info];
  if (size === undefined || pos + 1 + size > buf.length) throw badKey();
  return [major, buf.readUIntBE(pos + 1, size), pos + 1 + size];
}

// One data item and the position after it. Maps have integer or text keys, once
// each.
function readCborItem(buf, pos, depth) {
  if (depth > COSE_MAX_DEPTH) throw badKey();
  const [major, arg, next] = readCborHead(buf, pos);
  if (major === 0) return [arg, next];
  if (major === 1) return [-1 - arg, next];
  if (major === 2 || major === 3) {
    if (arg > buf.length - next) throw badKey();
    const bytes = buf.subarray(next, next + arg);
    return [major === 2 ? bytes : bytes.toString('utf8'), next + arg];
  }
  if (major === 5) {
    // An entry takes two bytes at least, so a count above half of what is left
    // is a lie, and is refused before the loop that would believe it.
    if (arg * 2 > buf.length - next) throw badKey();
    const map = new Map();
    let at = next;
    for (let i = 0; i < arg; i += 1) {
      const [key, afterKey] = readCborItem(buf, at, depth + 1);
      if (typeof key !== 'number' && typeof key !== 'string') throw badKey();
      const [value, afterValue] = readCborItem(buf, afterKey, depth + 1);
      if (map.has(key)) throw badKey();
      map.set(key, value);
      at = afterValue;
    }
    return [map, at];
  }
  throw badKey();
}

const isBytesOf = (value, length) => Buffer.isBuffer(value) && value.length === length;

// A COSE_Key as the server stores it (exactly the map, no bytes after it) to
// `{ alg, jwk }`: ES256 on P-256 (`-7`), Ed25519 (`-8`) or RS256 (`-257`).
// The labels are those of the login verifier's `coseMapToKey`, and so are the
// key rules; the RSA modulus floor is the same 2048 bits. A label the key does
// not use is ignored. A key that node:crypto will not import is refused here,
// so what comes back is always a key.
export function coseToJwk(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > COSE_MAX_BYTES) throw badKey();
  const [map, end] = readCborItem(bytes, 0, 0);
  if (!(map instanceof Map) || end !== bytes.length) throw badKey();
  const kty = map.get(1);
  const alg = map.get(3);
  const b64 = (buf) => buf.toString('base64url');
  let jwk;
  if (alg === -7) {
    const x = map.get(-2);
    const y = map.get(-3);
    if (kty !== 2 || map.get(-1) !== 1 || !isBytesOf(x, 32) || !isBytesOf(y, 32)) throw badKey();
    jwk = { kty: 'EC', crv: 'P-256', x: b64(x), y: b64(y) };
  } else if (alg === -8) {
    const x = map.get(-2);
    if (kty !== 1 || map.get(-1) !== 6 || !isBytesOf(x, 32)) throw badKey();
    jwk = { kty: 'OKP', crv: 'Ed25519', x: b64(x) };
  } else if (alg === -257) {
    const n = map.get(-1);
    const e = map.get(-2);
    if (kty !== 3 || !Buffer.isBuffer(n) || !Buffer.isBuffer(e)) throw badKey();
    // A real modulus of this size has its top bit set, so a leading zero byte
    // is a smaller key in disguise. An exponent below 3, or an even one, is
    // not an RSA public exponent: with 1 anyone can forge a signature.
    if (n.length < RSA_MIN_MODULUS_BYTES || n.length > RSA_MAX_MODULUS_BYTES || n[0] === 0) throw badKey();
    if (e.length === 0 || e.length > RSA_MAX_EXPONENT_BYTES) throw badKey();
    const exponent = BigInt(`0x${e.toString('hex')}`);
    if (exponent < 3n || (exponent & 1n) === 0n) throw badKey();
    jwk = { kty: 'RSA', n: b64(n), e: b64(e) };
  } else {
    throw badKey();
  }
  try { createPublicKey({ key: jwk, format: 'jwk' }); } catch { throw badKey(); }
  return { alg, jwk };
}

// SHA-256 of the key's SubjectPublicKeyInfo, in base64 without padding. Nothing
// else shows it (Settings in the browser shows no fingerprint), so the operator
// has nothing independent to compare it with: it names the same key across runs
// of enroll and is what the configuration's key can be matched by. The date and
// the label in a listing line come from the server's store.
function fingerprintOf(jwk) {
  const der = createPublicKey({ key: jwk, format: 'jwk' }).export({ type: 'spki', format: 'der' });
  return `SHA256:${createHash('sha256').update(der).digest('base64').replace(/=+$/, '')}`;
}

// ---------------------------------------------------------------------------
// The `enroll` run: what an operator starts once, with `sudo`, to write the
// configuration the `auth` run reads, from the server's passkey store.
//
//   enroll --passkeys <file> --service-user <name> --socket <path> --config <path>
//          [--state-dir <dir>] (--all | --pick <n,n>)
//
// With neither --all nor --pick and a terminal on stdin it lists the passkeys
// and asks which. With --all or --pick and a terminal on stdin it shows what
// those come to and asks `[y/N]` before it writes; with no terminal (a script)
// the flags write without asking. The store is read once per run: the list, the
// choice, the question and the write all use that one read, because the numbers
// are positions in a file the service user can rewrite between two runs.
//
// A listing line is ` <n>. <date>  <fingerprint>  "<label>"`: the label is the
// one part that is text from the file, so it is last, in quotes, and nothing a
// label says (a fingerprint of its own, a row of wide blanks) can sit in front
// of the date and fingerprint the operator is judging by.
//
// The passkey store lives in a directory the service user owns, so everything
// in it is hostile text on root's terminal: it is read with a size cap and
// without following a link, every label is passed through `cleanContext` before
// it is printed or stored, dates are printed only as a `YYYY-MM-DD` formatted
// here from a validated number, ids and keys are validated and never printed,
// and every message is a fixed string. The operator is shown a fingerprint of
// each key, and approves what is listed.
//
// Nothing is written until everything has been checked. The configuration is
// then written beside its final name, checked by `loadConfig` (the code that
// will read it), and renamed into place; the state directory the `auth` run
// needs is created (0700) just before that. Exit status 0 is set in one place,
// after the rename; every other way out is 1.
// ---------------------------------------------------------------------------

const DEFAULT_STATE_DIR = '/var/lib/tmuxifier-sudo';
const MAX_STORE_BYTES = 1 << 20;
const MAX_STORE_ENTRIES = 256; // far above any real store; bounds what is printed
const MAX_ENROLLED = RELAY_MAX_CREDENTIALS;
const LATEST_DATE_MS = 253402300799999; // 9999-12-31T23:59:59.999Z
const SERVICE_USER_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/;
const PICK_LIST = /^[1-9][0-9]{0,2}(,[1-9][0-9]{0,2})*$/;
const ENROLL_USAGE = 'usage: enroll --passkeys <file> --service-user <name> --socket <path> --config <path> [--state-dir <dir>] (--all | --pick <n,n>)';

// A refusal the operator is told about: its message is fixed text.
class EnrollError extends Error {}
const refusal = (message) => new EnrollError(message);

const enrollValueFlags = new Map([
  ['--passkeys', 'passkeys'], ['--service-user', 'serviceUser'], ['--socket', 'socket'],
  ['--config', 'config'], ['--state-dir', 'stateDir'], ['--pick', 'pick'],
]);

function parseEnrollArgs(args) {
  const out = { all: false };
  for (let i = 0; i < args.length; i += 1) {
    const key = args[i];
    if (key === '--all') {
      if (out.all) throw refusal(ENROLL_USAGE);
      out.all = true;
    } else if (enrollValueFlags.has(key)) {
      const name = enrollValueFlags.get(key);
      i += 1;
      if (out[name] !== undefined || typeof args[i] !== 'string') throw refusal(ENROLL_USAGE);
      out[name] = args[i];
    } else {
      throw refusal(ENROLL_USAGE);
    }
  }
  out.stateDir ??= DEFAULT_STATE_DIR;
  const absolute = (v) => typeof v === 'string' && path.isAbsolute(v) && !v.includes('\0');
  if (![out.passkeys, out.socket, out.config, out.stateDir].every(absolute)) throw refusal(ENROLL_USAGE);
  if (typeof out.serviceUser !== 'string' || !SERVICE_USER_NAME.test(out.serviceUser)) throw refusal(ENROLL_USAGE);
  if (out.all && out.pick !== undefined) throw refusal(ENROLL_USAGE);
  return out;
}

// The passkey store as parsed JSON. Opened without following a link and without
// blocking on a pipe; it must be a regular file of at most MAX_STORE_BYTES, and
// the read itself stops one byte past that, in case it grew since the check.
function readStoreFile(file) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch {
    throw refusal('cannot open the passkeys file');
  }
  let text;
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MAX_STORE_BYTES) throw refusal('the passkeys file is not a regular file of at most 1 MiB');
    const buf = Buffer.alloc(MAX_STORE_BYTES + 1);
    let have = 0;
    while (have < buf.length) {
      const got = fs.readSync(fd, buf, have, buf.length - have, null);
      if (got === 0) break;
      have += got;
    }
    if (have > MAX_STORE_BYTES) throw refusal('the passkeys file is not a regular file of at most 1 MiB');
    text = buf.toString('utf8', 0, have);
  } finally {
    fs.closeSync(fd);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw refusal('the passkeys file is not valid JSON');
  }
}

// As wide as a date, so the columns after it stay where they are.
const NO_DATE = '-'.repeat(10);
const dateOf = (ms) => (Number.isInteger(ms) && ms >= 0 && ms <= LATEST_DATE_MS ? new Date(ms).toISOString().slice(0, 10) : NO_DATE);

// One store entry as `{ credential, date, fingerprint }`, or null when it
// cannot be used. The entry's own `alg`, if it has one, must be the key's.
function readEntry(raw) {
  try {
    if (!isObject(raw) || !isB64u(raw.id) || typeof raw.publicKey !== 'string') return null;
    if (raw.publicKey.length > b64uChars(COSE_MAX_BYTES) || !isB64u(raw.publicKey)) return null;
    const { alg, jwk } = coseToJwk(Buffer.from(raw.publicKey, 'base64url'));
    if (raw.alg !== undefined && raw.alg !== alg) return null;
    const label = cleanContext(raw.label, MAX_LABEL_CHARS);
    const credential = { id: raw.id, label, alg, jwk };
    // The very check the configuration reader will apply.
    checkCredential(credential);
    return { credential, date: dateOf(raw.created), fingerprint: fingerprintOf(jwk) };
  } catch {
    return null;
  }
}

// `{ rpId, entries, skipped }` from the parsed store.
function readStore(store) {
  if (!isObject(store)) throw refusal('the passkeys file does not hold a passkey store');
  if (typeof store.rpId !== 'string' || !RP_ID.test(store.rpId)) throw refusal('the passkeys file has no usable relying party id');
  if (!Array.isArray(store.credentials) || store.credentials.length === 0) throw refusal('the passkeys file holds no passkeys');
  if (store.credentials.length > MAX_STORE_ENTRIES) throw refusal('the passkeys file holds too many passkeys');
  // A repeated id is not something the store writes (it replaces by id); a file
  // that has one has been edited.
  const seen = new Set();
  for (const raw of store.credentials) {
    if (!isObject(raw) || typeof raw.id !== 'string') continue;
    if (seen.has(raw.id)) throw refusal('the passkeys file lists one passkey twice');
    seen.add(raw.id);
  }
  const entries = store.credentials.map(readEntry).filter((e) => e !== null);
  if (entries.length === 0) throw refusal('the passkeys file holds no passkey that can be used');
  return { rpId: store.rpId, entries, skipped: store.credentials.length - entries.length };
}

// The number is as long as it is, never padded: the date and the fingerprint
// have fixed widths, and the label (cleaned, at most 64 characters) is last.
const entryLine = (entry, number) => ` ${number}. ${entry.date}  ${entry.fingerprint}  "${entry.credential.label}"`;

// "1,3" to [1, 3]: whole numbers of the list, each once, in list order.
function parseSelection(text, count) {
  if (typeof text !== 'string' || !PICK_LIST.test(text)) throw refusal('choose passkeys by their numbers in the list, such as 1,3, or all');
  const picked = text.split(',').map(Number);
  if (new Set(picked).size !== picked.length || picked.some((n) => n > count)) throw refusal('choose each passkey of the list once, by its number');
  return picked.sort((a, b) => a - b);
}

function askLine(prompt) {
  return new Promise((resolve) => {
    // Cooked mode: the terminal does its own editing and echo.
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: false });
    let answered = false;
    rl.once('close', () => { if (!answered) resolve(null); });
    rl.question(prompt, (answer) => { answered = true; rl.close(); resolve(answer.slice(0, 1024)); });
  });
}

// `{ picked, asked }`: the numbers chosen, in list order, and whether a person
// chose them at the prompt (whose answer, against the list just printed, is
// already the confirmation).
async function chooseEntries(options, count) {
  const every = Array.from({ length: count }, (_, i) => i + 1);
  let picked;
  let asked = false;
  if (options.all) {
    picked = every;
  } else if (options.pick !== undefined) {
    picked = parseSelection(options.pick, count);
  } else {
    if (!process.stdin.isTTY) throw refusal('say which passkeys with --all or --pick <n,n>: there is no terminal to ask on');
    const answer = await askLine('Enroll which passkeys? Numbers separated by commas, or "all": ');
    if (answer === null) throw refusal('no passkey was chosen');
    picked = answer.trim() === 'all' ? every : parseSelection(answer.trim(), count);
    asked = true;
  }
  if (picked.length > MAX_ENROLLED) throw refusal(`at most ${MAX_ENROLLED} passkeys can be enrolled: choose fewer with --pick`);
  return { picked, asked };
}

// For --all and --pick at a terminal: what is about to be written, from the
// read already made, and a question only `y` or `yes` answers. Anything else,
// an empty line and the end of input all refuse.
async function confirmWrite(entries, picked, out) {
  out(`To be written:\n${picked.map((n) => entryLine(entries[n - 1], n)).join('\n')}\n`);
  const question = picked.length === 1 ? 'Write this 1 passkey? [y/N] ' : `Write these ${picked.length} passkeys? [y/N] `;
  const answer = await askLine(question);
  if (answer === null || !/^(?:y|yes)$/i.test(answer.trim())) throw refusal('not confirmed: nothing was written');
}

function makeDirIfMissing(dir, mode) {
  try {
    fs.mkdirSync(dir, { mode });
    fs.chmodSync(dir, mode); // the umask has no say in it
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  }
}

// The directory the `auth` run keeps its records in must exist before that run
// starts (it creates only what is below it). Made here with mode 0700, or left
// as it is when it is already ours and closed to group and others.
function ensureStateDir(dir, euid) {
  let st;
  try {
    st = fs.statSync(dir);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  if (st === undefined) {
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    return;
  }
  try { checkPrivateDir(st, euid); } catch { throw refusal('the state directory is not a directory of this user that others cannot write'); }
}

// Writes the configuration beside its name, checks it with the reader that will
// use it, makes the state directory, and renames it into place. Any failure
// removes what it wrote. A symlink at the final name is replaced, not followed.
function writeEnrolment({ config, configPath, stateDir, euid }) {
  makeDirIfMissing(path.dirname(configPath), 0o755);
  const tmp = path.join(path.dirname(configPath), `.${path.basename(configPath)}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`);
  let fd;
  try {
    fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o644);
    fs.fchmodSync(fd, 0o644);
    fs.writeFileSync(fd, `${JSON.stringify(config, null, 2)}\n`);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    try { loadConfig(tmp, { euid }); } catch { throw refusal('the configuration written would not be accepted by the auth run'); }
    ensureStateDir(stateDir, euid);
    fs.renameSync(tmp, configPath);
  } catch (e) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* nothing to do */ } }
    try { fs.unlinkSync(tmp); } catch { /* it may not exist */ }
    throw e;
  }
}

async function runEnroll(args) {
  const out = (text) => process.stdout.write(text);
  const euid = process.geteuid();
  const options = parseEnrollArgs(args);
  // The `auth` run refuses to start from a helper file that is not closed like
  // this, so a configuration for it would never be read: say so before writing.
  if (!isClosed(fs.statSync(fileURLToPath(import.meta.url)), euid)) {
    throw refusal('this helper file is not owned by the current user, or others can write it');
  }

  const { rpId, entries, skipped } = readStore(readStoreFile(options.passkeys));
  if (skipped > 0) process.stderr.write(`skipped ${skipped} ${skipped === 1 ? 'entry' : 'entries'} of the passkeys file that cannot be used\n`);
  out(`Passkeys of ${rpId}:\n${entries.map((e, i) => entryLine(e, i + 1)).join('\n')}\n`);

  const { picked, asked } = await chooseEntries(options, entries.length);
  const config = {
    version: 1,
    serviceUser: options.serviceUser,
    socketPath: options.socket,
    rpId,
    stateDir: options.stateDir,
    credentials: picked.map((n) => entries[n - 1].credential),
  };
  // The auth run would refuse it (loadConfig): said before anything is asked or written.
  if (!requestFits(config)) throw refusal('the passkeys chosen have ids too long to fit one request together: choose fewer with --pick');
  if (!asked && process.stdin.isTTY) await confirmWrite(entries, picked, out);
  writeEnrolment({ config, configPath: options.config, stateDir: options.stateDir, euid });

  out(`enrolled ${picked.length} of ${entries.length} passkeys (${picked.join(', ')}) for ${rpId}\n`);
  // The one place in this run where the status becomes 0, and its last
  // statement: the configuration has been renamed into place.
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
  if (process.argv[2] === 'enroll') {
    // `enroll` is run by a person, so it says what went wrong, in a fixed line:
    // what it says never comes from the passkey store, and a system error only
    // contributes its code.
    const report = (e) => {
      process.exitCode = 1;
      try {
        const code = typeof e?.code === 'string' && /^[A-Z0-9_]{1,24}$/.test(e.code) ? ` (${e.code})` : '';
        process.stderr.write(`tmuxifier-sudo-helper enroll: ${e instanceof EnrollError ? e.message : `failed${code}`}\n`);
      } catch { /* nobody is listening */ }
    };
    process.stdout.on('error', () => {});
    process.stderr.on('error', () => {});
    process.on('uncaughtException', report);
    process.on('unhandledRejection', report);
    runEnroll(process.argv.slice(3)).catch(report);
  }
}
