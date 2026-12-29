import { SESSION_NAME_RE } from './sshCommand.js';
import { mayStart } from './agentMailPolicy.js';
import { STORAGE_REASON, WORKER_FAILED_REASON, WORKER_CLOSED_REASON, WORKER_ENDED_REASON } from './agentMailStore.js';
import { agentKindOf } from './agentKind.js';
import {
  receiverState, judgedAs, waitingOnOther, watchedMessage, noteAllowed, noReplyTaken, createHeld, takesMail, threadPhase as phaseOf,
  NOTE_ENDED_MS, NOTE_GONE_MS, NOTE_WATCH_MS,
} from './agentMailWatch.js';
import { isWorkerSession, workerQuiet, CLOSE_IDLE_MIN, CLOSE_IDLE_MAX } from './agentWorkerRules.js';
import { START_CODES, MAIL_ORIGIN } from './agentWorkers.js';
import { MAX_FILES_PER_MESSAGE } from './agentMailFiles.js';
import {
  cleanBody, bodyProblem, statusPhrase, agentStatusPhrase, refusalText, renderThread, renderWho, renderInbox, renderReply, wakeText, attachedLines,
  noteText, noteWake, waitingText,
} from './agentMailText.js';

// The agent-mail hub: what a coding agent on a box can ask of the backend (design 6.5). The
// per-box listener (agentMailListener.js) and the browser routes call exactly these names; the
// box a request comes from is the listener's identity, so `caller.boxId` is trusted and
// `caller.session` is a claim checked against the backend's own agent markers.
//
//   caller everywhere is { boxId, session }
//   who(caller)                    sessions this one may start a thread with, and boxes it may
//                                  start an agent on
//   send(caller, target, body, { fresh, files, model, effort })
//                                  the caller's send switch, then the target, the policy and
//                                  room in the store; new thread, first message queued. May
//                                  start a worker for it (below). `files`: staged file ids (Files)
//   reply(caller, threadId, body, { files, progress, noReply })
//                                  a post by a participant
//   stageFile(caller, { name, size }, readable)
//                                  an upload: the file is staged for the caller (Files, below)
//   fetchFile(caller, fileId)      a file of a message the caller can see (Files, below)
//   read(caller, threadId)         the whole thread; the caller's messages become delivered, and a
//                                  dropped message addressed to it shows as [not delivered]; the
//                                  peer's view leaves notes out (Status notes, below)
//   inbox(caller)                  undelivered messages for the caller; they become delivered
//   waitMail(caller, pane, signal) the waiter's held request (design 6.7): { text, messageId } or
//                                  { idle: true } after `holdMs` / on abort / when the box goes
//   waitReplies(caller, threadIds, timeoutMs, signal)
//                                  `tmx wait`: { got: true, text } with the replies, or
//                                  { got: false, text } with one status line per thread
//   ack(caller, messageId)         the prompt hook's confirmation of a handed message
//   waiting(caller, pane)          a pane in the middle of a turn asks whether mail waits for its
//                                  session: { waiting: true, text } for what it has not been told
//                                  of in the last 10 minutes, else { waiting: false } (Mail is
//                                  waiting, below)
//   boxChanged(boxId)              the box's markers were re-read (sweep, real-time refresh): starts
//                                  are checked, gone workers and silences judged (Status notes, A
//                                  worker that is gone, below), idle workers looked at (Idle
//                                  workers, below), mail offered
//   openWorkerNames(boxId)         the worker names of the box a live thread still names (open, or
//                                  closed and holding something kept for that name as starter), which
//                                  a new worker must not take (Idle workers, below)
//   workerStarted(boxId, session)  the starter handed that worker name out: the session now under it
//                                  is no side of the threads that named the earlier holder (A worker
//                                  name handed out again, below)
//   policyChanged()                closes every open thread whose permission is gone; drops what a
//                                  closed thread kept for a starter whose box is no longer listed
//   boxRemoved(boxId)              closes the box's threads, drops what closed threads kept for its
//                                  starters, ends its waiters
//   boxReaddressed(boxId)          the box's host, user, port or jump host changed: drops what the hub
//                                  observed of it (quiet times, the close memories, holds, a close
//                                  under way), as boxRemoved does; threads and policy stay
//   closeThread(threadId, reason)  the operator's close (or a close for another reason the store
//                                  knows); false for an unknown or closed thread
//   listening(boxId)               { [session]: connected waiters }
//   prune()                        the store's retention, through the hub's close (below)
//   threadStatus(thread, viewer)   where a thread stands, as one status phrase. `viewer` is
//                                  'starter' or 'peer' for that participant (an agent: the phrase
//                                  is about ITS newest message, see the function), anything else
//                                  for the operator (the thread's newest message, short phrases).
//                                  Notes are skipped (The status line, below)
//   threadPhase(thread)            { phase: 'active' | 'finished', reportedAt }, for the operator's
//                                  thread list only (agentMailWatch.js `threadPhase`, at this clock)
//
// Agent state is per PANE (pane-level design 8.1): `paneMarksOf(boxId)` is the box's
// `{ '%N': { session, state, cause, ts } }` (null-prototype in production, read with own keys
// only), `{}` when the box is reachable with no marker, null when it is unreachable. Mail stays
// addressed to `box/session`. A session "runs an agent" when any pane mark names it
// (`mark.session === session`): a live marker, not the dashboard's `present` flag (design 6.5).
// Where a session needs one state word (who, the queued phrases) it is the summary of its
// panes: blocked, then working, then ready (`who` shows ready as idle, and a working session with a
// pane that is between turns while its background work runs as `working (can answer)`). That rule has one copy,
// agentMailWatch.js's `receiverState`, which `sessionState` and the status line both call.
// who/send/reply need a running agent; read/inbox need only a valid name, so an agent that has
// just exited can still collect what was sent to it.
//
// A send to a BARE target (`.` or a box name alone; agent workers spec 5.3) picks its session
// among those that can take mail: a session with a pane mark whose pane (`panesOf`, the
// snapshot's pane rows) runs claude, opencode or something unknown, any pane of the session and
// not only its active one; Codex, pi and agy write markers but run no mail waiter. A marked pane
// the listing does not show is of unknown kind. With no pane listing (`panesOf` null) every
// marked session counts. The caller's own session never does. The configured session wins when
// it is one, else the only one; two or more is `several-agents`. An explicit `box/session` or
// `./session` keeps the plain marker test.
//
// A send STARTS A WORKER (agent workers spec 5.3) when a bare target finds no session that can
// take mail, or when it asks for one (`fresh`: '' for the box's default project, else a project
// name; `undefined` is not asking, and `fresh` with a `box/session` target is `fresh-needs-box`).
// Every check above still comes first, in its order. A bare send first joins the box's pending
// bare start, the newest worker a bare send started that has no marker yet, or one still being
// started: two bare sends arriving together get one worker and two threads. A fresh send always
// starts its own. Otherwise, in this order: no starter (`workers`/`workerStore` null, or a
// `workerStore.get` that rejects, logged with console.error) or the box's `mailStart` off is
// `workers-off` for fresh and, for a bare name, `no-agent` as before (`no-other-agent` on the
// caller's own box, where `no-agent` would name the configured session, possibly the caller's
// own); the box's mail tools not installed (`mailInstalled`) is `mail-not-set-up`, since a
// worker with no waiter hook could never take the message; no room in the store is
// `store-full`, asked before the start so a refusal starts nothing; then the starter
// (agentWorkers.js), whose refusals each have their own wording (`bad-mode` and anything unknown
// read `start-failed`; `busy` is a start the starter did not begin because it could no longer
// answer inside the 30 s the lead's `tmx send` waits, so nothing was started and the lead may
// send again). The refusals of this paragraph name the box by its label, not by what
// the caller typed (a `.` would read as "."); the refusal log keeps what was typed. After the
// start the store is asked for room again, right before the thread is made; a `store-full` then
// leaves the worker up (the operator sees it). The message is queued for the worker and reaches
// it through the delivery below, unchanged: the worker's own SessionStart arms its waiter and
// its first marker lets the hub hand it over.
// `starts` keeps, in memory only, each start the hub made: { boxId, session, threadIds, at, bare,
// stuck }, `at` being when the start returned. A box whose record has `mailStart` on but no
// project starts nothing: a bare send there is `no-agent` (`no-other-agent`) and a fresh one
// with no project name `workers-off`; `no-project` is only for a project named and not there.
// `model` and `effort` (already words of the closed lists: the listener checks them) are what the
// sender wants the work to run on. The start this send itself begins is launched with them, and the
// message records `via: 'launch'`; for a session that is already there, or a start this send only
// joins, they are recorded `via: 'subagent'`, and the wake asks that agent to use them.
// Once the start resolves, `send` reads the boxes and the policies again: a box no longer listed
// is `unknown-box`, a pair `mayStart` no longer allows is refused with its code, and either way
// the worker is left up and no thread is made. A joined entry that a `boxChanged` during those
// reads judged failed and dropped, with still no marker for its session, is `start-failed`, and
// no thread is made: its own threads were closed by that look, and one made now would stay open
// on a worker nobody watches. Nothing awaits between that check and the thread's entry in
// `threadIds`. `no-other-agent` names the box by its label.
// `who` also lists each box the caller may start a thread with (`mayStart`, the caller's own box
// included) that is reachable and where a send could start an agent (the `canStart` test and
// `mailInstalled`), as `{ box: <label>, projects: <names in order> }`, after the session rows
// (`renderWho`). An unreachable box lists nothing, a starter line included.
//
// A worker that does not come up (agent workers spec 5.6). `boxChanged(boxId)` first looks at
// each `starts` entry of the box, with no timer of its own: the server calls it for every box
// after each sweep and after every real-time marker refresh. Age is `now() - at`.
//
//   what the box shows                                    what happens
//   a pane mark naming the session                        the entry is dropped (it is up)
//   no pane listing (`panesOf` null)                      nothing
//   age >= WORKER_FAIL_MS, the session not listed, or     on two consecutive looks: each thread
//     listed with no pane running claude                  of the entry is closed
//                                                         WORKER_FAILED_REASON, one refusal
//                                                         logged per thread closed (from its
//                                                         starter, target the box label; none
//                                                         for one already closed); the entry
//                                                         is dropped
//   age >= WORKER_STUCK_MS, a pane on claude, no marker   `stuck`: a start-up prompt holds it
//
// Two looks, because `age` is the entry's age at the look, not the listing's: a sweep that read
// the box before the start can finish 30 s after it. The first failing look only sets
// `failedSeen`; any look that does not find it failing (a claude pane, no listing, too young)
// clears it. The second look is meant to read a newer listing, by the poller's ordering rule
// (statusPoller.js): a read is applied only if it STARTED after the previously applied one was
// applied. That would hold only if `boxChanged` ran at most once per applied read, and it does
// not: index.js calls it for every box after every sweep (a box whose read was declined
// included) and again from the real-time refresh, so two looks can be two views of one listing.
// The status notes below therefore count reads by `listingSeq`, not looks; this table still
// counts looks. `boxRemoved` drops the box's entries and its bare start under way; a start under
// way when its box is removed is not recorded.
//
// An entry may hold no thread (the store filled after the start); it is dropped the same way,
// with nothing to close. While an entry is there and the session has no marker, a queued
// message for it reads `queued-starting`, or `queued-startup-prompt` once stuck. After a restart
// there are no entries: it reads `queued-no-agent` until the marker appears or the operator
// closes the thread, and delivery needs nothing from the entry.
//
// Everything a request carries is box output. Session names are validated, never rewritten;
// the typed target is control-stripped and cut to 200 characters before it reaches any text
// or the refusal log, and is matched as typed. Every word an agent reads comes from
// agentMailText.js. A refusal from a caller that fails validation is answered but not logged:
// the log records a sender, and an invalid claim is not one.
//
// Delivery (design 6.7, pane-level design 8.1). A queued message for a session goes, oldest
// first, to an open `waitReplies` of that session on its thread (state `delivered`), else to ONE
// connected waiter of that session whose OWN pane's marker names the session and can take mail
// (agentMailWatch.js's `takesMail`: `ready`, or `working` with cause `delegated`, a turn that is
// over with only a subagent or a shell still running; state `handed`, with
// `handedAt`/`handedPane`), the longest-held such waiter first. An idle
// agent takes mail while a sibling pane of its session works; a waiter whose pane has no marker
// (or one in a turn, or blocked, by a subagent's dialog too) is never handed anything, so it is not what the queued
// status calls listening (`who` calls a waiter listening once its pane's marker names its
// session, whatever the state). Either way the thread's
// permission is re-checked at that moment, and a thread whose permission is gone is closed
// instead. A worker close (`worker ended`, `worker closed`) keeps the worker side's undelivered entries for the starter: the
// note has no permission to re-check, and a kept message refused at that moment is dropped, the
// thread being closed already (A worker that is gone, below). `ack` confirms a handed message; a
// waiter
// that connects puts back to `queued` the session's handed messages that were handed on its own
// pane or more than REOFFER_MS ago, so a wake lost inside a dying Claude Code is offered again.
// It also ends, idle, any older held waiter of the same session and pane: the box runs one
// waiter per pane, so an older one is an orphan and must not be handed anything. The check runs
// when a message is queued (synchronously, inside send/reply), when a waiter or a reply wait
// connects, and on `boxChanged`. Nothing is handed to a session whose idle close is under way
// (`mayHand`, Idle workers below).
//
// Every held request (waiter or reply wait) settles exactly once: whichever of delivery, its
// timer, its abort signal, or its thread's close (box removal for a waiter) comes first. Settling
// clears the timer and the abort listener and takes it out of its registry in the same
// synchronous step, so nothing can be handed to a request that has already answered.
//
// Mail is waiting (2026-12-28). Delivery above hands nothing to a pane in the middle of a turn, and
// that stays so. But a lead that keeps working on its own task for an hour never learned that its
// workers had reported: on the first production run one turn ran 77 minutes, reports were read only
// because the lead polled, and a correction and four questions sat queued for 52 and 27 minutes. So
// a pane in a turn is TOLD that mail waits, and nothing more. Its own PostToolUse hook asks
// (`tmx hook-check`, at most every 30 s and only for the main agent's tool calls: tmuxifier-mail.sh),
// and `waiting(caller, pane)` answers `{ waiting: true, text }` when all of this holds, else
// `{ waiting: false }`:
//   - the caller and the pane are well formed, and the pane's OWN marker names the caller's session
//     and cannot take mail (`takesMail` is false: a turn is running, or a dialog is open while the
//     main agent still calls tools). A pane that can take mail is handed it by its waiter instead;
//     one with no marker is told nothing, as it is handed nothing;
//   - nothing forbids handing to the session (`mayHand`);
//   - an entry addressed to the session is `queued` (not `handed`: that one is on its way to another
//     pane of the session), was posted WAITING_AFTER_MS ago or more (30 s: a turn that is about to
//     end takes its mail the ordinary way, with no line first; the age is the entry's, so a hand-off
//     that came back to `queued` is told on at once), and has no `toldAt`, or one WAITING_AGAIN_MS
//     (10 min) old. What may be taken is decided as for `tmx inbox` (`takeable`), with what that
//     does: the thread's permission is re-checked, an open thread whose permission is gone is
//     closed, and a closed worker thread's kept messages whose permission is gone are dropped.
// Each such entry then gets `toldAt` (kept with the message, a restart included) and STAYS
// `queued`: nothing is delivered, nothing is confirmed, and the turn's end hands it over exactly as
// before unless the agent read it meanwhile with `tmx inbox`, `tmx wait` or `tmx read`.
// `toldAt` is set when the answer is made, not when the agent has read it: nothing confirms the
// line. One that never arrived (the request reached the hub through a forward too slow for the
// hook's 2 s, or Claude Code ended the hook) is therefore marked told, which is why an entry is
// told on again after 10 minutes while it still waits and the turn still runs. That repeat is also
// the only reminder a turn that runs for an hour gets.
// The text (`waitingText`) names count, sender and thread by the reader's side of each thread and
// carries no word of any message. What it does carry from elsewhere is the sender's name: the box
// label, which is the operator's, and the session name, which is chosen on the other box and held
// to SESSION_NAME_RE (64 of `[A-Za-z0-9_-]`), as in every wake and in `tmx who`.
// It is Tmuxifier's own word, like a note, but it is no thread entry and either side may be told:
// a worker in a turn learns that its lead wrote, too. Claude Code only: OpenCode's plugin asks
// nothing, and a box whose `tmx` predates this never asks either. Who asks is decided on the box
// (tmuxifier-mail.sh, `hook-check`): the hub tells whatever pane the request names, when that
// pane's marker fits.
//
// The storage bound (design 6.3, agentMailStore.js's header). The store holds at most 1000
// threads, and it is the hub that keeps it there, because closing an open thread to make room
// must end the waits on it like any other close: `prune()` (once when the hub is created, which
// is boot, and daily from index.js) and `store.hasRoom` before every new thread both close
// through `endThread` with the reason `storage limit`. A send that finds no room even so (every
// thread active within the hour: a flood) is refused `store-full` and logged like any refusal.
// A caller refused by the first policy check never prunes. A send that starts a worker asks for
// room before the start, so a permission withdrawn during the start is refused after a prune.
// It is not the last step of a send with files: `files.take` and `store.makeFileRoom` come after
// it (Files, below), so a `file-not-staged` or `files-full` refusal can follow a prune.
//
// `pending` is the hub's index of where undelivered mail may be: per recipient session, the ids
// of threads that may hold a `queued`/`handed` message addressed to it. It is a SUPERSET: built
// from the store once, when the hub is created (the store must be loaded by then), an id is added
// on every message and note the hub queues (the hub is the only writer of both), and an id is
// removed only after reading that thread from the store and finding nothing deliverable for that
// session (the thread gone, or closed with nothing kept for that session as its starter), or when
// the session's name is handed to another worker (`workerStarted`). So the hot
// paths (boxChanged after every sweep, a waiter connecting) copy only the threads that have mail for
// that one session, and only when someone
// can take it; read/inbox delivering behind the index's back just leaves an entry to drop later.
//
// `naming` is the hub's index of which threads name a session: per box and session, the ids of
// every thread, open or closed, with that session on either side, a side marked gone left out (A
// worker name handed out again, below). Also a SUPERSET: built from the
// store once, when the hub is created (after the boot prune), an id is added wherever the hub
// creates a thread (`send` is the only place: a worker start makes its thread there too), and an
// id is dropped only when `threadsNaming` reads it and the store no longer has the thread (pruned
// or deleted), or when `workerStarted` takes the thread from a name handed out again. Nothing ever scans the whole store to answer "which threads name this session".
//
// The status line (worker status notes spec 7.4): what `threadStatus`, `tmx wait`'s lines, a
// send's answer and the operator's drawer say about a message. A queued one says why (queued
// phrases above). A DELIVERED one, still unanswered, says what its receiver (the other side of the
// thread from its sender) is doing, first match wins:
//
//   a live note after a message the starter sent (`judgedAs`)   `delivered-turn-ended` /
//                                                              `delivered-gone`
//   the receiver's state (`receiverState`, judged by the pane   `delivered-working` /
//     that took the message, `handedPane`, while its mark      `delivered-blocked`
//     names the session; else the session's summary)
//   a starter's message, the receiver `ready` and itself the    `delivered-waiting-other`
//     lead of an open thread still waiting (`waitingOnOther`
//     over `threadsNaming(receiver)`)
//   anything else (unreachable, unmarked, absent, ready)       `delivered-no-reply`
//
// The operator alone reads `reported-back` in place of these when the thread's newest message is a
// report its lead has (`threadPhase`): there is nothing left for anyone to reply to.
//
// Notes (agentMailStore.js) are Tmuxifier's own entries, never an agent's word: `threadStatus`
// skips them when it picks the thread's newest message and the viewer's own, so a note never
// reads as an answer (`nothing-new`), and what it says shows on the message it judged. Nothing in
// the hub words a note as mail (Status notes, below).
//
// Status notes (worker status notes spec 7.2, 7.3, 11a). `boxChanged(boxId)`, after the starts and
// before the delivery check, judges the box's gone workers (A worker that is gone, below), then the
// WATCHED message (agentMailWatch.js `watchedMessage`: the newest one the starter sent, unanswered,
// under 24 h old, a message that expects no reply and that its receiver has aside) of every open thread whose receiver (`peer`) is on that box, and may add one note
// to the thread for its starter. A throw about one thread is logged and the look goes on with the
// box's other threads:
//
//   turn-ended   the message is `delivered`, the receiver reads `ready` (`receiverState`, judged
//                by `handedPane` while its mark names the session, else the session's summary)
//                and is not waiting on a thread of its own (`waitingOnOther` over
//                `threadsNaming(receiver)`); held NOTE_ENDED_MS (60 s). Never about a message
//                its lead sent with `noReply`: delivered, it is no longer the watched one
//                (agentMailWatch.js, "A message that expects no reply")
//   agent-gone   the message is `queued`, `handed` or `delivered`; the receiver is `absent` (box
//                reachable with a pane listing, no mark names the session, no pane of it runs an
//                agent); no `starts` entry for the session (it is still starting); not a worker
//                session (`isWorkerSession`: its threads close instead, below); held
//                NOTE_GONE_MS (120 s)
//
// "Held" (agentMailWatch.js `createHeld`): the state is first seen at one look, and judged at a
// later look once the time has passed AND the box's `listingSeq` is higher than at that first
// look, so looks at one read judge nothing however many there are: the hub is called more often
// than once per applied read (above). With no clock (`listingSeq` null) time alone judges. Any
// look that does not match clears the hold: a working or blocked receiver, an
// unreachable box (`unknown`), an unmarked agent pane, a reply, a note already standing. A note is
// added only while `noteAllowed`: once per silence, whatever its kind, derived from the thread, so
// a restart repeats nothing.
// The holds are keyed `<thread id>:<message id>` and kept in `looks`, at most one per thread: a
// thread's hold ends when its watched message or the judged kind changes, when a note is added,
// and when a look finds the thread closed or with no watched message (the thread then also leaves
// `watching`), and `boxRemoved` and `boxReaddressed` end those of the box. So the holds never
// outnumber `watching`.
// `watching` is the index of where a watched message may be: per receiver, the ids of open threads
// whose starter has posted. A SUPERSET like `pending`: built from the store when the hub is created,
// an id added on every message the starter posts (`send`, and `reply` from the starter), and dropped
// only by a look that reads the thread and finds nothing to watch.
//
// A note is delivered like a message from the peer to the starter: it goes into `pending`, then to
// an open `tmx wait` on its thread (which ends with it), else to one ready waiter (handed, acked,
// offered again like any other), else `tmx inbox` and `tmx read` show it and deliver it. It is
// never offered to the peer: its `from` is the peer's side, so it is addressed to the starter
// alone, and the peer's `tmx read` (`viewFor`) leaves notes out. Every text that shows an entry
// goes through `entryText`, which words a note with `noteWake`/`noteText` (who: the receiver's
// `<label>/<session>`; `delivered`: whether the starter's message before it is `delivered` now;
// `worker`: the thread was closed `worker ended`) and a message as before; the starter's `tmx read`
// prints a note's line through `renderThread`. Before `reply` adds a message from EITHER side, every
// note of the thread still `queued` or `handed` becomes `dropped` (out of date: the receiver posted,
// or the starter's newest message is another one), so no hand-off or ack can deliver it afterwards;
// a note already delivered stays, and keeps that silence noted.
//
// A note nobody takes expires (issue #43). A note says what a session was doing at one moment, and it
// waits for its thread's starter like mail: with no end to that wait, a lead whose session was gone
// for good held its worker open for ever (an undelivered entry keeps a worker from the idle close),
// and a new conversation in that session days later was handed a note about a thread it had never
// seen. So an undelivered note (`queued` or `handed`) is `dropped` once it is NOTE_WATCH_MS (24 h)
// old, the same day a message is watched for: `expireNotes`, at every `boxChanged`, over the box's
// `pending` threads, before anything of the look is handed, and once when the hub is built, for a day
// that passed while Tmuxifier was down. An undelivered note is always in `pending` under its thread's
// starter, so the look at the STARTER's box is the one that is sure to find it (`pending` is a
// superset: a look at the other box may hold the thread too, and drops the note as well).
// Open or closed alike: the note a `worker ended` close kept goes the same way. Only notes expire: a
// message an agent wrote waits as before. The silence earns no second note, since its message is no
// longer watched by then, and the status line falls back to what the receiver is doing now.
//
// A worker that is gone (worker status notes spec 7.4, 11a). A worker's session
// (`isWorkerSession`: `worker-<project>-<n>`) is never put back, but its name is handed out again:
// the next worker of that project may be `worker-api-1` too. An open thread to the old one would
// hand its waiting message, and every follow-up, to a stranger, so it cannot stay open; yet the
// lead still has to learn that its worker ended. So `judgeWorkers` looks, at every `boxChanged`, at
// each worker-shaped session of the box that `naming` lists: gone once it reads `absent` (as for
// `agent-gone` above: a `claude` pane with no marker is `unmarked`, still at a start-up prompt), the
// hub holds no `starts` entry for it, and a thread naming it is live (`liveFor`: open, or closed holding
// something kept for it as starter, the one test of "live" every place below asks); held NOTE_GONE_MS
// under its own key, `gone:<box>:<session>`, which any look that does not match clears (`boxRemoved`
// and `boxReaddressed` clear the box's). Then every live thread naming it ends (`workerGone`, one
// synchronous call each, not atomic: a throw from `addNote` leaves the thread open with its stale notes
// dropped, logged, and judged again from a fresh hold), whichever side the worker is on:
//   - every note of the thread still `queued` or `handed` becomes `dropped`: an older note is out of
//     date, and the store's `worker ended` close would keep it;
//   - an open thread whose PEER is the worker, with a watched message, gets an `agent-gone` note,
//     whatever `noteAllowed` says: the close always carries its note (spec 11a);
//   - an open thread closes through `endThread` with WORKER_ENDED_REASON, which drops the starter's
//     undelivered messages and keeps every undelivered entry of the peer's side (agentMailStore.js);
//   - when the worker is the thread's STARTER, everything the close kept for it is dropped as well
//     (`dropLeft`): nothing may reach the next holder of its name. A thread the worker started, or
//     with nothing unanswered (the worker's report is its newest message), gets no note: its other
//     side reads the role-worded close below, and the lead learns the worker ended from the closed
//     thread's status line and the refusal of its next reply.
// The only things a closed thread still gives (the closed-thread exception): deliverable entries, and
// files of the worker's non-dropped messages, to the starter only. The entries (`deliverable`): on a
// worker close (`worker ended`; `worker closed` too, Idle workers below), what the worker's side had
// already sent and Tmuxifier's own note. The files:
// after either worker close (`worker closed`, `worker ended`), see Files below. The thread
// cannot stay open, since the name is handed out again, but the lead must still get a finished
// worker's report and learn that the worker ended. `pending` keeps such a thread for the starter
// (also when it is rebuilt at boot); they are handed in thread order, so a report comes before the
// note; `ack` and the re-offer treat them as any reply for the starter, and `waitReplies`, `read`
// and `inbox` take them (`takeable`). The note is Tmuxifier's own word to the session that owns the
// thread: no permission check, and `endThread` gives it to a `tmx wait` of the starter held on that
// thread instead of the status lines. A kept message of the worker's keeps its ordinary wording and
// the ordinary permission re-check at hand-off; refused, it is dropped as a close would drop it (the
// thread is closed already). A kept report's files can be fetched by the starter, as a delivered
// report's can (`fetchFile`, Files below). The note's wording is the worker's (`worker: true`), and its
// `delivered` reads the starter's message after the close: one the close dropped (it was still queued
// or handed) reads as not delivered, so nothing about it is stored. What a closed thread kept is
// dropped when the starter's box is removed (`boxRemoved`), and by `policyChanged` when that box is
// no longer listed.
//
// A worker thread Tmuxifier closed (WORKER_CLOSED_REASON: closed for idleness; WORKER_ENDED_REASON:
// the worker ended) reads by the reader's side: an agent's line (`closedPhrase` with its role) and
// the refusal of its reply or fetch (`closedText`) are the role-worded phrase alone, which tells
// the starter to send more work to a fresh agent and the worker that nothing more is expected;
// the generic refusal's "do not start a new thread" would contradict it. The operator reads the
// short phrase. Every other close keeps the refusal, then the reason.
//
// Idle workers (worker status notes spec 8.3, 8.4, 10). A worker a message started is closed once it
// has sat idle for its box's `closeIdleMin` minutes (the worker record, 5 to 1440; null is off).
// Idle is two things, and both must hold for N minutes:
//   - the worker itself is QUIET, as this hub has seen it: `quietSince`, in memory, per box and
//     session, is set at the first look where `workerQuiet` (agentWorkerRules.js) holds for it (a
//     complete listing, the worker name shape, a pane on claude, at least one mark naming it and every
//     such mark `ready`, its session row not attached), and cleared by any look where it does not.
//     So a turn, a prompt, or a person attaching starts the clock again, and so does a box that is
//     unreachable (marks null) or listed incompletely (no pane or session rows): that clears every
//     quiet time of the box. It is kept at every look whether the setting is on or off, so turning the
//     setting on never closes at once a worker that was busy a minute ago. A session a complete
//     listing no longer shows loses its entry at that look (the map is rebuilt from the listing), so it
//     never holds more than the box's quiet worker sessions. Quiet is OBSERVED, not derived from mail:
//     the mail says nothing about a turn the operator started by typing, or about a worker that ended
//     its turn to wait for a background command; and a restart starts the clock again, which only
//     ever delays a close;
//   - its MAIL is idle: no open thread naming it (either side) holds a `queued` or `handed` entry
//     that still holds it (`holdsWorker`), and no closed thread is still live for it (`liveFor`: a
//     worker close kept an entry for it as starter, which the close would drop). An entry addressed
//     to the worker always holds it, and so does a note (it expires by itself, above). A message the
//     worker itself sent, its report above all, holds it only while its addressee can still be
//     expected to take it (issue #43; before, a lead that never came back held its worker open for
//     ever): not once that session has run no agent for the box's N minutes (`awayFor`), nor once the
//     message is REPORT_HOLD_MS (24 h) old. "Runs no agent" is `receiverState` `absent`, kept per box
//     in `awaySince` by `trackAway` at every `boxChanged`, for the sessions mail waits for
//     (`pending`): the time and the listing clock of the first look that saw it so, lost at any look
//     that does not (a marker, an agent pane, an unreachable box, no pane listing), and judged only
//     across a newer read of that box, as every held state is. The report is not lost: the close
//     keeps it for its lead (`closed`, below). Across every
//     thread naming it, open or closed, the newest activity (`activeAt`: the newest entry, a note
//     included, or the close; and every entry's `deliveredAt`) is at least N minutes old, a session
//     no thread names being idle; and it is not waiting for another agent (`waitingOnOther`, the
//     test of the status line: the lead of an open thread whose newest agent message is its own,
//     under 24 h). Because a `turn-ended` note comes after one minute of quiet and counts as
//     activity once the lead takes it, the lead has N minutes from reading the note to ask again.
//     A message the lead sent with `noReply` earns no note once the worker has it, so no note
//     and no wait for the lead to take one stand between that worker and its close: it is closed N
//     minutes after taking the message (the delivery is the thread's newest activity).
// Also no `starts` entry for it (the hub is still starting it). At each `boxChanged`, after the
// judging above, `idleStep` updates the quiet times, then, with a starter and a worker store, no
// close of the box under way, and some session already quiet the shortest setting long and passing
// every test above at that length (the record is read only from then on, though then at every look
// until that session closes or stops passing: a box set longer than the minimum reads it each look
// meanwhile), records the close in `closing` (per box: `{ session }`) and
// runs `closeIdle` on its own, a floating promise whose throw is logged: `boxChanged` stays
// synchronous and never throws for it. `closeIdle` reads the record and the box list, picks again on
// what holds NOW (the first session that passes), names that session in the record, and calls
// `workers.close(box, session)`: one close per box at a time, so at most one per look. The close
// never waits behind a start (agentWorkers.js, "A close never waits": the starter answers `busy` at
// once while a start of the box is queued or running, issues #45 and #49), so it begins the moment
// it is asked, about the session just picked, and answers within one run of its script (up to 12 s).
// The session must not take mail meanwhile: from the moment the record names it until the answer,
// nothing is handed to it (`mayHand`, asked by `canTake`, `deliverTo`, `giveLeftNote`, and by
// `waitReplies`, `inbox` and `read`, which show what they show but take nothing), and a bare send
// never picks it (`mailSessions`). A box removed or re-addressed meanwhile is left alone:
// `boxRemoved` and `boxReaddressed` drop the record, and an answer whose record is no longer in
// `closing` writes nothing back. The answer:
//   closed      every open thread naming the session is read again after the close (one may have
//               changed while it ran). One whose PEER is the session and that holds an undelivered
//               message from its starter (it arrived during the close, and nothing was handed)
//               ends as a gone worker's does (`workerGone`): the `agent-gone` note, which then reads
//               "was not delivered", and the `worker ended` close. Every other one closes `worker
//               closed` through `endThread`, after its undelivered notes are dropped (out of date:
//               the close says what became of the worker). That close drops the starter's
//               undelivered messages and keeps what the peer's side had sent (agentMailStore.js):
//               where the session is the PEER, that is its own report, which its lead had not taken
//               (the lead gone, or the report a day old), and it stays deliverable to the lead
//               (`deliverable`, `pending`, a `pump`); where it is the STARTER, it is mail for a
//               session that is gone, dropped at once (`dropLeft`). No note is added and
//               nothing is logged under Refused (the thread was idle). A closed thread still live
//               for the session (it kept an entry for it as starter: its peer ended during the
//               close) drops what it kept (`dropLeft`), so nothing reaches the next holder of the
//               name. Its gone hold and quiet time go; `onWorkerClosed(boxId)` re-probes the box
//   not-mail    remembered (`notMail`) until a complete listing no longer shows the session: an
//               operator's worker, an older one with no mark, a hand-made `worker-x-1`, never asked
//               again on every look
//   attached    remembered with its time (`attachedAt`), not asked again for ATTACHED_RETRY_MS: a
//               client the snapshot did not show
//   shared      the same memory and the same wait: another session of the box holds one of its
//               windows (a grouped session, a linked window), which no snapshot shows, and the
//               kill would not end the agent. Asked again because that other session can end
//   close-failed, no-tmux, a throw   remembered with its time (`closeFailed`), not asked again for
//               CLOSE_RETRY_MS, so `idleCandidate` picks the box's next idle worker meanwhile instead
//               of the same failing one at every look; the first such answer per session is logged
//               (box label, session, the code or what the throw said), later ones are not. The entry
//               stays while a complete listing shows the session (that is what keeps the log to one
//               line) and goes once it does not, or when a close of the session answers `closed`
//   anything else (gone, setup-running, busy)   nothing: the next look asks again
// On every answer but `closed` the record is dropped and the session's mail is offered (`pump`): what
// queued while nothing was handed to it goes now. `boxRemoved` drops the box's quiet times, its
// `awaySince`, the three memories and its record, and so does `boxReaddressed` (the box is another machine: what was seen of
// the old one says nothing about the new), which keeps the threads. The close script's own checks are the
// last word on the box (agentWorkers.js). Accepted limits (spec 8.3, 10): a worker that asked its
// lead a question and waits longer than N minutes for the answer is closed (a question and a final
// report are both its newest message), and so is one waiting longer than N minutes for a background
// command; the operator's setting has to be longer than either.
// `openWorkerNames(boxId)` lists the worker-shaped sessions of the box that at least one thread live
// for them (`liveFor`) names, on either side, from `naming`; the starter treats them as taken
// (agentWorkers.js `mailNames`). A worker's name is handed out again once its session is gone, and
// mail is addressed by name: until the old thread closes (worker ended, worker closed, the operator)
// and nothing it kept for that name is left (taken, or dropped once the name's session is judged gone
// or idle-closed), a new session under that name would inherit its mail.
//
// A worker name handed out again (issue #44; docs/superpowers/specs/2026-12-08-worker-name-reuse-design.md).
// The reservation above keeps mail and notes from the next holder of a name, but a thread records
// its sides by box and session name only, so once the name is free the next worker under it would
// still be, by name, a side of every old thread: `read` would show it the text and, where the
// earlier worker started the thread, `fetchFile` the other side's files. The starter says when it
// hands a name out (`onStarted`, wired to `workerStarted(boxId, session)` in index.js), and it does
// so only after its script found no session of that name: the earlier holder is gone at that
// moment. `workerStarted` then, for each thread naming the name: ends it as a gone worker's
// (`workerGone`) if it is still live for the name (`liveFor`; the reservation's read is best-effort,
// so this is the backstop: an open thread closes `worker ended` with its note, a closed one drops
// what it kept for the name); marks each side naming it gone in the store (`sideGone`); and takes
// the thread out of the name's `naming` and `pending` entries. `sideOf` never answers with a side
// marked gone, so every call that asks whose thread it is refuses the new holder as a stranger
// (`not-a-participant`), and `indexNaming` leaves such a side out, so after a restart the thread
// neither holds the name nor counts in the new worker's idle test. The other side is untouched: a
// lead still reads its closed thread and fetches its worker's files. The name's observations go
// with the old holder as well: its quiet time, its `not-mail`, `attached` and failed-close
// memories (otherwise pruned only by a complete listing that no longer shows the name) and its gone
// hold. It runs before the hub's own send makes the new worker's thread (the starter calls it
// before it answers), so that thread is never touched. Not covered: a name handed out while
// messaging is off (no hub to tell); a `worker-…` session made by hand (no starter); a start whose
// `started` answer never reached the server (the session exists, the start reads `start-failed`,
// and a later `exists` is not a hand-out); and a start asked of another box record of the same
// machine than the one whose socket the box's agents reach (agentMailForward.js: one forward per
// ssh connection), since the threads name the record that holds the forward.
// Because a side is marked only after its thread is closed, a gone side is only ever on a CLOSED
// thread: the two places that compare a side with a session by name and not through `sideOf`
// (`judgeThread` here, `waitingOnOther` in agentMailWatch.js) act on open threads alone.
//
// Files (attachments design 5.3, 5.4). A message may carry up to MAX_FILES_PER_MESSAGE files that
// rest on the host: `files` (agentMailFiles.js) holds the bytes and what is staged, and the store's
// messages are the catalogue. With `files` null every call about files refuses `file-not-staged`.
// With `files`, `maxFileBytes` (here only for the MB figure of a refusal: the files object
// enforces its own) and `maxTotalBytes` must be positive whole numbers, or the hub is not built.
//   stageFile    the caller (as every call), then agentCheck (a session with no agent stages
//                nothing), then `files.stage`, which decides name, size, budget and disk before it
//                reads a byte. The answer's text is the id alone. A refusal is logged with the
//                target `file <name>`, except `stage-busy`, which is transient.
//   send, reply  more than five ids is `too-many-files`, a repeated one (or `files` null)
//                `file-not-staged`, before anything else is decided. `send` also peeks right after
//                the body check, so a stale id refuses before a worker could be started. The peek
//                is never trusted later: after every other check come `files.take` (only what this
//                caller staged; null is `file-not-staged`), `store.makeFileRoom(the sizes,
//                maxTotalBytes)` (refused: `files-full`; the bytes of the files it pushed out are
//                deleted without waiting), then `addMessage` with the files. That stretch, from
//                `store.hasRoom` in `send` and from `files.take` in `reply` to `addMessage`, is
//                SYNCHRONOUS and must stay so: an await inside it would let another call take,
//                remove or attach in between, and could store a message with only some of its
//                files or leave a thread with no message. Every refusal of a send or reply that
//                named ids deletes what the caller still had staged of them (`files.discard`, which
//                never touches another session's file or an attached one) and what it had already
//                taken. The answer is the usual status line, then one `attached` line per file.
//   delivery     every text that shows a message (the wake, `tmx inbox`, `tmx wait`, `tmx read`)
//                lists its files; `viewFor` withholds a dropped message's files from the side that
//                did not send it, as it withholds the body.
//   fetchFile    the caller, agentCheck, then the file must be on a message the caller can see: on
//                a thread it is a side of, and a dropped message only for its sender. Every way of
//                not seeing it, an unknown id included, is the one `not-a-participant` refusal, so a
//                session learns nothing about other threads' files. Then the thread must be open
//                and still permitted (`keepIfPermitted`, which closes it otherwise: after the
//                operator's Stop no new fetch is granted, while a download already granted
//                finishes), and the bytes still there (`file-removed`, with why). One exception
//                (ruling R15): on a thread closed `worker closed` or `worker ended`, its STARTER may
//                fetch a file of a message FROM THE PEER that is not `dropped`, while the
//                permission still holds (`permitted`, the test a kept report's hand-off makes; it
//                closes nothing). The lead that received a worker's report keeps its files after
//                the worker is idle-closed or gone. The peer side of such a thread, the starter's
//                own files, and every other close reason refuse as before (`closedText`); a refused
//                permission is that same refusal. The rest (participant, `file-removed`, `done()`)
//                is as on an open thread. `done()` records
//                the fetch (`store.noteFetch`) once, however often it is called; the listener
//                calls it when it has written the whole body, also when the file was removed for
//                space after the listener opened it (its bytes went out: the store records it).
// A file goes with its message: the store tells whoever built it (`onFilesGone`) which files lost
// their message (trimmed, or its thread deleted), and that owner deletes the bytes.

