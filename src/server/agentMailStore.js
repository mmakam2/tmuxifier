import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { readJson, writeJson } from './jsonFile.js';
import { validUploadName } from './uploads.js';
import { AGENT_EFFORTS, AGENT_MODELS } from './agentWorkerRules.js';

// data/agent-mail/: one file per thread (t-xxxxxxxx.json) plus refusals.json, each written 0o600
// through jsonFile.js. One file per thread because a thread can grow for as long as two agents
// talk and a single-file store would rewrite everything on every message.
//
// State lives in memory; every method but load() and whenIdle() is synchronous on it and
// persistence trails behind. A changed thread is written by `schedule`, which coalesces: one
// write in flight per thread, and any number of changes during it cost exactly one more write.
// Thread ids come off disk filenames and are checked against ID_RE before they are ever joined
// onto a path. Callers get deep copies, so nothing they hold can corrupt the store.
//
// Retention (design 6.3). Every thread is held in memory and read at boot, so the count is
// bounded for real: `prune()` deletes threads idle 30 days, then, above MAX_THREADS, the
// longest-idle closed threads, then the longest-idle OPEN ones, each closed with the reason
// `storage limit` first. An open thread with activity in the last STORAGE_KEEP_MS is never
// removed for storage, so an exchange in progress is never cut; when every thread is that recent
// the store stays above the bound and `hasRoom()` is false, which is what refuses a new thread.
// The store does not prune on its own: its owner (the mail hub) calls `prune` at boot and daily,
// and `hasRoom` before every new thread, passing its own close so waits on a removed thread end.
//
// Files (design 5.3). A message may carry `files: [{ id, name, size, type, sha256, removed?, fetches,
// fetchCount }]`, the catalogue of what its sender attached; there is no second file, and the Files
// list is a fold over the threads in memory. The store holds no bytes and never touches the disk
// beside its own thread files: agentMailFiles.js owns the bytes, and the store tells its owner which
// ids no longer have a message (`onFilesGone`, `makeFileRoom`, `reconcileFiles`). It does not import
// that module (which imports this one), so the file name rule is uploads.js's own `validUploadName`.
//   - `validMessage` validates a present `files` strictly (1 to 5 entries, every field); a thread file
//     whose files fail is quarantined like any other unreadable one. `addMessage` holds what it is
//     given to the same rule, minus the fetch fields it adds itself, and throws: a message that could
//     not be read back is never stored. Only the catalogue fields of an entry are copied.
//   - An entry whose bytes were removed stays in its message, marked `removed` (`storage limit` or
//     `missing`), and stops counting. Its id is never minted again while any entry names it, removed
//     or not: the files object asks `idTaken`, which index.js answers with `findFile`. The store
//     does not enforce that itself, so should two entries share an id, only one of them can be
//     without `removed`, and every lookup (`findFile`, `noteFetch`) prefers it. A removed entry never
//     names an id: not to `onFilesGone`, not to `makeFileRoom`, not to `attachedBytes`, and it does
//     not protect its id in `reconcileFiles`. It still takes a fetch (`noteFetch`): a download
//     granted before the removal had its file open, so its bytes went out, and the trace says so.
//   - Bytes leave with their message: a message trimmed past MAX_MESSAGES, or a thread `prune` deletes,
//     reports the ids of its not-yet-removed files to `onFilesGone` once the state has changed; a throw
//     (or a rejected promise) from it is logged and never breaks the mutation. A closed thread keeps its
//     files until it is deleted.
//   - `makeFileRoom(bytes, limit)` is the total-size rule: it plans removals over the oldest messages'
//     files, never one whose message is FILE_KEEP_MS old or less, and applies the plan only if it
//     reaches room; otherwise it changes nothing. The caller deletes the bytes of the ids it returns.
//
// Told that it waits. A message or note may carry `toldAt`: when the hub told the pane it waits for, in the
// middle of a turn, that mail is waiting (agentMailHub.js, "Mail is waiting"). The message stays `queued`;
// the time is kept so that it is told once, a restart included. Written through `setMessageState`'s patch
// like the hand-off times, never validated on read (a hand-edited value only decides whether it is told
// again).
//
// What the work should run on. A thread's first message may carry `ask: { model?, effort?, via }`, what its
// sender asked for (AGENT_MODELS, AGENT_EFFORTS; at least one of the two) and how it takes effect: `launch`
// (the agent this send started runs on it) or `subagent` (the receiving agent is told to use it). Absent
// when nothing was asked. `addMessage` throws on one that is not exactly that. One read back that is not
// (a list that has since lost a word, a file from a newer build) is only dropped: it is never worth a thread.
//
// A reply of the peer may carry `progress: true`: its own word that the report is still to come. Only
// `true`, only from the peer; anything else read back is dropped.
//
// A reply of the starter may carry `noReply: true`: its own word that it expects no reply to it
// (agentMailWatch.js, "A message that expects no reply"). Only `true`, only from the starter and never on
// a thread's first message (`kind: 'task'`: that one gives work, and work is answered); `addMessage`
// throws on anything else, and anything else read back is dropped.
//
// Notes. A thread entry with `kind: 'note'` is a status line Tmuxifier itself adds, never something an
// agent wrote: `{ id, kind: 'note', note, from: 'peer', body: '', at, state }`. `note` is one of NOTE_KINDS
// (`turn-ended`, `agent-gone`): the store keeps the kind and never prose, so the wording lives in
// agentMailText.js and can change without rewriting a thread. `from` is always `peer`, the side opposite the
// thread's starter, so a note is addressed to the starter like any message from the other agent.
//   - `validMessage` holds a message to that shape exactly: when `kind` is `note`, `note` must be a known
//     kind, `from` must be `peer` and `body` must be empty; any other message has no own `note` key. A thread
//     file that breaks it is quarantined like any other unreadable one.
//   - `addNote` appends one to an open thread, queued, and trims past MAX_MESSAGES and sets `activeAt` as
//     `addMessage` does. It takes no caller's words, and `addMessage` cannot write a note. The store does not
//     refuse a note on an empty thread, but its owner only notes a message it is waiting on, so a note is
//     never a thread's first entry and `addMessage`'s first-message rule (`task`, then `reply`) is unchanged.
//   - A close drops what was not delivered, a note included, except for the two worker closes,
//     WORKER_ENDED_REASON and WORKER_CLOSED_REASON: the worker a thread was addressed to has ended, or was
//     closed for sitting idle; the starter's own undelivered messages are dropped, and every undelivered entry
//     from the peer's side stays queued (or handed) on the closed thread: what the worker had already sent (its
//     report, with its files) and a note for the starter, because they are for the starter, which must still
//     get a finished worker's report (an idle close keeps one since issue #43: a report its lead had not taken
//     no longer holds the worker open for ever). Whoever closes a thread whose STARTER is the worker that went
//     drops those itself (the hub does).
//
// A side that is gone. A thread names each side by box and session, and a worker's session name is handed out
// again. When it is, the session now under that name is not the one the thread was with, so the thread's owner
// (the hub) marks that side: `sideGone(threadId, side)` sets `gone: true` on the participant, the one field a
// stored participant may carry besides `boxId` and `session`. The store only keeps the flag: who counts as a
// side is the hub's rule (`sideOf`).
//   - `validThread` accepts `gone` only as `true`; a thread file with any other value is quarantined like any
//     other unreadable one. A server from before the flag reads such a file as it always did and ignores it.
//   - Nothing else carries it: `createThread` and the refusal log copy `boxId` and `session` only, and so do the
//     file rows, so a new thread never starts with a side gone and nothing can clear the flag.
//   - The flag changes neither `activeAt` nor the close: a thread is marked long after it stopped mattering.

