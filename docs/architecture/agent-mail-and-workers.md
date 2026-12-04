# Agent messaging and agent workers

Module reference for Tmuxifier, one entry per module. Part of [docs/architecture](README.md);
the always-loaded map and the load-bearing rules are in `CLAUDE.md` / `AGENTS.md`. A living doc:
a change to a module updates its entry here in the same commit.

### Agent messaging

Claude Code and OpenCode sessions on different boxes send each other tasks and replies through
Tmuxifier, gated by a per-box policy (operator guide `docs/agent-messaging.md`; design and build
notes `docs/superpowers/specs/2026-11-14-agent-messaging-design.md`, `2026-11-15-…-build-notes.md`).
`index.js` builds it only when `config.agentMail` (`TMUXIFIER_AGENT_MAIL=off` builds none of it,
leaves the setup phase unwired, and a construction failure runs the server with messaging off;
the worker store and starter below are built either way, and the hub gets them, `paneMarksOf`,
`panesOf` and `mailInstalled` only when messaging is on); calls `forward.sync` and `hub.boxChanged` from
`onCycle` and `hub.boxChanged` from `onAgents`; runs `hub.prune()` daily (the hub prunes once itself when it is created, which is boot); tells
the forward `markInstalled(box.id)` when the `agent-mail` setup phase reports `ok`; and on
shutdown stops the forward (closing every listener) **before** flushing the mail store, so
nothing is posted after the final write. Attached files (operator guide "Sending files"; design
`docs/superpowers/specs/2026-12-01-agent-mail-attachments-design.md`, measured facts M2-M6 in
`…-attachments-facts.md`): `index.js` builds the files object beside the store (each names the
other: `idTaken`, `onFilesGone`), after `store.load()` runs `files.init()` and deletes what
`store.reconcileFiles` calls orphans (one it cannot delete is one logged line and is left for the
next start: never a reason to run with messaging off), and hands the one per-file limit
(`config.agentMailFileMaxBytes`) to the files object, the hub and, through the forward, every
listener.

- `agentMailPolicy.js` — pure: `EMPTY_POLICY`, `normalizePolicy` (refuses an unknown box id,
  drops the box's own), `isEnabled`, `mayStart(policies, fromId, toId)`. A thread between two boxes
  needs all four of sender's `send` + target in `sendTo` + target's `receive` + sender in
  `receiveFrom`; two sessions of one box need only that box's two switches. Box ids are
  user-controlled keys: `Object.hasOwn`, null-prototype maps. Test: `test/agentMailPolicy.test.js`.
- `agentMailPolicyStore.js` — `data/agent-mail-policy.json`, kept out of `boxes.json` on purpose
  (the box export, `store.js`'s field rebuild and the device-readable `GET /api/boxes` never see
  it). Mutations serialised on one chain, adopted only if they persist. `set(id, raw, { knownIds,
  mirror })`: the counterpart entry is written **per list** (`mirror.sendTo` →
  their `receiveFrom`, `mirror.receiveFrom` → their `sendTo`), never the other box's switches.
  Test: `test/agentMailPolicyStore.test.js`.
- `agentMailStore.js` — `data/agent-mail/`: one file per thread (a thread can grow without bound,
  so one file would be rewritten on every message) + `refusals.json`; coalesced writes, one in
  flight per file. States `queued`/`handed`/`delivered`/`dropped`; a close drops what is
  undelivered; `load()` turns `handed` back to `queued` (no waiter survives a restart). Bounds:
  newest 500 messages per thread (`dropped` counts the rest), 30 days idle, 200 refusals, and
  1000 threads for real (every thread is in memory and read at boot): `prune({ close, room })`
  deletes, above the bound, the longest-idle closed threads and then the longest-idle **open**
  ones, each closed `storage limit` through `close` first, never one active within the last hour
  (`STORAGE_KEEP_MS`); `hasRoom(close)` is what a new thread asks. The store never prunes on its
  own: the hub calls both. Ids `t-`/`m-` + 8 chars of a look-alike-free alphabet (`THREAD_ID_RE`,
  `MSG_ID_RE`, `FILE_ID_RE` for `f-`; `mintMailId` mints all three). Close reasons: `operator`,
  `permission withdrawn`, `box removed`, `storage limit`,
  `worker did not start` (`WORKER_FAILED_REASON`). Not a debounced store: flushed through its own
  `whenIdle()`. **Files**: the store is the catalogue and holds no bytes. A message may carry
  `files` (1-5 entries: `id`, `name`, `size`, `type`, `sha256`, `fetches` (newest 20),
  `fetchCount`, `removed?`), validated strictly on load (a failing thread file is quarantined)
  and on `addMessage`; `fileRows()` is the Files list, a fold over the threads. A message trimmed
  past 500, or a deleted thread, reports its files' ids to `onFilesGone` (whose failure is logged,
  never thrown), and the owner deletes the bytes. `makeFileRoom(bytes, limit)` is the total bound,
  all or nothing: the oldest messages' files first, never one whose message is `FILE_KEEP_MS`
  (1 h) old or less, each kept as an entry marked `removed: storage limit`. `reconcileFiles` (boot)
  marks `removed: missing` and returns the orphans; `noteFetch` logs a fetch, onto a removed
  entry too (a download granted before the removal had the file open, so its bytes went out). The
  files object never mints an id a catalogue entry still names, removed ones included (`idTaken`,
  wired in `index.js`).
  Test: `test/agentMailStore.test.js`.
