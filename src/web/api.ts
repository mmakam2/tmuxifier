import type { PveGuestKind } from './proxmox';

// Cross-device UI preferences (GET/PATCH /api/ui-settings). The server
// validates slug SHAPE only and knows no catalog, so an unknown id reaches the
// client and is normalized there; `null` means "never set" (see
// uiSettingsStore.js).
export interface UiSettings { theme: string | null; mode: string | null; clawdAnim: string | null; sidebarSpark: boolean }

export interface PveBoxLink { hostId: string; node: string; vmid: number; kind: PveGuestKind; endpoint: string; }
export interface Box {
  id: string; label: string; host: string; user?: string; port?: number;
  proxyJump?: string; sessionName: string; startupCommand?: string; tags: string[];
  source: string; proxmox?: PveBoxLink;
}
export type AddBoxSpec = Partial<Box>;
// The wrapped shape GET /api/export returns (store.exportBoxes()).
export interface BoxExportPayload { type: string; version: number; exportedAt: string; boxes: Box[] }
export interface BoxMetrics {
  load1?: number; load5?: number; load15?: number; cpus?: number;
  cpuPct?: number;        // true cgroup CPU utilization % (server-derived); preferred over load
  cpuUsageUsec?: number;  // cumulative cgroup CPU counter; presence = a cgroup host (still warming up if no cpuPct)
  memTotalKb?: number; memAvailKb?: number;
  diskTotalKb?: number; diskUsedKb?: number; diskPct?: number; uptimeSec?: number;
  // Distro identity from the box's /etc/os-release (`ID`/`VERSION_ID`), or
  // `uname -s` where that file is absent. Server-allowlisted to a bare token.
  osId?: string; osVer?: string;
}
// 'mismatch' mirrors PveGuestState (proxmox.ts): the linked vmid's observed
// type disagrees with the stored link, so the probe passes the guest
// inventory's state through unchanged (see proxmoxInventory.js mergeProxmoxStatus).
export type ProxmoxBoxState = 'running' | 'stopped' | 'missing' | 'unknown' | 'mismatch';
// One tmux window, as the status probe reports it (status.js parseTmuxWindows).
// `id` is tmux's own `@N` — stable across the renumbering `move-window` causes,
// which `index` is not, so the id is what the UI acts on and the index is only
// ever displayed.
export interface TmuxWindow { id: string; index: number; name: string; active: boolean }
// One tmux pane, as the status probe reports it (status.js parseTmuxPanes). `windowId` is the
// window's `@N`, `pane` the pane's own `%N`, `index` its place in the window; `zoomed` is the
// pane's WINDOW's flag. `cmd` is the foreground command, box output. Present on a box's status
// only when the listing was complete, so its absence means "could not be read", never "no panes".
export interface TmuxPaneRow { session: string; windowId: string; pane: string; index: number; active: boolean; zoomed: boolean; cmd: string }
export interface Status {
  reachable: boolean; tmux?: boolean; needsAuth?: boolean; inUse?: boolean; paused?: boolean;
  hostKeyChanged?: boolean;
  nextProbeAt?: number; sessions?: { name: string; windows: number; attached?: boolean; activity?: number; paneCmd?: string; windowList?: TmuxWindow[] }[];
  panes?: TmuxPaneRow[];
  metrics?: BoxMetrics; error?: string;
  proxmoxState?: ProxmoxBoxState; proxmoxNode?: string; proxmoxVmid?: number; proxmoxKind?: PveGuestKind;
  proxmoxTemplate?: boolean;
}
// One point of a box's rolling health series (a status poll projected server-side
// in healthHistory.js). A missing metric is omitted — the sparkline draws a gap.
// `stopped` marks a confirmed-by-Proxmox stopped box: `up` is true for it (see
// sampleOf), so this flag is how the sparkline/health UI tells "healthy stopped"
// apart from a genuinely reachable box.
export type AgentState = 'working' | 'blocked' | 'done' | 'idle';
export type AgentCause = 'prompt' | 'resume' | 'stop' | 'start' | 'permission' | 'question' | 'elicitation' | 'unblock';
export type AgentKind = 'claude' | 'opencode' | 'codex' | 'pi' | 'agy';
// `pane` is the pane that was captured (the active one when none was asked for);
// `agentTs` is that pane's marker epoch, so a preview can tell a fresh state from a stale one.
export interface PaneSnapshot { ok: true; width: number; height: number; cursorX: number; cursorY: number; alt: boolean; mouse: boolean; content: string; agent: AgentState | null; agentCause: AgentCause | null; agentTs?: number; pane?: string; sessionName: string }
// One agent pane of a box (healthHistory.js sampleOf). Only panes running an agent
// have an entry; `state` is absent while the pane has no marker. `visible` is
// "on its session's screen right now" (its window is the session's active window
// and the pane is not hidden by a zoom), `focused` is the active pane of that
// window, `attached` is whether a client is attached to the session.
// Where a tmux pane is, and how tmux shows it: what an agent pane and a pane
// that runs no agent have in common, and all a jump or a name needs.
export interface PanePlace {
  session: string; windowId: string; windowIndex: number; windowName: string; paneIndex: number;
  visible: boolean; focused: boolean; attached: boolean;
}
export interface AgentEntry extends PanePlace {
  agent: AgentKind; state?: AgentState; cause?: AgentCause; ts?: number;
}
// A pane that runs no agent: its place and its foreground command (box output).
export interface PaneEntry extends PanePlace { cmd: string }
export interface Sample {
  t: number; up: boolean; stopped?: boolean; tmux?: boolean; needsAuth?: boolean; keyChanged?: boolean;
  cpuPct?: number; memPct?: number; diskPct?: number;
  // Every agent pane of the box, keyed by tmux pane id ('%12'), from hook-sourced
  // ground truth only (healthHistory.js). The sidebar rows, pane chip, standby
  // board and agent switcher read this through agentState.ts.
  agents?: Record<string, AgentEntry>;
  // Every other pane of the box, the ones that run no agent, keyed the same way
  // and present exactly when `agents` is; only the newest sample of a series
  // carries it. A pane is in one of the two maps, never both.
  panes?: Record<string, PaneEntry>;
}
export type ServiceCheckKind = 'http' | 'tcp' | 'none' | 'pihole' | 'truenas' | 'unifi' | 'immich';
export type ServiceSection = 'services' | 'infrastructure';
export type UnifiTlsMode = 'verify' | 'pin' | 'insecure';
export interface ServiceCheck {
  kind: ServiceCheckKind;
  target?: string;
  insecure?: boolean;
  // truenas only: the account the user-linked API key belongs to. Not a secret.
  username?: string;
  // unifi only: the site to read, plus the three-way TLS choice and its pin. A
  // controller is self-signed by default and its key can write, so this kind
  // gets pinning rather than the verified/insecure pair the others share.
  site?: string;
  tls?: UnifiTlsMode;
  fingerprint?: string;
}
export interface Service {
  // icon: a catalog slug, or 'none' to suppress. Absent means resolve
  // automatically from the check kind, the name, then the URL hostname.
  id: string; name: string; url: string; icon?: string; group?: string;
  // Absent on records written before sections existed — read as 'services'.
  section?: ServiceSection;
  check: ServiceCheck; createdAt: string;
  // Credentialed kinds only (pihole/truenas/unifi/immich). The secret itself
  // never reaches the browser; switching kinds clears it server-side.
  hasPassword?: boolean;
}
// icon/group/password accept null: the server's PATCH merge treats null as
// "clear", while an absent key means "leave it alone" — which is what an
// untouched password field must send.
export type ServiceSpec =
  Partial<Omit<Service, 'id' | 'createdAt' | 'icon' | 'group' | 'hasPassword'>>
  & { icon?: string | null; group?: string | null; password?: string | null };
