// The pure half of saved stage layouts: no DOM, no fetch, no clock. Each question is a function of
// values passed in, so the rules are unit-tested (test/layoutsView.test.js) and the manager and the
// stage wiring only gather the facts and act on the answer. Every string returned here is shown with
// `textContent`: names of boxes, sessions and windows come from the operator's boxes and are returned
// as they are, never trimmed, rewritten or built into markup.
//
//   draftOfStage  what a save sends: the stage's tree with slot keys for leaves, and each slot's box
//                 and session. The window and the splits are the server's to read, never sent.
//   stageMatches  whether a saved layout is the one on the stage now (the manager's ON STAGE mark):
//                 shape, boxes and sessions, never the dividers.
//   planSelect    which pane each saved slot takes when the layout is selected. It decides and does
//                 nothing: no box is touched, and no pane is created, resized, moved or killed here.
//   liveOf*       what a box shows now (its sessions, each one's windows and their pane counts), from
//                 a status answer or, for the Host Shell, from its pane places.
//   judgePane     one saved pane against that: whether the box has not answered, which window to put in
//                 front, and the notice of what is missing (its session, its window, some of its panes).
//   notice*       the words of a notice, in one place: the chip, the sentence and the key that creates it.
//   cardOf        the manager's card for a layout and previewOf the tree its preview draws.
//   agoText, unreadLine, droppedLine, noBoxLeftLine, layoutChangedLine   the remaining words: a
//                 stamp's age, the boxes a save could not read, the boxes a select found gone, a
//                 select with no box left, a key refused because its layout was rewritten since it
//                 was selected.
//   sameStage     whether two records of one layout hold the same stage (a rename's answer against
//                 the record the manager listed).
//   *Previous     the Previous stage: what a select or the logo replaced, as this tab keeps it
//                 (main.ts reads and writes it), read back as untrusted text; sameArrangement, over
//                 the sessions each pane shows (shownSessions), says whether it is the stage
//                 already, and previousMeta words its card.
//
// A slot is one of SLOTS and a stage pane is an instance id (`${box}#${ordinal}`, stageLayout.ts).
// The Host Shell is single-instance and keeps its own session, so its slot is always
// `__local__#1` on `local`, and a second Host Shell slot has nothing to take.
import type { Layout, LayoutCreateKind, LayoutDraft, LayoutPane, LayoutShape } from './layouts';
import type { PanePlace, Status } from './api';
import { isDuplicateSessionName } from './duplicateSession';
import { isSwitchableSession } from './paneHeader';
import { boxOfInstance, instanceId, isSplit, nextOrdinal, ordinalOfInstance, panesOf, restore, undockPane, type PaneNode } from './stageLayout';
import { LOCAL_BOX, LOCAL_SESSION } from './agentSwitcherList';

export const SLOTS = ['p1', 'p2', 'p3', 'p4'] as const;

/** The longest layout name the server stores (MAX_LAYOUT_NAME, layoutStore.js). */
export const LAYOUT_NAME_MAX = 48;

const mapLeaves = (node: PaneNode, fn: (leaf: string) => string): PaneNode =>
  isSplit(node) ? { ...node, children: node.children.map((c) => mapLeaves(c, fn)) } : fn(node);

/**
 * The stage as a save sends it: slots in reading order, the focused slot (the first when nothing
 * on the stage is focused), and each pane's box and session. Null for an empty stage, and for one
 * with more panes than there are slots, which no draft can name.
 */
export function draftOfStage(root: PaneNode | null, focusedId: string | null, sessionOf: (iid: string) => string): LayoutDraft | null {
  const iids = panesOf(root);
  if (root == null || iids.length === 0 || iids.length > SLOTS.length) return null;
  const slotOf = new Map(iids.map((iid, n) => [iid, SLOTS[n]]));
  const panes: LayoutDraft['panes'] = {};
  for (const iid of iids) {
    const box = boxOfInstance(iid);
    panes[slotOf.get(iid) as string] = { box, session: box === LOCAL_BOX ? LOCAL_SESSION : sessionOf(iid) };
  }
  return {
    root: mapLeaves(root, (iid) => slotOf.get(iid) as string),
    focused: (focusedId != null ? slotOf.get(focusedId) : undefined) ?? SLOTS[0],
    panes,
  };
}

