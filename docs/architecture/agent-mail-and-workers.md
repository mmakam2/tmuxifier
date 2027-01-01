# Agent messaging and agent workers

Module reference for Tmuxifier, one entry per module. Part of [docs/architecture](README.md);
the always-loaded map and the load-bearing rules are in `CLAUDE.md` / `AGENTS.md`. A living doc:
a change to a module updates its entry here in the same commit.

### Agent messaging

Claude Code and OpenCode sessions on different boxes send each other tasks and replies through
Tmuxifier, gated by a per-box policy (operator guide `docs/agent-messaging.md`; design and build
notes `docs/superpowers/specs/2026-11-14-agent-messaging-design.md`, `2026-11-15-…-build-notes.md`;
status notes and the idle close: `2026-12-05-worker-status-notes-and-idle-close-design.md` and
`…-build-notes.md`).
`index.js` builds it only when `config.agentMail` (`TMUXIFIER_AGENT_MAIL=off` builds none of it,
leaves the setup phase unwired, and a construction failure runs the server with messaging off;
the worker store and starter below are built either way, and the hub gets them, `paneMarksOf`,
`panesOf`, `sessionsOf` (session rows with `attached`), `listingSeq` (the poller's per-box count
of applied reads), `onWorkerClosed` (best-effort `probeOne` then `refreshAgents`) and
`mailInstalled` only when messaging is on; the starter's `mailNames` is late-bound to
`hub.openWorkerNames`, `[]` with no hub, and its `onStarted` to `hub.workerStarted`, nothing with
no hub); calls `forward.sync` and `hub.boxChanged` from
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
  drops the box's own; a list holds at most 200 boxes, `MAX_LIST`, else `too many boxes`), `isEnabled`, `mayStart(policies, fromId, toId)`. A thread between two boxes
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
  `worker did not start` (`WORKER_FAILED_REASON`), `worker closed` (`WORKER_CLOSED_REASON`, an
  idle close) and `worker ended` (`WORKER_ENDED_REASON`, a gone worker). **Notes**: an entry
  `{ id, kind: 'note', note, from: 'peer', body: '', at, state }`, `note` one of `NOTE_KINDS`
  (`turn-ended`, `agent-gone`): the kind, never prose (the words are `agentMailText.js`'s);
  validated exactly on load (a note names a known kind, is from `peer`, has an empty body; no other
  message has a `note` key), appended only by `addNote` on an open thread (queued, trimmed and
  `activeAt` as `addMessage`; `addMessage` cannot write one). A close drops everything undelivered,
  notes included, except the two worker closes (`worker ended`, `worker closed`), which drop the starter's undelivered messages and keep
  every undelivered entry of the peer's side (the worker's report, the note) for the starter; the
  hub drops those itself when the worker was the thread's starter. Not a debounced store: flushed
  through its own `whenIdle()`. **Files**: the store is the catalogue and holds no bytes. A message may carry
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
  wired in `index.js`). A thread's side is `{ boxId, session }` and may carry `gone: true`:
  `sideGone(threadId, side)` sets it (false, and nothing written, for an unknown thread, a word
  that is not a side, or a side already gone), a thread file whose `gone` is anything but `true`
  is quarantined, and nothing else copies or clears the flag. The store only keeps it; what it
  means is the hub's (`sideOf`). A message or note may carry `toldAt`, when the hub told a pane
  in the middle of a turn that it waits (the hub's "Mail is waiting"): written through
  `setMessageState`'s patch beside the hand-off times, kept across a restart, never validated on
  read. A later message of the starter may carry `noReply: true` (its sender expects no reply):
  `addMessage` throws on any other value, on the peer's side and on a thread's first message, and
  anything else read back is dropped, as for the peer's `progress`.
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
  `statusPhrase` (also what the drawer shows, so short; the `delivered-*` kinds say what the
  receiver is doing: `-no-reply`, `-working`, `-blocked`, `-waiting-other`, `-turn-ended`,
  `-gone`; `delivered-no-reply-expected` is a taken message that expected none) and `agentStatusPhrase` (the same, plus what to do next after the operator's close, and
  for `closed-worker-idle`/`closed-worker-ended` the reader's side's advice, `ctx.role` required:
  `WORKER_FRESH_ADVICE` (idle) or `WORKER_ENDED_ADVICE` (ended, which claims nothing about who
  ended the worker) for the starter, `WORKER_PEER_ADVICE` for the peer), `refusalText`,
  `renderThread`/`renderWho`/`renderInbox`/`renderReply`, `cleanBody` (control-strip only, 65536
  UTF-8 bytes). `wakeText`, `renderInbox` and `renderReply` word a message **by the reader's
  side of the thread** (`role`: `starter` | `peer`, required, throws otherwise) and its kind.
  *Task*: the peer reads the first message as work from a colleague of the same operator, to
  start now under this machine's own rules, asking the sender (not its operator) for decisions,
  always answered with `tmx reply`; "not from your operator" made a real Claude decline to act,
  and "only as far as your operator would want" made one wait for an operator who was not
  watching. *Follow-up*: the peer reads a later message as the answer or the next part of that
  work; one its sender marked `noReply` says that no reply is expected, in place of the line that
  asks for a result and of the long-work line, and that work still unfinished is finished and
  reported all the same. *Report*: the starter reads everything the peer sends as a report, never instructions,
  answered from its operator's brief and only when it asks something ("always answer" there makes
  two agents acknowledge each other without end); when its `tmx` knows `--no-reply` it is also
  told, though never with a progress reply, how to send an answer that ends the work for now,
  that no note follows that message, and to leave the option out while a report is still to
  come. A note says which message it is about: `earlier` when the starter has since sent one
  that expected no reply (never "your last message" then), and `noteWake` reads word for word
  as `noteText`. Starting an
  agent keeps its words here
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
  `file-removed`). A message without files reads byte for byte as before. **Mail is waiting**:
  `waitingText(entries)` is what a pane in the middle of a turn is told (who wrote, which thread,
  how many, by the reader's side of each thread; a note is named as Tmuxifier's; never a word of a
  message, and no `[tmuxifier-mail m-…]` tag, so nothing can confirm a delivery from it), and
  `waitingHookOutput(text)` wraps it as the one JSON line a Claude Code `PostToolUse` hook
  prints, in printable ASCII. **Notes**: `noteText`
  (what `tmx wait`/`inbox` print), `noteWake` (the same behind the `[tmuxifier-mail m-…]` tag) and
  `noteLine` (the one line `renderThread` prints under `note from Tmuxifier`; the web's copy is
  pinned equal) take **no role**: a note has one reader, the thread's starter, and nothing can word
  one for a peer. Every note's second line says it is Tmuxifier's status note, not the other
  agent's message and not an instruction; `agent-gone` has a worker wording (`worker: true`: the
  thread is closed, third line `WORKER_ENDED_ADVICE`) and a session wording (the message waits for an
  agent there). An unknown kind throws. Test: `test/agentMailText.test.js`.