export interface PiholeMetrics {
  blocking: 'enabled' | 'disabled';
  blockingTimer: number | null;
  queriesTotal: number | null;
  queriesBlocked: number | null;
  percentBlocked: number | null;
  clientsActive: number | null;
  clientsTotal: number | null;
  gravityDomains: number | null;
  versionCore: string | null;
  versionWeb: string | null;
  versionFtl: string | null;
  updateAvailable: boolean;
  uptimeSec: number | null;
}
export interface TruenasPool {
  name: string;
  size: number | null;
  allocated: number | null;
  free: number | null;
  usedPct: number | null;
  healthy: boolean;
  status: string;
  scanning: boolean;
}
export interface TruenasMetrics {
  pools: TruenasPool[];
  alerts: { critical: number; warning: number };
  version: string | null;
  hostname: string | null;
  uptimeSec: number | null;
}
export interface UnifiDeviceClass { online: number; total: number; cpuPct: number | null }
export interface UnifiMetrics {
  clientsTotal: number;
  clientsWired: number;
  clientsWireless: number;
  networks: number | null;
  wanState: 'up' | 'down' | 'unknown';
  wanTxBps: number | null;
  wanRxBps: number | null;
  gateway: { name: string; cpuPct: number | null; memPct: number | null; uptimeSec: number | null } | null;
  switches: UnifiDeviceClass;
  aps: UnifiDeviceClass & { clients: number };
  offline: { name: string; model: string }[];
}
export interface ImmichJobs { active: number; waiting: number; failed: number; paused: string[] }
export interface ImmichMetrics {
  version: string | null;
  releaseVersion: string | null;
  updateAvailable: boolean;
  checkedAt: string | null;
  photos: number | null;
  videos: number | null;
  libraryBytes: number | null;
  users: number | null;
  topUser: { name: string; bytes: number | null } | null;
  diskUsedBytes: number | null;
  diskSizeBytes: number | null;
  diskFreeBytes: number | null;
  diskUsedPct: number | null;
  // null means the key may not read the queues, which is a different statement
  // from a rollup of zeroes meaning the queues are idle.
  jobs: ImmichJobs | null;
  maintenanceMode: boolean;
  // Immich permissions the key lacks, e.g. 'server.statistics'.
  denied: string[];
}
// One field per integration rather than a single `metrics` union: each card
// model reads its own without narrowing, and the asymmetry a generically-named
// Pi-hole-shaped payload would create never appears.
export interface ServiceResult {
  state: 'up' | 'down' | 'auth';
  latencyMs?: number;
  error?: string;
  pihole?: PiholeMetrics;
  truenas?: TruenasMetrics;
  unifi?: UnifiMetrics;
  immich?: ImmichMetrics;
}
export interface ServiceStatusSnapshot { checkedAt: string | null; results: Record<string, ServiceResult> }
export type HealthEventKind = 'down' | 'up' | 'needs-auth' | 'key-changed' | 'threshold' | 'threshold-clear' | 'agent-input' | 'agent-done' | 'agent-blocked';
export interface HealthEvent {
  seq: number; boxId: string; label: string; host: string; t: number;
  kind: HealthEventKind; reason?: string; metric?: 'cpu' | 'mem' | 'disk'; value?: number;
  session?: string; cause?: AgentCause; agent?: AgentKind;
  // Agent events name the pane: `window` is '<index>:<name>', `paneIndex` is set
  // only when that window held more than one agent (see agentState.ts eventPlace).
  pane?: string; windowId?: string; window?: string; paneIndex?: number;
}
export type FleetTargetStatus = 'pending' | 'running' | 'ok' | 'error' | 'skipped' | 'cancelled' | 'interrupted';
export type FleetJobStatus = 'running' | 'done' | 'cancelled' | 'interrupted';
export interface FleetTarget {
  boxId: string; label: string; host: string; status: FleetTargetStatus;
  code: number | null; stdout: string; stderr: string; truncated: boolean;
  error: string | null; startedAt: string | null; finishedAt: string | null;
}
export interface FleetJob {
  id: string; command: string; status: FleetJobStatus;
  createdAt: string; startedAt: string; finishedAt: string | null;
  concurrency: number; timeoutMs: number; targets: FleetTarget[];
  /** The saved-script name this run came from, when it came from one. A frozen
   *  label: the server never resolves it back against the script store. */
  scriptName?: string | null;
}
export interface FleetJobSummary {
  id: string; command: string; status: FleetJobStatus;
  createdAt: string; startedAt: string; finishedAt: string | null;
  targetCount: number; okCount: number; errorCount: number;
  scriptName?: string | null;
}
export type SetupStatus = 'running' | 'done' | 'error' | 'needs-interactive' | 'interrupted' | 'superseded';
// claudeStatusline is legacy-only: the statusline (and agent hooks) now ride
// the `claude` tools entry; old persisted jobs still carry the flag.
export interface SetupOptions { ohMyTmux: boolean; ohMyZsh: boolean; ohMyBash: boolean; tools: string[]; seedAiAuth?: boolean; claudeStatusline?: boolean; scriptId?: string | null; scriptName?: string | null }
export interface SetupSummary {
  id: string; boxId: string; boxLabel: string; status: SetupStatus;
  phase: 'waiting-ssh' | 'running' | 'seeding' | 'statusline' | 'agent-hooks' | 'agent-mail' | 'voice-link' | 'opencode-plugin' | 'script' | null; options: SetupOptions; error: string | null;
  // Present once a job that asked for seeding has attempted it. Absent (or
  // null) on jobs that predate server-side seeding, and on jobs that never
  // asked for it.
  seed?: SeedResult[] | null;
  // Present once a job that asked for the statusline push has attempted it.
  statusline?: SeedResult | null;
  // Present once the always-on agent-hooks push has attempted it (done jobs).
  // Absent (or null) on jobs persisted before the push existed.
  agentHooks?: SeedResult | null;
  // Present once a job with the claude selection has attempted the agent mail push (tmx, its
  // skill, the mail hooks). Absent (or null) on jobs persisted before the phase existed.
  agentMail?: SeedResult | null;
  // Present once the voice-link phase has attempted the ALSA capture device
  // and Claude's voice setting. Absent (or null) on jobs persisted before the
  // phase existed. Carries `settings` on top of the shared push shape.
  voiceLink?: VoiceLinkResult | null;
  // Present once a job that selected the `opencode` tool has attempted the
  // agent-state plugin push. Absent (or null) on jobs persisted before the
  // phase existed and on jobs that never selected opencode.
  opencodePlugin?: SeedResult | null;
  oscReporter?: SeedResult | null;
  // Present once a job that selected a saved Fleet Command script has attempted
  // it. Absent (or null) on jobs that predate the phase or never selected one.
  postScript?: PushResult | null;
  // Which credential a `needs-interactive` job stalled on: 'sudo' (the script
  // reached sudo) or 'ssh' (ssh itself could not authenticate, so only the
  // non-BatchMode interactive finish can get in). Null in every other status,
  // and absent on jobs persisted before this field existed.
  needs?: 'sudo' | 'ssh' | null;
  createdAt: string; finishedAt: string | null;
}
export interface SetupJob extends SetupSummary { log: string; }
// The shape every post-setup step's result shares. `target` is free-form here
// because the saved-script phase reports the SCRIPT'S OWN NAME; SeedResult
// narrows it to the fixed set the seed/statusline/hooks steps use, so those
// keep their exhaustiveness while the script phase stays expressible.
// `note`: something an ok push did not do, e.g. agent-mail's auto-mode entries on an older Claude Code.
export interface PushResult { target: string; ok: boolean; skipped?: string; error?: string; note?: string }
export interface SeedResult extends PushResult { target: 'claude' | 'codex' | 'all' | 'statusline' | 'agent-hooks' | 'agent-mail' | 'opencode-plugin' }
// The voice-link push reports one thing more than the others: what happened to
// Claude Code's own `voice` setting on the box ('applied' when it was turned
// on, 'kept' when the operator already had a choice, or an error token).
export interface VoiceLinkResult extends PushResult { target: 'voice-link'; settings?: string }
export interface AiAuthCliStatus { ready: boolean; reason?: string }
export interface AiAuthStatus { claude: AiAuthCliStatus; codex: AiAuthCliStatus }

