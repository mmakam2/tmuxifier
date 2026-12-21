import { decideLogin, SIGNED_OUT_KEY, type LoginReason } from './loginRoute';
import { api, onUnauthorized, type AddBoxSpec, type AuthInfo, type AgentState, type Box, type Status, type Sample, type HealthEvent, type PushResult, type SetupJob, type SetupSummary } from './api';
import { AGENT_LABEL, agentChipText, agentCounts, agentFilterEmptyText, agentFilterMatches, agentStripStates, latestAgents, latestPanes, paneRows, paneRowTag, toggleAgentFilter, visibleDone, type PaneRow } from './agentState';
import { createSeenHold, HOLD_MAX_MS, jumpTargetOf, needsSelect, panePlaces, sidebarAgents, sidebarSeries, type JumpTarget } from './agentJump';
import { openTerminal, openProvisionTerminal, setTerminalFont, setTerminalUploads } from './terminal';
import { setupStatusText, setupStatusTone, setupActions, setupBadge, formatSeedResults, formatStatuslineResult, formatVoiceLinkResult, blocksTerminal, setupLeadText, setupSkippedText, type SetupAsk } from './setupStatus';
import { dotClassFor, dotTitleFor, metaSegmentsFor, metaSeparator } from './statusDot';
import { buildClawd, setClawdVariant, hasStoredClawdPref, loadClawdVariant, clawdMigrationPatch } from './clawd';
import { applyMode, applyTheme, currentMode, currentTheme, themedLogo } from './theme';
import { modeToggleLabel, otherMode } from './themes';
import { sparkline } from './sparkline';
import { sidebarSparkOn, setSidebarSpark, onSidebarSparkChange, sparkListClass, type SparkMetric } from './sidebarSpark';
import { formatEvent, relTime, unseenCountFiltered, notificationsToFire, notificationTag } from './healthEvents';
import { loadNotifyPrefs, enabledKinds } from './notifyPrefs';
import { toggleBox, setBoxes, groupState } from './fleetSelection';
import { addRecent, parseRecent } from './fleetHistory';
import { createFleetScriptEditor } from './fleetEditor';
import { fleetScripts, isDirty, sortScripts, validateName, type FleetScript } from './fleetScripts';
import { buildFleetScriptRail } from './fleetScriptRail';
import { statusOf } from './http';
import { createFleetPoller } from './fleetPoll';
import { createFreshProbe } from './freshProbe';
import { createLiveQueue, openLiveLink, type LiveSocket } from './liveLink';
import { browserHostSudoDeps, createHostSudoPrompt } from './hostSudoPrompt';
import { partitionJobs, jobLamp, jobReadout, jobClock, runningCount } from './fleetJobs';
import { createInteractiveLauncher } from './interactiveLauncher';
import { closeAllModals, registerModal } from './modalRegistry';
import { el, openModal, makeRadio, modalOpen, onModalClosed, paintAgentName, syncTabSelection, wireTabStrip } from './dom';
import { freshBoxFrom } from './freshBox';
import { armReduce, ARM_MS, IDLE as ARM_IDLE, type ArmState } from './arming';
import { createSetupJobPoller } from './setupPoller';
import { openProxmoxHub } from './proxmoxUi';
import { pve } from './proxmox';
import { kindLabel } from './proxmoxGuests';
import { nbx } from './netbox';
import { createDashboard } from './dashboard';
import { openSettingsModal } from './settingsUi';
import { createProxmoxAssociationEditor } from './proxmoxAssociation';
import { createAgentMailSection } from './agentMailSection';
import { createAgentWorkersSection } from './agentWorkersSection';
import { workersApi } from './agentWorkers';
import { startTargetsOf } from './agentWorkersView';
import { mailApi, type MailFilesView, type MailRefusal, type MailThread, type MailThreadSummary } from './agentMail';
import {
  fileHref, fileRow, mailEnabledFrom, messageFiles, messageRow, messagesLoadError, refusalRow, stopFailedLine, threadHead, threadRow, usageLine,
  MAIL_NO_FILES, MAIL_NO_REFUSALS, MAIL_NO_THREADS,
} from './agentMailView';
import { createSetupOptionsForm, setupStartPayload, type SetupOptionsValues } from './setupOptions';
import { BOX_MODAL_TAB_LABELS, boxModalTabs, setupSelectionCount, tabMark, type BoxModalTab } from './boxModalView';
import { pk, getPasskey, serializeAssertion, hasWebAuthn, evaluateOrigin } from './passkeys';
import { goneBoxPanes, statusLostBox, goneBoxesLine } from './goneBoxes';
import { type PaneNode, type Edge, type DropSpec, panesOf, phonePaneOf, movePane, undockPane, replacePane, setRatio, toggleOrientation, serialize, restore, instanceId, boxOfInstance, ordinalOfInstance, nextOrdinal } from './stageLayout';
import { chooseDuplicateSession, sessionAfterReconnect, overrideAfterDefaultChange } from './duplicateSession';
import { renderStagePanes, applyRatios, focusMove, dropTargets, type PaneHooks, type PaneRect } from './stagePanes';
import { paneHeaderModel, buildPaneHeader, isSwitchableSession, sessionTargets, SESSION_NAME_RE, WINDOW_INDENT, type PaneConn, type PaneHeaderModel, type SessionTarget } from './paneHeader';
import { buildSessionPicker } from './sessionPicker';
import { buildPaneLifecycle } from './paneLifecycle';
import { createPhoneMode, type PhoneMode } from './phoneMode';
import { eventsCount, fleetJobsCount, railIcon, railNavHtml } from './railNav';
import { buildTouchKeyBar, createStickyCtrl } from './touchKeys';
import { hotkeys } from './hotkeys';
import { createAgentSwitcher } from './agentSwitcher';
import { bumpMru, focusedAgentKey, liveRows, parseMru, switcherRows, LOCAL_BOX, LOCAL_SESSION, MRU_STORAGE_KEY, type SwitcherRow } from './agentSwitcherList';
import { planCommit } from './agentSwitcherCommit';
import { previewText } from './ansiStrip';
import { layoutsApi, type Layout, type LayoutPane } from './layouts';
import { decodePrevious, draftOfStage, droppedLine, encodePrevious, judgePane, layoutChangedLine, liveOfLocal, liveOfStatus, noBoxLeftLine, noticeKey, planSelect, PREVIOUS_STAGE_KEY, sameArrangement, sameStage, shownSessions, stageMatches, WORKER_SESSION_RE, type Notice, type PreviousStage } from './layoutsView';
import { openLayoutsManager, type LayoutsHooks, type PreviousCard } from './layoutsModal';
import { buildLayoutNotice, type LayoutNoticeView } from './layoutNotice';

const app = document.getElementById('app')!;
// Reconcile whatever theme-boot.js stamped pre-paint: applyTheme normalizes
// stale/unknown mirror ids back to the default and seeds the subscriber state.
applyTheme(currentTheme());
applyMode(currentMode());
// Every pane-keyed structure below (tabs, connStates, paneHeaders,
// paneLifecycles, settingUpPollers, stoppedShown) is keyed by INSTANCE id
// (`${boxId}#${ordinal}`), not by box id: one box may hold several panes.
// Anything keyed by box — latestStatus, latestSeries, latestSetups, freshProbe,
// the api.* calls — takes boxOfInstance(iid).
const tabs = new Map<string, { el: HTMLElement; term: ReturnType<typeof openTerminal>; voiceMount: HTMLElement }>();
const connStates = new Map<string, PaneConn>();
// Holds the full built header, not just its update closure, so its picker's
// destroy() (the document-level click listener teardown) can be reached from
// every path that discards headers — see destroyPaneHeaders().
const paneHeaders = new Map<string, ReturnType<typeof buildPaneHeader>>();
// Lifecycle controls live alongside the header updaters and share their
// lifetime: each owns a poll loop and an arm timer, so an orphan would keep
// running after its pane's DOM died. Destroyed in repaintStage and on logout.
const paneLifecycles = new Map<string, ReturnType<typeof buildPaneLifecycle>>();
const SIDEBAR_COLLAPSED_KEY = 'tmuxifier.sidebarCollapsed';
const GROUP_COLLAPSED_KEY = 'tmuxifier.collapsedTagGroups';
const UNTAGGED_LABEL = 'Untagged';
const UNTAGGED_KEY = '__untagged__';
const STAGE_LAYOUT_KEY = 'tmuxifier.stageLayout';
const MAX_PANES = 4; // gesture-layer cap; the model itself is N-capable
let chordWired = false; // renderDashboard re-runs on re-login; wire document once
// The DnD spec hides the payload until drop, but the drop-zone overlay needs
// the dragged id at dragenter time to gate edge zones by the pane cap.
let dragSourceId: string | null = null;
let stageRoot: PaneNode | null = null;
let focusedPaneId: string | null = null; // the pane instance typing targets and plain clicks replace
// Per-pane session OVERRIDES only — absence means "the box's configured
// session". Runtime authority; persistStage mirrors it into the v3 payload.
const paneSessions = new Map<string, string>();
// Agent workers (design 5.4): per box, the projects a pane picker offers a
// Start row for, as of the last time a picker on that box was reached for. A
// failed read leaves the box with none. `workerReadGen` drops a read or a start
// answer that lands after logout. `startingPanes` holds the panes with a start in flight, so a
// second pick of a start row there does nothing.
const workerProjects = new Map<string, { name: string }[]>();
const workerProjectReads = new Map<string, Promise<void>>();
let workerReadGen = 0;
const startingPanes = new Set<string>();
// The phone shell's drawer/media-query controller. Owned by renderDashboard (it
// binds to elements inside #app) and disposed in teardownWorkspace, so a
// re-login never leaves a listener bound to a detached layout.
let phoneCtl: PhoneMode | null = null;
// One sticky-Ctrl state for the whole app: there is one key bar and one focused
// pane, so arming on the bar and consuming in whichever terminal has focus is
// the same modifier. The mic slot and cap repaint belong to the bar built by
// renderDashboard, so both are re-seated on every re-login.
const stickyCtrl = createStickyCtrl();
let touchMicSlot: HTMLElement | null = null;
let touchSyncCap: (() => void) | null = null;
let touchComposer: { isOpen(): boolean; close(): void; appendDraft(t: string): void } | null = null;
let lastPaneStates = ''; // pollStatus repaints only when a docked box's derived state flips
let allBoxes: Box[] = [];
// Whether the server runs agent messaging (GET /api/ui-config). Read on every
// path into the workspace by loadUiConfigFlags(), reset by teardownWorkspace();
// false whenever it is not known, so the Edit Box section is then not offered.
let agentMailEnabled = false;
let latestStatus: Record<string, Status> = {};
let latestSetups: SetupSummary[] = [];
let fleetMode = false;
let fleetSelected = new Set<string>();
let fleetScriptDraft = ''; // in-progress bash-script editor content; survives reopen, cleared on run/exit

// Box health history (rolling series + in-app events). Both ride the status
// poll tick; the caches let repaints (search, fleet mode) redraw without a fetch.
const SPARK_METRIC_KEY = 'tmuxifier.sparkMetric';
const EVENTS_SEEN_KEY = 'tmuxifier.eventsSeen';
const SPARK_METRICS: SparkMetric[] = ['cpuPct', 'memPct', 'diskPct'];
const SPARK_LABEL: Record<SparkMetric, string> = { cpuPct: 'CPU', memPct: 'memory', diskPct: 'disk' };
let latestSeries: Record<string, Sample[]> = {};
let latestEvents: HealthEvent[] = [];
let latestEventSeq = 0;
let lastNotifiedSeq = -1; // -1 until the first poll seeds it (no startup flood)
// The sidebar attention strip's filter, a set of states (precedence order):
// empty shows every box; otherwise only boxes with at least one agent pane in
// ANY selected state (the basis the counts use).
let agentFilter: AgentState[] = [];
// What the last filterAndPaint showed under the agent filter, so a health
// poll rebuilds the list only when the filtered membership actually moved.
let lastAgentFilterKey = '';
// Seen acknowledgements already sent, `${box}:${pane}` -> the marker ts.
// One POST per done marker: the server's watermark is idempotent, but a poll
// tick every few seconds must not re-send what it already said.
const ackedSeen = new Map<string, number>();
// Boxes a jump is moving (agentJump.ts createSeenHold): reportSeen acknowledges
// nothing of a held box, because the series in hand still shows the window the
// jump is leaving. Every series fetch reports its start and its application.
const seenHold = createSeenHold();
// The check of each pane a layout select placed (applyLayout, runLayoutChecks),
// or that a notice's key gave a pane again (pressNoticeKey), keyed by pane id,
// in the order they were made. `hold` is its pending seen hold; `busy` is true
// while its own window route is out, and `notice` is then what its verdict
// found missing beside the window it sends for; before `retryAt` (a 409, or a
// read that applied nothing) nothing reads for it or sends for it. A check
// waiting for a read of its box that began after it was made, and after the
// box's last layout window route answered, is also in layoutUnread. `name` and
// `stamp` are the layout's name and `updatedAt` as the select read them: a key's
// create carries the stamp (pressNoticeKey), and a rename in this tab's manager
// moves both (restampLayout).
interface LayoutOf { layoutId: string; name: string; stamp: string }
interface LayoutCheck extends LayoutOf { slot: string; saved: LayoutPane; hold: number; until: number; busy: boolean; retryAt: number; notice: Notice | null }
const layoutChecks = new Map<string, LayoutCheck>();
const layoutUnread = new Set<LayoutCheck>();
// How long a check waits after a 409 (setup running) or a read that applied
// nothing before it is read again: whatever starts a pass, a box is asked no
// faster than this.
const LAYOUT_RETRY_MS = 5000;
const layoutRetryTimers = new Set<ReturnType<typeof setTimeout>>();
// The boxes a layout window route is out on, whoever sent it and whether or not
// its check is still in layoutChecks: only its answer takes the box off.
const layoutRoutesOut = new Set<string>();
// Checks dropped while their route was out (dropLayoutCheck), with their box:
// the route cannot be recalled, so the hold waits for its answer.
const layoutDetached = new Map<LayoutCheck, string>();
// Bumped by teardownWorkspace: an answer or a read of an earlier sign-in does nothing.
let layoutEpoch = 0;
// One pass at each cap: a select's checks, and each check a notice's key makes, end HOLD_MAX_MS
// after they were made.
const layoutCapTimers = new Set<ReturnType<typeof setTimeout>>();
// The notice each docked pane shows for what its layout check found missing (layoutNotice.ts),
// by pane id: the notice, and the layout (its id, name and stamp, from the check that raised it),
// slot and saved pane its key creates for. This window's memory only. `noticeViews` is what each
// header's notice slot holds, and for which entry.
interface PaneNotice extends LayoutOf { notice: Notice; slot: string; saved: LayoutPane }
const paneNotices = new Map<string, PaneNotice>();
const noticeViews = new Map<string, { entry: PaneNotice; slot: HTMLElement; view: LayoutNoticeView }>();
// The notices whose key's create is out (pressNoticeKey). Kept here, not in a view: a repaint
// builds every header again, and the view it builds for one of these draws its key disabled.
const noticePressing = new Set<PaneNotice>();
// The agent switcher (agentSwitcher.ts). Its document listeners live for the
// page's lifetime, so it is created once (renderDashboard re-runs on re-login).
// agentMru is the per-browser most-recently-used order of (box, agent pane)
// keys; lastFocusPair is the (focused docked pane, focused agent pane of its
// session) pair last seen by noteFocusedSession.
let agentSwitcher: ReturnType<typeof createAgentSwitcher> | null = null;
let agentMru: string[] = (() => {
  try { return parseMru(localStorage.getItem(MRU_STORAGE_KEY)); } catch { return []; }
})();
let lastFocusPair = '';

function sparkMetric(): SparkMetric {
  const v = localStorage.getItem(SPARK_METRIC_KEY) as SparkMetric | null;
  return v && SPARK_METRICS.includes(v) ? v : 'cpuPct';
}

// One shared preference: clicking any row's sparkline cycles every row through
// cpu → mem → disk, so the sidebar always compares like with like.
function cycleSparkMetric() {
  const next = SPARK_METRICS[(SPARK_METRICS.indexOf(sparkMetric()) + 1) % SPARK_METRICS.length];
  localStorage.setItem(SPARK_METRIC_KEY, next);
  syncSparkMetricClass();
  repaintSparklines();
}

// The sparkline itself is anonymous — name what it graphs by highlighting the
// matching meta-line figure. One class on the list (spark-cpu|mem|disk) lets
// CSS pair it with the tagged .metric-* segments across every row.
function syncSparkMetricClass() {
  const list = app.querySelector('#boxes');
  if (!list) return;
  list.classList.remove('spark-cpu', 'spark-mem', 'spark-disk');
  const c = sparkListClass(sidebarSparkOn(), sparkMetric());
  if (c) list.classList.add(c);
}

// Settings → Appearance flips the flag: re-tint the list and paint (or empty)
// every row's graph in place, no row rebuild.
onSidebarSparkChange(() => { syncSparkMetricClass(); repaintSparklines(); });

function repaintSparklines() {
  app.querySelectorAll('.box').forEach((li) => {
    const id = (li as HTMLElement).dataset.id;
    if (id) applySparkline(li as HTMLElement, id);
  });
}

// One child row per PANE under its box (spec 2026-11-26 §7.1, layout B, since
// extended from the agent panes to every pane): `li.box-agents[data-agents-for=<box>]`
// sits directly after the box's `li.box` and holds a `button.box-agent[data-pane]`
// per row of paneRows(), named and ordered there. A row of an agent pane that
// has a state carries `data-state` and its state chip, exactly as before; a
// pane that runs no agent, and an agent pane with no marker yet, is a
// `.box-agent-plain` row with no `data-state`, showing the command it runs (or
// the agent's kind) where the chip would be. A box whose sample lists no pane
// (no tmux session, unreachable, a listing that could not be read) has no
// element. Rows render at build time (createBoxRow's caller, paint) from
// latestSeries, and health data arrives on its own cadence between row
// rebuilds, so pollHealth repaints in place here, the repaintSparklines twin.
// A poll that changed nothing builds nothing (the list's key is compared
// first), and a changed list reuses the button of every pane it still holds,
// so hover and keyboard focus survive. Window and session names and a pane's
// command are box output: textContent only.
//
// The rows are siblings of `li.box`, never inside it, so a row click cannot
// reach the box row's open handler; it is left to bubble on purpose, because
// phone mode's delegated drawer close (CLOSES_DRAWER) listens on the sidebar.
const rowKeyOf = (r: PaneRow): string => JSON.stringify([r.pane, r.name, r.suffix ?? '', r.state ?? '', r.cause ?? '', r.agent ?? '', r.cmd ?? '']);

function paintAgentRow(btn: HTMLButtonElement, r: PaneRow) {
  const key = rowKeyOf(r);
  if (btn.dataset.rowKey === key) return;
  btn.dataset.rowKey = key;
  btn.classList.toggle('box-agent-plain', !r.state);
  const name = document.createElement('span');
  name.className = 'box-agent-name';
  paintAgentName(name, r.name, r.suffix);
  if (!r.state) {
    // No state to show: a pane that runs no agent, or an agent with no marker.
    delete btn.dataset.state;
    const tag = paneRowTag(r);
    const what = r.agent ? (AGENT_LABEL[r.agent] ?? r.agent) : tag;
    btn.title = r.agent ? `${what} in ${r.name}: no state reported` : (what ? `${what} in ${r.name}` : r.name);
    btn.setAttribute('aria-label', what ? `Jump to ${r.name}, ${what}` : `Jump to ${r.name}`);
    if (!tag) { btn.replaceChildren(name); return; }
    const cmd = document.createElement('span');
    cmd.className = 'box-agent-cmd';
    cmd.textContent = tag;
    btn.replaceChildren(name, cmd);
    return;
  }
  btn.dataset.state = r.state;
  const chipText = agentChipText(r.state, r.cause);
  const chip = document.createElement('span');
  chip.className = `badge badge-agent-${r.state}`;
  // Clawd rides the working state only: motion means "agent busy".
  if (r.state === 'working') chip.append(buildClawd());
  chip.append(document.createTextNode(chipText));
  const label = r.agent ? (AGENT_LABEL[r.agent] ?? r.agent) : 'Agent';
  btn.title = `${label} in ${r.name}: ${chipText}`;
  btn.setAttribute('aria-label', `Jump to ${r.name}, ${chipText}`);
  btn.replaceChildren(name, chip);
}

function buildAgentRow(boxId: string, pane: string): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'box-agent';
  btn.dataset.pane = pane;
  btn.addEventListener('click', () => { void jumpToAgent(boxId, pane); });
  return btn;
}

// Every pane of a box in the latest sample, agent or not: what a jump and its
// acknowledgement hold read (agentJump.ts panePlaces).
const placesOf = (boxId: string) => panePlaces(latestAgents(latestSeries[boxId]), latestPanes(latestSeries[boxId]));

// `existing` is the box's current li.box-agents (or null); `place` puts a new
// one where it belongs.
function applyAgentRows(boxId: string, existing: HTMLElement | null, place: (li: HTMLElement) => void) {
  const samples = latestSeries[boxId];
  const rows = paneRows(sidebarAgents(boxId, latestAgents(samples)), sidebarAgents(boxId, latestPanes(samples)));
  if (!rows.length) { existing?.remove(); return; }
  const listKey = rows.map(rowKeyOf).join('\n');
  if (existing && existing.dataset.rowsKey === listKey) return;
  let li = existing;
  if (!li) {
    li = document.createElement('li');
    li.className = 'box-agents';
    li.dataset.agentsFor = boxId;
    place(li);
  }
  li.dataset.rowsKey = listKey;
  const old = new Map<string, HTMLButtonElement>();
  li.querySelectorAll<HTMLButtonElement>('button.box-agent').forEach((b) => { if (b.dataset.pane) old.set(b.dataset.pane, b); });
  const buttons = rows.map((r) => {
    const btn = old.get(r.pane) ?? buildAgentRow(boxId, r.pane);
    paintAgentRow(btn, r);
    return btn;
  });
  const kids = li.children;
  if (buttons.length === kids.length && buttons.every((b, i) => kids[i] === b)) return;
  // Moving a focused node blurs it: hand focus back to the same pane's row.
  const active = document.activeElement as HTMLElement | null;
  const refocus = active && li.contains(active) ? active.dataset.pane : undefined;
  li.replaceChildren(...buttons);
  if (refocus) buttons.find((b) => b.dataset.pane === refocus)?.focus();
}

function agentRowsAfter(boxRow: Element, boxId: string): HTMLElement | null {
  const next = boxRow.nextElementSibling as HTMLElement | null;
  return next?.classList.contains('box-agents') && next.dataset.agentsFor === boxId ? next : null;
}

function applyBoxAgentRows(boxRow: HTMLElement, boxId: string) {
  applyAgentRows(boxId, agentRowsAfter(boxRow, boxId), (li) => boxRow.after(li));
}

// The Host Shell row is a div, not a list item, so its rows live in the
// `ul.local-agents` right below it; they read the __local__ pseudo-box the
// poller feeds to health history.
function applyLocalAgentRows() {
  const list = app.querySelector('.local-agents');
  if (!list) return;
  applyAgentRows('__local__', list.querySelector<HTMLElement>('li.box-agents[data-agents-for="__local__"]'), (li) => list.append(li));
}

function repaintAgentRows() {
  app.querySelectorAll<HTMLElement>('.box').forEach((li) => {
    const id = li.dataset.id;
    if (id) applyBoxAgentRows(li, id);
  });
  applyLocalAgentRows();
}

// The attention strip above the box list: one segment per state, in precedence
// order, counting agent PANES across every series (Host Shell too).
// Segments are independent toggles: each engaged one adds its state to the
// filter, and the list shows boxes with a pane in ANY engaged state; clicking
// an engaged segment takes its state out again. A segment stays at zero, unlit,
// and a poll never changes the filter: an agent that flips between states used
// to drop its segment and the filter with it. The strip hides only when no
// agent has a state and no filter is engaged (agentStripStates).
function agentStripText(state: AgentState, n: number): string {
  return state === 'blocked' ? `${n} need${n === 1 ? 's' : ''} you` : `${n} ${state}`;
}

// ANY agent pane in a selected state keeps the box (agentFilterMatches in
// agentState.ts), judged on the agents the sidebar rows show.
function boxPassesAgentFilter(b: Box): boolean {
  return agentFilterMatches(agentFilter, sidebarAgents(b.id, latestAgents(latestSeries[b.id])));
}

function agentFilterKey(): string {
  return agentFilter.length ? `${agentFilter.join('+')}|${allBoxes.filter(boxPassesAgentFilter).map((b) => b.id).join(',')}` : '';
}

function repaintAgentStrip(refilter = false) {
  const strip = app.querySelector('#agent-strip') as HTMLElement | null;
  if (!strip) return;
  // Counted as the rows show them (sidebarSeries): never an agent no row lists.
  const counts = agentCounts(sidebarSeries(latestSeries));
  const states = agentStripStates(counts, agentFilter);
  const active = document.activeElement as HTMLElement | null;
  const refocus = active && strip.contains(active) ? active.dataset.state : undefined;
  strip.hidden = states.length === 0;
  strip.replaceChildren(...states.map((st) => {
    const seg = document.createElement('button');
    seg.type = 'button';
    seg.className = 'agent-strip-seg';
    if (!counts[st]) seg.classList.add('zero');
    seg.dataset.state = st;
    seg.textContent = agentStripText(st, counts[st]);
    const on = agentFilter.includes(st);
    seg.setAttribute('aria-pressed', on ? 'true' : 'false');
    if (on) seg.classList.add('active');
    seg.addEventListener('click', () => {
      agentFilter = toggleAgentFilter(agentFilter, st);
      repaintAgentStrip(true);
    });
    return seg;
  }));
  // The rebuild drops the focused segment; hand focus to its replacement so a
  // keyboard toggle (or a poll landing mid-tab) never strands focus on <body>.
  if (refocus) (strip.querySelector(`.agent-strip-seg[data-state="${refocus}"]`) as HTMLElement | null)?.focus();
  // A live filter re-applies on fresh data (a box may have changed state
  // under it), but only when the shown set moved: paint() rebuilds every row,
  // and a poll that changed nothing must not strip hover and focus from the list.
  if (refilter || agentFilterKey() !== lastAgentFilterKey) filterAndPaint();
}

// Tell the server the operator has SEEN a finished turn (spec 2026-11-26 §4.5):
// for each docked pane that is on screen in a visible, focused window, every
// done agent pane of that pane's session that tmux shows in front (visibleDone:
// its window is the session's current one and no zoomed neighbour hides it).
// A done agent in a background window is never acknowledged; looking at a
// window clears every agent visible in it. Desktop renders every docked pane;
// phone renders only the focused one. Fire-and-forget, once per pane and
// marker ts; a failed POST clears its ack so the next poll retries. Also runs
// after every repaintStage, so docking a `done` pane acknowledges it without
// waiting for the next health poll.
function reportSeen() {
  if (typeof document === 'undefined' || document.visibilityState !== 'visible' || !document.hasFocus()) return;
  const docked = panesOf(stageRoot);
  const phone = phoneCtl?.matches() ?? false;
  for (const iid of tabs.keys()) {
    if (phone ? iid !== focusedPaneId : !docked.includes(iid)) continue;
    const box = boxOfInstance(iid);
    // A jump is moving this box's window: the series in hand is the old view.
    if (seenHold.held(box)) continue;
    for (const { pane, ts } of visibleDone(latestAgents(latestSeries[box]), paneAgentSession(iid))) {
      if (!ts) continue; // no marker ts, nothing the server could compare
      const key = `${box}:${pane}`;
      if (ackedSeen.get(key) === ts) continue;
      ackedSeen.set(key, ts);
      // A failed POST forgets the ack so the next poll (or repaint) retries it;
      // only if nothing newer was recorded for the key in the meantime.
      void api.agentSeen(box, pane, ts).catch(() => { if (ackedSeen.get(key) === ts) ackedSeen.delete(key); });
    }
  }
}
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', reportSeen);
  window.addEventListener('focus', reportSeen);
}

// Paint a box row's metric sparkline from the cached series. Same in-place
// pattern as applyRowStatus so the poll never rebuilds whole rows. An empty
// path (too few points, metric absent) empties the span; CSS :empty hides it.
function applySparkline(li: HTMLElement, id: string) {
  const el = li.querySelector('.spark') as HTMLElement | null;
  if (!el) return;
  const metric = sparkMetric();
  // Off (the default) empties the span like a series with too few points; the
  // CSS :empty rule then collapses it, so no gap is left in the row.
  const d = sidebarSparkOn() ? sparkline(latestSeries[id] || [], metric) : '';
  if (!d) { el.replaceChildren(); el.removeAttribute('title'); el.removeAttribute('aria-label'); return; }
  el.title = `${SPARK_LABEL[metric]} trend — click to switch metric`;
  el.setAttribute('aria-label', `${SPARK_LABEL[metric]} trend — switch metric`);
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'spark-svg');
  svg.setAttribute('viewBox', '0 0 64 16');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', d);
  svg.appendChild(path);
  el.replaceChildren(svg);
}

function readLastSeenSeq(): number { return Number(localStorage.getItem(EVENTS_SEEN_KEY)) || 0; }
function writeLastSeenSeq(seq: number) { localStorage.setItem(EVENTS_SEEN_KEY, String(seq)); }

// The badge counts not-yet-viewed events of kinds enabled in Settings →
// Notifications (loadNotifyPrefs/enabledKinds) — the events log itself is
// never filtered. Browser notifications for those same enabled kinds fire
// separately, from an unfocused tab, in pollHealth below.
function updateEventsBadge() {
  const badge = document.getElementById('events-badge');
  if (!badge) return;
  const c = eventsCount(unseenCountFiltered(latestEvents, readLastSeenSeq(), enabledKinds(loadNotifyPrefs())));
  badge.hidden = c.hidden;
  badge.textContent = c.count;
  // The key's name says what the pill counts.
  document.getElementById('events')?.setAttribute('aria-label', c.name);
}

// Paint a box row's status affordances (dot + health meta line) from a status
// snapshot. Shared by initial render and the poll so they never drift.
function applyRowStatus(li: HTMLElement, _id: string, st: Status | undefined) {
  const dotEl = li.querySelector('.dot') as HTMLElement | null;
  if (dotEl) { dotEl.className = `dot ${dotClassFor(st)}`; dotEl.title = dotTitleFor(st); }
  const forgetEl = li.querySelector('.forget-key') as HTMLElement | null;
  if (forgetEl) forgetEl.style.display = st?.hostKeyChanged ? '' : 'none';
  const metaEl = li.querySelector('.box-meta') as HTMLElement | null;
  if (metaEl) {
    const nodes: Node[] = [];
    metaSegmentsFor(st).forEach((s, i, all) => {
      if (i) nodes.push(document.createTextNode(metaSeparator(all[i - 1])));
      const span = document.createElement('span');
      if (s.level) span.classList.add(`lvl-${s.level}`);
      // Tag metric segments so the active sparkline metric can highlight its
      // source figure (see syncSparkMetricClass + the .spark-* CSS pairing).
      if (s.metric) span.classList.add(`metric-${s.metric}`);
      if (s.title) span.title = s.title;
      span.append(s.text);
      if (s.icon) {
        span.append(' ');
        const ic = document.createElement('span');
        ic.textContent = s.icon;
        if (s.iconClass) ic.className = s.iconClass;
        span.append(ic);
      }
      nodes.push(span);
    });
    metaEl.replaceChildren(...nodes);
  }
}

// Transient bottom-center notice; auto-dismisses. Used for import results/errors.
function showToast(message: string, kind: 'info' | 'error' = 'info', ms = 3500) {
  const el = document.createElement('div');
  el.className = `toast toast-${kind}`;
  // role=status implies a polite live region, so insertion announces the toast.
  el.setAttribute('role', 'status');
  el.textContent = message;
  document.body.appendChild(el);
  window.setTimeout(() => el.classList.add('show'), 10);
  window.setTimeout(() => { el.classList.remove('show'); window.setTimeout(() => el.remove(), 300); }, ms);
}

// A line about something this tab did not do itself (a box removed in another tab or browser). The
// tab is often hidden when that happens, and a toast is gone 3.5 s after it is shown, so it is
// shown when the tab is next looked at. Not on a page that has left the workspace since: the line
// names a box, and a login page shows none.
function showToastWhenSeen(message: string): void {
  if (!document.hidden) { showToast(message); return; }
  const onSeen = () => {
    if (document.hidden) return;
    document.removeEventListener('visibilitychange', onSeen);
    if (app.querySelector('#boxes')) showToast(message);
  };
  document.addEventListener('visibilitychange', onSeen);
}

const FLEET_RECENT_KEY = 'tmuxifier.fleetRecent';
function readFleetRecent(): string[] { return parseRecent(localStorage.getItem(FLEET_RECENT_KEY)); }
function pushFleetRecent(cmd: string) {
  localStorage.setItem(FLEET_RECENT_KEY, JSON.stringify(addRecent(readFleetRecent(), cmd)));
}

interface BoxGroup {
  key: string;
  label: string;
  boxes: Box[];
  untagged: boolean;
}

function normalizeTagInput(value: unknown): string {
  return typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
}

function primaryTag(box: Box): string {
  return normalizeTagInput(box.tags?.[0]);
}

function keyForTag(tag: string): string {
  const normalized = normalizeTagInput(tag);
  return normalized ? normalized.toLowerCase() : UNTAGGED_KEY;
}

function labelForTag(tag: string): string {
  return normalizeTagInput(tag) || UNTAGGED_LABEL;
}

function boxMatchesSearch(box: Box, term: string): boolean {
  if (!term) return true;
  const tag = primaryTag(box).toLowerCase();
  return box.label.toLowerCase().includes(term)
    || box.host.toLowerCase().includes(term)
    || tag.includes(term);
}

function groupBoxes(boxes: Box[]): BoxGroup[] {
  const groups = new Map<string, BoxGroup>();
  for (const box of boxes) {
    const tag = primaryTag(box);
    const key = keyForTag(tag);
    let group = groups.get(key);
    if (!group) {
      group = { key, label: labelForTag(tag), boxes: [], untagged: key === UNTAGGED_KEY };
      groups.set(key, group);
    }
    group.boxes.push(box);
  }
  for (const group of groups.values()) {
    group.boxes.sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }));
  }
  return [...groups.values()].sort((a, b) => {
    if (a.untagged && !b.untagged) return 1;
    if (!a.untagged && b.untagged) return -1;
    return a.label.localeCompare(b.label, undefined, { sensitivity: 'base' });
  });
}

function existingTagMap(): Map<string, string> {
  const tags = new Map<string, string>();
  for (const box of allBoxes) {
    const tag = primaryTag(box);
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (!tags.has(key)) tags.set(key, tag);
  }
  return tags;
}

function existingTagOptions(): string[] {
  return [...existingTagMap().values()].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
}

function canonicalTagForInput(value: string): string {
  const normalized = normalizeTagInput(value);
  if (!normalized) return '';
  return existingTagMap().get(normalized.toLowerCase()) || normalized;
}

function readCollapsedGroups(): Set<string> {
  try {
    const raw = localStorage.getItem(GROUP_COLLAPSED_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : []);
  } catch {
    return new Set();
  }
}

function writeCollapsedGroups(keys: Set<string>) {
  localStorage.setItem(GROUP_COLLAPSED_KEY, JSON.stringify([...keys].sort()));
}

function isGroupCollapsed(key: string): boolean {
  return readCollapsedGroups().has(key);
}

function setGroupCollapsed(key: string, collapsed: boolean) {
  const keys = readCollapsedGroups();
  if (collapsed) keys.add(key);
  else keys.delete(key);
  writeCollapsedGroups(keys);
}

function getSearchTerm(): string {
  const input = app.querySelector('#search') as HTMLInputElement;
  return input ? input.value.trim().toLowerCase() : '';
}

// The clear key exists only while there is something to clear — a search
// term or an agent-strip filter — so an unfiltered list keeps the plain
// recessed strip. Every filter change flows through filterAndPaint(), which
// calls this, so the key can never outlive (or miss) a filter.
function syncSearchClear() {
  const input = app.querySelector('#search') as HTMLInputElement | null;
  const clear = app.querySelector('#search-clear') as HTMLButtonElement | null;
  if (!input || !clear) return;
  const searching = input.value !== '';
  const filtering = agentFilter.length > 0;
  clear.hidden = !searching && !filtering;
  const label = searching && filtering ? 'Clear search and filter' : filtering ? 'Clear filter' : 'Clear search';
  clear.title = label;
  clear.setAttribute('aria-label', label);
}

function filterAndPaint() {
  syncSearchClear();
  const term = getSearchTerm();
  const filtered = allBoxes.filter(b => boxMatchesSearch(b, term) && boxPassesAgentFilter(b));
  lastAgentFilterKey = agentFilterKey();
  paint(filtered, latestStatus, term);
  // Every box-list change flows through here (boot refresh, add/edit/remove/
  // import), so a mounted dashboard tracks it immediately — without this the
  // first paint after login sat on the fresh-install hero until the next
  // 30s status tick delivered the loaded box list.
  if (dashTimer) dash?.update({ boxes: allBoxes, status: latestStatus, series: latestSeries });
}

