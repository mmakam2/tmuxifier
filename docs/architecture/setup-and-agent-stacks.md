# Setup jobs and the agent stacks

Module reference for Tmuxifier, one entry per module. Part of [docs/architecture](README.md);
the always-loaded map and the load-bearing rules are in `CLAUDE.md` / `AGENTS.md`. A living doc:
a change to a module updates its entry here in the same commit.

### Setup jobs and the agent stacks

- `setupManager.js` / `setupStore.js` — persisted, pollable, resumable on-box setup over the
  ControlMaster (`BatchMode`). Statuses `running`/`done`/`error`/`needs-interactive`/`interrupted`/
  `superseded`; `running` reconciles to `interrupted` on restart. `needs-interactive` records
  `job.needs`: `'sudo'` (password prompt) or `'ssh'` (`Permission denied (publickey,password)` —
  a key-only denial stays `error`). Phase order after the install script: `seeding` → `statusline`
  → `agent-hooks` → `agent-mail` → `voice-link` → `opencode-plugin` → `osc-reporter` → `github-access` →
  `script` → `ensureSession` (last). The
  Claude phases are all gated by the one `claude` tools selection (a stale bundle's
  `claudeStatusline` flag still counts); `agent-mail` (job field `agentMail`) runs for the
  `claude` **or** the `opencode` selection and is left unwired when messaging is off;
  `opencode-plugin` is gated by the `opencode` one (job field `opencodePlugin`); `github-access`
  (job field `githubAccess`, `{ target, ok, error? }`) goes by no option: `wantsGithubAccess(boxId)`
  asks the keeper whether the box lists a repo of a connected account, and a question that fails or a
  job cancelled meanwhile skips it. It is the one push that writes `~/.local/bin` on `PATH` for the
  scoped `gh`, and it runs before the saved script, which can then clone (`github-access.md`). `streamRemote` is
  shared by the install run and the script phase; only the install run sniffs stderr for prompts.
  Password-only boxes work only while a ControlMaster is alive. `start(box, options, { waitForSsh,
  readyTimeoutMs })`: `waiting-ssh` probes an authenticated ssh `true` 10 times 3 s apart, or, with
  `readyTimeoutMs` (a provisioned VM), until that deadline on the injected clock; then it runs anyway.
  Limits: the newest 50 finished jobs are kept as history (a `running` or `needs-interactive`
  job always), a job's log keeps its last 64 KiB, and the install run and the script phase each
  time out after 10 min (`setup timed out`, `script timed out`).
- `aiAuthSeed.js` — opt-in copy of the host's Claude (`TMUXIFIER_CLAUDE_OAUTH_TOKEN`) / Codex
  (`~/.codex/auth.json`, never stored) credentials. Secrets travel stdin-only — never in script
  text, argv, logs, or responses. On the box the Claude token lives only in
  `~/.tmuxifier-auth/claude-token` (0600); rc files get a secret-free tagged line that exports it
  from there. `status()` serves `GET /api/ai-auth/status`.
