import { buildProbeArgv, WINDOW_ID_RE, PANE_ID_RE } from './sshCommand.js';
import { MUX_REFUSED_RE } from './agentWatch.js';
import { agentKindOf } from './agentKind.js';

// The activity field is `#{window_activity}` — the last time the session's
// current window produced OUTPUT — and deliberately not `#{session_activity}`,
// which tmux bumps on key input and on attach but never on output alone.
// Agent working/waiting no longer derives from this timestamp (that heuristic
// is gone — hook markers via parsePaneMarks below are the sole source); the
// field remains as a general last-output reading for session listings and
// diagnostics. Window vars resolve against the session's current window here,
// matching `#{pane_current_command}` beside it, so both describe the same pane.
export const STATUS_FMT = '#{session_name}:#{session_windows}:#{session_attached}:#{window_activity}:#{pane_current_command}';

// A compact host-health line emitted *before* the tmux output on the SSH probe
// we already run every poll, so load/mem/disk cost no extra connection. Format is
// space-separated `KEY=VALUE` (not fixed columns) so a source that is unavailable
// drops one field instead of shifting the rest; every source is best-effort
// (`2>/dev/null`, guarded) so a non-Linux or locked-down box still returns normal
// reachability/tmux status with metrics simply absent. Linux /proc + POSIX
// `df -P` keep it portable. This stays a static, non-interpolated string — no box
// field reaches it — so it adds no command-injection surface over the old probe.
// The whole block is wrapped in `{ ...; } 2>/dev/null` so no metric command's
// stderr (a missing `nproc`/`awk`/`df`, an unreadable /proc file) can ever leak
// into the probe's stderr, which the reachability classifier inspects.
const META_PROBE =
  `{ printf '__META__'; ` +
  `{ read a b c rest </proc/loadavg && printf ' load1=%s load5=%s load15=%s' "$a" "$b" "$c"; }; ` +
  `n=$(nproc) && printf ' cpus=%s' "$n"; ` +
  // Cumulative CPU time of *this* cgroup (the container's own scope under lxcfs,
  // or the whole system on a bare host) in microseconds. The server diffs it
  // across polls to get true utilization — unlike /proc/loadavg, which inside an
  // LXC container leaks the Proxmox host's load. cgroup v2 first, then v1.
  `if [ -r /sys/fs/cgroup/cpu.stat ]; then awk '/^usage_usec/{printf " cpuUsageUsec=%s",$2}' /sys/fs/cgroup/cpu.stat; ` +
  `elif [ -r /sys/fs/cgroup/cpuacct/cpuacct.usage ]; then printf ' cpuUsageUsec=%s' "$(( $(cat /sys/fs/cgroup/cpuacct/cpuacct.usage) / 1000 ))"; ` +
  `elif [ -r /sys/fs/cgroup/cpu,cpuacct/cpuacct.usage ]; then printf ' cpuUsageUsec=%s' "$(( $(cat /sys/fs/cgroup/cpu,cpuacct/cpuacct.usage) / 1000 ))"; fi; ` +
  `awk '/^MemTotal:/{printf " memTotalKb=%s",$2} /^MemAvailable:/{printf " memAvailKb=%s",$2}' /proc/meminfo; ` +
  `df -P / | awk 'NR==2{sub(/%/,"",$5); printf " diskTotalKb=%s diskUsedKb=%s diskPct=%s",$2,$3,$5}'; ` +
  // Distro identity, read with shell built-ins rather than awk/sed: this line is
  // best-effort under whatever PATH the box's non-interactive shell hands us, and
  // `read`/`case` are guaranteed to be there. /etc/os-release is *read*, never
  // sourced — sourcing would execute whatever the file contains. Only the two
  // space-free fields are taken (PRETTY_NAME has spaces and would split the
  // KEY=VALUE stream); the surrounding quotes come off with parameter expansion.
  `if [ -r /etc/os-release ]; then while IFS='=' read -r k v; do v=\${v#\\"}; v=\${v%\\"}; case "$k" in ID) printf ' osId=%s' "$v";; VERSION_ID) printf ' osVer=%s' "$v";; esac; done < /etc/os-release; else printf ' osId=%s' "$(uname -s)"; fi; ` +
  `u=$(awk '{printf "%d",$1}' /proc/uptime) && printf ' uptimeSec=%s' "$u"; ` +
  `printf ' boxNowSec=%s' "$(date +%s)"; ` +
  `echo; } 2>/dev/null;`;

