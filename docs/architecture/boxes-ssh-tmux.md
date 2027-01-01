# Boxes, SSH, tmux and terminals

Module reference for Tmuxifier, one entry per module. Part of [docs/architecture](README.md);
the always-loaded map and the load-bearing rules are in `CLAUDE.md` / `AGENTS.md`. A living doc:
a change to a module updates its entry here in the same commit.

### Boxes, SSH, tmux, terminals

- `store.js` — `data/boxes.json` CRUD, normalization, versioned export/import (import re-mints ids,
  drops unsafe entries). `uniquenessConflict(candidate, ignoreId?)` is the advisory pre-check;
  `addBox` stays the authority. A Proxmox link with no `kind` reads as `'lxc'` in `readAll()`.
  `readdressBox` writes host + NetBox id together.
- `sshCommand.js` — ssh argv builders; **every box field passes `assertBoxSafe` and is never
  shell-interpolated unquoted** (the command-injection surface). ControlMaster args,
  `SESSION_NAME_RE`, `WINDOW_ID_RE`, `PANE_ID_RE` (`/^%\d{1,9}$/`), `sanitizeSession`.
  `terminalOwnsSession(configured, name)` says which sessions an attach may create (the configured
  one and `<configured>-N` from 2, the names `duplicateSession.ts` mints, pinned equal by test);
  for any other, `buildAttachArgv`'s `attachOnly` builds `has-session -t '=name' || exit 94`, then
  `attach-session`, under `sh -c`, the name validated, never rewritten. `buildControlForwardArgv`/`buildControlCancelArgv` (agent
  mail's `-O forward|cancel -R <box path>:<local path>`) re-check both paths, the box one built
  from a box-reported `$HOME`, right before they become one argv element. With
  `opts.knownHostsFile` (the sandboxed server's own `data/known_hosts`; `~/.ssh` is read-only
  there) the three connecting builders, attach, probe/setup and provision, add
  `-o UserKnownHostsFile=<file>` and `-o UpdateHostKeys=yes` after `StrictHostKeyChecking`
  (`hostKeyArgs`); without it the argv is what it always was. The path is validated
  (`KNOWN_HOSTS_PATH_RE`), never escaped: ssh splits that value on blanks and expands `%`, `~`
  and `${VAR}`. `UpdateHostKeys` is named because ssh turns its default off once it is given a
  file, and a box would then be pinned on one key instead of all it proves. A `ProxyJump` hop
  never sees either option (ssh starts it with only `-l`, `-F`, `-v` and the port), so a hop is
  checked against `~/.ssh/known_hosts` as before. Every site that builds a connecting argv must
  pass the option on: `test/knownHostsWiring.test.js` reads every `src/server` module for calls
  of the four builders (an options object handed on whole has to be added to its short list)
  and refuses an `ssh` started anywhere but `sshRun.js` and `sessions.js`. Measured facts
  K1-K5 are in `docs/superpowers/specs/2026-12-04-readonly-ssh-dir-design.md`.
- `sshRun.js` — one-shot ssh, `sshStream` (streaming; `timeout: 0` = resident, no kill timer),
  `sshRunStdin`, `sshPipe`.
- `boxActions.js` — per-box ops over the ControlMaster: tmux/framework/tool install
  (`TOOL_IDS`/`resolveTools`, mirrored by `provisionTools.ts` and the MCP `SETUP_TOOLS` enum,
  pinned by tests; the Oh My Tmux step also clamps the mouse off and adds `TMUX_CLIPBOARD_LINE`,
  `set -s set-clipboard on`, to `.tmux.conf.local` unless the file has a `set-clipboard` line of
  the operator's own: a default, written to the config only, never to a running server; pinned
  against a real tmux by `test/tmuxClipboardDefault.integration.test.js`), `execCommand` for Fleet, master liveness/stale-socket reaping, and the
  exact-target remotes (`buildEnsureSessionRemote`, `buildSelectWindowRemote`,
  `buildSelectPaneRemote`, `buildKillSessionRemote`/`buildKillWindowRemote`; the layout manager's
  three are under Layouts below). `buildKillTmuxRemote` is the separate
  best-effort teardown for box removal and the box-level Reconnect (sanitizes, `|| true`) — don't widen it.
  Every catalog tool is install-if-missing: a copy already on the box is never upgraded, even a
  Node older than the pin (only the `upgrade` tool upgrades). The `node` tool installs NodeSource
  `NODE_MAJOR` (26) on apt/dnf/yum, on apt removing distro `npm`/`libnode-dev` first, then moves npm to
  its newest release (`--engine-strict`, best-effort). The `opencode` tool runs the native v2
  installer with `--no-modify-path` (binary in `~/.opencode/bin`); the PATH line is ours, one
  tagged line per rc file via `binPathBlock` (`# tmuxifier-opencode-bin`, beside claude/agy's
  `# tmuxifier-local-bin`). The `pi` tool is an npm global like `codex`
  (`@earendil-works/pi-coding-agent`), installed with `--engine-strict` so npm, not a copied
  version number, refuses a box whose existing Node is older than pi needs (the job fails with a
  line saying so). `TOOL_IMPLIES` is one level deep: a tool that needs node names curl too.
  `buildFrameworkUpdateClamps` disables shell-framework self-updaters on **every** setup, each
  guarded by evidence the framework is present (the oh-my-zsh guard's `^` anchor is load-bearing:
  stock `.zshrc` contains the commented template line).
- `sessions.js` — PTY lifecycle. PTYs are keyed per viewer; callers act on **groups**
  (`entry.group` = box id, `closeGroup(group, kind?)`). `safeClientId` falls back to `shared`.
  `maxViewersPerBox` (8) with grace-window slot reclamation. Refcounted listeners + `graceSeconds`
  keep a dropped PTY for reconnects. Reattach replays the last 64KB prefixed with the tracked
  DEC private modes (mouse, DECCKM, focus events, alt screen, bracketed paste, light/dark reports — in last-set order) and
  `REPLAY_CLEAR` (SGR reset + clear) — don't rely on the size nudge to clean the screen or
  re-announce modes: over ssh it usually collapses to no resize at all.
  `hasOutputForBox(boxId)` says whether any live PTY of a box has printed: ssh is silent while it
  connects, so a PTY with no output is no evidence of a login prompt (the status checker's question).
  `openLocal` takes `attachOnly` (`user-manager`): it runs `attach-session -t '=local'` and never
  `new-session -A`, because a session made inside the sandbox would be a confined shell that looks
  normal.
- `phoneZoom.js` — a split pane on a phone: while a sized viewer shows a session, the pane in
  front of its current window is zoomed (a split pane gets only its share of a phone-sized
  window), and the zoom is undone when the viewer's client exits. Pure `planZoom` + the stateful
  `createPhoneZoom({ zoom, unzoom })`, in memory only (a restart leaves a pane zoomed). The three
  rules in its header are the contract: only a zoom it made is undone; a pane someone unzooms is
  theirs until another pane comes to the front; one window per viewer. `boxActions`'
  `buildZoomPaneRemote`/`buildUnzoomWindowRemote` never toggle blind: `resize-pane -Z` runs only
  behind a strict resolve and a flag check, and the `__ZOOMED__`/`__UNZOOMED__` line is the only
  licence to claim or undo. Tests: `test/phoneZoom.test.js`, `test/phoneZoom.integration.test.js`
  (a real private tmux), `test/paneRoutes.test.js`.
- `localShellActions.js` — the optional Host Shell (`localShell` = `none`/`omz`/`omb`).
  `installAgentHooks()`/`installVoiceLink()` reuse the box pushers over a local `/bin/sh`
  transport, triggered only by `claudeHooks === true` on `PATCH /api/local-shell`;
  `installOpencodePlugin()` likewise, only on `opencodePlugin === true`. `installOscReporter()`
  (the OSC reporter, in [setup-and-agent-stacks.md](setup-and-agent-stacks.md)) rides the same `claudeHooks === true` knob. `selectWindow({ windowId,
  paneId? })` runs the box route's select (pane form included) against `=local` only.
  `readLayout()`, `newWindow({ index })` and `restoreSplits({ windowId, add, panes, layout })`
  run the layout scripts of `boxActions.js` (see Layouts below) over the same `/bin/sh` against
  `localSession` only: no method takes a session, so none can name another, and none creates
  this one. `readLayout()` resolves `{ ok: true, stdout }` (the script's raw output, for
  `layoutRead.js` to parse; timeout 8000 ms) and the other two `{ ok: true }` (timeout 15000 ms). A
  script that fails resolves `{ ok: false, error }`: its trimmed stderr, or its stdout when
  stderr is empty, at most 300 characters, else `failed to read layout`, `failed to create
  window` or `failed to restore splits` (a restore whose pane count came out wrong ends with
  nothing on stderr). tmux echoes an arrangement it refuses (`invalid layout: <string>`), so
  `restoreSplits`'s `error` can carry part of the string, and the caller that sends it to a
  browser (`layoutActions.js`, under Layouts) replaces it. An argument the builders refuse
  rejects before anything runs. Two kinds of transport: the actions that need only the tmux
  socket (`paneSnapshot`, `selectWindow` and the three layout actions) are direct children of the
  server, while everything that writes the service user's home (`ensureReady`, the hook,
  voice-link, OpenCode-plugin and OSC-reporter installers, the audio writer) goes through
  `homeRun`/`homeRunStdin`/`homePipe`, which default to the direct ones and are the host runner's
  in `user-manager`. `leaveResident: true` marks the voice-link installer and `openAudioSink`.
- `localShellStore.js` — `data/local-shell.json`, the one place `PATCH /api/local-shell` saves the
  framework choice (never `config.json`: the repo folder can be read-only). Synchronous, over
  `jsonFile.js`'s sync helpers; a value outside the three is refused on write and reads as `null`.
  `index.js` sets `config.localShell = initialShell(store, config.localShell)` at boot, so a
  `localShell` still in `config.json` is the fallback until the first save. Test:
  `test/localShellStore.test.js`.
- `localTmuxScope.js` — creates the `=local` session so a service restart
  (`KillMode=control-group`) doesn't kill the Host Shell's tmux. Two modes (`config.hostRunner`).
  `direct`: under `systemd-run --scope`, falling back without `systemd-run`. `user-manager`:
  through the host runner (`Type=forking`), never falling back. There, whether the server can SEE
  the session is judged AFTER the start, by a second `has-session`, never by looking for the tmux
  socket directory first: the unit's private `/tmp` always holds a `tmux-<uid>` directory made by
  the server's own tmux calls, so a pre-check can never fire. Verdicts: visible before the
  start is `{ created: false }` (adopted as found: the server cannot tell who started the tmux
  server under it, so one started from a `NoNewPrivs` context, as the e2e suite run as the
  service user does, gives a Host Shell where `sudo` is refused; `docs/DEPLOY.md` has the limit
  and the fix); runner unreachable is `HOST_RUNNER_DOWN`; visible after a
  successful start is `{ created: true }`; visible after a rejected start is `{ created: false }`
  with no error (another viewer won); started but still invisible is
  `HOST_SHELL_SOCKET_DIR_MISSING` (its shell exited at once, or the socket directory is not
  bound: the server cannot tell which); failed and still invisible is `HOST_SHELL_START_FAILED`.
  The last two send the reader to `docs/DEPLOY.md`, "Install the service" (the tmpfiles entry),
  so that heading must stay. In `user-manager` mode each `has-session` carries a 5 s timeout, so a
  hung tmux cannot hold the shared flight; `direct` mode's call is unchanged.
- `localAgent.js` — Host Shell stand-in for the status probe, shaped like a box probe and parsed
  by `status.js`'s own allowlisting parsers; it lists sessions, windows (≤200 rows, without which
  no pane could be placed) and panes. `LOCAL_BOX_ID` is declared here to keep node-pty
  out of the poller's import chain. `NO_SERVER_RE` reads only "no server running" or a socket
  that does not exist as an empty listing; any other tmux error (refused, permission denied) is
  "listing unknown", never "every session ended"; pane rows with no session rows leave `panes`
  out, as the box probe does. The OSC-reporter check is injectable (`hasReporter`, may be async):
  the sandboxed server cannot see the service user's home, so it sweeps through the host runner
  (throttled to once per 30 s by `hostWiringFor` in `hostRunner.js`) and `SWEEP_SCRIPT` does
  nothing when no reporter is installed.