/**
 * Whether the layout is the stage as it is: the same orientation and nesting, the same leaves in
 * the same order, and for each leaf the same box and the same session (the box alone for the Host
 * Shell). Divider positions and instance ordinals are not compared.
 */
export function stageMatches(layout: Pick<Layout, 'root' | 'panes'>, root: PaneNode | null, sessionOf: (iid: string) => string): boolean {
  if (root == null) return false;
  const same = (saved: PaneNode, live: PaneNode): boolean => {
    if (!isSplit(saved) || !isSplit(live)) {
      if (isSplit(saved) || isSplit(live)) return false;
      const pane = layout.panes[saved];
      if (!pane || pane.box !== boxOfInstance(live)) return false;
      return pane.box === LOCAL_BOX || pane.session === sessionOf(live);
    }
    return saved.orientation === live.orientation
      && saved.children.length === live.children.length
      && saved.children.every((c, n) => same(c, live.children[n]));
  };
  return same(layout.root, root);
}

export interface SelectInput {
  layout: Pick<Layout, 'root' | 'focused' | 'panes'>;
  /** Box ids that exist now, the Host Shell's among them. A slot whose box is not here is dropped. */
  knownBoxes: string[];
  /** Instance ids on the stage now. */
  docked: string[];
  /** Instance ids that are kept off the stage but still alive. */
  parked: string[];
  sessionOf(iid: string): string;
}

export interface SelectPlan {
  /** The layout's tree with pane ids for leaves; null when no box is left. */
  root: PaneNode | null;
  focusedId: string | null;
  /** By slot: the pane it takes, the session it shows, and whether that pane reconnects to it. */
  assign: Record<string, { iid: string; session: string; reset: boolean }>;
  /** Slots whose box is gone (or a second Host Shell slot), in reading order. */
  dropped: string[];
  /** Docked panes that leave the stage. */
  release: string[];
}

/**
 * Which pane each slot of a saved layout takes. Slots go in reading order and no pane is used
 * twice. Two passes, so a pane that is already on a wanted session is never taken by an earlier
 * slot that would reconnect it:
 *   1. every slot takes a pane of its box already on the wanted session (docked before parked,
 *      lowest ordinal first), with no reset; the Host Shell takes `__local__#1`;
 *   2. a slot still without one takes any other pane of its box not yet taken (docked before
 *      parked, lowest ordinal), which reconnects (`reset`); else a new pane, on the lowest ordinal
 *      no docked, parked or assigned pane of the box holds.
 */
export function planSelect(i: SelectInput): SelectPlan {
  const known = new Set(i.knownBoxes);
  const slots = panesOf(i.layout.root);
  const live = slots.filter((slot) => i.layout.panes[slot] != null && known.has(i.layout.panes[slot].box));
  const wantedBox = (slot: string) => i.layout.panes[slot].box;
  const wantedSession = (slot: string) => i.layout.panes[slot].session;

  // Docked panes first, then parked, each by ordinal: the order every pick below walks.
  const byOrdinal = (a: string, b: string) => ordinalOfInstance(a) - ordinalOfInstance(b);
  const ranked = [...i.docked].sort(byOrdinal).concat([...i.parked].sort(byOrdinal));
  const assign: SelectPlan['assign'] = {};
  const taken = new Set<string>();
  const give = (slot: string, iid: string, session: string, reset: boolean) => {
    assign[slot] = { iid, session, reset };
    taken.add(iid);
  };
  const pick = (slot: string, wanted: (iid: string) => boolean): string | undefined =>
    ranked.find((iid) => boxOfInstance(iid) === wantedBox(slot) && !taken.has(iid) && wanted(iid));

  for (const slot of live) {
    if (wantedBox(slot) === LOCAL_BOX) {
      const host = instanceId(LOCAL_BOX, 1);
      if (!taken.has(host)) give(slot, host, LOCAL_SESSION, false);
      continue;
    }
    const iid = pick(slot, (p) => i.sessionOf(p) === wantedSession(slot));
    if (iid !== undefined) give(slot, iid, wantedSession(slot), false);
  }
  for (const slot of live) {
    if (assign[slot] || wantedBox(slot) === LOCAL_BOX) continue;
    const iid = pick(slot, () => true);
    if (iid !== undefined) { give(slot, iid, wantedSession(slot), true); continue; }
    // Every docked and parked pane of the box is in `taken` by now (the pick above would have reused
    // it), so `taken` alone names the ordinals in use: docked, parked and assigned.
    const fresh = instanceId(wantedBox(slot), nextOrdinal(wantedBox(slot), [...taken]));
    give(slot, fresh, wantedSession(slot), false);
  }

  const dropped = slots.filter((slot) => !assign[slot]);
  let tree: PaneNode | null = i.layout.root;
  for (const slot of dropped) tree = undockPane(tree, slot);
  const root = tree == null ? null : mapLeaves(tree, (slot) => assign[slot].iid);
  const focusedId = root == null ? null : assign[i.layout.focused]?.iid ?? panesOf(root)[0] ?? null;
  const kept = new Set(Object.values(assign).map((a) => a.iid));
  return { root, focusedId, assign, dropped, release: i.docked.filter((iid) => !kept.has(iid)) };
}