// Marker files written by the on-box Claude Code hook (claudeAgentHooks.js):
// one `__AGENT__ <marker contents>` line each (see parsePaneMarks). Static and
// non-interpolated like META_PROBE — no box field reaches it — and fully
// stderr-silenced so a missing dir or unreadable file can't disturb the
// reachability classifier. head caps a corrupted marker before it can flood
// probe stdout; tr strips the trailing newline so each marker is one line.
// The directory is LISTED, never globbed. This text runs under the box's login
// shell, and in zsh an unmatched glob is a fatal error that aborts the whole
// command line, not just the loop: with `for f in dir/*`, a marker directory
// that existed but was empty (the last agent on an OpenCode- or agy-only box
// exiting) cut the probe off before `tmux ls`, and every session on the box
// vanished from the status until a marker appeared again. `command ls` steps
// around an alias or function; a name with a newline splits into pieces that
// fail `[ -f ]` and drop.
const AGENT_PROBE =
  `if [ -d "$HOME/.tmuxifier-agent" ]; then command ls -1 "$HOME/.tmuxifier-agent" | while IFS= read -r n; do ` +
  `f="$HOME/.tmuxifier-agent/$n"; [ -f "$f" ] && { printf '__AGENT__ '; head -c 200 "$f" | tr -d '\\n'; echo; }; done; fi 2>/dev/null; `;

// Triggers the OSC 7501 reporter's `sweep` role (the box-side python3 asset the
// setup `osc-reporter` phase pushes) on every poll when the file exists. Static
// text like AGENT_PROBE — nothing from a box field reaches it — and fully
// redirected with `|| true`: its stdout would corrupt the parsers and its stderr
// feeds the reachability classifier, so a missing python3 or a crashing
// reporter must never be visible to either.
export const OSC_SWEEP =
  'if [ -f "$HOME/.tmuxifier-osc/reporter.py" ] && command -v python3 >/dev/null 2>&1; then python3 "$HOME/.tmuxifier-osc/reporter.py" sweep >/dev/null 2>&1 || true; fi; ';

// One line per pane on the box: parseTmuxPanes reads the whole row, and
// parsePaneMarks uses it to decide which per-pane markers still describe a
// running agent. Session first and the command last, because
// session names cannot contain a colon and commands can; the window id, pane id
// and pane index between them are digits behind a sigil. `#{window_zoomed_flag}`
// is the pane's WINDOW's flag: a zoomed window shows only its active pane.
export const PANE_FMT = '#{session_name}:#{window_id}:#{pane_id}:#{pane_index}:#{pane_active}:#{window_zoomed_flag}:#{pane_current_command}';
export const PANE_ROWS_MAX = 400;

// One line per window on the box, appended to the same probe so windows cost no
// extra SSH. The name is LAST because window names may contain colons (verified
// on tmux 3.5a: "we:ird name") while session names may not — the invariant
// STATUS_FMT already relies on. `#{window_id}` rather than the index: indexes
// renumber between the poll that builds the dropdown and the click that uses it.
export const WINDOW_FMT = '#{session_name}:#{window_index}:#{window_id}:#{window_active}:#{window_name}';

// `head -n 200` for the same reason AGENT_PROBE caps each marker at 200 bytes:
// the row count is decided on the BOX, so an operator with hundreds of windows
// (or a runaway script opening them) would ship every one of them to every open
// tab on every poll. Capping at the source keeps the probe's output bounded
// before it crosses the wire rather than after. The brace wrap is AGENT_PROBE's
// idiom and is load-bearing twice over: it silences tmux's own stderr AND the
// shell's message on a box whose PATH has no `head` (which the probe already
// depends on for the agent markers), neither of which may reach the probe's
// stderr, where the reachability classifier reads. `|| true` covers the whole
// pipeline: head closing the pipe early can leave tmux with a SIGPIPE exit.
const TMUX_PROBE =
  `if command -v tmux >/dev/null 2>&1; then tmux ls -F '${STATUS_FMT}' 2>/dev/null || true; ` +
  `{ tmux list-windows -a -F '__WIN__ ${WINDOW_FMT}' | head -n 200; } 2>/dev/null || true; ` +
  `{ tmux list-panes -a -F '__PANE__ ${PANE_FMT}' | head -n ${PANE_ROWS_MAX}; } 2>/dev/null || true; else echo __NO_TMUX__; fi`;

export const PROBE_REMOTE = `${META_PROBE} ${AGENT_PROBE}${OSC_SWEEP}${TMUX_PROBE}`;

// The light probe behind the real-time agent watch (agentWatch.js): markers,
// sessions and windows, read exactly as PROBE_REMOTE reads them, and nothing
// else. No metrics block — a probe fired by a marker change must not shorten
// the window the sweep's cgroup CPU delta is taken over — and no OSC sweep,
// which only (re)attaches listeners and is the sweep's job.
export const AGENT_REMOTE = `${AGENT_PROBE}${TMUX_PROBE}`;

const META_KEYS = new Set([
  'load1', 'load5', 'load15', 'cpus', 'cpuUsageUsec',
  'memTotalKb', 'memAvailKb', 'diskTotalKb', 'diskUsedKb', 'diskPct', 'uptimeSec', 'boxNowSec',
]);

// The only non-numeric fields: the distro identity, which the dashboard's fleet
// cards render as a name. `/etc/os-release` is a file on the *box*, so its
// contents are input — allowlisted to a short bare token here rather than
// trusted, since this string ends up in the UI.
const META_STR_KEYS = new Set(['osId', 'osVer']);
const META_STR_RE = /^[A-Za-z0-9._-]{1,32}$/;