- `uploads.js` — paste/drag-drop uploads: filename allowlist, remote
  `~/.tmuxifier-uploads/` writer (24h self-prune). Route `POST /api/upload`
  (`TMUXIFIER_UPLOAD_MAX_MB`); it and `POST /api/voice` take `?session=` (the pane's own session —
  duplicate panes attach their own), validated, defaulting to the configured one.
- `tmuxInject.js` — pane-aware path injection: `#{pane_current_command}` first (idle shell,
  `claude*` or `codex*`), screen heuristics as fallback; types via `send-keys -l`, never auto-Enter; busy
  panes get a `display-message`. Exports `NAMED_KEYS`, `sanitizeSendText`, `classifyPaneState`.
  `buildPaneSnapshotRemote` captures the session's active pane, or one pane by its exact
  `'=<session>:<@id>.<%N>'` target, and reports the captured `#{pane_id}`.
- `knownHosts.js` — best-effort `ssh-keygen -R`; called only on verified deprovision, a fresh
  provisioned IP no other box has, readdress (new address + released old IP literal), or explicit
  `POST /api/boxes/:id/forget-hostkey`. `createKnownHosts({ file })` adds `-f <file>`
  (`config.knownHostsFile`); without one it is the default `~/.ssh/known_hosts`.
- `knownHostsSeed.js` — `seedKnownHosts({ file, home })`, called by `index.js` before anything
  can run ssh: when `file` is set and absent, copies `~/.ssh/known_hosts` to it once (temp,
  fsync, rename, `0600`), never overwrites, never changes the source, and copies no other file
  (pins kept in an operator's own `UserKnownHostsFile` are the operator's to move). A failed copy throws and the
  server exits 1 with that one line: carrying on would let ssh create the file and re-trust
  every box with nobody told. Test: `test/knownHostsSeed.test.js`; the real ssh, sshd and
  `ssh-keygen` are in `test/knownHostsFile.integration.test.js`.
