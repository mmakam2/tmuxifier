// Pane header bar: the pure view-model (unit-tested) plus the DOM layer
// (covered by the split e2e — same split as stagePanes.ts). Never imports
// main.ts; everything arrives via PaneHeaderInput / PaneHeaderActions.
import { dotClassFor, dotTitleFor } from './statusDot';
import { buildClawd } from './clawd';
import type { Status, TmuxWindow, AgentEntry } from './api';
import { agentChipText, sessionAgents, worstOf } from './agentState';
import { watchHeaderFit } from './headerFit';
import { buildSessionPicker, canKillTarget, type SessionPicker } from './sessionPicker';

export type ConnKind = 'connecting' | 'open' | 'retrying' | 'setup';
export interface PaneConn { kind: ConnKind; attempt?: number }

export interface PaneHeaderInput {
  local: boolean;
  label: string;
  user?: string;
  host?: string;
  status?: Status;
  // The box's agent map, keyed by tmux pane id (latest health sample). The chip
  // folds the entries of THIS pane's session that are on screen, so duplicate
  // panes on different sessions each show their own state. The picker rows show
  // none of it: state belongs to a pane, and a session or window row is neither.
  agents?: Record<string, AgentEntry>;
  conn?: PaneConn;
  state: 'terminal' | 'stopped' | 'setup';
  // The session this PANE is attached to (per-pane since the duplicate-panes
  // change); absent means the store's default, 'web'.
  sessionName?: string;
  // The BOX's configured session. The picker always offers it, live or not, so
  // a pane on another session (a worker's, a duplicate's) has a row that leads
  // back; picking it attaches, and creates it when tmux no longer has it.
  configuredSession?: string;
  // Phone mode (≤720px). The session picker is dropped entirely there: the
  // header row is the most contested space in the app. Managing sessions from a
  // browser takes a wider window.
  phone?: boolean;
}

export interface PaneChip { kind: 'state' | 'conn' | 'agent'; text: string; cls: string; sprite?: boolean }
export interface PaneHeaderModel {
  title: string; target: string; dotClass: string; dotTitle: string; chip: PaneChip | null;
  // Session dropdown contents: null hides it (local shell, stopped/setup pane).
  targets: SessionTargetList | null;
}

// Client mirror of the server's session-name rule (SESSION_NAME_RE in
// sshCommand.js), locked together by test/paneHeader.test.js. Live tmux names
// outside it exist legitimately (spaces, '@', …) but cannot round-trip a
// switch: store.js's sanitizeSession would silently rewrite the PATCHed name
// and the reattach would create a fresh mangled-name session instead of
// attaching — a rename behind the user's back. The dropdown offers such names
// disabled rather than hiding them: the session is real, only unswitchable.
export const SESSION_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
export function isSwitchableSession(name: string): boolean {
  return SESSION_NAME_RE.test(name);
}

// One slot, strict precedence: a pane-level state (stopped container, box
// mid-setup) outranks connection churn, which outranks the agent read — a
// disconnected pane has no live agent worth reporting on. The agent chip is the
// worst state among the agents `visible` in THIS pane's session, that is, what
// the terminal shows: agents in the session's other windows (or hidden by a
// zoom) are on their sidebar rows, not here. An agent with no hook
// marker has no state and no agent chip: the silence is the cue that the box
// needs a setup rerun, not a state to invent.
export function paneHeaderChip(i: PaneHeaderInput): PaneChip | null {
  if (i.state === 'stopped') return { kind: 'state', text: 'stopped', cls: 'chip-state' };
  if (i.state === 'setup') return { kind: 'state', text: 'setting up', cls: 'chip-state' };
  if (i.conn?.kind === 'retrying') return { kind: 'conn', text: `reconnecting ×${i.conn.attempt ?? 1}`, cls: 'chip-conn' };
  if (i.conn?.kind === 'connecting') return { kind: 'conn', text: 'connecting…', cls: 'chip-conn' };
  if (i.conn?.kind === 'setup') return { kind: 'conn', text: 'setting up…', cls: 'chip-conn' };
  const worst = worstOf(sessionAgents(i.agents, i.sessionName || 'web').filter((e) => e.visible));
  if (worst) {
    const chip: PaneChip = { kind: 'agent', text: agentChipText(worst.state, worst.cause), cls: `chip-agent-${worst.state}` };
    if (worst.state === 'working') chip.sprite = true; // Clawd rides working only
    return chip;
  }
  return null;
}