function refitActiveTerminals() {
  for (const t of tabs.values()) t.term.refit();
}

// Feature flags from GET /api/ui-config that decide which workspace controls
// exist (agent messaging). Same contract as loadUiSettings below, and called
// beside it on every path into the workspace, before renderDashboard(): a
// signed-out page load runs start(), whose ui-config read 401s, so a flag read
// only there stayed false after an in-page sign-in until a reload. Best-effort:
// a failed read leaves the flag off. (The terminal font and upload limit are
// still read in start() only and share that gap.)
async function loadUiConfigFlags(): Promise<void> {
  agentMailEnabled = false;
  try { agentMailEnabled = mailEnabledFrom(await api.uiConfig()); } catch {}
}

// Server-side UI prefs: theme, light or dark mode, clawd animation and the
// sidebar sparkline flag.
// Best-effort — on failure the mirror-painted theme and localStorage-seeded
// clawd pref stand, and the sparkline stays off (its default).
//
// Called from EVERY path that reaches the workspace, not just start(): a fresh
// login transitions to the dashboard without a page load, so leaving this in
// start() alone meant a brand-new browser (no mirror to paint from) logged in
// wearing the default theme however the server was configured, until a manual
// reload. The contract is "after auth, apply the server's prefs", and a fresh
// login is after auth. Google sign-in is the one path that needs nothing: it is
// a full navigation to /api/auth/google/login and returns via a redirect, so it
// arrives through start() like any other page load.
async function loadUiSettings(): Promise<void> {
  try {
    const st = await api.uiSettings();
    applyTheme(st.theme);
    applyMode(st.mode);
    // Before renderDashboard() on every path in, so the first row paint is right.
    setSidebarSpark(st.sidebarSpark === true);
    // The decision itself is pure (clawdMigrationPatch, unit-tested); this
    // half only does the effects. The mirror is read as "its value, or null
    // when the key was never set" — the presence check is what lets the helper
    // tell a legacy pref from an unset one, since loadClawdVariant() alone
    // cannot (it answers with the default either way).
    const patch = clawdMigrationPatch(st.clawdAnim, hasStoredClawdPref() ? loadClawdVariant() : null);
    if (patch) {
      // One-time migration: the pref used to be per-browser localStorage.
      setClawdVariant(patch.clawdAnim);
      void api.patchUiSettings(patch).catch(() => {});
    } else if (st.clawdAnim !== null) {
      setClawdVariant(st.clawdAnim);
    }
    // else: nothing stored anywhere — leave the cache unseeded rather than
    // calling setClawdVariant, which PERSISTS. Seeding here would write a
    // phantom mirror key that the next boot's hasStoredClawdPref() reads as
    // a legacy pref and PATCHes as an explicit choice the user never made.
    // currentClawdVariant() already falls through to loadClawdVariant()'s
    // default, so doing nothing is the correct unset state.
  } catch {}
}

async function start() {
  if (await api.me()) {
    clearSignedOut();
    // Apply the configured terminal font before any box opens. Best-effort: on
    // failure the bundled font stack stays in effect.
    try {
      const uiCfg = await api.uiConfig();
      setTerminalFont(uiCfg);
      setTerminalUploads(uiCfg);
    } catch {}
    await loadUiConfigFlags();
    await loadUiSettings();
    renderDashboard();
  } else await renderLogin();
}

function clearSignedOut() {
  try { localStorage.removeItem(SIGNED_OUT_KEY); } catch {}
}

function loginErrorText(code: string | null): string {
  if (!code) return '';
  return code === 'forbidden' ? 'This account is not allowed.'
    : code === 'provider' || code === 'google' ? 'Sign-in with the identity provider failed. Please try again.'
    : code === 'state' ? 'Login session expired. Please try again.'
    : code === 'passkey-only' ? 'This Tmuxifier requires a passkey. Other sign-in methods are disabled.'
    : 'Sign-in failed. Please try again.';
}

function stripLoginError() {
  const q = new URLSearchParams(location.search);
  if (!q.has('error')) return;
  q.delete('error');
  const rest = q.toString().replace(/=(?=&|$)/g, '');
  history.replaceState(null, '', location.pathname + (rest ? `?${rest}` : ''));
}

const GOOGLE_MARK = `<svg class="google-mark" viewBox="0 0 18 18" aria-hidden="true">
            <path fill="#4285f4" d="M17.64 9.2c0-.64-.06-1.25-.16-1.84H9v3.48h4.84a4.14 4.14 0 0 1-1.8 2.72v2.26h2.91c1.7-1.57 2.69-3.88 2.69-6.62z"/>
            <path fill="#34a853" d="M9 18c2.43 0 4.47-.81 5.96-2.18l-2.91-2.26c-.8.54-1.84.86-3.05.86-2.34 0-4.33-1.58-5.04-3.71H.96v2.33A9 9 0 0 0 9 18z"/>
            <path fill="#fbbc05" d="M3.96 10.71a5.41 5.41 0 0 1 0-3.42V4.96H.96a9 9 0 0 0 0 8.08l3-2.33z"/>
            <path fill="#ea4335" d="M9 3.58c1.32 0 2.51.45 3.44 1.35l2.58-2.58A8.65 8.65 0 0 0 9 0 9 9 0 0 0 .96 4.96l3 2.33C4.67 5.16 6.66 3.58 9 3.58z"/>
          </svg>`;

async function renderLogin(reason: LoginReason = 'boot') {
  let info: AuthInfo = { mode: 'password' };
  let passkey = { enrolled: 0, rpId: null as string | null, only: false };
  try {
    info = await api.authInfo();
    if (info.passkey) passkey = info.passkey;
  } catch {}
  const decision = decideLogin(info, location.search, (() => {
    try { return localStorage.getItem(SIGNED_OUT_KEY) === '1'; } catch { return false; }
  })(), reason);
  if (decision.kind === 'redirect') { location.assign(decision.href); return; }
  const err = loginErrorText(decision.errorCode);
  stripLoginError();
  // "No usable passkey" has two triggers, not one: no WebAuthn support, and a
  // mismatched origin (this hostname/protocol doesn't match the configured
  // rpId). evaluateOrigin (passkeys.ts) is the single source of truth for
  // both — the same helper settingsPasskeys.ts uses for the authenticated
  // Settings tab. This screen is unauthenticated, so there is no stored rpId
  // to compare against (that only comes from the authenticated
  // GET /api/passkeys) — pass null, same as "nothing enrolled in this browser".
  const verdict = evaluateOrigin({
    rpId: passkey.rpId, storedRpId: null,
    hostname: location.hostname, protocol: location.protocol, hasWebAuthn: hasWebAuthn(),
  });
  const canPasskey = passkey.enrolled > 0 && verdict.ok;
  const brand = `<div class="login-brand">
        <img class="login-logo" src="${themedLogo()}" alt="" />
        <h1>tmuxifier</h1>
        <p>persistent remote terminals for your boxes</p>
      </div>`;
  const passkeyBtn = canPasskey
    ? '<button id="pkbtn" type="button" class="pkbtn">Sign in with a passkey</button>'
    : '';
  // The TMUXIFIER_PASSKEY_ONLY=off break-glass is deliberately NOT documented
  // on this screen: it is pre-authentication and reachable by anyone who can
  // see the login page, and naming the escape hatch there tells a stranger
  // exactly which knob disables the passkey requirement. The operator finds it
  // in Settings -> Passkeys (settingsPasskeys.ts), in README.md, and in
  // docs/DEPLOY.md instead.

  // passkey-only with no usable passkey here would otherwise be a dead end.
  if (passkey.only && !canPasskey) {
    app.innerHTML = `<div class="login">${brand}
        <p id="err" class="err" role="alert">${err || 'This Tmuxifier requires a passkey, and this browser cannot use one.'}</p>
        <p id="pk-reason" class="login-note"></p>
        <p class="login-note">Open Tmuxifier on the device holding your passkey.</p>
      </div>`;
    // verdict.reason/hint carry the server-supplied rpId, so they can never be
    // interpolated into the innerHTML template above (a crafted rpId must not
    // be able to inject markup). Query the empty placeholder and set
    // textContent instead — the same pattern wirePasskeyButton below uses for
    // the error text.
    const reasonEl = app.querySelector('#pk-reason') as HTMLElement | null;
    if (reasonEl) reasonEl.textContent = [verdict.reason, verdict.hint].filter(Boolean).join(' ');
    return;
  }

  const heading = decision.signedOut
    ? '<p class="login-note">You have been signed out.</p>' : '';
  const providerBtns = decision.providers.map((p, i) => p.google
    ? `<a id="gsignin" class="gbtn" href="${p.href}">${GOOGLE_MARK}<span>Sign in with Google</span></a>`
    : `<a class="pkbtn" data-provider="${i}" href="${p.href}"><span></span></a>`).join('');
  const pwForm = decision.showPassword
    ? `<input id="pw" type="password" placeholder="Password" aria-label="Password" autofocus />
      <button>Unlock</button>` : '';
  const inner = `${brand}${heading}${providerBtns}${pwForm}${passkeyBtn}
      <p id="err" class="err" role="alert">${err}</p>`;
  const withForm = decision.showPassword;
  app.innerHTML = withForm
    ? `<form id="login" class="login">${inner}</form>`
    : `<div class="login">${inner}</div>`;
  decision.providers.forEach((p, i) => {
    if (p.google) return;
    const span = app.querySelector(`[data-provider="${i}"] span`) as HTMLElement | null;
    if (span) span.textContent = `Sign in with ${p.label}`;
  });
  if (!withForm) { wirePasskeyButton(); return; }
  app.querySelector('#login')!.addEventListener('submit', async (e) => {
    e.preventDefault();
    try { await api.login((app.querySelector('#pw') as HTMLInputElement).value); clearSignedOut(); await loadUiConfigFlags(); await loadUiSettings(); renderDashboard(); }
    catch (ex) {
      // The server's error is always a fixed string on this route (e.g.
      // "invalid", "too many attempts", or "passkey required" against a
      // freshly-armed instance whose stale page still shows this form) —
      // never attacker-supplied text — so surfacing it is safe and far more
      // actionable than a blanket "Invalid password". Empty/non-Error
      // rejections still fall back to the old generic message.
      (app.querySelector('#err') as HTMLElement).textContent = (ex as Error)?.message || 'Invalid password';
    }
  });
  wirePasskeyButton();
}

function wirePasskeyButton() {
  const btn = app.querySelector('#pkbtn') as HTMLButtonElement | null;
  if (!btn) return;
  btn.addEventListener('click', async () => {
    const errEl = app.querySelector('#err') as HTMLElement;
    btn.disabled = true;
    errEl.textContent = '';
    try {
      const options = await pk.loginBegin();
      const credential = await getPasskey(options);
      await pk.loginFinish(serializeAssertion(credential));
      clearSignedOut();
      await loadUiConfigFlags();
      await loadUiSettings();
      renderDashboard();
    } catch (e) {
      btn.disabled = false;
      // Every message the two unauthenticated passkey routes
      // (loginBegin/loginFinish) can send back is a fixed server-side string
      // — "too many attempts", "challenge expired — start again", the
      // generic 409 for an rpId mismatch, the domain-name 503 — never
      // attacker-supplied text, so surfacing it via textContent here is
      // safe. NotAllowedError is the browser's own "the user cancelled the
      // prompt" signal and keeps its friendlier text; anything else falls
      // back to the old generic message only when e.message is empty.
      const err = e as Error;
      errEl.textContent = err?.name === 'NotAllowedError' ? 'Passkey sign-in cancelled.' : (err?.message || 'Passkey sign-in failed.');
    }
  });
}

// Probes are multiplexed over each box's persistent SSH master, so polling is
// cheap — but there's no need to hammer. A relaxed interval keeps the dots
// fresh without churning connections.
const POLL_MS = 30000;
let pollInterval: any;
let polling = false;

// After a lifecycle action the server fast-tracks its own probing of that box
// (statusPoller.refreshUntil), but this tab still reads the snapshot on the
// relaxed interval above — so it would sit on a stale answer long after the
// server knew better. Poll faster until this box's pane state actually moves,
// then stop. Bounded: a box that never comes back must not leave a loop running.
let fastStatusTimer: number | null = null;
function stopFastStatusPoll() {
  if (fastStatusTimer != null) { window.clearTimeout(fastStatusTimer); fastStatusTimer = null; }
}
function fastStatusPoll(id: string, everyMs = 3000, timeoutMs = 180000) {
  stopFastStatusPoll();
  const deadline = Date.now() + timeoutMs;
  // `id` is a BOX id, but paneState is per-instance (its stoppedShown stickiness
  // belongs to the pane that painted the panel), so read it through one of this
  // box's instances. Falling back to the box id keeps an undocked box working:
  // boxOfInstance is the identity on an id with no ordinal, so only the sticky
  // branch — which needs a pane anyway — differs.
  const stateOf = () => paneState(instancesOfBox(id)[0] ?? id);
  const before = stateOf();
  const tick = async () => {
    await pollStatus();
    if (stateOf() !== before || Date.now() >= deadline) { fastStatusTimer = null; return; }
    fastStatusTimer = window.setTimeout(() => { void tick(); }, everyMs);
  };
  void tick();
}

// On-demand refresh for controls that must be current the instant they are
// used, rather than within the two 30s intervals above: POST /api/boxes/:id/probe
// re-probes one box and this folds the answer into the snapshot everything
// renders from. Its callers: the pane header's session/window dropdown — a
// window opened on the box with `prefix-c` was invisible there for up to a
// minute, which is exactly when the operator goes looking for it — a duplicate
// pane's dock, and a layout select's checks (readForLayout, `fresh`: a probe
// that begins after the call). freshProbe.ts owns the single-flight/freshness/
// wait-cap policy, so a pointer crossing the control repeatedly still costs at
// most one probe every few seconds.
const freshProbe = createFreshProbe({
  freshMs: 3000,
  probe: async (id) => {
    const one = await api.probeBox(id);
    latestStatus = { ...latestStatus, ...one };
    const row = app.querySelector<HTMLElement>(`.box[data-id="${CSS.escape(id)}"]`);
    if (row) applyRowStatus(row, id, latestStatus[id]);
    updatePaneHeaders();
    runLayoutChecks();
  },
});

// Fleet-wide reads in flight: the full poll, the boot's series fetch, and
// refresh()'s status fetch. Each replaces latestStatus / latestSeries
// wholesale, so one that was answered BEFORE a change but lands AFTER a /live
// refresh of that box would paint the older state back until the next tick.
// liveRefresh waits for them instead of racing them.
const fleetReads = new Set<Promise<unknown>>();
function trackFleet<T>(p: Promise<T>): Promise<T> {
  fleetReads.add(p);
  const done = () => { fleetReads.delete(p); };
  p.then(done, done);
  return p;
}

let pollPromise: Promise<void> | null = null;
function pollStatus(): Promise<void> {
  if (pollPromise) return pollPromise;
  pollPromise = trackFleet(pollStatusOnce().finally(() => { pollPromise = null; }));
  return pollPromise;
}
// A poll whose series fetch STARTS after this call: pollStatus hands back the
// poll in flight, whose fetch may have started earlier, so wait that one out
// and poll once more (the single-flight stays as it is for every other caller:
// a poll started by someone else meanwhile is joined, and it started after this
// call too). What a settled seen hold needs to be covered without waiting for
// the next nudge or the 30 s interval.
async function pollStatusAfter(): Promise<void> {
  if (pollPromise) { try { await pollPromise; } catch { /* the next one is what counts */ } }
  await pollStatus();
}

async function pollStatusOnce() {
  if (polling) return;
  polling = true;
  // Only while the drawer is shut — an open drawer runs its own faster loop.
  if (!document.getElementById('fleet-panel')?.classList.contains('open')) void pollFleetBadge();
  try {
    try {
      const status = await api.status();
      // A listed box this read has no entry for, though a status has had one: removed in another
      // tab or browser, which told this one nothing. Read the box list again, and its panes go
      // with it (closeGoneBoxes). Asked at every read while it holds (goneBoxes.ts), so a re-read
      // that fails is made again at the next poll.
      if (statusLostBox(allBoxes.map((b) => b.id), statusSeen, status)) refresh().catch(() => { /* the next poll asks again */ });
      noteStatus(status);
      latestStatus = status;
      const list = app.querySelectorAll('.box');
      list.forEach(li => {
        const id = (li as HTMLElement).dataset.id;
        if (!id) return;
        applyRowStatus(li as HTMLElement, id, status[id]);
      });
      updatePaneHeaders();
      if (dashTimer) dash?.update({ boxes: allBoxes, status, series: latestSeries });
      // Reconcile pane content with Proxmox/setup state: a box that stopped
      // out from under a live terminal loses it (its pane flips to the stopped
      // panel), a restarted one flips back to a terminal. paneState treats an
      // 'unknown' PVE read as sticky for a stopped pane, so a failed read is
      // never mistaken for a start. One repaint only when a derived state
      // flips, so steady state costs nothing.
      for (const [id] of tabs) {
        if (!isLocalPane(id) && status[boxOfInstance(id)]?.proxmoxState === 'stopped') {
          closeTab(id, { keepPane: panesOf(stageRoot).includes(id) });
        }
      }
      const paneStates = panesOf(stageRoot).map((id) => `${id}:${paneState(id)}`).join('|');
      if (paneStates !== lastPaneStates) repaintStage();
      runLayoutChecks();
    } catch {}
    // latestSetups is otherwise refreshed only by refresh() (boot, add/edit/
    // remove/import), so a job finishing while the dashboard sits idle leaves a
    // stale "setting up" pill until the page is reloaded. Re-fetch only while
    // something is actually in flight, so steady state costs no extra request.
    if (latestSetups.some((s) => s.status === 'running')) {
      try {
        latestSetups = await api.listSetups();
        filterAndPaint();
      } catch {}
    }
    // Health extras (sparkline series + events) ride the same tick but fail
    // independently — a hiccup on either side must not stop the dots.
    await pollHealth();
  } finally {
    polling = false;
  }
}

// Everything that renders from the health series, after it changed.
function repaintFromSeries() {
  repaintSparklines();
  repaintAgentRows();
  repaintAgentStrip();
  updatePaneHeaders(); // the agent chip's read arrives with the series
  if (dashTimer) dash?.update({ series: latestSeries });
  reportSeen();
  noteFocusedSession(); // the series says which agent pane tmux has focused
}

async function pollHealth() {
  try {
    const tick = seenHold.fetchStarted();
    latestSeries = await api.healthSeries();
    seenHold.applied(null, tick, placesOf, Date.now()); // before the repaint, whose reportSeen it may free
    runLayoutChecks(); // so may a check this series ends
    agentSwitcher?.refresh();
    repaintFromSeries();
  } catch {}
  await pollEvents();
}

// Real-time refresh (liveLink.ts): the server said these boxes changed, so
// fetch just them — one status entry and one series each — instead of the
// whole fleet's. `null` means "everything" (too many at once, or the link just
// came back and whatever changed meanwhile was never announced).
// It waits for any fleet-wide read already in flight (see fleetReads).
async function liveRefresh(ids: string[] | null) {
  // A nudge for the Host Shell asks for the host-sudo prompt at once, in startLive's onBox, ahead
  // of this queue. What reaches here as `null` is a reconnect (or a burst) that nobody announced:
  // ask again, and ahead of the fleet reads below.
  if (ids === null) void hostSudoPrompt?.check();
  while (fleetReads.size) await Promise.allSettled([...fleetReads]);
  if (ids === null) { await pollStatus(); return; }
  const known = new Set([...allBoxes.map((b) => b.id), '__local__']);
  const wanted = ids.filter((id) => known.has(id));
  if (!wanted.length) return;
  let statusChanged = false;
  await Promise.all(wanted.map(async (id) => {
    // The Host Shell lives in the history only, never in /api/status.
    if (id !== '__local__') {
      try {
        const one = await api.statusOf(id);
        if (Object.hasOwn(one, id)) {
          latestStatus = { ...latestStatus, [id]: one[id] };
          statusChanged = true;
          const row = app.querySelector<HTMLElement>(`.box[data-id="${CSS.escape(id)}"]`);
          if (row) applyRowStatus(row, id, latestStatus[id]);
        }
      } catch {}
    }
    try {
      const tick = seenHold.fetchStarted();
      const one = await api.healthSeriesOf(id);
      if (Array.isArray(one[id])) {
        latestSeries = { ...latestSeries, [id]: one[id] };
        seenHold.applied(id, tick, placesOf, Date.now());
        agentSwitcher?.refresh();
      }
    } catch {}
  }));
  runLayoutChecks();
  if (statusChanged && dashTimer) dash?.update({ boxes: allBoxes, status: latestStatus, series: latestSeries });
  repaintFromSeries();
  await pollEvents();
}

let liveLink: { close(): void } | null = null;
let liveQueue: ReturnType<typeof createLiveQueue> | null = null;
// The host-sudo approval prompt (hostSudoPrompt.ts): made with the live link on login, closed with it on logout.
let hostSudoPrompt: ReturnType<typeof createHostSudoPrompt> | null = null;
function startLive() {
  stopLive();
  hostSudoPrompt = createHostSudoPrompt(browserHostSudoDeps());
  const queue = createLiveQueue({ run: liveRefresh });
  liveQueue = queue;
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  liveLink = openLiveLink({
    makeSocket: () => new WebSocket(`${proto}://${location.host}/live`) as unknown as LiveSocket,
    // A host `sudo` asks for a passkey through the Host Shell's id and waits only 3 s for a tab to
    // claim it, while the queue holds a nudge back for the rest of its 1 s gap and for a refresh
    // still running. So the prompt is asked first; check() coalesces with any other asker.
    onBox: (id) => {
      if (id === '__local__') void hostSudoPrompt?.check();
      queue.push(id);
    },
    // A reconnect follows every server restart, and a restart is how the host-sudo feature is
    // turned on: the prompt forgets an earlier 404 first, and liveRefresh(null) then asks.
    onReconnect: () => {
      hostSudoPrompt?.reset();
      queue.pushAll();
    },
  });
}
function stopLive() {
  liveLink?.close();
  liveLink = null;
  liveQueue?.stop();
  liveQueue = null;
  hostSudoPrompt?.close();
  hostSudoPrompt = null;
}

// One events fetch at a time. A tick and a /live refresh can both ask; two
// overlapping fetches answered out of order would roll the notification
// cursor back (the self-heal below reads an older latestSeq as a log reset)
// and fire the newest notification a second time. A request made while one is
// in flight is folded into exactly one more afterwards.
let eventsInFlight: Promise<void> | null = null;
let eventsAgain = false;
function pollEvents(): Promise<void> {
  if (eventsInFlight) { eventsAgain = true; return eventsInFlight; }
  eventsInFlight = (async () => {
    do { eventsAgain = false; await pollEventsOnce(); } while (eventsAgain);
  })().finally(() => { eventsInFlight = null; });
  return eventsInFlight;
}

async function pollEventsOnce() {
  try {
    const { events, latestSeq } = await api.healthEvents();
    latestEvents = events;
    latestEventSeq = latestSeq;
    // Self-heal a stale high-water mark: if the server's events log was reset,
    // seq restarts below the stored cursor and the badge would never fire again.
    if (readLastSeenSeq() > latestSeq) writeLastSeenSeq(latestSeq);
    // Browser notifications for newly-arrived enabled events. Seed the cursor
    // on the first poll so a page load never replays history. Fire only when
    // permission is granted and this tab is not focused — a focused tab already
    // shows the badge, so a popup would be redundant.
    // Self-heal like the seen-cursor above: a server events-log reset restarts
    // seq below our cursor, which would otherwise mute notifications forever.
    if (lastNotifiedSeq > latestSeq) lastNotifiedSeq = latestSeq;
    if (lastNotifiedSeq < 0) {
      lastNotifiedSeq = latestSeq; // seed on first poll — a page load never replays history
    } else {
      // notificationsToFire (healthEvents.ts) owns the semantics: fire only from
      // an unfocused, permission-granted tab, and never consume an event the
      // user hasn't seen while focused (so a transition that happened just
      // before you tabbed away still notifies you).
      const { fire, nextCursor } = notificationsToFire({
        events, latestSeq, lastNotifiedSeq, lastSeenSeq: readLastSeenSeq(),
        focused: typeof document !== 'undefined' && document.hasFocus(),
        permissionGranted: typeof Notification !== 'undefined' && Notification.permission === 'granted',
        enabled: enabledKinds(loadNotifyPrefs()),
      });
      // fire is newest-first; walk oldest-first so a shared tag (`kind:boxId`,
      // or `kind:boxId:pane` for an agent event) ends on the newest event, which
      // wins the replacement.
      for (const e of [...fire].reverse()) {
        const line = formatEvent(e);
        try {
          const n = new Notification(`Tmuxifier — ${e.label || e.host}`, { body: line.text, tag: notificationTag(e) });
          n.onclick = () => { window.focus(); n.close(); };
        } catch { /* notifications unavailable */ }
      }
      lastNotifiedSeq = nextCursor;
    }
    updateEventsBadge();
    // Keep an open panel live; rendering also marks the new events seen.
    if (document.getElementById('events-panel')?.classList.contains('open')) renderEventsPanel();
  } catch {}
}

// The Proxmox hub is useless until a host profile exists (setup lives in
// Settings → Proxmox), so the sidebar button only appears once one does.
// A fetch error keeps it hidden — never show a dead button.
async function syncProxmoxButton() {
  const btn = app.querySelector<HTMLButtonElement>('#proxmox');
  if (!btn) return;
  try { btn.hidden = (await pve.hosts()).length === 0; } catch { btn.hidden = true; }
}

// The stage's resting state: the standby dashboard (dashboard.ts) — service
// tiles, fleet overview, and infra readouts on the screen-well glass, painted
// by repaintStage whenever no pane is docked. One instance survives across
// mounts so poll ticks update it in place; its services/infra polls run only
// while it is actually mounted (dashTimer is the mounted signal).
let dash: ReturnType<typeof createDashboard> | null = null;
let dashTimer: ReturnType<typeof setInterval> | null = null;
let dashTick = 0;

function ensureDash() {
  if (!dash) {
    dash = createDashboard({
      onOpenBox: (id) => openPane(id),
      onOpenAgent: (id, pane) => { void jumpToAgent(id, pane); },
      onAddBox: () => openBoxDialog(),
      onAddService: () => openSettingsModal('services'),
    });
  }
  return dash;
}

function startDashPolling() {
  if (dashTimer) return;
  dashTick = 0;
  const tick = async () => {
    try {
      const [services, snap] = await Promise.all([api.services(), api.servicesStatus()]);
      dash?.update({ services, serviceStatus: snap });
    } catch { dash?.update({ serviceStatus: null }); } // stale marker; last tiles stay painted
    if (dashTick % 6 === 0) { // infra readout every 60s
      try { dash?.update({ netbox: await nbx.summary() }); } catch {}
      try {
        const hosts = await pve.hosts();
        if (!hosts.length) {
          dash?.update({ containers: null, nodes: null });
        } else {
          // Independent fetches: node health still paints when the guest
          // rollup fails, and vice versa (the paint falls back per side).
          const [ctr, nds] = await Promise.allSettled([pve.linkedGuests(), pve.clusterNodes()]);
          dash?.update({
            containers: ctr.status === 'fulfilled' ? ctr.value : null,
            nodes: nds.status === 'fulfilled' ? nds.value : null,
          });
        }
      } catch {}
    }
    dashTick++;
  };
  void tick();
  dashTimer = setInterval(tick, 10000);
}

function stopDashPolling() {
  if (dashTimer) { clearInterval(dashTimer); dashTimer = null; }
}

function teardownDash() {
  stopDashPolling();
  dash?.destroy();
  dash = null;
}

// --- Stage panes: the layout model drives what the stage shows -------------
// Terminals are created into the hidden parking div and MOVED into panes by
// the renderer; undocked tabs return to parking. Parking is display:none —
// the same keep-alive contract as the old display:none tab toggling.

// Only DOCKED panes' overrides: the layout payload describes the stage, and a
// parked instance is not on it. What the stage persists and what the Previous
// stage keeps.
function dockedOverrides(): Record<string, string> {
  const sessions: Record<string, string> = {};
  for (const iid of panesOf(stageRoot)) {
    const s = paneSessions.get(iid);
    if (s) sessions[iid] = s;
  }
  return sessions;
}

function persistStage() {
  localStorage.setItem(STAGE_LAYOUT_KEY, serialize(stageRoot, focusedPaneId, dockedOverrides()));
}

function stageGrid(): HTMLElement { return app.querySelector('.stage-grid') as HTMLElement; }
function stageParking(): HTMLElement { return app.querySelector('.stage-parking') as HTMLElement; }

function ensureTab(id: string) {
  if (tabs.has(id)) return;
  const el = document.createElement('div');
  el.className = 'term';
  stageParking().appendChild(el);
  const box = boxFor(id);
  // The voice button mounts into this slot, which the pane header adopts on
  // every repaint — the button (and an in-flight recording) survives header
  // rebuilds because the slot element persists with the tab, not the header.
  const voiceMount = document.createElement('span');
  voiceMount.className = 'pane-voice-slot';
  const term = openTerminal(el, boxOfInstance(id), isLocalPane(id) ? 'local shell' : box?.label, {
    // Absent override = the box's configured session, i.e. today's attach.
    // The ordinal keys this viewer's PTY: pane #1 keeps the existing client id
    // (and with it the grace-window reattach), duplicates get their own.
    session: paneSessions.get(id),
    paneOrdinal: ordinalOfInstance(id),
    onSessionGone: () => paneSessionGone(id),
    mayFocus: terminalMayFocus,
    voiceMount,
    onConnState: (s) => { connStates.set(id, s); updatePaneHeaders(); },
    // Sticky Ctrl armed on the touch bar masks the next soft-keyboard character
    // here, then disarms — so the cap has to be repainted from the input path.
    // Only the armed→consumed transition can change it; repainting on every
    // keystroke would touch the DOM once per character typed.
    transformInput: (d) => {
      const wasArmed = stickyCtrl.armed;
      const out = stickyCtrl.transform(d);
      if (wasArmed) touchSyncCap?.();
      return out;
    },
    // While the composer is open, pane dictation lands in its draft instead
    // (inject=off round trip) — the operator edits, then Sends.
    voiceSink: () => (touchComposer?.isOpen() ? (t: string) => touchComposer?.appendDraft(t) : null),
    // Per-pane session for the mic's pane-kind probe; the Host Shell lets the
    // server name its own session.
    voiceSession: () => (isLocalPane(id) ? undefined : attachedSession(id)),
    voiceHint: () => paneVoiceHint(id),
  });
  tabs.set(id, { el, term, voiceMount });
  if (isLocalPane(id)) updateLocalDot();
}

// Content states a pane can show instead of a terminal. 'unknown' PVE state is
// sticky for a pane already showing its stopped panel — a failed/stale PVE read
// must never be read as "the guest started" (see pollStatus). Instance-keyed:
// the stickiness belongs to the pane that painted the panel.
const stoppedShown = new Set<string>();

function paneState(id: string): 'terminal' | 'stopped' | 'setup' {
  if (isLocalPane(id)) return 'terminal';
  const boxId = boxOfInstance(id);
  const pveState = latestStatus[boxId]?.proxmoxState;
  if (pveState === 'stopped') return 'stopped';
  if (pveState === 'unknown' && stoppedShown.has(id)) return 'stopped';
  if (blocksTerminal(latestSetups.find((s) => s.boxId === boxId)?.status)) return 'setup';
  return 'terminal';
}

// --- Instance ↔ box seam ---------------------------------------------------
// The stage's leaves, and every map keyed off them, hold INSTANCE ids; the box
// list, the status/series/setup caches and the API hold BOX ids. These four are
// the only translation, so a box id can never reach a pane-keyed map by accident.
const boxFor = (iid: string): Box | undefined => allBoxes.find((b) => b.id === boxOfInstance(iid));
const isLocalPane = (iid: string): boolean => boxOfInstance(iid) === '__local__';
function attachedSession(iid: string): string {
  return paneSessions.get(iid) ?? (boxFor(iid)?.sessionName || 'web');
}
// The session whose agent entry belongs to this pane (LOCAL_SESSION, from
// agentSwitcherList.ts, mirrors the server's hardcoded Host Shell session
// `local`, which keys the __local__ series' agents map). attachedSession() falls
// back to 'web' for the Host Shell (no box, no override), which names nothing
// in its agents map. Agent lookups only; the session picker keeps using
// attachedSession, and the local pane has no picker anyway.
function paneAgentSession(iid: string): string {
  return isLocalPane(iid) ? LOCAL_SESSION : attachedSession(iid);
}
// Pre-press hint for the mic: the status snapshot already carries each
// session's active-pane command (paneCmd), so the idle tooltip can say which
// flow a press will take. A hint only, up to 30 s stale — the press-time
// verdict (POST pane-kind) decides. The Host Shell has no status entry.
function paneVoiceHint(iid: string): 'claude' | null {
  if (isLocalPane(iid)) return null;
  const s = latestStatus[boxOfInstance(iid)]?.sessions?.find((x) => x.name === attachedSession(iid));
  const cmd = (s?.paneCmd || '').toLowerCase();
  return cmd === 'claude' || cmd.startsWith('claude-') ? 'claude' : null;
}
// Docked panes plus parked tabs — a parked duplicate still holds its PTY and
// its ordinal, so both count for session adoption and ordinal reuse.
function instancesOfBox(boxId: string): string[] {
  return [...new Set([...panesOf(stageRoot), ...tabs.keys()])].filter((iid) => boxOfInstance(iid) === boxId);
}
function closeTabsForBox(boxId: string, opts?: { keepPane?: boolean }) {
  for (const iid of instancesOfBox(boxId)) closeTab(iid, opts);
}

const settingUpPollers = new Map<string, { start: () => void; stop: () => void }>();

function clearSettingUpPanel(id: string) {
  settingUpPollers.get(id)?.stop();
  settingUpPollers.delete(id);
}

function paneContentFor(id: string): HTMLElement {
  const state = paneState(id);
  const box = boxFor(id);
  stoppedShown.delete(id);
  if (state === 'stopped' && box) {
    closeTab(id, { keepPane: true });
    stoppedShown.add(id);
    return buildStoppedPanel(box);
  }
  if (state === 'setup' && box) {
    closeTab(id, { keepPane: true });
    return buildSettingUpPanel(box, id);
  }
  ensureTab(id);
  return tabs.get(id)!.el;
}

function paneHeaderModelFor(id: string): PaneHeaderModel {
  const box = boxFor(id);
  const boxId = boxOfInstance(id);
  // Latest health sample carries every session's agent entry; the header picks
  // its own pane's session out of it. The picker rows show no agent state.
  const model = paneHeaderModel({
    local: isLocalPane(id),
    label: isLocalPane(id) ? 'Host Shell' : box?.label ?? boxId,
    user: box?.user,
    host: box?.host,
    status: latestStatus[boxId],
    agents: latestAgents(latestSeries[boxId]),
    conn: connStates.get(id),
    state: paneState(id),
    // The chip indexes `agents` by this; for a real box it is the attached
    // session (which also drives the picker), for the Host Shell 'local'.
    sessionName: paneAgentSession(id),
    // The box's own session stays in the picker whatever session this pane is
    // on, so there is always a row that leads back to it.
    configuredSession: isLocalPane(id) ? undefined : (box?.sessionName || 'web'),
    // phoneCtl is created in start(); before that there is no stage to paint,
    // so the `?? false` is a boot-order guard, not a default policy.
    phone: phoneCtl?.matches() ?? false,
  });
  // Start rows go after the session and window rows, only where the model
  // offers a picker at all (never phone mode, never the Host Shell).
  const projects = workerProjects.get(boxId);
  if (!model.targets || isLocalPane(id) || !projects?.length) return model;
  return { ...model, targets: { ...model.targets, options: [...model.targets.options, ...startTargetsOf(projects)] } };
}

// Re-read the box's worker projects as its picker is reached for; repaints the
// headers when the answer lands. One read per box at a time.
function refreshWorkerProjects(boxId: string): Promise<void> {
  const inFlight = workerProjectReads.get(boxId);
  if (inFlight) return inFlight;
  const gen = workerReadGen;
  const read = workersApi.get(boxId).then(
    (r) => { if (gen === workerReadGen) workerProjects.set(boxId, r.workers.projects.map((p) => ({ name: p.name }))); },
    () => { if (gen === workerReadGen) workerProjects.delete(boxId); },
  ).finally(() => {
    if (workerProjectReads.get(boxId) === read) workerProjectReads.delete(boxId);
    if (gen === workerReadGen) updatePaneHeaders();
  });
  workerProjectReads.set(boxId, read);
  return read;
}

