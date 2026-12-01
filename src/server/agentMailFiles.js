import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { validUploadName } from './uploads.js';
import { FILE_ID_RE, FILE_TYPES, mintMailId } from './agentMailStore.js';

// data/agent-mail/files/: the bytes of the files agents attach to mail, one file per id
// (`f-xxxxxxxx`, 0o600, folder 0o700), plus the short-lived "staged" uploads that precede a send.
// It knows nothing of threads, messages or HTTP: the listener streams a body in, the hub asks what
// is staged and takes it, and whoever owns the catalogue (the mail store) remembers what a file
// is called. The sender's name is metadata only and never part of a path; a path is built from a
// file id and nothing else (`pathOf` throws for anything that is not one).
//
// A new id is never one that is staged, still arriving or on disk, nor one `idTaken(id)` names: the
// owner of the catalogue passes "a message still names it", because a file whose bytes were removed
// for space keeps its id in its message's entry, and that id must not come back for another file.
//
// Staging (design 5.2, 5.3). An upload belongs to the `{ boxId, session }` that made it and to no
// message yet. Staged files live in memory only (the bytes are on disk): at most
// STAGE_MAX_PER_SESSION per owner, STAGE_BUDGET_BYTES across all owners, in-flight uploads
// included, and STAGE_TTL_MS on the OWNER's clock: each upload that completes restarts it for every
// file that owner still has staged, so a message's files expire together, STAGE_TTL_MS after its
// last upload finished (one at a time, a slow link would lose the first file of a message while
// its last was still arriving). A refused or failed upload restarts nothing, and no other owner's
// file is touched. It is scratch space, so a sixth staged file of one owner deletes that owner's
// oldest (the first uploaded) instead of refusing: a `tmx` run that stopped half-way never blocks
// the next try. That happens when the new file is complete, so a refused or failed upload costs the
// owner nothing and two that land together still leave it at five.
//
// The verdict, in this order: name, empty, over the per-file limit, staging budget, free disk (the
// filesystem must keep DISK_FLOOR_BYTES after the file). `stage` (what the hub calls for an upload)
// runs it before it reads a byte and never touches the stream when it refuses; `check` is that
// verdict alone, exported for its tests (nothing in the server calls it). `stage` then reserves the
// declared size, streams to `<id>.tmp` through a counting, hashing transform and renames to `<id>`
// only when exactly that many bytes arrived and the stream ended cleanly; anything else deletes the
// temp file, releases the reservation and answers `file-incomplete`. Over-long bodies cut the
// source off as soon as they pass the declared size.
//
// Expired staged files are deleted lazily, at the start of `check`, `stage`, `peek` and `take`.
// `peek` and `take` are synchronous, so the expiry unlink is too. `take` is how a send adopts its
// files: it forgets the staging and leaves the bytes, which from then on belong to a message
// (`remove` deletes them). `discard` deletes only what the named owner still has staged, so it can
// never touch the bytes of an attached file. `init` runs once at boot: it makes the folder, deletes
// every `*.tmp` an earlier run left, and lists the file ids on disk so the owner of the catalogue
// can delete the ones no message names. Nothing else in the folder is touched.
//
// Type is a label for people and agents, never a decision: a magic-byte check of the first
// SNIFF_BYTES, never the sender's claim. The host does not run, parse or render a file.

export const MAX_FILES_PER_MESSAGE = 5;
export const STAGE_TTL_MS = 10 * 60 * 1000;
export const STAGE_MAX_PER_SESSION = 5;
export const STAGE_BUDGET_BYTES = 250 * 1024 * 1024;
export const DISK_FLOOR_BYTES = 1024 ** 3;
export const SNIFF_BYTES = 8192;

// The one file name rule (design 5.5): the terminal-upload rule, validated and never rewritten.
export const isFileName = validUploadName;