- `boxRemoval.js` — shared cleanup for removal and verified deprovision. `onRemoved(box)` (best-effort,
  awaited) drops every device's view of the box, the box's worker settings (messaging on or off), its
  GitHub repo list and tokens (the revokes are not waited for: `github-access.md`), its
  agent-mail policy, and closes its threads.

### Layouts

- `tmuxLayout.js` — the one rule for a tmux window arrangement string (`#{window_layout}`) and the
  parser that turns an accepted one into a shape a browser can draw. A string read off a box is
  untrusted and ends up quoted into a shell command, so whatever stores one, reads one back or
  quotes one passes it through here first. The rule: at most `LAYOUT_MAX_LEN` (1024) characters,
  `LAYOUT_RE` (four hex digits, then `WxH,X,Y` and only digits, `x`, `,`, `{}` and `[]`), a
  recursive-descent parse that consumes the whole string with balanced brackets, a cell count equal
  to the pane count, and at most `LAYOUT_MAX_PANES` (32) panes. `parseWindowLayout(layout, panes)`
  returns `true` (one pane) or `{ dir: 'row' | 'column', sizes, children }`, each size a child's
  share of the split to four decimals, and `null` for anything else; `isWindowLayout` is its
  yes/no. Pure, never throws. It checks characters, grammar and cell count only: geometry and pane
  ids are tmux's to judge when a string is applied. Test: `test/tmuxLayout.test.js`.
