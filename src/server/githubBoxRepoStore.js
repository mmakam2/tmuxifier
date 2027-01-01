import path from 'node:path';
import { readJson, writeJson } from './jsonFile.js';
import { normalizeBoxRepos } from './githubRules.js';

// data/github-box-repos.json: { version: 1, boxes: { <box id>: { repos, sshRewrite, cleanup } } }, 0o600.
// Which repos each box may reach. Repo names are plaintext by design: the file holds no secret.
// The list's shape and rules are githubRules.js's `normalizeBoxRepos`; this file only keeps them.
//
// `cleanup` is this store's own bookkeeping and is never read from a caller: it means "this box's
// list was emptied and the removal has not yet been confirmed on the box". So an emptied list
// stays as an entry until `cleaned`, and `cleanup` is true exactly when the list is empty.
//
// Loaded once, kept in memory, every mutation serialised on one promise chain. Box ids are
// user-controlled keys, so the in-memory map has no prototype.

const MAX_BOX_ID = 128;
const isBoxId = (id) => typeof id === 'string' && id.length > 0 && id.length <= MAX_BOX_ID;

const clone = (r) => ({ repos: r.repos.map((repo) => ({ ...repo })), sshRewrite: r.sshRewrite, cleanup: r.cleanup });

// A stored entry, held to the rules `set` writes by. Throws when it is not one.
function storedRecord(entry) {
  const { repos, sshRewrite } = normalizeBoxRepos(entry);
  const cleanup = entry.cleanup === undefined ? false : entry.cleanup;
  if (cleanup !== (repos.length === 0)) throw new Error('invalid cleanup flag');
  return { repos, sshRewrite, cleanup };
}

export function createGithubBoxRepoStore({ dataDir, log = console.error }) {
  const file = path.join(dataDir, 'github-box-repos.json');
  let boxes = null; // null-prototype map, loaded lazily
  let chain = Promise.resolve();

  async function load() {
    if (boxes) return boxes;
    const doc = await readJson(file, {
      fallback: { version: 1, boxes: {} },
      validate: (v) => v && typeof v === 'object' && v.boxes && typeof v.boxes === 'object' && !Array.isArray(v.boxes),
      onCorrupt: log,
    });
    const m = Object.create(null);
    for (const id of Object.keys(doc.boxes)) {
      // A file is not proof: an entry that no longer passes the rules is absent. Logged,
      // because the next write leaves it out of the file for good.
      try {
        if (!isBoxId(id)) throw new Error('invalid box id');
        m[id] = storedRecord(doc.boxes[id]);
      } catch (e) {
        log(`[tmuxifier] github repos: dropped the stored list of box ${JSON.stringify(id)}: ${e.message}`);
      }
    }
    // Two first calls can read at once; the map already adopted (and perhaps changed) wins.
    boxes ??= m;
    return boxes;
  }

  const snapshot = (m) => {
    const out = Object.create(null);
    for (const id of Object.keys(m)) out[id] = clone(m[id]);
    return out;
  };

  const persist = (m) => {
    const plain = {};
    for (const id of Object.keys(m)) Object.defineProperty(plain, id, { value: m[id], enumerable: true, writable: true, configurable: true });
    return writeJson(file, { version: 1, boxes: plain });
  };

  // Run `fn(working copy)` after every earlier mutation; persist and adopt the copy only if it
  // returns without throwing and changed something. A failed mutation leaves memory and file as
  // they were.
  function mutate(fn) {
    const run = chain.then(async () => {
      const current = await load();
      const working = snapshot(current);
      const result = fn(working);
      if (JSON.stringify(working) !== JSON.stringify(current)) {
        await persist(working);
        boxes = working;
      }
      return result;
    });
    chain = run.catch(() => {});
    return run;
  }

  return {
    async all() {
      return snapshot(await load());
    },
    async get(boxId) {
      const m = await load();
      return Object.hasOwn(m, boxId) ? clone(m[boxId]) : { repos: [], sshRewrite: true, cleanup: false };
    },
    // `normalizeBoxRepos` throws on a refused list, before anything is written.
    set(boxId, raw) {
      return mutate((m) => {
        if (!isBoxId(boxId)) throw new Error('invalid box id');
        const { repos, sshRewrite } = normalizeBoxRepos(raw);
        const empty = repos.length === 0;
        // Nothing was ever listed, so there is nothing to remove from the box.
        if (empty && !Object.hasOwn(m, boxId)) return { repos, sshRewrite, cleanup: false };
        m[boxId] = { repos, sshRewrite, cleanup: empty };
        return clone(m[boxId]);
      });
    },
    // The box confirmed the removal: only an emptied entry is dropped.
    async cleaned(boxId) {
      await mutate((m) => {
        if (m[boxId]?.repos.length === 0) delete m[boxId];
      });
    },
    async removeBox(boxId) {
      await mutate((m) => {
        delete m[boxId];
      });
    },
  };
}