// A start row was picked: start a worker in its project, then point this pane
// at the new session through the same pane-local override a picked session
// uses. A failure is shown where a picker kill failure is.
async function startWorker(id: string, t: SessionTarget) {
  if (startingPanes.has(id) || !t.project) return;
  startingPanes.add(id);
  const gen = workerReadGen;
  // The start takes seconds: say it began, so the pick does not look ignored.
  showToast(`Starting Claude in ${t.project}…`);
  try {
    const { session } = await workersApi.start(boxOfInstance(id), t.project);
    // Logged out, or undocked, while the start ran: the worker is up, but there
    // is no pane left to move.
    if (gen === workerReadGen && panesOf(stageRoot).includes(id)) switchPaneSession(id, session);
  } catch (e: any) {
    if (gen === workerReadGen) showToast(e?.message || 'start failed', 'error');
  } finally {
    startingPanes.delete(id);
  }
}

// The picker's New session row was submitted: make the session on the box,
// THEN point this pane at it. The order is load-bearing: the terminal attaches
// to a session it does not own by exact target and never creates it, so a
// switch first would close the pane with 4005. Pane-local like any pick: the
// box's default session is not touched. A failure is shown where a picker kill
// failure is, and rethrown so the row hands its field back.
async function createPaneSession(id: string, name: string): Promise<void> {
  dropLayoutCheck(id); // the operator moves this pane: a layout select no longer does
  setPaneNotice(id, null); // nor does its notice stand
  try {
    await api.createSession(boxOfInstance(id), name);
  } catch (e: any) {
    showToast(e?.message || 'create failed', 'error');
    throw e;
  }
  // Undocked while the create ran: the session is up, but there is no pane
  // left to move.
  if (panesOf(stageRoot).includes(id)) switchPaneSession(id, name);
}

// Point THIS pane at another session — pane-local by spec decision 3: no
// PATCH, no group close, other panes and browsers untouched. The box's
// configured sessionName is Edit-modal business now. closeTab(keepPane)
// drops only this instance's PTY; the repaint reopens it on the override.
function switchPaneSession(iid: string, name: string) {
  if (attachedSession(iid) === name) return;
  if (!isSwitchableSession(name)) { updatePaneHeaders(); return; }
  if (name === (boxFor(iid)?.sessionName || 'web')) paneSessions.delete(iid);
  else paneSessions.set(iid, name);
  closeTab(iid, { keepPane: true });
  repaintStage();
  fastStatusPoll(boxOfInstance(iid));
}

// Boxes with a default change in flight: a second star on the same box is
// ignored until the first has settled, so two PATCHes never race.
const defaultingBoxes = new Set<string>();

// A star in the pane picker was clicked: make `t.session` the box's default
// session and move nothing. The write is the one Edit Box's Save makes, PATCH
// /api/boxes/:id from this browser session, carrying only the session name.
//
// Every pane of the box in this browser keeps the session it shows
// (overrideAfterDefaultChange), in two steps, so that no moment in between is
// a wrong state:
//
// 1. Before the request: each pane with no pick of its own is pinned to the
//    old default, and the layout is saved. A pin naming the session a pane
//    already shows changes nothing whatever happens next, so a reload, a
//    logout or a repaint while the request is out finds every pane where it
//    was. (Rewriting everything up front, and saving only after the answer,
//    let a reload in that window bring the pane back on the new default.)
// 2. After a successful answer: a pane whose override names the new default
//    drops it, since it now follows the default again.
//
// A failed request does not say the server did not apply it: the answer can be
// lost, and a page being reloaded has its request aborted under it (that abort
// once ran the undo below and saved the layout without the pins, on the way
// out). So a failure asks the server what the default is now. Still the old
// one: the star failed, and only the pins this call added are undone, and only
// where they still stand, since a pick the operator made in another pane
// meanwhile is theirs. The new one: it was applied after all, and this is the
// success path. No answer either: nothing is undone, because a pin naming the
// session a pane already shows is the one state that is right both ways.
//
// The server drops every terminal of the box when the default changes, and a
// socket it closes is counted by the pane as a failure ("[disconnected —
// retrying…]"). So this browser closes those terminals itself first, and
// again once the PATCH has answered (a repaint in between may have reopened
// one), and only then repaints: each pane reconnects once, by its own doing.
//
// Another browser, tab or device with no pick of its own follows the new
// default, as after an Edit Box change. That is the limit of "nothing moves".
async function makeDefaultSession(id: string, t: SessionTarget): Promise<void> {
  const boxId = boxOfInstance(id);
  const box = boxFor(id);
  if (!box || t.kind !== 'session' || !isSwitchableSession(t.session)) return;
  const old = box.sessionName || 'web';
  const next = t.session;
  if (next === old || defaultingBoxes.has(boxId)) return;
  defaultingBoxes.add(boxId);
  // Logout tears the workspace down and clears every override; an answer that
  // lands after it has nothing left to repaint. The pins are already saved.
  const gen = workerReadGen;
  const pinned: string[] = [];
  for (const iid of instancesOfBox(boxId)) {
    if (paneSessions.has(iid)) continue;
    paneSessions.set(iid, old);
    pinned.push(iid);
  }
  persistStage();
  closeTabsForBox(boxId, { keepPane: true });
  let failure: string | null = null;
  // The default the server holds once this is over; null when it would not say.
  let now: string | null = null;
  try {
    let updated: Box | undefined;
    try {
      updated = await api.updateBox(boxId, { sessionName: next });
    } catch (e: any) {
      failure = e?.message || 'could not change the default session';
      try { updated = (await api.boxes()).find((b) => b.id === boxId); } catch { /* no answer: `now` stays null */ }
    }
    if (updated) {
      now = updated.sessionName || 'web';
      // Before any repaint: attachedSession reads the default off this list.
      const fresh = updated;
      if (gen === workerReadGen) allBoxes = allBoxes.map((b) => (b.id === boxId ? fresh : b));
    }
  } finally {
    defaultingBoxes.delete(boxId);
  }
  if (gen !== workerReadGen) return;
  if (now !== next) {
    if (now === old) for (const iid of pinned) if (paneSessions.get(iid) === old) paneSessions.delete(iid);
    showToast(failure ?? 'could not change the default session', 'error');
  } else {
    // Every instance as it stands now, a pane docked while the request was out
    // included: each keeps the session it shows under the new default.
    for (const iid of instancesOfBox(boxId)) {
      const keep = overrideAfterDefaultChange(old, next, paneSessions.get(iid));
      if (keep === undefined) paneSessions.delete(iid);
      else paneSessions.set(iid, keep);
    }
    showToast(`${next} is now the default session`);
  }
  closeTabsForBox(boxId, { keepPane: true });
  repaintStage();
  void refresh();
}

// The server answered that this pane's session is not on the box and is not
// the terminal's to create (TERM_NO_SESSION_CODE): a worker whose agent exited,
// a session killed here or on the box, an override restored from a saved layout
// after its session ended. Attaching used to recreate it, which left a plain
// shell on the box under a worker's name. The pane goes back to the box's own
// session, the one the terminal does create. A pane a layout select put on that
// session, whose check is still out, gets the layout's session notice
// (raiseLayoutNotice) in place of the corner message; the check ends here
// (dropLayoutCheck, which detaches one whose window route is out).
function paneSessionGone(iid: string) {
  const gone = paneSessions.get(iid);
  if (!gone) return;
  const check = layoutChecks.get(iid);
  dropLayoutCheck(iid);
  paneSessions.delete(iid);
  closeTab(iid, { keepPane: true });
  if (!panesOf(stageRoot).includes(iid)) return; // a parked pane: nothing to reopen or to say
  const own = boxFor(iid)?.sessionName || 'web';
  if (check && check.saved.session === gone) raiseLayoutNotice(iid, check, { kind: 'session', session: gone, on: own, worker: WORKER_SESSION_RE.test(gone) });
  else showToast(`${gone} has ended. This pane is back on ${own}.`);
  repaintStage();
  void pollStatus(); // the list this pane's picker shows still has the old session
}

// The session a pane shows once its Reconnect has killed the one it shows now
// (a pane on the box's own session is not asked: that is the box's reconnect).
function reconnectTarget(iid: string): string {
  const box = boxOfInstance(iid);
  const others = instancesOfBox(box).filter((o) => o !== iid).map((o) => attachedSession(o));
  return sessionAfterReconnect(boxFor(iid)?.sessionName || 'web', attachedSession(iid), others);
}

// Kill a session or window from the pane header's picker. Nothing is removed
// locally on the strength of the call — the route re-probes the box before it
// answers, so ONE poll afterwards is authoritative. Killing the session this
// pane is attached to is allowed under the same uniform rule as every other
// row: the PTY drops and the pane reconnects. The box's own session (and a
// duplicate pane's `<configured>-N`) is recreated empty by the attach path's
// `new-session -A`, which is what the Reconnect cap already does to it; any
// other session stays gone and the pane goes back to the box's own
// (paneSessionGone).
async function killTarget(id: string, t: SessionTarget) {
  // Defense in depth alongside api.ts's own windowId !== undefined fix: a
  // malformed window target with no id must never fall back to killing the
  // whole session it belongs to.
  if (t.kind === 'window' && !t.windowId) throw new Error('missing window id');
  // A start row names no session (its session is ''); canKillTarget gives it no
  // ×, and this keeps an empty name from ever reaching the kill route.
  // Nor does the create row.
  if (t.kind === 'start' || t.kind === 'create') throw new Error('nothing to kill');
  try {
    await api.killTarget(boxOfInstance(id), t.session, t.kind === 'window' ? t.windowId : undefined);
  } catch (e: any) {
    // The pane header has no per-widget error surface the way the Edit Box
    // modal's sessionHint does — sessionPicker.ts's own onKill catch swallows
    // silently ("the surface reports"), so without this a 409 (setup still
    // running), a 502 (the row vanished between poll and click) or a network
    // error after a confirmed destructive click produced no feedback at all.
    showToast(e?.message || 'kill failed', 'error');
    throw e;
  }
  await pollStatus();
}

// Act on a pane-header dropdown pick. A window in the pane's ATTACHED session
// is the cheap case: select-window alone, no pane-local override, no PTY kill
// — every client attached to that session follows on its own. A pick in
// another session needs both, window first: switchPaneSession drops this
// pane's own PTY, so selecting the window beforehand means the reopen lands
// already on it.
//
// The cross-session window pick holds the box's acknowledgements like a jump
// (seenHold, beginWindow): the switch repaints at once against a series that
// still shows the picked session's OLD window in front, and reportSeen would
// acknowledge the done agents of the window the pick just moved away from,
// never shown. The hold is taken before the select and settled after it; a
// refused or failed select moved nothing and cancels it at once.
async function selectTarget(id: string, t: SessionTarget) {
  // The create row opens its own field in the picker and is never a pick.
  if (t.kind === 'create') return;
  // Any other row moves this pane, so what a layout select would still put in front here is
  // dropped first; a window pick moves every pane on that session, so theirs go too. The pick wins
  // over every check that has not sent its route (dropLayoutCheck keeps the hold of one that has).
  // So does this pane's notice: what the layout found missing is no longer what the pane is for.
  dropLayoutCheck(id);
  setPaneNotice(id, null);
  if (t.kind === 'window') dropLayoutChecksShowing(boxOfInstance(id), t.session);
  // A start row is an action, not a place: its session is '' until the start answers.
  if (t.kind === 'start') { await startWorker(id, t); return; }
  const crossing = attachedSession(id) !== t.session;
  if (t.kind === 'window' && t.windowId) {
    const box = boxOfInstance(id);
    const hold = crossing ? seenHold.beginWindow(box, t.session, t.windowId) : 0;
    try {
      // The session goes with the id: a grouped session shares its windows, so
      // the id alone does not name one session (see buildSelectWindowRemote).
      await api.selectWindow(box, t.session, t.windowId);
    } catch {
      if (crossing) seenHold.cancel(box, hold);
      // The window vanished between the poll and the click (502) or the box is
      // mid-setup (409): repaint so the select snaps back rather than showing a
      // switch that never happened.
      updatePaneHeaders();
      return;
    }
    if (crossing) {
      seenHold.settle(box, hold, true, Date.now());
      switchPaneSession(id, t.session);
      void pollStatusAfter();
      return;
    }
  }
  if (crossing) { switchPaneSession(id, t.session); return; }
  // Same session: nothing was persisted, so the header only moves once the
  // status snapshot does. ONE poll is enough and it is authoritative — the
  // route re-probes this box before it answers, so by the time we get here the
  // cached snapshot already names the new active window. (This used to call
  // fastStatusPoll, which was worse than useless here: /api/status serves a
  // cache that only refreshes on the poll interval, so the loop re-read the
  // same stale snapshot every 3s, its exit condition — a paneState change — is
  // one a window switch structurally never produces, and starting it cancelled
  // any lifecycle fast-poll the user was watching.)
  if (t.kind === 'window') void pollStatus();
  else updatePaneHeaders();
}

function updatePaneHeaders() {
  for (const [id, h] of paneHeaders) h.update(paneHeaderModelFor(id));
  // The mic's idle tooltip reads paneVoiceHint off this same snapshot, and the
  // button lives in the pane's own voice slot rather than in the header the
  // loop above rebuilds — so it is repainted here explicitly.
  for (const [, t] of tabs) t.term.refreshHint();
  for (const [id, ctl] of paneLifecycles) ctl.update({ paneState: paneState(id), pveState: latestStatus[boxOfInstance(id)]?.proxmoxState, template: latestStatus[boxOfInstance(id)]?.proxmoxTemplate });
}

function paneHooks(): PaneHooks {
  return {
    contentFor: (id) => paneContentFor(id),
    headerFor: (id, split) => {
      const model = paneHeaderModelFor(id);
      const terminalPane = paneState(id) === 'terminal';
      const built = buildPaneHeader(model, {
        // Stopped/setting-up panes keep the identity half only — their panels
        // own the actions (spec). Undock stays: a non-terminal pane must
        // remain removable from a split. The refresh aria-label deliberately
        // differs from the sidebar row's `Reconnect ${label}` — an identical
        // accessible name would trip Playwright strict mode.
        ...(terminalPane ? { wantRefresh: true } : {}),
        // The model is the single authority on whether a switch is on offer
        // (non-local terminal pane): gate the callback on it rather than
        // re-encoding that rule here.
        ...(model.targets ? {
          onSelectTarget: (t: SessionTarget) => void selectTarget(id, t),
          // Same gate as the callback above: the model decides whether a switch
          // is on offer, so a pane with no dropdown never probes for one.
          onWillOpenTarget: (opts?: { waitMs?: number }) => {
            void refreshWorkerProjects(boxOfInstance(id));
            return freshProbe.refresh(boxOfInstance(id), opts);
          },
          onKillTarget: (t: SessionTarget) => killTarget(id, t),
          onCreateSession: (name: string) => createPaneSession(id, name),
          onMakeDefault: (t: SessionTarget) => void makeDefaultSession(id, t),
        } : {}),
        ...(split ? { onUndock: () => undockBox(id), undockLabel: `Undock ${model.title}` } : {}),
      });
      // The header's Reconnect cap gets the same two-click guard as the sidebar
      // rows. Keyed per pane, so arming one pane's cap does not arm another's.
      if (built.refreshBtn) {
        wireReconnectButton(built.refreshBtn, `pane:${id}`, `${model.title} terminal`, async () => {
          if (isLocalPane(id)) await api.reconnectLocalShell();
          else if (paneSessions.has(id)) {
            // Both read before the kill: the answer belongs to the session the
            // operator confirmed, whatever the pane is pointed at by the time
            // the route answers.
            const killed = attachedSession(id);
            const next = reconnectTarget(id);
            try {
              await api.killTarget(boxOfInstance(id), killed);
            } catch (e: any) {
              // Unlike the box-level reconnectBox path, this session kill can
              // fail outright (502 unreachable, 409 mid-setup) with nothing
              // else to fall back on — surface it, same as the header
              // dropdown's own killTarget, and skip the close/repaint below
              // rather than tearing the PTY down for a kill that never
              // happened on the box.
              showToast(e?.message || 'reconnect failed', 'error');
              return;
            }
            // The session is gone, and the pane goes back to the box's own
            // one rather than to a new session under the killed name.
            if (next !== killed && paneSessions.get(id) === killed) {
              paneSessions.delete(id);
              void pollStatus(); // the picker's list still has the killed session
            }
          } else await api.reconnectBox(boxOfInstance(id));
          closeTab(id, { keepPane: true });
          repaintStage();
        }, () => {
          const from = attachedSession(id);
          const to = reconnectTarget(id);
          if (isLocalPane(id) || !paneSessions.has(id) || to === from) return null;
          return {
            idle: `Reconnect: kills ${from} and puts this pane on ${to}`,
            armed: `Click again to kill ${from} and go to ${to}`,
          };
        });
      }
      if (terminalPane) {
        ensureTab(id);
        built.voiceSlot.append(tabs.get(id)!.voiceMount);
      }
      paneHeaders.set(id, built);
      syncPaneNotices(); // this pane's notice, if it has one, into the new header's slot
      // Move gesture (spec decision 4): the header's identity strip drags the
      // pane; sidebar rows spawn. dragstart only fires on an actual drag, so
      // the picker and buttons inside stay clickable. dragSourceId is the REAL
      // instance id — dropTargets exempts a docked pane from the cap (a move
      // never grows the pane count).
      const idStrip = built.el.querySelector('.pane-header-id') as HTMLElement;
      idStrip.draggable = true;
      idStrip.addEventListener('dragstart', (e) => {
        dragSourceId = id;
        e.dataTransfer?.setData('text/x-tmuxifier-pane', id);
        if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
      });
      idStrip.addEventListener('dragend', () => {
        dragSourceId = null;
        app.querySelector('#stage')?.classList.remove('dragging');
      });
      // Proxmox-linked boxes only: the local shell has no container, and an
      // unlinked box has nothing for these keys to act on.
      const linked = boxFor(id)?.proxmox;
      if (!isLocalPane(id) && linked) {
        const ctl = buildPaneLifecycle({
          boxId: boxOfInstance(id),
          onOpenJobLog: (jobId) => openProxmoxHub({
            openBox,
            openEditBox: (boxId) => { const target = allBoxes.find((item) => item.id === boxId); if (target) openBoxDialog(target); },
            onBoxLinked: () => { void refresh(); },
          }, jobId ? { lifecycleJobId: jobId } : { tab: 'Guests', focusBoxId: boxOfInstance(id) }),
          onSettled: () => { fastStatusPoll(boxOfInstance(id)); },
        });
        ctl.update({ paneState: paneState(id), pveState: latestStatus[boxOfInstance(id)]?.proxmoxState, template: latestStatus[boxOfInstance(id)]?.proxmoxTemplate });
        built.lifecycleSlot.append(ctl.el);
        paneLifecycles.set(id, ctl);
      }
      return built.el;
    },
    onFocus: (id) => { if (focusedPaneId !== id) { focusedPaneId = id; syncPaneFocus(); persistStage(); } },
    onRatio: (path, divider, firstShare, phase) => {
      stageRoot = setRatio(stageRoot, path, divider, firstShare);
      if (stageRoot != null) applyRatios(stageGrid(), stageRoot);
      if (phase === 'commit') { refitActiveTerminals(); persistStage(); }
      else requestAnimationFrame(refitActiveTerminals);
    },
    onToggleOrientation: (path) => { stageRoot = toggleOrientation(stageRoot, path); repaintStage(); },
  };
}

// Focus paint without a full re-render (a re-render moves terminal DOM).
function syncPaneFocus() {
  const split = panesOf(stageRoot).length > 1;
  stageGrid().querySelectorAll<HTMLElement>('.stage-pane').forEach((p) => {
    p.classList.toggle('focused', split && p.dataset.paneId === focusedPaneId);
  });
  highlightStage();
  noteFocusedSession();
}

// The switcher's MRU "use": the agent pane on screen in the focused docked pane
// changed, by any path: the key is the `focused` agent pane of that pane's
// session (focusedAgentKey), and a session with none bumps nothing.
// focusedPaneId is assigned in many places and the focused agent pane moves
// with the series, so this runs in exactly three: the last line of
// repaintStage(), of syncPaneFocus() and of repaintFromSeries(). While a jump
// holds the box (seenHold), the series in hand names the pane being LEFT, so
// nothing is bumped until fresh data shows where the jump landed.
function noteFocusedSession() {
  const iid = focusedPaneId;
  if (!iid || !panesOf(stageRoot).includes(iid)) { lastFocusPair = ''; return; }
  const box = boxOfInstance(iid);
  if (seenHold.held(box)) return;
  const key = focusedAgentKey(box, latestAgents(latestSeries[box]), paneAgentSession(iid));
  const pair = `${iid}\n${key ?? ''}`;
  if (pair === lastFocusPair) return;
  lastFocusPair = pair;
  if (key === null) return;
  agentMru = bumpMru(agentMru, key);
  try { localStorage.setItem(MRU_STORAGE_KEY, JSON.stringify(agentMru)); } catch { /* per-viewer convenience only */ }
}

function destroyPaneLifecycles() {
  for (const [, ctl] of paneLifecycles) ctl.destroy();
  paneLifecycles.clear();
}

// Mirrors destroyPaneLifecycles(): each header's picker holds a document-level
// click listener (closes the popup on an outside click), which survives its
// DOM being detached or replaced — only destroy() removes it. Called from
// every path that discards headers: repaintStage() and workspace teardown
// (logout / session-expiry).
function destroyPaneHeaders() {
  for (const [, h] of paneHeaders) h.destroy();
  paneHeaders.clear();
  syncPaneNotices(); // a notice's popover holds a document listener too; headerFor mounts it again
}

// Whether the touch key bar is actually on screen. Phone LAYOUT starts at
// max-width 720px, but the key bar additionally requires `pointer: coarse` — so
// a desktop window dragged narrow is in phone mode with NO bar. Adopting the mic
// into a display:none bar there would hide it outright; the pane header (which
// phone mode keeps) holds it instead. Asking the DOM rather than re-declaring the
// media query in JS keeps style.css the single authority on that threshold.
function touchBarShown(): boolean {
  const bar = touchMicSlot?.parentElement;
  return !!bar && getComputedStyle(bar).display !== 'none';
}

// Whether a terminal may take the keyboard now: not from behind an open modal, where what the
// operator is typing, and the Enter after it, would go to the box. Asked by a stage repaint
// (repaintStage) and by a terminal's own jobs that end some time after they began, an upload and
// a dictation (terminal.ts, `mayFocus`). A refusal is held for the close (onModalClosed below).
// Not asked by the calls that follow a press of the operator's (a jump, the pane-focus chord, the
// phone composer's key), which focus the terminal directly.
function terminalMayFocus(): boolean {
  if (!modalOpen()) return true;
  stageFocusHeld = true;
  return false;
}

// A focus refused while a modal was open (terminalMayFocus). Before that rule a repaint took the
// focus out of the modal into the terminal, and a close that found its opener gone (a header or a
// sidebar row the repaint drew again) left it there. So a close that leaves the focus nowhere,
// with no modal left, gives the focused pane's terminal its focus then; a close whose focus went
// somewhere (its opener, a modal under it) forgets the held focus, as that close took the focus
// from the terminal before.
let stageFocusHeld = false;
onModalClosed((open) => {
  const active = document.activeElement;
  if (active && active !== document.body) { stageFocusHeld = false; return; }
  if (open > 0 || !stageFocusHeld) return;
  stageFocusHeld = false;
  if (focusedPaneId) tabs.get(focusedPaneId)?.term.focus();
});

function repaintStage() {
  destroyPaneHeaders(); // their pickers' document listeners would outlive the DOM otherwise; headerFor re-registers survivors
  destroyPaneLifecycles(); // their pollers and arm timers would outlive the DOM otherwise
  const grid = stageGrid();
  // What this repaint will actually put on screen. On phone that is the single
  // focused pane, not every pane in the layout — keying the cleanups below on
  // panesOf() there would leave a parked pane's setup poller running against DOM
  // that was never rendered, and its stoppedShown entry stale. Desktop is
  // unchanged: the two sets coincide when every pane is rendered.
  const rendered = stageRoot != null && phoneCtl?.matches()
    ? [phonePaneOf(stageRoot, focusedPaneId)!]
    : panesOf(stageRoot);
  // Panels that lost their pane (or whose box left setup) must stop polling.
  for (const [id] of settingUpPollers) {
    if (!rendered.includes(id) || paneState(id) !== 'setup') clearSettingUpPanel(id);
  }
  for (const id of [...stoppedShown]) {
    if (!rendered.includes(id)) stoppedShown.delete(id);
  }
  // A pane undocked or replaced since a layout select is no longer that layout's to move.
  for (const iid of [...layoutChecks.keys()]) if (!panesOf(stageRoot).includes(iid)) dropLayoutCheck(iid);
  // A notice stands while its pane is docked and shows the session it was raised on: the saved
  // one, or for a session notice the box's own, which the pane went to. Whatever moved the pane
  // (an undock, a pick, a jump, a Reconnect) took the notice's subject with it. The headers this
  // repaint builds mount what is left.
  for (const [iid, e] of [...paneNotices]) {
    const on = e.notice.kind === 'session' ? e.notice.on : e.saved.session;
    if (!panesOf(stageRoot).includes(iid) || paneAgentSession(iid) !== on) paneNotices.delete(iid);
  }
  // Park every tab first so replaceChildren() can't orphan a live terminal.
  for (const t of tabs.values()) stageParking().appendChild(t.el);
  // Phone chrome that only means something with a pane on stage (the pane
  // switcher, the terminal key bar) keys off this; desktop has no rule for it.
  app.querySelector('.layout')?.classList.toggle('stage-empty', stageRoot == null);
  if (stageRoot == null) {
    grid.replaceChildren();
    grid.style.gridTemplateColumns = '';
    grid.style.gridTemplateRows = '';
    const d = ensureDash();
    grid.append(d.el);
    d.update({ boxes: allBoxes, status: latestStatus, series: latestSeries });
    startDashPolling();
  } else {
    stopDashPolling();
    if (phoneCtl?.matches()) {
      // Phone: one pane, full screen. The split tree in stageRoot (and its
      // persisted form) is untouched — this renders a one-leaf view of it.
      const pid = rendered[0]; // phonePaneOf, already computed above
      focusedPaneId = pid;
      renderStagePanes(grid, pid, pid, paneHooks());
      // The mic moves out of the pane header into the key bar, where a thumb can
      // reach it. Desktop repaints re-adopt it into the header (headerFor), so
      // the element simply moves back when the media query flips.
      //
      // replaceChildren, never append: only the RENDERED pane's headerFor runs on
      // phone, so a parked pane's mount is never reclaimed by its own header and
      // would pile up here — three switches would stack three live mic buttons,
      // and a tap could start recording into an invisible pane. Clearing when the
      // focused pane has no tab covers the setup/stopped panels, whose
      // paneContentFor already closeTab'd it.
      if (touchMicSlot && touchBarShown()) {
        const vm = tabs.get(pid)?.voiceMount;
        if (vm) touchMicSlot.replaceChildren(vm); else touchMicSlot.replaceChildren();
      }
    } else {
      renderStagePanes(grid, stageRoot, focusedPaneId, paneHooks());
    }
  }
  lastPaneStates = panesOf(stageRoot).map((id) => `${id}:${paneState(id)}`).join('|');
  refitActiveTerminals();
  highlightStage();
  persistStage();
  // Never from behind an open modal (terminalMayFocus): the focus is held for the close instead.
  if (focusedPaneId && terminalMayFocus()) tabs.get(focusedPaneId)?.term.focus();
  filterAndPaint(); // dock-button visibility and row highlights track the layout
  syncPhoneSwitch();
  reportSeen(); // a pane that just came on screen showing `done` is now seen
  noteFocusedSession();
}

// Top-bar pane switcher: lists every docked pane; disabled when there is
// nothing to switch. Desktop never sees it (CSS hides the bar).
function syncPhoneSwitch() {
  const sel = app.querySelector('#phone-switch') as HTMLSelectElement | null;
  if (!sel) return;
  const panes = panesOf(stageRoot);
  sel.replaceChildren(...panes.map((id) => {
    const o = document.createElement('option');
    o.value = id;
    // Two panes of one box would otherwise be indistinguishable rows; the
    // override (when there is one) is what tells them apart.
    const base = isLocalPane(id) ? 'Host Shell' : (boxFor(id)?.label ?? boxOfInstance(id));
    const ov = paneSessions.get(id);
    o.textContent = ov ? `${base} · ${ov}` : base;
    return o;
  }));
  sel.disabled = panes.length < 2;
  if (focusedPaneId) sel.value = focusedPaneId;
}

function dockBox(id: string, drop: DropSpec) {
  stageRoot = movePane(stageRoot, id, drop);
  focusedPaneId = id;
  repaintStage();
}

// One duplicateBox() in flight per box: the whole point of this function is
// an await (see below), and two rapid duplicate actions on the same box that
// both pass the entry checks before either resolves would either mint the
// same ordinal twice (the second just relocates the first's pane) or blow
// past MAX_PANES if the cap moved between them. duplicating gates re-entry;
// the cap is re-checked below for the same straddling-the-await reason.
const duplicating = new Set<string>();

// Dock a SECOND pane of an already-docked box (spec: adopt-then-create).
// Async: the session list refreshes through freshProbe first, so adoption
// doesn't act on the 30s cache; refresh() resolves on its wait cap even when
// the probe is slow, and a failed probe falls back to the cached snapshot.
async function duplicateBox(boxId: string, drop: DropSpec | { kind: 'replace'; paneId: string }) {
  const box = allBoxes.find((b) => b.id === boxId);
  if (!box) return;
  if (drop.kind !== 'replace' && panesOf(stageRoot).length >= MAX_PANES) return;
  if (duplicating.has(boxId)) return;
  duplicating.add(boxId);
  try {
    try { await freshProbe.refresh(boxId); } catch { /* cached snapshot */ }
    // Re-check: the await above is exactly the window a second call could
    // have docked into, so the entry check alone is not enough.
    if (drop.kind !== 'replace' && panesOf(stageRoot).length >= MAX_PANES) return;
    // The replace target can vanish (undocked elsewhere) during that same
    // await. Bail before an override/focus ever get set for this duplicate's
    // iid — stranding them on a pane that never gets docked helps no one.
    if (drop.kind === 'replace' && !panesOf(stageRoot).includes(drop.paneId)) return;
    const configured = box.sessionName || 'web';
    const live = (latestStatus[boxId]?.sessions ?? []).map((s) => s.name).filter(Boolean);
    const shown = instancesOfBox(boxId).map((iid) => attachedSession(iid));
    const session = chooseDuplicateSession(configured, live, shown);
    const iid = instanceId(boxId, nextOrdinal(boxId, instancesOfBox(boxId)));
    // A re-minted ordinal (the pane that held it before was undocked/closed
    // and its override never got cleaned up — see closeTab below) must not
    // resurrect a STALE override just because this new duplicate happens to
    // land on the configured session: clear unconditionally first.
    paneSessions.delete(iid);
    if (session !== configured) paneSessions.set(iid, session);
    if (drop.kind === 'replace') {
      stageRoot = replacePane(stageRoot, drop.paneId, iid);
      focusedPaneId = iid;
      repaintStage();
    } else dockBox(iid, drop);
  } finally {
    duplicating.delete(boxId);
  }
}

function undockBox(id: string) {
  stageRoot = undockPane(stageRoot, id);
  if (focusedPaneId === id) focusedPaneId = panesOf(stageRoot)[0] ?? null;
  repaintStage();
}

// Both marks are always in the key; style.css shows the one for the other mode.
const MODE_ICONS = '<svg class="mode-icon mode-icon-sun" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="2.9"/><path d="M8 1.2v1.6M8 13.2v1.6M1.2 8h1.6M13.2 8h1.6M3.2 3.2l1.1 1.1M11.7 11.7l1.1 1.1M12.8 3.2l-1.1 1.1M4.3 11.7l-1.1 1.1"/></svg>'
  + '<svg class="mode-icon mode-icon-moon" viewBox="0 0 16 16" aria-hidden="true"><path d="M13.6 9.6A6 6 0 0 1 6.4 2.4a6 6 0 1 0 7.2 7.2z"/></svg>';

// One save at a time, so two quick presses reach the server in the order they
// were made and the last one is what every other browser follows.
let modeSave: Promise<unknown> = Promise.resolve();
function toggleMode(): void {
  const mode = otherMode(currentMode());
  applyMode(mode);
  modeSave = modeSave
    .then(() => api.patchUiSettings({ mode }))
    .catch(() => showToast('Could not save the mode to the server. It applies in this browser for now.', 'error'));
}