// Pull the `__META__` health line out of probe stdout into a metrics object.
// Positional parsing is avoided on purpose: a missing source omits its token
// rather than shifting columns. Empty (`cpus=`) and non-numeric (`load1=NaN`)
// values are dropped — note Number('') === 0, which is why the empty guard
// matters. Returns null when the line is absent or yields no usable fields.
export function parseMeta(stdout) {
  const line = String(stdout).split(/\r?\n/).find((l) => l.startsWith('__META__'));
  if (!line) return null;
  const out = {};
  for (const tok of line.slice('__META__'.length).trim().split(/\s+/)) {
    const eq = tok.indexOf('=');
    if (eq <= 0) continue;
    const key = tok.slice(0, eq);
    const raw = tok.slice(eq + 1);
    if (raw === '') continue;
    if (META_STR_KEYS.has(key)) {
      if (META_STR_RE.test(raw)) out[key] = raw;
      continue;
    }
    if (!META_KEYS.has(key)) continue;
    const val = Number(raw);
    if (Number.isFinite(val)) out[key] = val;
  }
  return Object.keys(out).length ? out : null;
}

// Closed sets for the on-box marker `<session>:<state>:<epoch>:<cause>[:%<pane>]`.
export const AGENT_MARK_STATES = ['working', 'blocked', 'ready'];
export const AGENT_MARK_CAUSES = ['prompt', 'resume', 'stop', 'start', 'permission', 'question', 'elicitation', 'unblock'];

// A pane whose foreground process is one of these has no agent in it any more,
// whatever its marker says: the agent was killed before its SessionEnd hook ran.
const SHELL_CMD_RE = /^-?(?:(?:ba|z|da|fi|k|a|tc|c|pw)?sh|nu)$/;

// A parsed pane listing (parseTmuxPanes) as a set of "<session>:<pane>" keys for
// the panes that can still hold an agent. null means the listing cannot be
// trusted to be complete (absent or at the row cap), and then no marker is
// discarded for being absent from it.
function liveKeys({ panes, complete }) {
  if (!complete) return null;
  return new Set(panes.filter((p) => !SHELL_CMD_RE.test(p.cmd)).map((p) => `${p.session}:${p.pane}`));
}

// One `__AGENT__ <marker contents>` line as { session, state, cause, ts, pane },
// or null when it is not a usable marker. Marker content is a file on the box,
// so it is input: the session passes the session-row name rules (no control or
// bidi characters, at most SESSION_NAME_MAX), state and cause are closed
// allowlists and ts must be a positive safe integer written as plain digits
// (an acknowledgement posts it back, and the route takes only a safe integer);
// anything else drops (never rewritten). Five fields is the
// per-pane format every writer uses (`...:<cause>:%<pane>`: the Claude hook, the
// OpenCode plugin, the OSC reporter), and `pane` is then its validated id. Four
// fields is a session-wide marker (`pane` null): the Claude hook without a usable
// $TMUX_PANE, or a writer from before per-pane markers. Three
// fields is the legacy `<session>:<state>:<epoch>` a box writes until setup is
// rerun, also session-wide: `working` maps to { working, prompt } and `waiting`
// to { ready, stop }. Two fields, six or more, or a legacy word with a cause drop.
// Colons cannot appear in tmux session names (the invariant STATUS_FMT
// already relies on), so the split is unambiguous.
function readMarkerLine(line) {
  if (!line.startsWith('__AGENT__ ')) return null;
  const parts = line.slice('__AGENT__ '.length).split(':');
  if (parts.length < 3 || parts.length > 5) return null;
  const [session, rawState, tsRaw, rawCause, pane] = parts;
  const ts = Number(tsRaw);
  if (!sessionNameOk(session) || !DIGITS_RE.test(tsRaw) || !Number.isSafeInteger(ts) || ts <= 0) return null;
  let state;
  let cause;
  if (parts.length === 3) {
    if (rawState === 'working') { state = 'working'; cause = 'prompt'; }
    else if (rawState === 'waiting') { state = 'ready'; cause = 'stop'; }
    else return null;
  } else {
    if (!AGENT_MARK_STATES.includes(rawState) || !AGENT_MARK_CAUSES.includes(rawCause)) return null;
    state = rawState;
    cause = rawCause;
  }
  if (parts.length === 5 && !PANE_ID_RE.test(pane)) return null;
  return { session, state, cause, ts, pane: parts.length === 5 ? pane : null };
}