/**
 * A worker's session name (`worker-<project>-<n>`). A copy of the server's `WORKER_SESSION_RE`
 * (agentWorkerRules.js), because the web bundle cannot import server code; the test compares the two.
 */
export const WORKER_SESSION_RE = /^worker-[a-z0-9][a-z0-9-]{0,23}-[1-9][0-9]{0,3}$/;

/** One window of a live session. `panes` is how many panes it has, null when that was not read. */
export interface LiveWindow { id: string; index: number; active: boolean; panes: number | null }
/** What a box shows now: its sessions, and the windows of each. */
export interface LiveBox { sessions: string[]; windowsOf(session: string): LiveWindow[] }

/**
 * A box's status as a live box; null when there is no answer, which is more than an unreachable
 * box. The server leaves `panes` out of a status whose listing it could not read (status.js
 * `tmuxState`) and a box with no sessions at all always carries `panes: []`, so a status with no
 * sessions and no `panes` is a torn read, not an empty box, and so is one with no session list.
 *
 * A short list of windows is no list: a session's windows are `[]` while fewer are listed than its
 * own `windows` count says (the probe cuts its listing at a row cap), so nothing is judged missing
 * from it. A session row with no usable count (absent, or NaN, which compares false) leaves its
 * list as it is.
 *
 * A window's pane count is the pane rows of its session and window id (a grouped session shares
 * window objects, so the id alone would count another session's panes). It is null while
 * `status.panes` is absent, which is a listing that could not be read and not a box with no panes,
 * and for a window with no row, which a complete listing never has.
 */
export function liveOfStatus(status: Status | undefined): LiveBox | null {
  if (!status?.reachable || !Array.isArray(status.sessions)) return null;
  const rows = status.sessions;
  const panes = status.panes;
  if (rows.length === 0 && !panes) return null;
  return {
    sessions: rows.map((s) => s.name),
    windowsOf: (session) => {
      const row = rows.find((s) => s.name === session);
      const listed = row?.windowList ?? [];
      if (row && listed.length < row.windows) return [];
      return listed.map((w) => ({
        id: w.id,
        index: w.index,
        active: w.active,
        panes: panes ? panes.filter((p) => p.session === session && p.windowId === w.id).length || null : null,
      }));
    },
  };
}

/**
 * The Host Shell as a live box, from the pane places of its box (agentJump.ts `panePlaces`): its one
 * session, `local`, and that session's windows grouped from the places. A window is in front when any
 * of its panes is visible. Null without a map.
 */
export function liveOfLocal(places: Record<string, PanePlace> | undefined): LiveBox | null {
  if (!places) return null;
  const byId = new Map<string, LiveWindow>();
  for (const p of Object.values(places)) {
    if (p?.session !== LOCAL_SESSION) continue;
    const w = byId.get(p.windowId);
    if (w) { w.active = w.active || p.visible; w.panes = (w.panes ?? 0) + 1; }
    else byId.set(p.windowId, { id: p.windowId, index: p.windowIndex, active: p.visible, panes: 1 });
  }
  const windows = [...byId.values()];
  return { sessions: [LOCAL_SESSION], windowsOf: (session) => (session === LOCAL_SESSION ? windows : []) };
}

