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
   status line still says it.

2. **A held state is judged by time and a newer read only [7.2].** `createHeld` judges at a later
   look once the time has passed and `listingSeq` is higher than at the first look that saw the
   state, exactly as the design says. An extra rule the first implementation added (skip a look
   whose `listingSeq` equals the previous look's), which only served a plan test sketch, was
   removed, and the sketch was corrected: it raised the clock at 59 s and expected no judgement at
   60 s, which the design's rule does not say. Cost if wrong: a note can come one read interval
   earlier than under the stricter rule, the state having been seen on two reads at least the hold
   time apart.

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

- **A kept report's files cannot be fetched by the lead.** `tmx fetch` refuses on every closed
  thread, and a `worker ended` thread is closed, so the files of a report delivered under item 6
  are listed but the lead's fetch is refused (with the worker-close guidance). The operator can
  still download them from the Messages drawer. Left as is; stated in the guide.
- **Open at the time of writing (recommended before merge by the idle-close review; the final
  review may fix them):**
  - Mail can still be handed to a worker while its idle close is in flight: the delivery check does
    not know about a close under way. The fix suggested is to refuse delivery to a session whose
    close is running, so the message stays queued and the close drops it.
  - A close that keeps failing (`close-failed`, `no-tmux`) is retried at every look, with no log
    line and no back-off. The fix suggested is to log the first non-closed answer per session and
    back off as for `attached`.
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
  two minutes); a note handed to a held wait could, in a narrow async window, arrive before a kept
  report still queued on the same thread; `runningWorkers` counts by the loose `worker-` prefix
  while the idle close uses the strict `isWorkerSession`, so a hand-made `worker-API-1` uses up
  the cap but is never closed or judged; a closed name stays counted as running in the starter's
  memory for up to 60 s after its own start.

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
  after the box is first read, with `closed: the worker has ended` (and a note where the lead's
  message is unanswered and under 24 hours old).
- `data/agent-workers.json` needs no migration: a record without `closeIdleMin` reads as off.