async function renderDashboard() {
  if (pollInterval) clearInterval(pollInterval);
  const sidebarCollapsed = localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === '1';
  app.innerHTML = `<div class="layout${sidebarCollapsed ? ' sidebar-collapsed' : ''}">
      <aside class="sidebar">
        <h1 class="sr-only">tmuxifier</h1>
        <div class="brand">
          <button id="home" class="brand-home" type="button" title="Standby dashboard" aria-label="Standby dashboard"><img src="${themedLogo()}" alt="" /><span class="brand-name">tmuxifier</span></button>
          <button id="mode-toggle" class="mode-toggle" type="button" title="${modeToggleLabel(currentMode())}" aria-label="${modeToggleLabel(currentMode())}">${MODE_ICONS}</button>
          <div class="brand-actions">
            <button id="sidebar-toggle" class="sidebar-toggle" type="button" title="${sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}" aria-label="${sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}" aria-expanded="${sidebarCollapsed ? 'false' : 'true'}">${railIcon('collapse')}</button>
            <button id="settings" type="button" title="Settings" aria-label="Settings">${railIcon('settings')}</button>
            <button id="logout" type="button" title="Log out" aria-label="Log out">${railIcon('logout')}</button>
          </div>
        </div>
        ${railNavHtml({ agentMail: agentMailEnabled })}
        <div id="fleet-bar" class="fleet-bar" hidden></div>
        <div class="search-row">
          <div class="search-wrap">
            <input id="search" class="search" type="text" placeholder="Search…" aria-label="Search boxes" autocomplete="off" />
            <button id="search-clear" class="search-clear" type="button" title="Clear search" aria-label="Clear search" hidden>✕</button>
          </div>
          <button id="add" class="add-key" type="button" title="Add box" aria-label="Add box">${railIcon('plus')}</button>
        </div>
        <div id="agent-strip" class="agent-strip" hidden></div>
        <ul id="boxes" class="boxes"></ul>
        <div class="local-shell">
          <span class="local-dot"></span>
          <button class="local-name" type="button">Host Shell</button>
          <button class="local-refresh" title="Reconnect" aria-label="Reconnect host shell">↻</button>
          <button class="local-edit" title="Configure shell" aria-label="Configure host shell">✎</button>
        </div>
        <ul class="local-agents"></ul>
      </aside>
      <div class="drawer-scrim" id="drawer-scrim" aria-hidden="true"></div>
      <header class="phone-bar">
        <button id="phone-menu" class="phone-menu" type="button" title="Boxes" aria-label="Open box list">☰</button>
        <span class="phone-title" aria-hidden="true">tmuxifier</span>
        <select id="phone-switch" class="phone-switch" aria-label="Switch pane" disabled></select>
      </header>
      <main id="stage" class="stage"><div class="stage-grid"></div><div class="stage-parking"></div></main>
      <div class="touch-keys" id="touch-keys"></div>
    </div>`;
  // Capture the persisted layout BEFORE the first repaint: repaintStage
  // persists on every call, so painting the initial empty stage would
  // otherwise clobber the saved split before restore ever reads it.
  const savedStage = localStorage.getItem(STAGE_LAYOUT_KEY);
  // Before the first repaint: applyCollapse() may strip `sidebar-collapsed`,
  // which the template just wrote from localStorage — on a phone the collapsed
  // rail would hide the drawer's own contents.
  phoneCtl?.dispose();
  phoneCtl = createPhoneMode({
    layout: app.querySelector('.layout') as HTMLElement,
    onFlip: () => {
      // A composer left open in the (now display:none) bar would keep the
      // voice sink active on desktop, silently rerouting pane dictation
      // into an invisible draft. This close leaves the focus alone: the repaint
      // gives it to the terminal, unless a window is open (terminalMayFocus).
      if (!phoneCtl?.matches()) touchComposer?.close();
      repaintStage();
    },
    onViewport: () => refitActiveTerminals(),
  });
  // Built before the first repaint: the phone branch adopts the focused pane's
  // mic into this bar's slot, which has to exist by then.
  const bar = buildTouchKeyBar(app.querySelector('#touch-keys') as HTMLElement, {
    // Boolean-returning: the composer clears its draft only when a live pane
    // accepted the bytes (setup/stopped panes have no terminal behind them).
    send: (d) => {
      const t = focusedPaneId ? tabs.get(focusedPaneId)?.term : undefined;
      if (!t) return false;
      t.input(d);
      return true;
    },
    appCursor: () => (focusedPaneId ? tabs.get(focusedPaneId)?.term.appCursor() ?? false : false),
    sticky: stickyCtrl,
    focusTerminal: () => { if (focusedPaneId) tabs.get(focusedPaneId)?.term.focus(); },
    // The bar changes height when the composer opens/closes/grows; open
    // terminals must re-fit to the stage that remains.
    onLayoutChange: () => refitActiveTerminals(),
  });
  touchMicSlot = bar.micSlot;
  touchSyncCap = bar.syncCap;
  touchComposer = bar.composer;
  repaintStage();
  app.querySelector('#logout')!.addEventListener('click', async () => {
    teardownWorkspace();
    await api.logout();
    try { localStorage.setItem(SIGNED_OUT_KEY, '1'); } catch {}
    await renderLogin('logout');
  });
  // The key's mark is the same drawing either way: its name and aria-expanded say which.
  const setSidebarCollapsed = (collapsed: boolean) => {
    const layout = app.querySelector('.layout') as HTMLElement;
    const button = app.querySelector('#sidebar-toggle') as HTMLButtonElement;
    layout.classList.toggle('sidebar-collapsed', collapsed);
    localStorage.setItem(SIDEBAR_COLLAPSED_KEY, collapsed ? '1' : '0');
    button.title = collapsed ? 'Expand sidebar' : 'Collapse sidebar';
    button.setAttribute('aria-label', collapsed ? 'Expand sidebar' : 'Collapse sidebar');
    button.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    window.setTimeout(refitActiveTerminals, 260);
  };
  app.querySelector('#sidebar-toggle')!.addEventListener('click', () => {
    setSidebarCollapsed(!app.querySelector('.layout')!.classList.contains('sidebar-collapsed'));
  });
  (app.querySelector('#phone-switch') as HTMLSelectElement).addEventListener('change', (ev) => {
    focusedPaneId = (ev.target as HTMLSelectElement).value;
    repaintStage();
  });
  app.querySelector('#mode-toggle')!.addEventListener('click', toggleMode);
  app.querySelector('#settings')!.addEventListener('click', () => { openSettingsModal('boxes', () => { void syncProxmoxButton(); }); });
  app.querySelector('#add')!.addEventListener('click', () => openBoxDialog());
  // The nameplate is the home key: back to the standby dashboard. Docked
  // terminals undock into parking — still connected, one click re-docks —
  // via the same repaint path as undocking each pane by hand.
  app.querySelector('#home')!.addEventListener('click', () => {
    if (stageRoot == null) return; // already home
    keepPrevious(null); // the Layouts manager's Previous stage card puts it back
    stageRoot = null;
    focusedPaneId = null;
    repaintStage();
  });
  const searchInput = app.querySelector('#search') as HTMLInputElement;
  const searchClear = app.querySelector('#search-clear') as HTMLButtonElement;
  // filterAndPaint() re-syncs the clear key, so typing only needs to repaint.
  searchInput.addEventListener('input', () => filterAndPaint());
  // The ✕ resets the whole box list: the search term AND the agent-strip
  // filter (#21). repaintAgentStrip(true) un-presses the segment and repaints.
  searchClear.addEventListener('click', () => {
    searchInput.value = '';
    agentFilter = [];
    searchInput.focus();
    repaintAgentStrip(true);
  });
  app.querySelector('#fleet-toggle')!.addEventListener('click', () => {
    fleetMode = !fleetMode;
    if (!fleetMode) { fleetSelected = new Set(); fleetScriptDraft = ''; }
    // The collapsed rail keeps this key, but what it reveals (the bar, the
    // checkboxes) lives in the open rail: arming opens it, as the collapse
    // key would. Disarming needs nothing shown, so it leaves the rail alone.
    if (fleetMode && app.querySelector('.layout')?.classList.contains('sidebar-collapsed')) setSidebarCollapsed(false);
    const layout = app.querySelector('.layout');
    if (layout) layout.classList.toggle('fleet-mode', fleetMode);
    (app.querySelector('#fleet-toggle') as HTMLElement).classList.toggle('active', fleetMode);
    const bar = app.querySelector('#fleet-bar') as HTMLElement;
    if (bar) bar.hidden = !fleetMode;
    renderFleetBar();
    filterAndPaint();
  });
  app.querySelector('#fleet-jobs')!.addEventListener('click', () => {
    const panel = document.getElementById('fleet-panel')!;
    if (panel.classList.contains('open')) closeFleetJobsPanel();
    else openFleetJobsPanel();
  });
  app.querySelector('#events')!.addEventListener('click', () => {
    const panel = document.getElementById('events-panel')!;
    if (panel.classList.contains('open')) closeEventsPanel();
    else openEventsPanel();
  });
  // Focused first, so the manager's close (Escape or its ✕) hands the focus back to this key even
  // where a click does not focus a button.
  app.querySelector('#layouts')!.addEventListener('click', (e) => {
    (e.currentTarget as HTMLButtonElement).focus();
    openLayoutsManager(layoutsHooks());
  });
  // Rendered only while agent messaging is on (agentMailEnabled, read on every
  // sign-in path before this render): a row of the ledger (railNav.ts), which
  // the collapsed rail keeps as its mark like every other row.
  app.querySelector('#messages')?.addEventListener('click', () => {
    if (messagesOpen()) closeMessagesPanel();
    else openMessagesPanel();
  });
  app.querySelector('#proxmox')!.addEventListener('click', () => openProxmoxHub({
    openBox: (b) => openBox(b),
    openEditBox: (boxId) => { const b = allBoxes.find((x) => x.id === boxId); if (b) openBoxDialog(b); },
    onBoxLinked: () => { void refresh(); },
  }));
  void syncProxmoxButton();

  // Local shell — the whole row opens the terminal, like a box row's <li>
  // (its refresh/edit buttons stopPropagation, as the box actions do); the
  // inner <button> stays so keyboard focus/Enter reach the same path. The
  // row also drags like a box row.
  const localRow = app.querySelector('.local-shell') as HTMLElement;
  localRow.addEventListener('click', () => openLocalShell());
  localRow.draggable = true;
  localRow.addEventListener('dragstart', (e) => {
    // The zone gating needs the INSTANCE being dragged (a docked one moves and
    // is cap-exempt); the payload stays the box id, resolved again on drop.
    dragSourceId = panesOf(stageRoot).find(isLocalPane) ?? instanceId('__local__', 1);
    e.dataTransfer?.setData('text/x-tmuxifier-box', '__local__');
    if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
  });
  localRow.addEventListener('dragend', () => {
    dragSourceId = null;
    app.querySelector('#stage')?.classList.remove('dragging');
  });
  // A re-login keeps latestSeries: paint the Host Shell's agent rows now
  // rather than waiting for the first health poll.
  applyLocalAgentRows();

  // Drag-to-dock: drop zones over the stage while a box row is in flight.
  {
    const stage = app.querySelector('#stage') as HTMLElement;
    const zones = document.createElement('div');
    zones.className = 'drop-zones';
    stage.append(zones);
    // The one visible drag indicator: previews the hovered zone's landing
    // area (half the stage / half the pane / the whole pane). The zones
    // themselves are invisible hit targets — painting them all at once made
    // a 3-pane stage unreadable.
    const preview = document.createElement('div');
    preview.className = 'drop-preview';
    stage.append(preview);

    type Band = { left: number; top: number; width: number; height: number };
    const bandOf = (r: Band, edge: string): Band =>
      edge === 'left' ? { ...r, width: r.width / 2 }
      : edge === 'right' ? { ...r, left: r.left + r.width / 2, width: r.width / 2 }
      : edge === 'top' ? { ...r, height: r.height / 2 }
      : { ...r, top: r.top + r.height / 2, height: r.height / 2 };

    const showPreview = (zone: HTMLElement | null) => {
      if (!zone) { preview.style.display = 'none'; return; }
      const host = stage.getBoundingClientRect();
      let rect: Band | null = null;
      if (zone.dataset.kind === 'stage-edge') {
        rect = bandOf({ left: 0, top: 0, width: host.width, height: host.height }, zone.dataset.edge!);
      } else {
        const paneEl = stageGrid().querySelector(`.stage-pane[data-pane-id='${zone.dataset.paneId}']`);
        if (!paneEl) { preview.style.display = 'none'; return; }
        const r = paneEl.getBoundingClientRect();
        const rel: Band = { left: r.left - host.left, top: r.top - host.top, width: r.width, height: r.height };
        rect = zone.dataset.kind === 'pane-edge' ? bandOf(rel, zone.dataset.edge!) : rel;
      }
      preview.style.left = `${rect.left}px`;
      preview.style.top = `${rect.top}px`;
      preview.style.width = `${rect.width}px`;
      preview.style.height = `${rect.height}px`;
      preview.style.display = 'block';
    };

    const buildZones = (draggedId: string) => {
      zones.replaceChildren();
      const host = stage.getBoundingClientRect();
      const paneRect = (paneId: string) =>
        stageGrid().querySelector<HTMLElement>(`.stage-pane[data-pane-id='${paneId}']`)?.getBoundingClientRect();
      for (const t of dropTargets(stageRoot, draggedId, MAX_PANES)) {
        const z = document.createElement('div');
        if (t.kind === 'stage-edge') {
          z.className = `drop-zone drop-zone-${t.edge}`;
          z.dataset.kind = 'stage-edge';
          z.dataset.edge = t.edge;
        } else {
          const rect = paneRect(t.paneId);
          if (!rect) continue;
          const rel = { left: rect.left - host.left, top: rect.top - host.top };
          if (t.kind === 'pane-edge') {
            z.className = 'drop-zone drop-zone-pane-edge';
            z.dataset.kind = 'pane-edge';
            z.dataset.edge = t.edge;
            z.dataset.paneId = t.paneId;
            // Edge strips: outer 26% of the pane on that side, inset 8px from
            // the stage rim so stage-edge zones keep a clean claim on the rim.
            const d = 0.26;
            if (t.edge === 'left' || t.edge === 'right') {
              z.style.top = `${rel.top + 8}px`; z.style.height = `${rect.height - 16}px`;
              z.style.width = `${rect.width * d}px`;
              z.style.left = t.edge === 'left' ? `${rel.left + 8}px` : `${rel.left + rect.width * (1 - d) - 8}px`;
            } else {
              z.style.left = `${rel.left + 8}px`; z.style.width = `${rect.width - 16}px`;
              z.style.height = `${rect.height * d}px`;
              z.style.top = t.edge === 'top' ? `${rel.top + 8}px` : `${rel.top + rect.height * (1 - d) - 8}px`;
            }
          } else {
            z.className = 'drop-zone drop-zone-replace';
            z.dataset.kind = 'replace';
            z.dataset.paneId = t.paneId;
            z.style.left = `${rel.left + rect.width * 0.34}px`;
            z.style.width = `${rect.width * 0.32}px`;
            z.style.top = `${rel.top + rect.height * 0.34}px`;
            z.style.height = `${rect.height * 0.32}px`;
          }
        }
        zones.append(z);
      }
    };

    stage.addEventListener('dragenter', (e) => {
      const types = e.dataTransfer?.types;
      if (!types?.includes('text/x-tmuxifier-box') && !types?.includes('text/x-tmuxifier-pane')) return;
      // Cancelling dragenter is what makes the hovered element the drop
      // target; without it dragover/drop fire elsewhere and never reach us.
      e.preventDefault();
      stage.classList.add('dragging');
      // Build once per drag: dragenter bubbles here from every zone, and
      // rebuilding would replace the element the browser just accepted as
      // the drop target — a removed node can never receive the drop.
      if (!zones.childElementCount) buildZones(dragSourceId ?? '');
    });
    document.addEventListener('dragend', () => {
      stage.classList.remove('dragging');
      zones.replaceChildren(); // next drag rebuilds against the then-current layout
      preview.style.display = 'none';
    });
    stage.addEventListener('dragover', (e) => {
      const types = e.dataTransfer?.types;
      if (!types?.includes('text/x-tmuxifier-box') && !types?.includes('text/x-tmuxifier-pane')) return;
      e.preventDefault(); // required, or the browser refuses the drop
      showPreview(document.elementFromPoint(e.clientX, e.clientY)?.closest('.drop-zone') as HTMLElement | null);
    });
    stage.addEventListener('dragleave', (e) => {
      if (e.target === stage) { stage.classList.remove('dragging'); preview.style.display = 'none'; }
    });
    stage.addEventListener('drop', (e) => {
      e.preventDefault();
      // Resolve the zone before clearing .dragging — removing the class hides
      // the overlay (display: none), after which elementFromPoint can't see it.
      const zone = document.elementFromPoint(e.clientX, e.clientY)?.closest('.drop-zone') as HTMLElement | null;
      stage.classList.remove('dragging');
      const movedPane = e.dataTransfer?.getData('text/x-tmuxifier-pane');
      if (movedPane) {
        zones.replaceChildren();
        dragSourceId = null;
        preview.style.display = 'none';
        if (!zone) return;
        const kind = zone.dataset.kind;
        if (kind === 'stage-edge') dockBox(movedPane, { kind: 'stage-edge', edge: zone.dataset.edge as Edge });
        else if (kind === 'pane-edge') dockBox(movedPane, { kind: 'pane-edge', paneId: zone.dataset.paneId!, edge: zone.dataset.edge as Edge });
        else if (kind === 'replace' && zone.dataset.paneId !== movedPane) {
          // Both docked: replacePane swaps the two panes in place.
          stageRoot = replacePane(stageRoot, zone.dataset.paneId!, movedPane);
          focusedPaneId = movedPane;
          repaintStage();
        }
        return;
      }
      const id = e.dataTransfer?.getData('text/x-tmuxifier-box');
      if (!id) return;
      if (!zone) return;
      // Clear drag state HERE: a successful dock repaints the sidebar,
      // destroying the drag's source row, so its dragend never fires —
      // trusting dragend is exactly the stale-zone cap-bypass bug (v1.16.0).
      zones.replaceChildren();
      dragSourceId = null;
      preview.style.display = 'none';
      // The payload names a BOX; the layout speaks instances. A docked box's
      // drop now DUPLICATES it (spec decision 2 + amendment) — except Host
      // Shell, whose session is server-fixed and keeps pure move semantics.
      // An undocked box still resolves to its `#1` candidate and docks/moves.
      const dockedIid = panesOf(stageRoot).find((iid) => boxOfInstance(iid) === id);
      const moveOnly = id === '__local__';
      const kind = zone?.dataset.kind;
      const asDrop: DropSpec | null =
        kind === 'stage-edge' ? { kind: 'stage-edge', edge: zone!.dataset.edge as Edge }
        : kind === 'pane-edge' ? { kind: 'pane-edge', paneId: zone!.dataset.paneId!, edge: zone!.dataset.edge as Edge }
        : null;
      if (asDrop) {
        if (dockedIid && !moveOnly) void duplicateBox(id, asDrop);
        else dockBox(dockedIid ?? instanceId(id, 1), asDrop);
      } else if (kind === 'replace') {
        const target = zone!.dataset.paneId!;
        if (dockedIid && !moveOnly) { if (boxOfInstance(target) !== id) void duplicateBox(id, { kind: 'replace', paneId: target }); }
        else if (target !== (dockedIid ?? instanceId(id, 1))) {
          stageRoot = replacePane(stageRoot, target, dockedIid ?? instanceId(id, 1));
          focusedPaneId = dockedIid ?? instanceId(id, 1);
          repaintStage();
        }
      }
    });
  }

  // Local shell — refresh (keeps the pane; repaint rebuilds the terminal in
  // place). Armed like the box rows: this one kills the tmux session on the
  // Tmuxifier host itself.
  wireReconnectButton(
    app.querySelector('.local-refresh') as HTMLButtonElement,
    'local', 'host shell',
    async () => {
      await api.reconnectLocalShell();
      const wasDocked = panesOf(stageRoot).some(isLocalPane);
      closeTabsForBox('__local__', { keepPane: wasDocked });
      if (wasDocked) repaintStage();
    },
  );

  // Local shell — edit
  app.querySelector('.local-edit')!.addEventListener('click', (e) => {
    e.stopPropagation();
    openLocalShellEditModal();
  });

  // Pane-focus chord. Captured at the document level and swallowed whole —
  // the same pattern as the voice hotkey — because plain Ctrl+Arrow belongs
  // to the shell (word-jump) and must keep reaching the pane.
  if (!chordWired) {
    chordWired = true;
    document.addEventListener('keydown', (e) => {
      // Inert under a modal: the chord is a text field's word selection there, and moving the
      // focus to a terminal behind the window would send the operator's next keys to a box.
      if (modalOpen()) return;
      // Both chords listen in document capture, so the switcher's own
      // stopPropagation cannot stop this one: while it is open, its arrows step.
      if (agentSwitcher?.isOpen()) return;
      if (!(e.ctrlKey && e.shiftKey) || panesOf(stageRoot).length < 2) return;
      if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
      e.preventDefault();
      e.stopPropagation();
      const rects: PaneRect[] = [...stageGrid().querySelectorAll<HTMLElement>('.stage-pane')].map((p) => {
        const r = p.getBoundingClientRect();
        return { id: p.dataset.paneId!, x: r.x, y: r.y, w: r.width, h: r.height };
      });
      const target = focusMove(rects, focusedPaneId, e.key);
      if (target) {
        focusedPaneId = target;
        syncPaneFocus();
        persistStage();
        tabs.get(target)?.term.focus();
      }
    }, true);
  }
  if (!agentSwitcher) {
    agentSwitcher = createAgentSwitcher({
      // Inert on the login screen, under a modal, while Settings records a
      // combo, and on a phone (narrow layout or a coarse pointer).
      enabled: () => !!app.querySelector('.layout') && !modalOpen() && !hotkeys.recording()
        && !(phoneCtl?.matches() ?? false) && !window.matchMedia('(pointer: coarse)').matches,
      combo: () => hotkeys.get('switcher'),
      rows: () => {
        const iid = focusedPaneId && panesOf(stageRoot).includes(focusedPaneId) ? focusedPaneId : null;
        return switcherRows({
          boxes: allBoxes,
          series: latestSeries,
          mru: agentMru,
          focused: iid ? { boxId: boxOfInstance(iid), session: paneAgentSession(iid) } : null,
        });
      },
      live: (frozen) => liveRows(frozen, latestSeries),
      onOpen: () => { for (const h of paneHeaders.values()) h.closePicker(); },
      commit: commitSwitcherRow,
      // Read-only captures of that one pane: no cols/rows (never sizes a
      // viewer), tmux's focus untouched, no seen ack.
      fetchPreview: async (t, signal) => previewText((t.boxId === LOCAL_BOX
        ? await api.localPanePreview(t.pane, signal)
        : await api.panePreview(t.boxId, t.pane, signal)).content, 40),
      now: () => Date.now(),
    });
  }

  syncSparkMetricClass();
  await refresh();
  // Restore the persisted stage layout now that the box list exists for
  // pruning (a vanished box drops out; 0 panes left = the empty stage).
  const restored = restore(savedStage, [...allBoxes.map((b) => b.id), '__local__']);
  if (restored.root != null) {
    stageRoot = restored.root;
    focusedPaneId = restored.focusedId;
    // Charset policy lives here, not in the model: a persisted override that
    // would fail /term's validation is dropped, falling back to configured.
    for (const [iid, name] of Object.entries(restored.sessions)) {
      if (isSwitchableSession(name)) paneSessions.set(iid, name);
    }
    repaintStage();
  }
  pollInterval = setInterval(pollStatus, POLL_MS);
  startLive(); // real-time nudges between the ticks above; they stay as the backstop
  void trackFleet(pollHealth()); // seed sparklines + events badge without waiting a tick
  void pollFleetBadge(); // and the running-jobs count on the Fleet Jobs key

  // Escape closes whichever drawer is open. Both used to be inescapable while
  // the script-editor modal beside them handled it correctly through the shared
  // openModal scaffold; a drawer is not a modal, so it needs its own listener.
  // Modals are checked first: one is always above a drawer and owns the key.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || document.querySelector('.modal-backdrop')) return;
    if (document.getElementById('fleet-panel')?.classList.contains('open')) closeFleetJobsPanel();
    else if (document.getElementById('events-panel')?.classList.contains('open')) closeEventsPanel();
    else if (messagesOpen()) closeMessagesPanel();
  });
}

// Box ids a full status read has had an entry for: what statusLostBox (goneBoxes.ts) asks about.
// Kept to the boxes listed whenever the list is read.
const statusSeen = new Set<string>();
function noteStatus(status: Record<string, unknown>): void {
  for (const id of Object.keys(status)) statusSeen.add(id);
}

// Reads of the box list, numbered as they start, and the newest one applied. An answer is applied
// only if no read that started after it has been applied already: the status poll starts reads of
// its own now, beside those of an add, an edit or a select, and an applied list closes the panes
// of the boxes it lacks (closeGoneBoxes). An older answer landing last would close the pane of a
// box added in between. The same rule as the server's status poller (statusPoller.js).
let boxReads = 0;
let boxReadApplied = 0;

async function refresh() {
  const list = app.querySelector('#boxes'); if (!list) return;
  const read = ++boxReads;
  const boxes = await api.boxes();
  if (read < boxReadApplied) return; // the list in hand is from a later read
  boxReadApplied = read;
  const before = allBoxes;
  allBoxes = boxes;
  const listed = new Set(boxes.map((b) => b.id));
  for (const id of [...statusSeen]) if (!listed.has(id)) statusSeen.delete(id);
  closeGoneBoxes(before);
  // Keep the previous status/setup caches until fresh responses land — wiping
  // them here flashed every dot gray and dropped setup badges on each add/
  // edit/remove/import.
  void trackFleet(api.status().then((s) => { noteStatus(s); latestStatus = s; filterAndPaint(); }).catch(() => {}));
  api.listSetups().then((s) => { latestSetups = s; filterAndPaint(); }).catch(() => {});
  filterAndPaint();
}

// A box that is no longer in the list takes its panes and terminals with it. The Remove key closes
// them itself before it reads the list again; this is for a box removed in another tab or browser
// (the status poll notices, statusLostBox) and for a removal in this tab that closed none. closeTab
// is that key's own path: the terminal ends, the pane's session pick goes, a docked pane is
// undocked. One line says why a pane left the stage, with the label the list had (`before`), when
// the tab is next looked at (showToastWhenSeen); a terminal that was only parked goes unsaid.
// Without this the pane stayed until a reload, and a layout select over it could cost the Previous
// stage (goneBoxes.ts).
function closeGoneBoxes(before: Box[]): void {
  const docked = panesOf(stageRoot);
  const gone = goneBoxPanes([...new Set([...docked, ...tabs.keys()])], [...allBoxes.map((b) => b.id), LOCAL_BOX]);
  if (gone.length === 0) return;
  for (const iid of gone) closeTab(iid);
  const left = gone.filter((iid) => docked.includes(iid));
  if (left.length === 0) return;
  const labels = [...new Set(left.map((iid) => boxOfInstance(iid)))]
    .map((id) => before.find((b) => b.id === id)?.label)
    .filter((l): l is string => !!l);
  showToastWhenSeen(goneBoxesLine(labels, left.length));
}

// --- Reconnect arming ------------------------------------------------------
// Reconnect kills the box's tmux session and rebuilds the connection. That is
// deliberate — it is how you get a fresh session when a shell or config is
// wedged — but it also destroys whatever was running in the old one, so it asks
// twice. Same policy as the pane-header lifecycle keys (arming.ts).
//
// The armed id lives HERE, at module scope, rather than in each button's
// closure: a sidebar row is rebuilt on search input, on add/edit/remove/import,
// on dock/undock, and every 30s while a setup job is running, so a closure-held
// flag would silently disarm mid-interaction. (Routine status polls update rows
// in place and are safe; the rebuild paths are not.)
let armedReconnect: string | null = null;
let armedReconnectTimer: number | null = null;
type ReconnectTitles = { idle: string; armed: string };
type ReconnectBtn = { btn: HTMLButtonElement; id: string; label: string; titles?: () => ReconnectTitles | null };
const reconnectBtns = new Set<ReconnectBtn>();

function paintReconnectBtn(entry: ReconnectBtn): void {
  const armed = armedReconnect === entry.id;
  entry.btn.textContent = armed ? '⚠' : '↻';
  entry.btn.classList.toggle('armed', armed);
  // A pane on another session than the box's own says where its Reconnect
  // leads; read at paint time, because the pane's session changes under it.
  const own = entry.titles?.() ?? null;
  entry.btn.title = armed
    ? (own?.armed ?? 'Click again to kill the tmux session and reconnect')
    : (own?.idle ?? 'Reconnect — kills the tmux session and starts a fresh one');
  entry.btn.setAttribute('aria-label', armed
    ? `Confirm reconnect ${entry.label} — this kills the tmux session`
    : `Reconnect ${entry.label}`);
}

function paintAllReconnectBtns(): void {
  for (const entry of [...reconnectBtns]) {
    // Drop buttons whose row or header has since been rebuilt, so the set does
    // not grow for the life of the page.
    if (!entry.btn.isConnected) { reconnectBtns.delete(entry); continue; }
    paintReconnectBtn(entry);
  }
}

function disarmReconnect(): void {
  if (armedReconnectTimer != null) { window.clearTimeout(armedReconnectTimer); armedReconnectTimer = null; }
  if (armedReconnect == null) return;
  armedReconnect = null;
  paintAllReconnectBtns();
}

// A click anywhere else disarms — the "anything else" half of arm-then-fire.
// Capture phase, so it lands before the row's own click handlers. A mousedown on
// any registered Reconnect button is NOT "anywhere else": it either confirms
// that button or moves the arm to it, both handled by the click below.
document.addEventListener('mousedown', (e) => {
  const target = e.target as Node;
  for (const entry of reconnectBtns) if (entry.btn.contains(target)) return;
  disarmReconnect();
}, true);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') disarmReconnect(); }, true);

// `fire` runs only on the confirming click.
function wireReconnectButton(btn: HTMLButtonElement, id: string, label: string, fire: () => void | Promise<void>, titles?: () => ReconnectTitles | null): void {
  const entry: ReconnectBtn = { btn, id, label, titles };
  reconnectBtns.add(entry);
  paintReconnectBtn(entry);
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const state: ArmState = { armed: armedReconnect };
    const outcome = armReduce(state, { type: 'click', id, armable: true });
    if (armedReconnectTimer != null) { window.clearTimeout(armedReconnectTimer); armedReconnectTimer = null; }
    armedReconnect = outcome.state.armed;
    paintAllReconnectBtns();
    if (outcome.fire) { void fire(); return; }
    armedReconnectTimer = window.setTimeout(() => {
      armedReconnectTimer = null;
      armedReconnect = armReduce({ armed: armedReconnect }, { type: 'timeout' }).state.armed;
      paintAllReconnectBtns();
    }, ARM_MS);
    // The armed button is the one that was just clicked, so it still holds
    // focus — a keyboard user confirms with a second Enter without moving.
    btn.focus();
  });
}

function createBoxRow(b: Box, status: Record<string, Status>): HTMLElement {
  const st = status[b.id];

  const li = document.createElement('li');
  li.className = 'box';
  // A row tracks its BOX, so both reads fold the focused/docked pane instances
  // back to the box they belong to.
  const dockedHere = panesOf(stageRoot).some((iid) => boxOfInstance(iid) === b.id);
  const activeHere = !!focusedPaneId && boxOfInstance(focusedPaneId) === b.id;
  if (activeHere) li.classList.add('active');
  else if (dockedHere) li.classList.add('docked');
  li.dataset.id = b.id;
  li.dataset.boxId = b.id; // matches [data-box-id] used by tests/tooling to locate a card

  const check = document.createElement('input');
  check.type = 'checkbox';
  check.className = 'box-check';
  check.dataset.id = b.id;
  check.checked = fleetSelected.has(b.id);
  check.addEventListener('click', (e) => e.stopPropagation());
  check.addEventListener('change', () => {
    fleetSelected = toggleBox(fleetSelected, b.id);
    syncFleetUI();
  });

  const dotEl = document.createElement('span');
  dotEl.className = 'dot';

  const mainEl = document.createElement('span');
  mainEl.className = 'box-main';
  // A real button so the row is keyboard-operable: its native activation click
  // bubbles to the li's click handler below — one handler, no double-fire.
  const nameEl = document.createElement('button');
  nameEl.type = 'button';
  nameEl.className = 'name';
  nameEl.setAttribute('aria-label', `Open terminal — ${b.label}`);
  nameEl.textContent = b.label;
  const badgesEl = document.createElement('span');
  badgesEl.className = 'box-badges';
  // latestSetups is newest-first (the manager's ordered()), so the first match
  // for this box is its current setup job. Rendered as part of every row build
  // (both the sync and async-status repaints in refresh()) so a badge can never
  // be wiped by a later repaint racing a post-hoc DOM patch.
  const setup = latestSetups.find((s) => s.boxId === b.id);
  const badge = setup ? setupBadge(setup.status, setup.needs) : null;
  if (badge) {
    const badgeEl = document.createElement('span');
    badgeEl.className = `badge ${badge.cls}`;
    badgeEl.textContent = badge.text;
    badgesEl.append(badgeEl);
  }
  const metaEl = document.createElement('span');
  metaEl.className = 'box-meta';
  // A real button (sibling of the name button, so valid HTML): native keyboard
  // activation fires the same click handler; stopPropagation keeps the row's
  // open-terminal handler out of it, exactly as for mouse clicks.
  const sparkEl = document.createElement('button');
  sparkEl.type = 'button';
  sparkEl.className = 'spark';
  sparkEl.addEventListener('click', (e) => { e.stopPropagation(); cycleSparkMetric(); });
  mainEl.append(nameEl, badgesEl, metaEl, sparkEl);

  li.addEventListener('click', () => openBox(b));

  li.draggable = true;
  li.addEventListener('dragstart', (e) => {
    // Zone gating needs the INSTANCE in flight. A docked box's row-drag now
    // DUPLICATES (spec decision 2 + amendment), so the candidate is the next
    // free ordinal — an add, which the cap must gate — rather than the pane
    // it already holds. The payload stays the box id, resolved again on drop.
    dragSourceId = instanceId(b.id, nextOrdinal(b.id, instancesOfBox(b.id)));
    e.dataTransfer?.setData('text/x-tmuxifier-box', b.id);
    if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
  });
  li.addEventListener('dragend', () => {
    dragSourceId = null;
    app.querySelector('#stage')?.classList.remove('dragging');
  });

  // Keyboard-path equivalent of dragging onto the trailing edge: visible
  // whenever a duplicate or a first dock fits, title reflecting which.
  const dock = document.createElement('button');
  dock.className = 'dock';
  dock.title = dockedHere ? 'Dock another pane of this box' : 'Dock beside current terminal';
  dock.setAttribute('aria-label', `${dock.title} — ${b.label}`);
  dock.textContent = '◫';
  dock.hidden = !(panesOf(stageRoot).length >= 1 && panesOf(stageRoot).length < MAX_PANES);
  dock.addEventListener('click', (e) => {
    e.stopPropagation();
    if (panesOf(stageRoot).some((iid) => boxOfInstance(iid) === b.id)) void duplicateBox(b.id, { kind: 'stage-edge', edge: 'right' });
    else dockBox(instanceId(b.id, 1), { kind: 'stage-edge', edge: 'right' });
  });

  const refreshBtn = document.createElement('button');
  refreshBtn.className = 'refresh';
  // Title/label/glyph and the two-click guard are owned by wireReconnectButton.
  wireReconnectButton(refreshBtn, `box:${b.id}`, b.label, async () => {
    await api.reconnectBox(b.id);
    // Read live, not from the row-build snapshot above: the layout may have
    // moved between the row being built and this cap being fired.
    const wasDocked = panesOf(stageRoot).some((iid) => boxOfInstance(iid) === b.id);
    closeTabsForBox(b.id, { keepPane: wasDocked });
    if (wasDocked) repaintStage(); // rebuilds the terminal in its pane
  });

  const forgetKeyBtn = document.createElement('button');
  forgetKeyBtn.className = 'forget-key';
  forgetKeyBtn.title = 'Forget old host key — only if this box was legitimately rebuilt (removes its known_hosts entry, then reconnects)';
  forgetKeyBtn.setAttribute('aria-label', `Forget old host key for ${b.label}`);
  forgetKeyBtn.textContent = '⚷';
  forgetKeyBtn.style.display = 'none';
  forgetKeyBtn.addEventListener('click', async (e) => {
    e.stopPropagation();
    if (!confirm(`Forget the stored host key for ${b.label}? Only do this if the box was legitimately rebuilt.`)) return;
    await api.forgetHostKey(b.id);
    const wasDocked = panesOf(stageRoot).some((iid) => boxOfInstance(iid) === b.id);
    closeTabsForBox(b.id, { keepPane: wasDocked });
    if (wasDocked) repaintStage();
  });

  const edit = document.createElement('button');
  edit.className = 'edit';
  edit.title = 'Edit';
  edit.setAttribute('aria-label', `Edit ${b.label}`);
  edit.textContent = '✎';
  edit.addEventListener('click', (e) => {
    e.stopPropagation();
    openBoxDialog(b);
  });

  const rm = document.createElement('button');
  rm.className = 'rm';
  rm.title = 'Remove';
  rm.setAttribute('aria-label', `Remove ${b.label}`);
  rm.textContent = '✕';
  rm.addEventListener('click', async (e) => {
    e.stopPropagation();
    // The ✕ sits in a tight icon cluster next to ✎ — one misclick used to
    // destroy the box config with no way back. Same confirm() pattern as every
    // remove in the Proxmox hub. (Only the Tmuxifier entry is removed; the tmux
    // session on the box keeps running.)
    if (!confirm(`Remove box ${b.label}?`)) return;
    await api.removeBox(b.id);
    closeTabsForBox(b.id);
    await refresh();
  });

  const actions = document.createElement('span');
  actions.className = 'box-actions';
  actions.append(dock, forgetKeyBtn, refreshBtn, edit, rm);

  li.append(check, dotEl, mainEl, actions);
  applyRowStatus(li, b.id, st);
  applySparkline(li, b.id);
  return li;
}

function paint(boxes: Box[], status: Record<string, Status>, searchTerm = getSearchTerm()) {
  const list = app.querySelector('#boxes')!;
  list.innerHTML = '';
  const searching = !!searchTerm;
  // An active agent filter expands groups exactly like a search does: a
  // filtered-in box hidden behind a collapsed header would read as no match.
  const filtering = searching || agentFilter.length > 0;

  // Fleet mode: a tri-state master checkbox that selects/clears every box
  // currently shown (respects the active search filter, like the group checks).
  if (fleetMode && boxes.length) {
    const allShownIds = boxes.map((b) => b.id);
    const row = document.createElement('li');
    row.className = 'fleet-select-all';
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.className = 'select-all-check';
    // Binary: only "on" when every shown box is selected (no partial/indeterminate
    // highlight — partial state is conveyed by the per-group/per-box checkboxes).
    check.checked = groupState(fleetSelected, allShownIds) === 'all';
    check.addEventListener('change', () => {
      fleetSelected = setBoxes(fleetSelected, allShownIds, check.checked);
      syncFleetUI();
    });
    const label = document.createElement('span');
    label.className = 'select-all-label';
    label.textContent = `Select all (${allShownIds.length})`;
    // Clicking anywhere on the row (not just the box) toggles the checkbox.
    row.addEventListener('click', (e) => {
      if (e.target === check) return;
      check.checked = !check.checked;
      check.dispatchEvent(new Event('change'));
    });
    row.append(check, label);
    list.appendChild(row);
  }

  // A group tracks the BOX the focused pane belongs to, not the pane instance.
  const activeBoxId = focusedPaneId ? boxOfInstance(focusedPaneId) : null;
  for (const group of groupBoxes(boxes)) {
    const collapsed = !filtering && isGroupCollapsed(group.key);
    const containsActive = !!activeBoxId && group.boxes.some(b => b.id === activeBoxId);

    const groupItem = document.createElement('li');
    groupItem.className = `box-group${collapsed ? ' collapsed' : ''}${containsActive ? ' active-child' : ''}`;
    groupItem.dataset.tagKey = group.key;

    const header = document.createElement('button');
    header.type = 'button';
    header.className = 'group-header';
    header.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    header.title = searching ? 'Clear search to collapse groups'
      : filtering ? 'Clear the agent filter to collapse groups'
      : `${collapsed ? 'Expand' : 'Collapse'} ${group.label}`;

    const chevron = document.createElement('span');
    chevron.className = 'group-chevron';
    chevron.textContent = collapsed ? '›' : '⌄';

    const groupCheck = document.createElement('input');
    groupCheck.type = 'checkbox';
    groupCheck.className = 'group-check';
    const groupIds = group.boxes.map((b) => b.id);
    const gState = groupState(fleetSelected, groupIds);
    groupCheck.checked = gState === 'all';
    groupCheck.indeterminate = gState === 'some';
    groupCheck.addEventListener('click', (e) => e.stopPropagation());
    groupCheck.addEventListener('change', () => {
      fleetSelected = setBoxes(fleetSelected, groupIds, groupCheck.checked);
      syncFleetUI();
    });

    const name = document.createElement('span');
    name.className = 'group-name';
    name.textContent = group.label;

    const count = document.createElement('span');
    count.className = 'group-count';
    count.textContent = String(group.boxes.length);

    header.append(groupCheck, chevron, name, count);
    header.addEventListener('click', () => {
      if (filtering) return;
      setGroupCollapsed(group.key, !collapsed);
      filterAndPaint();
    });

    const body = document.createElement('ul');
    body.className = 'group-body';
    body.hidden = collapsed;
    for (const box of group.boxes) {
      const row = createBoxRow(box, status);
      body.appendChild(row);
      // Its agent rows follow it (applyAgentRows); pollHealth's
      // repaintAgentRows() keeps them live between row rebuilds.
      applyBoxAgentRows(row, box.id);
    }

    groupItem.append(header, body);
    list.appendChild(groupItem);
  }
  // Empty states: a fresh install (no boxes at all) points at the Add box key; a
  // search or agent filter that emptied the list says so instead.
  if (!boxes.length) {
    const li = document.createElement('li');
    li.className = 'boxes-empty';
    // An agent filter that matched nothing is not a fresh install: the state
    // it names may live only on the Host Shell, which is not in this list.
    if (agentFilter.length) {
      li.textContent = agentFilterEmptyText(agentFilter);
    } else if (searching) {
      li.textContent = `No boxes match “${searchTerm}”.`;
    } else {
      const kbd = document.createElement('span');
      kbd.className = 'empty-kbd';
      kbd.textContent = '+';
      li.append('No boxes yet. ', kbd, ' beside the search field adds your first.');
    }
    list.appendChild(li);
  }
  if (fleetMode) syncFleetUI();
}