// The 401 seam moved to http.ts so the other four fetch layers reach it too
// (C2). Re-exported here because main.ts and every existing caller register
// through api.ts — it is the same handler slot, not a second one.
export { onUnauthorized } from './http';
import { jsonOf as j, textFetch } from './http';
export type AuthInfo = {
  mode: 'password' | 'oidc';
  providers?: Array<{ id: string; label: string; legacy: boolean; google?: boolean }>;
  passkey?: { enrolled: number; rpId: string | null; only: boolean };
};
export const api = {
  async me() { return (await fetch('/api/me')).ok; },
  async authInfo() {
    return j<AuthInfo>(await fetch('/api/auth/info'));
  },
  async login(password: string) { return j<{ ok: boolean }>(await fetch('/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password }) })); },
  async logout() { await fetch('/api/logout', { method: 'POST' }); },
  // Every browser session, this one included (Settings → Passkeys). Unlike logout it can fail
  // (a session that already ended answers 401), so it goes through the shared seam.
  async logoutAll() { await j(await fetch('/api/logout/all', { method: 'POST' })); },
  async boxes() { return j<Box[]>(await fetch('/api/boxes')); },
  async addBox(spec: AddBoxSpec) { return j<Box>(await fetch('/api/boxes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(spec) })); },
  async removeBox(id: string) { return j(await fetch(`/api/boxes/${id}`, { method: 'DELETE' })); },
  async updateBox(id: string, patch: Partial<Box>) {
    return j<Box>(await fetch(`/api/boxes/${id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch) }));
  },
  async setProxmoxLink(boxId: string, link: Omit<PveBoxLink, 'endpoint'>) {
    return j<Box>(await fetch(`/api/boxes/${boxId}/proxmox`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(link) }));
  },
  async clearProxmoxLink(boxId: string) {
    return j<Box>(await fetch(`/api/boxes/${boxId}/proxmox`, { method: 'DELETE' }));
  },
  async reconnectBox(id: string) { return j<{ ok: boolean }>(await fetch(`/api/boxes/${id}/reconnect`, { method: 'POST' })); },
  async forgetHostKey(id: string) { return j<{ ok: boolean }>(await fetch(`/api/boxes/${id}/forget-hostkey`, { method: 'POST' })); },
  async seedAiAuth(id: string) { return j<{ results: SeedResult[] }>(await fetch(`/api/boxes/${id}/seed-ai-auth`, { method: 'POST' })); },
  async aiAuthStatus() { return j<AiAuthStatus>(await fetch('/api/ai-auth/status')); },
  async probeSessions(spec: { id?: string; host: string; user?: string; port?: number; proxyJump?: string }) {
    return j<Status>(await fetch('/api/boxes/probe-sessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(spec) }));
  },
  // Re-probe ONE box now, answering in the same id-keyed shape as
  // `status()` so the caller merges it with a spread. /api/status serves a
  // cache that only moves on the server's poll interval, so this is what a
  // control that must be current the instant it is used calls (the pane
  // header's session/window dropdown) instead of waiting up to a minute for
  // the two 30s intervals to line up.
  async probeBox(id: string) { return j<Record<string, Status>>(await fetch(`/api/boxes/${id}/probe`, { method: 'POST' })); },
  async createSession(id: string, name: string) {
    return j<{ ok: boolean; name: string }>(await fetch(`/api/boxes/${id}/sessions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name }) }));
  },
  // Switch which window a tmux session on the box is showing, and with `paneId`
  // which pane of it has focus. Not a PATCH of the box: nothing is persisted, and
  // every client attached to that session follows without a reattach (tmux's
  // current window is session state).
  // The session is required, not derived from the window id: a grouped session
  // shares its windows, so an id alone does not name one session (see
  // buildSelectWindowRemote). The server resolves it once the box answers, so
  // the returned promise means the switch actually happened.
  async selectWindow(id: string, session: string, windowId: string, paneId?: string) {
    const body: { session: string; windowId: string; paneId?: string } = { session, windowId };
    if (paneId !== undefined) body.paneId = paneId;
    return j<{ ok: boolean; windowId: string; paneId?: string }>(await fetch(`/api/boxes/${id}/window`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
  },
  // The Host Shell's counterpart: its one tmux session is the server's to name.
  async localSelectWindow(windowId: string, paneId?: string) {
    const body: { windowId: string; paneId?: string } = { windowId };
    if (paneId !== undefined) body.paneId = paneId;
    return j<{ ok: boolean }>(await fetch('/api/local-shell/window', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
  },
  // Acknowledge a pane's done state up to `ts` (its marker epoch), so the done
  // chip clears everywhere. Server-owned watermark; this just posts it.
  async agentSeen(id: string, pane: string, ts: number) {
    await j<{ ok: boolean }>(await fetch(`/api/boxes/${id}/agent-seen`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pane, ts }) }));
  },
  // Kill a tmux session, or one window inside it, on the box. The session is
  // required in both forms — a grouped session shares its window objects, so an
  // id alone does not name one session (see buildKillWindowRemote). Nothing is
  // removed client-side on the strength of this: the caller re-probes, because
  // the list is a report of the box rather than a wish.
  async killTarget(id: string, session: string, windowId?: string) {
    const body: { session: string; windowId?: string } = { session };
    // `windowId !== undefined`, not truthiness: the server reads an ABSENT
    // windowId as "kill the whole session" (server.js:996's own
    // `windowId !== undefined && windowId !== null`), so a falsy-but-present
    // value (an empty string, say, from a caller bug upstream) must still
    // reach the server and fail its WINDOW_ID_RE check there rather than
    // silently degrading into a session kill here. Same chokepoint discipline
    // proxmoxApi.js applies to `kind` before interpolating it — re-check at
    // the boundary rather than trust a caller three modules away.
    if (windowId !== undefined) body.windowId = windowId;
    return j<{ ok: boolean }>(await fetch(`/api/boxes/${id}/kill`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
  },
  async importBoxes(payload: unknown) {
    return j<{ added: Box[]; skipped: number }>(await fetch('/api/import', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) }));
  },
  // The export payload as text + parsed, for the Boxes tab's preview. Fetched
  // as text (not j<T>) because the preview reports the file's true byte size;
  // textFetch keeps a non-ok response on the shared 401 seam.
  async exportPreview(): Promise<{ payload: BoxExportPayload; text: string }> {
    const text = await textFetch('/api/export');
    return { payload: JSON.parse(text) as BoxExportPayload, text };
  },
  async services() { return j<Service[]>(await fetch('/api/services')); },
  async addService(spec: ServiceSpec) { return j<Service>(await fetch('/api/services', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(spec) })); },
  async updateService(id: string, patch: ServiceSpec) {
    return j<Service>(await fetch(`/api/services/${id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch) }));
  },
  async removeService(id: string) { return j(await fetch(`/api/services/${id}`, { method: 'DELETE' })); },
  async icons() { return j<{ slugs: string[] }>(await fetch('/api/icons')); },
  async refreshServiceIcon(id: string) {
    return j<{ ok: boolean; reason?: string }>(await fetch(`/api/services/${id}/icon/refresh`, { method: 'POST' }));
  },
  async servicesStatus() { return j<ServiceStatusSnapshot>(await fetch(`/api/services/status?t=${Date.now()}`)); },
  async testPihole(body: { url: string; password?: string; insecure?: boolean; id?: string }) {
    return j<{ ok: boolean; version?: string | null; error?: string }>(
      await fetch('/api/services/pihole/test', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    );
  },
  async testTruenas(body: { url: string; username: string; apiKey?: string; insecure?: boolean; id?: string }) {
    return j<{ ok: boolean; version?: string | null; hostname?: string | null; error?: string }>(
      await fetch('/api/services/truenas/test', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    );
  },
  async testUnifi(body: { url: string; apiKey?: string; site?: string; tls?: string; fingerprint?: string; id?: string }) {
    return j<{ ok: boolean; error?: string; fingerprint256?: string | null; sites?: { id: string; name: string; reference: string }[] }>(
      await fetch('/api/services/unifi/test', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    );
  },
  async testImmich(body: { url: string; apiKey?: string; insecure?: boolean; id?: string }) {
    return j<{ ok: boolean; version?: string | null; denied?: string[]; error?: string }>(
      await fetch('/api/services/immich/test', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    );
  },
  async status() { return j<Record<string, Status>>(await fetch(`/api/status?t=${Date.now()}`)); },
  async healthSeries() { return j<Record<string, Sample[]>>(await fetch(`/api/health/series?t=${Date.now()}`)); },
  // One box's status entry / health series, in the same `{ [id]: … }` shape
  // as the fleet-wide reads: what a /live nudge fetches (liveLink.ts).
  async statusOf(id: string) { return j<Record<string, Status>>(await fetch(`/api/status?box=${encodeURIComponent(id)}&t=${Date.now()}`)); },
  async healthSeriesOf(id: string) { return j<Record<string, Sample[]>>(await fetch(`/api/health/series?box=${encodeURIComponent(id)}&t=${Date.now()}`)); },
  // A snapshot of one agent pane ('%12', percent-encoded here), never sized: no cols/rows.
  async panePreview(boxId: string, pane: string, signal?: AbortSignal) { return j<PaneSnapshot>(await fetch(`/api/boxes/${encodeURIComponent(boxId)}/pane?pane=${encodeURIComponent(pane)}&lines=40`, { signal })); },
  async localPanePreview(pane: string, signal?: AbortSignal) { return j<PaneSnapshot>(await fetch(`/api/local-shell/pane?pane=${encodeURIComponent(pane)}&lines=40`, { signal })); },
  async healthEvents() { return j<{ events: HealthEvent[]; latestSeq: number }>(await fetch(`/api/health/events?t=${Date.now()}`)); },
  async uiConfig() { return j<{ termFont: string | null; termFontSize: number; uploadMaxBytes: number; voice: boolean; voiceMaxSeconds: number; agentMail: boolean }>(await fetch('/api/ui-config')); },
  async uiSettings() { return j<UiSettings>(await fetch('/api/ui-settings')); },
  async patchUiSettings(patch: Partial<UiSettings>) {
    return j<UiSettings>(await fetch('/api/ui-settings', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch) }));
  },
  // `session` is the pane's own tmux session (duplicate panes attach their
  // own); omitted, the server falls back to the box's configured one.
  async uploadFile(boxId: string, name: string, blob: Blob, session?: string) {
    const s = session ? `&session=${encodeURIComponent(session)}` : '';
    return j<{ path: string; injected: boolean; mode: 'claude' | 'codex' | 'shell' | 'busy' | 'error' }>(await fetch(`/api/upload?box=${encodeURIComponent(boxId)}&name=${encodeURIComponent(name)}${s}`, {
      method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: blob,
    }));
  },
  async postVoice(boxId: string, blob: Blob, opts?: { inject?: boolean; session?: string }) {
    const q = (opts?.inject === false ? '&inject=off' : '')
      + (opts?.session ? `&session=${encodeURIComponent(opts.session)}` : '');
    return j<{ text: string; injected: boolean; mode: 'claude' | 'codex' | 'shell' | 'busy' | 'error' | 'empty' | 'off' }>(
      await fetch(`/api/voice?box=${encodeURIComponent(boxId)}${q}`, {
        method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: blob,
      }));
  },
  // The mic button's press-time verdict (POST /api/boxes/:id/pane-kind).
  // `session` is omitted for __local__: the server classifies its own host
  // session there.
  async paneKind(boxId: string, session?: string) {
    return j<{ kind: 'claude' | 'codex' | 'shell' | 'busy' }>(
      await fetch(`/api/boxes/${encodeURIComponent(boxId)}/pane-kind`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(session ? { session } : {}),
      }));
  },
  async getLocalShell() { return j<{ shell: string }>(await fetch('/api/local-shell')); },
  async updateLocalShell(shell: string, claudeHooks = false, opencodePlugin = false) {
    return j<{ ok: boolean; agentHooks?: PushResult | null; voiceLink?: VoiceLinkResult | null; opencodePlugin?: PushResult | null; oscReporter?: PushResult | null }>(
      await fetch('/api/local-shell', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ shell, ...(claudeHooks ? { claudeHooks: true } : {}), ...(opencodePlugin ? { opencodePlugin: true } : {}) }),
      }),
    );
  },
  async reconnectLocalShell() { return j<{ ok: boolean }>(await fetch('/api/local-shell/reconnect', { method: 'POST' })); },
  async createFleetJob(boxIds: string[], command: string, scriptName?: string) {
    return j<FleetJob>(await fetch('/api/fleet/jobs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ boxIds, command, scriptName }) }));
  },
  async listFleetJobs() { return j<FleetJobSummary[]>(await fetch('/api/fleet/jobs')); },
  async getFleetJob(id: string) { return j<FleetJob>(await fetch(`/api/fleet/jobs/${id}?t=${Date.now()}`)); },
  async cancelFleetJob(id: string) { return j<FleetJob>(await fetch(`/api/fleet/jobs/${id}/cancel`, { method: 'POST' })); },
  async startSetup(boxId: string, options: SetupOptions) {
    return j<SetupSummary>(await fetch(`/api/boxes/${boxId}/setup`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(options) }));
  },
  async getSetup(id: string) { return j<SetupJob>(await fetch(`/api/setup/${id}?t=${Date.now()}`)); },
  async getBoxSetup(boxId: string): Promise<SetupJob | null> {
    const res = await fetch(`/api/boxes/${boxId}/setup?t=${Date.now()}`);
    // 204 means "no setup job for this box", not an error — the one case that
    // cannot go through jsonOf, which would try to parse an empty body.
    if (res.status === 204) return null;
    return j<SetupJob>(res);
  },
  async listSetups() { return j<SetupSummary[]>(await fetch('/api/setup')); },
};
