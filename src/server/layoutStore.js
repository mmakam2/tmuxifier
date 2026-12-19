import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readJson, writeJson } from './jsonFile.js';
import { SESSION_NAME_RE } from './sshCommand.js';
import { sanitizeStageTree, leavesOf } from './stageTree.js';
import { parseWindowLayout, isWindowLayout } from './tmuxLayout.js';

// Saved stage layouts (data/layouts.json). A layout is a named snapshot of the browser's stage:
// a split tree whose leaves are slot keys (`p1`..`p4`), and for each slot the box and the tmux
// session it showed, the tmux window that was in front and tmux's arrangement string for that
// window's panes. It names no pane id and holds no secret. Pinned by test/layoutStore.test.js.
//
// The file is input like any other: one private function, `cleanRecord`, decides what a record
// is, and it runs on every write and on every read. A record that is not a layout is left out of
// what the store returns (the next write drops it from the file). A tree, a session name or a box
// id that fails its rule is never repaired: the record is refused. The one softer rule is the
// arrangement string: a pane whose string fails the rule (`tmuxLayout.js`), or whose window is
// unknown, keeps the pane and reads as `splits: null`.
//
// The store does not know which boxes exist: `box` only has to have the shape of an id, and the
// caller checks the box is in Tmuxifier before it calls `addLayout`. The arrangement string is
// quoted into a shell command by a later step, so it never goes into a response: the store's own
// reads return it (layoutActions.js builds the restore from it), and `publicLayout` swaps it for
// the parsed shape, the only form an HTTP response carries.
//
// A failure is `Object.assign(new Error(message), { status })`, so a route can answer with the
// status. Mutations queue behind one another, as in fleetScriptsStore.js; reads stay free.

export const MAX_LAYOUTS = 50;
export const MAX_LAYOUT_NAME = 48;

const MAX_BOX_NAME = 80;
const MAX_WINDOW_NAME = 64;
const MAX_WINDOW_INDEX = 999999;
const BOX_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const ID_RE = /^ly-[A-Za-z0-9-]{1,64}$/;
// C0 and C1 controls, plus the bidi embeddings, overrides and isolates: they reorder rendered text.
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;
const CONTROL_ALL_RE = new RegExp(CONTROL_RE.source, 'g');

const fail = (status, message) => Object.assign(new Error(message), { status });
const invalid = () => fail(400, 'invalid layout');

// A label shown beside a box or a window: control characters out, then cut to `max` without
// splitting a surrogate pair.
function cleanLabel(value, max) {
  if (typeof value !== 'string') throw invalid();
  let out = value.replace(CONTROL_ALL_RE, '').slice(0, max);
  const last = out.charCodeAt(out.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1);
  return out;
}

// The name as stored: trimmed, 1 to 48 characters, no control characters.
function cleanName(name) {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (!trimmed) throw fail(400, 'layout name is required');
  if (trimmed.length > MAX_LAYOUT_NAME) throw fail(400, `layout name must be at most ${MAX_LAYOUT_NAME} characters`);
  if (CONTROL_RE.test(trimmed)) throw fail(400, 'layout name has characters that cannot be used');
  return trimmed;
}

// Case-insensitive: two names that differ only in case are the same layout to the operator
// reading the list.
function assertNameFree(layouts, name, exceptId) {
  const key = name.toLowerCase();
  if (layouts.some((l) => l.id !== exceptId && l.name.toLowerCase() === key)) {
    throw fail(409, `a layout named "${name}" already exists`);
  }
}

// What a browser sends, and the part of a record the browser decides: the tree, the focused slot
// and, for each slot, the box and the session. `panes` must have exactly the tree's leaves as keys.
// A `focused` that is not a leaf becomes the first leaf. Throws 400 `invalid layout`.
export function normalizeStage(stage) {
  if (!stage || typeof stage !== 'object') throw invalid();
  const root = sanitizeStageTree(stage.root);
  if (root === null) throw invalid();
  const leaves = leavesOf(root);
  const given = stage.panes;
  if (!given || typeof given !== 'object' || Array.isArray(given)) throw invalid();
  if (Object.keys(given).length !== leaves.length) throw invalid();
  const panes = {};
  for (const slot of leaves) {
    const p = Object.hasOwn(given, slot) ? given[slot] : null;
    if (!p || typeof p !== 'object') throw invalid();
    if (typeof p.box !== 'string' || !BOX_ID_RE.test(p.box)) throw invalid();
    if (typeof p.session !== 'string' || !SESSION_NAME_RE.test(p.session)) throw invalid();
    panes[slot] = { box: p.box, session: p.session };
  }
  return { root, focused: leaves.includes(stage.focused) ? stage.focused : leaves[0], panes };
}

// `null` (no window known) or `{ index, name }`; anything else is not a window.
function cleanWindow(w) {
  if (w === null) return null;
  if (!w || typeof w !== 'object') throw invalid();
  if (!Number.isInteger(w.index) || w.index < 0 || w.index > MAX_WINDOW_INDEX) throw invalid();
  return { index: w.index, name: cleanLabel(w.name, MAX_WINDOW_NAME) };
}

// `null`, or `{ panes, layout }` for an arrangement that passes the rule. No window, no splits.
function cleanSplits(splits, window) {
  if (window === null || !splits || typeof splits !== 'object') return null;
  return isWindowLayout(splits.layout, splits.panes) ? { panes: splits.panes, layout: splits.layout } : null;
}