- `stageTree.js` — the server's copy of the web client's stage split-tree validator
  (`stageLayout.ts`'s `sanitize`/`normalize`), because server `.js` cannot import web `.ts`. A tree
  is a slot key or `{ orientation, children, ratios }` in the client's canonical form (a split has
  two or more children, a child split never shares its parent's orientation, ratios parallel the
  children, sum to 1 and are rounded to four decimals; an unusable ratio list becomes an even
  split). On top of it every leaf must be one of `LAYOUT_SLOTS` (`p1`..`p4`) and none may repeat.
  `sanitizeStageTree(node, slots?)` returns the normalized tree or `null` and never throws;
  `leavesOf(tree)` lists the slot keys depth first. Test: `test/stageTree.test.js` runs the same
  trees through this copy and the client's and compares the results and `MIN_RATIO`.
- `layoutStore.js` — `data/layouts.json`, the saved stage layouts (`createLayoutStore({ dataDir })`:
  `listLayouts`, `getLayout`, `precheck`, `addLayout`, `updateLayout`, `removeLayout`). A record is
  `{ id: 'ly-<uuid>', name, createdAt, updatedAt, root, focused, panes }`: `root` is a stage tree,
  and each of its leaves has `{ box, boxName, session, window, splits }`: the box id, the box's
  name at capture (at most 80 characters), the session, `window` as `null` or `{ index: 0..999999,
  name }` (name at most 64 characters), and `splits` as `null` or `{ panes, layout }` with the
  arrangement string of that window (forced to `null` without a window). One private validator,
  `cleanRecord`, runs on every write and every read: a record that is not a layout is left out of
  what the store returns (and the next write of the file drops it from the file), a tree, session
  name or box id that fails its rule is refused and never repaired, and a pane whose arrangement
  fails `tmuxLayout.js`'s rule keeps the pane and reads as `splits: null`. `box` only has to look
  like an id (`/^[A-Za-z0-9_-]{1,128}$/`): whether the box exists is the caller's to check. Limits:
  50 layouts (`MAX_LAYOUTS`); a name of 1 to 48 characters after trimming, no control, bidi-override
  or isolate characters, unique with case ignored. `precheck({ name, exceptId, adding })` makes
  those checks in order (present, length, characters, clash, then the cap when `adding`) and returns
  the trimmed name, and `addLayout` and `updateLayout` make them again inside the queue. An
  `updateLayout` that would change nothing (no `stage`, and no name or the stored one) returns the
  record as it is and writes nothing, so its `updatedAt` stays. `isStamp` (exported, and what
  `layoutActions.js` tests a create's stamp with) takes only a string that `toISOString` would
  write, exactly; a record whose `createdAt` or `updatedAt` is not one is not a layout. Every
  failure is an `Error` with a `status`: 400 `layout name is required`, `layout name must be at most
  48 characters`, `layout name has characters that cannot be used`, `invalid layout`; 409 `a layout
  named "<name>" already exists`, `at most 50 layouts`; 404 `layout not found`. `normalizeStage` is
  the validator for what a browser sends (tree, focused slot, and a box and session for each leaf,
  exactly one entry per leaf; a `focused` that is not a leaf becomes the first), and
  `publicLayout(record)` is the only form that goes out: each pane's `splits` becomes `{ panes,
  shape }` and the arrangement string is never in it. Written `0o600`, mutations through one promise
  queue. Test: `test/layoutStore.test.js`.
- The layout scripts in `boxActions.js`: `buildReadLayoutRemote`, `buildNewWindowRemote` and
  `buildRestoreSplitsRemote` are the only place a saved layout reaches a shell. Each checks every
  argument again (type and regex, `throw new Error('invalid …')`, nothing rewritten) and builds
  an exact target: `=<session>` for the read, `=<session>:<number>` for a window that does not
  exist yet, `=<session>:@<id>` for one that does. They open with `tmuxBinPreamble()`, so `set -eu`
  ends a script at its first failing command with that command's own status. The facts they rest
  on were measured on tmux 3.6 (`docs/superpowers/specs/2026-12-18-layout-manager-design.md`,
  "Measured on tmux 3.6").
  - `buildReadLayoutRemote(sessions)` — 1 to 4 session names, each `SESSION_NAME_RE`. Read-only:
    `list-windows -t '=<session>' -F '__LAY__ <LAYOUT_ROW_FMT>'` for each, then
    `echo LAYOUT_READ_DONE` (`__LAY_DONE__`). The row is
    `#{session_name}:#{window_index}:#{window_id}:#{window_active}:#{window_panes}:#{window_layout}:#{window_name}`
    (`window_layout`, not `window_visible_layout`: a zoomed window still reads whole). Each
    listing ends in `|| true`, the one swallowed failure of the three, because a session that is
    not there must not end the script before its marker.
  - `buildNewWindowRemote(session, index)` — `index` an integer 0 to 999999.
    `new-window -t '=<session>:<index>'` with no `-d`, so the new window goes in front. A number
    in use fails (`index N in use`, exit 1) and nothing is overwritten; a name that only prefixes
    a session is "can't find session".
  - `buildRestoreSplitsRemote(session, windowId, { add, panes, layout })` — `windowId` is
    `WINDOW_ID_RE`, `add` an integer 1 to 31 and below `panes`, `panes` an integer 2 to 32, and
    `isWindowLayout(layout, panes)` must hold (the string is checked again immediately before it
    is single-quoted). The script writes out, `add` times, `split-window -d -t
    '=<session>:@<id>'` (a plain shell, focus unchanged, a zoomed window unzoomed) and
    `select-layout … tiled` (the next split needs room, and an 80x24 window has none left after a
    few halvings of one pane). Then it counts the window's panes on the box
    (`[ "$(… display-message -p -t '=<session>:@<id>' '#{window_panes}')" = <panes> ]`) and only
    then applies the saved string with `select-layout`. No loop, no `|| true`: a split that fails
    must never reach that last line, and neither must a window that is short of `panes` for
    another reason (`add` comes from an earlier read: a pane closed since, or a new pane's shell
    exited at once), because tmux applies a string to a window with fewer panes than it has
    cells, drops the extra cells and exits 0, and the route would report success. The saved
    string is scaled to the size a client, or a manual size, holds; a window nothing holds is
    resized to the string's size until the next client attaches.
  Tests: `test/layoutBuilders.test.js` (argument rules, script text) and
  `test/layoutTmux.integration.test.js` (a real private tmux server: the read, a window name with
  a newline, a number taken, a name that only starts one session, panes restored in 80x24, at a
  manual window size and in a window nothing holds, a restore that stops at the split that
  failed, a restore that ends short of the saved count). The Host Shell runs the same three
  scripts through `localShellActions.js` (`readLayout`, `newWindow`, `restoreSplits`; its entry
  above), with the session fixed to `localSession`; test: `test/localShellActions.test.js`.
