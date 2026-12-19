// Pure half of the jump to an agent pane (spec 2026-11-26 §7.3): a sidebar
// row names a box and a pane id; everything else the jump needs comes from that
// pane's own entry in the latest health sample, never from the row's text. The
// DOM half (main.ts jumpToAgent) docks the box on `session` and, unless the
// pane is already the focused one, selects its window and pane on the box.
// No DOM access: unit-tested in node.
import type { AgentEntry, PaneEntry, PanePlace, Sample } from './api';
import { LOCAL_BOX, LOCAL_SESSION } from './agentSwitcherList';

export interface JumpTarget { boxId: string; pane: string; session: string; windowId: string; focused: boolean }

// Every pane of a box by pane id, as a jump and its acknowledgement hold read
// them: the agent panes and the panes that run no agent (a sidebar row can be
// either, and a jump to a shell pane moves the window in front just the same).
// A pane id in both maps is the agent's. Null-prototype, own entries only.
export function panePlaces(agents: Record<string, AgentEntry> | undefined, panes: Record<string, PaneEntry> | undefined): Record<string, PanePlace> {
  const out: Record<string, PanePlace> = Object.create(null);
  for (const [pane, e] of Object.entries(panes ?? {})) if (e && typeof e === 'object') out[pane] = e;
  for (const [pane, e] of Object.entries(agents ?? {})) if (e && typeof e === 'object') out[pane] = e;
  return out;
}

// The jump target for `pane`, or null when the box's map has no such pane. The
// map is keyed by box output (pane ids), so the lookup is own-property only: an
// inherited name such as `constructor` is not a pane.
export function jumpTargetOf(boxId: string, agents: Record<string, PanePlace> | undefined, pane: string): JumpTarget | null {
  if (!agents || !Object.hasOwn(agents, pane)) return null;
  const e = agents[pane];
  if (!e || typeof e !== 'object' || typeof e.session !== 'string' || typeof e.windowId !== 'string') return null;
  return { boxId, pane, session: e.session, windowId: e.windowId, focused: e.focused === true };
}

// Only a pane that is already focused needs no select. A pane in the window in
// front still does: the select also moves tmux's pane focus onto it.
export function needsSelect(t: JumpTarget): boolean {
  return !t.focused;
}

// What the sidebar may list for a box. The Host Shell is one tmux session,
// `local`: its row, its window route and its acknowledgement all name that
// session alone, so an entry of any other host session would be a row that can
// neither be jumped to nor cleared. The server already narrows the __local__
// series this way; this is the client's own guard (the agent switcher keeps the
// same rule). A box keeps every entry. The result is null-prototype. The same
// rule narrows the panes that run no agent (`sample.panes`), which the sidebar
// lists beside the agents.
export function sidebarAgents<T extends { session: string }>(boxId: string, agents: Record<string, T> | undefined): Record<string, T> {
  if (boxId !== LOCAL_BOX) return agents ?? {};
  const out: Record<string, T> = Object.create(null);
  for (const [pane, e] of Object.entries(agents ?? {})) if (e?.session === LOCAL_SESSION) out[pane] = e;
  return out;
}

// The series as the sidebar counts it: the Host Shell's latest sample carries
// only sidebarAgents(), so the attention strip never counts an agent no row
// shows. Only the latest sample is replaced (it is the only one counted); the
// input is never mutated.
export function sidebarSeries(series: Record<string, Sample[]>): Record<string, Sample[]> {
  const local = Object.hasOwn(series, LOCAL_BOX) ? series[LOCAL_BOX] : undefined;
  if (!local?.length) return series;
  const last = local[local.length - 1];
  const narrowed: Sample = { ...last, agents: sidebarAgents(LOCAL_BOX, last.agents) };
  // The panes are what a name is counted over (agentState.ts), so they narrow too.
  if (last.panes) narrowed.panes = sidebarAgents(LOCAL_BOX, last.panes);
  return { ...series, [LOCAL_BOX]: [...local.slice(0, -1), narrowed] };
}