const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'; // no i, l, o, 0, 1
const ID_BODY = '[a-hj-km-np-z2-9]{8}';
const THREAD_FILE_RE = new RegExp(`^t-${ID_BODY}\\.json$`);
// The id alphabet as patterns, for whoever takes an id off the wire (the listener).
export const THREAD_ID_RE = new RegExp(`^t-${ID_BODY}$`);
export const MSG_ID_RE = new RegExp(`^m-${ID_BODY}$`);
export const FILE_ID_RE = new RegExp(`^f-${ID_BODY}$`);
// What a file's `type` label can be (the files module sniffs it; the store validates it).
export const FILE_TYPES = Object.freeze(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'pdf', 'gzip', 'zip', 'text', 'binary']);

export const MAX_MESSAGES = 500;
export const MAX_THREADS = 1000;
export const MAX_REFUSALS = 200;
export const IDLE_DELETE_MS = 30 * 24 * 60 * 60 * 1000;
export const STORAGE_KEEP_MS = 60 * 60 * 1000;
export const STORAGE_REASON = 'storage limit';
// A file whose message is no older than this is never removed to make room (as STORAGE_KEEP_MS for threads).
export const FILE_KEEP_MS = STORAGE_KEEP_MS;
// How many fetches a file's catalogue entry remembers.
export const MAX_FETCHES_KEPT = 20;
// Why a catalogue entry has no bytes: removed to make room, or not found on disk at boot.
export const FILE_REMOVED = Object.freeze([STORAGE_REASON, 'missing']);
// The close of a thread whose target was an agent Tmuxifier started, when that start never became one.
export const WORKER_FAILED_REASON = 'worker did not start';
// The close of a thread whose target was a worker Tmuxifier closed for idleness, and of one whose worker ended
// some other way. Both leave the peer side's undelivered entries (its report, the note) deliverable
// on the closed thread (see the header).
export const WORKER_CLOSED_REASON = 'worker closed';
export const WORKER_ENDED_REASON = 'worker ended';
// The kinds of note: the other agent ended its turn without replying, or is no longer running.
export const NOTE_KINDS = Object.freeze(['turn-ended', 'agent-gone']);