// Pull `__AGENT__` marker lines into { '%pane': { session, state, cause, ts } }:
// one entry per pane, no fold, because the pane is the unit an agent runs in.
//
// A five-field marker counts only while the pane listing shows its pane in its
// session with something other than a shell in the foreground (a killed agent
// leaves its marker behind). A pane that moved sessions leaves its old file
// behind, so two markers can name one pane; the old session's fails that test
// and drops, and when both sessions list the pane (grouped sessions) the newer
// wins. An absent or capped listing fails open: no pane marker is discarded for
// being absent from it.
//
// A session-wide marker (four fields, or the legacy three) is the compatibility
// layer for boxes whose setup has not been rerun and for a Claude hook with no
// usable $TMUX_PANE. It speaks for every agent pane of its session that has no
// marker of its own in this read, an agent pane being one `agentKindOf` knows by
// its command; a pane whose only five-field file names a session that does not
// list it (a moved pane's leftover, or a reused pane id's) has none. An entry it
// filled carries `wide: true`, so the health history can refuse it for a pane
// whose state last came from its own marker (healthHistory.js, `ownMarked`): an
// exiting agent removes its own marker while it is still the foreground command,
// and that read must be a gap, not the session-wide state. Agent mail reads the
// entry like any other. With no trustworthy listing there are no known panes to
// speak for, so it applies to nothing. Delete this paragraph's rule once every
// box has been rerun.
//
// Null-prototype (a session or pane key is box output, so `__proto__` must land
// as an own key, never reassign the prototype) and null when empty.
export function parsePaneMarks(stdout) {
  const listing = parseTmuxPanes(stdout);
  const live = liveKeys(listing);
  const own = new Map();
  const wide = new Map();
  for (const line of String(stdout).split(/\r?\n/)) {
    const m = readMarkerLine(line);
    if (!m) continue;
    const mark = { session: m.session, state: m.state, cause: m.cause, ts: m.ts };
    if (m.pane === null) {
      if (!wide.has(m.session) || mark.ts > wide.get(m.session).ts) wide.set(m.session, mark);
    } else if (!live || live.has(`${m.session}:${m.pane}`)) {
      if (!own.has(m.pane) || mark.ts > own.get(m.pane).ts) own.set(m.pane, mark);
    }
  }
  const applied = new Map();
  if (listing.complete) {
    for (const p of listing.panes) {
      const mark = wide.get(p.session);
      if (!mark || own.has(p.pane) || agentKindOf(p.cmd) === null) continue;
      // A pane listed in two grouped sessions can be spoken for by both.
      if (!applied.has(p.pane) || mark.ts > applied.get(p.pane).ts) applied.set(p.pane, { ...mark, wide: true });
    }
  }
  const out = Object.create(null);
  for (const [pane, mark] of [...applied, ...own]) out[pane] = mark;
  return Object.keys(out).length ? out : null;
}

// A probe runs with BatchMode=yes, so it can never type a password. When a
// password-auth box's ControlMaster has expired the probe fails with an auth
// error rather than a connection error. Surfacing that distinctly lets the UI
// say "needs login" (re-open the terminal to enter the password) instead of
// showing a dead "unreachable" dot.
const AUTH_FAIL_RE = /permission denied|authentication failed|too many authentication failures|no more authentication methods/i;

// ssh under StrictHostKeyChecking=accept-new hard-rejects a CHANGED key (it
// only auto-accepts unknown hosts). Typical after a NetBox-recycled IP lands
// on a rebuilt container. Distinguished so the UI can offer an explicit
// "Forget host key" action instead of a generic red dot.
// Only the explicit changed-key banner. A bare "Host key verification failed"
// also appears when a proxyJump box's JUMP host key fails — classifying that
// as hostKeyChanged would point the ⚷ forget-key action at the wrong host.
const HOSTKEY_CHANGE_RE = /remote host identification has changed/i;

// ssh prints this to stderr when it finds a leftover control socket it can't use
// as a master and falls back to a direct connection. The orphan file then keeps
// disabling multiplexing on every connect — for a password box that means the
// dot is stuck red forever. Seeing this is our cue to reap the stale socket.
// Matches what /disabling multiplexing|ControlSocket .* already exists/i did, but
// in linear time: that stderr is box output (the box's login shell writes to it,
// up to execFile's 1 MB maxBuffer), and V8 retried the `.*` to end-of-line from
// every `ControlSocket ` on a line -- one hostile line froze the event loop for
// seconds on every poll. So: one line at a time (`.` never crossed a line
// terminator), the first `ControlSocket ` only (an earlier one leaves more room
// for the tail), then a plain search for the tail in what follows it.
const MUX_DISABLED_RE = /disabling multiplexing/i;
const MUX_SOCKET_RE = /ControlSocket /i;
const MUX_EXISTS_RE = / already exists/i;
function muxStale(stderr) {
  for (const line of String(stderr).split(/[\n\r\u2028\u2029]/)) {
    if (MUX_DISABLED_RE.test(line)) return true;
    const at = line.search(MUX_SOCKET_RE);
    if (at >= 0 && MUX_EXISTS_RE.test(line.slice(at + 'ControlSocket '.length))) return true;
  }
  return false;
}