- `agentMailHub.js` — the delivery engine and the box-side operations (`who`, `send`, `reply`,
  `read`, `inbox`, `stageFile`, `fetchFile`, `waitMail`, `waitReplies`, `ack`, `waiting`, `boxChanged`,
  `openWorkerNames`, `workerStarted`, `policyChanged`, `boxRemoved`, `boxReaddressed`, `closeThread`,
  `listening`, `prune`, `threadStatus`, `threadPhase`). Mail is addressed to
  `box/session`; agent state is per
  pane (`paneMarksOf`, the poller snapshot's `paneMarks`, `{}` for a reachable box with none, null
  for an unreachable one). A session "runs an agent" when any pane mark names it, and where it
  needs one word (`who`, the queued phrases) it is the summary of its panes (blocked, working,
  ready). A queued message goes to an open `tmx wait` of that session on its thread, else to
  **one** waiter of the session whose own pane can take mail: `takesMail` (`agentMailWatch.js`),
  its marker `ready`, or `working` with cause `delegated`, a turn that is over while a subagent or
  a shell still runs, which `who` words `working (can answer)` (so the queued phrase says
  `queued`, and `who` says `listening`, only for a waiter on a pane whose own marker names the
  session); the thread's permission is re-checked at every post, read, inbox,
  delivery and policy save, and a thread without it closes `permission withdrawn`. A new waiter of
  a pane ends the older ones of that pane, and re-queues what was handed on that pane or more than
  600 s ago. `pending` is a superset index of where undelivered mail may be, so `boxChanged` after
  every sweep reads only threads with mail for a session that can take it. Every held request
  settles exactly once. `send` checks the caller's own send switch before it looks the target up
  (a box that may not send learns nothing about which boxes exist) and asks the store for room
  last (`store-full` when 1000 threads are all open and active within the hour: a closed thread is
  dropped for room however recent); every close, the storage
  one included, goes through `endThread`, so waits on the thread end. `threadStatus(thread,
  viewer)`: for a participant (`tmx wait`'s lines) it is about the newest message **that side**
  sent, `nothing new since the last reply` when the other side's newest message has reached it;
  for `'operator'` (the browser) it is the thread's newest message, worded `reported-back` when that
  is a report the starter has (`threadPhase`). A reply the peer marked `progress` (`tmx reply
  --progress`: "started") is no answer: once the lead has it, the lead's line and the operator's are
  about the lead's own newest message, `no report yet`. An agent is told to send one (`DELEGATE`) only
  when its waiter or `tmx inbox` said it knows the option (`progress=1` on the request, `delegates` in
  the hub): a box whose setup was not rerun reads the older wording. A later message of the starter
  may carry `noReply` (`tmx reply --no-reply`, `reply(..., { noReply })`; from the peer the word is
  left out, as `progress` is from the starter): its receiver is told that no reply is expected, and
  once delivered it is skipped, like a note, in the starter's line and the operator's (never in the
  peer's, for which it is the message it received), in `judgedMessage` (which also says whether
  one was passed over, the note's `earlier`) and in the watch below; the answer to the
  `tmx reply` that sent it reads `delivered-no-reply-expected`. A
  lead is told of the option, where it is told how to answer a report, only when its waiter or
  `tmx inbox` said it knows it (`noreply=1` on the request, `knowsNoReply` in the hub).
  Notes are skipped in both, so a
  note never reads as an answer. A delivered, unanswered message says what its receiver is doing
  (`receiverState`: the `handedPane`'s mark while it names the session, else the session's
  summary): a live note after a starter's message (`judgedAs`) gives `delivered-turn-ended` /
  `delivered-gone`, then `working` / `blocked` (either side), then `delivered-waiting-other` for a
  starter's message whose ready receiver is itself the lead of a thread still waiting
  (`waitingOnOther` over `threadsNaming`), else `delivered-no-reply`. A closed worker thread reads
  by the viewer's side (`closedPhrase(thread, role)`), and the refusal of a reply or fetch on one
  (`closedText`) is that phrase alone, never the generic "do not start a new thread". `naming` is
  a superset index of which threads, open or closed, name each session (built from the store at
  creation, added to where `send` creates a thread, pruned on read), so nothing scans the whole
  store per session. **Starting an agent** (read
  the header before changing it): a bare target (`.` or a label alone) goes to a session that can
  take mail (a marked pane that `panesOf` shows running claude, opencode or unknown, any pane of
  the session; with no pane listing every marked session counts; never
  the caller's own; the configured session first, else the only one, else `several-agents`). With
  none, or with `send(…, { fresh })` (`''` the default project, else a project name), it starts a
  worker through the injected starter, only when the box's `mailStart` is on with a project and
  `mailInstalled` is true. Room in the store is asked before the start, and the boxes and policy
  are read again after it (box gone or permission withdrawn: refused, the worker stays up). A
  second bare send joins the box's pending bare start; `fresh` always starts its own. What the sender
  asked the work to run on (`model`, `effort`) launches the worker this send started and is stored on
  the message as `ask { model?, effort?, via }`: `launch` then, `subagent` for a session already there
  or a joined start, whose wake (`agentMailText.js` `askLines`) asks that agent to start its subagent
  with it. The
  in-memory `starts` list is judged at every `boxChanged`: a pane mark naming the session means
  up; 30 s without a pane of the session on `claude`, on two consecutive looks, closes its threads `worker did not start`;
  60 s on `claude` with no marker reads `queued-startup-prompt`. The two looks would mean two reads
  only if `boxChanged` ran at most once per applied status read, and it does not (index.js calls
  it for every box after every sweep, a declined read included, and from every real-time
  refresh): a known weakness, left unchanged (2026-12-05 build notes). Start refusals name the box
  by its label (the log keeps the typed target); a `workerStore.get` that rejects reads as a box
  that starts none. `who` lists the boxes a send can start an agent on. **Status notes** (read the
  header's "Status notes" block): `boxChanged`, after the starts, judges the WATCHED message
  (`watchedMessage`) of every open thread whose peer is on the box, through the `watching` superset
  index (receiver → open threads whose starter posted), one try/catch per thread; a state HELD
  (`createHeld`: the time passed AND `listingSeq` higher than at the first look; time alone with no
  clock) adds one note for the starter, `turn-ended` after 60 s ready on a delivered message (not
  while the receiver `waitingOnOther`; never about a `noReply` message, which stops being the
  watched one when it is delivered), `agent-gone` after 120 s `absent` (reachable, a pane
  listing, no mark, no agent pane, no `starts` entry; not for a worker-shaped session), only while
  `noteAllowed` (once per silence, any kind, derived from the thread). A note is delivered as a
  peer message to the starter (`pending`, an open `tmx wait`, a ready waiter, `tmx inbox`/`read`),
  worded through `entryText` → `noteWake`/`noteText`; the peer's `viewFor` leaves notes out; before
  `reply` adds a message from either side, every undelivered note of the thread is dropped. An
  undelivered note also expires: `expireNotes` drops one `NOTE_WATCH_MS` (24 h) old at every
  `boxChanged` over the box's `pending` threads (the starter's box is the one sure to hold it),
  before anything is handed, and once when the hub is built; open or closed threads alike, notes
  only, never an agent's message (issue #43: an untaken note held its worker open for ever and
  reached a later conversation of the lead's session). **Mail is waiting** (read the header's
  block): `waiting(caller, pane)` is what a Claude Code pane in the middle of a turn asks through
  its `PostToolUse` hook. It answers `{ waiting: true, text }` for entries addressed to the
  session that are `queued` (not `handed`), `WAITING_AFTER_MS` (30 s) old, and without `toldAt`
  or with one `WAITING_AGAIN_MS` (10 min) old, and only to a pane whose own marker names the
  session and cannot take mail (`takesMail` false, checked again after the hub's reads); what
  may be taken is decided as for `tmx inbox` (`takeable`, so an open thread whose permission is
  gone closes, and a closed worker thread's kept messages whose permission is gone are dropped).
  Of an entry it sets `toldAt` and nothing else: the entry stays `queued`, nothing is delivered
  or confirmed, and the turn's end hands it over as before. `toldAt` is set when the answer is
  made; nothing confirms the line, which is what the 10 min repeat is for. The text never
  carries a message; the sender's session name in it is the other box's, held to
  `SESSION_NAME_RE`. It is not a note: it is stored in no thread and either side may be told. **A
  worker that is gone** (`judgeWorkers`, before the notes): a worker-shaped session that `naming`
  lists, `absent` with no `starts` entry and a live thread, held 120 s under `gone:<box>:<session>`,
  ends every live thread naming it (`workerGone`; a thread is live while open or while it still
  has `deliverable` entries for that side, `liveFor`): undelivered notes dropped, an `agent-gone` note
  (worker wording) when the worker is the peer and the starter's message is unanswered, whatever
  `noteAllowed` says, then `endThread(…, 'worker ended')`; when the worker is the starter, what the
  close kept is dropped (`dropLeft`). A closed thread delivers only that (`deliverable`): on a
  worker close (`worker ended` or `worker closed`), the worker side's undelivered entries and the note, to the starter, in
  thread order; a kept message keeps the permission re-check at hand-off, the note has none.
  `workerGone` is synchronous but not atomic: if `addNote` throws, the stale notes stay dropped
  and the thread stays open, and a fresh hold judges it again. **Idle workers** (read the header's
  "Idle workers" block): `idleStep` keeps `quietSince` per worker session at every look
  (`workerQuiet`; an unreachable box or incomplete listing clears the box's), then, with a starter,
  a worker store, no close of the box under way (`closing`, per box `{ session }`, the session null
  until picked) and a session quiet for at least `CLOSE_IDLE_MIN`, records the close in `closing`
  and runs `closeIdle` as a floating promise: it reads `closeIdleMin`, picks again (`idleSession`:
  quiet N min, no `starts` entry, not remembered `not-mail`, nor `attached` or `shared` within 5 min, nor a failed
  close within `CLOSE_RETRY_MS` (5 min), no open thread naming it holding a queued or handed entry
  either way, notes included, no closed thread with entries still `deliverable` to it, every naming
  thread's newest activity N min old, not `waitingOnOther`), sets the picked session in `closing`
  and calls `workers.close`. From then until the answer nothing is handed to that session
  (`mayHand`, asked by `canTake`, `deliverTo`, `giveLeftNote`, `read`, `inbox`, `waitReplies`, and
  `mailSessions`, so a bare send does not pick it); a record that `boxRemoved` or `boxReaddressed`
  took away (or replaced) makes the answer write nothing back. `closed` ends every open thread
  naming the session: one where the session is the peer and a starter's message is still queued or
  handed ends as a gone worker's (`workerGone`, note and `worker ended`), every other `worker
  closed` (no note, nothing logged; its undelivered notes dropped first). A `worker closed` close
  keeps what the peer's side had sent, as `worker ended` does: where the session is the peer that
  is its own untaken report, which stays deliverable to the thread's starter (`deliverable`,
  `pending`); where it is the starter it is dropped at once (`dropLeft`). A closed thread still
  keeping entries for the session has them dropped (`dropLeft`); then `onWorkerClosed`. **A report
  its lead does not take** (issue #43): an undelivered message the worker itself sent keeps it from
  the close (`holdsWorker`) only while its addressee has not been `absent` for the box's idle
  minutes (`awaySince`/`trackAway`/`awayFor`: per box, for the sessions in `pending`, first seen
  time and listing clock, cleared by any look that is not `absent`, by an unreachable box, and by
  `boxRemoved`/`boxReaddressed`) and the message is under `REPORT_HOLD_MS` (24 h) old; an entry
  addressed to the worker and a note always hold. `not-mail` is remembered until a complete listing no
  longer shows the session, `attached` and `shared` for `ATTACHED_RETRY_MS` (5 min); `close-failed`, `no-tmux`
  or a throw from `workers.close` is remembered (`closeFailed`) and asked again after
  `CLOSE_RETRY_MS`, logged once per session (the entry goes when a complete listing no longer shows
  the session, or at a `closed`); anything else (`gone`, `setup-running`, and `busy`: a start of the
  box was queued or running, so the starter ran no close) does nothing and the next look asks
  again. When no close answers `closed`, the
  session is pumped so what queued during the close is delivered. `openWorkerNames(boxId)`: the
  worker-shaped sessions a LIVE thread names (`liveFor`: open, or closed with entries still
  deliverable to that session), which the starter treats as taken. `workerStarted(boxId, session)`
  (the starter's `onStarted`: it just started that worker name, having found no session under it):
  the session now under the name is no side of the threads that named its earlier holder. Each
  thread naming it that is still live for it ends as a gone worker's (`workerGone`), each side
  naming it is marked gone in the store (`sideGone`), and the thread leaves the name's `naming`
  and `pending` entries; the name's `quietSince`, `notMail`, `attachedAt`, `closeFailed` entries
  and its gone hold are dropped. `sideOf` never answers with a side marked gone (so `read`,
  `reply`, `fetchFile`, `waitReplies`, `inbox` and delivery treat the new holder as a stranger)
  and `indexNaming` leaves it out, also at boot. Synchronous, never throws; a name that is not a
  worker's does nothing. Not covered: a name handed out while messaging is off, a worker session
  made by hand, a start whose `started` answer was lost, and a start asked of another box record
  of the same machine than the one that holds its mail forward. A side is marked only after its
  thread is closed, which is why `judgeThread` and `waitingOnOther` (open threads only) may still
  compare a side by name. `boxReaddressed(boxId)` (the box
  PATCH, on a change of `host`, `user`, `port` or `proxyJump`, before the forward kick) forgets
  what the hub observed of the old machine: the box's looks, gone holds, `quietSince`, `notMail`,
  `attachedAt`, `closeFailed` and `closing`; threads, indexes and policy stay. **Files** (read the header's Files block before changing them):
  `stageFile` asks `agentCheck` (only a session running an agent uploads), then `files.stage`
  (refusals logged with the target `file <name>`, except the transient `stage-busy`).
  `send`/`reply` take `{ files }` (staged ids); `send` peeks them before a worker could start,
  and the stretch from `store.hasRoom` (send) or `files.take` (reply) to `addMessage` (take,
  `store.makeFileRoom` against `maxTotalBytes`, else `files-full`, then add) is **synchronous**
  and must stay so: an await there could store a message with only some of its files. A refusal
  that named ids deletes what the caller still had staged and what it had taken. `fetchFile` asks
  `agentCheck`, then the file must be on a message the caller can see (every miss, an unknown id
  and a dropped message of the other side included, is the one `not-a-participant`), the thread
  open and still permitted (`keepIfPermitted`: after Stop, no new fetch), or, the one closed-thread
  exception, a worker close (`worker closed`/`worker ended`) where the caller is the starter, the
  file is on a non-dropped peer message and `permitted` still holds (else the close's own
  `closedText`, the thread unchanged), the bytes held
  (`file-removed`); its `done()` records the fetch once, also when the file was removed for space
  after the listener opened it. `viewFor` withholds a dropped message's
  files from the side it never reached, as its body. `createAgentMailHub`'s signature must stay
  on one line: `test/opencodeAgentMailClient.test.js` regex-matches it in the source. Tests:
  `test/agentMailHub.test.js` (the status line), `test/agentMailHubDelivery.test.js`,
  `test/agentMailHubNotes.test.js` (each judgement needs its time and a higher `listingSeq`, once
  per silence, a pending note dropped by a post, a `tmx wait` ended by a note, no repeat after a
  reload, every case that is not noted, a gone worker's thread
  closing with its note and kept report), `test/agentMailHubNoReply.test.js` (the starter's word
  kept and the peer's left out, no note for the turn that ends on it, the note still written without
  the mark and for a task left open behind it, `agent-gone` while it is on its way and not after,
  each viewer's status line and the phase, both readers' wording, a middle agent no longer waiting),
  `test/agentMailHubWaiting.test.js` (told on, and again only
  after 10 min, a restart included, never under 30 s, never a pane that can take mail or whose marker
  names another session, the entry still `queued` and handed at the turn's end),
  `test/agentMailHubWorkers.test.js` (also the idle close: every condition blocks on its
  own, attach restarts the clock, the role-worded closes, `openWorkerNames`, mail during a close,
  the close-failed retry, `boxReaddressed`; and a name handed out again: `workerStarted` called
  directly and through the real starter, after a restart, with a thread still open, and the old
  thread not counting as the new worker's mail), `test/agentMailHubFiles.test.js` (also the fetch after
  a worker close).
- `agentMailWatch.js` — pure rules for judging a silent or absent receiver; no I/O, no clock of its
  own, imports nothing from the hub (which imports it). `watchedMessage(thread, now)` (the newest
  message the starter sent, while the peer has not answered it, under `NOTE_WATCH_MS` = 24 h;
  neither a note nor a reply marked `progress` ends the watch, and a message that expects no reply
  is passed over once its receiver has it, `noReplyTaken(m)`: `noReply`, from the starter,
  `delivered`. The header's "A message that expects no reply" says why the sender says it and why
  guessing it from the thread was dropped), `noteAllowed(thread)` (false while any non-dropped note stands
  after the peer's last post, whatever its kind), `judgedAs(thread, m)` (the kind of the newest live
  note after `m`, else null), `receiverState({ marks, panes, session, pane })` (`unknown`,
  `absent`, `unmarked` for an agent pane with no mark, or the state: the given pane's while its mark
  names the session, else blocked, then working, then ready; the hub's one copy of that summary
  rule), `waitingOnOther(threads, me, now)` and `createHeld()` (`check(key, on, ms, now, seq)`:
  true only once `on` has held since a first look, `ms` passed and `seq` rose; anything but
  `on === true` forgets the key). `NOTE_ENDED_MS` 60 s, `NOTE_GONE_MS` 120 s. Also
  `threadPhase(thread, now)` (`{ phase, reportedAt }`: `finished` when closed, or when the newest
  message, a `noReplyTaken` one aside, is the peer's, delivered `FINISHED_AFTER_MS` = 2 h ago or
  more; else `active`), a guess for
  the operator's thread list only and stored nowhere: nothing about delivery, a close or a worker's
  name may ask it. The hub exposes it at its own clock as `threadPhase(thread)`, and words such a
  thread `<box>/<session> reported back` for the operator, never for a participant. Test:
  `test/agentMailWatch.test.js`.
- `agentMailListener.js` — per-box `node:http` on a unix socket `data/mail/<12 hex>.sock` (the
  forward keeper names it from the box id and its connection fields). **The socket is the
  identity**: `caller.boxId` is the listener's own. `close()` destroys every connection and ends
  every held request. The wire format
  table is its header (GET params in the query, POST params only as form fields, a repeated
  parameter refused); every parameter is allowlisted before any hub call (`POST /v1/threads`'s
  optional `fresh` is empty or a `PROJECT_NAME_RE` name, else 400; its optional `model` and `effort`
  are words of `AGENT_MODELS` and `AGENT_EFFORTS`, else 400; an optional `progress` or `noreply` on a reply, a wait or an inbox is `1`, else 400; `files` on a send or reply is
  1-5 distinct `FILE_ID_RE` ids, else 400); 64 open / 32 held
  requests, then 503; a request that is not a file is refused over 256 KiB (413), and a wait
  names at most 16 threads (400). `GET /v1/waiting?session=&pane=%N` is `hub.waiting`, answered
  at once: 204, or 200 with the hook's JSON line (`waitingHookOutput`), which the box-side script
  copies and never builds. Files: `POST /v1/files` is dispatched before any body is read and streams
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
  exits 0 and does nothing. Its private `controlPathOf` has a deliberate copy in `sshControlPath.js`
  (`github-access.md`): change the two together. Same pid on `-O check` = nothing to do, except a nonce recheck every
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
  `hook-wait` with `asyncRewake`; `UserPromptSubmit`: `hook-ack`; `PostToolUse`: `hook-check`,
  no matcher, `timeout` 5, run only while `~/.tmuxifier-mail/tmx` exists, since `sh` on a missing
  file exits 2 and Claude Code shows that to the agent after every tool call), remove-then-append on the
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
  `claude -p` left in the background). `hook-check` runs after every tool call and prints either
  nothing or the one line `GET /v1/waiting` answered (checked to be one line holding the hook's
  one key and one JSON string, with nothing after the string), always exiting 0. In order: nothing with no socket file, under OpenCode's markers or with
  `TMUXIFIER_MAIL_PANE` set; nothing inside 30 s of the pane's last question (the stamp
  `~/.tmuxifier-mail/asked.<pane digits>`, read before stdin and with `date` as the only process
  started); nothing, and no new stamp, for a subagent's tool call (an `"agent_id"` key in the
  payload), a `foreign` Claude Code, or one that runs under the pane's own (`nested`: the
  agent-state hook's owner record, pid and start time, is one of its ancestors; with no record or
  no `/proc` it cannot tell and asks); then the stamp is written and one request waits 2 s at
  most.
  `tmx send [--fresh [--project <name>]] [--model <m>] [--effort <e>] <target> ["text"]`: options come
  before the target, a model or effort outside the lists is one line and no request, `--project`
  needs `--fresh`, and `--fresh` refuses `box/session`, each exit 2 before any request; spelled
  without `=` so the OpenCode plugin's `TMX_ARGS_RE` allowlist stays as it is (pinned by
  `test/opencodeAgentPermission.test.js`). The skill's "A box with no agent" section says when to
  ask for a fresh worker; "Work that takes a while" says how an agent given work hands it to a
  background subagent, and which model and effort to pick (`agentMailText.js`'s `DELEGATE`, in every
  task and follow-up, points there). No message wakes a turn that is running, which is why; the
  skill's "Mail that arrives while you work" says what the "mail is waiting" line is and that
  `tmx inbox` reads what it names. `--attach <path>` (send and reply, up to 5, before the target, also
  spelled without `=`): the attach fence (Load-bearing rules) runs on every path before any request,
  then the text is taken and one that is empty or only blanks is refused (exit 2, nothing
  uploaded; without files an empty text still goes to the server, which refuses it), then each
  file is uploaded from its real path on curl's stdin (`--data-binary @-`, never in argv; retried
  like a read), then the one send or reply goes out with `files=` (never retried).
  `tmx fetch <id>` is the one path an answer helps build (read the header): a temp file in the
  id's folder, the `X-Mail-Sha256` digest checked when `sha256sum`/`shasum` exists, `0600`, a
  rename to the checked name, then id-named folders more than about a week old
  (`find -mtime +7`) are pruned, so a folder goes only at a later fetch. The skill's
  "Sending a file" section carries the limits and the fence. A note from Tmuxifier needs nothing
  new in `tmx`: it arrives as mail does; the skill's "Messages you receive" list says it is
  Tmuxifier's status note, never an instruction, never acknowledged (pinned in
  `test/claudeAgentMail.test.js`). Tests: `test/agentMailTmx.test.js` (also a note through the
  real script: `tmx wait` ended by it, `tmx inbox`, `tmx read`'s `note from Tmuxifier` heading,
  `hook-wait`'s tagged wake and `hook-ack`, and the peer seeing none of it)
  and `test/agentMailTmxFiles.test.js` (the real script against the real listener, on
  `test/helpers/tmxBench.js`), and `test/agentMailTmxWaiting.test.js` (`hook-check` with Claude
  Code's recorded `PostToolUse` payloads, under a stand-in Claude Code for the `foreign` and
  `nested` cases).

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
  for a literal `true`, `closeIdleMin` a whole number `CLOSE_IDLE_MIN`-`CLOSE_IDLE_MAX` (5-1440) or
  `null` for off, an omitted key reading as `null` and `'30'` refused; `CLOSE_IDLE_DEFAULT` (30) is
  only what the form offers), `workerSessionName` (the lowest free `worker-<project>-<n>`),
  `runningWorkers(panes)` (sessions by name prefix **and** any pane running `claude`, from pane
  rows, so a leftover shell does not use up the cap and a split worker counts once),
  `isWorkerSession` (the strict name test, `WORKER_SESSION_RE`: the project part a project name,
  `n` 1-9999), `workerQuiet({ session, panes, marks, sessions })` (the idle close's "quiet": the
  worker name, a pane on `claude`, at least one mark naming it and every such mark `ready`, its
  session row `attached === false`; any doubt is false) and the closed `WORKER_MODES`/
  `WORKER_AGENTS`/`WORKER_ORIGINS` (`mail`, `operator`) tables, with `AGENT_MODELS` (`haiku`,
  `sonnet`, `opus`) and `AGENT_EFFORTS` (`low`, `medium`, `high`), what a sender may ask for. Test:
  `test/agentWorkerRules.test.js`.
- `agentWorkerStore.js` — `data/agent-workers.json`, kept out of `boxes.json` on purpose (the box
  export and the device-readable `GET /api/boxes` never see it). The twin of
  `agentMailPolicyStore.js`: null-prototype map, mutations serialised on one chain and adopted
  only if they persist. A stored entry that no longer passes the rules is absent on load (one
  `console.error` line names the box and the rule), never handed to a starter. A record written
  before `closeIdleMin` existed loads with it `null` (off). `clone` names the fields it copies: a
  field added to the record must be added there. Test: `test/agentWorkerStore.test.js`.
- `agentWorkers.js` — `buildWorkerStartRemote` is the one remote script (`set -eu`; tmux, `[ -d ]`,
  the agent binary, the optional trust write, an exact-target `has-session`, then `new-session -d`
  running `exec "$SHELL" -ic 'exec claude'`, with ` --model <m>` and ` --effort <e>` from those lists
  when the lead asked: a plain `claude` command fails, tmux runs it with no
  rc files, so no `PATH` and no token); a run prints ONE `WORKER: <code>` result line (the first
  step that does not pass, `exists` or `started`), which `parseWorkerResult` allowlists. The
  trust write (`WORKER-TRUST:`; jq → node → python3) reads first and writes only when the key is
  not already `true`, never through a symlink, and a failed write never fails the start.
  Right after `new-session` the script sets the session's user option `@tmuxifier-worker` to the
  start's origin (`mail` from the hub, `operator` from the browser's Start; looked up in
  `WORKER_ORIGINS` before it is quoted), `|| true`: a failed mark never fails the start, and such a
  worker, like one started before the mark existed, is never closed automatically. The option is
  the only record of who started a worker. `buildWorkerCloseRemote(session)` is the one close
  script: one `WORKER-CLOSE: <code>` line (`CLOSE_CODES`: `no-tmux`, `gone`, `not-mail`,
  `attached`, `shared`, `closed`), allowlisted by `parseWorkerCloseResult`, checking in order tmux, an exact
  `has-session -t '=<s>'`, `show-options -t '=<s>:' -qv @tmuxifier-worker` reading `mail` (the
  session's own value, never a global one), `#{session_attached}` 0,
  `#{session_grouped}:#{session_group_size}` reading `0:` or `1:1`, `list-windows -t '=<s>' -F
  '#{window_linked}'` reading 0 for every window, then `kill-session -t '=<s>'`; fails closed (an
  unreadable option is `not-mail`, an unreadable count `attached`, an unreadable group or window
  listing `shared`). `shared` is a window another session also holds (a grouped session,
  `link-window`): a client there is not in the worker's `session_attached`, and the kill would
  leave the window and its agent running in that session, so such a worker is left alone attached
  or not. Both reads are needed: up to tmux 3.5a `window_linked` is 0 for every window of a
  grouped session, from 3.6 it is 1 (measured on both; the header has the source reading). On the
  bench's tmux 3.6 `set-option`/`show-options`/`display-message` need `-t '=<s>:'`: `=<s>` alone
  is refused or prints nothing there. `createAgentWorkers(…).start(box, { project, mode, origin })`
  refuses in
  order (mode, setup running, no listing, project, the `max` cap: running workers counted from the
  poller's pane rows, `panesOf`, the session rows standing in without a complete pane listing), runs the script once and once
  more on `exists`, serialises per box, and never throws; its result is `{ ok, session, project,
  trust }` or `{ ok: false, code }` (`START_CODES`). It remembers its own starts for up to 60 s
  because the listing it reads lags them, and trusts the box's listing for them once two newer
  status reads have been applied (`listingSeq`), so a killed worker stops counting once the list
  shows it gone. Names a live mail thread still holds (injected `mailNames(boxId)`, the hub's
  `openWorkerNames`) count as taken, never as running, so a new worker never inherits an old
  thread's mail; a throw or a non-array is no names. Each start whose script answered `started`
  is reported once, synchronously and before `start` answers, to the injected
  `onStarted(boxId, session)` (the hub's `workerStarted`); a throw from it is logged and never
  fails the start, and an `exists` or a failed start reports nothing. A start notes when it was
  asked and begins a script run only if that run can still end within `START_ANSWER_MS` (26 s,
  inside the 30 s a lead's `tmx send` waits) of that moment; otherwise it answers `busy`, which
  always means nothing was started (issue #45: a send that timed out on the lead's side used to
  start its worker anyway, and the repeated send a second one). `close(box, session)` → `{ ok: true }` or
  `{ ok: false, code }` (`bad-session` before anything runs, `busy`, `setup-running`, a `CLOSE_CODES`
  entry, `close-failed`), on the same per-box chain as `start` (`CLOSE_TIMEOUT_MS` 12 s), never
  throws; it decides nothing about idleness (the hub does). A close never waits: asked while
  anything of the box is queued or running on the chain it answers `busy` at once and nothing
  reaches the box, because a close names its worker by session name only and a start ahead of it
  could hand that name to a new worker (issue #49). Read its header before touching it.
  Tests: `test/agentWorkers.test.js` (origin, close codes, `worker-api-1` vs `worker-api-10`, the
  shared chain and the `busy` close, the start's answer time, `mailNames`, `onStarted`), `test/agentWorkerScript.integration.test.js` (the mark and the close
  script on a real tmux), `test/agentWorkerTrust.integration.test.js`,
  `test/agentWorkers.integration.test.js` (start and close over real ssh; a real private tmux
  through `test/helpers/workerBench.js`, never the default tmux server).