const MESSAGE_STATES = ['queued', 'handed', 'delivered', 'dropped'];
const CLOSE_REASONS = ['operator', 'permission withdrawn', 'box removed', STORAGE_REASON, WORKER_FAILED_REASON, WORKER_CLOSED_REASON, WORKER_ENDED_REASON];
const SIDES = ['starter', 'peer'];
// The most files one message carries. agentMailFiles.js has the same number (a test pins them equal);
// it cannot be imported here, since that module imports this one.
const FILES_PER_MESSAGE = 5;
const SHA256_RE = /^[0-9a-f]{64}$/;
const REFUSALS_FILE = 'refusals';

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isTime = (n) => Number.isFinite(n) && n >= 0;
const isParticipant = (p) => isObj(p) && typeof p.boxId === 'string' && p.boxId !== '' && typeof p.session === 'string' && p.session !== '';
// A thread's own side: a participant that may also be marked gone (see the header), and then only with `true`.
const isSide = (p) => isParticipant(p) && (!Object.hasOwn(p, 'gone') || p.gone === true);
const cleanParticipant = (p) => ({ boxId: p.boxId, session: p.session });
const copy = (v) => structuredClone(v);

// A fresh id, `<prefix>-` + 8 characters of ALPHABET, for which `taken(id)` is false. Shared by every
// kind of id the mail modules mint (thread, message, file), so they all draw from one alphabet.
export function mintMailId(prefix, taken, randomBytes) {
  for (;;) {
    let body = '';
    while (body.length < 8) {
      for (const b of randomBytes(16)) {
        if (b >= 248) continue; // 248 = 31 * 8: reject the tail so every character is equally likely
        body += ALPHABET[b % 31];
        if (body.length === 8) break;
      }
    }
    const id = `${prefix}-${body}`;
    if (!taken(id)) return id;
  }
}