const TARGET_MAX = 200;
// C0, DEL, C1 and the bidi controls (as status.js cleanWindowName strips).
// eslint-disable-next-line no-control-regex
const TARGET_CONTROL_RE = /[\x00-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

// marker state -> the word `who` shows (the dashboard's words for a session with no new turn)
const STATE_WORD = Object.assign(Object.create(null), { ready: 'idle', working: 'working', blocked: 'blocked' });
// ... and for a session whose turn is over while its background work runs.
const CAN_ANSWER = 'working (can answer)';
const CLOSED_KIND = Object.assign(Object.create(null), {
  operator: 'closed-operator',
  'permission withdrawn': 'closed-withdrawn',
  'box removed': 'closed-box-removed',
  [STORAGE_REASON]: 'closed-storage-limit',
  [WORKER_FAILED_REASON]: 'closed-worker-failed',
  [WORKER_CLOSED_REASON]: 'closed-worker-idle',
  [WORKER_ENDED_REASON]: 'closed-worker-ended',
});
// The closes an agent reads by its side of the thread (agentStatusPhrase needs the role for them).
const WORKER_CLOSES = [WORKER_CLOSED_REASON, WORKER_ENDED_REASON];
const UNDELIVERED = ['queued', 'handed'];
// How long a message a worker sent, and nobody took, keeps that worker from the idle close (header:
// Idle workers): the day a message is watched for.
export const REPORT_HOLD_MS = NOTE_WATCH_MS;
// What a recipient sees in place of a message that was dropped before it reached it.
const NOT_DELIVERED = '[not delivered]';
const SIDES = ['starter', 'peer'];
const OPERATOR = 'operator'; // threadStatus's viewer for the browser
const PANE_RE = /^%\d{1,9}$/; // a tmux pane id; it only tells one session's waiters apart
const MSG_ID_RE = /^m-[a-hj-km-np-z2-9]{8}$/;
// A handed message no ack confirmed is offered to any waiter of its session after this long.
const REOFFER_MS = 600_000;
// How old an entry must be before a pane in a turn is told that it waits, and how long after
// that it is told on again while it still waits (header: Mail is waiting).
export const WAITING_AFTER_MS = 30_000;
export const WAITING_AGAIN_MS = 600_000;
const NOT_WAITING = () => ({ waiting: false });
const WAIT_MIN_MS = 1000;
const WAIT_MAX_MS = 540_000;
const IDLE = () => ({ idle: true });
// A start with no marker is judged failed (session gone, or not on claude) after WORKER_FAIL_MS,
// and stuck at a start-up prompt (on claude) after WORKER_STUCK_MS.
export const WORKER_FAIL_MS = 30000;
export const WORKER_STUCK_MS = 60000;
// A close the box answered `attached` or `shared` is not asked for again for this long (header: Idle workers).
export const ATTACHED_RETRY_MS = 300_000;
// A close that failed (`close-failed`, `no-tmux`, a throw) is not asked for again for this long.
export const CLOSE_RETRY_MS = 300_000;
const MINUTE_MS = 60_000;

// `tmx wait`'s timeout, clamped; anything that is not a number is the minimum.
function clampWait(ms) {
  const n = Number(ms);
  return Number.isFinite(n) ? Math.min(WAIT_MAX_MS, Math.max(WAIT_MIN_MS, n)) : WAIT_MIN_MS;
}

// boxId -> session -> Set. Maps, so a box id or session name is never a property name.
function bySession() {
  const top = new Map();
  return {
    get: (boxId, session) => top.get(boxId)?.get(session),
    box: (boxId) => top.get(boxId),
    add(boxId, session, item) {
      let m = top.get(boxId);
      if (!m) top.set(boxId, (m = new Map()));
      let set = m.get(session);
      if (!set) m.set(session, (set = new Set()));
      set.add(item);
    },
    delete(boxId, session, item) {
      const m = top.get(boxId);
      const set = m?.get(session);
      if (!set) return;
      set.delete(item);
      if (set.size === 0) m.delete(session);
      if (m.size === 0) top.delete(boxId);
    },
    dropBox: (boxId) => { top.delete(boxId); },
    *all() { for (const m of top.values()) for (const set of m.values()) yield* set; },
  };
}

// The target as it may appear in text and in the refusal log.
export function cleanTarget(raw) {
  const s = typeof raw === 'string' ? raw.replace(TARGET_CONTROL_RE, '') : '';
  if (s.length <= TARGET_MAX) return s;
  return Array.from(s).slice(0, TARGET_MAX).join('');
}

const canon = (s) => s.trim().toLowerCase(); // as store.js compares labels

// Target grammar (design 6.5): `.` / `./<session>` is the caller's own box; otherwise the whole
// string is a label (case-insensitive), else it splits at the LAST `/` into label and session.
// A bare label means the box's configured session. No match, or more than one, is null.
// `bare` is true for `.` and a whole-label match: send may then pick another session (header).
export function resolveTarget(target, boxes, callerBoxId) {
  if (typeof target !== 'string' || !Array.isArray(boxes)) return null;
  const t = target.trim();
  if (t === '') return null;
  const at = (box, session, bare) => (typeof session === 'string' && SESSION_NAME_RE.test(session) ? { box, session, bare } : null);
  if (t === '.' || t.startsWith('./')) {
    const own = boxes.find((b) => b && b.id === callerBoxId);
    if (!own) return null;
    return t === '.' ? at(own, own.sessionName, true) : at(own, t.slice(2), false);
  }
  const byLabel = (label) => {
    const want = canon(label);
    return want === '' ? [] : boxes.filter((b) => b && typeof b.label === 'string' && canon(b.label) === want);
  };
  const whole = byLabel(t);
  if (whole.length === 1) return at(whole[0], whole[0].sessionName, true);
  if (whole.length > 1) return null;
  const cut = t.lastIndexOf('/');
  if (cut <= 0) return null;
  const left = byLabel(t.slice(0, cut));
  return left.length === 1 ? at(left[0], t.slice(cut + 1), false) : null;
}

// Agent kinds whose sessions run a mail waiter, plus unknown (null): spec 5.3.
const MAIL_KINDS = new Set(['claude', 'opencode', null]);

// `holdMs` is how long a waiter is held before it is answered idle (design 6.7: five minutes).
// `paneMarksOf(boxId)` is the box's pane marks (header) and `panesOf(boxId)` its pane rows
// ({ session, pane, cmd, ... }[]), or null when the listing is not known or not complete.
// `workers` is the starter ({ start, close }), `workerStore` the worker settings ({ get }), and
// `mailInstalled(boxId)` whether the box's mail tools are installed; without the first two no
// send starts a worker. `files` is the files object (agentMailFiles.js), `maxFileBytes` the
// per-file limit and `maxTotalBytes` the bound on attached bytes (header: Files).
// `listingSeq(boxId)` is the box's listing clock (statusPoller.listingSeq: it rises with every
// applied status read of the box), or null when there is none (header: Status notes).
// `sessionsOf(boxId)` is the box's session rows ({ name, paneCmd, attached, ... }[]) or null;
// `onWorkerClosed(boxId)` is told after the hub closed an idle worker of the box, so the box is
// re-probed (header: Idle workers); a throw or a rejection from it is logged.
// Create the hub after `store.load()`: its delivery index is built from the store here.
export function createAgentMailHub({ store, policyStore, listBoxes, paneMarksOf, panesOf = () => null, sessionsOf = () => null, listingSeq = () => null, onWorkerClosed = () => {}, workers = null, workerStore = null, mailInstalled = () => false, files = null, maxFileBytes, maxTotalBytes, now = () => Date.now(), holdMs = 300000 }) {
  // A missing limit would read as "no limit" to makeFileRoom's caller, or as NaN in a refusal.
  if (files && ![maxFileBytes, maxTotalBytes].every((n) => Number.isSafeInteger(n) && n > 0)) {
    throw new Error('createAgentMailHub: with files, maxFileBytes and maxTotalBytes must be positive whole numbers');
  }

  // ---- callers ----

  // A copy of the caller when it is well formed, else null.
  function callerOf(caller) {
    if (caller === null || typeof caller !== 'object') return null;
    const { boxId, session } = caller;
    if (typeof boxId !== 'string' || boxId === '' || typeof session !== 'string' || !SESSION_NAME_RE.test(session)) return null;
    return { boxId, session };
  }
  const badCaller = () => ({ ok: false, text: refusalText('no-agent', { who: 'this session' }) });

  // Refusal text when `me` is not running an agent, else null.
  function agentCheck(me, boxes) {
    return readMark(me).running ? null : refusalText('no-agent', { who: nameOf(boxes, me) });
  }

  // Logs the refusal and answers with it. `target` is what the caller typed (or the thread id).
  function refuse(me, target, text) {
    store.addRefusal({ from: me, target: cleanTarget(target), reason: text });
    return { ok: false, text };
  }

  // ---- agent state ----

  // The box's pane marks, or null when it is unreachable.
  function marksOf(boxId) {
    const marks = paneMarksOf(boxId);
    return marks !== null && typeof marks === 'object' ? marks : null;
  }

  // The pane marks of `marks` (own keys only) that name `session`, as [pane, mark] pairs.
  const marksNaming = (marks, session) => Object.keys(marks)
    .filter((pane) => marks[pane] && marks[pane].session === session)
    .map((pane) => [pane, marks[pane]]);

  // A session's one state word, from its panes: blocked, then working, then ready. null when no
  // pane mark naming it has a known state. The summary rule is agentMailWatch.js's, the only copy.
  function sessionState(marks, session) {
    const state = receiverState({ marks, panes: null, session });
    return Object.hasOwn(STATE_WORD, state) ? state : null;
  }

  // { reachable, running, state }: `running` is "a pane mark names the session" (header).
  function readMark({ boxId, session }) {
    const marks = marksOf(boxId);
    if (!marks) return { reachable: false, running: false, state: null };
    const running = marksNaming(marks, session).length > 0;
    return { reachable: true, running, state: running ? sessionState(marks, session) : null };
  }

  // Can this waiter's own pane take mail now (takesMail), marked for its own session? `marks` already read.
  const paneReady = (marks, w) => marks !== null && Object.hasOwn(marks, w.pane)
    && marks[w.pane]?.session === w.me.session && takesMail(marks[w.pane]);

  // Is a pane of `session` between turns while background work runs (header: Delivery)?
  const delegated = (marks, session) => marksNaming(marks, session).some(([, m]) => m.state === 'working' && takesMail(m));

  // The sessions of `boxId` that could take mail, without `me`'s own (header). `marks` is the
  // box's pane marks, already read.
  function mailSessions(boxId, marks, me) {
    const rows = panesOf(boxId);
    const cmdOf = new Map(); // pane id -> its command, from the listing
    if (Array.isArray(rows)) {
      for (const r of rows) if (r && typeof r.pane === 'string' && !cmdOf.has(r.pane)) cmdOf.set(r.pane, r.cmd);
    }
    const out = new Set();
    for (const pane of Object.keys(marks)) {
      const s = marks[pane]?.session;
      if (typeof s !== 'string' || !SESSION_NAME_RE.test(s) || out.has(s)) continue;
      if (boxId === me.boxId && s === me.session) continue;
      // A session whose idle close is under way is about to be killed (header: Idle workers).
      if (!mayHand({ boxId, session: s })) continue;
      if (!Array.isArray(rows) || MAIL_KINDS.has(agentKindOf(cmdOf.get(pane)))) out.add(s);
    }
    return [...out];
  }

  // The session a bare target reaches: `{ session }`, `{ several: true }`, or `{}` for none.
  function bareSession(box, me) {
    const marks = marksOf(box.id) ?? Object.create(null);
    const can = mailSessions(box.id, marks, me);
    if (can.includes(box.sessionName)) return { session: box.sessionName };
    if (can.length === 1) return { session: can[0] };
    return can.length > 1 ? { several: true } : {};
  }

  // ---- agent workers (header) ----

  const starts = []; // each start the hub made for mail, oldest first
  const bareStarting = new Map(); // box id -> the start a bare send has under way there
  const removals = new Map(); // box id -> how many times boxRemoved ran for it

  // The pending bare start of `boxId`, resolved as `{ entry }`, or null when there is none.
  function bareJob(boxId) {
    const marks = marksOf(boxId);
    const up = (s) => marks !== null && marksNaming(marks, s.session).length > 0;
    const entry = starts.findLast((s) => s.bare && s.boxId === boxId && !up(s));
    if (entry) return Promise.resolve({ entry });
    return bareStarting.get(boxId) ?? null;
  }

  // Asks the starter for a worker on `box`. Resolves `{ entry }` (the new `starts` entry) or
  // `{ code }`. The entry is pushed, and a bare start stops being under way, in one step, so a
  // bare send always finds one or the other.
  function beginStart(box, fresh, runOn) {
    const bare = fresh === undefined;
    const removed = removals.get(box.id) ?? 0;
    const done = (res) => {
      if (bare && bareStarting.get(box.id) === job) bareStarting.delete(box.id);
      if (!res || res.ok !== true || typeof res.session !== 'string' || !SESSION_NAME_RE.test(res.session)) {
        return { code: START_CODES.includes(res?.code) && res.code !== 'bad-mode' ? res.code : 'start-failed' };
      }
      const entry = { boxId: box.id, session: res.session, threadIds: [], at: now(), bare, stuck: false, failedSeen: false };
      if ((removals.get(box.id) ?? 0) === removed) starts.push(entry);
      return { entry };
    };
    // Marked `mail`: only such a worker may be closed for idleness (header: Idle workers).
    const job = new Promise((resolve) => { resolve(workers.start(box, { project: bare ? undefined : fresh || undefined, origin: MAIL_ORIGIN, ...runOn })); })
      .then(done, () => done(null));
    if (bare) bareStarting.set(box.id, job);
    return job;
  }

  // Whether messages may start agents on a box with this worker record: `mailStart` on and a
  // project to start one in. A project asked for by name (`named`) needs no project of the
  // record: the starter answers `no-project` for it. `who` and `send` share this test.
  const canStart = (record, named = false) => record?.mailStart === true && (record.projects.length > 0 || named);

  // The box's worker record, or null without a starter. A read that rejects is logged and reads
  // as null: the box is one that does not start agents (header).
  async function recordOf(boxId) {
    if (!workers || !workerStore) return null;
    try {
      return await workerStore.get(boxId);
    } catch (e) {
      console.error(`[tmuxifier] agent workers: the worker settings of box ${JSON.stringify(boxId)} could not be read: ${e?.message ?? e}`);
      return null;
    }
  }

  // The worker a send that found no agent goes to: `{ entry, began }` (`began`: this send started
  // it, with `runOn`, rather than joining another's start), or `{ text }`, the refusal.
  // `where` is the box's label, which the refusals name; `fresh` as send's; `noAgent` is what a
  // bare send is refused with when no start is allowed.
  async function workerFor(box, where, fresh, noAgent, runOn) {
    const bare = fresh === undefined;
    const ctx = { target: where, project: cleanTarget(fresh) };
    let job = bare ? bareJob(box.id) : null;
    let began = false;
    if (!job) {
      const record = await recordOf(box.id);
      // With no project only a named one may be asked for, and it is `no-project` (header).
      if (!canStart(record, Boolean(fresh))) return { text: bare ? noAgent : refusalText('workers-off', ctx) };
      if (!mailInstalled(box.id)) return { text: refusalText('mail-not-set-up', ctx) };
      if (!store.hasRoom(closeForStorage)) return { text: refusalText('store-full') };
      // A bare start may have begun while the record was read.
      job = bare ? bareJob(box.id) : null;
      if (!job) {
        began = true;
        job = beginStart(box, fresh, runOn);
      }
    }
    const got = await job;
    return got.entry ? { entry: got.entry, began } : { text: refusalText(got.code, ctx) };
  }

  // ---- held requests ----

  const waiters = bySession(); // recipient -> held waitMail requests, oldest first
  const replyWaits = bySession(); // caller -> held waitReplies requests
  const pending = bySession(); // recipient -> thread ids that may hold mail for it (see header)
  const naming = bySession(); // session -> ids of the threads that name it, either side (header)
  const watching = bySession(); // receiver -> ids of open threads that may hold a watched message (header)

  // box id -> { session }: the idle close under way on that box (header: Idle workers); `session` is
  // null until the close has picked the session it asks the starter to close.
  const closing = new Map();

  // May anything be handed to `me` now? Not while an idle close of its session is under way: the
  // session is about to be killed (header: Idle workers). Every way mail reaches a session asks this.
  const mayHand = (me) => closing.get(me.boxId)?.session !== me.session;

  // Connected waiters of one session.
  const waitersOf = (boxId, session) => waiters.get(boxId, session)?.size ?? 0;

  // Registers one held request of `me` in `registry` and returns it with its promise. `onEnd()`
  // makes the answer when the timer or the abort signal ends it; if it throws, `fallback` is the
  // answer, so the request still settles.
  function hold(registry, me, ms, signal, onEnd, fallback) {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    const held = { me, settled: false };
    const end = () => {
      let value = fallback;
      try { value = onEnd(); } catch (e) { console.error(`[tmuxifier] agent mail: ${e.message}`); }
      held.settle(value);
    };
    const timer = setTimeout(end, ms);
    held.settle = (value) => {
      if (held.settled) return;
      held.settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', end);
      registry.delete(me.boxId, me.session, held);
      resolve(value);
    };
    signal?.addEventListener('abort', end, { once: true });
    registry.add(me.boxId, me.session, held);
    return { held, promise };
  }

  // ---- labels ----

  function labelOf(boxes, boxId) {
    const box = boxes.find((b) => b && b.id === boxId);
    return box && typeof box.label === 'string' && box.label !== '' ? box.label : undefined;
  }
  const nameOf = (boxes, p) => `${labelOf(boxes, p.boxId) || 'removed box'}/${p.session}`;
  const namesFn = (boxes) => (boxId) => labelOf(boxes, boxId);

  // ---- threads ----

  // 'starter' | 'peer' | null. A side marked gone is nobody's: the session now under that name is
  // another worker (header: A worker name handed out again).
  function sideOf(thread, me) {
    if (!thread) return null;
    for (const side of SIDES) {
      if (thread[side].gone !== true && thread[side].boxId === me.boxId && thread[side].session === me.session) return side;
    }
    return null;
  }
  const otherSide = (side) => (side === 'starter' ? 'peer' : 'starter');

  const readPolicies = () => policyStore.all();

  // Does the permission that started this thread still hold? (design 6.2)
  const permitted = (thread, policies) => mayStart(policies, thread.starter.boxId, thread.peer.boxId).ok;

  // Every close the hub makes goes through here, so ending the waits on a thread has one home. A
  // wait of the starter on a thread a `worker ended` close just ended takes the note the close left
  // (header: A worker that is gone); every other wait reads the status lines.
  function endThread(threadId, reason) {
    const ok = store.closeThread(threadId, reason);
    if (ok) {
      const ended = [...replyWaits.all()].filter((w) => w.threadIds.includes(threadId));
      for (const w of ended) {
        if (!giveLeftNote(w, threadId)) w.settle({ got: false, text: statusLines(w.me, w.threadIds, lastBoxes) });
      }
    }
    return ok;
  }

  // Ends the held reply wait `w` with the note closed thread `threadId` still holds for it, if any.
  // Only a note: a kept message of the worker's goes through the delivery and its permission re-check
  // (one queued on the waited thread would have reached this wait already).
  function giveLeftNote(w, threadId) {
    if (!mayHand(w.me)) return false;
    const t = store.thread(threadId);
    const side = sideOf(t, w.me);
    const n = side ? deliverable(t, side).find((m) => m.state === 'queued' && m.kind === 'note') : undefined;
    if (!n) return false;
    markDelivered(t.id, n.id);
    w.settle({ got: true, text: entryText('wait', t, side, n, nameOf(lastBoxes, t[otherSide(side)])) });
    return true;
  }

  // How the store closes an open thread it is about to remove for storage.
  const closeForStorage = (threadId) => endThread(threadId, STORAGE_REASON);
  const prune = () => store.prune({ close: closeForStorage });

  // Closes an open thread whose permission is gone. True when the thread may carry mail.
  function keepIfPermitted(thread, policies) {
    if (thread.state !== 'open') return false;
    if (permitted(thread, policies)) return true;
    endThread(thread.id, 'permission withdrawn');
    return false;
  }

  // The status phrase of a closed thread: short for the operator, and with what to do next for
  // an agent, worded by its side of the thread for a worker close (`role`: 'starter' | 'peer';
  // anything else is the operator).
  function closedPhrase(thread, role = null) {
    const kind = thread && Object.hasOwn(CLOSED_KIND, thread.reason) ? CLOSED_KIND[thread.reason] : 'closed';
    return SIDES.includes(role) ? agentStatusPhrase(kind, { role }) : statusPhrase(kind);
  }
  // The refusal of an agent's reply (or fetch) on a closed thread, for the participant on `side`:
  // the refusal says what to do, then why it closed. A worker close says both itself, by the
  // reader's side, and the generic refusal's "do not start a new thread" would contradict it.
  function closedText(thread, side) {
    if (thread && WORKER_CLOSES.includes(thread.reason)) return closedPhrase(thread, side);
    return thread && Object.hasOwn(CLOSED_KIND, thread.reason)
      ? `${refusalText('closed')}\n${statusPhrase(CLOSED_KIND[thread.reason])}`
      : refusalText('closed');
  }

  // Where a queued message for `recipient` stands.
  function queuedStatus(boxes, recipient) {
    const who = nameOf(boxes, recipient);
    const { reachable, running, state } = readMark(recipient);
    if (!reachable) return statusPhrase('queued');
    if (!running) {
      const entry = starts.find((s) => s.boxId === recipient.boxId && s.session === recipient.session);
      if (entry) return statusPhrase(entry.stuck ? 'queued-startup-prompt' : 'queued-starting', { who });
      return statusPhrase('queued-no-agent', { who });
    }
    if (state === 'working' && !delegated(marksOf(recipient.boxId), recipient.session)) return statusPhrase('queued-working', { who });
    if (state === 'blocked') return statusPhrase('queued-blocked', { who });
    // Only a waiter that delivery could pick counts: one on a pane with no marker of its session
    // never is (paneReady).
    return firstWaiter(recipient, marksOf(recipient.boxId)) !== null ? statusPhrase('queued') : statusPhrase('queued-not-listening', { who });
  }

  // Has the other agent said, since the starter's message `m`, that the work is under way?
  function saidStarted(thread, m) {
    return thread.messages.slice(thread.messages.findIndex((x) => x.id === m.id) + 1).some((x) => x.progress === true);
  }

  // Where a delivered message stands (header: the status line): judged by a note, else what its
  // receiver is doing, else plain "no reply yet".
  function deliveredStatus(thread, m, boxes) {
    const seconds = Math.max(0, Math.floor((now() - (m.deliveredAt ?? m.at)) / 1000));
    const receiver = thread[otherSide(m.from)];
    const ctx = { who: nameOf(boxes, receiver), seconds, started: saidStarted(thread, m) };
    // Notes judge only what the starter sent: a note is addressed to the starter, about the peer.
    const judged = m.from === 'starter' ? judgedAs(thread, m) : null;
    if (judged === 'turn-ended') return statusPhrase('delivered-turn-ended', ctx);
    if (judged === 'agent-gone') return statusPhrase('delivered-gone', ctx);
    const state = receiverState({
      marks: marksOf(receiver.boxId),
      panes: panesOf(receiver.boxId),
      session: receiver.session,
      pane: typeof m.handedPane === 'string' ? m.handedPane : undefined,
    });
    if (state === 'working') return statusPhrase('delivered-working', ctx);
    if (state === 'blocked') return statusPhrase('delivered-blocked', ctx);
    if (m.from === 'starter' && state === 'ready' && waitingOnOther(threadsNaming(receiver), receiver, now())) {
      return statusPhrase('delivered-waiting-other', ctx);
    }
    return statusPhrase('delivered-no-reply', ctx);
  }

  // Where one message stands: queued (with why), handed to a listening waiter and not yet
  // confirmed (plain `queued`), delivered (with what its receiver is doing), or its thread's close.
  function messageStatus(thread, m, boxes) {
    if (thread.state !== 'open') return closedPhrase(thread);
    if (m.state === 'queued') return queuedStatus(boxes, thread[otherSide(m.from)]);
    // One that expects no reply and was taken: nothing is awaited, so never "no reply yet". Only
    // the answer to the `tmx reply --no-reply` that sent it asks this; `threadStatus` passes over it.
    if (noReplyTaken(m)) return statusPhrase('delivered-no-reply-expected');
    if (m.state === 'delivered') return deliveredStatus(thread, m, boxes);
    return statusPhrase('queued');
  }

  const threadPhase = (thread) => phaseOf(thread, now());

  // Where a thread stands, for `viewer`. `boxes` (for names) defaults to the list the hub read
  // last.
  //   the operator (the browser's list): the thread's newest message, whoever sent it; a report the
  //   lead has reads `reported-back`, and after a progress reply the lead has, the line is about the
  //   lead's own newest message, whose report is still to come.
  //   a participant ('starter' | 'peer', an agent reading `tmx wait`'s lines): the newest message
  //   IT sent. When the thread's newest message is the other side's and the viewer has it
  //   (`delivered`, or `handed` to its waiter), there is nothing of the viewer's left to report
  //   on: `nothing new since the last reply`, never "no reply yet" about a message that was
  //   answered. A viewer that has sent nothing reads the newest message, which is addressed to it.
  // Notes are not messages here: "the newest message" and "the viewer's own" skip them, so a note
  // never reads as an answer (`nothing-new`); what a note says shows on the message it judged.
  function threadStatus(thread, viewer, boxes = lastBoxes) {
    const side = SIDES.includes(viewer) ? viewer : null;
    if (thread.state !== 'open') return closedPhrase(thread, side);
    // A message that expects no reply, once its receiver has it, leaves its sender and the operator
    // nothing to wait for (agentMailWatch.js): their line is about what stands behind it. The agent
    // that received it reads it as the message it is.
    const messages = thread.messages.filter((m) => m.kind !== 'note' && (side === 'peer' || !noReplyTaken(m)));
    const last = messages[messages.length - 1];
    if (!last) return statusPhrase('queued');
    if (!side && threadPhase(thread).reportedAt !== null) return statusPhrase('reported-back', { who: nameOf(boxes, thread.peer) });
    // A progress reply its lead has is not what the operator is waiting for: the work is.
    if (!side && last.progress && last.state === 'delivered') {
      return messageStatus(thread, messages.findLast((m) => m.from === 'starter') ?? last, boxes);
    }
    if (!side || last.from === side) return messageStatus(thread, last, boxes);
    // A progress reply leaves the viewer's own message waiting for its report.
    if ((last.state === 'delivered' || last.state === 'handed') && !last.progress) return statusPhrase('nothing-new');
    const mine = messages.findLast((m) => m.from === side);
    return messageStatus(thread, mine ?? last, boxes);
  }

  // One `thread <id>: <status>` line per thread id, for `me` (a participant of each).
  function statusLines(me, threadIds, boxes) {
    return threadIds.map((id) => {
      const t = store.thread(id);
      const side = sideOf(t, me);
      return `thread ${cleanTarget(id)}: ${side ? threadStatus(t, side, boxes) : refusalText('not-a-participant')}`;
    }).join('\n');
  }

  // The answer to a send or reply: the status of the message it just queued.
  function sentText(boxes, threadId, messageId) {
    const t = store.thread(threadId);
    const m = t.messages.find((x) => x.id === messageId);
    return `Sent. Thread ${threadId}. ${m ? messageStatus(t, m, boxes) : threadStatus(t, OPERATOR, boxes)}`;
  }

  // The thread as the participant on `side` may read it: a dropped message it did not send never
  // reached it, so its body and its files are withheld. The sender still sees its own words and files.
  // Notes are for the starter alone: the peer's view leaves them out.
  function viewFor(thread, side) {
    const shown = side === 'peer' ? thread.messages.filter((m) => m.kind !== 'note') : thread.messages;
    return {
      ...thread,
      messages: shown.map((m) => {
        if (m.state !== 'dropped' || m.from === side) return m;
        const withheld = { ...m, body: NOT_DELIVERED };
        delete withheld.files;
        return withheld;
      }),
    };
  }

  // Undelivered messages of `thread` addressed to the participant on `side`.
  const undeliveredFor = (thread, side) => thread.messages.filter((m) => m.from !== side && UNDELIVERED.includes(m.state));

  // What `thread` may still deliver to the participant on `side`: everything undelivered of an open
  // thread; of a closed one only what a worker close (`worker ended`, `worker closed`) kept for its
  // starter, the worker's side's undelivered entries (header: A worker that is gone, Idle workers),
  // and nothing else.
  function deliverable(thread, side) {
    if (thread.state === 'open') return undeliveredFor(thread, side);
    if (!WORKER_CLOSES.includes(thread.reason) || side !== 'starter') return [];
    return undeliveredFor(thread, side);
  }

  // Does `thread` still matter for the session `me` ({ boxId, session }) names? It is open, or it is
  // closed and still holds something for `me` as its starter (`deliverable`). The one test of it:
  // judging a gone worker, holding a worker's name (`openWorkerNames`), the idle close's mail test
  // (`idleSession`) and what that close drops (`workerClosed`) all ask this (header: A worker that
  // is gone, Idle workers).
  const liveFor = (thread, me) => thread.state === 'open' || deliverable(thread, sideOf(thread, me)).length > 0;

  // Drops what a closed thread still holds for its starter, which can no longer take it.
  function dropLeft(thread) {
    if (thread.state === 'open') return;
    for (const m of deliverable(thread, 'starter')) store.setMessageState(thread.id, m.id, 'dropped');
  }

  // What the participant on `side` may take of `thread` now, after the permission re-check a hand-off
  // makes: an open thread whose permission is gone closes (keepIfPermitted) and gives nothing. Of a
  // closed thread a note needs no permission, and a kept message of the worker's whose permission is
  // gone is dropped, as that close would have dropped it.
  function takeable(thread, side, policies) {
    if (thread.state === 'open') return keepIfPermitted(thread, policies) ? undeliveredFor(thread, side) : [];
    const left = deliverable(thread, side);
    if (left.every((m) => m.kind === 'note') || permitted(thread, policies)) return left;
    for (const m of left) if (m.kind !== 'note') store.setMessageState(thread.id, m.id, 'dropped');
    return left.filter((m) => m.kind === 'note');
  }

  function markDelivered(threadId, messageId) {
    store.setMessageState(threadId, messageId, 'delivered', { deliveredAt: now() });
  }

  // Drops the notes of `thread` nobody took within NOTE_WATCH_MS (header: A note nobody takes
  // expires). True when it dropped one: the caller's copy of the thread is then out of date.
  function expireNotes(thread, at) {
    let dropped = false;
    for (const n of thread.messages) {
      if (n.kind !== 'note' || !UNDELIVERED.includes(n.state) || !(at - n.at >= NOTE_WATCH_MS)) continue;
      store.setMessageState(thread.id, n.id, 'dropped');
      dropped = true;
    }
    return dropped;
  }

  // The same for every thread that may hold mail for a session of `boxId` (`pending`). A throw about
  // one thread is logged and the others are still looked at.
  function expireStep(boxId) {
    const sessions = pending.box(boxId);
    if (!sessions) return;
    const at = now();
    for (const ids of [...sessions.values()]) {
      for (const id of [...ids]) {
        try {
          const t = store.thread(id);
          if (t) expireNotes(t, at);
        } catch (e) {
          console.error(`[tmuxifier] agent mail: expiring the notes of thread ${id} failed: ${e.message}`);
        }
      }
    }
  }

  // The starter's message a note is about: the newest one before the note, passing over one that
  // expected no reply and was taken, as the watch does. `earlier`: one was passed over, so the note
  // is not about what the starter sent last and must not say so (agentMailText.js, the note kinds).
  function judgedMessage(thread, note) {
    const at = thread.messages.findIndex((x) => x.id === note.id);
    const sent = thread.messages.slice(0, Math.max(0, at)).filter((x) => x.from === 'starter' && x.kind !== 'note');
    const about = sent.findLast((x) => !noReplyTaken(x));
    return { about, earlier: about !== undefined && about !== sent[sent.length - 1] };
  }

  // The text that shows entry `m` of `thread` to the participant on `side`, `from` being the other
  // side's name: `use` is 'wake' (a waiter's), 'wait' (`tmx wait`'s) or 'inbox' (one `tmx inbox`
  // item). A note is addressed to the starter alone (its `from` is the peer's side), so it only ever
  // reaches this for the starter, and is worded as a note (header: Status notes), never as mail.
  // `knows`: what the reader's `tmx` or plugin said it knows, so that its agent may be told to use it:
  // `delegates` (progress replies) and `knowsNoReply` (`reply --no-reply`).
  function entryText(use, thread, side, m, from, { delegates = false, knowsNoReply = false } = {}) {
    if (m.kind === 'note') {
      // A note is only ever delivered from a closed thread when a `worker ended` close left it, and
      // then it is worded as a worker's. `delivered` reads the starter's message as it is now: one a
      // close dropped was never delivered, as the note must say.
      const worker = thread.state !== 'open' && thread.reason === WORKER_ENDED_REASON;
      const { about, earlier } = judgedMessage(thread, m);
      const ctx = { note: m.note, who: from, threadId: thread.id, delivered: about?.state === 'delivered', started: Boolean(about) && saidStarted(thread, about), earlier, worker };
      return use === 'wake' ? noteWake({ messageId: m.id, ...ctx }) : noteText(ctx);
    }
    const item = { messageId: m.id, threadId: thread.id, from, body: m.body, kind: m.kind, role: side, files: m.files, ask: m.ask, progress: m.progress, noReply: m.noReply, delegates, knowsNoReply };
    if (use === 'wake') return wakeText(item);
    if (use === 'inbox') return renderInbox([item]);
    return renderReply(item);
  }

  // ---- delivery ----

  let lastBoxes = [];
  async function boxesNow() {
    const boxes = await listBoxes();
    if (Array.isArray(boxes)) lastBoxes = boxes;
    return boxes;
  }
  // For rare operations whose only use of boxes is naming: a failed read keeps the last list.
  const refreshBoxes = () => boxesNow().catch(() => lastBoxes);

  // The threads that hold deliverable mail for `me` (`deliverable`: open threads, and what a closed
  // one kept for its starter), each read from the store once; index entries that no longer do are
  // dropped here (and only here, apart from boxRemoved).
  function pendingThreads(me) {
    const ids = pending.get(me.boxId, me.session);
    if (!ids) return [];
    const out = [];
    for (const id of [...ids]) {
      const thread = store.thread(id);
      const side = thread ? sideOf(thread, me) : null;
      if (!side || deliverable(thread, side).length === 0) {
        pending.delete(me.boxId, me.session, id);
        continue;
      }
      out.push({ thread, side });
    }
    return out;
  }

  // A thread the hub made, or found in the store at boot, goes into `naming` under both its sides,
  // a side marked gone left out: the thread no longer names the session under that name.
  function indexNaming(thread) {
    for (const side of SIDES) if (thread[side].gone !== true) naming.add(thread[side].boxId, thread[side].session, thread.id);
  }

  // The threads, open or closed, that name `me` ({ boxId, session }) on either side, each read
  // from the store once. An id the store no longer has (pruned) is dropped from the index here.
  function threadsNaming(me) {
    const ids = naming.get(me.boxId, me.session);
    if (!ids) return [];
    const out = [];
    for (const id of [...ids]) {
      const thread = store.thread(id);
      if (thread) out.push(thread);
      else naming.delete(me.boxId, me.session, id);
    }
    return out;
  }

  const replyWaitOn = (me, threadId) => {
    const set = replyWaits.get(me.boxId, me.session);
    if (set) for (const w of set) if (w.threadIds.includes(threadId)) return w;
    return null;
  };
  // The longest-held waiter of `me` whose own pane can take mail (header), or null. `marks` is the
  // box's pane marks, already read (null: unreachable).
  const firstWaiter = (me, marks) => {
    const set = waiters.get(me.boxId, me.session);
    if (set) for (const w of set) if (paneReady(marks, w)) return w;
    return null;
  };

  // Is a waiter of `me` held on a pane whose own marker names `me`'s session, whatever its state?
  // That waiter will take mail once its pane's turn is over; one on a pane with no such marker never
  // will, so `who` does not call it listening.
  const markedWaiter = (me, marks) => {
    const set = waiters.get(me.boxId, me.session);
    if (set) for (const w of set) if (marks !== null && Object.hasOwn(marks, w.pane) && marks[w.pane]?.session === me.session) return true;
    return false;
  };

  // Could anything of `me`'s take a message right now? Cheap: no store reads.
  function canTake(me) {
    if (!mayHand(me) || !pending.get(me.boxId, me.session)) return false;
    if (replyWaits.get(me.boxId, me.session)) return true;
    return firstWaiter(me, marksOf(me.boxId)) !== null;
  }

  // Hands `me`'s queued mail, oldest first, to whoever can take it. Synchronous on the store.
  function deliverTo(me, boxes, policies) {
    if (!mayHand(me)) return;
    const queue = [];
    for (const { thread, side } of pendingThreads(me)) {
      for (const m of deliverable(thread, side)) if (m.state === 'queued') queue.push({ thread, side, m });
    }
    queue.sort((a, b) => a.m.at - b.m.at); // stable: one thread's messages keep their order
    const marks = marksOf(me.boxId);
    const allowed = new Map(); // thread id -> the permission re-check, made once per thread
    for (const { thread, side, m } of queue) {
      const wait = replyWaitOn(me, thread.id);
      const waiter = wait ? null : firstWaiter(me, marks);
      if (!wait && !waiter) continue;
      if (!allowed.has(thread.id)) allowed.set(thread.id, thread.state === 'open' ? keepIfPermitted(thread, policies) : permitted(thread, policies));
      // A closed thread's note is Tmuxifier's own word to its starter: no permission to re-check. A
      // kept message of the worker's whose permission is gone is dropped, as a close would drop it.
      if (!allowed.get(thread.id) && (thread.state === 'open' || m.kind !== 'note')) {
        if (thread.state !== 'open') store.setMessageState(thread.id, m.id, 'dropped');
        continue;
      }
      const from = nameOf(boxes, thread[otherSide(side)]);
      if (wait) {
        markDelivered(thread.id, m.id);
        wait.settle({ got: true, text: entryText('wait', thread, side, m, from) });
      } else {
        store.setMessageState(thread.id, m.id, 'handed', { handedAt: now(), handedPane: waiter.pane });
        waiter.settle({ text: entryText('wake', thread, side, m, from, waiter.knows), messageId: m.id });
      }
    }
  }

  // Offer the queued mail of `recipient` ({ boxId, session }) to whoever can take it. Reads the
  // box list and the policy only when someone can.
  async function pump(recipient) {
    try {
      if (!canTake(recipient)) return;
      const boxes = await boxesNow();
      const policies = await readPolicies();
      deliverTo(recipient, boxes, policies);
    } catch (e) {
      console.error(`[tmuxifier] agent mail: delivery failed: ${e.message}`);
    }
  }

  // A message the hub just queued for `recipient` on `threadId`: index it, offer it at once.
  function queued(recipient, threadId, boxes, policies) {
    pending.add(recipient.boxId, recipient.session, threadId);
    if (canTake(recipient)) deliverTo(recipient, boxes, policies);
  }

  // ---- files (header) ----

  // The refusal that a send's or reply's file ids earn before anything else is looked at, or null.
  function idsProblem(ids) {
    if (!Array.isArray(ids)) return refusalText('file-not-staged');
    if (ids.length === 0) return null;
    if (ids.length > MAX_FILES_PER_MESSAGE) return refusalText('too-many-files');
    if (!files || new Set(ids).size !== ids.length) return refusalText('file-not-staged');
    return null;
  }

  // The files of the message about to be stored, taken from `me`'s staged `ids` with room made for
  // them: `{ entries }` for addMessage, or `{ text, taken }`, a refusal (`taken`: ids no longer
  // staged, whose bytes the refusal deletes). Synchronous: it sits inside the stretch that ends at
  // addMessage, so it starts the deletion of what it pushed out and does not wait for it.
  function attach(me, ids) {
    if (ids.length === 0) return { entries: [] };
    const taken = files.take(me, ids);
    if (!taken) return { text: refusalText('file-not-staged'), taken: [] };
    const room = store.makeFileRoom(taken.reduce((n, f) => n + f.size, 0), maxTotalBytes);
    if (!room.ok) return { text: refusalText('files-full'), taken: taken.map((f) => f.id) };
    if (room.removed.length > 0) {
      files.remove(room.removed).catch((e) => console.error(`[tmuxifier] agent mail: removing the bytes of ${room.removed.length} file(s) for space failed: ${e?.message ?? e}`));
    }
    return { entries: taken };
  }

  // A refused send or reply that named ids: what `me` still had staged of them is deleted, and so is
  // what it had already taken (no longer staged, so `discard` would not find it).
  async function letGo(me, ids, taken = []) {
    if (!files || !Array.isArray(ids) || ids.length === 0) return;
    try {
      await files.discard(me, ids);
      if (taken.length > 0) await files.remove(taken);
    } catch (e) {
      console.error(`[tmuxifier] agent mail: deleting the files of a refused message failed: ${e?.message ?? e}`);
    }
  }

  // The answer to a send or reply: its status line, then one line per file it attached.
  const withAttached = (text, entries) => [text, ...attachedLines(entries)].join('\n');

  // Boot: the store as loaded is brought inside its bounds before anything is indexed.
  prune();

  // The indexes, from the store as loaded.
  for (const loaded of store.threads()) {
    // A note that went stale while Tmuxifier was down is never indexed as mail (header).
    const t = expireNotes(loaded, now()) ? store.thread(loaded.id) : loaded;
    indexNaming(t);
    for (const side of SIDES) if (t[side].gone !== true && deliverable(t, side).length > 0) pending.add(t[side].boxId, t[side].session, t.id);
    if (watchedMessage(t, now()) !== null) watching.add(t.peer.boxId, t.peer.session, t.id);
  }

  // ---- operations ----

  async function who(caller) {
    const me = callerOf(caller);
    if (!me) return badCaller();
    const boxes = await boxesNow();
    const policies = await readPolicies();
    const denied = agentCheck(me, boxes);
    if (denied) return refuse(me, '', denied);
    const rows = [];
    const starters = [];
    for (const box of boxes) {
      if (!box || typeof box.id !== 'string') continue;
      if (!mayStart(policies, me.boxId, box.id).ok) continue;
      const marks = marksOf(box.id);
      if (!marks) continue;
      const record = await recordOf(box.id);
      if (canStart(record) && mailInstalled(box.id)) starters.push({ box: labelOf(boxes, box.id) || box.id, projects: record.projects.map((p) => p.name) });
      // One row per session a pane mark names, with the summary of its panes.
      const sessions = new Set(Object.keys(marks).map((pane) => marks[pane]?.session));
      for (const session of [...sessions].filter((s) => typeof s === 'string' && SESSION_NAME_RE.test(s)).sort()) {
        if (box.id === me.boxId && session === me.session) continue;
        const state = sessionState(marks, session);
        if (!Object.hasOwn(STATE_WORD, state)) continue;
        rows.push({ box: labelOf(boxes, box.id) || box.id, session, state: state === 'working' && delegated(marks, session) ? CAN_ANSWER : STATE_WORD[state], listening: markedWaiter({ boxId: box.id, session }, marks) });
      }
    }
    return { ok: true, text: renderWho(rows, starters) };
  }

  async function send(caller, target, rawBody, { fresh, files: ids = [], model, effort } = {}) {
    const me = callerOf(caller);
    if (!me) return badCaller();
    const { taken, ...out } = await sendFrom(me, target, rawBody, fresh, ids, { model, effort });
    if (!out.ok) await letGo(me, ids, taken);
    return out;
  }

  // The store's `ask` for what a sender wants the work to run on, or undefined when it did not say.
  function askOf({ model, effort }, via) {
    if (model === undefined && effort === undefined) return undefined;
    return { ...(model !== undefined && { model }), ...(effort !== undefined && { effort }), via };
  }

  // send for a valid caller. A refusal may carry `taken` (letGo).
  async function sendFrom(me, target, rawBody, fresh, ids, runOn) {
    const typed = cleanTarget(target);
    const early = idsProblem(ids);
    if (early) return refuse(me, typed, early);
    let boxes = await boxesNow();
    let policies = await readPolicies();
    const denied = agentCheck(me, boxes);
    if (denied) return refuse(me, typed, denied);
    // The caller's own send switch first: a box that may not send learns nothing from a
    // refusal about which boxes exist.
    const mine = Object.hasOwn(policies, me.boxId) ? policies[me.boxId] : null;
    if (mine?.send !== true) return refuse(me, typed, refusalText('send-off'));
    const to = resolveTarget(target, boxes, me.boxId);
    if (!to) return refuse(me, typed, refusalText('unknown-box', { target: typed }));
    const peer = { boxId: to.box.id, session: to.session };
    // A bare target never picks the caller's own session (bareSession), so only an explicit one
    // can name it.
    if (!to.bare && peer.boxId === me.boxId && peer.session === me.session) return refuse(me, typed, refusalText('own-session'));
    const body = cleanBody(rawBody);
    const problem = bodyProblem(body);
    if (problem) return refuse(me, typed, refusalText(problem === 'empty' ? 'empty' : 'too-large'));
    // Read-only, and asked again when the files are taken: a stale id must start no worker.
    if (ids.length > 0 && !files.peek(me, ids)) return refuse(me, typed, refusalText('file-not-staged'));
    const allowed = mayStart(policies, me.boxId, peer.boxId);
    if (!allowed.ok) return refuse(me, typed, refusalText(allowed.code, { target: typed }));
    const { reachable, running } = readMark(peer);
    if (!reachable) return refuse(me, typed, refusalText('unreachable', { target: typed }));
    if (fresh !== undefined && !to.bare) return refuse(me, typed, refusalText('fresh-needs-box'));
    let start = null; // the `starts` entry of the worker this send goes to
    let via = 'subagent'; // how `runOn` takes effect (header)
    let pick = {};
    if (to.bare && fresh === undefined) {
      pick = bareSession(to.box, me);
      if (pick.several) return refuse(me, typed, refusalText('several-agents', { target: typed }));
    } else if (!to.bare && !running) {
      return refuse(me, typed, refusalText('no-agent', { who: nameOf(boxes, peer) }));
    }
    if (pick.session) {
      peer.session = pick.session;
    } else if (to.bare) {
      // No session of the box can take mail, or a fresh one was asked for.
      const where = labelOf(boxes, peer.boxId);
      const noAgent = peer.boxId === me.boxId
        ? refusalText('no-other-agent', { target: where })
        : refusalText('no-agent', { who: nameOf(boxes, peer) });
      const got = await workerFor(to.box, where, fresh, noAgent, runOn);
      if (got.text) return refuse(me, typed, got.text);
      start = got.entry;
      if (got.began) via = 'launch';
      peer.session = start.session;
      // The start took time: the box and the permission are read again (header). The worker
      // stays up either way.
      boxes = await boxesNow();
      policies = await readPolicies();
      if (!boxes.some((b) => b && b.id === peer.boxId)) return refuse(me, typed, refusalText('unknown-box', { target: typed }));
      const still = mayStart(policies, me.boxId, peer.boxId);
      if (!still.ok) return refuse(me, typed, refusalText(still.code, { target: typed }));
      // A `boxChanged` during those reads may have judged a joined start failed and dropped it,
      // closing the threads it held then: with no marker either, this send makes no thread on it.
      // From here to the thread's entry in `start.threadIds` nothing awaits.
      if (!starts.includes(start) && !readMark(peer).running) return refuse(me, typed, refusalText('start-failed', { target: where }));
    }
    // From here to addMessage nothing awaits (header: Files), so a refused attach leaves no thread.
    if (!store.hasRoom(closeForStorage)) return refuse(me, typed, refusalText('store-full'));
    const got = attach(me, ids);
    if (got.text) return { ...refuse(me, typed, got.text), taken: got.taken };
    const thread = store.createThread({ starter: me, peer });
    indexNaming(thread);
    const m = store.addMessage(thread.id, { from: 'starter', body, files: got.entries, ask: askOf(runOn, via) });
    watching.add(peer.boxId, peer.session, thread.id);
    start?.threadIds.push(thread.id);
    queued(peer, thread.id, boxes, policies);
    return { ok: true, threadId: thread.id, text: withAttached(sentText(boxes, thread.id, m.id), got.entries) };
  }

  async function reply(caller, threadId, rawBody, { files: ids = [], progress = false, noReply = false } = {}) {
    const me = callerOf(caller);
    if (!me) return badCaller();
    const { taken, ...out } = await replyFrom(me, threadId, rawBody, ids, { progress, noReply });
    if (!out.ok) await letGo(me, ids, taken);
    return out;
  }

  // reply for a valid caller. A refusal may carry `taken` (letGo).
  async function replyFrom(me, threadId, rawBody, ids, { progress, noReply }) {
    const early = idsProblem(ids);
    if (early) return refuse(me, threadId, early);
    const boxes = await boxesNow();
    const policies = await readPolicies();
    // Everything below is synchronous on the store, so the thread cannot change under it.
    const denied = agentCheck(me, boxes);
    if (denied) return refuse(me, threadId, denied);
    const thread = store.thread(threadId);
    const side = sideOf(thread, me);
    if (!side) return refuse(me, threadId, refusalText('not-a-participant'));
    if (thread.state !== 'open') return refuse(me, threadId, closedText(thread, side));
    if (!keepIfPermitted(thread, policies)) return refuse(me, threadId, closedText(store.thread(thread.id), side));
    const body = cleanBody(rawBody);
    const problem = bodyProblem(body);
    if (problem) return refuse(me, threadId, refusalText(problem === 'empty' ? 'empty' : 'too-large'));
    const recipient = thread[otherSide(side)];
    const got = attach(me, ids);
    if (got.text) return { ...refuse(me, threadId, got.text), taken: got.taken };
    // A note not yet delivered is about a silence this message ends (header: Status notes): it is
    // dropped, so no hand-off or ack can deliver it now. The pending index forgets it on its own.
    for (const n of thread.messages) {
      if (n.kind === 'note' && UNDELIVERED.includes(n.state)) store.setMessageState(thread.id, n.id, 'dropped');
    }
    // Only the side that reports can say that its report is still to come, and only the side that gave
    // the work that it expects no reply. Said by the other side, either is left out without a word.
    const m = store.addMessage(thread.id, {
      from: side, body, files: got.entries,
      progress: progress === true && side === 'peer' ? true : undefined,
      noReply: noReply === true && side === 'starter' ? true : undefined,
    });
    if (side === 'starter') watching.add(recipient.boxId, recipient.session, thread.id);
    queued(recipient, thread.id, boxes, policies);
    return { ok: true, text: withAttached(sentText(boxes, thread.id, m.id), got.entries) };
  }

  async function read(caller, threadId) {
    const me = callerOf(caller);
    if (!me) return badCaller();
    const boxes = await boxesNow();
    const policies = await readPolicies();
    const thread = store.thread(threadId);
    const side = sideOf(thread, me);
    if (!side) return refuse(me, threadId, refusalText('not-a-participant'));
    // A closed thread delivers only what a worker close kept for its starter (takeable).
    // A session whose idle close is under way is shown the thread but takes nothing (mayHand): what
    // it would take dies with it, and its lead must be told so.
    if (mayHand(me)) for (const m of takeable(thread, side, policies)) markDelivered(thread.id, m.id);
    return { ok: true, text: renderThread(viewFor(store.thread(thread.id), side), namesFn(boxes)) };
  }

  async function inbox(caller, { delegates = false, knowsNoReply = false } = {}) {
    const me = callerOf(caller);
    if (!me) return badCaller();
    const boxes = await boxesNow();
    const policies = await readPolicies();
    const items = [];
    // A session whose idle close is under way takes nothing (mayHand).
    for (const thread of mayHand(me) ? store.threads() : []) {
      const side = sideOf(thread, me);
      if (!side) continue;
      if (deliverable(thread, side).length === 0) continue;
      const pending = takeable(thread, side, policies);
      if (pending.length === 0) continue;
      const from = nameOf(boxes, thread[otherSide(side)]);
      for (const m of pending) items.push({ thread, side, m, from });
    }
    items.sort((a, b) => a.m.at - b.m.at); // oldest first; stable within one timestamp
    for (const { thread, m } of items) markDelivered(thread.id, m.id);
    // One item each, joined as renderInbox joins them, so a note can be worded as one.
    if (items.length === 0) return { ok: true, text: renderInbox([]) };
    return { ok: true, text: items.map(({ thread, side, m, from }) => entryText('inbox', thread, side, m, from, { delegates, knowsNoReply })).join('\n\n') };
  }

  // An upload (header: Files). Everything is decided before `files.stage` reads the stream, and
  // that refuses before it reads a byte too, so a refused upload leaves the body unread.
  async function stageFile(caller, spec, readable) {
    const me = callerOf(caller);
    if (!me) return badCaller();
    const target = `file ${typeof spec?.name === 'string' ? spec.name : ''}`;
    if (!files) return refuse(me, target, refusalText('file-not-staged'));
    const boxes = await boxesNow();
    const denied = agentCheck(me, boxes);
    if (denied) return refuse(me, target, denied);
    const out = await files.stage({ boxId: me.boxId, session: me.session, name: spec?.name, size: spec?.size }, readable);
    if (out.ok) return { ok: true, id: out.file.id, text: out.file.id };
    const text = refusalText(out.code, { mb: maxFileBytes / (1024 * 1024) });
    return out.code === 'stage-busy' ? { ok: false, text } : refuse(me, target, text);
  }

  // A file for the caller to download (header: Files): its path and what the listener sends with
  // it, and `done`, which records the fetch once the whole body was written.
  async function fetchFile(caller, fileId) {
    const me = callerOf(caller);
    if (!me) return badCaller();
    if (!files) return refuse(me, fileId, refusalText('file-not-staged'));
    const boxes = await boxesNow();
    const policies = await readPolicies();
    // Synchronous on the store from here.
    const denied = agentCheck(me, boxes);
    if (denied) return refuse(me, fileId, denied);
    const hit = store.findFile(fileId);
    const thread = hit ? store.thread(hit.threadId) : null;
    const side = sideOf(thread, me);
    // Not a side of the thread, or a dropped message of the other side: one refusal for both.
    if (!side || (hit.state === 'dropped' && hit.from !== side)) return refuse(me, fileId, refusalText('not-a-participant'));
    if (thread.state !== 'open') {
      // The one closed-thread exception (header: Files): after a worker close, the starter may still
      // fetch the files of the peer's messages it was not denied, under the permission as it stands
      // (not keepIfPermitted: the thread is closed already). Anything else refuses as the close reads.
      const left = WORKER_CLOSES.includes(thread.reason) && side === 'starter' && hit.from === 'peer' && hit.state !== 'dropped';
      if (!left || !permitted(thread, policies)) return refuse(me, fileId, closedText(thread, side));
    } else if (!keepIfPermitted(thread, policies)) {
      return refuse(me, fileId, closedText(store.thread(thread.id), side));
    }
    const { file } = hit;
    if (file.removed !== undefined) return refuse(me, fileId, refusalText('file-removed', { reason: file.removed }));
    let recorded = false;
    const done = () => {
      if (recorded) return;
      recorded = true;
      store.noteFetch(file.id, me);
    };
    return { ok: true, path: files.pathOf(file.id), name: file.name, size: file.size, sha256: file.sha256, done };
  }

  // The waiter's held request. A malformed caller or pane, or an aborted signal, is answered idle
  // at once and never listens. No marker is required: a waiter armed at SessionStart may connect
  // before the first sweep sees the agent, and handing needs a `ready` marker on its pane anyway.
  function waitMail(caller, pane, signal, { delegates = false, knowsNoReply = false } = {}) {
    const me = callerOf(caller);
    if (!me || typeof pane !== 'string' || !PANE_RE.test(pane) || signal?.aborted) return Promise.resolve(IDLE());
    // One waiter runs per pane (the box-side lock), so a new one proves the older waiters of
    // this session's pane dead (an orphaned request): they end idle now, and mail is only ever
    // handed to the newest waiter of a pane.
    for (const w of [...(waiters.get(me.boxId, me.session) ?? [])]) if (w.pane === pane) w.settle(IDLE());
    const { held, promise } = hold(waiters, me, holdMs, signal, IDLE, IDLE());
    held.pane = pane;
    held.knows = { delegates, knowsNoReply };
    // Offer again: what was handed on this pane (that request has ended without an ack), or so
    // long ago that its waiter is surely gone, goes back in the queue.
    const at = now();
    for (const { thread, side } of pendingThreads(me)) {
      for (const m of deliverable(thread, side)) {
        if (m.state === 'handed' && (m.handedPane === pane || !(at - m.handedAt <= REOFFER_MS))) {
          store.setMessageState(thread.id, m.id, 'queued');
        }
      }
    }
    void pump(me);
    return promise;
  }

  // `tmx wait`. Answers at once with every reply already queued for the caller on those threads,
  // or with the status lines when one of them is closed (or its permission is gone); otherwise
  // holds until a message for the caller arrives on one of them (the first one is returned), a
  // thread closes, the timeout, or the abort. The caller must be a participant of every thread.
  async function waitReplies(caller, threadIds, timeoutMs, signal) {
    const me = callerOf(caller);
    if (!me) return { got: false, text: badCaller().text };
    const ids = Array.isArray(threadIds) ? [...new Set(threadIds)] : [];
    const ms = clampWait(timeoutMs);
    const boxes = await boxesNow();
    const policies = await readPolicies();
    // Synchronous on the store from here.
    const notMine = (target) => ({ got: false, text: refuse(me, target, refusalText('not-a-participant')).text });
    if (ids.length === 0) return notMine('');
    for (const id of ids) if (!sideOf(store.thread(id), me)) return notMine(id);
    // A caller that has gone takes nothing: what it would take could never reach it.
    if (signal?.aborted) return { got: false, text: statusLines(me, ids, boxes) };
    for (const id of ids) {
      const t = store.thread(id);
      if (t.state === 'open') keepIfPermitted(t, policies);
    }
    const taken = [];
    let closed = false;
    for (const id of ids) {
      const t = store.thread(id);
      if (t.state !== 'open') closed = true;
      // A closed thread gives only what a worker close kept for its starter (takeable). A
      // session whose idle close is under way takes nothing (mayHand): the wait holds, and a close
      // that does not happen hands it what queued meanwhile.
      const side = sideOf(t, me);
      if (mayHand(me)) for (const m of takeable(t, side, policies)) if (m.state === 'queued') taken.push({ t, side, m });
    }
    if (taken.length > 0) {
      taken.sort((a, b) => a.m.at - b.m.at);
      for (const { t, m } of taken) markDelivered(t.id, m.id);
      const text = taken.map(({ t, side, m }) => entryText('wait', t, side, m, nameOf(boxes, t[otherSide(side)])));
      return { got: true, text: text.join('\n\n') };
    }
    if (closed) return { got: false, text: statusLines(me, ids, boxes) };
    const lines = () => ({ got: false, text: statusLines(me, ids, lastBoxes) });
    const { held, promise } = hold(replyWaits, me, ms, signal, lines, { got: false, text: '' });
    held.threadIds = ids;
    return promise;
  }

  // The prompt hook's confirmation. Only a `handed` message addressed to the caller moves; the id
  // comes from text the agent read, which may quote another message's tag.
  async function ack(caller, messageId) {
    const me = callerOf(caller);
    if (!me || typeof messageId !== 'string' || !MSG_ID_RE.test(messageId)) return false;
    for (const { thread, side } of pendingThreads(me)) {
      const m = thread.messages.find((x) => x.id === messageId && x.from !== side && x.state === 'handed');
      if (m) {
        markDelivered(thread.id, m.id);
        return true;
      }
    }
    return false;
  }

  // A pane in the middle of a turn asks whether mail waits for its session (header: Mail is
  // waiting). Marks what it tells on and leaves it queued.
  async function waiting(caller, pane) {
    const me = callerOf(caller);
    if (!me || typeof pane !== 'string' || !PANE_RE.test(pane)) return NOT_WAITING();
    // Cheap first: this is asked by every working pane of every box, twice a minute.
    if (!mayHand(me) || !pending.get(me.boxId, me.session)) return NOT_WAITING();
    const inTurn = () => {
      const marks = marksOf(me.boxId);
      return marks !== null && Object.hasOwn(marks, pane) && marks[pane]?.session === me.session && !takesMail(marks[pane]);
    };
    if (!inTurn()) return NOT_WAITING();
    const boxes = await boxesNow();
    const policies = await readPolicies();
    // Synchronous on the store from here; the turn may have ended during the reads.
    if (!mayHand(me) || !inTurn()) return NOT_WAITING();
    const at = now();
    const due = [];
    for (const { thread, side } of pendingThreads(me)) {
      for (const m of takeable(thread, side, policies)) {
        const again = typeof m.toldAt !== 'number' || at - m.toldAt >= WAITING_AGAIN_MS;
        if (m.state === 'queued' && again && at - m.at >= WAITING_AFTER_MS) due.push({ thread, side, m });
      }
    }
    if (due.length === 0) return NOT_WAITING();
    due.sort((a, b) => a.m.at - b.m.at); // oldest first; stable within one thread
    for (const { thread, m } of due) store.setMessageState(thread.id, m.id, 'queued', { toldAt: at });
    const entries = due.map(({ thread, side, m }) => ({ from: nameOf(boxes, thread[otherSide(side)]), threadId: thread.id, kind: m.kind, role: side }));
    return { waiting: true, text: waitingText(entries) };
  }

  // The `starts` entries of `boxId` against its markers and pane listing (header table).
  function checkStarts(boxId) {
    const marks = marksOf(boxId);
    const rows = panesOf(boxId);
    for (const entry of starts.filter((s) => s.boxId === boxId)) {
      const drop = () => { starts.splice(starts.indexOf(entry), 1); };
      if (marks !== null && marksNaming(marks, entry.session).length > 0) { drop(); continue; }
      if (!Array.isArray(rows)) { entry.failedSeen = false; continue; }
      // Any pane of the session, not only its active one.
      const onClaude = rows.some((r) => r && r.session === entry.session && agentKindOf(r.cmd) === 'claude');
      const age = now() - entry.at;
      const failing = age >= WORKER_FAIL_MS && !onClaude;
      // The first failing look may have read a listing older than the start (header).
      if (failing && !entry.failedSeen) { entry.failedSeen = true; continue; }
      entry.failedSeen = false;
      if (failing) {
        drop();
        const target = cleanTarget(labelOf(lastBoxes, boxId) || boxId);
        for (const id of entry.threadIds) {
          // Only a thread this close ends: one the operator already stopped logs nothing.
          const t = store.thread(id);
          if (!t || t.state !== 'open' || !endThread(id, WORKER_FAILED_REASON)) continue;
          store.addRefusal({ from: t.starter, target, reason: statusPhrase('closed-worker-failed') });
        }
      } else if (age >= WORKER_STUCK_MS && onClaude) {
        entry.stuck = true;
      }
    }
  }

  // ---- status notes (header) ----

  const held = createHeld();
  const looks = new Map(); // thread id -> { key, kind }: the hold under way on its watched message

  // The box's listing clock, or null when there is none.
  function seqOf(boxId) {
    const n = listingSeq(boxId);
    return typeof n === 'number' && Number.isFinite(n) ? n : null;
  }

  // Ends the hold under way on a thread, if any.
  function forget(threadId) {
    const look = looks.get(threadId);
    if (!look) return;
    held.clear(look.key);
    looks.delete(threadId);
  }

  // What this look shows about `thread`'s watched message `m` (header: Status notes): the kind of
  // note it would earn once held, or null.
  function silenceOf(thread, m, at) {
    const peer = thread.peer;
    const state = receiverState({
      marks: marksOf(peer.boxId),
      panes: panesOf(peer.boxId),
      session: peer.session,
      pane: typeof m.handedPane === 'string' ? m.handedPane : undefined,
    });
    if (state === 'ready') {
      if (m.state !== 'delivered') return null;
      return waitingOnOther(threadsNaming(peer), peer, at) ? null : 'turn-ended';
    }
    if (state === 'absent') {
      if (!['queued', 'handed', 'delivered'].includes(m.state) || isWorkerSession(peer.session)) return null;
      return starts.some((s) => s.boxId === peer.boxId && s.session === peer.session) ? null : 'agent-gone';
    }
    return null;
  }

  // Judges the box's gone workers first (their threads close), then the watched message of every
  // open thread whose receiver is on `boxId`, adding the note a held silence has earned for the
  // thread's starter. A throw about one thread is logged and the look goes on with the others.
  function judge(boxId) {
    const at = now();
    const seq = seqOf(boxId);
    judgeWorkers(boxId, at, seq);
    const sessions = watching.box(boxId);
    if (!sessions) return;
    for (const [session, ids] of [...sessions]) {
      for (const id of [...ids]) {
        try {
          judgeThread(boxId, session, id, at, seq);
        } catch (e) {
          console.error(`[tmuxifier] agent mail: judging thread ${id} failed: ${e.message}`);
        }
      }
    }
  }

  // One thread of `watching` (header: Status notes). The peer is compared by name: only an open
  // thread has a watched message, and a side marked gone is only ever on a closed one.
  function judgeThread(boxId, session, id, at, seq) {
    const thread = store.thread(id);
    const m = thread && thread.peer.boxId === boxId && thread.peer.session === session ? watchedMessage(thread, at) : null;
    if (!m) {
      watching.delete(boxId, session, id);
      forget(id);
      return;
    }
    const key = `${id}:${m.id}`;
    const kind = noteAllowed(thread) ? silenceOf(thread, m, at) : null;
    const look = looks.get(id);
    if (look && (look.key !== key || look.kind !== kind)) forget(id);
    if (kind === null) return;
    looks.set(id, { key, kind });
    if (!held.check(key, true, kind === 'turn-ended' ? NOTE_ENDED_MS : NOTE_GONE_MS, at, seq)) return;
    forget(id);
    store.addNote(id, kind);
    pending.add(thread.starter.boxId, thread.starter.session, id);
    void pump(thread.starter);
  }

  // The hold of a worker session's absence (header: A worker that is gone).
  const goneKey = (boxId, session) => `gone:${boxId}:${session}`;

  // Every worker-shaped session of `boxId` that a thread names (`naming`): gone once it has been
  // absent, with no `starts` entry and a live thread (open, or closed holding something kept for it
  // as starter), for NOTE_GONE_MS on a newer read. Then each live thread is ended (`workerGone`).
  // A throw about one session is logged and the look goes on with the box's other sessions.
  function judgeWorkers(boxId, at, seq) {
    const sessions = naming.box(boxId);
    if (!sessions) return;
    const marks = marksOf(boxId);
    const panes = panesOf(boxId);
    for (const session of [...sessions.keys()]) {
      if (!isWorkerSession(session)) continue;
      try {
        judgeWorker({ boxId, session }, marks, panes, at, seq);
      } catch (e) {
        console.error(`[tmuxifier] agent mail: judging worker ${session} failed: ${e.message}`);
      }
    }
  }

  // One worker session of `judgeWorkers`; `marks` and `panes` are its box's, already read.
  function judgeWorker(me, marks, panes, at, seq) {
    const { boxId, session } = me;
    const absent = receiverState({ marks, panes, session }) === 'absent'
      && !starts.some((s) => s.boxId === boxId && s.session === session);
    const live = absent ? threadsNaming(me).filter((t) => liveFor(t, me)) : [];
    const key = goneKey(boxId, session);
    if (!held.check(key, live.length > 0, NOTE_GONE_MS, at, seq)) return;
    held.clear(key);
    for (const t of live) {
      try {
        workerGone(t, me, at);
      } catch (e) {
        console.error(`[tmuxifier] agent mail: closing thread ${t.id} of an ended worker failed: ${e.message}`);
      }
    }
  }

  // Ends `thread`, which names the gone worker `me` (header: A worker that is gone): its notes not yet
  // delivered are dropped; an open thread then gets the `agent-gone` note when the worker is its peer
  // and the starter's message is unanswered, and closes. When the worker is the thread's starter,
  // nothing the close kept may reach the next holder of its name. Synchronous, but not atomic: if
  // `addNote` throws, the notes already dropped stay dropped and the thread stays open, otherwise
  // unchanged; the caller logs the throw, and the thread, still naming an absent worker, is judged
  // again from a fresh hold (another NOTE_GONE_MS on a newer read), which runs this again.
  function workerGone(thread, me, at) {
    for (const n of thread.messages) {
      if (n.kind === 'note' && UNDELIVERED.includes(n.state)) store.setMessageState(thread.id, n.id, 'dropped');
    }
    const side = sideOf(thread, me);
    if (thread.state === 'open') {
      if (side === 'peer' && watchedMessage(thread, at) !== null) store.addNote(thread.id, 'agent-gone');
      endThread(thread.id, WORKER_ENDED_REASON);
      watching.delete(thread.peer.boxId, thread.peer.session, thread.id);
      forget(thread.id);
    }
    if (side === 'starter') {
      dropLeft(store.thread(thread.id));
      return;
    }
    // The note, and whatever the worker had sent that its lead has not taken, are for the starter.
    pending.add(thread.starter.boxId, thread.starter.session, thread.id);
    void pump(thread.starter);
  }

  // ---- idle workers (header) ----

  const quietSince = new Map(); // box id -> Map(session -> when it was first seen quiet)
  const notMail = new Map(); // box id -> Set of sessions the close answered `not-mail`
  const attachedAt = new Map(); // box id -> Map(session -> when the close answered `attached` or `shared`)
  const closeFailed = new Map(); // box id -> Map(session -> when the close last failed)
  const awaySince = new Map(); // box id -> Map(session -> { since, seq }): first seen running no agent

  // What this look shows about the box's worker sessions: each one `workerQuiet` keeps its quiet
  // time (set at its first quiet look), every other one loses it; an unreachable box or an
  // incomplete listing clears them all. With a complete listing, the memories of sessions it no
  // longer shows go, and so do `attached` answers past ATTACHED_RETRY_MS. True when complete.
  function trackQuiet(boxId, at) {
    const marks = marksOf(boxId);
    const panes = panesOf(boxId);
    const sessions = sessionsOf(boxId);
    if (marks === null || !Array.isArray(panes) || !Array.isArray(sessions)) {
      quietSince.delete(boxId);
      return false;
    }
    const listed = new Set();
    for (const p of panes) if (p && typeof p.session === 'string') listed.add(p.session);
    for (const s of sessions) if (s && typeof s.name === 'string') listed.add(s.name);
    const before = quietSince.get(boxId);
    const next = new Map();
    for (const session of listed) {
      if (!isWorkerSession(session)) continue;
      try {
        if (workerQuiet({ session, panes, marks, sessions })) next.set(session, before?.get(session) ?? at);
      } catch (e) {
        console.error(`[tmuxifier] agent workers: reading whether ${session} is quiet failed: ${e.message}`);
      }
    }
    if (next.size > 0) quietSince.set(boxId, next);
    else quietSince.delete(boxId);
    const refused = notMail.get(boxId);
    if (refused) {
      for (const session of [...refused]) if (!listed.has(session)) refused.delete(session);
      if (refused.size === 0) notMail.delete(boxId);
    }
    const asked = attachedAt.get(boxId);
    if (asked) {
      for (const [session, t] of [...asked]) if (!listed.has(session) || !(at - t < ATTACHED_RETRY_MS)) asked.delete(session);
      if (asked.size === 0) attachedAt.delete(boxId);
    }
    // Kept past its retry window while the session is listed: the entry is also what logs a session's
    // failing close only once.
    const failed = closeFailed.get(boxId);
    if (failed) {
      for (const session of [...failed.keys()]) if (!listed.has(session)) failed.delete(session);
      if (failed.size === 0) closeFailed.delete(boxId);
    }
    return true;
  }

  // The newest mail activity of a thread: its `activeAt` (its newest entry, notes included, or its
  // close) and every entry's delivery.
  const lastActivity = (t) => t.messages.reduce((n, m) => (Number.isFinite(m.deliveredAt) ? Math.max(n, m.deliveredAt) : n), t.activeAt);

  // What this look shows about the sessions of `boxId` that mail waits for (`pending`): one that runs
  // no agent (`receiverState` `absent`: a reachable box, a pane listing, no mark naming it, no agent
  // pane of it) keeps the time and the listing clock of the first look that saw it so; every other
  // one loses its entry, and an unreachable box or one with no pane listing clears them all (header:
  // Idle workers, "A report its lead does not take").
  function trackAway(boxId, at) {
    const sessions = pending.box(boxId);
    const marks = marksOf(boxId);
    const panes = panesOf(boxId);
    if (!sessions || marks === null || !Array.isArray(panes)) {
      awaySince.delete(boxId);
      return;
    }
    const before = awaySince.get(boxId);
    const next = new Map();
    for (const session of sessions.keys()) {
      if (receiverState({ marks, panes, session }) !== 'absent') continue;
      next.set(session, before?.get(session) ?? { since: at, seq: seqOf(boxId) });
    }
    if (next.size > 0) awaySince.set(boxId, next);
    else awaySince.delete(boxId);
  }

  // Has `other` ({ boxId, session }) run no agent for `ms`, as seen at looks at its box across a newer
  // read of it (with no listing clock, time alone judges, as for every held state)?
  function awayFor(other, ms, at) {
    const first = awaySince.get(other.boxId)?.get(other.session);
    if (!first || !(at - first.since >= ms)) return false;
    const seq = seqOf(other.boxId);
    return seq === null || first.seq === null || seq > first.seq;
  }

  // Does the undelivered entry `m` of open thread `t` still keep worker `me` from the idle close?
  // Anything addressed to the worker does, and so does a note (it expires by itself). A message the
  // worker itself sent holds only while its addressee can still be expected to take it: not once that
  // session has run no agent for the box's idle time, nor once the message is REPORT_HOLD_MS old.
  function holdsWorker(t, me, m, idleMs, at) {
    const mine = sideOf(t, me);
    if (mine === null || m.kind === 'note' || m.from !== mine) return true;
    if (at - m.at >= REPORT_HOLD_MS) return false;
    return !awayFor(t[otherSide(mine)], idleMs, at);
  }

  // May worker session `session` of `boxId`, quiet since `since`, be closed for `idleMs` of idleness
  // at `at`? The cheap tests first; the threads are read last (header: Idle workers).
  function idleSession(boxId, session, since, idleMs, at) {
    if (!(at - since >= idleMs)) return false;
    if (starts.some((s) => s.boxId === boxId && s.session === session)) return false;
    if (notMail.get(boxId)?.has(session)) return false;
    const asked = attachedAt.get(boxId)?.get(session);
    if (asked !== undefined && at - asked < ATTACHED_RETRY_MS) return false;
    // Inside its retry window a failing close is skipped, so the box's next idle worker is picked.
    const failedAt = closeFailed.get(boxId)?.get(session);
    if (failedAt !== undefined && at - failedAt < CLOSE_RETRY_MS) return false;
    const me = { boxId, session };
    const threads = threadsNaming(me);
    // Either direction on an open thread: nothing for it, nor anything of its own (its report, a note)
    // for the other side that still holds it (`holdsWorker`). A closed thread still live for it holds
    // an entry kept for it as starter: that is undelivered mail too, and the close would drop it.
    if (threads.some((t) => (t.state === 'open' ? t.messages.some((m) => UNDELIVERED.includes(m.state) && holdsWorker(t, me, m, idleMs, at)) : liveFor(t, me)))) return false;
    if (threads.some((t) => !(at - lastActivity(t) >= idleMs))) return false;
    return !waitingOnOther(threads, me, at);
  }

  // The first worker session of `boxId` that may be closed now, or null. A throw about one session
  // is logged and the others are still looked at.
  function idleCandidate(boxId, idleMs, at) {
    const quiet = quietSince.get(boxId);
    if (!quiet) return null;
    for (const [session, since] of [...quiet]) {
      try {
        if (idleSession(boxId, session, since, idleMs, at)) return session;
      } catch (e) {
        console.error(`[tmuxifier] agent workers: judging whether ${session} is idle failed: ${e.message}`);
      }
    }
    return null;
  }

  // The idle step of a look: the quiet times always; then, with a starter, no close of the box under
  // way and a session quiet for at least the shortest setting, one close begins, on its own.
  function idleStep(boxId) {
    const at = now();
    if (!trackQuiet(boxId, at) || !workers || !workerStore || closing.has(boxId)) return;
    if (idleCandidate(boxId, CLOSE_IDLE_MIN * MINUTE_MS, at) === null) return;
    const job = { session: null, closed: false };
    closing.set(boxId, job);
    closeIdle(boxId, job)
      .catch((e) => console.error(`[tmuxifier] agent workers: closing an idle worker of box ${JSON.stringify(boxId)} failed: ${e?.message ?? e}`))
      .finally(() => {
        // Only this close's own record: boxRemoved may have dropped it, and a newer one taken its place.
        if (closing.get(boxId) !== job) return;
        closing.delete(boxId);
        // Not closed: what queued for the session while nothing was handed to it goes now.
        if (job.session !== null && !job.closed) void pump({ boxId, session: job.session });
      });
  }

  // Reads the box's setting and the box, picks the session again on what holds now, and asks the
  // starter to close it. `job` is the box's record in `closing`: once it names the session nothing
  // is handed to that session (mayHand). A record no longer in `closing` (boxRemoved or
  // boxReaddressed dropped it) means the box was removed or became another machine meanwhile: it is
  // left alone, and the answer writes nothing back.
  async function closeIdle(boxId, job) {
    const live = () => closing.get(boxId) === job;
    const record = await recordOf(boxId);
    const minutes = record?.closeIdleMin;
    if (!Number.isInteger(minutes) || minutes < CLOSE_IDLE_MIN || minutes > CLOSE_IDLE_MAX) return;
    const boxes = await boxesNow();
    const box = Array.isArray(boxes) ? boxes.find((b) => b && b.id === boxId) : undefined;
    if (!box || !live()) return;
    const session = idleCandidate(boxId, minutes * MINUTE_MS, now());
    if (session === null) return;
    job.session = session;
    let res;
    let threw = null;
    try {
      res = await workers.close(box, session);
    } catch (e) {
      threw = e;
    }
    if (!live()) return;
    if (threw === null && res?.ok === true) {
      job.closed = true;
      closeFailed.get(boxId)?.delete(session);
      workerClosed(boxId, session);
    } else if (threw !== null || res?.code === 'close-failed' || res?.code === 'no-tmux') {
      failedClose(boxId, session, threw !== null ? (threw?.message ?? String(threw)) : res.code);
    } else if (res?.code === 'not-mail') {
      if (!notMail.has(boxId)) notMail.set(boxId, new Set());
      notMail.get(boxId).add(session);
    } else if (res?.code === 'attached' || res?.code === 'shared') {
      if (!attachedAt.has(boxId)) attachedAt.set(boxId, new Map());
      attachedAt.get(boxId).set(session, now());
    }
  }

  // A close of `session` that failed (`why`: the starter's code, or what a throw said): not asked for
  // again for CLOSE_RETRY_MS, and logged at its first failure only, so a box where it keeps failing
  // leaves one line, not one per look.
  function failedClose(boxId, session, why) {
    if (!closeFailed.has(boxId)) closeFailed.set(boxId, new Map());
    const failed = closeFailed.get(boxId);
    const first = !failed.has(session);
    failed.set(session, now());
    if (!first) return;
    const where = labelOf(lastBoxes, boxId) || boxId;
    console.error(`[tmuxifier] agent workers: closing the idle worker ${session} on ${where} failed: ${why}; it is asked again every ${CLOSE_RETRY_MS / MINUTE_MS} minutes and not logged again`);
  }

  // The starter killed `session`. Every open thread naming it is read now (one may have changed while
  // the close ran, and nothing was handed to the session meanwhile). One whose PEER is the session and
  // that holds an undelivered message from its starter (it arrived during the close) ends as a gone
  // worker's does (`workerGone`: the `agent-gone` note, then `worker ended`), so its lead learns the
  // message was not delivered. Every other one closes WORKER_CLOSED_REASON, which drops what was
  // undelivered: no note, nothing logged. A closed thread still live for the session (`liveFor`: it
  // kept something for it as starter) drops what it kept (`dropLeft`), as a gone worker's would. Then
  // the box is re-probed.
  function workerClosed(boxId, session) {
    const me = { boxId, session };
    const at = now();
    for (const t of threadsNaming(me)) {
      try {
        // A closed thread still live for it kept something for it as starter (one that ended during
        // the close): nothing may reach the next holder of its name.
        if (t.state !== 'open') {
          if (liveFor(t, me)) dropLeft(t);
          continue;
        }
        const side = sideOf(t, me);
        if (side === 'peer' && t.messages.some((m) => m.from === 'starter' && UNDELIVERED.includes(m.state))) {
          workerGone(t, me, at);
          continue;
        }
        // A note not yet taken is out of date: the close says what became of the worker.
        for (const n of t.messages) {
          if (n.kind === 'note' && UNDELIVERED.includes(n.state)) store.setMessageState(t.id, n.id, 'dropped');
        }
        endThread(t.id, WORKER_CLOSED_REASON);
        watching.delete(t.peer.boxId, t.peer.session, t.id);
        forget(t.id);
        // The close kept what the peer's side had sent. Where the worker is the starter that is mail
        // for a session that is gone, and its name is handed out again: dropped. Where it is the peer,
        // it is its own report, which its lead had not taken: still for the lead.
        const closed = store.thread(t.id);
        if (side === 'starter') dropLeft(closed);
        else if (deliverable(closed, 'starter').length > 0) {
          pending.add(closed.starter.boxId, closed.starter.session, closed.id);
          void pump(closed.starter);
        }
      } catch (e) {
        console.error(`[tmuxifier] agent mail: closing thread ${t.id} of an idle worker failed: ${e.message}`);
      }
    }
    held.clear(goneKey(boxId, session));
    quietSince.get(boxId)?.delete(session);
    const fail = (e) => console.error(`[tmuxifier] agent workers: re-probing box ${JSON.stringify(boxId)} after closing ${session} failed: ${e?.message ?? e}`);
    try {
      const out = onWorkerClosed(boxId);
      if (out && typeof out.catch === 'function') out.catch(fail);
    } catch (e) {
      fail(e);
    }
  }

  // The starter just started `session` on `boxId` (agentWorkers.js `onStarted`): no session of that
  // name existed a moment before, so whoever the threads naming it were with is gone, and the session
  // now under the name is another worker (header: A worker name handed out again). A thread still
  // live for the name ends first as a gone worker's does; then each side naming it is marked gone,
  // and the thread leaves the name's indexes. What the hub observed of the name goes too. Synchronous;
  // never throws: a throw about one thread is logged and the others are still done.
  function workerStarted(boxId, session) {
    try {
      if (typeof boxId !== 'string' || boxId === '' || !isWorkerSession(session)) return;
      const me = { boxId, session };
      const at = now();
      for (const t of threadsNaming(me)) {
        try {
          if (liveFor(t, me)) workerGone(t, me, at);
          for (const side of SIDES) {
            if (t[side].boxId === boxId && t[side].session === session) store.sideGone(t.id, side);
          }
          naming.delete(boxId, session, t.id);
          pending.delete(boxId, session, t.id);
        } catch (e) {
          console.error(`[tmuxifier] agent mail: taking thread ${t.id} from the reused name ${session} failed: ${e?.message ?? e}`);
        }
      }
      held.clear(goneKey(boxId, session));
      quietSince.get(boxId)?.delete(session);
      notMail.get(boxId)?.delete(session);
      attachedAt.get(boxId)?.delete(session);
      closeFailed.get(boxId)?.delete(session);
    } catch (e) {
      console.error(`[tmuxifier] agent mail: handling the start of ${String(session)} failed: ${e?.message ?? e}`);
    }
  }

  // The worker-shaped sessions of `boxId` that a thread live for them (`liveFor`) still names, either
  // side: a new worker must not take such a name (header: Idle workers). Never throws.
  function openWorkerNames(boxId) {
    try {
      const sessions = naming.box(boxId);
      if (!sessions) return [];
      return [...sessions.keys()].filter((session) => isWorkerSession(session)
        && threadsNaming({ boxId, session }).some((t) => liveFor(t, { boxId, session })));
    } catch (e) {
      console.error(`[tmuxifier] agent mail: listing the worker names threads hold failed: ${e.message}`);
      return [];
    }
  }

  // The box's markers were re-read: a start may have come up or failed, a silence may have held
  // long enough for a note, a worker may have sat idle long enough to close, and a session that
  // turned `ready` may take its mail now.
  function boxChanged(boxId) {
    checkStarts(boxId);
    try {
      expireStep(boxId);
    } catch (e) {
      console.error(`[tmuxifier] agent mail: expiring the notes of a box failed: ${e.message}`);
    }
    try {
      trackAway(boxId, now());
    } catch (e) {
      console.error(`[tmuxifier] agent mail: reading which sessions of a box run no agent failed: ${e.message}`);
    }
    try {
      judge(boxId);
    } catch (e) {
      console.error(`[tmuxifier] agent mail: judging the threads of a box failed: ${e.message}`);
    }
    try {
      idleStep(boxId);
    } catch (e) {
      console.error(`[tmuxifier] agent workers: looking for idle workers failed: ${e.message}`);
    }
    const sessions = pending.box(boxId);
    if (!sessions) return;
    for (const session of [...sessions.keys()]) {
      const me = { boxId, session };
      if (canTake(me)) void pump(me);
    }
  }

  // Open threads whose permission is gone close. What a closed thread kept for its starter is
  // dropped here only when the starter's box is no longer listed (a box list that cannot be read
  // drops nothing); a kept message's permission is re-checked when it is handed (`takeable`).
  async function policyChanged() {
    let listed = null;
    try {
      listed = new Set((await boxesNow()).map((b) => b?.id));
    } catch { /* names keep the last list read */ }
    const policies = await readPolicies();
    for (const t of store.threads()) {
      if (t.state === 'open') keepIfPermitted(t, policies);
      else if (listed && !listed.has(t.starter.boxId)) dropLeft(t);
    }
  }

  // The box's host, user, port or jump host changed: it is another machine for mail (CLAUDE.md "A
  // re-addressed box is another machine for mail"). What the hub OBSERVED of the old one goes, as
  // `boxRemoved` drops it: the quiet times, the `not-mail`, `attached` and failed-close memories, the
  // holds of its gone workers and of the silences of threads whose receiver is on it, and a close
  // under way (its answer, about the old machine, then writes nothing back). The threads, the indexes
  // and the policy stay: the box is still listed. Synchronous; the caller kicks the mail sync after.
  function boxReaddressed(boxId) {
    for (const ids of watching.box(boxId)?.values() ?? []) for (const id of ids) forget(id);
    for (const session of naming.box(boxId)?.keys() ?? []) held.clear(goneKey(boxId, session));
    quietSince.delete(boxId);
    awaySince.delete(boxId);
    notMail.delete(boxId);
    attachedAt.delete(boxId);
    closeFailed.delete(boxId);
    closing.delete(boxId);
  }

  async function boxRemoved(boxId) {
    // Its starts: boxChanged never runs for it again, and a send must not join one later.
    for (let i = starts.length - 1; i >= 0; i--) if (starts[i].boxId === boxId) starts.splice(i, 1);
    bareStarting.delete(boxId);
    removals.set(boxId, (removals.get(boxId) ?? 0) + 1);
    await refreshBoxes();
    for (const t of store.threads()) {
      if (t.state === 'open' && (t.starter.boxId === boxId || t.peer.boxId === boxId)) endThread(t.id, 'box removed');
      // What a closed thread still holds for a starter on this box can never reach it.
      else if (t.starter.boxId === boxId) dropLeft(t);
    }
    for (const w of [...(waiters.box(boxId)?.values() ?? [])].flatMap((set) => [...set])) w.settle(IDLE());
    pending.dropBox(boxId);
    for (const ids of watching.box(boxId)?.values() ?? []) for (const id of ids) forget(id);
    watching.dropBox(boxId);
    for (const session of naming.box(boxId)?.keys() ?? []) held.clear(goneKey(boxId, session));
    quietSince.delete(boxId);
    awaySince.delete(boxId);
    notMail.delete(boxId);
    attachedAt.delete(boxId);
    closeFailed.delete(boxId);
    // A close under way finds its record gone and writes nothing back (closeIdle).
    closing.delete(boxId);
  }

  // The operator's close. False for an unknown thread and for one already closed.
  async function closeThread(threadId, reason = 'operator') {
    await refreshBoxes();
    const t = store.thread(threadId);
    if (!t || t.state !== 'open') return false;
    return endThread(t.id, reason);
  }

  function listening(boxId) {
    const out = Object.create(null);
    for (const [session, set] of waiters.box(boxId) ?? []) out[session] = set.size;
    return out;
  }

  return {
    who, send, reply, read, inbox, stageFile, fetchFile,
    waitMail, waitReplies, ack, waiting, boxChanged, policyChanged, boxRemoved, boxReaddressed, closeThread, listening, threadStatus, threadPhase, prune,
    openWorkerNames,
    workerStarted,
  };
}
