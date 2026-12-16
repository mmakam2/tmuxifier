import path from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { readJsonSync, writeJsonSync } from './jsonFile.js';
import { SESSION_TTL_SECONDS } from './auth.js';

// Browser sessions (data/sessions.json).
//
// The session cookie used to be the value `ok.<issued-at>` signed with
// TMUXIFIER_COOKIE_SECRET, with nothing kept here: whoever read .env could sign
// one and was the operator. A session is now 32 random bytes the browser
// holds, and this store keeps only its SHA-256 digest. Reading the file gives
// digests, and a digest is not a login. The secret still signs the cookie, but
// a signature over an id this store never issued opens nothing.
//
// A fast digest is the right primitive for the same reason it is in
// deviceStore.js: the token has 256 bits of entropy, so there is nothing for a
// slow hash to protect, and the lookup runs on every request.
//
// Memory is the authority and the file is its copy. The check a request makes
// (`find`) is synchronous and never touches the disk; the file is read once,
// when the store is built, and rewritten after each change. A write that fails
// is logged and the session still works until the next restart, so a full disk
// cannot lock the operator out. A file that is missing, damaged or holds
// records that make no sense is an empty list or a shorter one: everybody
// affected signs in again, which is the safe direction for this file to fail.
//
// Nothing about the browser is kept with a session (no address, no user agent,
// no email): `via` records which of the three sign-ins made it and that is all.
//
// data/auth-state.json, the logout watermark of the stateless cookie, is the
// old code's file. Nothing here reads, writes or removes it, so a rollback
// finds it as it was left.

export const SESSION_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
export const MAX_SESSIONS = 64;
const RETRY_MS = 5000;

const VERSION = 1;
const DIGEST_RE = /^[0-9a-f]{64}$/;
const VIAS = new Set(['password', 'oidc', 'passkey']);

const digestOf = (token) => createHash('sha256').update(token).digest('hex');
const validShape = (v) => !!v && typeof v === 'object' && !Array.isArray(v)
  && (!('sessions' in v) || Array.isArray(v.sessions));
const sound = (r) => !!r && typeof r === 'object' && !Array.isArray(r)
  && typeof r.digest === 'string' && DIGEST_RE.test(r.digest)
  && Number.isFinite(r.created) && Number.isFinite(r.expires)
  && VIAS.has(r.via);

export function createSessionStore({ dataDir, now = () => Date.now(), ttlMs = SESSION_TTL_SECONDS * 1000, log = (msg) => console.error(msg) } = {}) {
  const file = dataDir ? path.join(dataDir, 'sessions.json') : null;
  const sessions = new Map(); // hex digest -> { digest, created, expires, via }
  let evicted = [];

  const expired = (rec) => now() >= rec.expires;

  // Oldest first by `created`; records made in the same millisecond keep the
  // order they were added in.
  function oldest() {
    let pick = null;
    for (const rec of sessions.values()) if (!pick || rec.created < pick.created) pick = rec;
    return pick;
  }

  let unsaved = false;        // memory holds a change the file does not
  let unsavedSignOut = false; // and a sign-out is part of it
  let lastTry = 0;

  function load() {
    if (!file) return;
    let raw;
    try {
      raw = readJsonSync(file, { fallback: {}, validate: validShape, onCorrupt: log });
    } catch (e) {
      // ENOTDIR is "there is no such file" with a different spelling. Anything
      // else (EACCES, EISDIR) is worth a line, and is still an empty list: this
      // file may not stop the server from starting.
      if (e?.code !== 'ENOTDIR') log(`[tmuxifier] ${file} cannot be read (${e?.code || e?.message}); starting with no sessions`);
      return;
    }
    for (const r of Array.isArray(raw.sessions) ? raw.sessions : []) {
      if (!sound(r) || expired(r)) continue;
      sessions.set(r.digest, { digest: r.digest, created: r.created, expires: r.expires, via: r.via });
    }
    // More than the cap can only come from a hand-edited file. Nothing can hold
    // a socket under these yet, so they go without being reported as evicted.
    while (sessions.size > MAX_SESSIONS) sessions.delete(oldest().digest);
  }

  // Memory is the authority while the server runs, but the file is what the
  // next start reads. A sign-in the file never got costs that browser one more
  // sign-in after a restart. A sign-out the file never got would come back to
  // life at a restart, which is the opposite of what was asked, so a failed
  // write is tried again: by a later lookup (at most every RETRY_MS), by the
  // next change, and by flush() as the server shuts down. One line when a
  // streak of failures starts, in the words of what is at risk, and one when
  // the file is written again.
  function save({ signOut = false } = {}) {
    if (!file) return;
    lastTry = now();
    try {
      writeJsonSync(file, { version: VERSION, sessions: [...sessions.values()] }, { mode: 0o600 });
      if (unsaved) log(`[tmuxifier] ${file} is written again`);
      unsaved = false;
      unsavedSignOut = false;
    } catch (e) {
      const why = e?.code || e?.message;
      if (signOut && !unsavedSignOut) log(`[tmuxifier] a sign-out could not be saved to ${file} (${why}); if the server restarts before it can be, the sessions it ended work again until they expire`);
      else if (!unsaved) log(`[tmuxifier] ${file} could not be written (${why}); sessions are kept in memory until the next restart`);
      unsaved = true;
      unsavedSignOut = unsavedSignOut || signOut;
    }
  }
  function retry() {
    if (unsaved && now() - lastTry >= RETRY_MS) save({ signOut: unsavedSignOut });
  }

  function prune() {
    for (const rec of [...sessions.values()]) if (expired(rec)) sessions.delete(rec.digest);
  }

  // The live record under a digest, or null. An expired one is forgotten on
  // the spot; the file catches up at the next change.
  function live(digest) {
    const rec = sessions.get(digest);
    if (!rec) return null;
    if (expired(rec)) { sessions.delete(digest); return null; }
    return rec;
  }

  load();

  return {
    create({ via } = {}) {
      if (!VIAS.has(via)) throw new TypeError(`session via must be one of ${[...VIAS].join(', ')}`);
      prune();
      const token = randomBytes(32).toString('base64url');
      const created = now();
      const digest = digestOf(token);
      sessions.set(digest, { digest, created, expires: created + ttlMs, via });
      while (sessions.size > MAX_SESSIONS) {
        const gone = oldest();
        sessions.delete(gone.digest);
        evicted.push(gone.digest);
      }
      save();
      return token;
    },
    find(token) {
      retry();
      if (typeof token !== 'string' || !SESSION_TOKEN_RE.test(token)) return null;
      const rec = live(digestOf(token));
      return rec ? { ...rec } : null;
    },
    alive(digest) {
      retry();
      return typeof digest === 'string' && live(digest) !== null;
    },
    revoke(token) {
      if (typeof token !== 'string' || !SESSION_TOKEN_RE.test(token)) return [];
      const digest = digestOf(token);
      if (!sessions.delete(digest)) return [];
      save({ signOut: true });
      return [digest];
    },
    revokeAll() {
      const digests = [...sessions.keys()];
      if (!digests.length) return digests;
      sessions.clear();
      save({ signOut: true });
      return digests;
    },
    // One more try at what the file lacks, at once. Never throws: the server
    // calls it as it shuts down.
    flush() {
      if (unsaved) save({ signOut: unsavedSignOut });
    },
    takeEvicted() {
      const out = evicted;
      evicted = [];
      return out;
    },
    size() {
      prune();
      return sessions.size;
    },
  };
}
