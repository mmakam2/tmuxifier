// Pure helpers for the four-state agent model (working / blocked / done /
// idle). The server ships `agents: { [paneId]: AgentEntry }` on every health
// sample: the unit of agent state is the tmux PANE, not the session. Every
// client surface (sidebar rows, pane chip, picker rows, standby board, agent
// switcher) folds that map through here so they cannot disagree about
// precedence or about what a row is called. No DOM access: this half is
// unit-tested in node.
//
// Naming rule (one definition per runtime, pinned equal by test/agentNaming.test.js
// and the MCP server's copy): a row is named for its window,
// `<windowIndex>:<windowName>` (`window` when the name is empty); `.<paneIndex>` is
// appended only when the box has more than one PANE in that session and window;
// `<session> › ` is prefixed only when the box's panes span more than one
// session. Every pane counts: an agent entry with or without a state, and a pane
// that runs no agent (`sample.panes`), since the sidebar lists those too and a
// pane has one name on every surface. Rows are ordered by session (plain string
// compare), window index, pane index. Counting them all keeps a name from
// changing when a neighbouring pane's marker appears or goes, or when a pane
// starts or stops running an agent. A sample with no `panes` (an older server)
// counts its agent entries alone. An event's place is `<session> › <window>`,
// plus `.<paneIndex>` when the server sent one.
import type { AgentState, AgentCause, AgentEntry, AgentKind, PaneEntry, Sample } from './api';

// The single precedence list, worst (most attention-demanding) first. A box
// with one blocked and one working session reads blocked.
export const AGENT_LABEL: Record<AgentKind, string> = { claude: 'Claude', opencode: 'OpenCode', codex: 'Codex', pi: 'pi', agy: 'Antigravity' };
export const AGENT_PRECEDENCE: AgentState[] = ['blocked', 'done', 'working', 'idle'];

const rank = (s: AgentState): number => AGENT_PRECEDENCE.indexOf(s);

// Only the NEWEST sample counts: an older sample's agents are history.
export function latestAgents(samples: Sample[] | undefined): Record<string, AgentEntry> {
  const last = samples && samples.length ? samples[samples.length - 1] : undefined;
  return last?.agents ?? {};
}

// The panes of the newest sample that run no agent (`sample.panes`).
export function latestPanes(samples: Sample[] | undefined): Record<string, PaneEntry> {
  const last = samples && samples.length ? samples[samples.length - 1] : undefined;
  return last?.panes ?? {};
}

export function agentChipText(state: AgentState, cause?: AgentCause): string {
  return state === 'blocked' && cause ? `blocked · ${cause}` : state;
}

// Agent panes per state across every series (boxes and the Host Shell).
export function agentCounts(series: Record<string, Sample[]>): Record<AgentState, number> {
  const out: Record<AgentState, number> = { blocked: 0, done: 0, working: 0, idle: 0 };
  for (const samples of Object.values(series)) {
    for (const e of Object.values(latestAgents(samples))) if (e?.state) out[e.state]++;
  }
  return out;
}

// The attention strip's filter is a SET of states, held as a list in
// precedence order (so two equal selections compare and print the same). An
// empty list is "no filter". A box passes when ANY of its agent panes is in
// ANY selected state: the per-pane basis agentCounts() uses, so a segment
// reading "1 working" always finds the box holding that pane.
export function toggleAgentFilter(filter: readonly AgentState[], state: AgentState): AgentState[] {
  const on = !filter.includes(state);
  return AGENT_PRECEDENCE.filter((st) => (st === state ? on : filter.includes(st)));
}

// A selected state whose segment is gone has no control left to clear it.
export function pruneAgentFilter(filter: readonly AgentState[], present: readonly AgentState[]): AgentState[] {
  return filter.filter((st) => present.includes(st));
}

export function agentFilterMatches(filter: readonly AgentState[], agents: Record<string, AgentEntry | undefined>): boolean {
  if (!filter.length) return true;
  return Object.values(agents).some((e) => !!e?.state && filter.includes(e.state));
}

export function agentFilterEmptyText(filter: readonly AgentState[]): string {
  const words = filter.map((st) => (st === 'blocked' ? 'waiting on you' : st));
  const last = words.pop();
  return `No boxes are ${words.length ? `${words.join(', ')} or ${last}` : last}`;
}

export interface AgentCard { boxId: string; label: string; pane: string; session: string; windowId: string; name: string; suffix?: string; state: AgentState; cause?: AgentCause; ts: number }