// The acknowledgement hold of a jump (spec 2026-11-26 §7.3 step 3: acknowledge
// "once fresh data shows the pane visible"). Docking a box repaints the stage,
// and a repaint acknowledges what the series in hand says is visible: during a
// jump that is the window being LEFT. So from before the dock nothing of the
// box is acknowledged, until the jump is covered by a series fetched after its
// select settled:
//  - a refused select moved nothing: the first such series covers it;
//  - a select that went through: the first such series in which the target
//    pane is visible, or no longer listed at all. A series fetched right after
//    the select can still describe the old window (the server records the new
//    one on its next probe), which is why "fetched after" alone is not enough;
//  - and never later than HOLD_MAX_MS after the select settled, so a pane the
//    operator has since moved away from cannot hold the box for good.
// A pane-header pick of a window in ANOTHER session holds the same way, with
// no target pane (beginWindow): it is covered by such a series in which no
// entry of that session outside the picked window is visible (the picked
// window is in front, or nothing of the session that could be acknowledged
// wrongly is), or that no longer lists the box. A select that is refused or
// fails before anything is docked moved nothing at all and is cancelled at
// once (cancel).
// Bringing back a saved stage layout is the third kind: it learns which window
// is in front only after the stage's panes are repainted and a check has run,
// so its hold begins before it knows (beginPending) and is given the window
// later (setWindow; a second call while the entry is unsettled replaces the
// first, and one on an unknown, settled or non-pending entry does nothing).
// Until it is settled or cancelled it holds the box with nothing to wait for,
// and HOLD_MAX_MS counts from a settle, so whoever calls beginPending must
// settle or cancel it. Settled with a window it is covered as a window pick is.
// Settled with none, it is covered by the first series fetched after the
// settle, whatever the select's answer was, and supersedes nothing: it names no
// window a series could show, so it cannot speak for an earlier jump's hold.
// Pinned by the pending-hold tests of test/agentJump.test.js (the window-less
// one by "supersedes nothing", a pending hold never released by another
// entry's cover by the "begun before" and "two sessions" tests).
// Each jump is its own entry, so a second jump to the same box never releases
// the first one's hold early, and the box is held while any entry remains.
// But a later jump supersedes the earlier ones (their targets are behind it
// now and may never be visible again): once every select of the box has
// settled, a series fetched after the last settle that covers the LATEST begun
// jump whose select went through releases every hold of the box. "Latest" is
// begin order, which is the order the selects were sent and so the order the
// box ran them; answers can arrive in any order. A refused select supersedes
// nothing, and nothing is superseded while a select is still out, since it may
// yet move the window. Until then an earlier jump is still released on its own
// cover, and the latest begun one is kept, since it is what speaks for them all
// (a box that ran two selects out of their send order waits for the cap). A
// pending entry is the exception to begin order: its select is sent once its
// window is learned, so a jump or a pick begun after it may have run before it.
// It is never superseded, and leaves only on its own cover or its own cap.
//
// fetchStarted() is called as a series fetch starts and returns its tick;
// applied(boxId, tick, agentsOf, nowMs) as its answer is applied (boxId null:
// a fleet-wide fetch). Pane maps are read with Object.hasOwn. `agentsOf` gives
// EVERY pane of the box (panePlaces: a jump to a pane that runs no agent is
// covered by that pane's own `visible`, and a window pick by what the panes of
// the session show, agent or not).
export const HOLD_MAX_MS = 60_000;

export interface SeenHold {
  begin(boxId: string, pane: string): number;
  beginWindow(boxId: string, session: string, windowId: string): number;
  beginPending(boxId: string): number;
  setWindow(boxId: string, jump: number, session: string, windowId: string): void;
  settle(boxId: string, jump: number, ok: boolean, nowMs: number): void;
  cancel(boxId: string, jump: number): void;
  fetchStarted(): number;
  applied(boxId: string | null, tick: number, agentsOf: (boxId: string) => Record<string, PanePlace> | undefined, nowMs: number): void;
  held(boxId: string): boolean;
}

