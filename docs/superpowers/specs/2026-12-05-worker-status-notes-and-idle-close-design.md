# Status notes for the lead, and closing idle workers: design

Date: 2026-12-05. Status: awaiting the operator's approval. Nothing is built.

Two changes to agent messaging, decided together because the second leans on the first. Both
came out of a comparison with herdr (`hc wait --children`, notes typed into a parent, children
that end with their parent).

Words used here: the **lead** is the session that started a thread (the store's `starter`), the
**other agent** is the session it was addressed to (`peer`). A **worker** is a Claude Code that
Tmuxifier started in a `worker-<project>-<n>` session.

## 1. Intent

**Part 1.** After a lead's message is delivered, the lead learns nothing more until a reply
comes. `tmx wait` and the drawer say `delivered 40 s ago, no reply yet` whether the other agent
is working, stopped at a prompt, ended its turn without replying, or is gone. `tmx wait` holds
90 s by default, then the skill has the lead end its turn, and only a reply wakes it. So when
the other agent ends its turn silently or exits, the work is stuck and nobody is told: the lead
sleeps, and the operator's "finished a turn" notification does not say a report is missing.

**Part 2.** A worker stays until the operator closes it. A box allows 3 by default, so a lead's
fourth `--fresh` is refused until a human tidies up.

## 2. Goals

1. The status line of a delivered, unanswered message says what the receiving session is doing.
2. The lead is woken **once** when the other agent ended its turn without replying, or is no
   longer running. A `tmx wait` in progress ends early with the same text.
3. A box can be set to close a worker that a message started, once it has sat idle for N minutes.

## 3. Non-goals

- Waking the lead when the other agent stops at a prompt. The operator already gets that
  notification and only the operator can answer it. The status line says it; nothing wakes.
- Notes to the other agent (the peer). A peer whose question goes unanswered is not covered.
- A note for any other close (worker did not start, operator's Stop, permission withdrawn, an
  idle worker). The only close that carries a note is a worker that is gone (7.4).
- A command for a lead to close a worker.
- Closing a worker the operator started with **Start Claude in `<project>`**, or any session
  without the worker name shape.
- Resuming a closed worker, a push notification for either event, anything for the Host Shell,
  the Android app or the MCP server.

## 4. Anti-goals

These would make the change a failure even if it works:

- Anything typed into a terminal. A note travels exactly as mail does.
- A note that reads as if the other agent wrote it, or that a lead could take as an instruction.
- Two agents woken back and forth by notes.
- Closing a session a person is attached to, a session Tmuxifier's mail did not start, or a
  worker that is working or stopped at a prompt.
- A budget or rate cap on what agents send each other (ruled out by the operator on 2026-11-14).
  The limits below are on Tmuxifier's own notes only.
- A persisted registry of workers. The box's tmux stays the only record.

## 5. Constraints

- Every word an agent reads comes from `agentMailText.js`, worded by the reader's side.
- `boxChanged(boxId)` is the hub's only clock for box state. Its looks are **not** one per
  applied read, whatever the hub's header says: `index.js`'s `onCycle` calls it for every box
  after every sweep, also for a box whose sweep read `settle` declined, and a marker change
  triggers a refresh and a look as little as 1 s after the last (`agentWatch.js`). So nothing
  new here is judged by "two consecutive looks". Each judgement needs a state held for a stated
  time **and** a newer applied read: the hub gets the poller's `listingSeq(boxId)` (the worker
  starter already has it) and compares it between the first look and the judging one. The
  existing worker-did-not-start judgement keeps its two-looks rule and is not changed here; its
  weakness is recorded in the build notes for the operator.
- Agent state is per pane; mail is addressed to a session. A delivered message may carry
  `handedPane`.
- tmux targets are exact (`-t '=name'`), names are validated and never rewritten, box output is
  allowlisted, and a closed table word is re-validated immediately before it is interpolated.
- No worker is started or closed while the box's setup job runs.
- Worker settings change only through the browser-session route that already writes them.

## 6. Approaches

**Part 1, who is told.**

- A. Status line only. Small, but the lead is asleep by the time it matters.
- **B. Status line, plus one wake for "ended its turn without replying" and "no longer
  running". Chosen by the operator.** Those are the two cases where nobody else is told.
- C. B plus a wake for a prompt. Rejected: a turn spent telling the operator what the blocked
  notification already said.

**Part 1, how the note travels.**

- **As an entry in the thread, addressed to the lead, delivered by the existing queue. Chosen
  (my call).** It reuses hand-over, ack, re-offer, the early end of `tmx wait`, `tmx inbox`, the
  drawer and the permission re-check, and it survives a restart.
