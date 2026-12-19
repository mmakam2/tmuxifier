# Status and health

Module reference for Tmuxifier, one entry per module. Part of [docs/architecture](README.md);
the always-loaded map and the load-bearing rules are in `CLAUDE.md` / `AGENTS.md`. A living doc:
a change to a module updates its entry here in the same commit.

### Status and health

- `status.js` — per-box probes with in-flight coalescing. `OSC_SWEEP` (in `PROBE_REMOTE`) runs
  the OSC reporter's `sweep` each poll when `~/.tmuxifier-osc/reporter.py` exists, fully redirected. Reports sessions, active-pane command,
  `#{window_activity}` (the output clock — **not** `#{session_activity}`, a key-input clock), box
  clock, metrics, distro (`/etc/os-release` read with shell built-ins under the probe's bare PATH),
  agent markers, windows (`list-windows -a`, ≤200 rows, name field last) and panes (`__PANE__`
  rows in `PANE_FMT`, ≤400 rows, command last). `parseTmuxPanes` allowlists each pane row
  (`{ session, windowId, pane, index, active, zoomed, cmd }`, a bad row drops) and says whether the
  listing is `complete` (not empty, under the cap); the result carries `panes` only then.
  `parsePaneMarks` returns `paneMarks`, `{ '%N': { session, state, cause, ts } }` (null-prototype),
  one entry per pane and no fold: a five-field marker counts only while a complete listing shows
  its pane in its session off a shell (two markers for one pane: the newer that passes), and an
  absent or capped listing fails open. A session-wide marker (four fields, or the legacy three)
  applies to every agent pane of its session with no marker of its own (the entry carries `wide:
  true`, which the history reads and mail ignores), and to nothing without a complete listing.
  Pane rows with no session rows are an unknown listing (no `panes`), not an empty box. Numbers
  and names from box output drop, never rewritten: a window or pane index that is not a plain
  decimal of at most 6 digits drops its row, a marker whose ts is not a positive safe integer or
  whose session name breaks the session-row rules drops the marker. `cleanWindowName` (exported; `layoutRead.js` cleans its names with it too) strips C0, DEL and bidi controls and keeps 64 chars; `__NO_TMUX__` matches as a whole line.
  Session rows must have the `STATUS_FMT` shape (≤200; a name with controls or over 256 chars
  drops, never rewritten); a failed probe's ssh error keeps its last 1024 chars, controls stripped.
  `checkAgents` runs `AGENT_REMOTE` — the probe minus the metrics block and the OSC sweep — and
  returns sessions, windows, panes and `paneMarks` or `null`; it never touches the backoff. The marker
  directory is listed (`command ls -1 | while read`), never globbed: under a zsh login shell an
  unmatched glob aborts the whole probe line (pinned under sh, bash and zsh in `test/status.test.js`).
  A box with a live PTY and no master is never probed and reads needs-login, **unless** that PTY
  has printed nothing (`sessionHasOutput`) and the box's last real probe failed: then that verdict
  (`lastFailure`) stands, so a pane retrying a dead host does not alternate red and violet.
  `resetBackoff(box)` forgets the verdict too (the box was changed); `/term` passes
  `{ keepVerdict: true }`, because opening a pane teaches nothing and runs on every reconnect
  attempt. Pinned through the real route in `test/server.ws.integration.test.js`.
- `agentKind.js` — `agentKindOf(paneCmd)`: which agent a pane runs, by its foreground command
  (`claude`|`opencode`|`codex`|`pi`|`agy`|`null`). The one definition the parser, the history, the
  mail hub and the worker rules share; its patterns are kept identical to the OpenCode plugin's
  pane check and (pinned by a test) to the OSC reporter's `OSC_AGENTS`.
- `statusPoller.js` — the single server-side poll loop (`statusPollMs`) behind `/api/status`, so
  SSH volume is independent of open tabs; `probeOne` for on-demand refresh; `refreshUntil(boxId)`, after a lifecycle
  action brings a guest up, runs `probeOne` every 5 s, the box's failure backoff reset before
  each, until the box is reachable or 180 s pass (one loop per box). The ordering rule's
  `settle` keeps `sessions`, `panes` and `paneMarks` together. Folds the Host Shell into history
  as `__local__` without putting it in the snapshot, narrowed (`ownOnly`) to the `local`
  session's sessions, panes and marks. `refreshAgents(boxId)` is the
  real-time path: one light probe patched into the snapshot and recorded with
  `history.recordAgents` (the Host Shell re-samples locally). `onCycle(boxes, snapshot)` runs
  after every sweep; `onAgents(boxId)` after every applied `refreshAgents` result (agent mail's
  delivery re-check; never for the Host Shell). `listingSeq(boxId)` counts a box's status reads
  applied under the ordering rule: the worker starter's only evidence that a listing was read
  after one of its starts.
- `agentWatch.js` — real-time agent state, box → server. `createAgentWatch` keeps one resident ssh
  stream per reachable box over the ControlMaster, running `WATCH_REMOTE`: a POSIX `sh` loop
  (inline remote command, nothing installed, no setup rerun) that reads the same marker files
  with the same 200-byte cap as the probe, plus one `tmux list-panes -a` line set per tick (pane
  id, window active, pane active, window zoomed: a window switch writes no marker), prints `c` when
  either changes and `h` every 20 s. Nothing of the listing is printed; no tmux or a failing call
  reads as an empty listing, and a wedged tmux server holds the loop (no beat, so the stream is
  dropped as hung after `staleMs`). The beat is what ends an orphan (no PTY, so no hangup — the loop dies on a failed write)
  and what proves the stream is not hung; `[ -f ]` keeps a FIFO from blocking it forever. A `c`
  calls `refreshAgents`, one at a time and at most once a second per box, with a rerun for a
  change that lands mid-probe. Streams start and stop only in `sync()`, called from `onCycle`;
  one that dies young backs off (30 s doubling to 30 min). The stream costs one of sshd's
  `MaxSessions` slots per box; when ssh reports `Session open refused by peer` (on the stream's
  stderr, or from the light probe via `yield`) the stream is dropped and held 5 min rather than
  left on the private connection ssh silently falls back to. `createLocalMarkWatch` is the Host
  Shell's `fs.watch` on `~/.tmuxifier-agent`, serialised, holding a directory fd so a
  removed-and-recreated directory is noticed. `TMUXIFIER_AGENT_WATCH=off` removes both. Its
  limit under the sandboxed unit: there the directory is a read-only bind made at service start,
  so one deleted and recreated outside stays invisible (the server keeps reading the old, empty
  one) until a restart, and nothing inside can detect it (measured). The hook only `mkdir -p`s it,
  so only an operator's own `rm -r` does this; `docs/DEPLOY.md` and `docs/terminal.md` say so.
- `liveHub.js` — real-time, server → browser: the `/live` clients (≤32), pinged every 25 s,
  closed for renewal after 15 min so a stream is re-authenticated. `publish(boxId)` sends
  `{"box":id}`. A WebSocket, not SSE: an EventSource would hold one of the six HTTP/1.1
  connections per origin for every open tab. `index.js` publishes on `history.onEvent` and
  `history.onChange`, deduped per event-loop turn.
- `healthHistory.js` / `healthEventsStore.js` — rolling samples per box and edge-triggered events
  (down/up/needs-auth/key-changed/threshold/threshold-clear/agent-blocked/agent-input/agent-done) in `data/health-events.json`.
  `recordAgents(box, status)` is the between-sweeps update: it rewrites the box's latest sample
  in place (no new point, metrics and time kept) and runs only `agentEdges`, never the metric
  thresholds (cpu needs two consecutive *sweep* samples). Its edge baseline is bridged across a
  marker gap: an exiting agent removes its marker while still in the foreground, which is what
  triggers the probe, so a pane that had a state keeps it in the baseline (not in the sample)
  or the exit would never raise `agent-done`. A pane whose state last came from its own marker
  never takes one from a session-wide (`wide`) mark, on the sweep or the real-time path: the
  history remembers it per box and pane while the pane stays in the baseline (`ownMarked`, in
  memory), and a read offering such a pane only a session-wide mark is that same gap (an exiting
  agent beside a writer of its session that has not been re-pushed would otherwise read that
  writer's state). `onChange(cb)` fires when a box's agent
  map changes, event or not, and when its `panes` map does. `markSeen(boxId, pane, ts)` turns that pane `idle` in the latest
  sample immediately. Samples carry `agents` keyed by tmux pane id, only for panes whose command
  `agentKindOf` names (`claude`|`opencode`|`codex`|`pi`|`agy`), and only with a complete pane
  listing (no `agents` key otherwise, so the edges neither run nor replace their baseline). An
  entry is `{ session, windowId, windowIndex, windowName, paneIndex, agent, state?, cause?, ts?,
  visible, focused, attached }`: `visible` = its window is the session's current one and no zoom
  hides it, `focused` = also the window's active pane, `attached` = its session has a client; on
  screen (`onScreenPanes`) = `visible && attached`. Beside `agents`, and present exactly when it
  is, a sample carries `panes`: every other placed pane, the ones that run no agent, keyed the
  same way, each `{ session, windowId, windowIndex, windowName, paneIndex, cmd, visible, focused,
  attached }` with `cmd` the foreground command the listing reported. A pane is in one of the two
  maps, never both. `panes` is for clients only (the sidebar lists a box's every pane, and a row
  name counts every pane): no edge, event or watermark reads it, the light probe refreshes it with
  the agent fields, and only the newest sample of a series keeps it, since the series is served
  whole. A pane is placed through its window row, and
  a grouped session's pane once, under the session its marker names, else the first listing it.
  The Host Shell is the `__local__` box/series id; displayed states are `working`, `blocked`, `done` (finished, not yet seen), `idle`.
  The seen watermark (`POST /api/boxes/:id/agent-seen` → `history.markSeen`, persisted through
  `agentSeenStore.js`) turns `done` into `idle`. `agentEdges` runs per pane: `agent-blocked` =
  "needs you: <cause>", `agent-input` = finished a turn (`done`), `agent-done` = the pane had a
  state and is gone or no longer runs an agent; blocked/input are suppressed only while that pane is on
  screen (an agent in a background window notifies), agent-done when it was on screen at either
  end, and a pane's first appearance never notifies. An agent pane listed without its window row
  is neither shown nor an exit: its baseline entry is carried. Events carry `session`, `pane`,
  `windowId`, `window` (`<index>:<name>`) and `paneIndex` when that window held more than one
  agent. Agent state is marker-only (the Claude hook, the OpenCode plugin or the OSC reporter).
  `onEvent(cb)` is the push seam
  (`fcmPush.js`; `agent-blocked` pushes as "Claude needs you" / "OpenCode needs you"); browsers poll
  `GET /api/health/events`.