type Cover = { pane: string } | { session: string; windowId: string };
// `cover` is null for a pending entry that has not been given its window.
interface HeldJump { cover: Cover | null; pending: boolean; settled: null | { clock: number; ok: boolean; at: number } }

export function createSeenHold(): SeenHold {
  let clock = 0;
  let nextJump = 0;
  // box -> jump id -> jump; ids grow, and a Map keeps insertion order, so the
  // last entry is the latest begun.
  const jumps = new Map<string, Map<number, HeldJump>>();
  // What the jump waits to see in front, once its select went through.
  const inFront = (c: Cover, agents: Record<string, PanePlace>): boolean => {
    if ('pane' in c) return !Object.hasOwn(agents, c.pane) || agents[c.pane]?.visible === true;
    for (const pane of Object.keys(agents)) {
      const e = agents[pane];
      if (e && e.session === c.session && e.windowId !== c.windowId && e.visible === true) return false;
    }
    return true;
  };
  const covered = (j: HeldJump, tick: number, agents: Record<string, PanePlace> | undefined, nowMs: number): boolean => {
    if (!j.settled || tick <= j.settled.clock) return false;
    if (!j.settled.ok || nowMs - j.settled.at >= HOLD_MAX_MS) return true;
    if (!agents || !j.cover) return true;
    return inFront(j.cover, agents);
  };
  const release = (boxId: string, tick: number, agents: Record<string, PanePlace> | undefined, nowMs: number) => {
    const mine = jumps.get(boxId);
    if (!mine) return;
    // The supersede rule: every select settled, this series fetched after the
    // last settle, and the latest begun jump that went through covered (none
    // went through: nothing moved, and the series covers them all). Two rules
    // keep a pending entry out of it: one still without a window has no cover
    // to be checked against, so it never counts as the jump that went through;
    // and no entry's cover releases a pending entry that is not covered itself,
    // since its select was sent when its window was learned, not in begin order.
    let allSettled = true;
    let pendingsCovered = true;
    let lastClock = 0;
    let latestOk: HeldJump | null = null;
    let latestId = 0;
    for (const [id, j] of mine) {
      latestId = id;
      if (j.pending && !covered(j, tick, agents, nowMs)) pendingsCovered = false;
      if (!j.settled) { allSettled = false; continue; }
      lastClock = Math.max(lastClock, j.settled.clock);
      if (j.settled.ok && j.cover) latestOk = j;
    }
    if (allSettled && pendingsCovered && tick > lastClock && (!latestOk || covered(latestOk, tick, agents, nowMs))) {
      jumps.delete(boxId);
      return;
    }
    // Otherwise each earlier jump on its own cover.
    for (const [id, j] of mine) if (id !== latestId && covered(j, tick, agents, nowMs)) mine.delete(id);
  };
  const add = (boxId: string, cover: Cover | null, pending = false): number => {
    const id = ++nextJump;
    const mine = jumps.get(boxId) ?? new Map<number, HeldJump>();
    mine.set(id, { cover, pending, settled: null });
    jumps.set(boxId, mine);
    return id;
  };
  return {
    begin: (boxId, pane) => add(boxId, { pane }),
    beginWindow: (boxId, session, windowId) => add(boxId, { session, windowId }),
    beginPending: (boxId) => add(boxId, null, true),
    setWindow(boxId, jump, session, windowId) {
      const j = jumps.get(boxId)?.get(jump);
      if (j && j.pending && !j.settled) j.cover = { session, windowId };
    },
    settle(boxId, jump, ok, nowMs) {
      const j = jumps.get(boxId)?.get(jump);
      if (j && !j.settled) j.settled = { clock, ok, at: nowMs };
    },
    cancel(boxId, jump) {
      const mine = jumps.get(boxId);
      if (!mine) return;
      mine.delete(jump);
      if (!mine.size) jumps.delete(boxId);
    },
    fetchStarted: () => ++clock,
    applied(boxId, tick, agentsOf, nowMs) {
      for (const id of boxId === null ? [...jumps.keys()] : [boxId]) release(id, tick, agentsOf(id), nowMs);
    },
    held: (boxId) => jumps.has(boxId),
  };
}