- `claudeStatusline.js` / `claudeAgentHooks.js` — push `src/server/assets/claude-statusline.sh`
  and `tmuxifier-agent-hook.sh`. Script text interpolates **nothing** (files arrive on stdin);
  the box decides via `command -v claude`; `settings.json` is merged in place (jq → node →
  python3; the statusline push first tries to install a missing `jq`, which the script needs at
  render time: package manager, `sudo` when not root, best-effort), hooks remove-then-append so reruns are idempotent and the operator's hooks survive.
  The hook writes one `<session>:<state>:<epoch>:<cause>:<%pane>` marker per pane (file
  `<session><%pane>`; split panes share a session, and without `$TMUX_PANE` it falls back to a
  four-field session-wide file, which the server applies to that session's agent panes with no
  marker of their own) under `~/.tmuxifier-agent/`, the
  **sole** source of agent state. States `working|blocked|ready`; causes `prompt|resume|stop|start|
  permission|question|elicitation|unblock|delegated`. Old three-field markers still parse (`waiting` reads as
  a finished turn); until setup is rerun and claude restarted, the old hook rewrites `waiting` with a
  fresh ts on every notification (incl. the ~60s idle timer), so an acknowledged `done` re-arms within
  a minute, and session start reads `done`, not `idle`. `PermissionRequest` is the primary `permission` writer (fires the moment Claude asks);
  `Notification` `permission_prompt` is a backstop that never downgrades an existing block; `ask`
  (PreToolUse AskUserQuestion) and the elicitation / `agent_needs_input` notifications also write
  `blocked`; a sibling
  `blocked/<session><%pane>` records which agent (main or a subagent id) raised the block, so only that
  agent's next tool call clears it, and `unblock` (PostToolUse and PostToolUseFailure) exits before reading stdin
  unless the marker is `blocked` (two forks, `sh` and `tmux`, per tool call); on a blocked marker it
  writes `working/unblock` only when the payload's `agent_id` matches the recorded owner. `idle_prompt`/`agent_completed` write `ready/stop` only over a `working`
  marker — timers never clear `blocked` — so a plain "No" to a permission prompt (which fires no hook)
  stays `blocked` until the operator's next prompt or Claude's next tool call, and a granted
  permission stays `blocked` until that tool's PostToolUse. Its background-work gate
  (`busy/<session><%pane>/` tokens: `sub.` bracketed by SubagentStart/Stop with a 120min TTL, `bg.` from
  PreToolUse `Bash` with a ~2min TTL) keeps `Stop`, `idle_prompt` and `agent_completed` from
  reading as a finished turn while background work runs; a `<task-notification>` resume clears only
  `bg.` tokens, the operator's own prompt clears all, and `Stop` gives every subagent its payload's
  `background_tasks` lists as running its token back (never a shell: a dev server would keep the pane
  `working`). `Stop` writes `working/delegated` in that case:
  the turn is over and only background work runs, so the pane still reads `working` everywhere, and
  agent mail may reach it. A block raised by a subagent that still runs outlives the main turn and a
  sibling's completion: `Stop` leaves the marker `blocked` and adds a second line, `over`, to the
  record, and clearing the block then writes `working/delegated`. A mail wake (a `<task-notification>` that
  also carries `[tmuxifier-mail `) clears no tokens and exits without writing over a `blocked`
  marker; else `working/resume`. Pinned by `test/fixtures/claude-mail-wake-trace.jsonl` (a real
  Claude Code 2.1.325 recording, see its README) + `test/agentMailWakeReplay.test.js`.
  The hook acts only for the pane's own Claude Code (`own_claude`, `/proc` only, no forks, never
  by process name): a `claude -p` run in the pane inherits `$TMUX_PANE` and fires the same
  hooks, so one whose Claude Code has no controlling terminal and does not descend from the
  pane's first process (`#{pane_pid}`), or runs under the pane's recorded owner
  (`owner/<session><%pane>`: pid and start time, written only by a hook with no controlling
  terminal, so one run by hand never claims the pane), writes nothing. One outside the pane's
  process tree **with** a terminal (screen or dtach started in the pane) is left as it was.
  Pinned by `test/fixtures/claude-nested-trace.jsonl` (a real Claude Code 2.1.330
  recording with the process chain of every event, see its README) +
  `test/agentHooksNestedReplay.test.js`, and against a real tmux and a live `/proc` by
  `test/agentHookNested.integration.test.js`. Fails open. Unit tests have twice been green
  while this was broken live — test against a real event trace;
  `test/fixtures/claude-hook-trace.jsonl` + `test/agentHooksReplay.test.js` is the acceptance test.