export function paneHeaderModel(i: PaneHeaderInput): PaneHeaderModel {
  // The local shell has no Status entry — its dot tracks the WebSocket the
  // way the sidebar's local dot does, not an SSH probe it will never have.
  const dotClass = i.local ? (i.conn?.kind === 'open' ? 'green' : 'gray') : dotClassFor(i.status);
  const dotTitle = i.local ? (i.conn?.kind === 'open' ? 'Connected' : 'Not connected') : dotTitleFor(i.status);
  const chip = paneHeaderChip(i);
  return {
    title: i.label,
    target: i.local ? 'this host' : (i.user ? `${i.user}@${i.host ?? ''}` : i.host ?? ''),
    dotClass,
    dotTitle,
    chip,
    // Only a live terminal pane on a real box offers the switch: the local
    // shell's session is config, and a stopped/setting-up pane has no attach to
    // move.
    targets: !i.local && !i.phone && i.state === 'terminal' ? withCreateRow(sessionTargetList(i.status, i.sessionName, i.configuredSession)) : null,
  };
}

// One row of the session dropdown. A row is either a session or one of its
// windows; `value` is the <option> value and `session` is the session the row
// resolves to, so a caller never has to re-derive which session a window is in.
// The pane header's picker also offers `start` rows (agentWorkersView.ts's
// startTargetsOf): an action that names no session on the box yet, so its
// `session` is '' and it carries the `project` to start a worker in instead.
// Every consumer that acts on a pick or a kill must handle that kind on its own
// rather than read it as a session or a window.
// The pane header's picker ends its session rows with one `create` row
// (createTarget): the same kind of thing, an action with `session: ''`, whose
// pick opens a name field in the popup instead of selecting anything.
export interface SessionTarget {
  kind: 'session' | 'window' | 'start' | 'create';
  // 's:<session>' | 'w:<session>:<@id>' | 'start:<project>' | 'create:'. The window value carries its session
  // even though `@id` looks unique: a grouped session (`new-session -t web -s
  // webclone`) SHARES window objects, so the same id legitimately appears under
  // two session names. Without the session in the value the two rows would be
  // indistinguishable <option> values, and resolving a click by value would hand
  // back the first one — acting on the wrong session (and, if the box's own
  // session is the second, firing a session PATCH nobody asked for).
  value: string;
  label: string;
  session: string;
  windowId?: string;
  disabled?: boolean;
  title?: string;       // why it is disabled
  // Start rows only: the project whose worker the row starts.
  project?: string;
  // Session rows only, and only where the caller named the box's own session
  // (`configured`, the pane header): true on that session's row, the key absent
  // on every other. The picker draws the default star from it.
  isDefault?: boolean;
}
export interface SessionTargetList { options: SessionTarget[]; value: string }

// The pane picker's New session row. Its value can never be a session's, a
// window's or a start row's: each of those carries a non-empty name after its
// own prefix.
export const CREATE_VALUE = 'create:';
export const CREATE_LABEL = '+ New session…';
export function createTarget(): SessionTarget {
  return { kind: 'create', value: CREATE_VALUE, label: CREATE_LABEL, session: '' };
}
// Appended by the pane header's model only: sessionTargets()
// lists what is on the box, and this row is an action.
function withCreateRow(list: SessionTargetList): SessionTargetList {
  return { ...list, options: [...list.options, createTarget()] };
}

// <option> cannot be styled, so the hierarchy is text — the same concession the
// unswitchable-name rule already makes. Non-breaking spaces: a native select
// collapses ordinary leading whitespace.
export const WINDOW_INDENT = '  → ';

const UNSWITCHABLE = 'name not switchable from here (allowed: letters, digits, _ -)';

// The dropdown's rows: every session in name order, each followed by its
// windows indented beneath it. The pane's own session is always present (it is
// the selected value, and it must stay offered even when tmux no longer lists
// it) but is NOT hoisted to the top: the order must not depend on which session
// the pane is on, or every pane shows a different list. Code-unit order, which
// is tmux's own strcmp order for `tmux ls`.
//
// `sessionName` is the session the PANE is on; `configured` is the box's own,
// when the caller has a pane that can be on another (the pane header). It is
// offered too, live or not: it is the one session the terminal creates on
// attach, so its row always works, and without it a pane on a worker's session
// on a box whose own session has ended had no row leading back.
export function sessionTargets(status: Status | undefined, sessionName: string | undefined, configured?: string): SessionTarget[] {
  const current = sessionName || 'web'; // store.js defaults an absent name to 'web'
  const live = (status?.sessions ?? []).filter((s) => s.name);
  const rows: { name: string; windowList?: TmuxWindow[] }[] = [...live];
  for (const name of [current, configured]) {
    if (name && !rows.some((s) => s.name === name)) rows.push({ name });
  }
  rows.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const out: SessionTarget[] = [];
  for (const s of rows) {
    // Switching to a live session whose name is outside the charset would
    // silently rename it: store.js's sanitizeSession rewrites the PATCHed name
    // and the reattach then creates a fresh mangled-name session. Offered but
    // disabled — the session is real, only unswitchable from here. Windows
    // inherit that, EXCEPT the current session's, which need no PATCH at all.
    const locked = s.name !== current && !isSwitchableSession(s.name);
    const lock = locked ? { disabled: true, title: UNSWITCHABLE } : {};
    const isDefault = configured !== undefined && s.name === configured ? { isDefault: true } : {};
    out.push({ kind: 'session', value: `s:${s.name}`, label: s.name, session: s.name, ...lock, ...isDefault });
    for (const w of s.windowList ?? []) {
      out.push({
        kind: 'window',
        value: `w:${s.name}:${w.id}`,
        label: `${WINDOW_INDENT}${w.index}: ${w.name || 'window'}`,
        session: s.name,
        windowId: w.id,
        ...lock,
      });
    }
  }
  return out;
}