// A window name is a string on the box, so it is input: control characters are
// stripped and the length capped before it can reach a <select> in the browser.
// parsePaneMarks' posture, for the same reason.
// The bidi controls go in with the C0/C1 set: U+202A-202E (embeddings and
// overrides) and U+2066-2069 (isolates) are not control *characters*, so they
// survived that strip, but they reorder rendered text -- a window name carrying
// them could visually rearrange its own dropdown row against the rows around it.
// Display-spoofing rather than injection, but the same posture: refuse it at the
// parse boundary rather than downstream.
export const cleanWindowName = (s) => s.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '').slice(0, 64);

// The probe's own "tmux is not installed" sentinel, which it emits on a line of
// its own. Matched as a WHOLE LINE rather than anywhere in stdout: window names
// are freely set on the box (tmux's automatic-rename copies the running process
// name), so a substring test let a window called `__NO_TMUX__` make a box with a
// perfectly healthy tmux report `tmux: false, sessions: []`.
const noTmux = (stdout) => String(stdout).split(/\r?\n/).some((l) => l.trim() === '__NO_TMUX__');

// Pull `__WIN__ <session>:<index>:<id>:<active>:<name>` lines into flat rows.
// Every field is allowlisted rather than trusted: a bad id, an index that is not
// a plain decimal of at most 6 digits (INDEX_RE: every client decodes it as a
// 32-bit int, and one huge number must not break a whole box's listing there)
// or an active flag that is not 0/1 drops that row instead of the whole probe.
export function parseTmuxWindows(stdout) {
  const out = [];
  for (const line of String(stdout).split(/\r?\n/)) {
    if (!line.startsWith('__WIN__ ')) continue;
    const parts = line.slice('__WIN__ '.length).split(':');
    if (parts.length < 5) continue;
    const [session, indexRaw, id, activeRaw] = parts;
    if (!session || !WINDOW_ID_RE.test(id)) continue;
    if (!INDEX_RE.test(indexRaw)) continue;
    const index = Number(indexRaw);
    if (activeRaw !== '0' && activeRaw !== '1') continue;
    out.push({ session, index, id, active: activeRaw === '1', name: cleanWindowName(parts.slice(4).join(':')) });
  }
  return out;
}

// Nest the flat rows under their session. A row whose session is not in the
// session list drops — the two tmux calls are not atomic, so a session created
// between them can appear in one and not the other. Windows keep tmux's own
// order: `list-windows -a` is index-ordered within each session.
export function attachWindows(sessions, windows) {
  if (!windows.length) return sessions;
  const bySession = new Map();
  for (const w of windows) {
    if (!bySession.has(w.session)) bySession.set(w.session, []);
    bySession.get(w.session).push({ id: w.id, index: w.index, name: w.name, active: w.active });
  }
  return sessions.map((s) => (bySession.has(s.name) ? { ...s, windowList: bySession.get(s.name) } : s));
}