// The fields `take` hands over, which is all `addMessage` accepts of a file.
function validFileEntry(f) {
  return isObj(f) && typeof f.id === 'string' && FILE_ID_RE.test(f.id) && validUploadName(f.name)
    && Number.isSafeInteger(f.size) && f.size > 0 && FILE_TYPES.includes(f.type)
    && typeof f.sha256 === 'string' && SHA256_RE.test(f.sha256);
}

const validFetch = (x) => isParticipant(x) && isTime(x.at);

// A stored catalogue entry: the entry plus the fetch log and the optional removal mark.
function validStoredFile(f) {
  return validFileEntry(f) && Number.isSafeInteger(f.fetchCount) && f.fetchCount >= 0
    && Array.isArray(f.fetches) && f.fetches.length <= MAX_FETCHES_KEPT && f.fetches.every(validFetch)
    && (f.removed === undefined || FILE_REMOVED.includes(f.removed));
}

const validFiles = (files) => Array.isArray(files) && files.length >= 1 && files.length <= FILES_PER_MESSAGE && files.every(validStoredFile);

// A note is a message exactly when its kind is `note`, and then it names a known kind and says nothing itself.
const validNote = (m) => NOTE_KINDS.includes(m.note) && m.from === 'peer' && m.body === '';

function validMessage(m) {
  return isObj(m) && MSG_ID_RE.test(m.id) && typeof m.kind === 'string' && SIDES.includes(m.from)
    && typeof m.body === 'string' && isTime(m.at) && MESSAGE_STATES.includes(m.state)
    && (m.kind === 'note' ? validNote(m) : !Object.hasOwn(m, 'note'))
    && (!Object.hasOwn(m, 'files') || validFiles(m.files));
}

// How what a sender asked for takes effect (see the header).
const ASK_VIAS = ['launch', 'subagent'];
const validAsk = (a) => isObj(a) && Object.keys(a).every((k) => k === 'model' || k === 'effort' || k === 'via')
  && ASK_VIAS.includes(a.via) && (a.model !== undefined || a.effort !== undefined)
  && (a.model === undefined || AGENT_MODELS.includes(a.model)) && (a.effort === undefined || AGENT_EFFORTS.includes(a.effort));

const validProgress = (v, from) => v === true && from === 'peer';
const validNoReply = (v, from, kind) => v === true && from === 'starter' && kind === 'reply';

// The ids of the files of `messages` that still have bytes.
function liveFileIds(messages) {
  const ids = [];
  for (const m of messages) for (const f of m.files ?? []) if (f.removed === undefined) ids.push(f.id);
  return ids;
}

function validThread(t, id) {
  return isObj(t) && t.v === 1 && t.id === id && isSide(t.starter) && isSide(t.peer)
    && (t.state === 'open' || t.state === 'closed') && isTime(t.createdAt) && isTime(t.activeAt)
    && Number.isInteger(t.dropped) && t.dropped >= 0 && Array.isArray(t.messages) && t.messages.every(validMessage);
}

function validRefusal(r) {
  return isObj(r) && isTime(r.at) && isParticipant(r.from) && typeof r.target === 'string' && typeof r.reason === 'string';
}