// The rows plus the one that is selected: the current session's ACTIVE window
// when the snapshot knows it, else the session row. This is what makes the
// header answer "which window am I looking at" rather than only naming the
// session the pane belongs to.
export function sessionTargetList(status: Status | undefined, sessionName: string | undefined, configured?: string): SessionTargetList {
  const current = sessionName || 'web';
  const active = (status?.sessions ?? []).find((s) => s.name === current)?.windowList?.find((w) => w.active);
  return { options: sessionTargets(status, sessionName, configured), value: active ? `w:${current}:${active.id}` : `s:${current}` };
}

export interface PaneHeaderActions {
  // Ask for the Reconnect cap. Deliberately not a callback: the action is
  // destructive (it kills the pane's tmux session), so the caller wires the
  // arm-then-fire policy onto the returned `refreshBtn` instead of getting a
  // handler that fires on the first click.
  wantRefresh?: boolean;
  onUndock?: () => void;
  undockLabel?: string;
  // Switch which session/window this pane shows. Non-destructive (the old
  // session keeps running on the box, and a window switch does not even drop
  // the attach), so unlike Reconnect this is a plain callback: no arm-then-fire.
  onSelectTarget?: (target: SessionTarget) => void;
  // Fired as the dropdown is REACHED FOR, before it opens: re-probe this box so
  // the list it opens with is current. The options here are rendered from the
  // status snapshot, which is a 30s server cache read on a 30s client interval,
  // so a window opened on the box with `prefix-c` was invisible here for up to
  // a minute (and the ✓ sat on a window that was no longer the active one).
  // Resolves when the caller considers the snapshot good enough to open on —
  // see freshProbe.ts for the single-flight/freshness/wait-cap policy.
  onWillOpenTarget?: (opts?: { waitMs?: number }) => Promise<void>;
  // Kill the row's session or window on the box. Destructive, so the widget
  // arms it — unlike onSelectTarget, which is a plain callback because a switch
  // costs nothing. Rejecting leaves the row in place.
  onKillTarget?: (t: SessionTarget) => Promise<void>;
  // The picker's New session row was submitted with this (trimmed, in-rule)
  // name: make the session on the box and point the pane at it. Rejects on
  // failure, having reported it. Without it the row is not rendered.
  onCreateSession?: (name: string) => Promise<void>;
  // A session row's hollow star was clicked: make it the box's default session.
  // Without it the picker draws no stars.
  onMakeDefault?: (t: SessionTarget) => void;
}