/** What a saved pane finds missing on its box. */
export type Notice =
  | { kind: 'session'; session: string; on: string; worker: boolean }
  | { kind: 'window'; session: string; index: number; name: string }
  | { kind: 'splits'; live: number; saved: number };

/**
 * `pending`: the box has not answered, so nothing is judged yet. `select`: the id of the window to
 * put in front, null when none needs it. `notice`: what is missing, null when nothing is.
 */
export interface Verdict { pending: boolean; select: string | null; notice: Notice | null }

/**
 * One saved pane against what its box shows, in this order:
 *   1. no answer from the box: pending.
 *   2. the session is not live: nothing for the Host Shell, for the box's configured session or for a
 *      duplicate pane's own name (the terminal creates those); the session notice otherwise.
 *   3. no window was recorded: nothing more to judge.
 *   4. the session lists no windows: they were not read (a live session always has one), nothing.
 *   5. no live window has the saved number: the window notice.
 *   6. otherwise the window is selected unless it is in front, and the splits notice is raised when
 *      the saved window recorded a pane count, the live count is known and it is the smaller.
 * A window is found by its number, never its name or id: ids are the box's own and a name can repeat.
 */
export function judgePane(saved: LayoutPane, live: LiveBox | null, ctx: { configured: string; local: boolean }): Verdict {
  if (!live) return { pending: true, select: null, notice: null };
  const done = (select: string | null, notice: Notice | null): Verdict => ({ pending: false, select, notice });
  if (!live.sessions.includes(saved.session)) {
    if (ctx.local || saved.session === ctx.configured || isDuplicateSessionName(ctx.configured, saved.session)) return done(null, null);
    return done(null, { kind: 'session', session: saved.session, on: ctx.configured, worker: WORKER_SESSION_RE.test(saved.session) });
  }
  const win = saved.window;
  if (!win) return done(null, null);
  const windows = live.windowsOf(saved.session);
  if (windows.length === 0) return done(null, null);
  const found = windows.find((w) => w.index === win.index);
  if (!found) return done(null, { kind: 'window', session: saved.session, index: win.index, name: win.name });
  const had = saved.splits?.panes;
  const has = found.panes;
  const lost = had != null && has != null && has < had;
  return done(found.active ? null : found.id, lost ? { kind: 'splits', live: has, saved: had } : null);
}

/** A notice as a chip: a few words beside a pane's name. */
export function noticeChip(n: Notice): string {
  switch (n.kind) {
    case 'session': return `${n.session} gone`;
    case 'window': return `window ${n.index} gone`;
    case 'splits': return `${n.live} of ${n.saved} panes`;
  }
}

/** A notice as the sentence a pane shows. */
export function noticeSentence(n: Notice): string {
  switch (n.kind) {
    case 'session': return n.worker
      ? `${n.session} has ended. This pane is on ${n.on}.`
      : `${n.session} is not on this box. This pane is on ${n.on}.`;
    case 'window': return n.name === ''
      ? `Window ${n.index} is not in ${n.session}.`
      : `Window ${n.index} (${n.name}) is not in ${n.session}.`;
    case 'splits': return `This window had ${n.saved} panes. It has ${n.live} now.`;
  }
}

/** What the notice's key asks the box to create and the key's label; null for a worker's session,
 *  which only the worker starter makes and a layout never recreates. */
export function noticeKey(n: Notice): { what: LayoutCreateKind; label: string } | null {
  switch (n.kind) {
    case 'session': return n.worker ? null : { what: 'session', label: `Create ${n.session}` };
    case 'window': return { what: 'window', label: 'New window' };
    case 'splits': return { what: 'splits', label: 'Restore splits' };
  }
}

/** What the manager shows of one layout. `selectable` is false only when every box is gone. */
export interface CardModel { id: string; name: string; meta: string; goneBoxes: string[]; selectable: boolean }