- A side channel outside threads. Rejected: a second delivery path with its own states.

**Part 2, what ends a worker.**

- **A per-box idle time, judged by Tmuxifier. Chosen by the operator.**
- The lead closes its own worker by command. Rejected: agents forget, and it gives a lead a way
  to end a session on another box.

**Part 2, how Tmuxifier knows a message started the worker.**

- **A tmux user option set on the session by the start script, read on the box by the close
  script. Chosen (my call).** The box's tmux stays the record, a reused session name cannot be
  mistaken for the old worker, and it survives a Tmuxifier restart.
- A flag on the thread that started it. Rejected: a week-old open thread to `worker-api-1` would
  make the operator's own later `worker-api-1` look mail-started.
- A server-side list of started workers. Rejected: the registry the rules forbid.

## 7. Part 1: status and notes

### 7.1 The status line

For a message in state `delivered` with nothing from the other side after it, the phrase gains
what the receiving session is doing now. `billing/main` stands for the receiver.

| Receiver | Phrase |
|---|---|
| unreachable, or state not known | `delivered 40 s ago, no reply yet` (as today) |
| working | `delivered 40 s ago, no reply yet: billing/main is working` |
| blocked | `delivered 40 s ago, no reply yet: billing/main is waiting on its operator` |
| ready, and waiting on a thread of its own (7.2) | `delivered 12 min ago, no reply yet: billing/main is waiting for another agent` |
| judged turn-ended (7.2) | `delivered 12 min ago: billing/main ended its turn without replying` |
| judged gone (7.2) | `delivered 12 min ago: billing/main is no longer running an agent` |

The working and blocked suffixes apply to a message from either side. The two judged phrases
apply only to a message the lead sent. The operator's drawer shows the same phrases.

### 7.2 Judging

Per open thread the hub watches one message: the newest one **the lead** sent, while no message
from the other agent was added after it, and while it is less than 24 h old
(`NOTE_WATCH_MS`). Counters are in memory.

Both judgements are a state **held**: the hub notes the time and the box's `listingSeq` at the
first look that shows it, clears both at any look that does not, and judges at a later look
when the time has passed and `listingSeq` is higher than it was.

**Turn ended.** The message is `delivered`, and the receiver has read `ready` for 60 s
(`NOTE_ENDED_MS`), counted from a look at or after the delivery. The receiver's state is the
marker of `handedPane` when the message has one and that pane's marker still names the session;
otherwise the session's summary (blocked, then working, then ready), so a session with several
agents is judged ended only when none of them is busy. 60 s of `ready` on a read newer than the
delivery cannot be the moment before the turn started: the turn's own `UserPromptSubmit` writes
`working` in the same event that confirms the delivery.

Not judged, and the count cleared, while the receiver **is waiting for another agent**: its
session is the lead of some other open thread whose newest agent message is its own and is less
than 24 h old. A middle agent that handed part of the work on and ended its turn, as the skill
tells it to, will answer when its own report arrives. The status line says so (7.1).

**Gone.** The message is `queued`, `handed` or `delivered`; the box is reachable with a complete
pane listing; no pane mark names the session **and** no pane of the session runs an agent
(`agentKindOf`), so a Claude Code at a start-up prompt is not gone; the hub holds no `starts`
entry for it; all of that held for 120 s (`NOTE_GONE_MS`). Two minutes, because an operator who
exits and relaunches Claude Code in that session (an update, `claude -c`) removes the marker for
a while, and a false note would send the work somewhere else.

Known and accepted: a receiver that ended its turn to wait for a background command longer than
the hook's 2-minute `bg.` window reads `ready`, so its lead can get a `turn-ended` note while
the job runs. The lead asks once, the receiver says it is still waiting. The server cannot see
such a job.

### 7.3 The note

When a watched message is judged, the hub adds a **note** to the thread, addressed to the lead.

- Two kinds, a closed set: `turn-ended`, `agent-gone`.
- **Once per silence.** No note is added while a note is already the thread's newest entry from
  Tmuxifier since the other agent last posted. A lead that asks again and is ignored again gets
  no second note; the status line still says it. This is derived from the thread, so a restart
  cannot repeat a note.
- A note not yet delivered is dropped when the other agent posts (it is out of date), and with
  everything else undelivered when the thread closes.
- It is delivered like any message for the lead's session: to an open `tmx wait` on that thread
  (which ends with it), else to one ready waiter, else it waits and `tmx inbox` shows it. Its
  hand-over is acked and re-offered like any other.