// A stamp is what `toISOString` wrote, exactly: it must read back to the same string. A create
// compares the stamp a browser holds with the record's `updatedAt` (layoutActions.js), so two
// spellings of one moment must not both pass.
export function isStamp(v) {
  if (typeof v !== 'string' || v.length > 40) return false;
  const t = Date.parse(v);
  return !Number.isNaN(t) && new Date(t).toISOString() === v;
}

// The one place a record is decided, for a record about to be written and for one just read.
// Returns a new object holding only the known keys, or null when `raw` is not a layout. Never
// throws.
function cleanRecord(raw) {
  try {
    if (!raw || typeof raw !== 'object') return null;
    if (typeof raw.id !== 'string' || !ID_RE.test(raw.id)) return null;
    if (!isStamp(raw.createdAt) || !isStamp(raw.updatedAt)) return null;
    const name = cleanName(raw.name);
    const stage = normalizeStage(raw);
    const panes = {};
    for (const slot of Object.keys(stage.panes)) {
      const p = raw.panes[slot];
      const window = cleanWindow(p.window);
      panes[slot] = {
        box: stage.panes[slot].box,
        boxName: cleanLabel(p.boxName, MAX_BOX_NAME),
        session: stage.panes[slot].session,
        window,
        splits: cleanSplits(p.splits, window),
      };
    }
    return { id: raw.id, name, createdAt: raw.createdAt, updatedAt: raw.updatedAt, root: stage.root, focused: stage.focused, panes };
  } catch {
    return null;
  }
}

// A record as an HTTP response carries it: each pane's `splits` is `{ panes, shape }`, the parsed
// arrangement a browser can draw, or null. The arrangement string itself is never in the result.
export function publicLayout(record) {
  const panes = {};
  for (const [slot, p] of Object.entries(record.panes)) {
    const shape = p.splits ? parseWindowLayout(p.splits.layout, p.splits.panes) : null;
    panes[slot] = { ...p, splits: shape === null ? null : { panes: p.splits.panes, shape } };
  }
  return { ...record, panes };
}

export function createLayoutStore({ dataDir }) {
  const file = path.join(dataDir, 'layouts.json');
  const valid = (v) => !!v && typeof v === 'object' && Array.isArray(v.layouts);

  async function readAll() {
    const raw = (await readJson(file, { fallback: { version: 1, layouts: [] }, validate: valid })).layouts;
    return raw.map(cleanRecord).filter((l) => l !== null);
  }
  async function writeAll(layouts) {
    // 0o600 like every other data/ file: a layout names the boxes and sessions of the fleet.
    await writeJson(file, { version: 1, layouts }, { mode: 0o600 });
  }

  // The checks `precheck` offers a caller that wants to refuse before it does any work, and
  // that `addLayout` and `updateLayout` make again inside the queue: a name is checked when one is
  // given (or required, for an add), then the cap when adding. Returns the trimmed name.
  function checkName(layouts, { name, exceptId, adding }) {
    let clean;
    if (name !== undefined || adding) {
      clean = cleanName(name);
      assertNameFree(layouts, clean, exceptId);
    }
    if (adding && layouts.length >= MAX_LAYOUTS) throw fail(409, `at most ${MAX_LAYOUTS} layouts`);
    return clean;
  }

  let queue = Promise.resolve();
  function serialize(op) {
    const run = queue.then(op, op);
    queue = run.then(() => {}, () => {});
    return run;
  }

  const byName = (a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase())
    || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

  return {
    async listLayouts() {
      return (await readAll()).sort(byName);
    },
    async getLayout(id) {
      if (typeof id !== 'string' || !id) return null;
      return (await readAll()).find((l) => l.id === id) || null;
    },
    async precheck({ name, exceptId, adding } = {}) {
      return checkName(await readAll(), { name, exceptId, adding });
    },
    // `panes` are captured panes: `{ box, boxName, session, window, splits }` for each slot.
    async addLayout(spec) {
      const { name, root, focused, panes } = spec || {};
      return serialize(async () => {
        const layouts = await readAll();
        const clean = checkName(layouts, { name, adding: true });
        const now = new Date().toISOString();
        const rec = cleanRecord({ id: `ly-${randomUUID()}`, name: clean, createdAt: now, updatedAt: now, root, focused, panes });
        if (!rec) throw invalid();
        layouts.push(rec);
        await writeAll(layouts);
        return rec;
      });
    },
    // Either key may be absent. `stage` is `{ root, focused, panes }` with captured panes and
    // replaces the whole stage. An update that changes nothing (no stage, and no name or the
    // stored one) answers the record as it is: no write, so its `updatedAt` is not moved and a
    // browser holding that stamp keeps a working create.
    async updateLayout(id, patch) {
      const { name, stage } = patch || {};
      return serialize(async () => {
        const layouts = await readAll();
        const index = layouts.findIndex((l) => l.id === id);
        if (index === -1) throw fail(404, 'layout not found');
        const clean = checkName(layouts, { name, exceptId: id });
        if (stage === undefined && (clean === undefined || clean === layouts[index].name)) return layouts[index];
        const next = { ...layouts[index], updatedAt: new Date().toISOString() };
        if (clean !== undefined) next.name = clean;
        if (stage !== undefined) {
          const s = stage && typeof stage === 'object' ? stage : {};
          Object.assign(next, { root: s.root, focused: s.focused, panes: s.panes });
        }
        const rec = cleanRecord(next);
        if (!rec) throw invalid();
        layouts[index] = rec;
        await writeAll(layouts);
        return rec;
      });
    },
    async removeLayout(id) {
      return serialize(async () => {
        const layouts = await readAll();
        const kept = layouts.filter((l) => l.id !== id);
        if (kept.length !== layouts.length) await writeAll(kept);
      });
    },
  };
}
