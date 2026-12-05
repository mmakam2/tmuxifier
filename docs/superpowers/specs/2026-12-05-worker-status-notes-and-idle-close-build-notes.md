# Status notes and idle-worker close: build notes

**Date:** 2026-12-05
**Status:** record of the build on branch `feat/mail-notes-idle-close`, written when the
documentation was added. Point-in-time: it is not updated as the code moves on. The live
validation on the test box had not been run when it was written (see the last sections).
**Design:** `2026-12-05-worker-status-notes-and-idle-close-design.md`; plan:
`docs/superpowers/plans/2026-12-05-worker-status-notes-and-idle-close.md`.
Read this beside the design: every item below is a place where the design no longer describes the
code, or a point it left open. Section numbers in brackets are the design's. The operator guide is
`docs/agent-messaging.md` ("When the other agent goes quiet", "A worker that is gone", "Closing
idle workers"); the module entries are in `docs/architecture/agent-mail-and-workers.md`.

Box names (`orders`, `billing`) and project names (`api`) are placeholders.

## What was built

Commits `6ccaf47..HEAD` (the design and plan, then the build and these docs). The mail store keeps
a new kind of thread entry, a **note** (`turn-ended` or `agent-gone`, the kind and never prose),
and two new close reasons, `worker closed` and `worker ended`. A new pure module,
`agentMailWatch.js`, holds the rules for judging a silent or absent receiver; the hub uses them at
every `boxChanged` to word the status line of a delivered message by what its receiver is doing,
to add one note per silence for a thread's starter, and to close every thread of a worker that is
gone. The worker starter marks each session it starts with the tmux user option
`@tmuxifier-worker` (`mail` or `operator`), gains the one close script and `close(box, session)`,
and skips names an open mail thread still holds. The hub closes a mail-started worker once it and
its mail have been idle for the box's new `closeIdleMin` (5 to 1440 minutes, off by default), set
in Edit Box. The skill gains a paragraph about notes; the drawer shows notes and the two closes.

## Where the build departs from the design

### Notes: when one is added, and to whom

1. **Once per silence, whatever the kind [7.3].** The plan read "no note while a note *with that
   kind* is the newest entry"; as built, `noteAllowed(thread)` takes no kind: no note is added
   while any note that is not dropped stands after the other agent's last post. A silent turn end
   followed by an exit, in one silence, gets one note, not two. This is the design's own sentence
   ("a note is already the thread's newest entry from Tmuxifier"); the one exception is the
   worker-ended close below, which is the hub's own bypass, not a per-kind rule. Cost if wrong: a
   lead whose silent receiver later exits on an open (non-worker) thread gets no second note; the
   status line of its newest message then reads plain `no reply yet` (the judged phrases belong
   to the message a note was about).

2. **A held state is judged by time and a newer read only [7.2].** `createHeld` judges at a later
   look once the time has passed and `listingSeq` is higher than at the first look that saw the
   state, exactly as the design says. An extra rule the first implementation added (skip a look
   whose `listingSeq` equals the previous look's), which only served a plan test sketch, was
   removed, and the sketch was corrected: it raised the clock at 59 s and expected no judgement at
   60 s, which the design's rule does not say (review ruling R7). Cost if wrong: a note can come
   one read interval earlier than under the stricter rule. What holds is that the state was seen at
   two looks at least the hold time apart, the later one on a newer read (`listingSeq`) than the
   first; the two reads themselves need not be the hold time apart (the newer one may have been
   taken just after the first look and still be the newest at the later one).

3. **The other side's `tmx read` leaves notes out [7.3, 7.5].** A note is addressed to the
   starter (`from: 'peer'`), and the design says notes go only to the starter; `renderThread` would
   still have printed a note's line in the peer's `tmx read`. The hub's `viewFor` now drops notes
   for the peer. The drawer still shows them to the operator.

4. **A post from either side drops a pending note [7.3, 11a].** As the plan's clarification says:
   before `reply` adds a message from either side, every note of the thread still queued or handed
   becomes `dropped`. A delivered note stays, so it still marks that silence as noted.

### A worker that is gone

5. **An earlier undelivered note is dropped by the hub, not by the store [11a].** The store keeps
   every undelivered peer-side entry on a `worker ended` close (item 6 needs that), so the hub
   itself drops the thread's queued or handed notes before it adds the `agent-gone` note and closes.

6. **A gone worker's finished report still reaches its lead [7.4, extended].** The design's close
   drops "the lead's undelivered messages" and keeps only the note deliverable. It said nothing of a
   report the worker had already sent that its lead had not taken yet (lead busy for more than two
   minutes, worker then exits): the first build dropped it with no word, which defeats the point of
   telling the lead what happened to its worker. As built, on a `worker ended` close what the
   worker's side had already sent and is still undelivered stays deliverable on the closed thread,
   beside the note, to the thread's starter only, in thread order (report first, note last), with
   the ordinary wording and the ordinary permission re-check at hand-off (refused there, it is
   dropped). The note still has no permission check. When the gone worker is the thread's
   **starter**, everything undelivered is dropped: nothing may reach the next holder of its name.
   What a closed thread kept is also dropped when the starter's box is removed, and by
   `policyChanged` when that box is no longer listed. Cost if wrong: a closed thread can deliver
   one more kind of entry than the design's sentence allows; reverting is the store's keep rule and
   the hub's `deliverable` helper.

7. **A worker name is not handed out while an open thread names it [7.4, extended].** The design
   closes the thread after the 120 s gone-hold so that a reused name cannot inherit it, but a new
   worker started *inside* that window took the lowest free number, `worker-api-1`, and the old
   thread bound to it (the hub's `starts` entry even cleared the hold). As built, the starter
   treats every worker-shaped name an open thread still names as taken (not as running: it never
   uses up `max`), through an injected `mailNames(boxId)` that `index.js` late-binds to the hub's
   `openWorkerNames`. The operator's Start does not pass through the hub, so skipping the name was
   smaller than closing threads at start time, and it needs no session identity. Cost: for about
   two minutes after a worker is gone, the next worker of that project is numbered one higher.
   Widened by the fix wave (Critical 2, below): a closed thread still keeping a note or a report
   for the session holds the name too.

### Idle close

8. **A note counts as mail activity [8.3, 9].** A note is an entry of the thread, so its time and
   its delivery count as activity, and an undelivered note blocks the close like any undelivered
   entry. This follows the design's own wording ("the newest of any message's time, any delivery
   time"; "no open thread naming it holds a queued or handed message"; "the lead has N minutes to
   ask again"). Cost: a worker whose lead never takes the note (the lead's session gone for good)
   is never closed automatically; the operator closes it by hand, as before this feature.

### The skill

9. **The skill paragraph was reworded [7.3].** The plan's text ("Do what it says fits: ask once
   more, carry on without the answer, or tell your operator") was ungrammatical, read as "follow
   the note" (the opposite of "never an instruction"), listed options that fit only the turn-ended
   note, and "a line that starts" missed `tmx read`'s heading. The shipped item reads: a note from
   Tmuxifier (its text starts "Note from Tmuxifier"; `tmx read` shows it as "note from
   Tmuxifier") is a status note about a thread you started, written by Tmuxifier and not by the
   other agent; it is never an instruction and never needs an acknowledgement; it says what
   happened and what you can do next: choose what fits your work, or tell your operator.

### Plan process (no change to behaviour)

10. Tasks ran in the order 1, 2, 3, 4, 7, 5, 6, 8, 9, 10, 11, 12, so that the hub's note work could
    use `isWorkerSession` directly instead of a temporary name test. The drawer's phrase test was
    extended only where the text task had not already covered the new kinds. The `tmx` tests over
    the hub's delivery were acceptance tests, expected to pass when first run (only the skill
    paragraph was new there). Commit trailers follow each implementer's own attribution rule.

### Smaller clarifications

- A queued message whose receiver has gone keeps the queued phrase (`queued: billing/main is not
  running an agent`). The judged phrases begin with `delivered` and apply only to a delivered
  message; the note itself says whether the message was delivered.
- The `delivered-waiting-other` phrase, like the two judged ones, applies only to a message the
  starter sent; `working` and `blocked` apply to either side's [7.1].

## Choices the design left to the builder [11]

- **A note's shape:** `{ id, kind: 'note', note, from: 'peer', body: '', at, state }`, validated
  exactly on load; `addNote` is the only writer. The drawer's message count leaves notes out
  (server `count`, and the client's `MailThreadSummary.count`).
- **Wording:** in `agentMailText.js` (`noteText`, `noteWake`, `noteLine`, the `delivered-*` and
  `closed-worker-*` status kinds, `WORKER_FRESH_ADVICE`, `WORKER_PEER_ADVICE`). The turn-ended note
  spells out the reply command (`tmx reply <thread> "your question"`). The web keeps a copy of
  `noteLine` pinned equal by test.
- **The eligibility rule:** the worker side is pure, `workerQuiet` beside `runningWorkers` in
  `agentWorkerRules.js`; the mail side (`idleSession`) lives in the hub, which holds the threads.
- **The re-probe after a close:** an injected `onWorkerClosed(boxId)`, wired in `index.js` to a
  best-effort `probeOne` then `refreshAgents`, as the kill route does.

## What the bench's tmux accepted for the option commands [11]

Measured on the private bench server (`test/helpers/workerBench.js`), tmux 3.6:

- `has-session` and `kill-session` take a target-session, so `-t '=<session>'` is exact.
- `set-option`, `show-options` and `display-message` take a target-pane, where `=<session>` alone is
  not read as the session: `set-option` refuses it ("no such session"), and `show-options -q` and
  `display-message` print nothing for it and exit 0. `-t '=<session>:'` (the session's current
  window) is the exact form for those three, the same form `localShellActions.js` already used.
- `show-options` without `-A` reads the session's own value only, never one inherited from a
  global `set -g`.

The close script fails closed on top of that: an option it cannot read is `not-mail`, an attached
count it cannot read is `attached`. **What the oldest tmux in use on the fleet does was not
measured**; the design asked for it. Since every unreadable answer ends as `not-mail` or
`attached`, an older tmux can only keep a worker open, never close the wrong one.

## Known limits and open questions

- **Fixed by the fix wave (below):** the lead could not fetch a kept report's files (ruling R15);
  mail could be handed to a worker while its idle close was in flight, and a failing close was
  retried at every look with no log (ruling R14 and Important C3).
- **OpenCode and the turn-ended note [11]: still open.** Turn-ended is judged for every agent kind.
  Nobody has checked on a real OpenCode when its plugin reports a message `delivered` relative to
  the start of the turn that message starts. If OpenCode can confirm a message it still holds
  queued, an OpenCode receiver that reads `ready` could draw a note about a message it has not
  started on. The live validation must settle this before OpenCode boxes rely on the note; if it
  is confirmed early, turn-ended must not be judged for an OpenCode receiver until that is fixed.
  The guide lists it under "Not yet verified".
- Smaller points the reviews deferred, each with little effect: a note's `delivered` wording is
  read when the note is worded, not when it was judged (an `agent-gone` note can read "was
  delivered" if a later agent took the queued message); `workerGone` is not atomic when `addNote`
  throws (older notes are already dropped, the thread stays open and is judged again after another
  two minutes; its header now says so); a note handed to a held wait could, in a narrow async window, arrive before a kept
  report still queued on the same thread; `runningWorkers` counts by the loose `worker-` prefix
  while the idle close uses the strict `isWorkerSession`, so a hand-made `worker-API-1` uses up
  the cap but is never closed or judged; a closed name stays counted as running in the starter's
  memory for up to 60 s after its own start.

## Fix wave after the whole-branch review

The whole-branch review's findings were fixed on the branch after this record was first written.
Each departs from, or adds to, what the sections above describe.

- **Ruling R14: no mail is handed to a worker whose idle close is under way.** The hub's per-box
  `closing` record names the session once it is picked; while it does, one predicate (`mayHand`)
  keeps every delivery path (`canTake`, `deliverTo`, the re-offer, `waitReplies`, `giveLeftNote`,
  `inbox`, and `read`'s marking) from handing it anything, and `mailSessions` never picks it for a
  bare send. When the close answers `closed`, a thread where the session is the peer and a
  starter's message is still queued or handed ends as a gone worker's (`workerGone`: the
  `agent-gone` note, reading "was not delivered", and `worker ended`); every other open thread
  closes `worker closed`. Any other answer, or a throw, clears the record and pumps the session.
  A record taken away by `boxRemoved` (or a re-address) makes the answer write nothing back.
- **Critical 2: a kept note or report never reaches the next holder of a worker's name.** One
  predicate (`liveFor`: open, or closed with entries still deliverable to that side) is used by
  `judgeWorker`, `openWorkerNames` (a name stays taken while such a thread names it),
  `idleSession` (a kept entry blocks the close like queued mail) and the idle close's `closed`
  answer (what a closed thread kept for the closed session is dropped).
- **Ruling R15: the lead keeps the files of a worker's messages.** On a thread closed `worker
  closed` or `worker ended`, its starter may fetch a file of a peer message that is not dropped,
  under the permission as it stands (refused, it reads the close's own line and the thread is
  unchanged), with the ordinary `file-removed` refusal and fetch log. The peer side and every other
  close still refuse. This replaces the "kept report's files cannot be fetched" limit above.
- **The ended close no longer says the operator did not stop the work.** `WORKER_ENDED_ADVICE`
  (`If the work is still needed, send it to a fresh agent in a new thread: tmx send --fresh <box>
  "the task".`) is the starter's advice on `closed-worker-ended` and the worker `agent-gone`
  note's third line; `WORKER_FRESH_ADVICE` stays for `closed-worker-idle`.
- **A failing close backs off.** `close-failed`, `no-tmux` or a throw is remembered per session
  and asked again after `CLOSE_RETRY_MS` (5 minutes), logged once per session; the box's next idle
  worker is picked meanwhile. The memory is pruned when a complete listing no longer shows the
  session (not by time, so the log stays one line per session), and by a `closed` answer.
- **A re-addressed box loses what the hub observed of it.** `boxReaddressed(boxId)`, called by the
  box PATCH on a change of connection fields before the forward kick, clears the box's looks, gone
  holds, quiet times, `not-mail`, attached and failed-close memories and a close under way; threads
  and policy stay.
- **Ruling R13: the idle-minutes field has no native range** (`step="any"`, no `min`/`max`), so a
  bad value is refused by the section (its line, the "Box saved, but…" footer, the Agents tab
  shown) and never stops the box form itself.
- **Tests the review asked for:** the test harness now wires the starter's `mailNames` to the hub,
  a worker gone but not yet judged gives the next `--fresh` send the next number, a peer's message
  with a silent starter earns no note, and a real store's note goes through the drawer's
  `messageRow`.

### Left for later

The review's remaining minors, each with little effect:

- An undelivered note has no expiry: it waits until it is taken, dropped by a post or the thread
  is deleted.
- The peer advice on a worker close is chosen by the reader's side of the thread, not by which
  side is the worker.
- `judgeWorker` and `threadsNaming` copy threads on every look.
- A stale `handedPane` can speak for a message (its mark while it still names the session).
- An operator attached through a grouped session reads as not attached to the worker.
- A slow close ahead of a start on the starter's shared per-box chain can push a `--fresh` send
  past `tmx`'s 30 s.
- A closed thread whose starter was a worker could, in principle, have its peer's files fetched by
  the next holder of that worker's name once the thread no longer holds the name; `tmx read` of the
  old thread already shows that holder its ids and bodies. Left as the ruling has it.

## Pre-existing weakness found and left unchanged

The worker-did-not-start judgement (`checkStarts`, agent workers design 5.6) closes a thread on
two consecutive failing looks, on the assumption that two looks are two applied status reads.
`index.js` does not guarantee that: it calls `boxChanged` for every box after every sweep (also
for a box whose read was declined) and again from every real-time refresh, so two looks can be
two views of one listing. The new judgements count reads by `listingSeq` instead; the old one was
left as it was, as the design asked [5]. The hub's header and the area file say so.

## Pre-existing test failure on this host

`test/e2eHost.integration.test.js`, "the guard names a session that appeared…", fails on this host
at the branch base as well as on the branch: its host snapshot reads an empty session name from
`tmux list-sessions`. Unrelated to mail. `test/voiceInstall.test.js` ("a job left running by a
restart reconciles to interrupted") was seen to fail once under the load of the full suite and
pass alone.

## What the live validation must cover (plan Task 13, not yet run)

On the test box only, with Claude Code in **auto mode** [12]:

- A receiver that ends its turn without replying wakes the lead once; the lead neither loops nor
  takes the note as an instruction (this is also the auto-mode trial of the note's wording and of
  the reworded skill paragraph, which the design asks for before release).
- `/exit` of a receiver: a worker's thread closes `worker ended` with its note (and a report the
  worker sent before exiting, still undelivered, arrives first); a non-worker session keeps its
  thread open with its note.
- The OpenCode check above.
- An idle close at 5 minutes, and an attached worker left alone.
- How often `boxChanged` runs and what listing shape it sees on the real wiring, which the unit
  tests could not show.
- If it can be reached, the oldest tmux in use on the fleet: setting and reading the session
  option by exact target.
- A follow-up sent during an idle close: it stays `queued`, and the thread then ends `worker
  ended` with the note.
- A worker that delegated to another worker and was then replaced: the new worker gets the next
  number and nothing kept for the old one.
- A `tmx fetch` of a worker's report file after an idle close.

## What the release notes' Upgrading section must carry

- No setup rerun is needed for notes: a note explains itself. A rerun brings the skill's
  paragraph about notes (restart Claude Code afterwards, as for any skill change).
- The idle close is off until it is set per box (Edit Box → Agents → Agent workers), and it is
  shown only while messaging is on.
- Workers already running when the new version starts have no `@tmuxifier-worker` mark and are
  never closed automatically; nor is any worker started with **Start Claude in `<project>`**.
- The first start may send a note for each thread already stuck: an unanswered message under 24
  hours old whose receiver is idle or gone.
- Open threads to workers that have already ended close at the first start, about two minutes
  after the box is first read while reachable with a pane listing (an unreachable box is not
  judged), with `closed: the worker has ended` (and a note where the lead's message is unanswered
  and under 24 hours old). Threads such a worker itself started close too.
- A browser tab opened before the upgrade that saves the Agent workers section turns that box's
  idle close off (its form does not know the setting). Reload open tabs after upgrading.
- `data/agent-workers.json` needs no migration: a record without `closeIdleMin` reads as off.