- `claudeVoiceLink.js` / `voiceWriter.js` / `voiceLinks.js` — Claude Code `/voice` on a box.
  Setup makes ALSA `default` capture a FIFO via a marker-guarded `~/.asoundrc` (a foreign one is
  never touched); `~/.tmuxifier-voice/mic` is a symlink to `mic.fifo` while fed, `mic.absent`
  after clean shutdown. A resident silence **feeder** always holds the FIFO — a writerless FIFO
  hangs `snd_pcm_open`, and a never-blocking source (`/dev/zero`) once OOMed the host. Two
  recipes (`direct` 48 kHz float / `s16le-rate`), chosen on the box by whether the pipe can be
  grown (pipe pages are per host uid in unprivileged LXCs). The writer is single-instance via
  `flock` with an explicit handover. A pid read from `writer.pid`/`writer.next` is a writer only
  if that process has the FIFO open (`ours`), never because it is alive: both files outlive a
  reboot, the boxes run this as root, and a reused pid was once SIGTERMed. `writer.py who`
  answers `feeder <pid>` / `link <pid>` / `none`; `ensure.sh` starts a feeder only on `none`,
  and the install parks the device only on `none`, leaves a `link` alone, and otherwise starts
  a feeder that takes the old one over, so a setup rerun puts the box on the program it just
  wrote (`feeder=ok|linked|failed` on the result line). Requires python3 (`skipped-no-python3`). `voiceLinks.js`
  holds one writer per box (`4001` newest wins, `4002` not set up, `4003` failed, `4004` idle),
  never queues audio. Read the file headers before touching any of this; test by replaying audio
  into a real `claude --debug`.