const LOCAL_SERIES_KEY = '__local__';

// One card per stateful agent pane, grouped by state, newest first in a column.
// `name` is the pane's row name, so the board and the sidebar agree.
// Series for boxes that no longer exist are skipped.
export function agentCards(boxes: { id: string; label: string }[], series: Record<string, Sample[]>): Record<AgentState, AgentCard[]> {
  const out: Record<AgentState, AgentCard[]> = { blocked: [], done: [], working: [], idle: [] };
  const labels = new Map(boxes.map((b) => [b.id, b.label]));
  for (const [boxId, samples] of Object.entries(series)) {
    const label = boxId === LOCAL_SERIES_KEY ? 'Host Shell' : labels.get(boxId);
    if (label === undefined) continue;
    for (const r of agentRows(latestAgents(samples), latestPanes(samples))) {
      const card: AgentCard = { boxId, label, pane: r.pane, session: r.session, windowId: r.windowId, name: r.name, state: r.state, ts: r.ts };
      if (r.suffix) card.suffix = r.suffix;
      if (r.cause) card.cause = r.cause;
      out[r.state].push(card);
    }
  }
  for (const col of Object.values(out)) col.sort((a, b) => b.ts - a.ts);
  return out;
}

// One row of a box's agent list: a pane with a state, named by the rule in this
// file's header. `suffix` is the `.<paneIndex>` the name ends with, present only
// when the name has one, so a renderer can keep it whole while the window name
// is cut (paintAgentName in dom.ts).
export interface AgentRow {
  pane: string; session: string; windowId: string; name: string; suffix?: string;
  state: AgentState; cause?: AgentCause; agent: AgentKind; ts: number;
  visible: boolean; focused: boolean;
}