// update() rewrites text/classes only — the voice button lives inside
// voiceSlot across updates, and rebuilding children would kill an in-flight
// recording. Action buttons are fixed at build time: refresh/undock
// availability changes only on a full stage repaint, never mid-poll.
export function buildPaneHeader(model: PaneHeaderModel, actions: PaneHeaderActions = {}): {
  el: HTMLElement; voiceSlot: HTMLElement; lifecycleSlot: HTMLElement; noticeSlot: HTMLElement; refreshBtn: HTMLButtonElement | null;
  update(m: PaneHeaderModel): void;
  // Tears down the picker's document-level click listener and the observers that
  // fit the header to its width (headerFit.ts). Every caller that
  // discards this header — a stage repaint, workspace teardown on logout/
  // session-expiry — must call this or the listener (and the detached popup
  // subtree it closes over) outlives the DOM it was built for.
  destroy(): void;
  // Closes an open session picker (the agent switcher does on open); focus stays put.
  closePicker(): void;
} {
  const el = document.createElement('div');
  el.className = 'pane-header';

  const dot = document.createElement('span');
  const title = document.createElement('span');
  title.className = 'pane-title';
  const target = document.createElement('span');
  target.className = 'pane-target';
  // Mount point for the Proxmox lifecycle keys (paneLifecycle.ts), filled by
  // main.ts for linked boxes only — the same seam as voiceSlot, and for the
  // same reason: its contents own their own update cycle, so update() below
  // must never rebuild them.
  const lifecycleSlot = document.createElement('span');
  lifecycleSlot.className = 'pane-lifecycle-slot';
  // The picker sits with the identity: which session this pane shows is part of
  // what the pane IS, not an action on it. Built only when the caller can act on
  // a pick. It replaced a native <select>, whose <option> could not host the
  // per-row kill — and with it went the showPicker()/preventDefault dance and
  // the focused-select repopulation guard, both of which existed only because a
  // native picker can be refreshed solely BEFORE it opens.
  let picker: SessionPicker | null = null;
  if (actions.onSelectTarget) {
    picker = buildSessionPicker({
      onSelect: (t) => actions.onSelectTarget!(t),
      onKill: async (t) => { await actions.onKillTarget?.(t); },
      onWillOpen: (opts) => actions.onWillOpenTarget?.(opts) ?? Promise.resolve(),
      ...(actions.onCreateSession ? { onCreate: actions.onCreateSession } : {}),
      ...(actions.onMakeDefault ? { onMakeDefault: actions.onMakeDefault } : {}),
      // A start row names nothing on the box, so it gets no ×.
      canKill: canKillTarget,
    });
    picker.el.addEventListener('click', (e) => e.stopPropagation());
  }
  const identity = document.createElement('div');
  identity.className = 'pane-header-id';
  identity.append(dot, title, target, ...(picker ? [picker.el] : []), lifecycleSlot);

  // Mount point for a layout's notice (layoutNotice.ts), filled and emptied by main.ts: first in
  // the actions, beside the state chip. The same seam as the lifecycle and voice slots, so update()
  // never touches what is in it.
  const noticeSlot = document.createElement('span');
  noticeSlot.className = 'pane-notice-slot';
  const chip = document.createElement('span');
  const voiceSlot = document.createElement('span');
  voiceSlot.className = 'pane-voice-slot';
  const acts = document.createElement('div');
  acts.className = 'pane-header-actions';
  acts.append(noticeSlot, chip, voiceSlot);

  // Reconnect kills the pane's tmux session, so its click policy is arm-then-fire
  // and lives with the caller (main.ts owns the armed id, which has to survive a
  // header rebuild). This only builds the cap and hands it back: no listener is
  // attached here, and `wantRefresh` is the request for the button, not for a
  // behaviour. The glyph and labels are set by whoever wires it.
  let refreshBtn: HTMLButtonElement | null = null;
  if (actions.wantRefresh) {
    refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'pane-act pane-refresh';
    acts.append(refreshBtn);
  }
  if (actions.onUndock) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pane-act pane-undock';
    btn.textContent = '✕';
    btn.title = 'Undock';
    btn.setAttribute('aria-label', actions.undockLabel ?? 'Undock');
    btn.addEventListener('click', (e) => { e.stopPropagation(); actions.onUndock!(); });
    acts.append(btn);
  }

  el.append(identity, acts);

  const update = (m: PaneHeaderModel) => {
    dot.className = `dot ${m.dotClass}`;
    dot.title = m.dotTitle;
    title.textContent = m.title;
    target.textContent = m.target;
    // The widget holds its own armed-row invariant, so this can be called on
    // every poll without a focus guard of any kind.
    picker?.update(m.targets);
    if (m.chip) {
      chip.hidden = false;
      chip.className = `pane-chip ${m.chip.cls}`;
      // Rebuilding the chip's own children is safe: the voice button lives in
      // voiceSlot and the lifecycle keys in lifecycleSlot, both outside this
      // span — the "text/classes only" rule protects those slots, not these
      // text nodes.
      chip.textContent = '';
      if (m.chip.sprite) chip.append(buildClawd());
      // An agent chip's cause is a part of its own: a narrow header takes it away
      // before the state (headerFit.ts), and the whole text stays in the tooltip.
      const at = m.chip.kind === 'agent' ? m.chip.text.indexOf(' · ') : -1;
      chip.append(document.createTextNode(at < 0 ? m.chip.text : m.chip.text.slice(0, at)));
      if (at >= 0) {
        const cause = document.createElement('span');
        cause.className = 'pane-chip-cause';
        cause.textContent = m.chip.text.slice(at);
        chip.append(cause);
      }
      chip.title = at < 0 ? '' : m.chip.text;
    } else {
      chip.hidden = true;
      chip.className = 'pane-chip';
      chip.textContent = '';
      chip.title = '';
    }
  };
  update(model);
  const stopFit = watchHeaderFit(el);
  return { el, voiceSlot, lifecycleSlot, noticeSlot, refreshBtn, update, destroy: () => { stopFit(); picker?.destroy(); }, closePicker: () => picker?.close() };
}