- `opencodeAgentPlugin.js` + `src/server/assets/tmuxifier-opencode-agent.js` — the OpenCode
  counterpart of the agent hook, and OpenCode's half of agent messaging. The pusher writes the
  asset (stdin, tmp + `mv`) to
  `${OPENCODE_CONFIG_DIR:-~/.config/opencode}/plugins/tmuxifier-agent.js` when the box has
  `opencode` (on PATH or `~/.opencode/bin`), else `skipped`; no settings merge (OpenCode
  auto-loads the directory) and no restart (its server hot-loads it). It also reads
  `opencode --version`, and the ok result carries a `note` below `OPENCODE_MAIL_MIN` (2.3.0; the
  asset exports the same constant, pinned equal by test) and for a version it could not read (the
  plugin checks `ctx.app.version` itself at runtime, so that one may still listen). The asset is a V2 plugin
  (`default { id, setup }`, node builtins only) that runs inside OpenCode's **one shared
  `opencode serve` per user**, which outlives every TUI and gives no per-TUI handle — so its state
  part is an events reducer attributed by directory to every tmux pane running `opencode` there,
  in any window (two panes in one directory show the same state, apart from each pane's own start
  floor; a pane listed under two grouped sessions gets one marker, under the first), writes one
  `<session>:<state>:<epoch>:<cause>:<%pane>` marker per pane (file `<session><%pane>`, as the
  hook), and sweeps every 15 s (deletes a marker only if it still holds what this core wrote). It
  lists panes with `tmux -u` (as the OSC reporter reads every format): a client outside tmux with a
  non-UTF-8 locale prints a format's tabs as `_`, and the server inherits whatever locale started
  it. A process-wide singleton (`Symbol.for`) hands over to the newest `setup` (what it wrote, each
  pane's `paneSince` floor, and its reducer state under `STATE_VERSION` — OpenCode re-runs `setup`
  in the same process for every new project directory; a core taking over from one that has
  `since` but no `paneSince`, the session-keyed version, seeds each pane's floor from its tmux
  session's on its first sweep, and that sweep releases the old session-wide files under the same
  content rule; `since` stays per tmux session because it is mail's floor), so a setup rerun
  upgrades it live. A session-wide file that outlives the hand-over (OpenCode restarted instead of
  hot-reloading) is applied by the server only to that session's agent panes with no marker of
  their own. A reject/dismiss ends the turn in
  OpenCode (nothing stays `blocked`); a turn that ends with a shell or a subagent (a child session)
  still running reads `working/delegated`. Acceptance test:
  `test/fixtures/opencode-event-trace.jsonl` (a real 2.2.6 recording) replayed by
  `test/opencodeAgentReplay.test.js`. Design: `docs/superpowers/specs/2026-11-07-opencode-agent-state-design.md`.
  **Mail part** (OpenCode ≥ `OPENCODE_MAIL_MIN` with `ctx.session.synthetic`; else inert, the
  state part unaffected). Mail **targets** are per tmux session: the active pane of its active
  window running `opencode`, mapped to the root OpenCode session with the newest operator
  evidence (`session.viewed` or a `user` inbox item) since that tmux session began hosting
  `opencode`; none on a tie, when another tmux session's `opencode` reaches the same session's
  directory tier, or when the pane listing was incomplete (fail closed). One held
  `GET /v1/wait` per target on `~/.tmuxifier-mail/sock` (one socket-wide backoff, 30 s → 30 min),
  armed only while the target reads `ready` or `working/delegated` (OpenCode starts a turn for an
  item queued then, README F11); a wake is `synthetic({ delivery: 'queue', resume:
  true, metadata: { tmuxifierMail } })`, acked on `inbox.delivered`. The in-flight map
  (inbox id → message id, tmux session) lives in `~/.tmuxifier-mail/opencode-inflight.json`
  (0600): a restarted server delivers with no `inbox.enqueued` replay and no metadata, so a new
  core adopts delivery from that file. The reducer reads a synthetic carrying our metadata as
  `working/resume` that never overwrites `blocked`. A **pane tagger**
  (`tool.execute.before` + `shell.create.before`, matched by command text) sets
  `TMUXIFIER_MAIL_PANE` on each shell command to the calling session's target pane (a subagent
  speaks for its root), else `none`, because the shared server's `TMUX_PANE` is the first TUI's.
  A **permission handler** (`permission.evaluate`) sets `allow` only for one plain `tmx` command
  (`isPlainTmx`: `PLAIN_TMX_RE`'s closed subcommand list `who`, `send`, `reply`, `wait`, `read`,
  `inbox`, `fetch`, then `TMX_ARGS_RE`, an argument allowlist that passes `--attach` with a
  relative or absolute path and refuses a `~/` one) and never denies; it does nothing when
  `createOperatorRules` finds any shell/bash permission rule (`/etc/opencode`, global and
  project configs up the tree, agent markdown, env), unreadable files counting as rules. OpenCode runs those hooks only
  in the instance owning the session's directory, so the entry point keeps every live `ctx`,
  registers the hooks on each, and arms mail only for hooked directories; taggers and handlers
  are process-wide and survive hand-over. Mail in projects already open when the plugin is
  installed or updated may need an OpenCode restart. Acceptance:
  `test/fixtures/opencode-2.3-event-trace.jsonl` (a real 2.3.0 recording; its README holds the
  measured facts F1–F12), read by `test/opencodeAgentReducer.test.js`,
  `test/opencodeAgentReplay23.test.js`, `test/opencodeAgentMailTargets.test.js`,
  `test/opencodeAgentPaneTag.test.js`, `test/opencodeAgentPermission.test.js` and
  `test/opencodeAgentRegistry.test.js`. Design:
  `docs/superpowers/specs/2026-11-16-opencode-agent-messaging-design.md`.