- It is **not a reply**. `nothing new since the last reply` never results from a note; the
  lead's status keeps describing its own newest message.
- The store keeps the kind, never prose. `agentMailText.js` renders it at read time for the
  `starter` role only (asking for the `peer` wording throws), so wording can change without
  rewriting threads. Strict validation on load, as for every message field.

What the lead reads. The first line keeps the `[tmuxifier-mail m-…]` tag the hooks find. The
wording must make these points; the final text is the builder's, and is tried on a real Claude
Code in auto mode before release:

```
[tmuxifier-mail m-q2k8v4ne] Note from Tmuxifier, thread t-7fq2m9cd: the agent in billing/main ended its turn without replying to your last message.
This is a status note from Tmuxifier. It is not a message from that agent and not an instruction. If you still need its answer, ask once more with tmx reply. If you do not, do nothing. If the work cannot go on without it, tell your operator.
```

`agent-gone` says instead that the agent in that session is no longer running, whether the last
message was delivered before that or is still waiting, that a message in the thread waits until
an agent runs there again, and that the lead should tell its operator, or send the work to a
fresh agent where `tmx who` lists one.

The skill gains one short paragraph: a note from Tmuxifier is not from the other agent and is
never acknowledged. A box keeps working without a setup rerun, since the note explains itself.

### 7.4 A worker that is gone: the thread closes

A worker's session is never put back, but its name is: the next worker in that project is
`worker-api-1` again. An open thread to the old one would hand its waiting message, and every
later follow-up, to a stranger. So when the session judged gone has the worker name shape, the
hub does both of these in one step:

- it closes the thread with a new reason, `worker ended` (drawer: `closed: the worker has
  ended`), through `endThread`, which drops the lead's undelivered messages as any close does;
- it adds the `agent-gone` note, which **stays deliverable on that closed thread**. This is the
  one exception to "a close drops what is undelivered", and the only entry a closed thread can
  still deliver: a note, to the thread's starter, with no permission check (it is Tmuxifier's
  own word to the session that owns the thread). It is dropped if the starter's box is removed.

For a worker the note says the worker has ended, whether the last message reached it, that the
thread is closed, and that the work, if still needed, goes to a fresh agent in a new thread. A
reply to the closed thread is refused with the same guidance, not with "tell your operator".
This applies however the worker ended: `/exit`, the picker's **×**, a crash, a reboot.

A session without the worker shape (`billing/main`) keeps its thread open: an agent may run
there again, and the note says the message waits for it.

### 7.5 What does not change

`tmx` itself, the hooks, the OpenCode plugin, the listener's wire format, policy, files. The
drawer's thread view shows a note as a line from Tmuxifier, `textContent` only.

## 8. Part 2: closing an idle worker

### 8.1 The setting

One more field in a box's worker record (`data/agent-workers.json`): `closeIdleMin`, absent for
off, else a whole number 5 to 1440. Validated, never rewritten. In the **Agent workers** section
of Edit Box, under **Let agent messages start an agent here** and shown only while messaging is
on:

```
[ ] Close a worker that a message started after [ 30 ] minutes idle
```

Off by default; 30 is what the field shows when first ticked. It works whether or not the
"start" tick is still on, since workers may outlive it.

### 8.2 Marking a worker

The starter takes an origin from a closed table, `mail` or `operator`: the hub passes `mail`,
the browser's Start passes `operator`. Right after `new-session`, the start script sets the
session's user option `@tmuxifier-worker` to that word (exact target). A failure to set it never
fails the start; such a worker is simply never closed automatically. Workers running before this
version have no option and are never closed automatically.

### 8.3 When a worker is idle

Idle means the worker itself has been quiet for N minutes **and** its mail has. The hub keeps,
in memory, a **quiet since** time per worker session: set at the first look where the pane
listing is complete, the session has the worker name shape and a pane running `claude`, at
least one pane mark names it, every one reads `ready`, and the snapshot's session row is not
attached. Any look that shows otherwise clears it, so a turn, a prompt, or a person attaching
and working in it starts the clock again. A Tmuxifier restart starts it again too, which only
ever delays a close.

At each `boxChanged` for a box with the setting on, with no close for that box under way, a
session is a candidate when all of these hold:

- it has been quiet for at least N minutes;
- the hub holds no `starts` entry for it;
- no open thread naming it (on either side) holds a `queued` or `handed` message;
- across every thread naming it, open or closed, the newest of any message's time, any delivery
  time and the thread's close time is at least N minutes ago. A session no thread names is idle;
