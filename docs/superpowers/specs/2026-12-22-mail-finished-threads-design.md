# Finished threads in the Messages drawer: design

Short design: a small change to the server's thread list and the drawer. Approved by the operator
on 2026-12-22, with two hours as the cutoff.

## Intent

A message thread has no end anyone can see. On the operator's own install 38 of 41 open threads had
been idle for over a day, and every one ended with a delivered report from the agent that did the
work. Once the lead is idle the drawer says of such a thread `delivered 90000 s ago, no reply yet`,
as if it were stuck. The operator should see at a glance which threads are still going.

## Goals

- The drawer shows **In progress** and **Finished** as two groups.
- A delivered report reads as a report (`billing/main reported back 12 min ago`).
- The server decides, in one place, so a later "needs you" badge uses the same answer.
- Threads that exist today are sorted at once. No box needs a setup rerun.

## Non-goals

- `tmx done`, or any other way for an agent or the operator to mark a thread.
- A badge, a push, or any other "needs you" signal (a separate piece of work).
- The Android app and the MCP server, which have no thread list.

## Anti-goals

- A third stored thread state. Delivery, worker names, the idle close and retention all ask whether
  a thread is open or closed; nothing here may change what they answer.
- Any change to a word an agent reads.

## Approaches

1. **Derive it from the thread (chosen).** Finished = closed, or its newest message is a report the
   lead received two hours ago or more. Works on old threads, needs nothing from agents. It is a
   guess: see Known limit.
2. **`tmx done <thread>`.** Exact, and could carry an outcome. Agents forget; every box needs a setup
   rerun; old threads stay unsorted; a late reply to a done thread needs rules of its own.
3. **Both.** 1 with 2 as a shortcut. Can be added on top of 1 later without redoing it.

Why two hours: of 34 follow-ups leads sent after a report, half came within 4 minutes, the slowest
after 101 minutes.

## Design

**The rule** (pure, in `agentMailWatch.js`, beside the other rules that judge a thread). Notes are
skipped: they are not messages.

| Thread | Phase | `reportedAt` |
|---|---|---|
| closed, whatever the reason | `finished` | null |
| open, newest message from the peer and `delivered`, under 2 h ago | `active` | its delivery time |
| the same, 2 h ago or more | `finished` | its delivery time |
| open, anything else (queued, handed, or the starter wrote last) | `active` | null |

The clock is `deliveredAt`, falling back to the message's `at`. A starter's message nobody answered
stays `active` for as long as the thread lives: that is the one worth looking at.

**The route.** Each row of `GET /api/mail/threads` gains `phase` and `reportedAt`. Nothing is stored.

**The words.** For the operator only, `threadStatus` says `<box>/<session> reported back` of a thread
whose `reportedAt` is set, in place of `no reply yet`. The drawer adds the age, in the words the
row's other time uses. A participant's phrases do not change.

**The drawer.** The Threads tab shows two headed groups, each with its count, each newest activity
first as now. An empty group is not shown. Scroll position and keyboard focus survive a repaint,
also when the focused row moves to the other group.

## Known limit

A worker's question that its lead leaves unanswered for two hours lands in Finished: the server never
reads what a message says. The guide says so. The "needs you" work is where it gets caught.

## Left to the builder

The groups' markup and spacing, within `DESIGN.md`.

## Tests and docs

Rule tests, the boundary included (one millisecond under, exactly two hours); a hub test that the
operator's phrase changes and both participants' do not; the route's two fields; the view's grouping
and wording; one browser test with both groups. `docs/agent-messaging.md` and the
`agent-mail-and-workers.md` and `web-client.md` entries are updated in the same change.