function openLocalShell() { openPane('__local__'); }

function updateLocalDot() {
  const dot = app.querySelector('.local-dot');
  if (dot) dot.classList.toggle('green', [...tabs.keys()].some(isLocalPane));
}

// Sidebar highlight derived from the layout: docked = on stage (dimmed
// beacon); active = the focused pane (full beacon). One derivation shared by
// every repaint so highlight state never drifts.
function highlightStage() {
  // A sidebar row names a BOX; the layout and the focus name pane INSTANCES, so
  // every comparison here folds an instance back to its box.
  const activeBoxId = focusedPaneId ? boxOfInstance(focusedPaneId) : null;
  const dockedBoxIds = new Set(panesOf(stageRoot).map(boxOfInstance));
  app.querySelectorAll('.box').forEach((element) => {
    const row = element as HTMLElement;
    const id = row.dataset.id ?? '';
    row.classList.toggle('docked', dockedBoxIds.has(id) && id !== activeBoxId);
    row.classList.toggle('active', id === activeBoxId);
  });
  app.querySelectorAll('.box-group').forEach((element) => {
    const group = element as HTMLElement;
    group.classList.toggle('active-child', !!activeBoxId && !!group.querySelector(`.box[data-id="${CSS.escape(activeBoxId)}"]`));
  });
  const ls = app.querySelector('.local-shell');
  if (ls) {
    const localFocused = focusedPaneId != null && isLocalPane(focusedPaneId);
    ls.classList.toggle('docked', panesOf(stageRoot).some(isLocalPane) && !localFocused);
    ls.classList.toggle('active', localFocused);
  }
}

// Pane panel shown instead of a terminal while a box's setup job is running.
// Live: it polls the job, renders its status and log, and hands the pane back
// to a terminal (via repaintStage's state re-resolution) once the job settles.
// Keyed by the pane INSTANCE, not the box: two panes of one box mid-setup each
// own their own poller and their own panel DOM.
function buildSettingUpPanel(box: Box, iid: string): HTMLElement {
  clearSettingUpPanel(iid);
  const panel = document.createElement('div');
  panel.className = 'setting-up-state';
  const title = document.createElement('strong');
  title.textContent = `${box.label} is being set up`;
  const detail = document.createElement('span');
  detail.setAttribute('aria-live', 'polite');
  detail.textContent = 'Checking…';
  const log = document.createElement('pre');
  log.className = 'provision-log';
  panel.append(title, detail, log);

  const poller = createSetupJobPoller<SetupJob>({
    fetchJob: () => api.getBoxSetup(box.id),
    onJob: (job) => {
      if (!job) return 1500; // not discovered yet / transient fetch error
      detail.textContent = setupStatusText(job);
      log.textContent = job.log || '';
      log.scrollTop = log.scrollHeight;
      if (blocksTerminal(job.status)) return 1000;
      // Job settled: refresh the sidebar's pill, then let the pane re-resolve
      // to a terminal. The fresh job state beats the cached latestSetups list,
      // so clear the poller first or the repaint would rebuild this panel.
      clearSettingUpPanel(iid);
      void refresh();
      repaintStage();
      return null;
    },
  });
  settingUpPollers.set(iid, poller);
  poller.start();
  return panel;
}

// A Proxmox-linked box confirmed stopped has no reachable tmux, so instead of
// a dead terminal its pane shows a static panel with the guest's identity
// and a shortcut into the Proxmox Guests tab (Start / Deprovision live there).
function buildStoppedPanel(box: Box): HTMLElement {
  const state = latestStatus[box.id];
  const kind = state?.proxmoxKind;
  const panel = document.createElement('div');
  panel.className = 'stopped-box-state';
  const title = document.createElement('strong');
  title.textContent = `${box.label} is stopped`;
  const detail = document.createElement('span');
  detail.textContent = `${kind ? `${kindLabel(kind)} | ` : ''}${state?.proxmoxNode ?? 'Proxmox'} | VMID ${state?.proxmoxVmid ?? box.proxmox?.vmid ?? '-'}`;
  const manage = document.createElement('button');
  manage.type = 'button';
  manage.className = 'pve-btn';
  manage.textContent = 'Open Proxmox';
  manage.addEventListener('click', () => openProxmoxHub({
    openBox,
    openEditBox: (id) => { const target = allBoxes.find((item) => item.id === id); if (target) openBoxDialog(target); },
    onBoxLinked: () => { void refresh(); },
  }, { tab: 'Guests', focusBoxId: box.id }));
  panel.append(title, detail, manage);
  return panel;
}

function openBox(b: Box) { openPane(b.id); }

// Plain activation (sidebar click): focus the pane if already docked, replace
// the focused pane in a split, or become the single pane otherwise — the
// confirmed "C replaces the focused pane" semantics.
//
// `session` (a jump to an agent pane, through openPaneOnSession): when the box
// is NOT yet docked, the new pane is born on that session — its override is set
// BEFORE the repaint, so the first and only /term attach goes straight to it.
// Building it on the configured session and switching afterwards would attach
// there first, which can CREATE that session and run its startupCommand, only
// to tear the PTY down again. Same rule as switchPaneSession: the configured
// name gets no override. When the box is already docked this is ignored;
// openPaneOnSession re-points.
function openPane(boxId: string, session?: string) {
  // Plain activation acts on the box: if any of its panes is already docked,
  // focus that one rather than hatching a second (docking a duplicate is the
  // drag gesture's job).
  const docked = panesOf(stageRoot).find((iid) => boxOfInstance(iid) === boxId);
  if (docked) {
    // On phone the focused pane is the ONLY rendered one, so changing focus is
    // a re-render — the focus-paint shortcut below would leave the previous
    // pane on screen while keystrokes went to this one, parked and invisible.
    // Re-activating the pane already on screen is just a focus call, though:
    // a full repaint would tear down and rebuild the DOM the user is looking at.
    if (phoneCtl?.matches()) {
      if (focusedPaneId !== docked) { focusedPaneId = docked; repaintStage(); } else tabs.get(docked)?.term.focus();
      return;
    }
    focusedPaneId = docked;
    syncPaneFocus();
    persistStage();
    tabs.get(docked)?.term.focus();
    return;
  }
  const iid = instanceId(boxId, 1);
  if (session !== undefined && boxId !== '__local__' && isSwitchableSession(session)) {
    // A parked terminal on another session would be reused as is by ensureTab,
    // under a header naming this one (the switcher's resetTab, same case). It
    // has to go BEFORE the override moves: attachedSession reads the override,
    // and afterwards it would name `session` and the terminal would look right.
    if (tabs.has(iid) && attachedSession(iid) !== session) closeTab(iid, { keepPane: true });
    if (session === (boxFor(iid)?.sessionName || 'web')) paneSessions.delete(iid);
    else paneSessions.set(iid, session);
  }
  const panes = panesOf(stageRoot);
  stageRoot = panes.length === 0
    ? iid
    : replacePane(stageRoot, panes.length <= 1 || !focusedPaneId ? panes[0] : focusedPaneId, iid);
  focusedPaneId = iid;
  repaintStage();
}

// The first step of a jump to an agent pane (jumpToAgent, from a sidebar agent
// row or a board card): dock (or focus) the box, then point that pane at the
// session. A duplicate pane already showing that session wins over re-pointing
// the one openPane picked, so a click never yanks a pane off a session the
// operator also has open. The Host Shell has one session and no picker, so it
// only opens. switchPaneSession is a no-op when already there.
function openPaneOnSession(boxId: string, session: string) {
  openPane(boxId, session);
  if (boxId === '__local__') return;
  const onIt = panesOf(stageRoot).find((p) => boxOfInstance(p) === boxId && attachedSession(p) === session);
  if (onIt && onIt !== focusedPaneId) {
    focusedPaneId = onIt;
    if (phoneCtl?.matches()) repaintStage(); // phone renders the focused pane only
    else { syncPaneFocus(); persistStage(); }
    tabs.get(onIt)?.term.focus();
    return;
  }
  if (focusedPaneId && boxOfInstance(focusedPaneId) === boxId) switchPaneSession(focusedPaneId, session);
}

// A jump to an agent pane (spec 2026-11-26 §7.3), shared by a sidebar agent
// row or board card (jumpToAgent) and the agent switcher (commitSwitcherRow).
// The target comes from the pane's entry in the latest sample, never from the
// row. 1. `dock`, the caller's own step, docks the box on the pane's session.
// 2. Unless the pane is already tmux's focused one, select its window and pane
// on the box (the Host Shell's own route for __local__): every client attached
// to that session follows, as with a window pick. A rejected select (409
// mid-setup, 502 pane or window gone) leaves the dock as it is and says why.
// 3. Refresh as a window pick does; the acknowledgement then goes through
// reportSeen once fresh data shows the pane visible.
//
// Docking repaints the stage, and a repaint acknowledges what the series in
// hand says is visible, which is the window the jump is LEAVING. So the box's
// acknowledgements are held (seenHold) from BEFORE the dock until a series
// fetched after the select settled shows the pane visible (any such series
// after a refused select; a later jump of the box that is covered releases
// this one too; HOLD_MAX_MS at most). The finally settles this jump on every
// path, so the hold always ends with a later applied series. A pane that is
// already focused only docks: no hold, select or refresh.
async function jumpToTarget(t: JumpTarget, dock: () => void): Promise<void> {
  // The jump wins over every layout check on that session that has not sent its route. A route
  // already sent cannot be recalled (dropLayoutCheck keeps its hold until it answers): the window
  // that ends in front is then whichever select tmux ran last.
  dropLayoutChecksShowing(t.boxId, t.session);
  // Already tmux's focused pane: the window in front does not move, so what the
  // series says is visible is true, and there is nothing to refresh or hold. A
  // dock that throws is answered as on the other path.
  if (!needsSelect(t)) {
    try { dock(); } catch (e: any) { updatePaneHeaders(); showToast(e?.message || 'jump failed', 'error'); }
    return;
  }
  const jump = seenHold.begin(t.boxId, t.pane);
  let ok = false;
  try {
    dock();
    if (t.boxId === LOCAL_BOX) await api.localSelectWindow(t.windowId, t.pane);
    else await api.selectWindow(t.boxId, t.session, t.windowId, t.pane);
    ok = true;
  } catch (e: any) {
    // The pane header snaps back exactly as after a failed window pick; the
    // toast is what the jump is answered with, the header being elsewhere.
    updatePaneHeaders();
    showToast(e?.message || 'jump failed', 'error');
  } finally {
    seenHold.settle(t.boxId, jump, ok, Date.now());
  }
  // Even after a failure: a 502 means the listing moved, and the refreshed
  // series drops the row that pointed at it. The series that shows the pane in
  // front arrives with the box's next re-read (its /live nudge) or this poll,
  // whose fetch starts after the settle (a poll already in flight may not).
  void pollStatusAfter();
}

// The pane's jump target from the latest sample, as the sidebar lists it: an
// agent pane, or a pane that runs no agent (a sidebar row can be either).
const agentTargetOf = (boxId: string, pane: string): JumpTarget | null =>
  jumpTargetOf(boxId, sidebarAgents(boxId, placesOf(boxId)), pane);

// A sidebar pane row's or a board card's click: docks through openPaneOnSession.
async function jumpToAgent(boxId: string, pane: string): Promise<void> {
  const t = agentTargetOf(boxId, pane);
  if (!t) return;
  await jumpToTarget(t, () => openPaneOnSession(boxId, t.session));
}

// The agent switcher's commit: the same jump, docked by the switcher's own plan
// (agentSwitcherCommit.ts planCommit, which still plans by session). A row
// whose pane is no longer in the latest sample commits nothing.
function commitSwitcherRow(row: SwitcherRow) {
  const t = agentTargetOf(row.boxId, row.pane);
  if (!t) return;
  // /term refuses a name outside the charset; switchPaneSession refuses it too.
  if (t.boxId !== LOCAL_BOX && !isSwitchableSession(t.session)) return;
  void jumpToTarget(t, () => dockSwitcherTarget(t.boxId, t.session));
}

// The switcher's docking step. Unlike openPaneOnSession it replaces the FOCUSED
// pane and closes the occupant for good (a release close, so its session stops
// counting as attached and repeated hops cannot pile parked instances up
// against the server's per-box viewer cap). The switcher is off on a phone, so
// there is no phone branch here.
function dockSwitcherTarget(boxId: string, session: string) {
  const panes = panesOf(stageRoot);
  const plan = planCommit({
    target: { boxId, session },
    panes,
    focused: focusedPaneId,
    parked: [...tabs.keys()].filter((iid) => !panes.includes(iid)),
    sessionOf: paneAgentSession,
  });
  if (plan.kind === 'focus') {
    focusedPaneId = plan.paneId;
    syncPaneFocus();
    persistStage();
    tabs.get(plan.paneId)?.term.focus();
    return;
  }
  if (plan.kind === 'switch') {
    focusedPaneId = plan.paneId;
    switchPaneSession(plan.paneId, session);
    return;
  }
  const { iid } = plan;
  // A parked terminal on another session would be reused as is by ensureTab.
  if (plan.resetTab) closeTab(iid, { keepPane: true });
  if (boxId !== LOCAL_BOX) {
    if (session === (boxFor(iid)?.sessionName || 'web')) paneSessions.delete(iid);
    else paneSessions.set(iid, session);
  }
  stageRoot = plan.kind === 'open' ? iid : replacePane(stageRoot, plan.occupant, iid);
  focusedPaneId = iid;
  // After replacePane: the occupant is off the layout, so closeTab does not undock.
  if (plan.kind === 'replace') closeTab(plan.occupant, { release: true });
  repaintStage();
}

// The check of a pane a layout select placed, or that a notice's key gave a pane again
// (pressNoticeKey): once a read of its box that began after the check was made, and after the
// box's last layout window route answered, has applied a status, put the window the layout was
// saved with in front, through the window route a pick in the pane's dropdown uses, and raise the
// notice of what is missing (raiseLayoutNotice). judgePane (layoutsView.ts) decides, against the
// box's status, or for the Host Shell against its pane places (all of them, agent or not:
// liveOfLocal). Each check holds its box's seen reports from before the select's repaint
// (seenHold.beginPending), and every way out of a check ends that hold exactly once:
//   - the verdict needs no select, the route failed, or a 409 came at or after the cap: cancel;
//   - the route put the window in front: settle (the hold then waits for a series fetched after
//     it that shows that window in front, pollStatusAfter);
//   - dropped (dropLayoutCheck), by the pass itself (the pane left the stage or shows another
//     session, the time is up: HOLD_MAX_MS from when the check was made, unless its own route is
//     out; or something threw) or from outside (another select, the Previous stage, a pick or a
//     jump on that session, paneSessionGone, the repaint's prune of an undocked pane): cancel,
//     except for a check whose own route is out, which is detached and whose route's answer
//     settles or cancels; a teardown cancels them all.
// A check that ends with a notice gives its pane that notice (the one its verdict had, for a check
// that sent a route, once the route has put the window in front); every other end clears the
// pane's notice.
// A 409 before the cap leaves the check, and a read that applied nothing leaves its checks,
// untouched for LAYOUT_RETRY_MS; one timer reads again then.
// The window is given to the hold before the route is sent (setWindow ignores a settled entry).
// One layout window route per box at a time (layoutRoutesOut), whichever check sent it: the seen
// hold takes a box to run its selects in order, and the server does not order two commands over
// one connection. Every answer, a late one included, takes the box off and has its remaining
// checks read the box again (readForLayout) before any of them is judged. Passes run on each
// status or series applied, on those reads and at the cap, and take the checks in the order they
// were made.
function runLayoutChecks(): void {
  for (const [iid, check] of [...layoutChecks]) {
    // A turn above can repaint the stage (a session notice moves its pane): a check that ended
    // meanwhile is not judged, nor is its pane's newer one dropped in its name.
    if (layoutChecks.get(iid) !== check) continue;
    const box = boxOfInstance(iid);
    try {
      if (!panesOf(stageRoot).includes(iid) || paneAgentSession(iid) !== check.saved.session || (!check.busy && Date.now() >= check.until)) {
        dropLayoutCheck(iid);
        continue;
      }
      if (check.busy || check.retryAt > Date.now() || layoutRoutesOut.has(box) || layoutUnread.has(check)) continue;
      const local = box === LOCAL_BOX;
      const live = local ? liveOfLocal(placesOf(LOCAL_BOX)) : liveOfStatus(latestStatus[box]);
      const v = judgePane(check.saved, live, { configured: ownSessionOf(box), local });
      if (v.pending) continue;
      if (v.select) {
        seenHold.setWindow(box, check.hold, check.saved.session, v.select);
        check.busy = true;
        check.notice = v.notice; // raised once the route has put the window in front
        layoutRoutesOut.add(box);
        void selectLayoutWindow(iid, check, v.select);
        continue;
      }
      dropLayoutCheck(iid);
      if (v.notice) raiseLayoutNotice(iid, check, v.notice);
    } catch {
      // Whatever threw, the check ends here (dropLayoutCheck: with its hold, unless its route is
      // out). A route already sent still answers as any does: it ends a detached check's hold,
      // takes the box off layoutRoutesOut, and has the box's remaining checks read it again.
      dropLayoutCheck(iid);
    }
  }
}

// A fresh read of a box for the checks of it that wait for one and may be read now: the probe the
// pane dropdown uses, asked to begin after this call (`fresh`: no freshness window, never one
// already in flight), or for the Host Shell, which has no probe, its series, the server's history,
// which can predate the call. The checks waiting now are judged once it has applied a status; a
// probe that failed applied none, so they wait LAYOUT_RETRY_MS and read again, until their own
// cap. Never while a layout window route is out on the box: its answer asks again.
function readForLayout(box: string): void {
  if (layoutRoutesOut.has(box)) return;
  const at = Date.now();
  const waiting = [...layoutChecks]
    .filter(([iid, c]) => boxOfInstance(iid) === box && layoutUnread.has(c) && c.retryAt <= at && at < c.until)
    .map(([, c]) => c);
  if (!waiting.length) return;
  const epoch = layoutEpoch;
  const read = box === LOCAL_BOX ? trackFleet(pollHealth()).then(() => true) : freshProbe.refresh(box, { fresh: true });
  void read.catch(() => false).then((applied) => {
    if (epoch !== layoutEpoch) return;
    if (applied) for (const c of waiting) layoutUnread.delete(c);
    else retryLayoutRead(box, waiting);
    runLayoutChecks();
  });
}

// `checks` of `box` are left alone for LAYOUT_RETRY_MS, then read again: one timer per wait.
function retryLayoutRead(box: string, checks: LayoutCheck[]): void {
  const at = Date.now() + LAYOUT_RETRY_MS;
  for (const c of checks) c.retryAt = at;
  const epoch = layoutEpoch;
  const timer = setTimeout(() => {
    layoutRetryTimers.delete(timer);
    if (epoch !== layoutEpoch) return;
    for (const c of checks) if (c.retryAt === at) c.retryAt = 0;
    readForLayout(box);
  }, LAYOUT_RETRY_MS);
  layoutRetryTimers.add(timer);
}

// The checks of a box wait for a read again: something may have moved its windows.
function unreadLayoutChecks(box: string): void {
  for (const [iid, c] of layoutChecks) if (boxOfInstance(iid) === box) layoutUnread.add(c);
}

// A check's window route and what its answer does. The box comes off layoutRoutesOut on every
// answer. If the check is still the pane's, the answer ends it (a success settles its hold and
// raises the notice its verdict had, anything else cancels it and clears the pane's notice),
// except a 409 before its cap: setup is running there, so the check stays, and it and the box's
// other checks are read again only after LAYOUT_RETRY_MS. If it was detached meanwhile, the answer
// ends its hold the same way and touches no check and no notice: the pane may have a newer check
// with a hold of its own. Then the box's remaining checks read the box again.
async function selectLayoutWindow(iid: string, check: LayoutCheck, windowId: string): Promise<void> {
  const box = boxOfInstance(iid);
  const epoch = layoutEpoch;
  let answer: 'ok' | 'again' | 'failed' = 'failed';
  try {
    if (box === LOCAL_BOX) await api.localSelectWindow(windowId);
    else await api.selectWindow(box, check.saved.session, windowId);
    answer = 'ok';
  } catch (e) {
    if (statusOf(e) === 409) answer = 'again';
  }
  if (epoch !== layoutEpoch) return; // signed out: the record and the hold went with the workspace
  layoutRoutesOut.delete(box);
  unreadLayoutChecks(box);
  check.busy = false;
  if (layoutChecks.get(iid) === check) {
    if (answer === 'again' && Date.now() < check.until) {
      retryLayoutRead(box, [check]);
      return;
    }
    layoutChecks.delete(iid);
    layoutUnread.delete(check);
    endLayoutHold(box, check, answer === 'ok');
    if (answer === 'ok' && check.notice) raiseLayoutNotice(iid, check, check.notice);
    else setPaneNotice(iid, null);
  } else if (layoutDetached.delete(check)) endLayoutHold(box, check, answer === 'ok');
  readForLayout(box);
}

// A check's hold, once its route has answered: settled on success (it was given its window before
// the route went out), cancelled otherwise.
function endLayoutHold(box: string, check: LayoutCheck, ok: boolean): void {
  if (!ok) { seenHold.cancel(box, check.hold); return; }
  seenHold.settle(box, check.hold, true, Date.now());
  void pollStatusAfter();
}

// A pane's check ends: it leaves the map and is never judged or sent again. Its hold is cancelled,
// unless its own route is out: a sent route cannot be recalled and may already have moved the
// window, so the check is detached and the route's answer ends the hold (selectLayoutWindow).
// The pane's notice goes too: the one place that ends a check with a notice raises it after this.
// Every dropper goes through here.
function dropLayoutCheck(iid: string): void {
  const check = layoutChecks.get(iid);
  if (!check) return;
  layoutChecks.delete(iid);
  layoutUnread.delete(check);
  if (check.busy) layoutDetached.set(check, boxOfInstance(iid));
  else seenHold.cancel(boxOfInstance(iid), check.hold);
  setPaneNotice(iid, null);
}

// The checks of every docked pane that shows `session` of `box` end (dropLayoutCheck).
function dropLayoutChecksShowing(box: string, session: string): void {
  for (const iid of [...layoutChecks.keys()]) {
    if (boxOfInstance(iid) === box && panesOf(stageRoot).includes(iid) && paneAgentSession(iid) === session) dropLayoutCheck(iid);
  }
}

// Every check ends (dropLayoutCheck), and the caps' passes and the retry timers with them. A route
// still out keeps its box in layoutRoutesOut, and a detached check its hold, until it answers.
function clearLayoutChecks(): void {
  for (const iid of [...layoutChecks.keys()]) dropLayoutCheck(iid);
  layoutUnread.clear();
  for (const t of layoutRetryTimers) clearTimeout(t);
  layoutRetryTimers.clear();
  for (const t of layoutCapTimers) clearTimeout(t);
  layoutCapTimers.clear();
}

// A check of `iid` for the pane `saved` of a layout, as a select makes one: a pending seen hold of
// its box (before any repaint it is made for), waiting for a fresh read, ending HOLD_MAX_MS from
// now unless its own route is out then. The caller asks for the read (readForLayout) and the pass
// at the cap (armLayoutCap).
function addLayoutCheck(iid: string, of: LayoutOf, slot: string, saved: LayoutPane): LayoutCheck {
  const check: LayoutCheck = { layoutId: of.layoutId, name: of.name, stamp: of.stamp, slot, saved, hold: seenHold.beginPending(boxOfInstance(iid)), until: Date.now() + HOLD_MAX_MS, busy: false, retryAt: 0, notice: null };
  layoutChecks.set(iid, check);
  layoutUnread.add(check);
  return check;
}

// A pass at the cap of the checks made now.
function armLayoutCap(): void {
  const timer = setTimeout(() => {
    layoutCapTimers.delete(timer);
    runLayoutChecks();
  }, HOLD_MAX_MS);
  layoutCapTimers.add(timer);
}

// What a check found missing becomes its pane's notice, in place of any it had. Never for a pane
// that has left the stage or that shows another session than the one the layout saved (its notice
// is cleared instead), except the session notice: that session is gone, so the pane is on the box's
// own, and a pane that still holds the override is taken there now, as paneSessionGone takes it,
// with the notice and without the corner message.
function raiseLayoutNotice(iid: string, check: LayoutCheck, notice: Notice): void {
  const docked = panesOf(stageRoot).includes(iid);
  if (!docked || (notice.kind !== 'session' && paneAgentSession(iid) !== check.saved.session)) {
    setPaneNotice(iid, null);
    return;
  }
  setPaneNotice(iid, { notice, layoutId: check.layoutId, name: check.name, stamp: check.stamp, slot: check.slot, saved: check.saved });
  if (notice.kind === 'session' && paneSessions.get(iid) === notice.session) {
    paneSessions.delete(iid);
    closeTab(iid, { keepPane: true });
    repaintStage();
    void pollStatus(); // the list this pane's picker shows still has the old session
  }
}

// The notice of `iid` becomes `entry` (null: none), and the headers show it without a repaint.
function setPaneNotice(iid: string, entry: PaneNotice | null): void {
  if (entry) paneNotices.set(iid, entry);
  else if (!paneNotices.delete(iid)) return;
  syncPaneNotices();
}

function clearPaneNotices(): void {
  paneNotices.clear();
  syncPaneNotices();
}

// The manager replaced the stage of `layoutId`, deleted it or found it gone (layoutsModal.ts): what
// a select of it left on the stage no longer describes it. A notice holds the pane as the select
// read it, and its key's create reads the stored layout, so after a replace the key would act on
// another box, session or window than the chip names, and after a delete every press would be
// refused. Its notices end, and its checks still out (dropLayoutCheck), which would raise one from
// the same read. A rename changes neither and is not reported here.
function endLayoutNotices(layoutId: string): void {
  for (const [iid, check] of [...layoutChecks]) if (check.layoutId === layoutId) dropLayoutCheck(iid);
  for (const [iid, e] of [...paneNotices]) if (e.layoutId === layoutId) paneNotices.delete(iid);
  syncPaneNotices();
}

// The manager saved a rename alone (layoutsModal.ts): `before` is the record it listed, `after` the
// answer, with a new `updatedAt`. A key's create carries the stamp its notice holds, and the server
// refuses one that is not the record's (409 `layout changed`), so the checks and notices that hold
// `before`'s stamp take `after`'s, and its name, and their keys keep working. One that holds an
// older stamp was read from a layout rewritten since: it keeps it, and its key is refused. When the
// answer's stage is not the one the manager listed (another tab replaced it in between), the
// layout's notices end instead, as on a replace here. A rename made in another tab or browser moves
// the stamp without this, and the next press of a key is refused once.
function restampLayout(before: Layout, after: Layout): void {
  if (!sameStage(before, after)) { endLayoutNotices(after.id); return; }
  for (const held of [...layoutChecks.values(), ...paneNotices.values()]) {
    if (held.layoutId !== after.id || held.stamp !== before.updatedAt) continue;
    held.stamp = after.updatedAt;
    held.name = after.name;
  }
}

// Each header's notice slot shows its pane's notice (layoutNotice.ts). A view is kept while its
// header and its entry are the ones it was built for, else destroyed (its document listener and the
// observers that fit its header with it) and, for an entry that stands, built again in the header
// there is now: with its key disabled while that entry's create is out.
function syncPaneNotices(): void {
  for (const [iid, m] of [...noticeViews]) {
    if (paneHeaders.get(iid)?.noticeSlot === m.slot && paneNotices.get(iid) === m.entry) continue;
    m.view.destroy();
    m.view.el.remove();
    noticeViews.delete(iid);
  }
  for (const [iid, header] of paneHeaders) {
    const entry = paneNotices.get(iid);
    if (!entry || noticeViews.has(iid)) continue;
    const view = buildLayoutNotice(entry.notice, {
      ...(noticeKey(entry.notice) ? { onKey: () => pressNoticeKey(iid, entry) } : {}),
      onDismiss: () => { if (paneNotices.get(iid) === entry) setPaneNotice(iid, null); },
      pending: noticePressing.has(entry),
    });
    view.mount(header.noticeSlot);
    noticeViews.set(iid, { entry, slot: header.noticeSlot, view });
  }
}

// The create's 409s after which the pane is judged again, as after a create that worked.
const JUDGE_AGAIN = new Set(['nothing to create', 'window first', 'session first']);

// A notice's key: the layout's create route makes the one missing thing on the box. The request
// names the layout, the slot and what to create, and carries the layout's stamp as the select read
// it; the server reads the box and decides. A 409 `nothing to create` is done too (it is back
// already), and so are 409 `window first` and `session first` (JUDGE_AGAIN: what the key would fix
// is inside something that went since the notice was raised): no toast, and the new check judges
// the pane again and raises the notice for what is missing now. A 409 `layout changed` says the
// layout was rewritten since (in another tab, or renamed there): nothing was created, every notice
// and check of that layout ends (endLayoutNotices), and one line says to select it again; nothing
// is retried. Any other refusal is a toast, and the notice stays. Once done the notice goes, the
// pane of a session notice is put on the session the key made (pane-local, as a pick in its
// dropdown is), and the pane gets a new check, made as applyLayout makes one: the select's own
// machinery reads the box, judges the pane, puts its
// window in front and raises the next notice, if something else is missing. Nothing here reads the
// box, judges or sends a window route. An answer for a notice that is no longer the pane's
// (dismissed, replaced, cleared, the pane gone), or that comes after a sign-out, does nothing more.
// One create per notice at a time: while it is out the notice is in noticePressing, a press does
// nothing, and a view built meanwhile draws its key disabled until the answer.
async function pressNoticeKey(iid: string, entry: PaneNotice): Promise<void> {
  const key = noticeKey(entry.notice);
  if (!key || paneNotices.get(iid) !== entry || noticePressing.has(entry)) return;
  const epoch = layoutEpoch;
  let made = true;
  let changed = false;
  noticePressing.add(entry);
  try {
    await layoutsApi.create(entry.layoutId, entry.slot, key.what, entry.stamp);
  } catch (e: any) {
    if (!(statusOf(e) === 409 && JUDGE_AGAIN.has(e?.message))) {
      made = false;
      changed = statusOf(e) === 409 && e?.message === 'layout changed';
      if (epoch === layoutEpoch) showToast(changed ? layoutChangedLine(entry.name) : (e?.message || 'create failed'), 'error');
    }
  } finally {
    noticePressing.delete(entry);
    const shown = noticeViews.get(iid);
    if (shown?.entry === entry) shown.view.setPending(false);
  }
  if (changed && epoch === layoutEpoch) endLayoutNotices(entry.layoutId);
  if (!made || epoch !== layoutEpoch || paneNotices.get(iid) !== entry || !panesOf(stageRoot).includes(iid)) return;
  setPaneNotice(iid, null);
  // Before the switch's repaint, as a select makes its checks before its own: what that repaint
  // reports in front is not yet the saved window.
  addLayoutCheck(iid, entry, entry.slot, entry.saved);
  if (entry.notice.kind === 'session') switchPaneSession(iid, entry.saved.session);
  armLayoutCap();
  readForLayout(boxOfInstance(iid));
}

// A saved layout's select, from the Layouts manager (layoutsModal.ts): the stage becomes the
// layout's arrangement in one repaint. layoutsView.ts's planSelect decides which pane each slot
// takes; this only carries the plan out, and it writes nothing: no PATCH, no create route. Each
// pane opens on its session through the pane-local override, as a pick in its dropdown does
// (switchPaneSession), and the attach is the one any opening pane makes. What it runs on a box
// beyond that is its checks' reads and window selects (runLayoutChecks).
//   - A pane already on the wanted box and session, docked or parked, is used as it is.
//   - A pane that must change session (`reset`) has its terminal closed first, or ensureTab would
//     reuse it on the old one; a fresh pane id has no terminal yet and opens on the repaint.
//   - Docked panes the layout does not take are closed with a release, as the agent switcher's
//     occupant is: a terminal left parked keeps its session counted as attached (its agents'
//     notifications stay suppressed) and counts against the server's per-box viewer cap.
// The Host Shell is a known box (LOCAL_BOX), or planSelect would drop its slot.
// Then each placed pane gets a check (runLayoutChecks), made before the repaint with a pending seen
// hold of its box: the repaint reports what the series in hand shows in front, which is the window
// each session had before the select, not the one its check may yet put there. The cap is the
// stage's: every check of it ends HOLD_MAX_MS after the select unless its own route is out then.
function applyLayout(layout: Layout): void {
  const docked = panesOf(stageRoot);
  const plan = planSelect({
    layout,
    knownBoxes: [...allBoxes.map((b) => b.id), LOCAL_BOX],
    docked,
    parked: [...tabs.keys()].filter((iid) => !docked.includes(iid)),
    sessionOf: paneAgentSession,
  });
  if (plan.root === null) {
    showToast(noBoxLeftLine(layout.name), 'error');
    return;
  }
  // Before anything changes: what this select replaces becomes the Previous stage, unless the
  // select leaves the stage as it is (the layout on the stage, or one whose gone boxes leave just
  // what is there). Decided by the plan's result and the session each pane will show, not by the
  // layout, so a select that changes nothing never overwrites the Previous stage there is.
  const picks: Record<string, string> = {};
  for (const { iid, session } of Object.values(plan.assign)) picks[iid] = session;
  if (!sameArrangement({ root: plan.root, sessions: shownSessions(plan.root, picks, ownSessionOf) }, stageShown())) keepPrevious(layout.name);
  // keepPane: the stage is replaced below, so closeTab must not undock (and repaint) one by one.
  for (const iid of plan.release) {
    closeTab(iid, { keepPane: true, release: true });
    paneSessions.delete(iid);
  }
  for (const { iid, session, reset } of Object.values(plan.assign)) {
    if (reset && tabs.has(iid)) closeTab(iid, { keepPane: true });
    if (isLocalPane(iid) || session === (boxFor(iid)?.sessionName || 'web')) paneSessions.delete(iid);
    else paneSessions.set(iid, session);
  }
  stageRoot = plan.root;
  focusedPaneId = plan.focusedId;
  clearLayoutChecks(); // an earlier select's checks would move these panes too
  clearPaneNotices(); // and its notices were about that layout
  const made: string[] = [];
  for (const slot of panesOf(layout.root)) {
    const a = plan.assign[slot];
    if (!a) continue;
    addLayoutCheck(a.iid, { layoutId: layout.id, name: layout.name, stamp: layout.updatedAt }, slot, layout.panes[slot]);
    made.push(a.iid);
  }
  repaintStage();
  // One fresh read per box (readForLayout); a box with a layout window route still out reads once
  // that route answers.
  for (const box of new Set(made.map((iid) => boxOfInstance(iid)))) readForLayout(box);
  armLayoutCap();
  if (plan.dropped.length > 0) {
    const gone = [...new Set(plan.dropped.map((slot) => layout.panes[slot]?.boxName).filter((n): n is string => !!n))];
    showToast(droppedLine(layout.name, gone, Object.keys(plan.assign).length, panesOf(layout.root).length));
  }
}

// The Previous stage (layoutsView.ts): the stage a select or the logo is about to replace, kept in
// this tab's sessionStorage, so a reload keeps it and another tab has its own; never sent to the
// server. Nothing for an empty stage. `before` is the name of the layout that replaces it (null
// for the logo), `back` says the Previous stage card's select replaces it. Storage can be full or
// blocked: that loses the card, never the select or the logo click that called this.
function keepPrevious(before: string | null, back = false): void {
  if (stageRoot == null) return;
  try {
    sessionStorage.setItem(PREVIOUS_STAGE_KEY, encodePrevious(serialize(stageRoot, focusedPaneId, dockedOverrides()), before, back));
  } catch { /* storage full or blocked */ }
}

// A box's own session, as a pane with no pick of its own shows it (attachedSession's fallback).
const ownSessionOf = (box: string): string => allBoxes.find((b) => b.id === box)?.sessionName || 'web';
// The stage and a kept stage as sameArrangement compares them: every pane with the session it shows.
const stageShown = () => ({ root: stageRoot, sessions: shownSessions(stageRoot, dockedOverrides(), ownSessionOf) });
const keptShown = (prev: PreviousStage) => ({ root: prev.root, sessions: shownSessions(prev.root, prev.sessions, ownSessionOf) });