export function createAgentMailStore({ dataDir, now = () => Date.now(), randomBytes = crypto.randomBytes, onFilesGone = () => {} }) {
  const dir = path.join(dataDir, 'agent-mail');
  const fileOf = (key) => path.join(dir, `${key}.json`);

  // Tells the owner of the bytes which ids lost their message. Never throws: the state has changed
  // already, and a failure to delete bytes is the owner's to retry (the boot reconcile finds them).
  function filesGone(ids) {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return;
    const fail = (e) => console.error(`[tmuxifier] agent mail: removing the bytes of ${unique.length} file(s) failed: ${e.message}`);
    try {
      const out = onFilesGone(unique);
      if (out && typeof out.catch === 'function') out.catch(fail);
    } catch (e) {
      fail(e);
    }
  }

  const threadsById = Object.create(null);
  let refusalList = [];

  // ---- persistence: at most one write in flight per key, changes during it coalesce ----
  const writers = new Map(); // key -> { running: Promise, again: boolean }

  function schedule(key) {
    const w = writers.get(key);
    if (w) { w.again = true; return; }
    const entry = { again: false, running: null };
    entry.running = (async () => {
      try {
        do {
          entry.again = false;
          try {
            await persistOnce(key);
          } catch (e) {
            console.error(`[tmuxifier] agent mail: could not write ${fileOf(key)}: ${e.message}`);
          }
        } while (entry.again);
      } finally {
        writers.delete(key);
      }
    })();
    writers.set(key, entry);
  }

  async function persistOnce(key) {
    if (key === REFUSALS_FILE) {
      await writeJson(fileOf(key), { v: 1, refusals: copy(refusalList) });
      return;
    }
    const t = threadsById[key];
    if (t) await writeJson(fileOf(key), copy(t));
    else await fsp.unlink(fileOf(key)).catch((e) => { if (e.code !== 'ENOENT') throw e; });
  }

  async function whenIdle() {
    while (writers.size) await Promise.all([...writers.values()].map((w) => w.running));
  }

  // ---- load ----
  async function load() {
    let names = [];
    try {
      names = await fsp.readdir(dir);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    for (const name of names) {
      if (!THREAD_FILE_RE.test(name)) continue;
      const id = name.slice(0, -'.json'.length);
      const t = await readJson(path.join(dir, name), { fallback: null, validate: (v) => validThread(v, id) });
      if (!t) continue;
      let changed = false;
      for (const m of t.messages) {
        if (Object.hasOwn(m, 'ask') && !validAsk(m.ask)) delete m.ask; // see the header
        if (Object.hasOwn(m, 'progress') && !validProgress(m.progress, m.from)) delete m.progress;
        if (Object.hasOwn(m, 'noReply') && !validNoReply(m.noReply, m.from, m.kind)) delete m.noReply;
        if (m.state === 'handed') {
          m.state = 'queued'; // no waiter survived the restart
          delete m.handedAt;
          delete m.handedPane;
          changed = true;
        }
      }
      threadsById[id] = t;
      if (changed) schedule(id);
    }
    const doc = await readJson(fileOf(REFUSALS_FILE), {
      fallback: null,
      validate: (v) => isObj(v) && v.v === 1 && Array.isArray(v.refusals) && v.refusals.every(validRefusal),
    });
    refusalList = doc ? doc.refusals.slice(0, MAX_REFUSALS) : [];
  }

  // ---- threads ----
  const getLive = (id) => (typeof id === 'string' && Object.hasOwn(threadsById, id) ? threadsById[id] : null);

  function createThread({ starter, peer } = {}) {
    if (!isParticipant(starter) || !isParticipant(peer)) throw new Error('createThread: starter and peer need a boxId and a session');
    const at = now();
    const t = {
      v: 1,
      id: mintMailId('t', (id) => Object.hasOwn(threadsById, id), randomBytes),
      starter: cleanParticipant(starter),
      peer: cleanParticipant(peer),
      state: 'open',
      createdAt: at,
      activeAt: at,
      dropped: 0,
      messages: [],
    };
    threadsById[t.id] = t;
    schedule(t.id);
    return copy(t);
  }

  const newMessageId = (t) => mintMailId('m', (id) => t.messages.some((m) => m.id === id), randomBytes);

  // Puts `m` last in `t`, which then keeps its newest MAX_MESSAGES entries, and returns a copy of it.
  // The one place a thread grows, for messages and notes alike.
  function append(t, m) {
    t.messages.push(m);
    let trimmed = [];
    if (t.messages.length > MAX_MESSAGES) {
      const extra = t.messages.length - MAX_MESSAGES;
      trimmed = t.messages.splice(0, extra);
      t.dropped += extra;
    }
    t.activeAt = m.at;
    schedule(t.id);
    filesGone(liveFileIds(trimmed));
    return copy(m);
  }

  function addMessage(threadId, { from, body, files = [], ask, progress, noReply } = {}) {
    const t = getLive(threadId);
    if (!t) throw new Error('addMessage: unknown thread');
    if (t.state !== 'open') throw new Error('addMessage: thread is closed');
    if (!SIDES.includes(from)) throw new Error("addMessage: from must be 'starter' or 'peer'");
    if (typeof body !== 'string') throw new Error('addMessage: body must be a string');
    if (!Array.isArray(files) || files.length > FILES_PER_MESSAGE || !files.every(validFileEntry)) {
      throw new Error(`addMessage: files must be a list of at most ${FILES_PER_MESSAGE} file entries (id, name, size, type, sha256)`);
    }
    if (ask !== undefined && !validAsk(ask)) throw new Error('addMessage: ask is not a known model or effort and how it applies');
    if (progress !== undefined && !validProgress(progress, from)) throw new Error('addMessage: progress is true, of a peer message, or absent');
    const kind = t.messages.length === 0 && t.dropped === 0 ? 'task' : 'reply';
    if (noReply !== undefined && !validNoReply(noReply, from, kind)) throw new Error('addMessage: noReply is true, of a starter\'s message after the first, or absent');
    const m = { id: newMessageId(t), kind, from, body, at: now(), state: 'queued' };
    if (files.length > 0) {
      m.files = files.map((f) => ({ id: f.id, name: f.name, size: f.size, type: f.type, sha256: f.sha256, fetches: [], fetchCount: 0 }));
    }
    if (ask !== undefined) m.ask = copy(ask);
    if (progress) m.progress = true;
    if (noReply) m.noReply = true;
    return append(t, m);
  }

  // A note: a status line Tmuxifier adds for the thread's starter (see the header). `kind` is one of NOTE_KINDS.
  function addNote(threadId, kind) {
    const t = getLive(threadId);
    if (!t) throw new Error('addNote: unknown thread');
    if (t.state !== 'open') throw new Error('addNote: thread is closed');
    if (!NOTE_KINDS.includes(kind)) throw new Error(`addNote: note must be one of ${NOTE_KINDS.join(', ')}`);
    return append(t, { id: newMessageId(t), kind: 'note', note: kind, from: 'peer', body: '', at: now(), state: 'queued' });
  }

  function setMessageState(threadId, messageId, state, patch = {}) {
    if (!MESSAGE_STATES.includes(state)) throw new Error(`setMessageState: bad state ${String(state)}`);
    const t = getLive(threadId);
    const m = t && t.messages.find((x) => x.id === messageId);
    if (!m) return; // trimmed or pruned meanwhile
    m.state = state;
    for (const k of ['handedAt', 'handedPane', 'deliveredAt', 'toldAt']) {
      if (patch && Object.hasOwn(patch, k) && patch[k] !== undefined) m[k] = patch[k];
    }
    schedule(t.id);
  }

  function closeThread(threadId, reason) {
    const t = getLive(threadId);
    if (!t) return false;
    if (!CLOSE_REASONS.includes(reason)) throw new Error(`closeThread: bad reason ${String(reason)}`);
    if (t.state === 'closed') return true; // idempotent: the first reason stands
    t.state = 'closed';
    t.reason = reason;
    // A worker that ended or was closed leaves what its side had sent, a note included, deliverable to the
    // starter (see the header); everything else undelivered goes.
    const keepPeer = reason === WORKER_ENDED_REASON || reason === WORKER_CLOSED_REASON;
    for (const m of t.messages) {
      if (keepPeer && m.from === 'peer') continue;
      if (m.state === 'queued' || m.state === 'handed') m.state = 'dropped';
    }
    t.activeAt = now();
    schedule(t.id);
    return true;
  }

  // Marks `side` of the thread gone (see the header). True when it did: false for an unknown thread, a word
  // that is not a side, and a side already gone, none of which writes anything.
  function sideGone(threadId, side) {
    const t = getLive(threadId);
    if (!t || !SIDES.includes(side) || t[side].gone === true) return false;
    t[side].gone = true;
    schedule(t.id);
    return true;
  }

  const threads = () => Object.values(threadsById).sort((a, b) => b.activeAt - a.activeAt).map(copy);
  const thread = (id) => { const t = getLive(id); return t ? copy(t) : null; };

  // ---- refusals ----
  function addRefusal({ from, target, reason } = {}) {
    if (!isParticipant(from) || typeof target !== 'string' || typeof reason !== 'string') throw new Error('addRefusal: bad refusal');
    refusalList.unshift({ at: now(), from: cleanParticipant(from), target, reason });
    if (refusalList.length > MAX_REFUSALS) refusalList.length = MAX_REFUSALS;
    schedule(REFUSALS_FILE);
  }
  const refusals = () => copy(refusalList);

  // ---- retention ----
  const count = () => Object.keys(threadsById).length;

  // Enforces the bounds (see the header). `room`: how many more threads must fit afterwards.
  // `close(id)` closes an open thread that is about to be removed for storage; the hub passes
  // its own close path. A thread is deleted whatever `close` did.
  function prune({ close = (id) => closeThread(id, STORAGE_REASON), room = 0 } = {}) {
    const at = now();
    const gone = []; // the files of every thread deleted below, reported once at the end
    const drop = (id) => { gone.push(...liveFileIds(threadsById[id].messages)); delete threadsById[id]; schedule(id); };
    const enforce = () => {
      for (const t of Object.values(threadsById)) if (at - t.activeAt > IDLE_DELETE_MS) drop(t.id);
      let excess = count() - (MAX_THREADS - room);
      if (excess <= 0) return;
      const longestIdle = (a, b) => a.activeAt - b.activeAt;
      for (const t of Object.values(threadsById).filter((x) => x.state === 'closed').sort(longestIdle)) {
        if (excess <= 0) return;
        drop(t.id);
        excess -= 1;
      }
      const idleOpen = Object.values(threadsById).filter((x) => x.state === 'open' && at - x.activeAt > STORAGE_KEEP_MS);
      for (const t of idleOpen.sort(longestIdle)) {
        if (excess <= 0) return;
        try { close(t.id); } catch (e) { console.error(`[tmuxifier] agent mail: closing ${t.id} for storage failed: ${e.message}`); }
        drop(t.id);
        excess -= 1;
      }
    };
    try { enforce(); } finally { filesGone(gone); }
  }

  // ---- the file catalogue ----
  // Every file entry of every message, in the order they were added (thread by thread, message by message).
  function* eachFile() {
    for (const t of Object.values(threadsById)) {
      for (const m of t.messages) if (m.files) for (const f of m.files) yield { t, m, f };
    }
  }

  // The entry for an id: the one with bytes, else a removed one. With `idTaken` wired (index.js) an id
  // names one entry; the preference matters only if two share it (see the header). The stored object,
  // never a copy.
  function entryOf(fileId) {
    if (typeof fileId !== 'string') return null;
    let removed = null;
    for (const hit of eachFile()) {
      if (hit.f.id !== fileId) continue;
      if (hit.f.removed === undefined) return hit;
      removed ??= hit;
    }
    return removed;
  }

  // Copies, newest message first (the clock, then the later one added); a message's files keep their order.
  function fileRows() {
    const groups = [];
    for (const t of Object.values(threadsById)) {
      for (const m of t.messages) if (m.files) groups.push({ t, m, seq: groups.length });
    }
    groups.sort((a, b) => b.m.at - a.m.at || b.seq - a.seq);
    return groups.flatMap(({ t, m }) => m.files.map((f) => ({
      threadId: t.id, messageId: m.id, at: m.at, from: m.from, state: m.state,
      starter: cleanParticipant(t.starter), peer: cleanParticipant(t.peer), file: copy(f),
    })));
  }

  function findFile(fileId) {
    const hit = entryOf(fileId);
    return hit ? { threadId: hit.t.id, messageId: hit.m.id, from: hit.m.from, state: hit.m.state, file: copy(hit.f) } : null;
  }

  // Records one fetch of a file, onto the entry its id names whether or not its bytes have been removed
  // since (the hub grants only a file with bytes, so a removed entry is reached only by a download
  // granted before the removal, which had the file open). An unknown id is nothing to record.
  function noteFetch(fileId, by) {
    const hit = entryOf(fileId);
    if (!hit) return;
    if (!isParticipant(by)) throw new Error('noteFetch: the fetching box and session are required');
    hit.f.fetches.push({ boxId: by.boxId, session: by.session, at: now() });
    if (hit.f.fetches.length > MAX_FETCHES_KEPT) hit.f.fetches.splice(0, hit.f.fetches.length - MAX_FETCHES_KEPT);
    hit.f.fetchCount += 1;
    schedule(hit.t.id);
  }

  function attachedBytes() {
    let total = 0;
    for (const { f } of eachFile()) if (f.removed === undefined) total += f.size;
    return total;
  }

  // Makes room for `bytes` more under `limit`. All or nothing: the removals are planned first, oldest
  // message first and never a file whose message is FILE_KEEP_MS old or less, and applied only when
  // they reach room. `removed` is the ids whose bytes the caller must now delete. A `bytes` that is not a
  // whole, non-negative number, or a `limit` that is not a whole number (NaN, undefined, a string, a
  // fraction, Infinity), is refused before anything is read: every comparison with such a value is false,
  // and a plan that is judged by `>` alone would then "reach room" by removing everything it may.
  function makeFileRoom(bytes, limit) {
    if (!Number.isSafeInteger(bytes) || bytes < 0 || !Number.isSafeInteger(limit)) return { ok: false, removed: [] };
    let attached = attachedBytes();
    if (attached + bytes <= limit) return { ok: true, removed: [] };
    if (bytes > limit) return { ok: false, removed: [] };
    const at = now();
    const candidates = [...eachFile()].filter(({ m, f }) => f.removed === undefined && at - m.at > FILE_KEEP_MS);
    candidates.sort((a, b) => a.m.at - b.m.at); // stable: ties keep the order they were added
    const plan = [];
    for (const c of candidates) {
      if (attached + bytes <= limit) break;
      plan.push(c);
      attached -= c.f.size;
    }
    if (!(attached + bytes <= limit)) return { ok: false, removed: [] };
    const touched = new Set();
    for (const { t, f } of plan) { f.removed = STORAGE_REASON; touched.add(t.id); }
    for (const id of touched) schedule(id);
    return { ok: true, removed: plan.map(({ f }) => f.id) };
  }

  // Boot, once the bytes on disk have been listed: an entry whose bytes are missing is marked, and the ids
  // on disk that no entry with bytes names (the caller deletes them) are returned. An entry already
  // removed protects nothing.
  function reconcileFiles(onDisk) {
    if (!Array.isArray(onDisk)) throw new Error('reconcileFiles: the ids on disk must be a list');
    const present = new Set(onDisk);
    const named = new Set();
    const touched = new Set();
    for (const { t, f } of eachFile()) {
      if (f.removed !== undefined) continue;
      if (present.has(f.id)) { named.add(f.id); continue; }
      f.removed = 'missing';
      touched.add(t.id);
    }
    for (const id of touched) schedule(id);
    return { orphans: [...present].filter((id) => !named.has(id)) };
  }

  // True when one more thread fits, pruning first when it would not.
  function hasRoom(close) {
    if (count() < MAX_THREADS) return true;
    prune(close ? { close, room: 1 } : { room: 1 });
    return count() < MAX_THREADS;
  }

  return {
    load, threads, thread, count, createThread, addMessage, addNote, setMessageState, closeThread, sideGone, addRefusal, refusals, prune, hasRoom, whenIdle,
    fileRows, findFile, noteFetch, attachedBytes, makeFileRoom, reconcileFiles,
  };
}