const counted = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/**
 * A layout's card: its panes and boxes, how long ago it was saved, and the saved names of the boxes
 * that are no longer in Tmuxifier (each once, in reading order). The Host Shell is never gone. A
 * stamp that does not parse leaves the saved part out; `nowMs` is the caller's clock.
 */
export function cardOf(layout: Layout, boxes: { id: string; label: string }[], nowMs: number): CardModel {
  const known = new Set([LOCAL_BOX, ...boxes.map((b) => b.id)]);
  const placed = panesOf(layout.root).map((slot) => layout.panes[slot]).filter((p) => p != null);
  const used = new Set(placed.map((p) => p.box));
  const gone = new Map<string, string>();
  for (const p of placed) if (!known.has(p.box)) gone.set(p.box, p.boxName);
  const left = used.size - gone.size;
  const boxPart = gone.size === 0 ? counted(used.size, 'box', 'boxes')
    : left === 0 ? 'no box left'
    : `${counted(left, 'box', 'boxes')} left`;
  const thenMs = Date.parse(layout.updatedAt);
  const savedPart = Number.isFinite(thenMs) ? ` · saved ${agoText(thenMs, nowMs)}` : '';
  return {
    id: layout.id,
    name: layout.name,
    meta: `${counted(placed.length, 'pane', 'panes')} · ${boxPart}${savedPart}`,
    goneBoxes: [...gone.values()],
    selectable: left > 0,
  };
}

/** A layout's preview tree: splits with their ratios, and for each slot a cell. */
export type PreviewNode =
  | { kind: 'split'; orientation: 'row' | 'column'; ratios: number[]; children: PreviewNode[] }
  | { kind: 'cell'; slot: string; title: string; sub: string; gone: boolean; shape: LayoutShape | null };

/**
 * The tree a preview draws. A cell's `title` is the box's label today (`labelOf` answers null for a
 * box that is gone, which then shows its saved name), or `Host Shell`. Its `sub` says where the pane
 * was: `api › 2 logs`, `api › 2` for a window with no name, `api` with no window; the Host Shell has
 * one session, so its `sub` is the window alone (`1 zsh`), empty with no window. `shape` is the
 * recorded arrangement of the pane's window, null when none was recorded: nothing is drawn for it.
 * A slot the layout has no pane for is a cell that is gone, with no words, so one bad layout never
 * stops the manager's list from drawing (`cardOf` leaves such a slot out of its counts).
 */