// What this tab kept, pruned of the boxes that are gone; null when nothing usable is there.
function readPrevious(): PreviousStage | null {
  let raw: string | null = null;
  try { raw = sessionStorage.getItem(PREVIOUS_STAGE_KEY); } catch { /* storage blocked */ }
  return decodePrevious(raw, [...allBoxes.map((b) => b.id), LOCAL_BOX]);
}

// The Previous stage card's select: the kept stage comes back in one repaint, set as the boot
// restore sets the stage of the last visit, and the stage it replaces is kept in its place. The
// same two rules as applyLayout: nothing here touches a box (no PATCH, no create route, the
// sessions are pane-local overrides), and a docked pane that leaves the stage is closed with a
// release. A pane whose terminal is on another session than the kept one has it closed first, or
// ensureTab would reuse it; a pane with no terminal opens on the repaint. No checks, no notices:
// the notices of the layout being left go with it. The card was drawn from a kept stage that still
// had a box, and nothing else in this tab writes it, so finding none now means its boxes were
// removed since: said as applyLayout says it, and the stage stays as it is.
function applyPrevious(): void {
  const prev = readPrevious();
  if (!prev) {
    showToast(noBoxLeftLine('Previous stage'), 'error');
    return;
  }
  clearLayoutChecks(); // a check of the layout being left must not move a pane the kept stage keeps
  clearPaneNotices();
  if (!sameArrangement(keptShown(prev), stageShown())) keepPrevious(null, true);
  const kept = new Set(panesOf(prev.root));
  // keepPane: the stage is replaced below, so closeTab must not undock (and repaint) one by one.
  for (const iid of panesOf(stageRoot)) {
    if (kept.has(iid)) continue;
    closeTab(iid, { keepPane: true, release: true });
    paneSessions.delete(iid);
  }
  for (const iid of kept) {
    const session = isLocalPane(iid) ? undefined : prev.sessions[iid];
    if (tabs.has(iid) && attachedSession(iid) !== (session ?? (boxFor(iid)?.sessionName || 'web'))) closeTab(iid, { keepPane: true });
    if (session === undefined) paneSessions.delete(iid);
    else paneSessions.set(iid, session);
  }
  stageRoot = prev.root;
  focusedPaneId = prev.focusedId;
  repaintStage();
}

// The Previous stage card: null when nothing is kept or it shows what the stage shows already.
// Each pane's session is the one it shows: its override, else the box's own (`local` for the Host
// Shell).
function previousCard(): PreviousCard | null {
  const prev = readPrevious();
  if (!prev) return null;
  const kept = keptShown(prev);
  if (sameArrangement(kept, stageShown())) return null;
  return { root: prev.root, sessions: kept.sessions, before: prev.before, back: prev.back === true };
}

// A select from the manager plans from a box list read at the select. A box removed in another
// tab or browser since this tab last read its list would get a pane, and the stage the select
// keeps as the Previous stage would hold that box's docked pane: read back without it, the kept
// stage can equal the one the select makes, the card is hidden and the stage kept before it is
// lost. The read closes such a pane first (closeGoneBoxes), so the select sees the stage without
// it. A read that fails leaves the list in hand, which is what a select planned from before.
async function selectLayout(layout: Layout): Promise<void> {
  try { await refresh(); } catch { /* the list in hand */ }
  applyLayout(layout);
}

// What the Layouts manager asks of the stage.
function layoutsHooks(): LayoutsHooks {
  return {
    boxes: () => allBoxes.map((b) => ({ id: b.id, label: b.label })),
    stageDraft: () => draftOfStage(stageRoot, focusedPaneId, paneAgentSession),
    matches: (l) => stageMatches(l, stageRoot, paneAgentSession),
    previous: previousCard,
    onSelect: (layout) => { void selectLayout(layout); },
    onSelectPrevious: applyPrevious,
    onLayoutChanged: endLayoutNotices,
    onLayoutRenamed: restampLayout,
    toast: showToast,
  };
}

// keepPane tears down the terminal but leaves the pane in the layout — used
// when the pane is about to show a stopped/setting-up panel, or when a
// reconnect will immediately rebuild the terminal in place.
// `release` is only for a pane that leaves the stage for good (the one the agent
// switcher replaces, those a layout select does not take): its socket closes
// with TERM_RELEASE_CODE so the server drops the PTY at once (see termClose.ts).
function closeTab(id: string, opts?: { keepPane?: boolean; release?: boolean }) {
  const t = tabs.get(id);
  if (t) {
    t.term.dispose({ release: opts?.release }); t.el.remove(); tabs.delete(id); connStates.delete(id);
  }
  // A keepPane teardown is a reconnect/switch that rebuilds this very pane, so
  // its session override must survive; a full teardown retires the instance —
  // outside the `if (t)` guard so a pane with no live tab (a stopped/
  // setting-up panel never had one) still has its override cleared, not left
  // to resurrect onto whatever ordinal gets re-minted next.
  if (!opts?.keepPane) paneSessions.delete(id);
  if (isLocalPane(id)) updateLocalDot();
  if (!opts?.keepPane && panesOf(stageRoot).includes(id)) undockBox(id);
}

async function openLocalShellEditModal() {
  let currentShell = 'none';
  try { currentShell = (await api.getLocalShell()).shell; } catch {}

  const form = document.createElement('form');
  form.className = 'modal';

  const title = document.createElement('h2');
  title.textContent = 'Local shell';

  // Radio group for shell framework
  const shellGroup = document.createElement('fieldset');
  shellGroup.className = 'radio-group';
  const shellLegend = document.createElement('legend');
  shellLegend.textContent = 'Shell framework';
  shellGroup.append(shellLegend);

  const isShell = (v: string) => currentShell === v
    || (v === 'none' && !['none', 'omz', 'omb'].includes(currentShell));
  const shellNone = makeRadio('localShellFramework', 'none', 'None', isShell('none'));
  const shellZsh = makeRadio('localShellFramework', 'omz', 'Oh My Zsh', isShell('omz'));
  const shellBash = makeRadio('localShellFramework', 'omb', 'Oh My Bash', isShell('omb'));
  shellGroup.append(shellNone.wrap, shellZsh.wrap, shellBash.wrap);

  // Fire-on-save action, not persisted state: unchecked on every open, so a
  // reopened dialog never re-runs the install just because it ran once.
  const hooksLine = document.createElement('label');
  hooksLine.className = 'check-field';
  const hooksCheck = document.createElement('input');
  hooksCheck.type = 'checkbox';
  const hooksText = document.createElement('span');
  hooksText.textContent = 'Install Claude Code hooks and voice link (agent badge, notifications, and mic link for this host)';
  hooksLine.append(hooksCheck, hooksText);
  const ocLine = document.createElement('label');
  ocLine.className = 'check-field';
  const ocCheck = document.createElement('input');
  ocCheck.type = 'checkbox';
  const ocText = document.createElement('span');
  ocText.textContent = 'Also install the OpenCode agent-state plugin on this host';
  ocLine.append(ocCheck, ocText);

  const err = document.createElement('p');
  err.className = 'err';
  err.setAttribute('role', 'alert');
  const actions = document.createElement('div');
  actions.className = 'modal-actions';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.textContent = 'Cancel';
  const submit = document.createElement('button');
  submit.type = 'submit';
  submit.textContent = 'Save';
  actions.append(cancel, submit);

  form.append(title, shellGroup, hooksLine, ocLine, err, actions);
  const { close } = openModal({ modal: form, mount: app });
  cancel.addEventListener('click', close);

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    submit.disabled = true;
    const selected = (form.querySelector('input[name="localShellFramework"]:checked') as HTMLInputElement)?.value;
    if (!selected) { submit.disabled = false; return; }
    try {
      const res = await api.updateLocalShell(selected, hooksCheck.checked, ocCheck.checked);
      // The checkbox installs two things on this host now — the agent-state
      // hooks and the voice link's capture device — so report whichever did
      // not land, not just the first.
      const missed = [res.agentHooks, res.voiceLink, res.opencodePlugin, res.oscReporter].filter((r): r is PushResult => !!r && !r.ok);
      if (missed.length) {
        // The shell change saved; only the install needs attention. Keep the
        // dialog open so the message is actually seen.
        // The pushers are shared with the SSH path, so their reasons talk
        // about "the box"; here the target is this host. Reworded at the seam
        // rather than in the server strings, which both paths read.
        const here = (t: string) => t.replace('on the box', 'on this host').replace('the box has', 'this host has');
        const what = (r: PushResult) => (r.target === 'voice-link' ? 'voice link' : r.target === 'opencode-plugin' ? 'OpenCode plugin' : r.target === 'osc-reporter' ? 'pane reporter' : 'hooks');
        err.textContent = `Shell saved; ${missed.map((r) => (r.skipped
          ? `${what(r)} skipped: ${here(r.skipped)}`
          : `${what(r)} install failed: ${r.error || 'unknown error'}`)).join('; ')}`;
        hooksCheck.checked = false;
        ocCheck.checked = false;
        submit.disabled = false;
        return;
      }
      close();
    } catch (ex: any) {
      err.textContent = ex?.message || 'Could not save shell setting';
      submit.disabled = false;
    }
  });
}

// One provision run owns the shared static panel at a time. Module-level state
// so a re-open can cancel the previous run's pending poll timer / auto-close
// and dispose any live interactive terminal (whose WebSocket would otherwise
// keep streaming into a detached element), and so logout/session-expiry can
// tear the panel down too.
let activeProvisionCleanup: (() => void) | null = null;

function closeProvisionPanel() {
  const panel = document.getElementById('provision-panel')!;
  panel.classList.remove('open');
  const cleanup = activeProvisionCleanup;
  activeProvisionCleanup = null;
  cleanup?.();
}

// Poll-based setup viewer: POSTs a durable server-side setup job, then polls
// it (GET /api/setup/:id) instead of streaming a live WebSocket terminal —
// the job survives Tmuxifier restarts, so a reload/reconnect just resumes
// polling. `needs-interactive` (sudo password required) falls back to the
// existing WS PTY (openProvisionTerminal) so the user can type it in; the
// server marks the job's outcome from that session (markInteractiveResult),
// so polling simply keeps going until the status changes.
//
// The server refuses the job with 409 when the box's linked guest is stopped. That is no failure:
// the panel goes and one notice says setup did not run, in words for what `ask`ed. `hold` is for a
// guest last read as stopped, where that is the answer to expect: the panel stays closed until the
// server has answered, so it does not flash open for a job that never starts.
function openProvisionPanel(box: Box, options: SetupOptionsValues, { ask, hold }: { ask: 'saved' | 'added'; hold: boolean }) {
  const panel = document.getElementById('provision-panel')!;
  const title = panel.querySelector('.provision-title')!;
  const status = panel.querySelector('.provision-status')!;
  const container = panel.querySelector('.provision-term') as HTMLElement;
  const closeBtn = panel.querySelector('.provision-close') as HTMLElement;

  // Tear down any previous run first (pending poll timer / auto-close, live interactive WS).
  closeProvisionPanel();

  title.textContent = `Setup — ${box.label}`;
  status.textContent = '';
  status.className = 'provision-status';
  container.innerHTML = '';
  if (!hold) panel.classList.add('open');

  // Every option the form collected rides along to the server: seedAiAuth is
  // what makes the setup job seed itself on completion, the `claude` tools
  // entry what makes it push the statusline + agent hooks, so a field named
  // here but not forwarded silently disables that feature. Hence the shared
  // spread rather than a hand-written list — a hand-written list once dropped
  // the (since-removed) statusline checkbox's flag exactly that way.
  const opts = setupStartPayload(options);
  const log = document.createElement('pre');
  log.className = 'provision-log';
  const actions = document.createElement('div');
  actions.className = 'modal-actions';
  container.append(log, actions);

  let currentJobId: string | null = null;
  // Closed, or taken over by another box's run: an answer that lands later leaves the shared panel alone.
  let ended = false;
  let autoCloseTimer: number | undefined;
  // One interactive session at a time: a second "Finish interactively" click
  // must not start a concurrent setup script run on the same box.
  const interactive = createInteractiveLauncher<ReturnType<typeof openProvisionTerminal>>();
  // Shared poll loop (setupPoller.ts); the onJob policy below renders this
  // panel's chrome and decides the cadence per status.
  const poller = createSetupJobPoller<SetupJob>({
    fetchJob: () => api.getSetup(currentJobId!),
    onJob: (job) => {
      if (!job) return 1500; // transient fetch error — keep trying
      status.textContent = setupStatusText(job);
      const tone = setupStatusTone(job.status);
      status.className = 'provision-status' + (tone ? ` ${tone}` : '');
      log.textContent = job.log || '';
      log.scrollTop = log.scrollHeight;
      renderActions(job.status);
      if (job.status === 'running') return 1500;
      if (job.status === 'done') {
        refresh();
        // The seed already ran server-side, before this status flip — so the
        // outcome is here on the first (and only) 'done' this poller sees.
        // Nothing to request, nothing to race, nothing to guard.
        const seedTxt = formatSeedResults(job.seed);
        if (seedTxt) status.textContent = `${status.textContent} · auth: ${seedTxt}`;
        const slTxt = formatStatuslineResult(job.statusline);
        if (slTxt) status.textContent = `${status.textContent} · ${slTxt}`;
        const ahTxt = formatStatuslineResult(job.agentHooks);
        if (ahTxt) status.textContent = `${status.textContent} · ${ahTxt}`;
        const amTxt = formatStatuslineResult(job.agentMail);
        if (amTxt) status.textContent = `${status.textContent} · ${amTxt}`;
        // Its own formatter, not the shared one: the voice-link phase reports
        // what happened to Claude's `voice` setting as well as to the device.
        const vlTxt = formatVoiceLinkResult(job.voiceLink);
        if (vlTxt) status.textContent = `${status.textContent} · ${vlTxt}`;
        const ocTxt = formatStatuslineResult(job.opencodePlugin);
        if (ocTxt) status.textContent = `${status.textContent} · ${ocTxt}`;
        const orTxt = formatStatuslineResult(job.oscReporter);
        if (orTxt) status.textContent = `${status.textContent} · ${orTxt}`;
        const psTxt = formatStatuslineResult(job.postScript);
        if (psTxt) status.textContent = `${status.textContent} · ${psTxt}`;
        // An outcome deserves longer on screen than a bare success.
        autoCloseTimer = window.setTimeout(() => closeProvisionPanel(), (seedTxt || slTxt || ahTxt || amTxt || vlTxt || ocTxt || orTxt || psTxt) ? 5000 : 2000);
        return null;
      }
      if (job.status === 'needs-interactive') return 2500;
      return null; // error / interrupted: terminal for this run — Retry/Remove/Close cover it
    },
  });
  const stop = () => {
    ended = true;
    poller.stop();
    if (autoCloseTimer) clearTimeout(autoCloseTimer);
    // Disposes a live interactive session; no-op when its own onComplete
    // already ran. Only matters if the panel is closed mid-session.
    interactive.stop();
  };

  function btn(label: string, onclick: () => void, cls = '') {
    const b = document.createElement('button'); b.type = 'button'; if (cls) b.className = cls; b.textContent = label; b.onclick = onclick; return b;
  }

  function renderActions(jobStatus: SetupJob['status']) {
    actions.replaceChildren();
    for (const a of setupActions(jobStatus)) {
      if (a === 'close') actions.append(btn('Close', () => closeProvisionPanel()));
      else if (a === 'retry') actions.append(btn('Retry', () => { void begin('retry'); }, 'pve-primary'));
      else if (a === 'remove') actions.append(btn('Remove box', async () => {
        if (!confirm(`Remove box ${box.label}?`)) return;
        await api.removeBox(box.id);
        stop();
        closeProvisionPanel();
        refresh();
      }, 'danger'));
      else if (a === 'finish-interactive') {
        const b = btn('Finish interactively', () => { finishInteractive(); b.disabled = true; pulse(); }, 'pve-primary');
        // The halo marks the one key the operator has to press — this panel's
        // whole reason for still being on screen. It drops the moment the key
        // goes dead, since a pulsing disabled key is a lie.
        const pulse = () => b.classList.toggle('awaiting', !b.disabled);
        // The poll re-renders these actions while the job stays
        // needs-interactive — keep the button disabled while a session is live.
        b.disabled = interactive.active();
        pulse();
        actions.append(b);
      }
    }
  }

  function finishInteractive() {
    // The existing WS PTY runs the same idempotent script with the user present
    // to type the sudo password. On exit, the server marks the job; the
    // background poll (still running) picks up the new status.
    if (interactive.active()) return;
    log.style.display = 'none';
    const term = document.createElement('div'); term.style.height = '320px'; container.insertBefore(term, actions);
    interactive.launch(() => openProvisionTerminal(term, box.id, opts, () => {
      interactive.done();
      log.style.display = '';
      term.remove();
    }));
  }

  async function begin(asked: SetupAsk) {
    try {
      const s = await api.startSetup(box.id, opts);
      if (ended) return;
      panel.classList.add('open');
      currentJobId = s.id;
      poller.start();
    } catch (e) {
      if (statusOf(e) === 409) {
        if (!ended) closeProvisionPanel();
        // Two sentences and something to do: longer than a toast's usual stay.
        showToast(setupSkippedText(asked), 'info', 9000);
        return;
      }
      if (ended) return;
      panel.classList.add('open');
      status.textContent = e instanceof Error ? e.message : 'Failed to start setup';
      status.className = 'provision-status error';
      renderActions('error');
    }
  }

  activeProvisionCleanup = stop;
  // Always dismissible — a hung/slow setup used to leave the panel covering
  // the screen with no way out short of a reload. onclick assignment (not
  // addEventListener) so re-opens never stack stale handlers that would
  // close the panel over a newer run.
  closeBtn.style.display = '';
  (closeBtn as HTMLButtonElement).onclick = () => closeProvisionPanel();
  void begin(ask);
}

// Edit opens from a freshly fetched copy of the box: the server rewrites a
// Proxmox link on its own (node auto-follow, cross-cluster follow), and the
// cached `allBoxes` entry would otherwise show — and pre-select in the picker —
// the cluster and node the guest has already left. A failed fetch opens the
// cached copy, exactly as before. The refreshed entry replaces the cached one
// so the next open, and anything else reading the box, sees it too.
function openBoxDialog(box?: Box) {
  if (!box) { buildBoxDialog(); return; }
  void api.boxes()
    .catch(() => null)
    .then((list) => {
      const fresh = freshBoxFrom(list, box);
      allBoxes = allBoxes.map((item) => (item.id === fresh.id ? fresh : item));
      buildBoxDialog(fresh);
    });
}

function buildBoxDialog(box?: Box) {
  const isEdit = !!box;
  const fields: Record<string, HTMLInputElement> = {};
  function field(name: string, label: string, opts: { placeholder?: string; value?: string; type?: string; list?: string } = {}) {
    const wrap = document.createElement('label');
    wrap.className = 'field';
    const span = document.createElement('span');
    span.textContent = label;
    const input = document.createElement('input');
    input.type = opts.type || 'text';
    if (opts.placeholder) input.placeholder = opts.placeholder;
    if (opts.list) input.setAttribute('list', opts.list);
    if (opts.value) input.value = opts.value;
    wrap.append(span, input);
    fields[name] = input;
    return wrap;
  }

  // tmux session: a dropdown over the cached status snapshot (0 new SSH);
  // the ⟳ button does a user-triggered live probe. Empty submits as 'web'
  // (the store default).
  const sessionWrap = document.createElement('label');
  sessionWrap.className = 'field';
  const sessionSpan = document.createElement('span');
  sessionSpan.textContent = 'tmux session';
  const sessionRow = document.createElement('div');
  sessionRow.className = 'session-row';
  const sessionInput = document.createElement('input');
  sessionInput.type = 'text';
  sessionInput.placeholder = 'new session name';
  // sessionWrap is a <label>, and a label binds to the FIRST labelable element
  // it contains — which is now the dropdown below, not this input. Without its
  // own name the revealed new-session field would be announced by its
  // placeholder alone (and by nothing at all once typed into).
  sessionInput.setAttribute('aria-label', 'New tmux session name');
  // Starts EMPTY, deliberately. This input was the session field itself until
  // the dropdown took that job, and it was pre-filled with box.sessionName so
  // it could show the current value. Under Create New Session… that pre-fill
  // is actively wrong: it opens the field holding the name of the session the
  // box already has, so Create no-ops against the existing session (the remote
  // is has-session-else-create) and Save "switches" to where it already was.
  // Blank still submits as 'web', the store default.
  const sessionRefresh = document.createElement('button');
  sessionRefresh.type = 'button';
  sessionRefresh.className = 'session-refresh';
  sessionRefresh.title = 'Fetch live tmux sessions from the host';
  sessionRefresh.setAttribute('aria-label', 'Fetch live tmux sessions from the host');
  sessionRefresh.textContent = '⟳';
  const sessionHint = document.createElement('span');
  sessionHint.className = 'session-hint';
  sessionHint.setAttribute('aria-live', 'polite');

  // One control for the whole choice: every live session with its windows
  // indented beneath it (the pane header's own pure model, reused so the two
  // surfaces cannot drift), plus a Create New Session… row that reveals the
  // free-text input for a session that does not exist yet. This is the same
  // widget the pane header uses (Task 7), so a session behaves identically
  // wherever it is met — Create New Session… stays a ROW in this list, and
  // `customRow` (the text field it reveals) stays OUTSIDE the picker's popup,
  // exactly where it sits below the control today: a field mounted inside the
  // popup would vanish the moment picking the row closed the popup, precisely
  // when the operator starts typing into it.
  const CUSTOM = '__custom__';
  let targets: SessionTarget[] = [];
  // The last selection Save is allowed to see as committed. A session-row or
  // Custom pick commits immediately (pure form state); a window-row pick
  // commits only once api.selectWindow actually succeeds, so a failed live
  // switch can snap the picker back rather than leaving Save to silently
  // persist a switch that never happened (mirrors selectTarget()/
  // switchPaneSession() above reverting via updatePaneHeaders() on catch).
  let lastPick = '';
  // True between firing api.selectWindow and its settling. applySessions() runs
  // on its own schedule (the automatic probe, the ⟳ button, Create), and while a
  // switch is outstanding the picker is already showing the PENDING pick — so
  // committing that as lastPick would make the .catch() below "revert" to the
  // very pick that just failed.
  let windowPending = false;
  // What the picker currently shows selected — this widget's analogue of the
  // old <select>'s own .value. Unlike a native <select>, the picker cannot be
  // nudged in place: every spot that used to assign sessionSelect.value now
  // sets this and calls picker.update() (via applySessions/customRowTarget)
  // to repaint.
  let picked = '';

  // The synthetic Create row, carried in the options list exactly as the
  // <option> was, so `picked === CUSTOM` still drives syncCustom() unchanged.
  // Factored out so createSessionNow() can re-render without re-deriving
  // targets from a status snapshot (see its own comment below).
  function customRowTarget(): SessionTarget {
    return { kind: 'session', value: CUSTOM, label: 'Create New Session…', session: '' };
  }

  // The indent is part of the label so a row reads as a tree; strip it for a
  // sentence, where it would otherwise leave a stray arrow ("switching to →
  // 2: bash…" / "killing → 2: bash…") since .trim() only eats whitespace.
  // Matches this file's own established idiom (WINDOW_INDENT) rather than
  // importing sessionPicker.ts's regex-based equivalent (killLegend), so
  // main.ts keeps one label-cleaning idiom instead of two.
  function cleanLabel(label: string): string {
    return label.startsWith(WINDOW_INDENT) ? label.slice(WINDOW_INDENT.length) : label.trim();
  }

  // Every place that changes `picked` or `targets` must call this to actually
  // repaint — unlike the native <select> it replaced, the picker has no
  // browser-provided instant-update; render() only reflects whatever
  // update() was last called with. Defaults to rebuilding rows from the
  // current `targets` (correct whenever targets itself hasn't changed, which
  // is every caller except applySessions, which passes its own freshly built
  // `rows` to avoid constructing it twice).
  function renderPicker(rows: SessionTarget[] = [...targets, customRowTarget()]) {
    picker.update({ options: rows, value: picked });
  }

  const picker = buildSessionPicker({
    className: 'session-select',
    // The Create row names no session on the box, so it gets no ×. Add mode
    // gets no × on any row either: probeAndApply() (the ⟳ button) can list
    // real live sessions on a host that isn't a box yet, but this widget's
    // onKill always no-ops in that mode (there is no box id, so no api call
    // is valid) — rendering the control anyway made it a destructive-looking
    // button that silently did nothing.
    canKill: (t) => isEdit && t.value !== CUSTOM,
    onSelect: (t) => { picked = t.value; onPick(t); },
    onKill: async (t) => {
      // Add mode has no box id, so there is no live tmux to kill and no api
      // call is valid.
      if (!isEdit) return;
      // Defense in depth alongside api.ts's own windowId !== undefined fix: a
      // malformed window target with no id must never fall back to killing
      // the whole session it belongs to.
      if (t.kind === 'window' && !t.windowId) {
        sessionHint.textContent = 'missing window id';
        sessionHint.className = 'session-hint err';
        return;
      }
      sessionHint.className = 'session-hint';
      sessionHint.textContent = `killing ${cleanLabel(t.label)}…`;
      try {
        await api.killTarget(box!.id, t.session, t.kind === 'window' ? t.windowId : undefined);
        // Deliberately NOT clearing `picked`/`lastPick` here even though the
        // row they may name just stopped existing. probeAndApply() below only
        // repaints (via applySessions) on two of its six outcomes — the
        // "tmux not running" and success branches — and does nothing at all
        // on the other four (empty host, in-use, needs-auth, unreachable, or
        // its own catch). Clearing unconditionally used to leave `picked`
        // sitting at '' with no repaint on exactly those four paths, so
        // sessionFieldValue()'s `|| 'web'` fallback silently wrote a session
        // name the operator never chose (kill `work`, box goes unreachable,
        // Save writes 'web'). Leaving `picked` alone instead means: on those
        // four no-repaint paths it still names the box's own session (the
        // common case, since a row is normally only killable while selected
        // if it WAS the current session/window) and Save keeps writing that
        // name — which is correct, not stale, because sessionTargets() always
        // emits the box's own configured session as a row even once tmux no
        // longer lists it, and the attach path's `new-session -A` recreates
        // it empty exactly like the Reconnect button already does. On the two
        // paths that DO repaint, applySessions()'s own re-derivation (it
        // keeps `picked` if the row still exists, else snaps to that same
        // box-owned session row) makes any manual clearing redundant anyway.
        await probeAndApply();
      } catch (e: any) {
        sessionHint.textContent = e?.message || 'kill failed';
        sessionHint.className = 'session-hint err';
      }
    },
  });

  function onPick(t: SessionTarget) {
    syncCustom();
    // A window pick acts immediately, exactly as it does in the pane header —
    // it is a live tmux action, not form state, and nothing about it is saved.
    // The session half still rides Save like every other field.
    if (isEdit && t.kind === 'window' && t.windowId) {
      const label = cleanLabel(t.label);
      // A window in a session this box is NOT attached to does move on the box
      // right now, but the pane will not show it until Save switches the box to
      // that session — so the success line says "will show", not "showing".
      const elsewhere = (box!.sessionName || 'web') !== t.session;
      sessionHint.className = 'session-hint';
      sessionHint.textContent = `switching to ${label}…`;
      windowPending = true;
      api.selectWindow(box!.id, t.session, t.windowId)
        .then(() => {
          windowPending = false;
          lastPick = t.value;
          // Repaint: the picker has no native-<select> instant-update, so
          // without this the trigger/current-row keep showing whatever they
          // were painted with last (the PREVIOUS session/window) even though
          // this switch just succeeded and `picked` already names the new one.
          renderPicker();
          sessionHint.textContent = elsewhere ? `will show ${label} — Save to switch session` : `showing ${label}`;
        })
        .catch((e: any) => {
          windowPending = false;
          // Snap back to the last selection Save is allowed to see, the same
          // guard selectTarget()/switchPaneSession() apply to the pane header's
          // own dropdown: a failed live switch must not leave the picker (and
          // therefore Save) showing a change that never happened.
          picked = lastPick;
          applySessions(latestStatus[box!.id]);
          syncCustom();
          sessionHint.textContent = e?.message || 'window switch failed';
          sessionHint.className = 'session-hint err';
        });
    } else {
      // A session-row pick (or Custom) is pure form state — no live call — so
      // it commits immediately. Same repaint requirement as the window-switch
      // success path above: `picked` was already updated by onSelect before
      // onPick ran, but the trigger/current-row won't reflect it until
      // update() is called.
      lastPick = t.value;
      renderPicker();
      // Create New Session… reveals the name field via syncCustom() above,
      // but the picker's own pick handler already called closePop() before
      // invoking onSelect (which is what runs onPick), and closePop() sends
      // focus back to the trigger by default — so without this the field is
      // revealed and immediately abandoned. Restores what the pre-picker
      // <select> handler did directly (`sessionSelect.value === CUSTOM` ->
      // sessionInput.focus()).
      if (t.value === CUSTOM) sessionInput.focus();
    }
  }

  function applySessions(status: Status | undefined) {
    // The old focused-select guard is gone: the widget holds its own
    // armed-row invariant, and a popup we own can be repopulated while it is
    // open — the lesson paneHeader.ts's own update() already learned for the
    // header's picker.
    const current = sessionInput.value.trim() || (isEdit ? box!.sessionName : '') || 'web';
    targets = sessionTargets(status, current);
    // Add mode has no box to run select-window against, so a window is shown
    // for orientation but cannot be picked — disabled-not-hidden, the same
    // treatment an unswitchable session name gets: the window is real, just
    // not actionable from a box that does not exist yet.
    if (!isEdit) {
      for (const t of targets) {
        if (t.kind === 'window' && !t.disabled) {
          t.disabled = true;
          t.title = 'add the box first, then switch windows from the pane header';
        }
      }
    }
    const rows: SessionTarget[] = [...targets, customRowTarget()];
    // Re-derive picked exactly like the old sessionSelect.value assignment
    // did: keep it if the row it names still exists (rows, not just targets,
    // so CUSTOM counts as "still exists" the same way `keep === CUSTOM` did),
    // otherwise snap to the box's own session row, else the row of the session
    // the list was built for (sessionTargets always emits it, but in name
    // order, not first), else the first target. This runs on every
    // probe/refresh, not only when picked is empty, so a session killed from
    // outside the picker (an ssh session exiting, someone killing it from a
    // terminal) cannot leave the trigger pointing at a row that no longer
    // exists.
    if (!rows.some((t) => t.value === picked)) {
      picked = targets.find((t) => t.session === (isEdit ? box!.sessionName : ''))?.value
        ?? targets.find((t) => t.kind === 'session' && t.session === current)?.value
        ?? targets[0]?.value ?? '';
    }
    if (!windowPending) lastPick = picked;
    renderPicker(rows);
  }

  // The new-session row is only in play under Create New Session…; otherwise the
  // selected row IS the value, so leaving the input visible would present two
  // fields that disagree. `hidden` needs the [hidden] rule in style.css to
  // land: this row carries .session-row, whose `display: flex` outranks the UA
  // stylesheet's `[hidden] { display: none }` (author beats user-agent), so
  // without that rule the attribute is set and nothing happens.
  function syncCustom() {
    customRow.hidden = picked !== CUSTOM;
  }

  // What Save writes. One reader for both submit branches so add and edit
  // cannot drift.
  function sessionFieldValue(): string {
    if (picked === CUSTOM) return sessionInput.value.trim() || 'web';
    return targets.find((t) => t.value === picked)?.session || 'web';
  }

  // One text input for the whole idea of "a session that isn't in the list":
  // the field is the NAME (what Save writes, created lazily by the attach
  // path's `new-session -A`), and the Create key beside it is the optional
  // verb — make it exist on the box right now, detached, without switching to
  // it. These were two stacked text inputs until they were merged: naming a
  // session and creating one produce the same box state in the common case, so
  // the pair read as duplicates of each other.
  //
  // The key is edit mode only — an unsaved box has no ControlMaster to run
  // over — and its whole apparatus (element, listener, closure) is built under
  // that guard, so `box.id` inside it is provably defined rather than
  // assertion-guarded from afar. In add mode the row is the bare input, which
  // is exactly what that mode needs.
  const customRow = document.createElement('div');
  customRow.className = 'session-row session-create';
  customRow.hidden = true;
  customRow.append(sessionInput);
  if (isEdit) {
    const createBtn = document.createElement('button');
    createBtn.type = 'button';
    createBtn.className = 'session-refresh';
    createBtn.textContent = 'Create';
    createBtn.title = 'Create this tmux session on the box now, without switching to it';
    customRow.append(createBtn);
    const boxId = box!.id;
    async function createSessionNow() {
      const name = sessionInput.value.trim();
      if (!SESSION_NAME_RE.test(name)) {
        sessionHint.textContent = 'session names: 1-64 letters, digits, _ or -';
        sessionHint.className = 'session-hint err';
        return;
      }
      createBtn.disabled = true;
      sessionHint.className = 'session-hint';
      sessionHint.textContent = `creating ${name}…`;
      try {
        await api.createSession(boxId, name);
        // Re-probe so the new session lands in the dropdown (and the count
        // updates), then select it — having to hunt for the session you just
        // created would be a step for nothing. Selecting it also hides this row
        // via syncCustom(), which is the cue that the name is now a real
        // session rather than a string waiting to be saved.
        await probeAndApply();
        if (targets.some((t) => t.value === `s:${name}`)) {
          picked = `s:${name}`;
          lastPick = picked;
          // Re-render with the targets probeAndApply() just fetched live —
          // NOT a fresh applySessions(latestStatus[...]) call, which would
          // recompute from the periodic status cache and could still be
          // missing the session this instant just created. renderPicker()'s
          // default rebuilds rows from that same fresh `targets`.
          renderPicker();
          syncCustom();
        }
      } catch (e: any) {
        sessionHint.textContent = e?.message || 'create failed';
        sessionHint.className = 'session-hint err';
      } finally {
        createBtn.disabled = false;
      }
    }
    createBtn.addEventListener('click', () => void createSessionNow());
    // Deliberately no Enter handler on the field. It is the session-name field
    // now, so Enter submits the modal like every other field in this form;
    // creating a session ON THE BOX is an explicit click, never a keystroke
    // that happens to land here.
  }

  sessionRow.append(picker.el, sessionRefresh);
  sessionWrap.append(sessionSpan, sessionRow, customRow, sessionHint);
  // Pre-fill from cached status (edit mode only — an unsaved box has no snapshot).
  applySessions(isEdit ? latestStatus[box!.id] : undefined);

  async function probeAndApply() {
    const host = fields.host.value.trim();
    if (!host) { sessionHint.textContent = 'enter a host first'; sessionHint.className = 'session-hint err'; return; }
    sessionRefresh.disabled = true;
    sessionHint.className = 'session-hint';
    sessionHint.textContent = 'fetching…';
    try {
      const spec: { id?: string; host: string; user?: string; port?: number; proxyJump?: string } = { host };
      if (isEdit) spec.id = box!.id;
      const user = fields.user.value.trim(); if (user) spec.user = user;
      const jump = fields.proxyJump.value.trim(); if (jump) spec.proxyJump = jump;
      const portRaw = fields.port.value.trim(); if (portRaw) spec.port = Number(portRaw);
      const res = await api.probeSessions(spec);
      if (res.inUse) {
        sessionHint.textContent = 'terminal still connecting — retry shortly';
      } else if (res.needsAuth) {
        sessionHint.textContent = 'needs login — open the terminal';
        sessionHint.className = 'session-hint err';
      } else if (!res.reachable) {
        sessionHint.textContent = "couldn't reach host";
        sessionHint.className = 'session-hint err';
      } else if (res.tmux === false) {
        applySessions(undefined);
        sessionHint.textContent = 'tmux not running';
      } else {
        applySessions(res);
        const names = (res.sessions ?? []).length;
        const wins = (res.sessions ?? []).reduce((n, s) => n + (s.windowList?.length ?? 0), 0);
        sessionHint.textContent = names ? `${names} session${names === 1 ? '' : 's'}, ${wins} window${wins === 1 ? '' : 's'}` : 'no sessions yet';
      }
    } catch (e: any) {
      sessionHint.textContent = e?.message || 'fetch failed';
      sessionHint.className = 'session-hint err';
    } finally {
      sessionRefresh.disabled = false;
    }
  }
  sessionRefresh.addEventListener('click', () => void probeAndApply());

  // Shared setup-options component (Terminal / Tools / AI auth seeding).
  // Edit mode defaults Oh My Tmux off — the box already went through setup.
  const setupForm = createSetupOptionsForm({ ohMyTmux: !isEdit });

  const form = document.createElement('form');
  form.className = 'modal box-modal';
  const title = document.createElement('h2');
  title.textContent = isEdit ? 'Edit box' : 'Add box';
  const tagListId = 'tag-options';
  const tagDatalist = document.createElement('datalist');
  tagDatalist.id = tagListId;
  for (const tag of existingTagOptions()) {
    const option = document.createElement('option');
    option.value = tag;
    tagDatalist.appendChild(option);
  }

  const err = document.createElement('p');
  err.className = 'err';
  err.setAttribute('role', 'alert');
  const actions = document.createElement('div');
  actions.className = 'modal-actions';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.textContent = 'Cancel';
  const submit = document.createElement('button');
  submit.type = 'submit';
  submit.textContent = isEdit ? 'Save' : 'Add';
  actions.append(cancel, submit);

  const hostWrap = field('host', 'Host or alias', { placeholder: 'e.g. 192.168.1.245' });
  if (isEdit) {
    const hInput = hostWrap.querySelector('input')!;
    hInput.value = box!.host;
    hInput.disabled = true;
    hInput.style.opacity = '0.6';
  }

  const proxmoxAssociation = createProxmoxAssociationEditor(box ?? null, () => paintSetupLead());
  // Edit mode only: messaging policy belongs to an existing box (its own route).
  const mailSection = isEdit && agentMailEnabled ? createAgentMailSection(box!, allBoxes) : null;
  // Edit mode only, shown whether or not messaging is on (its own route).
  const workersSection = isEdit ? createAgentWorkersSection(box!) : null;

  // Three tabs, one Save (boxModalView.ts): the box's record, the setup run,
  // and what its agents may do. On the Box tab the compact fields pair up
  // (Host|Label, Tag|User, Port|ProxyJump) and the session picker and Proxmox
  // section span full width. Title, tab strip, err and actions sit outside the
  // scroll region, so they stay put whichever tab is open.
  const fieldGrid = document.createElement('div');
  fieldGrid.className = 'field-grid';
  fieldGrid.append(
    hostWrap,
    field('label', 'Label (optional)', { placeholder: 'defaults to host' }),
    field('tag', 'Tag', { placeholder: 'prod, staging, db', list: tagListId }),
    // An empty User is a real value: ssh then takes the ssh config's `User`,
    // else this server's own account. Root is only the Add form's starting point.
    field('user', 'User', { value: 'root', placeholder: 'ssh default' }),
    field('port', 'Port (optional)', { placeholder: '22', type: 'number' }),
    field('proxyJump', 'ProxyJump (optional)', { placeholder: 'jump host this server can reach' }),
  );

  // Edit-save always asks for setup (see the submit handler), which the form's
  // position on its own tab would otherwise hide: the Setup tab says so first,
  // or that it will not run while the linked guest is stopped.
  const setupLead = el('p', { class: 'setup-hint' });
  function paintSetupLead() {
    const text = setupLeadText({ isEdit, stopped: proxmoxAssociation.guestStopped() });
    if (setupLead.textContent !== text) setupLead.textContent = text;
  }
  paintSetupLead();

  const panels: Record<BoxModalTab, HTMLElement> = {
    box: el('div', { class: 'box-tab-panel' }, [fieldGrid, tagDatalist, sessionWrap, proxmoxAssociation.element]),
    setup: el('div', { class: 'box-tab-panel' }, [setupLead, setupForm.element]),
    agents: el('div', { class: 'box-tab-panel' }, [...(mailSection ? [mailSection.element] : []), ...(workersSection ? [workersSection.element] : [])]),
  };
  const tabKeys = boxModalTabs(isEdit);
  const tabStrip = el('div', { class: 'pve-tabs box-tabs' });
  const modalBody = el('div', { class: 'modal-body' }, tabKeys.map((k) => panels[k]));

  function selectTab(tab: BoxModalTab) {
    for (const k of tabKeys) panels[k].hidden = k !== tab;
    syncTabSelection(tabStrip, tab);
    modalBody.scrollTop = 0;
  }
  // A tab that is not on screen is marked while it holds something Save will
  // act on: a setup selection, or agent settings that were edited.
  function paintTabMarks() {
    const state = {
      setupCount: setupSelectionCount(setupForm.values()),
      agentsEdited: !!(mailSection?.changed() || workersSection?.changed()),
    };
    for (const k of tabKeys) {
      const btn = tabStrip.querySelector<HTMLElement>(`[data-tab="${k}"]`)!;
      const mark = tabMark(k, state);
      btn.replaceChildren(BOX_MODAL_TAB_LABELS[k], ...(mark ? [el('span', { class: 'box-tab-mark', 'aria-hidden': 'true' }, [mark.text])] : []));
      if (mark) btn.setAttribute('aria-label', mark.label); else btn.removeAttribute('aria-label');
    }
  }
  for (const k of tabKeys) {
    tabStrip.append(el('button', { type: 'button', class: 'pve-tab', 'data-tab': k, onclick: () => selectTab(k) }, [BOX_MODAL_TAB_LABELS[k]]));
  }
  wireTabStrip(tabStrip, modalBody, (k) => selectTab(k as BoxModalTab));
  // Every edit inside the body is one of these three events; the sections'
  // own handlers run first (they are on the targets), so the marks read the
  // state the event just produced.
  for (const type of ['change', 'input', 'click']) modalBody.addEventListener(type, () => { paintTabMarks(); paintSetupLead(); });
  selectTab('box');
  paintTabMarks();

  // A refusal names a field on the Box tab; bring that tab back so the message
  // in the footer and the field it is about are on screen together.
  function refuse(message: string, input: HTMLInputElement) {
    err.textContent = message;
    submit.disabled = false;
    selectTab('box');
    input.focus();
  }

  form.append(title, tabStrip, modalBody, err, actions);

  // Pre-populate fields in edit mode
  if (isEdit) {
    fields.label.value = box!.label !== box!.host ? box!.label : '';
    fields.tag.value = primaryTag(box!);
    // What is stored, including nothing: the Add form's `root` left in place for
    // a box with no user made the ⟳ probe connect as root and Save write
    // `user: root` into it (#38).
    fields.user.value = box!.user ?? '';
    if (box!.port) fields.port.value = String(box!.port);
    if (box!.proxyJump) fields.proxyJump.value = box!.proxyJump;
  }

  // picker.destroy() tears down the document-level click listener the picker
  // registers — otherwise the closure and its detached popup subtree outlive
  // this dialog. onClose fires exactly once on every close path openModal
  // recognizes: Escape, a genuine backdrop click, and the explicit close()
  // below (Cancel and a successful Save).
  //
  // This modal is mounted under `mount: app` (not document.body), so — unlike
  // the body-mounted modals modalRegistry.ts's own comment describes
  // (Proxmox hub, settings) — it is normally NOT reached by closeAllModals().
  // But the picker's document click listener is new in this diff, and a
  // logout/401 expiry re-renders #app out from under an open modal without
  // ever calling its close(), which would leak that listener plus its
  // closure over box/api/targets and the detached popup. registerModal is a
  // plain Set of idempotent closers regardless of mount point, so registering
  // here costs nothing on the normal close paths and closes this one gap:
  // teardownWorkspace() calls closeAllModals() before renderLogin() replaces
  // #app, so this modal's close() — and therefore picker.destroy() — now runs
  // on that path too.
  const { close } = openModal({ modal: form, mount: app, onClose: () => { unregister(); picker.destroy(); proxmoxAssociation.destroy(); } });
  const unregister = registerModal(close);
  fields.host.focus();
  cancel.addEventListener('click', close);

  // Edit mode: refresh the session dropdown from the box automatically. The
  // cached-status pre-fill above paints instantly but can be a poll interval
  // stale (or empty after a backoff/mid-login poll), which is how a session
  // created from the command line failed to show until ⟳ was clicked.
  if (isEdit) void probeAndApply();

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    submit.disabled = true;
    try {
      if (isEdit) {
        const patch: any = {};
        const label = fields.label.value.trim(); if (label) patch.label = label;
        const user = fields.user.value.trim(); patch.user = user || null;
        const jump = fields.proxyJump.value.trim(); patch.proxyJump = jump || null;
        const tag = canonicalTagForInput(fields.tag.value);
        patch.tags = tag ? [tag] : [];
        patch.sessionName = sessionFieldValue();
        const portRaw = fields.port.value.trim();
        if (portRaw) {
          const port = Number(portRaw);
          if (!Number.isInteger(port) || port < 1 || port > 65535) { refuse('Port must be 1–65535', fields.port); return; }
          patch.port = port;
        } else {
          patch.port = null;
        }
        const guestStopped = proxmoxAssociation.guestStopped();
        const updatedBox = await api.updateBox(box!.id, patch);
        // The box is saved; a section that then refuses is shown with its own
        // tab open, since the footer message names a setting on it.
        let committing: BoxModalTab = 'box';
        try {
          await proxmoxAssociation.commit(box!.id);
          committing = 'agents';
          await mailSection?.commit(box!.id);
          await workersSection?.commit(box!.id);
        } catch (error) {
          await refresh();
          selectTab(committing);
          throw error;
        }
        close();
        await refresh();
        const so = setupForm.values();
        // Always ask for setup on edit-save — even with every checkbox clear. The
        // option-gated guard that used to live here predates the always-on
        // setup phases (framework-update clamps, the agent-state hooks push):
        // an all-unchecked run now does real work, and skipping it silently
        // was exactly how a box missed the hook while its operator believed
        // Edit → Save had installed it. Only the server skips it, for a linked
        // guest that is stopped, and openProvisionPanel says so.
        openProvisionPanel(updatedBox, so, { ask: 'saved', hold: guestStopped });
      } else {
        const host = fields.host.value.trim();
        if (!host) { refuse('Host is required', fields.host); return; }
        const spec: AddBoxSpec = { host };
        const label = fields.label.value.trim(); if (label) spec.label = label;
        const tag = canonicalTagForInput(fields.tag.value); if (tag) spec.tags = [tag];
        spec.sessionName = sessionFieldValue();
        const user = fields.user.value.trim(); if (user) spec.user = user;
        const jump = fields.proxyJump.value.trim(); if (jump) spec.proxyJump = jump;
        const portRaw = fields.port.value.trim();
        if (portRaw) {
          const port = Number(portRaw);
          if (!Number.isInteger(port) || port < 1 || port > 65535) { refuse('Port must be 1–65535', fields.port); return; }
          spec.port = port;
        }
        const guestStopped = proxmoxAssociation.guestStopped();
        const newBox = await api.addBox(spec);
        // The box now exists. A link failure must not fall through to the outer
        // catch (which re-enables submit — a second click would re-add a
        // duplicate host). Surface it here and leave submit disabled.
        try {
          await proxmoxAssociation.commit(newBox.id);
        } catch (error: any) {
          await refresh();
          err.textContent = `Box added, but linking failed: ${error?.message || error} — retry from Edit box`;
          return;
        }
        close();
        openProvisionPanel(newBox, setupForm.values(), { ask: 'added', hold: guestStopped });
      }
    } catch (e: any) {
      err.textContent = e?.message || `Could not ${isEdit ? 'save' : 'add'} box`;
      submit.disabled = false;
    }
  });
}