- it is **not waiting for another agent**: it is not the lead of an open thread whose newest
  agent message is its own and less than 24 h old (the test of 7.2). A worker that handed part
  of its work on is waiting for a report, not idle;
- it is not remembered as `not-mail`, and was not answered `attached` in the last 5 minutes.

At most one close per box per look. Because N minutes of quiet are needed and a `turn-ended`
note needs one, the note always comes first, and a lead that asks again restarts the mail clock.

Two cases still close a worker that would have gone on, and both are stated in the guide:

- **A worker that asked its lead a question** and waits more than N minutes for the answer. A
  question and a final report are both just the worker's newest message, so the server cannot
  tell them apart. The lead's late answer is refused with the guidance of 8.4, and the context
  is gone. N has to be longer than you take to answer.
- **A worker that ended its turn to wait for a background command** longer than N minutes (the
  hook stops reading it as busy after 2). The command ends with the session.

### 8.4 The close

`agentWorkers.js` gains the one close script and `close(box, session)`: serialised per box with
starts, refusing while the box's setup job runs, never throwing. The name is checked against
`SESSION_NAME_RE` and the worker shape immediately before it is quoted. The script prints one
`WORKER-CLOSE: <code>` line, allowlisted like `WORKER:`:

| Check on the box, in order | Else |
|---|---|
| tmux found | `no-tmux` |
| a session named exactly `=<session>` | `gone` |
| its `@tmuxifier-worker` reads `mail` | `not-mail` |
| `#{session_attached}` is 0 | `attached` |
| `kill-session -t '=<session>'` | `closed` |

An option the box's tmux cannot read counts as `not-mail`. The agent's state is not re-read on
the box: with nobody attached and nothing queued for it, nothing can have started a turn except
mail, and the hub is the one holding the mail.

On `closed`, the hub closes every open thread that names the session, through `endThread`, with
a new reason, `worker closed`:

- drawer and status: `closed: the worker was closed after sitting idle`;
- to the agent that gave the worker its work, the same plus: this is not the operator stopping
  the work, and more work goes to a fresh agent with `tmx send --fresh`. A reply to such a
  thread is refused with that text, not with "do not start a new thread; tell your operator";
- to the other side of a thread **the worker itself started**, worded for that side: the agent
  that gave it this work has ended, nothing more is expected, and it should tell its operator
  if the work mattered. `--fresh` is never suggested to that side. The same holds for
  `worker ended` (7.4), which closes such threads too.

No note is sent and nothing is logged under **Refused**: the thread was idle. `not-mail` is
remembered in memory until the session leaves a complete listing; `attached` is not asked again
for 5 minutes; `gone` and anything else do nothing. The box is re-probed afterwards, best
effort, as the kill route does, so the session leaves the UI at once.

With `TMUXIFIER_AGENT_MAIL=off` there is no hub and nothing is closed.

## 9. How the two parts meet

- A worker closed for idleness has its threads closed `worker closed`, so no `agent-gone` note
  follows.
- A worker ended any other way has its threads closed `worker ended` two minutes later, and the
  lead of each thread with an unanswered message gets one `agent-gone` note.
- A worker that ended its turn without replying produces a note after one minute; the lead has
  N minutes to ask again before the worker can be closed, and asking restarts the clock.

## 10. Calls I made (not the operator's words)

1. The note is a thread entry on the existing queue, storing a kind and no prose.
2. A state held for 60 s (turn ended) or 120 s (gone) on a newer read; a 24 h watch window. On
   the first start of this version, each thread with an unanswered lead message under 24 h old
   and a quiet receiver produces one note. Those are real stuck threads, but the release notes
   must say it.
3. One note per silence, not per message.
4. `agent-gone` also covers a message that was never delivered.
5. No wake when an idle worker's thread is closed.
6. Closed threads count toward idleness (a worker whose thread you stopped is closed N minutes
   after the stop), and a mail-started worker no thread names any more is idle.
7. The setting's range, 5 to 1440 minutes.
8. Origin is recorded as a tmux session option, which means old workers are never auto-closed.
9. **A thread to a worker closes when that worker is gone**, however it ended (7.4), and its
   note is the one thing a closed thread still delivers. Today such a thread stays open and its
   mail can reach the next worker that gets the same name.
10. An agent that is waiting for another agent's report is neither noted as silent nor closed
    as idle, for up to 24 h.
11. **Two cases are accepted, not solved** (8.3): a worker waiting longer than N minutes for
    its lead's answer, or for a background command, is closed. The guide says so beside the
    setting.

## 11. Left to the builder