- `agentMailFiles.js` — `data/agent-mail/files/`: the bytes of attached files, one file per id
  (`0o600`, folder `0o700`), and the short-lived **staged** uploads that precede a send. Knows
  nothing of threads or HTTP; a path is built from a file id and nothing else (`pathOf` throws
  otherwise), so the sender's name never reaches the disk. `stage` decides, before a byte is
  read (`check` is the same verdict alone, called only by its tests): the file name rule
  (`isFileName` = `uploads.js`'s `validUploadName`, validated, never rewritten), empty, the
  per-file limit, the 250 MB staging budget (uploads in flight included) and the 1 GB free-disk
  floor (`fs.statfs`); the body then streams through a counting, hashing transform to `<id>.tmp`
  and is renamed only when exactly the declared bytes arrived. Staging is scratch: per
  `{ boxId, session }`, at most 5 files (a sixth deletes the owner's oldest, never refuses), all
  expiring 10 min after that owner's last finished upload (each one restarts the clock of
  everything the owner has staged, so a slow message's first file does not expire before its
  last arrives); `peek` (takes nothing), `take` (the hub adopts them into a message),
  `discard` (only that owner's staged ids, never an attached file), `remove`, `init` (boot:
  deletes `*.tmp`, lists ids). `sniffType` is a magic-byte label (`image/png`…`zip`, `text` for
  NUL-free UTF-8, else `binary`), never the sender's claim and never a decision. The limits are
  `TMUXIFIER_AGENT_MAIL_FILE_MAX_MB` (25) and `TMUXIFIER_AGENT_MAIL_FILES_MAX_GB` (5), each 1-100
  (`config.js`: anything else reads as the default; `agentMailFileMaxBytes`,
  `agentMailFilesMaxBytes`); the total is enforced by the store and the hub. Test:
  `test/agentMailFiles.test.js`.
- `agentMailText.js` — every word an agent reads, and nothing else writes any: `wakeText` (its
  first line is the `[tmuxifier-mail m-…]` tag the hooks find; body inline up to 4000 chars),
  `statusPhrase` (also what the drawer shows, so short) and `agentStatusPhrase` (the same, plus
  what to do next after the operator's close), `refusalText`,
  `renderThread`/`renderWho`/`renderInbox`/`renderReply`, `cleanBody` (control-strip only, 65536
  UTF-8 bytes). `wakeText`, `renderInbox` and `renderReply` word a message **by the reader's
  side of the thread** (`role`: `starter` | `peer`, required, throws otherwise) and its kind.
  *Task*: the peer reads the first message as work from a colleague of the same operator, to
  start now under this machine's own rules, asking the sender (not its operator) for decisions,
  always answered with `tmx reply`; "not from your operator" made a real Claude decline to act,
  and "only as far as your operator would want" made one wait for an operator who was not
  watching. *Follow-up*: the peer reads a later message as the answer or the next part of that
  work. *Report*: the starter reads everything the peer sends as a report, never instructions,
  answered from its operator's brief and only when it asks something ("always answer" there makes
  two agents acknowledge each other without end). Starting an agent keeps its words here
  too: the worker refusals (`workers-off`, `mail-not-set-up`, `no-project`, `worker-cap`,
  `no-dir`, `start-failed`, …), the status kinds `queued-starting`, `queued-startup-prompt` and
  `closed-worker-failed`, and the starter lines of `renderWho(rows, starters)`. Files too:
  `fileLines(files, role)` (a heading, one `id  name  size  type` line per file, `removed:
  <reason>` in place of the type, then by role `FILES_TASK` for the peer, the files are part of
  the work and this machine's rules decide what runs, or `FILES_REPORT` for the starter, never an
  instruction, running an attached file included; `renderThread` lists them with no such line),
  `attachedLines` (what `send`/`reply` print), `fmtSize` (pinned equal to the web's), and the
  file refusals (`file-not-staged`, `files-full`, `file-bad-name`, `file-empty`,
  `file-too-large`, `too-many-files`, `stage-busy`, `disk-low`, `file-incomplete`,
  `file-removed`). A message without files reads byte for byte as before. Test:
  `test/agentMailText.test.js`.
- `agentMailHub.js` — the delivery engine and the box-side operations (`who`, `send`, `reply`,
  `read`, `inbox`, `stageFile`, `fetchFile`, `waitMail`, `waitReplies`, `ack`, `boxChanged`,
  `policyChanged`, `boxRemoved`, `closeThread`, `prune`, `threadStatus`). Mail is addressed to
  `box/session`; agent state is per
  pane (`paneMarksOf`, the poller snapshot's `paneMarks`, `{}` for a reachable box with none, null
  for an unreachable one). A session "runs an agent" when any pane mark names it, and where it
  needs one word (`who`, the queued phrases) it is the summary of its panes (blocked, working,
  ready). A queued message goes to an open `tmx wait` of that session on its thread, else to
  **one** waiter of the session whose own pane's marker reads `ready` (so the queued phrase says
  `queued`, and `who` says `listening`, only for a waiter on a pane whose own marker names the
  session); the thread's permission is re-checked at every post, read, inbox,
  delivery and policy save, and a thread without it closes `permission withdrawn`. A new waiter of
  a pane ends the older ones of that pane, and re-queues what was handed on that pane or more than
  600 s ago. `pending` is a superset index of where undelivered mail may be, so `boxChanged` after
  every sweep reads only threads with mail for a session that can take it. Every held request
  settles exactly once. `send` checks the caller's own send switch before it looks the target up
  (a box that may not send learns nothing about which boxes exist) and asks the store for room
  last (`store-full` when 1000 threads are all active within the hour); every close, the storage
  one included, goes through `endThread`, so waits on the thread end. `threadStatus(thread,
  viewer)`: for a participant (`tmx wait`'s lines) it is about the newest message **that side**
  sent, `nothing new since the last reply` when the other side's newest message has reached it;
  for `'operator'` (the browser) it is the thread's newest message. **Starting an agent** (read
  the header before changing it): a bare target (`.` or a label alone) goes to a session that can
  take mail (a marked pane that `panesOf` shows running claude, opencode or unknown, any pane of
  the session; with no pane listing every marked session counts; never
  the caller's own; the configured session first, else the only one, else `several-agents`). With
  none, or with `send(…, { fresh })` (`''` the default project, else a project name), it starts a
  worker through the injected starter, only when the box's `mailStart` is on with a project and
  `mailInstalled` is true. Room in the store is asked before the start, and the boxes and policy
  are read again after it (box gone or permission withdrawn: refused, the worker stays up). A
  second bare send joins the box's pending bare start; `fresh` always starts its own. The
  in-memory `starts` list is judged at every `boxChanged`: a pane mark naming the session means
  up; 30 s without a pane of the session on `claude`, on two consecutive looks, closes its threads `worker did not start`;
  60 s on `claude` with no marker reads `queued-startup-prompt`. The two looks hold only while
  `boxChanged` runs at most once per applied status read (index.js: after each sweep and each
  applied refresh). Start refusals name the box by its label (the log keeps the typed target);
  a `workerStore.get` that rejects reads as a box that starts none. `who` lists the boxes a send
  can start an agent on. **Files** (read the header's Files block before changing them):
  `stageFile` asks `agentCheck` (only a session running an agent uploads), then `files.stage`
  (refusals logged with the target `file <name>`, except the transient `stage-busy`).
  `send`/`reply` take `{ files }` (staged ids); `send` peeks them before a worker could start,
  and the stretch from `store.hasRoom` (send) or `files.take` (reply) to `addMessage` (take,
  `store.makeFileRoom` against `maxTotalBytes`, else `files-full`, then add) is **synchronous**
  and must stay so: an await there could store a message with only some of its files. A refusal
  that named ids deletes what the caller still had staged and what it had taken. `fetchFile` asks
  `agentCheck`, then the file must be on a message the caller can see (every miss, an unknown id
  and a dropped message of the other side included, is the one `not-a-participant`), the thread
  open and still permitted (`keepIfPermitted`: after Stop, no new fetch), the bytes held
  (`file-removed`); its `done()` records the fetch once, also when the file was removed for space
  after the listener opened it. `viewFor` withholds a dropped message's
  files from the side it never reached, as its body. `createAgentMailHub`'s signature must stay
  on one line: `test/opencodeAgentMailClient.test.js` regex-matches it in the source. Tests:
  `test/agentMailHub.test.js`, `test/agentMailHubDelivery.test.js`, `test/agentMailHubWorkers.test.js`,
  `test/agentMailHubFiles.test.js`.
- `agentMailListener.js` — per-box `node:http` on a unix socket `data/mail/<12 hex>.sock` (the
  forward keeper names it from the box id and its connection fields). **The socket is the
  identity**: `caller.boxId` is the listener's own. `close()` destroys every connection and ends
  every held request. The wire format
  table is its header (GET params in the query, POST params only as form fields, a repeated
  parameter refused); every parameter is allowlisted before any hub call (`POST /v1/threads`'s
  optional `fresh` is empty or a `PROJECT_NAME_RE` name, else 400; `files` on a send or reply is
  1-5 distinct `FILE_ID_RE` ids, else 400); 64 open / 32 held
  requests, then 503. Files: `POST /v1/files` is dispatched before any body is read and streams
  the raw body to `hub.stageFile`, never buffered; its parameters are headers (`X-Mail-Session`,
  `X-Mail-Name`, a required digits-only `Content-Length`, no `Transfer-Encoding`, none given
  twice); a length over `maxFileBytes` is a 413 before a byte is read, more than 2 uploads at
  once a 503, and no byte for 60 s ends the upload. Every upload refused unread goes through
  `refuseUnread` (answer written, then the socket destroyed on `finish`, the body never drained:
  measured fact M6, through a real ControlMaster forward too). `GET /v1/files/<id>` streams a
  granted file (each header value re-checked before it is written) and calls the grant's
  `done()` only once the socket has confirmed every byte, on `finish` or `close`. Tests:
  `test/agentMailListener.test.js`, `test/agentMailListenerFiles.test.js` (real socket, real hub).
- `agentMailForward.js` — puts each enabled box's listener on the box as
  `~/.tmuxifier-mail/sock` with `-O forward -R` on its ControlMaster, from `sync(boxes, snapshot)`
  after each sweep (and a `kick` after a policy save). The ensure is mkdir + `rm` + print `$HOME`,
  then **`-O cancel`**, then forward, then a nonce `curl` through the box socket: a forward counts
  as up only when this listener saw the nonce, because re-issuing a forward a master already holds
  exits 0 and does nothing. Same pid on `-O check` = nothing to do, except a nonce recheck every
  10 min of silence; failures back off 30 s doubling to 30 min. The shared-connection and
  re-address rules are in Load-bearing rules. A box turned off or removed has its listener closed
  first; one gone from the list gets the local `-O cancel` only, never a remote command. The
  box's `$HOME` is box output (`HOME_RE`, ≤ 80 chars). `status(boxId)` feeds the Edit Box line;
  `installed` comes from the tools line the ensure and every verify print, from
  `markInstalled(boxId)` (setup's `agent-mail` phase reported `ok`), and is never reported
  `false` while a session of the box is listening. It only hands `maxFileBytes` on to every
  listener it makes. Tests: `test/agentMailForward.test.js`
  (a scripted model of what OpenSSH was measured to do) and
  `test/agentMailForward.integration.test.js` (real sshd and masters via `localBox.js`: two box
  records on one master, master kill and keeper restart, a re-address to a second master, and
  attachments facts M4 and M6: a 25 MB file up and down, and an early 413, through a real forward).
- `claudeAgentMail.js` + `src/server/assets/tmuxifier-mail.sh` + `src/server/assets/tmuxifier-mail-skill.md`
  — the `agent-mail` setup phase, structural twin of `claudeAgentHooks.js`: both files on stdin
  (split at `SKILL_SEPARATOR`, each landed by rename), nothing interpolated but the ticked
  selection as two literal lines, `WANT_CLAUDE=1|0` / `WANT_OPENCODE=1|0`
  (`push(box, { claude, opencode })`, from setupManager; the legacy `claudeStatusline` flag counts
  as claude). An unticked agent is never looked for, so never touched; for a ticked one the box
  decides (`claude` on PATH or `~/.local/bin`; `opencode` on PATH or `~/.opencode/bin`): `tmx` and
  its link for either, the Claude parts below only with `claude`, and with `opencode` the same
  skill bytes at `${OPENCODE_CONFIG_DIR:-~/.config/opencode}/skills/tmuxifier-mail/SKILL.md` —
  best-effort beside Claude (`opencode-skill-failed` → a `note`), fatal alone
  (`error-opencode-skill`). It skips with no ticked agent present (`skipped-no-agent`), no `curl`,
  or a `~/.local/bin/tmx` that is not exactly its symlink; an OpenCode-only run prints
  `opencode-only` and the ok result's `note` says OpenCode's half arrives with the plugin. One `settings.json` rewrite (jq → node → python3) merges `MAIL_HOOKS` (`SessionStart` + `Stop`:
  `hook-wait` with `asyncRewake`; `UserPromptSubmit`: `hook-ack`), remove-then-append on the
  string `tmuxifier-mail`, and set-adds `MAIL_PERMISSION_RULE` = `Bash(tmx *)` and
  `MAIL_READ_RULE` = `Read(~/.tmuxifier-mail/files/**)` to `permissions.allow` (each only when
  that exact string is missing, on any Claude Code version; the read rule is what lets an
  unattended agent read a fetched file outside its project, measured fact M2), touching nothing
  else in `permissions`. The same rewrite merges
  `MAIL_AUTOMODE_ENVIRONMENT`/`MAIL_AUTOMODE_ALLOW` (which name `fetch` and `--attach`, and
  never sanction sending secrets as a file or running a fetched one) into
  `autoMode.environment`/`allow` (a list it
  creates is `["$defaults", ours]`; in the operator's own it drops elements containing
  `[tmuxifier-mail]` and appends ours, never adding `$defaults`); an `autoMode` that is not an
  object or a list that is not all strings fails the merge closed. Only for a box `claude --version`
  of at least `AUTOMODE_MIN_CLAUDE` (2.1.228); below it or unreadable, `autoMode` is untouched and
  the ok result carries `note`. Test: `test/claudeAgentMail.test.js`.
  The `tmx` script: POSIX `sh`, curl over the socket, bodies only on curl's stdin, never
  evaluates an answer; the user commands (never `hook-wait`/`hook-ack`) take the calling pane from
  `TMUXIFIER_MAIL_PANE` when set, ahead of `TMUX_PANE`: a pane id replaces it and needs no `$TMUX`,
  `none` or anything malformed exits 2 with no request, and so does an unset or empty one under
  OpenCode (`OPENCODE` or `OPENCODE_TERMINAL` non-empty: `$TMUX_PANE` there is the first TUI's); `send`/`reply` are **never retried** once
  the request may have arrived (exit 3); with no socket file at all a user command says at once
  that messaging is not turned on for the box (exit 3, no retry), while a file that does not answer
  is retried. `hook-wait` follows its Claude Code via `/proc` (not `$PPID`, a dash wrapper that
  survives a `SIGKILL`ed Claude) and holds a per-pane lock whose every read and action goes
  through the decision table above `lock_decide`; `hook-ack` prints nothing and always exits 0.
  Both exit at once, the lock unread and nothing posted, under a Claude Code that has no
  controlling terminal and provably does not run under the pane's first process (`foreign`: a
  `claude -p` left in the background).
  `tmx send [--fresh [--project <name>]] <target> ["text"]`: options come before the target, `--project`
  needs `--fresh`, and `--fresh` refuses `box/session`, each exit 2 before any request; spelled
  without `=` so the OpenCode plugin's `TMX_ARGS_RE` allowlist stays as it is (pinned by
  `test/opencodeAgentPermission.test.js`). The skill's "A box with no agent" section says when to
  ask for a fresh worker. `--attach <path>` (send and reply, up to 5, before the target, also
  spelled without `=`): the attach fence (Load-bearing rules) runs on every path before any request,
  then the text is taken and one that is empty or only blanks is refused (exit 2, nothing
  uploaded; without files an empty text still goes to the server, which refuses it), then each
  file is uploaded from its real path on curl's stdin (`--data-binary @-`, never in argv; retried
  like a read), then the one send or reply goes out with `files=` (never retried).
  `tmx fetch <id>` is the one path an answer helps build (read the header): a temp file in the
  id's folder, the `X-Mail-Sha256` digest checked when `sha256sum`/`shasum` exists, `0600`, a
  rename to the checked name, then id-named folders more than about a week old
  (`find -mtime +7`) are pruned, so a folder goes only at a later fetch. The skill's
  "Sending a file" section carries the limits and the fence. Tests: `test/agentMailTmx.test.js`
  and `test/agentMailTmxFiles.test.js` (the real script against the real listener, on
  `test/helpers/tmxBench.js`).

### Agent workers

An interactive Claude Code that Tmuxifier starts on a box in its own tmux session, when a send
finds no agent on it, when a lead asks (`tmx send --fresh`) or when the operator picks **Start
Claude in <project>** (operator guide: "Starting an agent on a box that has none" in
`docs/agent-messaging.md` and "Agent workers" in `docs/boxes-and-setup.md`; design and build notes
`docs/superpowers/specs/2026-11-19-agent-workers-design.md`, `2026-11-21-agent-workers-build-notes.md`).
`index.js` builds the store and starter whether or not messaging is on (the operator's Start and
the Edit Box section need no messaging); a construction failure runs the server without them and
their routes answer 503. Interactive Claude Code only: no headless mode, no other agent.

- `agentWorkerRules.js` — pure: `PROJECT_NAME_RE`, `isWorkerDir` (the one definition of a safe
  directory, used on write and again by the starter), `normalizeWorkers` (explicit values are
  validated, never rewritten: 0-8 projects, `max` 1-8 default 3, `trust` and `mailStart` on only
  for a literal `true`), `workerSessionName` (the lowest free `worker-<project>-<n>`),
  `runningWorkers(panes)` (sessions by name prefix **and** any pane running `claude`, from pane
  rows, so a leftover shell does not use up the cap and a split worker counts once) and the closed `WORKER_MODES`/`WORKER_AGENTS` tables. Test:
  `test/agentWorkerRules.test.js`.
- `agentWorkerStore.js` — `data/agent-workers.json`, kept out of `boxes.json` on purpose (the box
  export and the device-readable `GET /api/boxes` never see it). The twin of
  `agentMailPolicyStore.js`: null-prototype map, mutations serialised on one chain and adopted
  only if they persist. A stored entry that no longer passes the rules is absent on load (one
  `console.error` line names the box and the rule), never handed to a starter. Test:
  `test/agentWorkerStore.test.js`.
- `agentWorkers.js` — `buildWorkerStartRemote` is the one remote script (`set -eu`; tmux, `[ -d ]`,
  the agent binary, the optional trust write, an exact-target `has-session`, then `new-session -d`
  running `exec "$SHELL" -ic 'exec claude'`: a plain `claude` command fails, tmux runs it with no
  rc files, so no `PATH` and no token); a run prints ONE `WORKER: <code>` result line (the first
  step that does not pass, `exists` or `started`), which `parseWorkerResult` allowlists. The
  trust write (`WORKER-TRUST:`; jq → node → python3) reads first and writes only when the key is
  not already `true`, never through a symlink, and a failed write never fails the start.
  `createAgentWorkers(…).start(box, { project, mode })` refuses in
  order (mode, setup running, no listing, project, the `max` cap: running workers counted from the
  poller's pane rows, `panesOf`, the session rows standing in without a complete pane listing), runs the script once and once
  more on `exists`, serialises per box, and never throws; its result is `{ ok, session, project,
  trust }` or `{ ok: false, code }` (`START_CODES`). It remembers its own starts for up to 60 s
  because the listing it reads lags them, and trusts the box's listing for them once two newer
  status reads have been applied (`listingSeq`), so a killed worker stops counting once the list
  shows it gone. Read its header before touching it. Tests: `test/agentWorkers.test.js`,
  `test/agentWorkerScript.integration.test.js`, `test/agentWorkerTrust.integration.test.js`,
  `test/agentWorkers.integration.test.js` (a real private tmux through
  `test/helpers/workerBench.js`, never the default tmux server).