const startsWith = (head, sig, at = 0) => head.length >= at + sig.length && sig.every((b, i) => head[at + i] === b);
const ascii = (s) => [...s].map((c) => c.charCodeAt(0));
const MAGIC = [
  ['image/png', (h) => startsWith(h, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
  ['image/jpeg', (h) => startsWith(h, [0xff, 0xd8, 0xff])],
  ['image/gif', (h) => startsWith(h, ascii('GIF87a')) || startsWith(h, ascii('GIF89a'))],
  ['image/webp', (h) => startsWith(h, ascii('RIFF')) && startsWith(h, ascii('WEBP'), 8)],
  ['pdf', (h) => startsWith(h, ascii('%PDF-'))],
  ['gzip', (h) => startsWith(h, [0x1f, 0x8b])],
  ['zip', (h) => startsWith(h, [0x50, 0x4b, 0x03, 0x04])],
];
for (const [type] of MAGIC) if (!FILE_TYPES.includes(type)) throw new Error(`agentMailFiles: ${type} is not a file type of the mail store`);

// UTF-8 with no NUL. `stream: true` lets a multi-byte character cut off at the end of the head
// through: the head is only the start of a longer file.
function isText(head) {
  if (head.includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(head, { stream: true });
    return true;
  } catch {
    return false;
  }
}

export function sniffType(head) {
  for (const [type, matches] of MAGIC) if (matches(head)) return type;
  return isText(head) ? 'text' : 'binary';
}

const refuse = (code) => ({ ok: false, code });
const sameOwner = (a, b) => a.boxId === b?.boxId && a.session === b?.session;

async function unlinkQuiet(file) {
  try {
    await fsp.unlink(file);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
}

export function createAgentMailFiles({ dataDir, maxFileBytes, now = Date.now, randomBytes = crypto.randomBytes, freeBytes, idTaken = () => false } = {}) {
  if (typeof dataDir !== 'string' || dataDir === '') throw new Error('createAgentMailFiles: dataDir is required');
  // A NaN or missing limit would make `size > maxFileBytes` false for every size: no limit at all.
  if (!Number.isSafeInteger(maxFileBytes) || maxFileBytes <= 0) throw new Error('createAgentMailFiles: maxFileBytes must be a positive whole number');
  const dir = path.join(dataDir, 'agent-mail', 'files');
  const freeOf = freeBytes ?? (async () => {
    const st = await fsp.statfs(dir);
    return Number(st.bavail) * Number(st.bsize);
  });

  const staged = new Map(); // file id -> { owner: { boxId, session }, file: { id, name, size, type, sha256 }, at }; oldest first
  const inflight = new Set(); // ids of uploads still arriving
  let reserved = 0; // declared bytes of the uploads still arriving

  function pathOf(id) {
    if (typeof id !== 'string' || !FILE_ID_RE.test(id)) throw new Error('pathOf: not a file id');
    return path.join(dir, id);
  }

  function stagedBytes() {
    let n = reserved;
    for (const e of staged.values()) n += e.file.size;
    return n;
  }

  function expire() {
    const at = now();
    for (const [id, e] of staged) {
      if (at - e.at <= STAGE_TTL_MS) continue;
      staged.delete(id);
      try {
        fs.unlinkSync(pathOf(id));
      } catch (err) {
        if (err.code !== 'ENOENT') console.error(`[tmuxifier] agent mail: could not delete expired ${id}: ${err.message}`);
      }
    }
  }

  async function verdict({ name, size }) {
    if (!isFileName(name)) return refuse('file-bad-name');
    // Not a positive whole number (NaN, a fraction, a negative): nothing a real body could match.
    if (!Number.isSafeInteger(size) || size <= 0) return refuse('file-empty');
    if (size > maxFileBytes) return refuse('file-too-large');
    if (stagedBytes() + size > STAGE_BUDGET_BYTES) return refuse('stage-busy');
    if ((await freeOf()) - size < DISK_FLOOR_BYTES) return refuse('disk-low');
    return { ok: true };
  }

  async function check(spec) {
    expire();
    return verdict(spec);
  }

  // Streams `readable` into <id>.tmp and renames it to <id> when exactly `size` bytes arrived.
  // Throws, with the temp file gone, for anything else.
  async function writeBytes(id, size, readable) {
    const final = pathOf(id);
    const tmp = `${final}.tmp`;
    const hash = crypto.createHash('sha256');
    const head = [];
    let headLen = 0;
    let count = 0;
    const meter = new Transform({
      transform(chunk, _encoding, cb) {
        count += chunk.length;
        if (count > size) { cb(new Error('more bytes than declared')); return; } // pipeline then destroys the source
        hash.update(chunk);
        if (headLen < SNIFF_BYTES) {
          const part = chunk.subarray(0, SNIFF_BYTES - headLen);
          head.push(part);
          headLen += part.length;
        }
        cb(null, chunk);
      },
    });
    // `flush` fsyncs on close, as jsonFile.js does, so the rename below cannot outrun the data.
    const out = fs.createWriteStream(tmp, { flags: 'wx', mode: 0o600, flush: true });
    try {
      await pipeline(readable, meter, out);
      if (count !== size) throw new Error('fewer bytes than declared');
      await fsp.rename(tmp, final);
    } catch (e) {
      await unlinkQuiet(tmp); // pipeline has closed all three streams by now, so nothing reopens it
      throw e;
    }
    return { sha256: hash.digest('hex'), type: sniffType(Buffer.concat(head)) };
  }

  async function stage({ boxId, session, name, size }, readable) {
    expire();
    const v = await verdict({ name, size });
    if (!v.ok) return v;
    // The verdict awaited the disk: another upload may have reserved its share meanwhile.
    if (stagedBytes() + size > STAGE_BUDGET_BYTES) return refuse('stage-busy');

    const id = mintMailId('f', (x) => staged.has(x) || inflight.has(x) || fs.existsSync(pathOf(x)) || idTaken(x), randomBytes);
    inflight.add(id);
    reserved += size;
    const evicted = [];
    let result;
    try {
      const { sha256, type } = await writeBytes(id, size, readable);
      const owner = { boxId, session };
      const file = { id, name, size, type, sha256 };
      const mine = [...staged].filter(([, e]) => sameOwner(e.owner, owner)).map(([key]) => key);
      while (mine.length >= STAGE_MAX_PER_SESSION) {
        const oldest = mine.shift();
        staged.delete(oldest);
        evicted.push(oldest);
      }
      // The owner's clock: what it already has staged lives as long as this new file (header).
      const at = now();
      for (const key of mine) staged.get(key).at = at;
      staged.set(id, { owner, file, at });
      result = { ok: true, file: { ...file } };
    } catch {
      result = refuse('file-incomplete');
    } finally {
      inflight.delete(id);
      reserved -= size;
    }
    await Promise.all(evicted.map((old) => unlinkQuiet(pathOf(old))));
    return result;
  }

  // True when every id is staged by `owner`, none twice, and there are 1..MAX_FILES_PER_MESSAGE of them.
  function holds(owner, ids) {
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_FILES_PER_MESSAGE) return false;
    if (new Set(ids).size !== ids.length) return false;
    return ids.every((id) => { const e = staged.get(id); return e !== undefined && sameOwner(e.owner, owner); });
  }

  function peek(owner, ids) {
    expire();
    return holds(owner, ids);
  }

  function take(owner, ids) {
    expire();
    if (!holds(owner, ids)) return null;
    return ids.map((id) => {
      const { file } = staged.get(id);
      staged.delete(id);
      return { ...file };
    });
  }

  async function discard(owner, ids) {
    const mine = new Set((Array.isArray(ids) ? ids : []).filter((id) => { const e = staged.get(id); return e !== undefined && sameOwner(e.owner, owner); }));
    for (const id of mine) staged.delete(id);
    await Promise.all([...mine].map((id) => unlinkQuiet(pathOf(id))));
  }

  async function remove(ids) {
    for (const id of Array.isArray(ids) ? ids : []) {
      if (typeof id !== 'string' || !FILE_ID_RE.test(id)) continue;
      staged.delete(id); // a staged file that is removed is no longer staged
      await unlinkQuiet(pathOf(id));
    }
  }

  async function init() {
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    await fsp.chmod(dir, 0o700);
    const ids = [];
    for (const ent of await fsp.readdir(dir, { withFileTypes: true })) {
      if (ent.isDirectory()) continue;
      if (ent.name.endsWith('.tmp')) await unlinkQuiet(path.join(dir, ent.name));
      else if (ent.isFile() && FILE_ID_RE.test(ent.name)) ids.push(ent.name);
    }
    return ids.sort();
  }

  return { init, check, stage, peek, take, discard, remove, pathOf, stagedBytes };
}