- `layoutRead.js` — the parser of the read's answer. `parseLayoutRows(stdout)` returns
  `{ done, rows }`; `done` is true when the marker line arrived (without it the read was cut off).
  A row is `__LAY__ ` and seven `:`-separated fields, and every one is allowlisted: the session by
  `SESSION_NAME_RE`, the index a plain decimal of at most 6 digits, the id `WINDOW_ID_RE`, the
  active flag `0` or `1`, the pane count a plain decimal of at most 4 digits, the arrangement
  by `isWindowLayout`, and the name the rest of the line rejoined by `:` and passed through
  `cleanWindowName` (exported from `status.js`). A row that fails any check but the arrangement
  drops; a row whose arrangement fails stays with `layout: null`. At most 200 rows for each
  session, so a session with many windows never leaves the next one without any.
  A window name can carry a raw newline (`new-window -n` and `new-session -n` keep it, measured
  on tmux 3.6), so a name can be written to look like more rows, say an active window of its own,
  of its session or of another session the same read names. tmux still prints every real row, so
  a forged one that contradicts a real one leaves a trace: a second active row, or a window number
  or id twice. Enough forged rows can instead push real rows past the 200-row cap, where they drop
  and contradict nothing (one name carrying 199 rows of its own session ahead of the real front
  window, or 200 rows of the next session read), so a session whose rows reach the cap counts as
  ambiguous too, and a session that really has 200 windows or more reads as a failed read.
  `sessionWindows(rows, session)` is the one way to ask for a session's rows: the rows in order,
  `[]` for none, and `null` when they are ambiguous in any of those four ways. `frontWindow(rows,
  session)` returns `{ window: { index, name }, splits: { panes, layout } | null }` for that
  session's active row (`splits` is null when its arrangement failed the rule), and `null` when
  the session has no active row or is ambiguous. `windowAt(rows, session, index)` returns that
  session's row with that window number, and `null` when there is none or the session is
  ambiguous: it is what turns a saved window number into an id. A forged row that contradicts
  nothing cannot be seen: an inactive one with a fresh number and id, or any row of a session tmux
  printed no row for (one not on the box); all it can do is give a number, an id or an
  arrangement that passed the rules above, which a script then uses as an exact,
  session-qualified target or a checked string. Pure, no I/O. Tests:
  `test/layoutBuilders.test.js` (both cap variants), `test/layoutTmux.integration.test.js`.