export function previewOf(layout: Pick<Layout, 'root' | 'panes'>, labelOf: (boxId: string) => string | null): PreviewNode {
  const build = (node: PaneNode): PreviewNode => {
    if (isSplit(node)) return { kind: 'split', orientation: node.orientation, ratios: [...node.ratios], children: node.children.map(build) };
    const pane = layout.panes[node];
    if (!pane) return { kind: 'cell', slot: node, title: '', sub: '', gone: true, shape: null };
    const local = pane.box === LOCAL_BOX;
    const label = local ? null : labelOf(pane.box);
    const win = pane.window == null ? '' : pane.window.name === '' ? `${pane.window.index}` : `${pane.window.index} ${pane.window.name}`;
    return {
      kind: 'cell',
      slot: node,
      title: local ? 'Host Shell' : label ?? pane.boxName,
      sub: local ? win : win === '' ? pane.session : `${pane.session} › ${win}`,
      gone: !local && label == null,
      shape: pane.splits?.shape ?? null,
    };
  };
  return build(layout.root);
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** How long ago a stamp is, in the coarsest unit that is not zero; a stamp ahead of the clock is `just now`. */
export function agoText(thenMs: number, nowMs: number): string {
  const age = nowMs - thenMs;
  if (age < MINUTE) return 'just now';
  if (age < HOUR) return `${Math.floor(age / MINUTE)} min ago`;
  if (age < DAY) return `${Math.floor(age / HOUR)} h ago`;
  if (age < 2 * DAY) return 'yesterday';
  if (age < 14 * DAY) return `${Math.floor(age / DAY)} days ago`;
  if (age < 365 * DAY) return `${Math.floor(age / (7 * DAY))} weeks ago`;
  return 'over a year ago';
}

/** The save's note on the boxes it could not read: the caller names the boxes of the answer's `unread` slots. */
export function unreadLine(names: string[]): string {
  return names.length === 1
    ? `${names[0]} did not answer. Its window and splits were not recorded.`
    : `${names.join(', ')} did not answer. Their windows and splits were not recorded.`;
}

/** The select's note on the boxes a layout names that are no longer in Tmuxifier. */
export function droppedLine(layoutName: string, goneNames: string[], opened: number, total: number): string {
  const verb = goneNames.length === 1 ? 'is' : 'are';
  return `${layoutName}: ${goneNames.join(', ')} ${verb} no longer in Tmuxifier. ${opened} of ${total} panes opened.`;
}

/** A select that finds none of its boxes left in Tmuxifier: a layout's (its name) or the Previous
 *  stage card's (`Previous stage`). Nothing on the stage changes. */
export function noBoxLeftLine(name: string): string {
  return `${name}: none of its boxes is in Tmuxifier any more.`;
}

/** A notice's key refused with 409 `layout changed`: the layout was rewritten since this tab read
 *  it, so its notices are ended and nothing was created. */
export function layoutChangedLine(layoutName: string): string {
  return `${layoutName} was changed since it was selected. Select it again.`;
}

/** Whether `a` and `b` hold the same stage: the same tree (ratios included) and the same panes, every
 *  value compared, keys in any order. The name, the stamps and the focused slot are not compared. */
export function sameStage(a: Pick<Layout, 'root' | 'panes'>, b: Pick<Layout, 'root' | 'panes'>): boolean {
  const same = (x: unknown, y: unknown): boolean => {
    if (x === y) return true;
    if (typeof x !== 'object' || typeof y !== 'object' || x === null || y === null) return false;
    if (Array.isArray(x) !== Array.isArray(y)) return false;
    const kx = Object.keys(x);
    const ky = Object.keys(y);
    return kx.length === ky.length
      && kx.every((k) => Object.hasOwn(y, k) && same((x as Record<string, unknown>)[k], (y as Record<string, unknown>)[k]));
  };
  return same(a.root, b.root) && same(a.panes, b.panes);
}

/** The `sessionStorage` key of the Previous stage: one per browser tab, never sent to the server. */
export const PREVIOUS_STAGE_KEY = 'tmuxifier.previousStage';

/** The longest value a Previous stage may be stored as. A four-pane stage is under 2 KB; anything
 *  longer was not written by `encodePrevious` and is not parsed. */
export const PREVIOUS_STAGE_MAX = 8192;

/** A Previous stage as read back: the stage's tree of pane ids, its focus, each pane's session
 *  override, the name of the layout that replaced it (null for the logo), and `back: true` when it
 *  was replaced by going back to the Previous stage (absent otherwise). */
export interface PreviousStage { root: PaneNode; focusedId: string | null; sessions: Record<string, string>; before: string | null; back?: true }

/** What is kept: `payload` is what stageLayout's `serialize` wrote for the stage. `back` is a flag of
 *  its own, never a value of `before`, so no layout's name can pass for it. */
export function encodePrevious(payload: string, before: string | null, back = false): string {
  return JSON.stringify(back ? { stage: payload, before, back: true } : { stage: payload, before });
}

// The leaves of a tree as it was stored, before anything is pruned. The length bound keeps the
// walk shallow, and it runs inside decodePrevious's try.
function storedLeaves(node: unknown): number {
  if (typeof node === 'string') return 1;
  const children = (node as { children?: unknown } | null)?.children;
  return Array.isArray(children) ? children.reduce((n: number, c: unknown) => n + storedLeaves(c), 0) : 0;
}

/**
 * A Previous stage from what `sessionStorage` holds, which can be anything. Never throws: the whole
 * read is inside one try, and a value longer than PREVIOUS_STAGE_MAX is not parsed at all. Null for
 * nothing stored, for what is not what `encodePrevious` writes over a v3 stage, for more panes than
 * a stage holds (SLOTS, counted as stored), for a Host Shell pane other than `__local__#1`, and when
 * no box of it is left. The tree is pruned by `restore` (a box that is gone drops out, the focus
 * moves to a pane left), every leaf must be a pane id as the stage names one (`${box}#${n}`, each
 * once), and a session is kept only for a pane in the tree and only when it is a name the stage
 * takes as an override (`isSwitchableSession`, as the boot restore checks). `before` is shown as
 * text, cut to the layout name limit. `back` is there only when the stored value is exactly `true`.
 */
export function decodePrevious(raw: string | null, knownBoxes: string[]): PreviousStage | null {
  if (!raw || raw.length > PREVIOUS_STAGE_MAX) return null;
  try {
    const kept = JSON.parse(raw) as { stage?: unknown; before?: unknown; back?: unknown } | null;
    if (!kept || typeof kept !== 'object' || typeof kept.stage !== 'string') return null;
    const { stage: payload, before, back } = kept;
    if (before !== null && typeof before !== 'string') return null;
    const stage = JSON.parse(payload) as { v?: unknown; root?: unknown } | null;
    if (stage?.v !== 3 || storedLeaves(stage.root) > SLOTS.length) return null;
    const restored = restore(payload, knownBoxes);
    if (restored.root == null) return null;
    const leaves = panesOf(restored.root);
    if (new Set(leaves).size !== leaves.length) return null;
    if (leaves.some((iid) => iid !== instanceId(boxOfInstance(iid), ordinalOfInstance(iid)))) return null;
    if (leaves.some((iid) => boxOfInstance(iid) === LOCAL_BOX && iid !== instanceId(LOCAL_BOX, 1))) return null;
    const sessions: Record<string, string> = {};
    for (const [iid, name] of Object.entries(restored.sessions)) if (isSwitchableSession(name)) sessions[iid] = name;
    const prev: PreviousStage = { root: restored.root, focusedId: restored.focusedId, sessions, before: before === null ? null : before.slice(0, LAYOUT_NAME_MAX) };
    if (back === true) prev.back = true;
    return prev;
  } catch {
    return null;
  }
}

/**
 * The session each pane of a tree shows, for `sameArrangement`: its pick (`picks`, a pane's
 * override or what a select gives it), else its box's own session (`ownSessionOf`), and always
 * LOCAL_SESSION for the Host Shell. So a pane with no pick and a pane whose pick is its box's own
 * session compare as one. Picks of panes not in the tree are left out.
 */
export function shownSessions(root: PaneNode | null, picks: Record<string, string>, ownSessionOf: (box: string) => string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const iid of panesOf(root)) {
    const box = boxOfInstance(iid);
    out[iid] = box === LOCAL_BOX ? LOCAL_SESSION : Object.hasOwn(picks, iid) ? picks[iid] : ownSessionOf(box);
  }
  return out;
}