function selectedTargetLabels(): { id: string; label: string }[] {
  return allBoxes.filter((b) => fleetSelected.has(b.id)).map((b) => ({ id: b.id, label: b.label }));
}

function renderFleetBar() {
  const bar = app.querySelector('#fleet-bar') as HTMLElement | null;
  if (!bar) return;
  if (!fleetMode) { bar.hidden = true; bar.innerHTML = ''; return; }
  bar.hidden = false;
  bar.innerHTML = '';

  const recent = readFleetRecent();
  const listId = 'fleet-recent';
  const datalist = document.createElement('datalist');
  datalist.id = listId;
  for (const cmd of recent) {
    const opt = document.createElement('option');
    opt.value = cmd;
    datalist.appendChild(opt);
  }

  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'fleet-input';
  input.placeholder = 'command to run on selected boxes…';
  input.setAttribute('aria-label', 'Command to run on selected boxes');
  input.setAttribute('list', listId);
  input.autocomplete = 'off';

  // Expand the one-liner into a full bash-script editor (modal). Newlines flow
  // through to the remote shell verbatim, so a script runs just like a command.
  // A word key, not a glyph: its visible text is its accessible name, and the
  // title only adds what the two words leave out.
  const expand = document.createElement('button');
  expand.type = 'button';
  expand.className = 'fleet-expand';
  expand.title = 'Write, save or run a bash script on the selected boxes';
  expand.textContent = 'Script editor';

  const run = document.createElement('button');
  run.type = 'button';
  run.id = 'fleet-run';
  run.className = 'fleet-run';
  run.textContent = `Run on ${fleetSelected.size}`;
  run.disabled = fleetSelected.size === 0;

  function submit() {
    const command = input.value.trim();
    if (!command || fleetSelected.size === 0) return;
    openFleetConfirm(command, selectedTargetLabels());
  }
  run.addEventListener('click', submit);
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } });
  expand.addEventListener('click', () => openFleetScriptEditor(input.value, selectedTargetLabels()));

  // The command box keeps the bar's full width; the two things to do with it
  // (open it in the editor, run it) share the row below.
  const keys = document.createElement('div');
  keys.className = 'fleet-bar-keys';
  keys.append(expand, run);

  bar.append(datalist, input, keys);
  syncFleetUI();
}

function syncFleetUI() {
  const count = fleetSelected.size;
  const run = app.querySelector('#fleet-run') as HTMLButtonElement | null;
  if (run) {
    run.textContent = `Run on ${count}`;
    run.disabled = count === 0;
  }
  // Reflect per-box + per-group checkbox state without a full repaint.
  app.querySelectorAll('input.box-check').forEach((el) => {
    const cb = el as HTMLInputElement;
    cb.checked = fleetSelected.has(cb.dataset.id || '');
  });
  app.querySelectorAll('.box-group').forEach((groupEl) => {
    const ids = Array.from(groupEl.querySelectorAll('input.box-check')).map((el) => (el as HTMLInputElement).dataset.id || '');
    const state = groupState(fleetSelected, ids);
    const gc = groupEl.querySelector('input.group-check') as HTMLInputElement | null;
    if (gc) { gc.checked = state === 'all'; gc.indeterminate = state === 'some'; }
  });
  // Master "select all" reflects every currently-shown box.
  const selectAll = app.querySelector('.fleet-select-all .select-all-check') as HTMLInputElement | null;
  if (selectAll) {
    const shownIds = Array.from(app.querySelectorAll('input.box-check')).map((el) => (el as HTMLInputElement).dataset.id || '');
    selectAll.checked = groupState(fleetSelected, shownIds) === 'all';
    selectAll.indeterminate = false;
  }
}

// The selected boxes, as a bounded band under a count eyebrow. Fifty labels wrap
// to a dozen lines, and an unbounded list grew the modal past the viewport in
// both directions — taking the actions row, Run included, off screen. The band
// scrolls at three lines instead, so the footer keys stay put at any selection
// size, and the count answers "how many" without reading the names.
function buildTargetBand(targets: { label: string }[], emptyText: string): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = 'fleet-targets';

  const eyebrow = document.createElement('div');
  eyebrow.className = 'fs-eyebrow';
  eyebrow.textContent = targets.length
    ? `Targets · ${targets.length} box${targets.length === 1 ? '' : 'es'}`
    : 'Targets';

  const names = document.createElement('div');
  names.className = 'fleet-confirm-targets';
  names.textContent = targets.length ? targets.map((t) => t.label).join('  •  ') : emptyText;

  wrap.append(eyebrow, names);
  return wrap;
}

function openFleetConfirm(command: string, targets: { id: string; label: string }[]) {
  const form = document.createElement('form');
  form.className = 'modal fleet-confirm';

  const title = document.createElement('h2');
  title.textContent = `Run on ${targets.length} box${targets.length === 1 ? '' : 'es'}?`;

  const cmd = document.createElement('pre');
  cmd.className = 'fleet-confirm-cmd';
  cmd.textContent = `$ ${command}`;

  const targetList = buildTargetBand(targets, 'No boxes selected.');

  const err = document.createElement('p');
  err.className = 'err';
  err.setAttribute('role', 'alert');
  const actions = document.createElement('div');
  actions.className = 'modal-actions';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.textContent = 'Cancel';
  const confirm = document.createElement('button');
  confirm.type = 'submit';
  confirm.textContent = `Run on ${targets.length} box${targets.length === 1 ? '' : 'es'}`;
  actions.append(cancel, confirm);

  form.append(title, cmd, targetList, err, actions);
  const { close } = openModal({ modal: form, mount: app });
  cancel.addEventListener('click', close);

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    confirm.disabled = true;
    try {
      const job = await api.createFleetJob(targets.map((t) => t.id), command);
      pushFleetRecent(command);
      close();
      openFleetJobsPanel(job.id); // jumps straight to the live job (Task 15)
    } catch (ex: any) {
      err.textContent = ex?.message || 'Could not start fleet job';
      confirm.disabled = false;
    }
  });
}

// Full bash-script editor for a fleet run. The script text is sent verbatim and
// executed by each box's login shell, so newlines run exactly like a local
// script. Doubles as the confirm step — its Run button creates the job directly.
function openFleetScriptEditor(initial: string, targets: { id: string; label: string }[]) {
  const form = document.createElement('form');
  form.className = 'modal fleet-script-modal';

  const title = document.createElement('h2');
  title.textContent = 'Fleet script';

  const hint = document.createElement('p');
  hint.className = 'fleet-script-hint';
  hint.textContent = 'Runs on each selected box via its login shell. Newlines are honored — write a full bash script. ⌘/Ctrl+Enter to run, ⌘/Ctrl+S to save.';

  const nameInput = document.createElement('input');
  nameInput.className = 'fs-name';
  nameInput.type = 'text';
  nameInput.maxLength = 80;
  // Short enough to survive the 40% column the field sits in — the old
  // "name (save to keep this script)" clipped mid-word at every modal width.
  nameInput.placeholder = 'name';
  nameInput.setAttribute('aria-label', 'Script name');
  nameInput.autocomplete = 'off';

  const noteInput = document.createElement('input');
  noteInput.className = 'fs-note';
  noteInput.type = 'text';
  noteInput.maxLength = 200;
  noteInput.placeholder = 'note (optional)';
  noteInput.setAttribute('aria-label', 'Script note');
  noteInput.autocomplete = 'off';

  const metaRow = document.createElement('div');
  metaRow.className = 'fs-meta-row';
  metaRow.append(nameInput, noteInput);

  const editorHost = document.createElement('div');
  editorHost.className = 'fleet-script';

  const main = document.createElement('div');
  main.className = 'fleet-script-main';
  main.append(metaRow, editorHost);

  const body = document.createElement('div');
  body.className = 'fleet-script-body';

  const targetList = buildTargetBand(targets, 'No boxes selected — select boxes before running.');

  const err = document.createElement('p');
  err.className = 'err';
  err.setAttribute('role', 'alert');

  const actions = document.createElement('div');
  actions.className = 'modal-actions';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.textContent = 'Cancel';
  const saveBtn = document.createElement('button');
  saveBtn.type = 'button';
  saveBtn.className = 'fs-save';
  saveBtn.textContent = 'Save';
  const runBtn = document.createElement('button');
  runBtn.type = 'submit';
  runBtn.className = 'fleet-script-run';
  runBtn.textContent = `Run on ${targets.length} box${targets.length === 1 ? '' : 'es'}`;
  runBtn.disabled = targets.length === 0;
  actions.append(cancel, saveBtn, runBtn);

  // --- saved-script state ---------------------------------------------------
  let scripts: FleetScript[] = [];
  let selected: FleetScript | null = null;

  const dirty = () => isDirty(selected, cm.getValue(), nameInput.value, noteInput.value);

  function refreshRail() {
    rail.update({ scripts, selectedId: selected?.id ?? null, dirty: dirty() });
  }

  // Load into the editor. Called only once the dirty gate below has cleared.
  function load(script: FleetScript | null) {
    selected = script;
    nameInput.value = script?.name || '';
    noteInput.value = script?.description || '';
    cm.setValue(script ? script.script : fleetScriptDraft);
    err.textContent = '';
    refreshRail();
    cm.focus();
  }

  const rail = buildFleetScriptRail({
    onSelect: (script) => {
      if ((script?.id ?? null) === (selected?.id ?? null)) return;
      if (!dirty()) { load(script); return; }
      confirmDiscard(() => load(script));
    },
    onDelete: async (script) => {
      try {
        await fleetScripts.remove(script.id);
        scripts = scripts.filter((s) => s.id !== script.id);
        if (selected?.id === script.id) selected = null;
        refreshRail();
      } catch (ex: any) {
        err.textContent = ex?.message || 'Could not delete the script';
      }
    },
  });

  body.append(rail.dom, main);
  form.append(title, hint, body, targetList, err, actions);
  // closeOnEscape off: while the editor has focus its own keymap owns Escape
  // (so an open completion popup's Escape doesn't also tear down the modal);
  // the fallback handler below covers Escape/Mod-Enter when focus is elsewhere.
  const { close } = openModal({
    modal: form, mount: app, closeOnEscape: false,
    onClose: () => { document.removeEventListener('keydown', onKey); rail.destroy(); cm.destroy(); },
  });

  // CodeMirror handles its own Mod-Enter (run) / Mod-S (save) / Escape (close)
  // while focused; onChange persists the in-progress script so reopening
  // restores it — but only while the unnamed draft is the buffer, since a
  // selected script's edits belong to that script, not to the draft.
  const cm = createFleetScriptEditor({
    initial: fleetScriptDraft || initial || '',
    recent: readFleetRecent(),
    placeholder: '#!/usr/bin/env bash\nset -euo pipefail\n…',
    onChange: (v) => { if (!selected) fleetScriptDraft = v; refreshRail(); },
    onRun: () => form.requestSubmit(),
    onSave: () => void save(),
    onEscape: () => close(),
  });
  editorHost.appendChild(cm.dom);
  cm.focus();
  nameInput.addEventListener('input', refreshRail);
  noteInput.addEventListener('input', refreshRail);
  refreshRail();

  // Load the saved list; a failure leaves the editor fully usable.
  fleetScripts.list()
    .then((list) => { scripts = sortScripts(list); refreshRail(); })
    .catch(() => { err.textContent = 'Could not load saved scripts'; });

  // A second, nested modal: the only gate in this flow, and only on a real
  // conflict (switching away from unsaved work).
  function confirmDiscard(proceed: () => void) {
    const dlg = document.createElement('div');
    dlg.className = 'modal fs-discard';
    const h = document.createElement('h2');
    h.textContent = 'Discard unsaved changes?';
    const p = document.createElement('p');
    p.textContent = 'The edits in the editor have not been saved to a script.';
    const row = document.createElement('div');
    row.className = 'modal-actions';
    const keep = document.createElement('button');
    keep.type = 'button';
    keep.textContent = 'Cancel';
    const discard = document.createElement('button');
    discard.type = 'button';
    discard.className = 'danger';
    discard.textContent = 'Discard';
    row.append(keep, discard);
    dlg.append(h, p, row);
    const { close: closeDlg } = openModal({ modal: dlg, mount: app });
    keep.addEventListener('click', closeDlg);
    discard.addEventListener('click', () => { closeDlg(); proceed(); });
  }

  async function save() {
    const script = cm.getValue();
    if (!script.trim()) { err.textContent = 'Script is empty'; return; }
    const nameError = validateName(nameInput.value, scripts, selected?.id ?? null);
    if (nameError) { err.textContent = nameError; nameInput.focus(); return; }
    saveBtn.disabled = true;
    try {
      const spec = { name: nameInput.value.trim(), description: noteInput.value.trim(), script };
      const saved = selected
        ? await fleetScripts.update(selected.id, spec)
        : await fleetScripts.create(spec);
      scripts = sortScripts([...scripts.filter((s) => s.id !== saved.id), saved]);
      selected = saved;
      // The buffer now belongs to a saved script, so the unnamed draft is spent.
      fleetScriptDraft = '';
      err.textContent = '';
      refreshRail();
    } catch (ex: any) {
      // Someone else deleted it: demote to the unnamed draft rather than
      // discarding the operator's text.
      if (statusOf(ex) === 404) {
        selected = null;
        err.textContent = 'That script no longer exists — saving will create a new one.';
        refreshRail();
      } else {
        err.textContent = ex?.message || 'Could not save the script';
      }
    } finally {
      saveBtn.disabled = false;
    }
  }
  saveBtn.addEventListener('click', () => void save());

  // Fallback for keys pressed while focus is on a button or the name fields
  // (the editor's own keymap owns these while it is focused — defer to it so an
  // open completion popup's Escape doesn't also tear down the modal).
  function onKey(e: KeyboardEvent) {
    if (cm.dom.contains(document.activeElement)) return;
    if (e.key === 'Escape') close();
    else if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); form.requestSubmit(); }
    else if ((e.metaKey || e.ctrlKey) && (e.key === 's' || e.key === 'S')) { e.preventDefault(); void save(); }
  }
  document.addEventListener('keydown', onKey);
  cancel.addEventListener('click', close);

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const command = cm.getValue().trim();
    if (!command) { err.textContent = 'Script is empty'; return; }
    if (targets.length === 0) { err.textContent = 'Select at least one box'; return; }
    runBtn.disabled = true;
    try {
      // Name the run only when the buffer IS the saved script. A dirty buffer
      // runs nameless rather than claiming to be a script it no longer is.
      const scriptName = selected && !dirty() ? selected.name : undefined;
      const job = await api.createFleetJob(targets.map((t) => t.id), command, scriptName);
      // Only single-line commands belong in the one-liner autocomplete/datalist.
      if (!command.includes('\n')) pushFleetRecent(command);
      fleetScriptDraft = '';
      close();
      openFleetJobsPanel(job.id);
    } catch (ex: any) {
      err.textContent = ex?.message || 'Could not start fleet job';
      runBtn.disabled = false;
    }
  });
}

// --- Events panel (in-app health timeline) ---------------------------------
// Mirrors the Fleet Jobs drawer. No polling loop of its own: pollHealth (on the
// status tick) refreshes the cache and re-renders when the panel is open.

function openEventsPanel() {
  closeFleetJobsPanel(); // the drawers share the same edge; stacking hides one
  closeMessagesPanel();
  const panel = document.getElementById('events-panel')!;
  panel.classList.add('open');
  document.getElementById('events')?.classList.add('active');
  (panel.querySelector('.fleet-panel-close') as HTMLElement).onclick = () => closeEventsPanel();
  renderEventsPanel();
  // Refresh so the list is current even mid-tick; re-render only if still open.
  api.healthEvents().then(({ events, latestSeq }) => {
    latestEvents = events;
    latestEventSeq = latestSeq;
    if (panel.classList.contains('open')) renderEventsPanel();
  }).catch(() => {});
}

function closeEventsPanel() {
  document.getElementById('events-panel')!.classList.remove('open');
  document.getElementById('events')?.classList.remove('active');
}

function renderEventsPanel() {
  const list = document.querySelector('#events-panel .events-list') as HTMLElement | null;
  if (!list) return;
  list.innerHTML = '';
  if (!latestEvents.length) {
    const li = document.createElement('li');
    li.className = 'events-empty';
    li.textContent = 'No events yet. Box transitions (down / up / needs login / metric thresholds / claude needs you / claude finished a turn / claude exited) will appear here.';
    list.appendChild(li);
  }
  const now = Date.now();
  for (const e of latestEvents) { // already newest-first from the server
    const line = formatEvent(e);
    const li = document.createElement('li');
    li.className = `event-row ${line.level}`;
    const icon = document.createElement('span');
    icon.className = 'event-icon';
    icon.textContent = line.icon;
    const text = document.createElement('span');
    text.className = 'event-text';
    text.textContent = line.text;
    const time = document.createElement('span');
    time.className = 'event-time';
    time.textContent = relTime(e.t, now);
    time.title = new Date(e.t).toLocaleString();
    li.append(icon, text, time);
    list.appendChild(li);
  }
  // Viewing the panel marks everything seen — but only once real data has
  // loaded (an open before the first fetch must not regress the cursor to 0).
  // updateEventsBadge() itself is a local recount from the already-fetched
  // cache — no Notification API call, no outbound request (browser
  // notifications fire separately from pollHealth, above).
  if (latestEventSeq) writeLastSeenSeq(latestEventSeq);
  updateEventsBadge();
}

// --- Messages drawer (agent messaging, design 6.11) -------------------------
// The third drawer on the shared edge: every thread, every file the agents
// attached, every refused attempt, one thread's messages (with their files) and
// its Stop. While open it refetches what it shows every 5 s, one request at a
// time; a response for a view the operator has since left (another tab, another
// thread, the drawer closed) is dropped by the generation check, and the current
// view is fetched again at once. A refetch repaints only when what it would show
// changed, so a focused row, the message list's scroll position and an armed
// Stop survive it.
//
// Every word comes from agentMailView.ts and reaches the DOM as text. Message
// bodies are written by AI agents on other machines: they land in a pre-wrap
// block via textContent, never as markup or links. A file's name, type and
// digest are box output too, and its bytes never reach the page: the download
// is a plain `<a download>` the browser follows (the server sends it as an
// attachment), offered only while the bytes are held. Names resolve against
// allBoxes at paint time; a box removed since reads "removed box".

type MessagesTab = 'threads' | 'files' | 'refused';
const MESSAGES_POLL_MS = 5000;
let messagesTab: MessagesTab = 'threads';
// Set: the thread view, under the tab it was opened from (Threads, or Files by a file's row);
// its Back returns to that tab's list.
let messagesThreadId: string | null = null;
let messagesGen = 0; // bumped on every view change and on close
let messagesInFlight = false;
let messagesAgain = false; // a load was asked for while one was in flight
let messagesTimer: ReturnType<typeof setInterval> | null = null;
let messagesWired = false; // the panel is static (index.html), so its tab strip is wired once
let mailThreads: MailThreadSummary[] | null = null;
let mailFiles: MailFilesView | null = null;
let mailFileOpened: string | null = null; // the file whose row opened the thread view: Back focuses it again
let mailRefusals: MailRefusal[] | null = null;
let mailThread: MailThread | null = null;
let mailListSig = ''; // what the list view last painted
interface MailThreadDom {
  id: string; sig: string;
  back: HTMLButtonElement; title: HTMLElement; state: HTMLElement; stop: HTMLButtonElement;
  note: HTMLElement; dropped: HTMLElement; list: HTMLElement;
}
let mailThreadDom: MailThreadDom | null = null;
let mailStopArm: ArmState = ARM_IDLE;
let mailStopArmTimer: ReturnType<typeof setTimeout> | null = null;
let mailStopping: string | null = null; // the thread whose close request is in flight

const messagesPanel = () => document.getElementById('messages-panel');
const messagesOpen = () => !!messagesPanel()?.classList.contains('open');
const messagesContent = () => document.querySelector('#messages-panel .messages-content') as HTMLElement | null;
const errorText = (e: unknown) => (e instanceof Error && e.message ? e.message : 'request failed');

function setMessagesError(text: string | null) {
  const line = document.querySelector('#messages-panel .messages-error') as HTMLElement | null;
  if (!line) return;
  line.textContent = text ?? '';
  line.hidden = !text;
}

function openMessagesPanel() {
  if (!agentMailEnabled) return;
  closeFleetJobsPanel(); // the drawers share the same edge; stacking hides one
  closeEventsPanel();
  const panel = messagesPanel();
  if (!panel) return;
  (panel.querySelector('.fleet-panel-close') as HTMLElement).onclick = () => closeMessagesPanel();
  if (!messagesWired) {
    messagesWired = true;
    const strip = panel.querySelector('.messages-tabs') as HTMLElement;
    const pick = (key: string | undefined) => showMessagesView(key === 'files' || key === 'refused' ? key : 'threads', null);
    for (const b of strip.querySelectorAll<HTMLElement>('[data-tab]')) b.addEventListener('click', () => pick(b.dataset.tab));
    wireTabStrip(strip, panel.querySelector('.messages-content') as HTMLElement, pick);
  }
  panel.classList.add('open');
  document.getElementById('messages')?.classList.add('active');
  showMessagesView(messagesTab, null); // reopens on the tab last used, at its list
  if (!messagesTimer) messagesTimer = setInterval(() => { void loadMessages(); }, MESSAGES_POLL_MS);
}

function closeMessagesPanel() {
  if (messagesTimer) { clearInterval(messagesTimer); messagesTimer = null; }
  messagesGen++; // a response still in flight is dropped
  disarmMailStop();
  const panel = messagesPanel();
  if (!panel) return;
  const hadFocus = panel.contains(document.activeElement);
  panel.classList.remove('open');
  document.getElementById('messages')?.classList.remove('active');
  // Focus would otherwise be stranded on a control that just became hidden.
  if (hadFocus) (document.getElementById('messages') as HTMLElement | null)?.focus();
}

// Leaving the workspace: close, and forget what the drawer showed.
function resetMessagesPanel() {
  closeMessagesPanel();
  messagesTab = 'threads';
  messagesThreadId = null;
  mailThreads = null;
  mailFiles = null;
  mailFileOpened = null;
  mailRefusals = null;
  mailThread = null;
  mailListSig = '';
  mailThreadDom = null;
  mailStopping = null;
  messagesContent()?.replaceChildren();
  setMessagesError(null);
  const strip = document.querySelector('#messages-panel .messages-tabs') as HTMLElement | null;
  if (strip) syncTabSelection(strip, 'threads');
}

function showMessagesView(tab: MessagesTab, threadId: string | null) {
  const panel = messagesPanel();
  if (!panel) return;
  const hadFocus = panel.contains(document.activeElement);
  const leaving = messagesThreadId;
  disarmMailStop();
  messagesTab = tab;
  messagesThreadId = tab === 'refused' ? null : threadId;
  messagesGen++;
  mailListSig = '';
  mailThreadDom = null;
  if (mailThread?.id !== messagesThreadId) mailThread = null;
  syncTabSelection(panel.querySelector('.messages-tabs') as HTMLElement, tab);
  setMessagesError(null);
  renderMessagesPanel();
  void loadMessages();
  // The control that was clicked may be gone (a row opens the thread, Back
  // returns to the list): put focus on the matching control of the new view.
  if (hadFocus && !panel.contains(document.activeElement)) {
    const content = messagesContent();
    const opener = tab === 'files'
      ? (mailFileOpened ? `.mail-file-open[data-id="${CSS.escape(mailFileOpened)}"]` : null)
      : (leaving ? `.mail-thread-row[data-id="${CSS.escape(leaving)}"]` : null);
    const row = leaving && opener ? content?.querySelector<HTMLElement>(opener) : null;
    const built = mailThreadDom as MailThreadDom | null; // renderMessagesPanel() just built it for a thread view
    const target = built?.back ?? row ?? panel.querySelector<HTMLElement>('.messages-tab.active');
    target?.focus();
  }
}

async function loadMessages(): Promise<void> {
  if (!messagesOpen()) return;
  if (messagesInFlight) { messagesAgain = true; return; }
  messagesInFlight = true;
  messagesAgain = false;
  const gen = messagesGen;
  const tab = messagesTab;
  const threadId = messagesThreadId;
  try {
    if (threadId) {
      const thread = await mailApi.thread(threadId);
      if (gen !== messagesGen) return;
      mailThread = thread;
    } else if (tab === 'refused') {
      const refusals = await mailApi.refusals();
      if (gen !== messagesGen) return;
      mailRefusals = refusals;
    } else if (tab === 'files') {
      const files = await mailApi.files();
      if (gen !== messagesGen) return;
      mailFiles = files;
    } else {
      const threads = await mailApi.threads();
      if (gen !== messagesGen) return;
      mailThreads = threads;
    }
    setMessagesError(null);
    renderMessagesPanel();
  } catch (error) {
    if (gen === messagesGen) setMessagesError(messagesLoadError(errorText(error)));
  } finally {
    messagesInFlight = false;
    if (messagesOpen() && (messagesAgain || gen !== messagesGen)) void loadMessages();
  }
}

// Paints the current view from what was last fetched.
function renderMessagesPanel() {
  const content = messagesContent();
  if (!content) return;
  if (messagesThreadId) renderMailThread(content, messagesThreadId);
  else if (messagesTab === 'refused') renderMailRefusals(content);
  else if (messagesTab === 'files') renderMailFiles(content);
  else renderMailThreads(content);
}

function mailPlaceholder(content: HTMLElement, sig: string, text: string) {
  if (mailListSig === sig) return;
  mailListSig = sig;
  content.replaceChildren(el('p', { class: 'messages-empty' }, [text]));
}

function renderMailThreads(content: HTMLElement) {
  if (!mailThreads) return mailPlaceholder(content, 'threads:loading', 'Loading…');
  const now = Date.now();
  const rows = mailThreads.map((t) => ({ id: t.id, open: t.state === 'open', ...threadRow(t, allBoxes, now) }));
  if (!rows.length) return mailPlaceholder(content, 'threads:empty', MAIL_NO_THREADS);
  const sig = `threads:${JSON.stringify(rows)}`;
  if (sig === mailListSig) return;
  mailListSig = sig;
  const prev = content.querySelector('.mail-threads');
  const top = prev?.scrollTop ?? 0;
  const focused = prev?.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.id : undefined;
  const list = el('ul', { class: 'mail-threads', 'aria-label': 'Threads' }, rows.map((r) => el('li', {}, [
    el('button', { type: 'button', class: 'mail-thread-row', 'data-id': r.id, onclick: () => showMessagesView('threads', r.id) }, [
      el('span', { class: 'mail-thread-title' }, [r.title]),
      el('span', { class: 'mail-thread-meta' }, [r.meta]),
      el('span', { class: r.open ? 'mail-thread-state open' : 'mail-thread-state' }, [r.state]),
      el('span', { class: 'mail-thread-status' }, [r.status]),
    ]),
  ])));
  content.replaceChildren(list);
  list.scrollTop = top;
  if (focused) list.querySelector<HTMLElement>(`.mail-thread-row[data-id="${CSS.escape(focused)}"]`)?.focus();
}