- `layoutActions.js` — what a saved layout does on the boxes, between the layout routes and the
  boxes: `createLayoutActions({ boxStore, layoutStore, boxActions, localShellActions,
  setupManager, statusPoller, localBoxId, localSession, readTimeoutMs = 8000 })` returns
  `{ capture, create }`. One private `readBox` is the only place a read is run: the box's
  `buildReadLayoutRemote` over `boxActions.execCommand` (`readTimeoutMs` is the boxes' read
  timeout), or the Host Shell's `readLayout()`, which keeps its own fixed 8000 ms; a read that
  throws, exits non-zero or ends without the marker has failed. Its
  rows are asked about only through `sessionWindows`, `windowAt` and `frontWindow`, and a session
  whose rows contradict each other or reach the row cap counts as a failed read.
  - `capture(panes)`, at save (`panes` as `normalizeStage` returns them): every box is looked up
    before any is read, and one that is neither in the store nor the Host Shell throws 400 `box
    not found`. Then one read per distinct box, in parallel, naming each of its sessions once.
    Each slot becomes `{ box, boxName, session, window, splits }` from `frontWindow`: `boxName` is
    the box's `label`, `Host Shell` for the Host Shell, whose `session` is always `localSession`
    whatever was sent. A failed read, a session with no row, ambiguous rows or no active row
    leave `window` and `splits` `null` and list the slot in `unread`; a window whose arrangement
    fails the rule keeps its `window` with `splits: null` and is not unread. Resolves
    `{ panes, unread }`.
  - `create(layoutId, slot, what, stamp)`, on one click, resolves `{ status, body }` and runs at
    most one script. The request carries ids, a lookup key and a stamp: the session name, the
    window number and the arrangement come from the stored record, and the window id a restore
    targets from a read made just before it. `stamp` is the layout's `updatedAt` as the browser
    last read it; it is compared with the record and never built into anything. The first check
    that applies answers, in this order: `what` not one of `LAYOUT_CREATE_KINDS` (`session`,
    `window`, `splits`) 400 `unknown action`; a `stamp` that fails `isStamp` (`layoutStore.js`: a
    string `toISOString` would write, exactly) 400 `invalid stamp`; no such layout 404 `layout not
    found`; a `stamp` that is not the record's `updatedAt` 409 `layout changed` (the layout was
    replaced or renamed since the browser read it, so a key's label may no longer name what the
    record would create); no such slot (an own key of the record) 404 `pane not found`; a box no
    longer in the store 409 `box is no longer in Tmuxifier`; that box's setup job `running` 409
    `box setup is still running` (the Host Shell has none); `session` for the Host Shell 400 `the
    Host Shell session is not created here`, for a worker's name (`isWorkerSession`) 400 `a
    worker session is started by the worker starter`. Every check so far is made before the box
    is read. Then the stored name is tested against `SESSION_NAME_RE` once more (the real store
    never hands out a bad one; `buildEnsureSessionRemote` would rewrite it), 400 `invalid
    layout`. Everything after this runs on the box's chain (below), and starts by reading the
    layout, the pane and the box again and making every check from `layout not found` to
    `invalid layout` once more on those records (`admit`): the turn can come many seconds later,
    behind earlier creates of the box, and only what is read then is used, so a box removed
    meanwhile gets nothing (409 `box is no longer in Tmuxifier`), a box re-addressed is read and
    written at its new address with its new startup command, and a layout replaced meanwhile is
    409 `layout changed`. A record read then whose pane is on another box than the chain the
    create waited on (two updates within one millisecond would share a stamp) is 409 `layout
    changed` too. The read: failed or ambiguous, 502 `box did not answer`; `session` whose session
    has rows, 409 `nothing to create`; `window` or `splits` whose session has none, 409 `session
    first`; `window` with no window recorded or a window at that number (`windowAt`), 409 `nothing
    to create`; `splits` with no splits recorded 409 `nothing to create`, no window at that number
    409 `window first`, a window with at least the saved pane count 409 `nothing to create`. Then
    the setup gate once more, immediately before the write, for a job that started during the read:
    409 `box setup is still running` (a job that starts while the script runs is not caught). Then
    the one script: `buildEnsureSessionRemote(session, box.startupCommand)` (20000 ms),
    `buildNewWindowRemote(session, index)` or `buildRestoreSplitsRemote(session, id, { add: saved
    − live, panes: saved, layout })` (15000 ms); the Host Shell runs its own `newWindow` or
    `restoreSplits`. A failed script is 502 with its trimmed stderr, else its stdout, at most 300
    characters, else `failed` (the Host Shell's `error` as its action words it); a builder that
    refuses a read row (one can claim a window of 0 panes) fails the same way before anything
    runs, and so does a transport that throws. The scrub: for `splits`, words that contain
    `invalid layout` in any case, or the stored string's first 16 characters, answer 502 `tmux
    refused the saved arrangement` instead, because tmux echoes a string it refuses and a
    300-character cut still holds a long prefix of it. It is the one scrub for both transports,
    made on a box's words before they are cut and on the Host Shell's already cut `error`. After a
    200 `{ ok: true, what }`, off the chain: `statusPoller.probeOne(box.id)` for a box,
    `statusPoller.refreshAgents(localBoxId)` for the Host Shell, a failure swallowed.
  - The chain: a create decides from a read and then writes, so two creates of one box in flight
    together would both read the same window and both add its missing panes (a restore run twice
    at once leaves more panes than saved, and its count check then stops only the saved
    arrangement). Two tabs on one layout, a reload during a slow create, or two slots whose
    sessions share one window object (a grouped `<name>-N` duplicate) do that. So the read, the
    checks that depend on it, the second setup gate and the write run on a private chain per box:
    a `Map` from the box id (`localBoxId` for the Host Shell) to the tail of its creates, and a
    second press reads after the first one's write and answers 409 `nothing to create`. The
    refusals before the read answer at once, off the chain, and are made again on it; the tail
    never rejects, so a create that rejects does not stop the next; the entry is dropped when the
    create that settles is still the box's tail; creates of different boxes run side by side. A
    chain rather than `concurrency.js`'s `mapWithConcurrency` (it bounds one batch and does not
    order calls that arrive apart) or `singleFlight.js` (it would hand one create's answer to the
    other caller). Its limits: a write that times out (15000 ms, 20000 ms for a session) ends its
    turn while the shell on the box can still be running it, so the next create of the box can read
    meanwhile; and the key is the box record, so two records for one machine, or a box that points
    at the Tmuxifier host as the service user beside the Host Shell, get two chains that are not
    ordered against each other.
  Test: `test/layoutActions.test.js` (a real layout store and the real Host Shell actions over
  recording transports: every refusal in the order above, each with no write, the pairs where
  two refusals could apply, the stamp's 400 and 409 with nothing looked up or read, a box
  removed, a box re-addressed, a layout renamed and a setup started while a create waits for its
  turn, a record of the same stamp whose pane changed, a setup job that starts during the read,
  two creates of one pane started together (one write, one 200 and one 409), two slots on one box
  and session (the second reads after the first one's write), creates of different boxes and of the
  Host Shell in flight together, a create that rejects on the chain, the scripts against the
  builders' own output, the scrub on both transports with a string over 300 characters, and an echo
  that starts past the cut).