// One row of a box's PANE list (the sidebar): every pane, named by the same
// rule. An agent pane carries `agent`, and `state`/`cause` when it has a marker;
// a pane that runs no agent carries `cmd`, its foreground command, instead.
export interface PaneRow {
  pane: string; session: string; windowId: string; name: string; suffix?: string;
  state?: AgentState; cause?: AgentCause; agent?: AgentKind; cmd?: string; ts: number;
  visible: boolean; focused: boolean;
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

// Every pane of the box, named and ordered: the one place the rule runs. Both
// maps are keyed by box output, so they are read own-property only; null and
// non-object entries drop, and a pane id in both maps is the agent's.
function namedPanes(agents: Record<string, AgentEntry> | undefined, panes: Record<string, PaneEntry> | undefined): PaneRow[] {
  const entries: { pane: string; e: AgentEntry | PaneEntry; agent: boolean }[] = [];
  const perWindow = new Map<string, Map<string, number>>();
  const taken = new Set<string>();
  const add = (pane: string, e: AgentEntry | PaneEntry | null | undefined, agent: boolean) => {
    if (!e || typeof e !== 'object' || taken.has(pane)) return;
    taken.add(pane);
    entries.push({ pane, e, agent });
    const windows = perWindow.get(e.session) ?? new Map<string, number>();
    windows.set(e.windowId, (windows.get(e.windowId) ?? 0) + 1);
    perWindow.set(e.session, windows);
  };
  for (const [pane, e] of Object.entries(agents ?? {})) add(pane, e, true);
  for (const [pane, e] of Object.entries(panes ?? {})) add(pane, e, false);
  const acrossSessions = perWindow.size > 1;
  entries.sort((a, b) => cmp(a.e.session, b.e.session) || a.e.windowIndex - b.e.windowIndex || a.e.paneIndex - b.e.paneIndex);
  return entries.map(({ pane, e, agent }) => {
    let name = `${e.windowIndex}:${e.windowName || 'window'}`;
    const suffix = (perWindow.get(e.session)?.get(e.windowId) ?? 0) > 1 ? `.${e.paneIndex}` : '';
    name += suffix;
    if (acrossSessions) name = `${e.session} › ${name}`;
    const row: PaneRow = { pane, session: e.session, windowId: e.windowId, name, ts: 0, visible: e.visible, focused: e.focused };
    if (suffix) row.suffix = suffix;
    if (agent) {
      const a = e as AgentEntry;
      row.agent = a.agent;
      row.ts = a.ts ?? 0;
      if (a.state) row.state = a.state;
      if (a.cause) row.cause = a.cause;
    } else {
      const cmd = (e as PaneEntry).cmd;
      if (typeof cmd === 'string' && cmd) row.cmd = cmd;
    }
    return row;
  });
}

// The box's pane rows: every pane, agent or not, with or without a state.
export function paneRows(agents: Record<string, AgentEntry> | undefined, panes: Record<string, PaneEntry> | undefined): PaneRow[] {
  return namedPanes(agents, panes);
}

// What a pane row shows where a stateful agent row shows its chip: the agent
// kind of an agent pane that has no marker yet, else the pane's command.
export function paneRowTag(r: PaneRow): string {
  return r.agent ?? r.cmd ?? '';
}

// The box's agent rows: named, ordered, stateful only. The naming counts every
// pane (`panes` too: a shell beside the agent shares its window), the rows are
// only the agent entries that have a state.
export function agentRows(agents: Record<string, AgentEntry> | undefined, panes?: Record<string, PaneEntry>): AgentRow[] {
  const rows: AgentRow[] = [];
  for (const r of namedPanes(agents, panes)) {
    if (!r.agent || !r.state) continue;
    const row: AgentRow = { pane: r.pane, session: r.session, windowId: r.windowId, name: r.name, state: r.state, agent: r.agent, ts: r.ts, visible: r.visible, focused: r.focused };
    if (r.suffix) row.suffix = r.suffix;
    if (r.cause) row.cause = r.cause;
    rows.push(row);
  }
  return rows;
}

// The worst state among `entries` (precedence above), the cause that goes with
// it, and how many of them have a state at all; null when none has one. Takes any
// iterable, so `Object.values(agents)` and `sessionAgents(...)` both fit.
export function worstOf(entries: Iterable<{ state?: AgentState; cause?: AgentCause }>): { state: AgentState; cause?: AgentCause; count: number } | null {
  let worst: { state: AgentState; cause?: AgentCause } | null = null;
  let count = 0;
  for (const e of entries) {
    if (!e?.state) continue;
    count++;
    if (!worst || rank(e.state) < rank(worst.state)) worst = e.cause ? { state: e.state, cause: e.cause } : { state: e.state };
  }
  return worst ? { ...worst, count } : null;
}

// Entries of one session (stateless ones too: the caller decides what counts),
// in window and pane order.
export function sessionAgents(agents: Record<string, AgentEntry> | undefined, session: string): AgentEntry[] {
  return Object.values(agents ?? {})
    .filter((e) => e?.session === session)
    .sort((a, b) => a.windowIndex - b.windowIndex || a.paneIndex - b.paneIndex);
}

// Entries of one window of one session; the window id alone is not enough, a
// grouped session shares its windows.
export function windowAgents(agents: Record<string, AgentEntry> | undefined, session: string, windowId: string): AgentEntry[] {
  return sessionAgents(agents, session).filter((e) => e.windowId === windowId);
}

// The done panes of `session` that are on its screen: the ones whose acknowledgement
// a focused client may post. Whether a client is looking is the caller's rule.
export function visibleDone(agents: Record<string, AgentEntry> | undefined, session: string): { pane: string; ts: number }[] {
  const out: { pane: string; ts: number }[] = [];
  for (const [pane, e] of Object.entries(agents ?? {})) {
    if (e?.session === session && e.state === 'done' && e.visible) out.push({ pane, ts: e.ts ?? 0 });
  }
  return out;
}

// Where an agent event happened, in the words of a row: `main › 2:frontend.1`.
// Whatever the server did not send is left out.
export function eventPlace(e: { session?: string; window?: string; paneIndex?: number }): string {
  const win = e.window ? (typeof e.paneIndex === 'number' ? `${e.window}.${e.paneIndex}` : e.window) : '';
  return [e.session, win].filter(Boolean).join(' › ');
}

// Compact age: '<1m', '4m', '2h', '3d'.
export function fmtAge(fromEpochSec: number, nowMs: number): string {
  const sec = Math.max(0, Math.floor(nowMs / 1000 - fromEpochSec));
  if (sec < 60) return '<1m';
  if (sec < 3600) return `${Math.floor(sec / 60)}m`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h`;
  return `${Math.floor(sec / 86400)}d`;
}

// A row name as [what may be cut, what must stay whole]: the window part and
// the `.<paneIndex>` suffix the name ends with. A suffix the name does not end
// with is ignored (the whole name is then the first part).
export function agentNameParts(name: string, suffix?: string): [string, string] {
  return suffix && name.length > suffix.length && name.endsWith(suffix) ? [name.slice(0, -suffix.length), suffix] : [name, ''];
}