// Session rows share the probe's stdout with whatever the box's login shell
// prints (a MOTD, `Last login: …`, an rc echo), so a row is kept only in the
// STATUS_FMT shape: numeric windows/attached fields and a numeric-or-empty
// activity (tmux < 2.1 has no #{window_activity} and expands it to ''). A name is an
// identity the UI targets with `-t '=name'`, so it is never rewritten: one
// carrying control or bidi characters, or longer than SESSION_NAME_MAX, drops
// instead. The row count is capped like list-windows' `head -n 200`.
export const SESSION_NAME_MAX = 256;
export const SESSION_ROWS_MAX = 200;
const UNSAFE_NAME_RE = /[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/;
const DIGITS_RE = /^\d+$/;
// A window or pane index: tmux counts them from 0 or 1 upward, so six digits is
// far beyond any real box and well inside every client's integer type.
const INDEX_RE = /^\d{1,6}$/;
// The session-row name rules, shared by every place a session name is read from
// box output (session rows, pane rows, markers).
function sessionNameOk(name) {
  return !!name && name.length <= SESSION_NAME_MAX && !UNSAFE_NAME_RE.test(name);
}

export function parseTmuxSessions(stdout) {
  const out = [];
  for (const line of String(stdout).split(/\r?\n/)) {
    if (out.length >= SESSION_ROWS_MAX) break;
    // Whole-line match on the sentinel for the same reason noTmux() uses one: a
    // session may legitimately be NAMED `__NO_TMUX__`, and a substring test would
    // silently drop its row.
    if (!line.trim() || line.trim() === '__NO_TMUX__' || line.startsWith('__META__') || line.startsWith('__AGENT__') || line.startsWith('__WIN__') || line.startsWith('__PANE__')) continue;
    const [name, windows, attached, activity, paneCmd] = line.split(':');
    if (!sessionNameOk(name)) continue;
    if (!DIGITS_RE.test(windows || '') || !DIGITS_RE.test(attached || '') || !/^\d*$/.test(activity ?? '')) continue;
    out.push({ name, windows: Number(windows), attached: Number(attached) > 0, activity: Number(activity), paneCmd: cleanWindowName(paneCmd || '') });
  }
  return out;
}

// Pull `__PANE__ <session>:<window id>:<pane id>:<index>:<active>:<zoomed>:<cmd>`
// lines into flat rows. Every field is allowlisted, and a row that fails drops
// alone (parseTmuxWindows' posture): the session by the session-row name rules,
// the ids by WINDOW_ID_RE and PANE_ID_RE, the index by INDEX_RE, both flags
// as exactly 0 or 1. The command is last because it may hold colons, and is
// cleaned like a window name. `complete` says whether the listing can be taken
// as every pane on the box: false with no rows and at the row cap, where `head`
// has cut it off. Rows are counted before validation, since the cap is on what
// the box sent.
export function parseTmuxPanes(stdout) {
  const panes = [];
  let rows = 0;
  for (const line of String(stdout).split(/\r?\n/)) {
    if (!line.startsWith('__PANE__ ')) continue;
    rows += 1;
    const parts = line.slice('__PANE__ '.length).split(':');
    if (parts.length < 7) continue;
    const [session, windowId, pane, indexRaw, activeRaw, zoomedRaw] = parts;
    if (!sessionNameOk(session)) continue;
    if (!WINDOW_ID_RE.test(windowId) || !PANE_ID_RE.test(pane)) continue;
    if (!INDEX_RE.test(indexRaw)) continue;
    if ((activeRaw !== '0' && activeRaw !== '1') || (zoomedRaw !== '0' && zoomedRaw !== '1')) continue;
    panes.push({
      session, windowId, pane, index: Number(indexRaw),
      active: activeRaw === '1', zoomed: zoomedRaw === '1',
      cmd: cleanWindowName(parts.slice(6).join(':')),
    });
  }
  return { panes, complete: rows > 0 && rows < PANE_ROWS_MAX };
}

// The tmux half of a probe result, shared by the sweep's probe and checkAgents:
// whether tmux is there, its sessions (with their windows nested) and its panes.
// No session rows and no pane rows is a box with nothing running: an empty
// listing. Pane rows with no session rows contradict each other (a session row
// that failed its shape check, a listing torn between the calls), so `panes` is
// left out, the "could not be read" shape, and nothing is judged from it.
// Otherwise `panes` is present only when the listing is complete, and its
// absence means the panes could not be read this time.
const hasPaneRows = (stdout) => String(stdout).split(/\r?\n/).some((l) => l.startsWith('__PANE__ '));
function tmuxState(stdout) {
  if (noTmux(stdout)) return { tmux: false, sessions: [], panes: [] };
  const sessions = attachWindows(parseTmuxSessions(stdout), parseTmuxWindows(stdout));
  if (!sessions.length) return hasPaneRows(stdout) ? { tmux: true, sessions } : { tmux: true, sessions, panes: [] };
  const { panes, complete } = parseTmuxPanes(stdout);
  return complete ? { tmux: true, sessions, panes } : { tmux: true, sessions };
}

// ssh's stderr on a failed probe: sshd banners and login-shell noise come
// first, ssh's own reason last, so the tail is kept. Newlines survive (the UI
// shows this in a title); other controls and bidi overrides do not. The
// host-key/auth classifiers run on the raw text before this cap.
export const STATUS_ERROR_MAX = 1024;
function cleanStatusError(err) {
  const s = String(err).replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f‪-‮⁦-⁩]/g, '').trim();
  return s.length > STATUS_ERROR_MAX ? `…${s.slice(-STATUS_ERROR_MAX)}` : s;
}

