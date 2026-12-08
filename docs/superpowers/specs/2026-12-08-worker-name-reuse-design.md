# A reused worker name is no side of the old worker's threads: design

Issue #44. Short design: a small, server-only change.

## Intent

A worker is a tmux session named `worker-<project>-<n>`, and for mail that name is all it is: a
thread records its two sides as `{ boxId, session }`, and `sideOf` (agentMailHub.js) compares
exactly those. Names are handed out again. The name reservation (`openWorkerNames`) already keeps
mail and notes from a new holder, but once the name is free the next worker that gets it is, by
name, a side of every old closed thread: `tmx read <thread>` shows it the text, and where the old
worker started the thread, `tmx fetch` gives it the other side's files after a worker close.

Same box, same operator, and the reader has to guess a thread or file id. Low risk; the fix
should cost about as much.

## Goals

- A worker that is handed a name is a participant of no thread that named an earlier holder of
  that name: every hub call that asks "is this caller a side of this thread" answers no.
- What the hub remembers about a name in memory (quiet time, the close's `not-mail`, `attached`
  and failed answers, the gone hold) does not carry over to the next holder either.
- No change on boxes: no new `tmx`, no setup rerun.

## Non-goals

- A per-start identity sent by `tmx` (the issue's first direction). It can be added later on top
  of this.
- Removing the name reservation. It stays as it is.
- Sessions that are not workers. A new agent in `main` is, by design, the same mail address.

## Anti-goals

- A server-side list of workers. The rule "no persisted registry of workers" stays true: what is
  written is a flag on a thread's own side, beside the name the thread already stores.
- Anything that can fail or delay a worker start.

## Approaches

1. **Retire the side when the name is handed out again (chosen by the operator).** When the
   starter's script answers `started` for a name, the hub marks that name's side `gone` on every
   thread naming it. Server-only; one stored flag. Misses a name reused while messaging is off and
   a `worker-…` session made by hand.
2. **A per-start identity.** The start script stamps a second tmux option, `tmx` sends it with
   every request, a thread side records it and the hub compares. Covers every reuse and could
   replace the reservation, but changes the `tmx` protocol: a setup rerun on every box and a
   rule for requests from an old `tmx`. Out of proportion to the exposure.
3. **Compare tmux's own `session_created`, read by the probe.** No `tmx` change, but a wider
   probe format, a stamp that is unknown when a `--fresh` thread is made, and a stale listing
   that cannot tell the two holders apart for up to a sweep. More moving parts than 1 for the
   same result.

## Design

**The moment.** `startNow` (agentWorkers.js) gets `started` from the start script. The script
answers `started` only after its own exact-target `has-session` found no session of that name,
so at that moment the earlier holder is provably gone. Both ways a worker starts go through
`startNow`: the operator's **Start Claude in `<project>`** and the hub's own start for a send.

**The starter.** `createAgentWorkers` takes one more injected function, `onStarted(boxId,
session)`, default none. `startNow` calls it once, synchronously, right after `started` and
before it answers, so the hub's own `--fresh` send has not yet made its thread. A throw is caught
and logged; the start still succeeds. `index.js` wires it to the hub the way `mailNames` is wired
(late-bound, nothing when messaging is off); the test harness wires it the same.

**The hub.** A new `workerStarted(boxId, session)`, synchronous, never throws. For a name that is
not a worker's it does nothing. Otherwise, for every thread that names `{ boxId, session }`:

1. If the thread is still live for that name (`liveFor`: the reservation should have prevented
   this, but its read is best-effort), it ends as a gone worker's does (`workerGone`): the old
   holder is known gone, so an open thread closes `worker ended` with its note, and what a closed
   one kept for the name as starter is dropped.
2. Each side that names it is marked gone in the store, and the thread leaves the name's
   `naming` and `pending` entries.

Then the name's in-memory observations go: its quiet time, its `not-mail`, `attached` and
failed-close entries, and its gone hold. (Today those are pruned only when a listing no longer
shows the name; a name reused between two looks keeps them. A stale `not-mail` would stop the new
worker from ever being closed for idleness.)

**Who is a side.** `sideOf` skips a side marked gone, so `read`, `reply`, `fetchFile`,
`waitReplies`, `inbox` and every delivery path answer as for a stranger (`not-a-participant`).
`indexNaming` skips a gone side, so a restart rebuilds `naming` without it; with that,
`openWorkerNames`, `judgeWorker` and the idle close's mail test never count an old holder's
threads for the new one.

**The store.** A participant may carry `gone: true`. `sideGone(threadId, side)` sets it and
schedules the write; an unknown thread or side is ignored, and a side already gone writes
nothing. `validThread` accepts a participant whose `gone`, when present, is `true`. Nothing else
copies the flag: `createThread`, refusals and the file rows keep using `cleanParticipant`. An
older server reads such a file as before (it checks only `boxId` and `session`), so a rollback
loses the flag and nothing else.

**What the operator sees.** Nothing new. The Messages drawer shows the thread with the names it
always had; the flag travels in the thread JSON and is not rendered. The other side of the thread
is untouched: a lead still reads its closed thread and fetches its worker's files.

## Limits, stated in the guide

- A name handed out while messaging is switched off is not seen by the hub: after it is switched
  on again, that holder is a side of the earlier holder's threads, as today.
- A `worker-<project>-<n>` session made by hand does not pass through the starter.
- A start whose `started` answer never reaches the server (a timeout after `new-session`) reads
  `start-failed` and is not reported, though the session exists. (Found in the branch review.)
- With two box records for one machine, the threads name the record that holds the mail forward;
  a start asked of the other record reports the other box id and finds nothing. (Found in the
  branch review.)
- A file the old holder staged with `tmx --attach` and never sent stays staged under the name for
  its ten minutes. The new holder could attach it to a message of its own (never read it), with
  a guessed id.

## Tests

Real stores, the real starter on the worker bench (test/helpers/agentMailHarness.js), no mocks.

- Store: `sideGone` sets and persists the flag; reload keeps it; a file with `gone: false` or a
  non-boolean is refused by `validThread`; a new thread never carries it.
- Starter: `onStarted` is called once with the box and the session on `started`, not on
  `exists`, `no-dir` or a failed start; a throw from it does not fail the start.
- Hub: after a worker's thread closed and its name was handed out again, the new holder's `read`
  and `fetchFile` of the old thread are refused `not-a-participant`, for the old worker as peer
  and as starter; the lead still reads and fetches. A hub rebuilt on the same store refuses the
  same. A new thread to the new holder works as any thread. An open thread naming the name at
  hand-out closes `worker ended`. The name's `not-mail` memory does not stop the new holder's
  idle close.

## Left to the builder

Names of the helpers inside the hub, and where in each header the new paragraph goes.
`CLAUDE.md` and `AGENTS.md` (the worker rule), `docs/architecture/agent-mail-and-workers.md`,
`docs/architecture/data-files.md` if it describes the thread file's fields, and
`docs/agent-messaging.md` change in the same commits as the code they describe.