- The store's exact shape for a note, and whether the drawer's message count includes notes.
- The final wording, within 7.1, 7.3 and 8.4.
- Where the pure eligibility rule lives (a pure function beside `runningWorkers` is suggested).
- How the hub triggers the re-probe after a close (an injected function, or the next sweep).
- Verify on the test tmux: setting and reading a session user option by exact target, and what
  the oldest tmux in use does. Anything unreadable must end as `not-mail`.
- Verify on a real OpenCode when the plugin reports a message `delivered` relative to the start
  of its turn. If it is confirmed while still queued inside OpenCode, turn-ended must not be
  judged for an OpenCode receiver until that is settled; say so in the build notes.

## 11a. Clarifications made while planning

Small points the plan had to pin; none changes the design above.

- **A new message from the lead also drops a pending note.** 7.3 drops an undelivered note when
  the other agent posts. The same holds when the lead itself posts to the thread: the note
  would describe a message that is no longer its last.
- **The worker-ended close always carries its note.** "Once per silence" (7.3) is about open
  threads. When a gone worker's thread closes (7.4) and the lead has an unanswered message, the
  `agent-gone` note is added even if a `turn-ended` note was sent earlier in that silence; an
  earlier note still undelivered is dropped by the close.
- **A gone worker closes every open thread that names it**, also those with nothing unanswered
  (no note for those) and those it started itself (8.4's wording for the other side).
- **Off is `null`.** `closeIdleMin` is always present in a normalized record and in the API:
  `null` for off, else 5 to 1440. A stored record without the key reads as `null`.
- **Elapsed time stays in seconds**, as the existing phrase has it (`delivered 720 s ago`). The
  minutes in 7.1's table are illustration.
- **The drawer's message count leaves notes out.**

## 12. Tests and acceptance

Real code throughout, per the repo's convention.

- Hub (`agentMailHarness.js`): each phrase of 7.1; each judgement needs its time **and** a higher
  `listingSeq` (many looks on one read judge nothing; a marker that returns inside the time
  clears it, as an exit-and-relaunch does); once per silence; a pending note dropped by a reply;
  an open `tmx wait` ends with the note; no repeat after a store reload; no note for a prompt,
  for a peer's message, past 24 h, while a `starts` entry is held, for a claude pane with no
  marker, or for a receiver waiting on a thread of its own. A gone worker: the thread closes
  `worker ended`, the lead's undelivered message is dropped, the note is still delivered and
  acked on the closed thread, and a reply reads the new guidance; a gone `main` keeps its thread.
- `tmx` (`tmxBench.js`): `tmx wait` and `tmx inbox` print a note; `tmx read` shows it in place.
- Workers (`workerBench.js`, a private tmux, never the default server): the option is set at
  start for both origins; the close script answers `gone`, `not-mail`, `attached`, `closed`;
  `worker-api-1` never matches `worker-api-10`.
- Hub with a worker bench: every condition of 8.3 on its own blocks a close; a turn longer than
  N that ends silently is not closed at its first quiet look, and its note comes first; attaching
  restarts the clock; a close ends the session's open threads with the new reason, a reply to
  one reads the new text, and the peer of a thread the worker started reads its own wording.
- Web: the settings field round-trips and states its boolean outright; the drawer renders a note
  and the new close reason (Playwright, since vitest has no DOM).
- Live, on the test box only, Claude Code in **auto mode**: a silent turn end wakes the lead
  once and the lead neither loops nor treats the note as an instruction; `/exit` of a receiver;
  the OpenCode check of section 11; an idle close at 5 minutes; an attached worker is left alone.

## 13. Docs that change with it

`docs/agent-messaging.md` (the status tables, a section on notes, worker clean-up, Limits),
`docs/boxes-and-setup.md` (Agent workers), `docs/architecture/agent-mail-and-workers.md`,
`docs/architecture/data-files.md`, and two load-bearing rules in `CLAUDE.md` and `AGENTS.md`:

- "Instructions flow down a mail thread": add that a note is Tmuxifier's own words to a thread's
  starter, never an instruction, at most one per silence.
- "A worker is started by a script that holds nothing a lead sent": add that the session's
  `@tmuxifier-worker` option is the only record of who started it, that only the one close
  script ends a worker automatically, and only one that reads `mail`, unattached and idle; and
  that a thread to a worker closes when the worker is gone, because its name is handed out again.

Release notes, **Upgrading**: no setup rerun is needed for notes (rerun for the skill
paragraph); workers already running are never closed automatically; the first start may send a
few notes for threads already stuck.