/**
 * Whether two arrangements are one: the same orientation and nesting, the same pane ids in the
 * same order, and the same session for each pane. Callers pass the sessions the panes show
 * (`shownSessions`), never raw overrides. Dividers are not compared, nor a session of a pane that
 * is not in the tree. An empty stage is no arrangement.
 */
export function sameArrangement(a: { root: PaneNode | null; sessions: Record<string, string> }, b: { root: PaneNode | null; sessions: Record<string, string> }): boolean {
  if (a.root == null || b.root == null) return false;
  const sessionOf = (rec: Record<string, string>, iid: string) => (Object.hasOwn(rec, iid) ? rec[iid] : undefined);
  const same = (x: PaneNode, y: PaneNode): boolean => {
    if (!isSplit(x) || !isSplit(y)) return x === y && sessionOf(a.sessions, x as string) === sessionOf(b.sessions, y as string);
    return x.orientation === y.orientation
      && x.children.length === y.children.length
      && x.children.every((c, n) => same(c, y.children[n]));
  };
  return same(a.root, b.root);
}

/** The Previous stage card's meta line: its panes, and what replaced it: going back to the Previous
 *  stage (`back`), the layout of that name, or the logo (`before` null). */
export function previousMeta(paneCount: number, before: string | null, back = false): string {
  const what = back ? 'going back' : before ?? 'the dashboard';
  return `${counted(paneCount, 'pane', 'panes')} · before ${what}`;
}