// A file's download key, or none: a real link the browser follows and saves (never a fetch, so
// no byte of the file is read by the page), named by the file in its label, offered only when
// the view says the file downloads and its id is a file id (fileHref builds no other link). The
// glyph is Font Awesome's download mark from the bundled Nerd Font (style.css pins that face).
function mailFileGet(f: { id: string; name: string; canDownload: boolean }): HTMLAnchorElement[] {
  const href = f.canDownload ? fileHref(f.id) : null;
  if (!href) return [];
  return [el('a', {
    class: 'mail-file-get', href, download: true, 'data-id': f.id,
    title: `Download ${f.name}`, 'aria-label': `Download ${f.name}`,
  }, [el('span', { class: 'mail-file-get-icon', 'aria-hidden': 'true' }, ['\uf019'])])];
}

// The status line's tone comes from the view (removed: the warn LED, as a dropped message;
// fetched: putty; neither: the dim legend).
const statusClass = (tone: string) => (tone ? `mail-file-status ${tone}` : 'mail-file-status');

function renderMailFiles(content: HTMLElement) {
  if (!mailFiles) return mailPlaceholder(content, 'files:loading', 'Loading…');
  const rows = mailFiles.files.map((e) => ({ id: e.id, ...fileRow(e, allBoxes) }));
  if (!rows.length) return mailPlaceholder(content, 'files:empty', MAIL_NO_FILES);
  const usage = usageLine(mailFiles.used, mailFiles.limit);
  const sig = `files:${JSON.stringify([usage, rows])}`;
  if (sig === mailListSig) return;
  mailListSig = sig;
  const prev = content.querySelector('.mail-files');
  const top = prev?.scrollTop ?? 0;
  const active = prev?.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
  const refocus = active?.dataset.id ? `.${active.classList.contains('mail-file-get') ? 'mail-file-get' : 'mail-file-open'}[data-id="${CSS.escape(active.dataset.id)}"]` : null;
  const list = el('ul', { class: 'mail-files', 'aria-label': 'Files' }, rows.map((r) => el('li', { class: 'mail-file' }, [
    el('button', {
      type: 'button', class: 'mail-file-open', 'data-id': r.id, 'data-thread': r.thread,
      onclick: () => { mailFileOpened = r.id; showMessagesView('files', r.thread); },
    }, [
      el('span', { class: 'mail-file-name' }, [r.name]),
      el('span', { class: 'mail-file-size' }, [r.size]),
      el('span', { class: 'mail-file-type' }, [r.type]),
      el('span', { class: 'mail-file-where' }, [
        el('span', { class: 'mail-file-route' }, [r.route]),
        el('span', { class: 'mail-file-thread' }, [r.thread]),
        el('span', { class: statusClass(r.tone) }, [r.status]),
      ]),
    ]),
    ...mailFileGet({ id: r.id, name: r.name, canDownload: r.canDownload }),
  ])));
  // The bound on attached bytes, as a seam above the list (the Fleet Jobs drawer's dialect).
  content.replaceChildren(el('div', { class: 'fleet-seam mail-files-usage' }, [
    el('span', { class: 'fleet-seam-label' }, ['Storage']),
    el('span', { class: 'fleet-seam-count' }, [usage]),
  ]), list);
  list.scrollTop = top;
  if (refocus) list.querySelector<HTMLElement>(refocus)?.focus();
}

function renderMailRefusals(content: HTMLElement) {
  if (!mailRefusals) return mailPlaceholder(content, 'refused:loading', 'Loading…');
  const now = Date.now();
  const rows = mailRefusals.map((r) => ({ title: new Date(r.at).toLocaleString(), ...refusalRow(r, allBoxes, now) }));
  if (!rows.length) return mailPlaceholder(content, 'refused:empty', MAIL_NO_REFUSALS);
  const sig = `refused:${JSON.stringify(rows)}`;
  if (sig === mailListSig) return;
  mailListSig = sig;
  const top = content.querySelector('.mail-refusals')?.scrollTop ?? 0;
  const list = el('ul', { class: 'mail-refusals', 'aria-label': 'Refused' }, rows.map((r) => el('li', { class: 'mail-refusal' }, [
    el('div', { class: 'mail-refusal-top' }, [
      el('span', { class: 'mail-refusal-who' }, [r.who]),
      el('span', { class: 'mail-refusal-arrow', 'aria-hidden': 'true' }, ['→']),
      el('span', { class: 'mail-refusal-target' }, [r.target]),
      el('span', { class: 'mail-refusal-when', title: r.title }, [r.when]),
    ]),
    el('div', { class: 'mail-refusal-reason' }, [r.reason]),
  ])));
  content.replaceChildren(list);
  list.scrollTop = top;
}

function buildMailThreadDom(content: HTMLElement, id: string, from: MessagesTab): MailThreadDom {
  const files = from === 'files';
  const back = el('button', {
    type: 'button', class: 'mail-back', 'aria-label': files ? 'Back to files' : 'Back to threads', onclick: () => showMessagesView(from, null),
  }, [files ? '← Files' : '← Threads']);
  const title = el('span', { class: 'mail-thread-title' });
  const state = el('span', { class: 'mail-thread-state' });
  const stop = el('button', { type: 'button', class: 'fleet-cancel mail-stop', hidden: true, onclick: () => armMailStop(id) }, ['Stop']);
  stop.addEventListener('blur', () => { if (mailStopArm.armed) disarmMailStop(); });
  const note = el('p', { class: 'mail-stop-note', 'aria-live': 'polite', hidden: true });
  const dropped = el('p', { class: 'mail-dropped', hidden: true });
  const list = el('ol', { class: 'mail-messages', 'aria-label': 'Messages in this thread' });
  content.replaceChildren(el('div', { class: 'mail-thread', 'data-id': id }, [
    el('div', { class: 'mail-thread-head' }, [back, title, state, stop]), note, dropped, list,
  ]));
  return { id, sig: '', back, title, state, stop, note, dropped, list };
}

const MESSAGE_TONES = new Set(['queued', 'handed', 'delivered', 'dropped']);

function renderMailThread(content: HTMLElement, id: string) {
  if (mailThreadDom?.id !== id) mailThreadDom = buildMailThreadDom(content, id, messagesTab);
  const v = mailThreadDom;
  const t = mailThread?.id === id ? mailThread : null;
  if (!t) {
    if (v.sig !== 'loading') { v.sig = 'loading'; v.list.replaceChildren(el('li', { class: 'messages-empty' }, ['Loading…'])); }
    return;
  }
  const head = threadHead(t, allBoxes);
  const open = t.state === 'open';
  // The fetch lines are part of each row, so a new fetch changes the signature and repaints.
  const rows = t.messages.map((m) => ({ tone: MESSAGE_TONES.has(m.state) ? m.state : '', ...messageRow(m, t, allBoxes), files: messageFiles(m, allBoxes) }));
  const sig = JSON.stringify([head, open, mailStopping === id, rows]);
  if (sig === v.sig) return;
  const first = v.sig === '' || v.sig === 'loading';
  v.sig = sig;
  v.title.textContent = head.title;
  v.state.textContent = head.state;
  v.state.classList.toggle('open', open);
  v.dropped.textContent = head.dropped ?? '';
  v.dropped.hidden = !head.dropped;
  if (!open && mailStopArm.armed === id) disarmMailStop();
  v.stop.hidden = !open;
  v.stop.disabled = mailStopping === id;
  if (mailStopping === id) v.stop.textContent = 'Stopping…';
  else if (mailStopArm.armed !== id) v.stop.textContent = 'Stop';
  // Keep the reader where they were; one already at the end follows new messages.
  const atEnd = v.list.scrollHeight - v.list.scrollTop - v.list.clientHeight < 4;
  const top = v.list.scrollTop;
  // A focused download key is focused again in the repainted list.
  const focusedFile = v.list.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.id : undefined;
  v.list.replaceChildren(...rows.map((r) => el('li', { class: 'mail-msg' }, [
    el('div', { class: 'mail-msg-head' }, [
      el('span', { class: 'mail-msg-who' }, [r.who]),
      el('span', { class: 'mail-msg-when' }, [r.when]),
      el('span', { class: r.tone ? `mail-msg-state ${r.tone}` : 'mail-msg-state' }, [r.state]),
    ]),
    el('pre', { class: 'mail-msg-body' }, [r.body]),
    // The message's files under its text (none: nothing, so such a message paints as before).
    ...(r.files.length ? [el('ul', { class: 'mail-msg-files', 'aria-label': 'Files with this message' }, r.files.map((f) => el('li', { class: 'mail-msg-file', 'data-id': f.id }, [
      el('div', { class: 'mail-file-line' }, [
        el('span', { class: 'mail-file-name' }, [f.name]),
        el('span', { class: 'mail-file-size' }, [f.size]),
        el('span', { class: 'mail-file-type' }, [f.type]),
        el('span', { class: statusClass(f.tone) }, [f.status]),
      ]),
      el('div', { class: 'mail-file-sha' }, [
        el('span', { class: 'mail-file-sha-label' }, ['SHA-256']),
        el('span', { class: 'mail-file-sha-value' }, [f.sha256]),
      ]),
      // Who fetched it and when, newest first (box output: text only).
      ...(f.fetches.length ? [el('ul', { class: 'mail-file-fetches', 'aria-label': `Fetches of ${f.name}` }, f.fetches.map((line) => el('li', { class: 'mail-file-fetch' }, [line])))] : []),
      ...mailFileGet(f),
    ])))] : []),
  ])));
  v.list.scrollTop = !first && atEnd ? v.list.scrollHeight : top;
  if (focusedFile) v.list.querySelector<HTMLElement>(`.mail-file-get[data-id="${CSS.escape(focusedFile)}"]`)?.focus();
}

function disarmMailStop() {
  if (mailStopArmTimer) { clearTimeout(mailStopArmTimer); mailStopArmTimer = null; }
  mailStopArm = armReduce(mailStopArm, { type: 'dismiss' }).state;
  const v = mailThreadDom;
  if (v) {
    v.stop.classList.remove('armed');
    if (mailStopping !== v.id) v.stop.textContent = 'Stop';
  }
}

// Arm-then-fire, as the Fleet Jobs Cancel: Stop ends the thread for both agents
// and drops what is undelivered, so the first click states it and waits.
function armMailStop(threadId: string) {
  const { state, fire } = armReduce(mailStopArm, { type: 'click', id: threadId, armable: true });
  mailStopArm = state;
  if (mailStopArmTimer) { clearTimeout(mailStopArmTimer); mailStopArmTimer = null; }
  const v = mailThreadDom?.id === threadId ? mailThreadDom : null;
  if (fire) {
    mailStopping = threadId;
    if (v) {
      v.stop.disabled = true;
      v.stop.classList.remove('armed');
      v.stop.textContent = 'Stopping…';
      v.note.hidden = true;
    }
    void mailApi.close(threadId).then(() => undefined, (error: unknown) => {
      const cur = mailThreadDom?.id === threadId ? mailThreadDom : null;
      if (cur) { cur.note.textContent = stopFailedLine(errorText(error)); cur.note.hidden = false; }
    }).finally(() => {
      if (mailStopping === threadId) mailStopping = null;
      if (mailThreadDom?.id === threadId) mailThreadDom.sig = ''; // repaint the key on the refetch
      void loadMessages();
    });
    return;
  }
  if (v) {
    v.stop.classList.add('armed');
    v.stop.textContent = 'Confirm';
  }
  mailStopArmTimer = setTimeout(disarmMailStop, ARM_MS);
}

// Generation-guarded job-detail poller (fleetPoll.ts): a stale response for a
// previously selected job can neither paint over nor stop the polling of the
// job the user has since switched to.
const fleetPoller = createFleetPoller<import('./api').FleetJob>({
  fetchJob: (id) => api.getFleetJob(id),
  render: (job) => {
    const detail = document.querySelector('#fleet-panel .fleet-detail') as HTMLElement | null;
    if (!detail) return false;
    renderFleetJob(detail, job);
    return true;
  },
  renderError: () => {
    const detail = document.querySelector('#fleet-panel .fleet-detail') as HTMLElement | null;
    if (detail) detail.innerHTML = '<p class="err">Could not load job.</p>';
  },
  onFinished: () => renderFleetHistory(),
});

function stopFleetPoll() { fleetPoller.stop(); }

// --- Fleet Jobs drawer ------------------------------------------------------
// The drawer answers one question far more often than any other: "how is the
// thing I just started going". It used to answer "here is everything you have
// ever run" — one flat recency-ordered list where a job in flight was
// byte-identical to one that finished last week, with the selected job's
// results below the fold past ~27 rows. It is now three regions: ACTIVE (live
// processes), HISTORY (records), and a detail pane that is always on screen.

// Which job the detail pane is showing. Drives the Lamp-and-Beacon mark on its
// row, which has to survive a list repaint — so it lives beside the list, not
// in it.
let fleetSelectedJob: string | null = null;
// Summaries from the last successful list fetch. The clock tick re-reads these
// rather than re-fetching, so a running job's elapsed time advances every
// second at the cost of one list request every 2.5s.
let fleetSummaries: import('./api').FleetJobSummary[] = [];
let fleetListTimer: ReturnType<typeof setInterval> | null = null;
let fleetClockTimer: ReturnType<typeof setInterval> | null = null;
// Cancel is armed before it fires (arming.ts): a mid-flight cancel leaves boxes
// in mixed states. Kept outside the render so a poll tick cannot silently
// retract the arm — or, as before, re-enable a Cancel already in flight.
let fleetCancelArm: ArmState = ARM_IDLE;
let fleetCancelArmTimer: ReturnType<typeof setTimeout> | null = null;
let fleetCancelled = new Set<string>();

const FLEET_LIST_MS = 2500;

function stopFleetListPoll() {
  if (fleetListTimer) { clearInterval(fleetListTimer); fleetListTimer = null; }
  if (fleetClockTimer) { clearInterval(fleetClockTimer); fleetClockTimer = null; }
}

// Poll the list only while something is actually running. A frozen counter was
// the strongest false signal the old panel gave: stillness reads as finished,
// so a job nobody had selected looked complete the moment the drawer opened.
function syncFleetListPoll() {
  const live = runningCount(fleetSummaries) > 0;
  const open = document.getElementById('fleet-panel')?.classList.contains('open');
  if (!live || !open) { stopFleetListPoll(); return; }
  if (fleetListTimer) return;
  fleetListTimer = setInterval(() => { void renderFleetHistory(); }, FLEET_LIST_MS);
  // A clock that advanced in 2.5s jumps would read as a stutter, so the elapsed
  // figures tick locally between fetches.
  fleetClockTimer = setInterval(tickFleetClocks, 1000);
}

function tickFleetClocks() {
  const now = Date.now();
  for (const s of fleetSummaries) {
    if (s.status !== 'running') continue;
    const clock = document.querySelector(`#fleet-panel .fleet-job-row[data-id="${CSS.escape(s.id)}"] .fj-clock`);
    if (clock) clock.textContent = jobClock(s, now);
  }
}

function closeFleetJobsPanel() {
  stopFleetPoll();
  stopFleetListPoll();
  const panel = document.getElementById('fleet-panel')!;
  const hadFocus = panel.contains(document.activeElement);
  panel.classList.remove('open');
  document.getElementById('fleet-jobs')?.classList.remove('active');
  // Focus would otherwise be stranded on a control that just became
  // visibility:hidden, which drops it to <body>.
  if (hadFocus) (document.getElementById('fleet-jobs') as HTMLElement | null)?.focus();
}

function openFleetJobsPanel(jobId?: string) {
  closeEventsPanel(); // the drawers share the same edge; stacking hides one
  closeMessagesPanel();
  const panel = document.getElementById('fleet-panel')!;
  panel.classList.add('open');
  document.getElementById('fleet-jobs')?.classList.add('active');
  const closeBtn = panel.querySelector('.fleet-panel-close') as HTMLElement;
  closeBtn.onclick = () => closeFleetJobsPanel();
  fleetSelectedJob = jobId ?? null;
  void renderFleetHistory();
  if (jobId) showFleetJob(jobId);
  else renderFleetDetailPlaceholder();
}

function renderFleetDetailPlaceholder() {
  const detail = document.querySelector('#fleet-panel .fleet-detail') as HTMLElement | null;
  if (!detail) return;
  fleetDetailView = null;
  detail.textContent = '';
  const p = document.createElement('p');
  p.className = fleetSummaries.length ? 'fleet-empty' : 'fleet-empty fleet-empty-first';
  p.textContent = fleetSummaries.length
    ? 'Select a job to see what it did on each box.'
    : 'No fleet jobs yet. Select boxes in the sidebar, engage Fleet Command, and run a command or script.';
  detail.appendChild(p);
}

async function renderFleetHistory() {
  const panel = document.getElementById('fleet-panel');
  const activeSection = panel?.querySelector('.fleet-active') as HTMLElement | null;
  const activeList = panel?.querySelector('.fleet-active-list') as HTMLElement | null;
  const historyList = panel?.querySelector('.fleet-history') as HTMLElement | null;
  if (!panel || !activeSection || !activeList || !historyList) return;

  let jobs: import('./api').FleetJobSummary[];
  try {
    jobs = await api.listFleetJobs();
  } catch {
    // An empty list and a failed fetch used to render identically — the old
    // `catch {}` swallowed the difference and left the operator reading "no
    // jobs" during an outage.
    renderFleetListError(historyList);
    return;
  }
  fleetSummaries = jobs;
  updateFleetBadge();

  const { active, history } = partitionJobs(jobs);
  activeSection.hidden = active.length === 0;
  setSeamCount(activeSection, active.length);
  const archive = panel.querySelector('.fleet-archive') as HTMLElement;
  setSeamCount(archive, history.length);

  const now = Date.now();
  reconcileJobRows(activeList, active, now, true);
  reconcileJobRows(historyList, history, now, false);

  // Only when something IS running — a wholly empty drawer says it once, in the
  // detail pane, rather than twice in two different voices.
  if (!history.length && active.length) {
    const empty = document.createElement('li');
    empty.className = 'fleet-list-empty';
    empty.textContent = 'Nothing has finished yet.';
    historyList.appendChild(empty);
  }
  // The first-run copy names the whole path to a first job, so it has to
  // repaint once the list arrives — the drawer can open before this fetch does.
  if (!jobs.length && !fleetSelectedJob) renderFleetDetailPlaceholder();
  syncFleetListPoll();
}

function setSeamCount(section: HTMLElement, n: number) {
  const el = section.querySelector('.fleet-seam-count') as HTMLElement | null;
  if (el) el.textContent = n ? String(n) : '';
}

function renderFleetListError(list: HTMLElement) {
  list.textContent = '';
  const li = document.createElement('li');
  li.className = 'fleet-list-error';
  const msg = document.createElement('span');
  msg.textContent = 'Could not load fleet jobs.';
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.className = 'fleet-retry';
  retry.textContent = 'Retry';
  retry.addEventListener('click', () => { void renderFleetHistory(); });
  li.append(msg, retry);
  list.appendChild(li);
}

// In-place update keyed by job id. Rebuilding the <ul> dropped keyboard focus
// to <body> every time a job settled, and threw away the hovered row.
function reconcileJobRows(
  list: HTMLElement,
  jobs: import('./api').FleetJobSummary[],
  now: number,
  live: boolean,
) {
  const existing = new Map<string, HTMLElement>();
  for (const node of Array.from(list.children)) {
    const id = (node as HTMLElement).dataset?.id;
    if (id) existing.set(id, node as HTMLElement);
    else node.remove(); // the empty/error placeholder
  }
  let prev: HTMLElement | null = null;
  for (const s of jobs) {
    let row = existing.get(s.id);
    if (row) existing.delete(s.id);
    else row = buildJobRow(s);
    paintJobRow(row, s, now, live);
    // Insert in server order without touching rows already in the right place.
    const shouldFollow: Element | null = prev ? prev.nextElementSibling : list.firstElementChild;
    if (shouldFollow !== row) list.insertBefore(row, shouldFollow);
    prev = row;
  }
  for (const stale of existing.values()) stale.remove();
  syncRovingTabindex(list);
}

function buildJobRow(s: import('./api').FleetJobSummary): HTMLElement {
  const li = document.createElement('li');
  li.dataset.id = s.id;
  // A selectable set is a listbox, not a pile of buttons: role=button on every
  // <li> overrode the list semantics, so AT never announced how many jobs there
  // were, and it gave no way to express which one is selected.
  li.setAttribute('role', 'option');
  li.addEventListener('click', () => showFleetJob(s.id));
  li.addEventListener('keydown', (e) => onJobRowKey(e, li));
  const lamp = document.createElement('span');
  lamp.className = 'dot fj-lamp';
  const name = document.createElement('span');
  name.className = 'fj-name';
  const read = document.createElement('span');
  read.className = 'fj-read';
  const clock = document.createElement('span');
  clock.className = 'fj-clock';
  li.append(lamp, name, read, clock);
  return li;
}

const LAMP_CLASS = { running: 'amber', ok: 'green', error: 'red', idle: '' } as const;

function paintJobRow(
  row: HTMLElement,
  s: import('./api').FleetJobSummary,
  now: number,
  live: boolean,
) {
  row.className = `fleet-job-row${live ? ' live' : ''}`;
  const selected = fleetSelectedJob === s.id;
  row.setAttribute('aria-selected', selected ? 'true' : 'false');
  (row.querySelector('.fj-lamp') as HTMLElement).className = `dot fj-lamp ${LAMP_CLASS[jobLamp(s)]}`.trimEnd();

  const name = row.querySelector('.fj-name') as HTMLElement;
  const label = s.scriptName || s.command;
  if (name.textContent !== label) name.textContent = label;
  // Always titled, not only for named scripts: 8 of 14 commands ellipsize at
  // phone width, and an ellipsized raw command had no way to be read at all.
  name.title = s.scriptName ? `${s.scriptName}\n${s.command}` : s.command;

  const read = row.querySelector('.fj-read') as HTMLElement;
  read.textContent = '';
  for (const seg of jobReadout(s)) {
    const b = document.createElement('b');
    b.className = `seg ${seg.tone}`;
    b.textContent = seg.text;
    read.appendChild(b);
  }
  const clock = row.querySelector('.fj-clock') as HTMLElement;
  clock.textContent = jobClock(s, now);
}

// Roving tabindex: the list is one tab stop and arrows move within it. Fifty
// jobs used to be fifty tab stops.
function syncRovingTabindex(list: HTMLElement) {
  const rows = Array.from(list.querySelectorAll<HTMLElement>('.fleet-job-row'));
  const focusIdx = Math.max(0, rows.findIndex((r) => r.getAttribute('aria-selected') === 'true'));
  rows.forEach((r, i) => { r.tabIndex = i === focusIdx ? 0 : -1; });
}

function onJobRowKey(e: KeyboardEvent, row: HTMLElement) {
  const id = row.dataset.id;
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    if (id) showFleetJob(id);
    return;
  }
  const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
  if (!step) return;
  e.preventDefault();
  const rows = Array.from(row.parentElement?.querySelectorAll<HTMLElement>('.fleet-job-row') || []);
  const next = rows[rows.indexOf(row) + step];
  if (!next) return;
  rows.forEach((r) => { r.tabIndex = -1; });
  next.tabIndex = 0;
  next.focus();
}

function showFleetJob(id: string) {
  fleetSelectedJob = id;
  // Repaint the beacon immediately rather than waiting for the next list poll:
  // clicking a row used to produce no visible change at all.
  for (const row of document.querySelectorAll<HTMLElement>('#fleet-panel .fleet-job-row')) {
    row.setAttribute('aria-selected', row.dataset.id === id ? 'true' : 'false');
  }
  void fleetPoller.show(id);
}

// The running count on the sidebar key. Close the drawer and a twelve-box run
// used to leave no trace anywhere in the UI — PRODUCT.md's operator is
// expected to start a job and walk away.
function updateFleetBadge() {
  const btn = document.getElementById('fleet-jobs');
  const meta = btn?.querySelector<HTMLElement>('.rail-count');
  const figure = meta?.querySelector<HTMLElement>('.rail-count-n');
  if (!btn || !meta || !figure) return;
  const c = fleetJobsCount(runningCount(fleetSummaries));
  figure.textContent = c.count;
  meta.hidden = c.hidden;
  btn.title = c.title;
  // The collapsed rail shows the number alone, so the name carries the unit.
  btn.setAttribute('aria-label', c.name);
}

// Keeps the badge honest while the drawer is shut, on the existing status tick.
async function pollFleetBadge() {
  if (!document.getElementById('fleet-jobs')) return;
  try { fleetSummaries = await api.listFleetJobs(); } catch { return; }
  updateFleetBadge();
}

function targetBadge(t: import('./api').FleetTarget): string {
  return t.status === 'ok' ? 'exit 0'
    : t.status === 'error' ? (t.code != null ? `exit ${t.code}` : (t.error || 'error'))
    : t.status === 'skipped' ? (t.error || 'skipped')
    : t.status; // running | pending | cancelled | interrupted
}

// Element refs for the job currently painted in the detail pane, so a poll tick
// can mutate rather than rebuild. `detail.innerHTML = ''` every 1.5s reset each
// `.fr-output`'s scroll position, which made reading a failing box's stderr on
// a LIVE job impossible — the one moment it matters most — and destroyed
// keyboard focus on the same cadence.
interface FleetDetailView {
  jobId: string;
  status: HTMLElement;
  cmd: HTMLElement;
  cancel: HTMLButtonElement;
  rows: Map<string, { row: HTMLElement; badge: HTMLElement; out: HTMLElement | null }>;
}
let fleetDetailView: FleetDetailView | null = null;

function renderFleetJob(detail: HTMLElement, job: import('./api').FleetJob) {
  if (!fleetDetailView || fleetDetailView.jobId !== job.id) {
    fleetDetailView = buildFleetDetail(detail, job);
  }
  const v = fleetDetailView;

  const cmdText = `$ ${job.command}`;
  if (v.cmd.textContent !== cmdText) v.cmd.textContent = cmdText;
  v.status.className = `fleet-job-status ${job.status}`;
  if (v.status.textContent !== job.status) v.status.textContent = job.status;

  v.cancel.hidden = job.status !== 'running';
  // The arm and the in-flight state both live outside this function, so a tick
  // can no longer retract an acknowledged cancel and invite a double-click.
  const requested = fleetCancelled.has(job.id);
  v.cancel.disabled = requested;
  const armed = fleetCancelArm.armed === job.id;
  v.cancel.classList.toggle('armed', armed);
  v.cancel.textContent = requested ? 'Cancelling…' : armed ? 'Confirm' : 'Cancel';
  v.cancel.title = armed ? 'Click again to stop the run — boxes already started will be left mid-command' : '';

  const seen = new Set<string>();
  for (const t of job.targets) {
    seen.add(t.boxId);
    let entry = v.rows.get(t.boxId);
    if (!entry) {
      entry = buildTargetRow(t);
      v.rows.set(t.boxId, entry);
      detail.appendChild(entry.row);
    }
    entry.row.className = `fleet-result ${t.status}`;
    const badgeText = targetBadge(t);
    if (entry.badge.textContent !== badgeText) entry.badge.textContent = badgeText;

    const body = (t.stdout || '') + (t.stderr ? `\n${t.stderr}` : '');
    const text = body.trim() ? body + (t.truncated ? '\n… (truncated)' : '') : '';
    if (text && !entry.out) {
      entry.out = document.createElement('pre');
      entry.out.className = 'fr-output';
      entry.row.appendChild(entry.out);
    }
    if (entry.out && entry.out.textContent !== text) {
      // Follow the tail only if the reader was already at it; otherwise hold
      // the scroll where they left it.
      const pre = entry.out;
      const atBottom = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 4;
      const prev = pre.scrollTop;
      pre.textContent = text;
      pre.scrollTop = atBottom ? pre.scrollHeight : prev;
    }
  }
  for (const [boxId, entry] of v.rows) {
    if (seen.has(boxId)) continue;
    entry.row.remove();
    v.rows.delete(boxId);
  }
}

function buildFleetDetail(detail: HTMLElement, job: import('./api').FleetJob): FleetDetailView {
  detail.textContent = '';
  const head = document.createElement('div');
  head.className = 'fleet-detail-head';
  const cmd = document.createElement('pre');
  cmd.className = 'fleet-confirm-cmd';
  const keys = document.createElement('div');
  keys.className = 'fleet-detail-keys';
  const status = document.createElement('span');
  status.className = 'fleet-job-status';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'fleet-cancel';
  cancel.addEventListener('click', () => armFleetCancel(job.id));
  cancel.addEventListener('blur', () => { if (fleetCancelArm.armed) disarmFleetCancel(); });
  keys.append(status, cancel);
  head.append(cmd, keys);
  detail.appendChild(head);
  return { jobId: job.id, status, cmd, cancel, rows: new Map() };
}

function buildTargetRow(t: import('./api').FleetTarget) {
  const row = document.createElement('div');
  const top = document.createElement('div');
  top.className = 'fleet-result-top';
  const name = document.createElement('span');
  name.className = 'fr-label';
  name.textContent = t.label;
  name.title = `${t.label} (${t.host})`;
  const badge = document.createElement('span');
  badge.className = 'fr-badge';
  top.append(name, badge);
  row.appendChild(top);
  return { row, badge, out: null as HTMLElement | null };
}

function disarmFleetCancel() {
  if (fleetCancelArmTimer) { clearTimeout(fleetCancelArmTimer); fleetCancelArmTimer = null; }
  fleetCancelArm = armReduce(fleetCancelArm, { type: 'dismiss' }).state;
  if (fleetDetailView) {
    fleetDetailView.cancel.classList.remove('armed');
    if (!fleetCancelled.has(fleetDetailView.jobId)) fleetDetailView.cancel.textContent = 'Cancel';
  }
}

// Arm-then-fire, the same reducer the pane lifecycle keys and Reconnect use.
// Cancelling a fleet run mid-flight leaves boxes in mixed states, so it states
// its consequence and waits for a second, deliberate click.
function armFleetCancel(jobId: string) {
  const { state, fire } = armReduce(fleetCancelArm, { type: 'click', id: jobId, armable: true });
  fleetCancelArm = state;
  if (fleetCancelArmTimer) { clearTimeout(fleetCancelArmTimer); fleetCancelArmTimer = null; }
  if (fire) {
    fleetCancelled.add(jobId);
    if (fleetDetailView?.jobId === jobId) {
      fleetDetailView.cancel.disabled = true;
      fleetDetailView.cancel.classList.remove('armed');
      fleetDetailView.cancel.textContent = 'Cancelling…';
    }
    void api.cancelFleetJob(jobId).catch(() => { fleetCancelled.delete(jobId); });
    return;
  }
  if (fleetDetailView?.jobId === jobId) {
    fleetDetailView.cancel.classList.add('armed');
    fleetDetailView.cancel.textContent = 'Confirm';
  }
  fleetCancelArmTimer = setTimeout(disarmFleetCancel, ARM_MS);
}

// Session expiry (or a server restart with a new cookie secret) surfaces as
// 401s on the polls and actions. Tear the dashboard down exactly like logout —
// surviving tabs would keep detached terminal elements and live reconnect
// loops — and land on the login screen with a notice. No-op when the login
// screen is already up (e.g. the 401 from a wrong password on /api/login).
// A Settings → Notifications toggle recounts the badge right away rather than
// waiting for the next health poll (see settingsNotifications.ts).
window.addEventListener('tmuxifier:notify-prefs-changed', () => updateEventsBadge());
// An import from Settings → Boxes mutates the box list while the modal is still
// open (see settingsBoxes.ts). Module scope, not renderDashboard(), which
// re-runs on every re-login and would stack duplicate listeners. Safe on the
// login screen too: refresh() returns early when #boxes is absent.
window.addEventListener('tmuxifier:boxes-changed', () => { void refresh(); });
// A service saved in Settings repaints a mounted dashboard immediately: restart
// the poll loop, whose first tick fetches the list and snapshot right away.
window.addEventListener('tmuxifier:services-changed', () => {
  if (dashTimer) { stopDashPolling(); startDashPolling(); }
});
// A tab that comes to the front may be the one that can now claim a waiting host `sudo` request
// (only a visible, focused tab claims). Null on the login screen, so a signed-out page asks nothing.
window.addEventListener('focus', () => { void hostSudoPrompt?.check(); });

// Leaving the workspace — by logout or by an expired session. Every timer,
// terminal and panel #app owns is torn down here, in one place: the two callers
// having hand-rolled their own versions is how they drifted apart.
//
// Terminals are disposed DIRECTLY rather than through closeTab/undockBox, because
// those repaint and persist the stage: the persisted layout must survive leaving
// and be restored on the way back in.
function teardownWorkspace(): void {
  if (pollInterval) clearInterval(pollInterval);
  clearLayoutChecks();
  // Every hold ends here, a detached check's too; an answer still out finds layoutEpoch moved on
  // and does nothing.
  for (const [check, box] of layoutDetached) seenHold.cancel(box, check.hold);
  layoutDetached.clear();
  layoutRoutesOut.clear();
  layoutEpoch += 1;
  clearPaneNotices(); // a key's answer still out finds the epoch moved on too
  agentMailEnabled = false; // a signed-out page offers no messaging; the next sign-in reads it again
  agentSwitcher?.cancel(); // body-mounted, so the #app re-render would not drop it
  lastFocusPair = '';
  stopLive();
  stopFleetPoll();
  stopFleetListPoll();
  // #app is about to be replaced, so the drawer's cached element refs and the
  // selection they mark would dangle across a re-login.
  fleetDetailView = null;
  fleetSelectedJob = null;
  fleetSummaries = [];
  disarmFleetCancel();
  fleetCancelled = new Set();
  teardownDash();
  // The tabs map is module-level, so surviving entries would keep detached
  // elements (unopenable boxes after re-login) and live reconnect loops.
  for (const [, t] of tabs) { t.term.dispose(); t.el.remove(); }
  tabs.clear();
  // Every instance this session knew is gone with its tab; the persisted layout
  // (deliberately left standing) carries the docked panes' overrides back in on
  // the way back. Keeping them here would strand a PARKED pane's override —
  // persistStage never wrote one — on an id a later login could re-mint.
  paneSessions.clear();
  workerReadGen += 1;
  workerProjects.clear();
  workerProjectReads.clear();
  // #app is about to be replaced with app.innerHTML elsewhere (renderLogin),
  // which drops this DOM but not a document-level listener registered on it —
  // only destroy() removes a picker's outside-click handler.
  destroyPaneHeaders();
  destroyPaneLifecycles(); // #app is about to be replaced; nothing repaints the stage on this path
  stopFastStatusPoll();
  updateLocalDot();
  for (const id of [...settingUpPollers.keys()]) clearSettingUpPanel(id);
  stageRoot = null;
  focusedPaneId = null;
  // The strip that owned this filter is in the #app being dropped; a filter
  // carried into the next login would hide boxes behind a control not yet painted.
  agentFilter = [];
  lastAgentFilterKey = '';
  phoneCtl?.dispose(); // bound to elements inside #app, which is about to be replaced
  phoneCtl = null;
  // Same reason: both point into the key bar #app is about to drop. renderDashboard
  // rebuilds the bar and re-seats them on the way back in.
  touchMicSlot = null;
  touchSyncCap = null;
  // The modifier itself is module-level and so OUTLIVES the bar. An armed Ctrl
  // carried across a logout would mask the first character typed after the next
  // login — `d` arriving as ^D, closing the shell — with no lit cap anywhere to
  // explain it, since the rebuilt bar starts unlit. buildTouchKeyBar also paints
  // true state on construction; disarming here is what makes that state idle.
  stickyCtrl.disarm();
  touchComposer = null;
  closeFleetJobsPanel();
  closeEventsPanel();
  resetMessagesPanel(); // closes it, stops its timer, disarms Stop, forgets what it showed
  closeProvisionPanel();
  closeAllModals(); // body-mounted modals (Proxmox hub, settings) survive the #app re-render
}

onUnauthorized(() => {
  if (!app.querySelector('.layout')) return;
  // The same teardown logout performs. This used to close each tab via
  // closeTab(), which reaches undockBox -> repaintStage -> persistStage() and so
  // overwrote the saved split that logout deliberately preserves; removing the
  // last tab also re-entered repaintStage's empty-stage branch, remounting the
  // dashboard and restarting its 10s poll AFTER teardownDash() — 401s firing on
  // the login screen until re-login.
  teardownWorkspace();
  void renderLogin('expired');
  showToast('Session expired — please log in again.', 'error');
});

start();
