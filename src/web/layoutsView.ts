// The pure half of saved stage layouts: no DOM, no fetch, no clock. Three questions, each a function
// of values passed in, so the rules are unit-tested (test/layoutsView.test.js) and the manager and
// the stage wiring only gather the facts and act on the answer.
//
//   draftOfStage  what a save sends: the stage's tree with slot keys for leaves, and each slot's box
//                 and session. The window and the splits are the server's to read, never sent.
//   stageMatches  whether a saved layout is the one on the stage now (the manager's ON STAGE mark):
//                 shape, boxes and sessions, never the dividers.
//   planSelect    which pane each saved slot takes when the layout is selected. It decides and does
//                 nothing: no box is touched, and no pane is created, resized, moved or killed here.
//
// A slot is one of SLOTS and a stage pane is an instance id (`${box}#${ordinal}`, stageLayout.ts).
// The Host Shell is single-instance and keeps its own session, so its slot is always
// `__local__#1` on `local`, and a second Host Shell slot has nothing to take.
import type { LayoutDraft, Layout } from './layouts';
import { boxOfInstance, instanceId, isSplit, nextOrdinal, ordinalOfInstance, panesOf, undockPane, type PaneNode } from './stageLayout';
import { LOCAL_BOX, LOCAL_SESSION } from './agentSwitcherList';

export const SLOTS = ['p1', 'p2', 'p3', 'p4'] as const;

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