export function createStatusChecker({
  run, hostKeyPolicy = 'accept-new', sshConfigFile, knownHostsFile, controlDir, controlPersist, reapStaleMaster,
  hasLiveSession, masterAlive, sessionHasOutput, now = () => Date.now(),
}) {
  const remote = PROBE_REMOTE;
  // Failure backoff shape: each consecutive failure adds STEP_SEC to the probe
  // interval, up to the CAP_SEC pause floor.
  const STEP_SEC = 30;
  const CAP_SEC = 300;
  const capCount = Math.ceil(CAP_SEC / STEP_SEC);
  const backoff = new Map(); // key -> { fails, nextProbeAt, paused, last }
  // key -> the failed verdict of the box's last real probe, until a probe
  // reaches it. Kept apart from `backoff` because the two are reset for
  // different reasons: backoff is a probing schedule, and "re-check promptly"
  // (resetBackoff from /term) must not also forget what the last check found.
  const lastFailure = new Map();
  const inflight = new Map(); // key -> Promise<status> for a probe already running
  const sessInflight = new Map(); // key -> Promise for an in-flight listSessions() fetch
  const cpuPrev = new Map(); // key -> { usageUsec, atMs } last cgroup CPU sample
  const keyFor = (box) => box.id || box.host;

  // Turn the cumulative cgroup CPU counter into a true utilization percent by
  // diffing it against the previous poll's sample: Δcpu-time ÷ Δwall-time ÷ cores.
  // This is what Proxmox shows per container; raw load average is not (in an LXC
  // it reflects the whole host). First sample yields nothing (no rate yet); a
  // counter that went backwards (container restart) is skipped. Mutates `metrics`.
  function deriveCpuPct(box, metrics) {
    if (!metrics || metrics.cpuUsageUsec == null) return;
    const key = keyFor(box);
    const nowMs = now();
    const prev = cpuPrev.get(key);
    cpuPrev.set(key, { usageUsec: metrics.cpuUsageUsec, atMs: nowMs });
    if (!prev) return;
    const dUsageUsec = metrics.cpuUsageUsec - prev.usageUsec;
    const dWallMs = nowMs - prev.atMs;
    if (dUsageUsec < 0 || dWallMs <= 0 || !metrics.cpus) return;
    // dUsageUsec/1000 = ms of CPU time; / dWallMs = fraction of one core; / cpus = of allocation.
    metrics.cpuPct = Math.max(0, Math.round((dUsageUsec / 1000 / dWallMs) * 100 / metrics.cpus));
  }

  // One real SSH probe (the former checkBox body). Always resolves to a status
  // object and never throws — an unsafe box or thrown error becomes unreachable.
  async function probe(box) {
    try {
      const argv = buildProbeArgv(box, remote, { hostKeyPolicy, sshConfigFile, knownHostsFile, controlDir, controlPersist });
      const res = await run(argv);
      // A leftover socket disables multiplexing; reap it so the next connect
      // re-establishes a clean master (regardless of this probe's outcome).
      if (reapStaleMaster && muxStale(res.stderr || '')) {
        try { await reapStaleMaster(box); } catch {}
      }
      if (res.code !== 0 && !String(res.stdout).trim()) {
        const err = String(res.stderr || '').trim();
        const shown = cleanStatusError(err);
        if (HOSTKEY_CHANGE_RE.test(err)) {
          return { reachable: false, hostKeyChanged: true, error: shown || 'host key changed' };
        }
        if (AUTH_FAIL_RE.test(err)) {
          return { reachable: false, needsAuth: true, error: shown || 'authentication required' };
        }
        return { reachable: false, error: shown || 'unreachable' };
      }
      const metrics = parseMeta(res.stdout);
      deriveCpuPct(box, metrics);
      const paneMarks = parsePaneMarks(res.stdout);
      const out = { reachable: true, ...tmuxState(res.stdout) };
      if (metrics) out.metrics = metrics;
      if (paneMarks) out.paneMarks = paneMarks;
      return out;
    } catch (e) {
      return { reachable: false, error: cleanStatusError((e && e.message) || e) || 'unreachable' };
    }
  }

  return {
    async checkBox(box) {
      const key = keyFor(box);
      // A box with a live interactive session is in use right now. The shared %C
      // master is only established after auth completes, so a socket-only liveness
      // check (no network auth, can't collide) distinguishes "authenticated &
      // connected" from "still sitting at the password prompt".
      if (hasLiveSession && hasLiveSession(box)) {
        const alive = masterAlive ? await masterAlive(box) : true;
        // No live master: mid-login or needs-auth. Don't probe — a BatchMode probe
        // racing the login is what garbles the password prompt — just report
        // needs-login (purple), never a fake green.
        if (!alive) {
          // Unless that session has printed nothing yet. ssh is silent while it
          // connects, so a silent PTY is not a login prompt, and over a box
          // whose last probe FAILED it is most likely the pane retrying a host
          // that is still down. Calling that "needs login" made such a box
          // alternate red and violet for as long as the pane was open (ten
          // seconds of violet per reconnect attempt), one health event and one
          // notification per flip. Nothing new is known, so the last verdict
          // stands, in the shape the backoff window returns it. A box with no
          // failed probe behind it keeps the old answer: its master is simply
          // not up yet.
          //
          // The verdict is read from `lastFailure`, not from the backoff entry:
          // opening /term clears the backoff (so the dot re-checks promptly),
          // which is exactly the moment this branch runs.
          const last = lastFailure.get(key);
          if (last && sessionHasOutput && !sessionHasOutput(box)) {
            const s = backoff.get(key);
            return s && s.paused ? { ...last, paused: true, nextProbeAt: s.nextProbeAt } : { ...last };
          }
          return { reachable: false, needsAuth: true };
        }
        // Master is up: a probe multiplexes over it as a separate channel without
        // disturbing the terminal (same as listSessions), so the box you're working
        // in still gets live metrics. Bypasses backoff — an in-use box is reachable.
        const result = await probe(box);
        if (result.reachable) lastFailure.delete(key); // it answered: the old failure is history
        return result;
      }
      const s = backoff.get(key);
      const t = now();
      // Inside the current backoff window: return the last-known status without
      // touching SSH, so a failing box is not re-probed on every poll.
      if (s && t < s.nextProbeAt) {
        return s.paused ? { ...s.last, paused: true, nextProbeAt: s.nextProbeAt } : { ...s.last };
      }
      // Coalesce concurrent probes of the same box into one ssh call. Each
      // dashboard tab polls /api/status independently, so without this every open
      // tab would open its own ssh handshake to the same box at the same instant —
      // a burst from one IP that rate-limiters/IPS read as an attack (and that the
      // per-box backoff can't throttle, since it's only set after a probe returns).
      let pending = inflight.get(key);
      if (!pending) {
        pending = (async () => {
          const result = await probe(box);
          if (result.reachable) {
            backoff.delete(key); // recovered: back to the normal poll cadence
            lastFailure.delete(key);
            return result;
          }
          // Failure. A needs-login box can never succeed under BatchMode and fast
          // probing only feeds host-side fail2ban, so jump straight to the 5m floor.
          const fails = result.needsAuth ? capCount : ((s?.fails ?? 0) + 1);
          const intervalSec = Math.min(STEP_SEC * fails, CAP_SEC);
          const paused = intervalSec >= CAP_SEC;
          const nextProbeAt = t + intervalSec * 1000;
          backoff.set(key, { fails, nextProbeAt, paused, last: result });
          lastFailure.set(key, result);
          return paused ? { ...result, paused: true, nextProbeAt } : result;
        })().finally(() => inflight.delete(key));
        inflight.set(key, pending);
      }
      return pending;
    },
    // On-demand fetch of a box's live tmux sessions for the Add/Edit dialog. User
    // triggered (the ⟳ button), so it ignores the poll backoff, rides the shared
    // ControlMaster, and coalesces concurrent fetches. When a terminal is open we
    // still refresh: once that session's ControlMaster is established, `tmux ls`
    // multiplexes over it as a separate channel without disturbing the terminal.
    // We skip the probe only in the narrow mid-login window — session open but the
    // master not up yet — where a BatchMode probe would race the login; then we
    // report inUse and the dialog keeps its cached pre-fill. A socket-only
    // `masterAlive` check (no network/auth) tells the two apart; if it isn't wired
    // we can't confirm the master is up, so we skip conservatively.
    async listSessions(box) {
      if (hasLiveSession && hasLiveSession(box)) {
        const alive = masterAlive ? await masterAlive(box) : false;
        if (!alive) return { reachable: true, tmux: true, inUse: true, sessions: [] };
      }
      const key = keyFor(box);
      let pending = sessInflight.get(key);
      if (!pending) {
        pending = probe(box)
          .then((result) => {
            // A user-triggered probe that reaches the box proves it is back up:
            // clear the poll backoff so the dot recovers on the next tick
            // instead of waiting out the (up to 5m) pause.
            if (result && result.reachable) { backoff.delete(key); lastFailure.delete(key); }
            return result;
          })
          .finally(() => sessInflight.delete(key));
        sessInflight.set(key, pending);
      }
      return pending;
    },
    // One light probe (AGENT_REMOTE) for a box the sweep already knows is up:
    // its sessions, windows and agent markers, or null when it cannot say.
    // Called by statusPoller.refreshAgents when the box's watch stream reports
    // a marker change. It deliberately has no say over reachability: a failure
    // returns null and leaves the backoff alone, so only the sweep ever marks a
    // box down. Same mid-login stand-down as checkBox — a BatchMode probe must
    // not race a password prompt on the shared socket. `muxRefused: true` on
    // the result means the box's shared connection is out of session slots.
    async checkAgents(box) {
      try {
        if (hasLiveSession && hasLiveSession(box)) {
          const alive = masterAlive ? await masterAlive(box) : false;
          if (!alive) return null;
        }
        const argv = buildProbeArgv(box, AGENT_REMOTE, { hostKeyPolicy, sshConfigFile, knownHostsFile, controlDir, controlPersist });
        const res = await run(argv);
        if (!res || res.code !== 0) return null;
        const out = tmuxState(res.stdout);
        const paneMarks = parsePaneMarks(res.stdout);
        if (paneMarks) out.paneMarks = paneMarks;
        // The connection had no session slot left and ssh went around it (see
        // agentWatch.js). The answer stands; the flag tells the caller to stop
        // watching this box for a while.
        if (MUX_REFUSED_RE.test(String(res.stderr || ''))) out.muxRefused = true;
        return out;
      } catch {
        return null;
      }
    },
    // Probe again at the next check instead of waiting out the window. By
    // default the last failed verdict goes too: the callers that changed
    // something about the box (new address, forgotten host key, killed
    // session, a guest just started) have made it stale. `keepVerdict` is for
    // the one caller that changed nothing, a terminal being opened: until the
    // next probe or the session itself says otherwise, the box is still what
    // the last probe found.
    resetBackoff(box, { keepVerdict = false } = {}) {
      const key = typeof box === 'string' ? box : keyFor(box);
      backoff.delete(key);
      if (!keepVerdict) lastFailure.delete(key);
    },
    // Box removed: drop its per-box state so the maps don't grow forever
    // (ids are UUIDs, so a removed box's entries could never be reused).
    forgetBox(box) {
      const key = typeof box === 'string' ? box : keyFor(box);
      backoff.delete(key);
      lastFailure.delete(key);
      cpuPrev.delete(key);
    },
  };
}