- `oscReporter.js` + `src/server/assets/tmuxifier-osc-reporter.py` — the OSC 7501 ("Program
  Status") reporter for agents that emit it: Codex (native from 0.163; the 0.167 binary carries the sequences, but no live capture exists yet — the
  test box needs a Codex sign-in; append its stream to the fixture when captured), pi (only with the
  `export PI_PROGRAM_STATUS=1 # tmuxifier-osc-pi` rc line the pusher adds), agy (only with the
  `export AGY_CLI_OSC7501=on # tmuxifier-osc-agy` rc line the pusher adds; recorded live, agy 1.5.3,
  fixture lines 1491-2321; it never sends `clear`, so its marker goes at the loop's detach, and
  `kind=auth`, the sign-in menu, is cause `elicitation`; its start-up prompts, folder trust and
  sign-in, are emitted ~0.15 s after launch, before the 2 s attach, so the pusher also adds the
  `AGY_ATTACH_RC_LINE` `agy` shell function (`# tmuxifier-osc-agy-attach`) that runs
  `attach %N` before the real agy. It is defined only in interactive shells (`case $- in *i*`:
  boxActions' `command -v agy` tool check runs under the login shell, and a Debian bash reads
  `~/.bashrc` even for `bash -c`, so a function there would make setup skip the install) and only
  when no `agy` alias or function exists (the operator's own wins); `alias agy='command agy'`,
  above or below the line, is the opt-out. A launch that bypasses the function — `command agy`,
  a script, a startup command run via the default shell's `-c`, a non-default tmux server —
  still races the 2 s attach and usually reads `ready/start`; a start-up prompt the function
  catches reads `blocked` but raises no `agent-blocked`, the session having no previous agent
  state), and OpenCode only
  when its plugin file is absent (the plugin wins; without it the root record aggregates every
  session of the shared `opencode serve`). **Claude Code is excluded**: it probes with
  `OSC 7501;?` then DA1, tmux answers DA1 itself, so it never reports inside tmux and its hook
  stays the source. `buildOscReporterInstallScript()`/`createOscReporterPusher()` write
  `~/.tmuxifier-osc/reporter.py` (stdin, nothing interpolated), skip `no python3`/`no tmux`, and
  run one sweep; always on (setup phase `osc-reporter`, job field `oscReporter`). The asset is
  stdlib python with roles `listen %N` (a `tmux pipe-pane` reader: tmux feeds pipe-pane the raw
  bytes before its own parser, so the sequence arrives intact; folds its own pane's records and
  writes that pane's `<session>:<state>:<epoch>:<cause>:<%pane>` marker, file `<session><%pane>`
  (the session name with every byte outside `A-Za-z0-9._-` as `_`, as the hook); it never reads a
  sibling pane, the file it owns is the one its `lastWritten` line names, and it removes that file
  only while the content is still that line. A listener that inherits a four-field `lastWritten`
  from an older version removes that session-wide file (under the name the older version gave it)
  by the same rule and writes its pane's marker from the inherited records), `loop` (one resident
  per box under a `loop.lock` flock, 2 s passes, attaches by `pane_current_command`, detaches
  after 3 non-matching passes, registry in `~/.tmuxifier-osc/panes/`, version handover on setup
  rerun),
  `attach %N` (the function's one-shot: default server only, and only a pane whose `pane_pipe`
  is 0, because `pipe-pane -o` on a piped pane closes the pipe; starts a loop when none holds
  `loop.lock`, so the listener is always detached again; prints nothing, exits 0) and
  `sweep [--once]` (one pass + ensure a current-version loop; what the probe runs). Never
  writes to the pane. The handover protocol is the comment block above `run_listen` — read it
  before touching the entry: only the loop writes `handover`, only the listener writes `pid`,
  `attachedAt` is the listener's generation token, every entry read-modify-write holds
  `entries.lock`, and nothing touches the entry after the successor's `pipe-pane -o`. The loop
  closes a pipe only on a LIVE pid (a dead listener's pipe closes itself on the pane's next
  byte; there is no heal path — it could take over an operator's pipe), exits 0 on SIGTERM, and
  its `run-shell` command self-silences: any output, non-zero exit or signal death would pop a
  view-mode overlay into the operator's pane. A Codex whose Node predates `process.execve` runs
  as `node` and is not detected. Tests: `test/fixtures/osc7501-pane-trace.jsonl` replayed by
  `test/osc7501Replay.test.js` (acceptance), and `test/osc7501Tmux.integration.test.js` against a
  real, private tmux server (the only place a handover's cross-process ordering is observable;
  the stub-tmux suites never spawn a listener; seven more tests pin pre-attach catching a report
  sent at agent start, the role-started loop detaching the listener of an agent that never
  starts, an operator's pipe left alone, a foreign-server pane refused, the installed `agy`
  function end to end, a split pane and a background-window pane each keeping their own marker,
  and a handover migrating an older listener's session-wide marker). Design:
  `docs/superpowers/specs/2026-11-08-osc7501-pane-reporter-design.md`.
