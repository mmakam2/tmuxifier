import { agentKindOf } from './agentKind.js';

// The rules by which the agent-mail hub judges that the receiver of a message "ended its turn
// without replying" or "is no longer running an agent" (worker status notes spec, 7.2). Pure: no
// I/O, no clock of its own (every `now` is passed in), nothing imported from the hub, which
// imports this module. The hub owns the state (what it holds, when it looks, what it writes into
// a thread); this module only answers questions about a thread, a box's markers and a count.
//
//   watchedMessage(thread, now)      the one message of an open thread the hub watches: the newest
//                                    the lead (the thread's starter) sent that expects a reply,
//                                    while the other agent has not answered it and it is under
//                                    NOTE_WATCH_MS old. A note is Tmuxifier's own entry, never the
//                                    other agent's word, and a progress reply ("started") says
//                                    itself that the report is still to come, so neither ends the
//                                    watch. A message its sender marked as expecting no reply
//                                    (below) is passed over once its receiver has it: it is no
//                                    longer watched, and it does not hide an older one that is
//                                    still unanswered.
//   noReplyTaken(m)                  whether `m` is such a message that its receiver has
//                                    (`delivered`): nobody waits on it, so the watch, the phase
//                                    below and the hub's status line for the lead and the
//                                    operator read the thread without it.
//   noteAllowed(thread)              once per silence: false while any note that is not dropped
//                                    stands after the other agent's last post, whatever its kind
//                                    (a `turn-ended` note blocks an `agent-gone` one and the
//                                    reverse), and whatever the lead has sent since: a lead that
//                                    asks again and is ignored again gets no second note. A note
//                                    not yet delivered is dropped when the other agent posts, a
//                                    delivered one is simply older than the post. Derived from
//                                    the thread alone, so a restart cannot repeat a note.
//   judgedAs(thread, m)              the kind of the newest live note after `m` that the other
//                                    agent has not answered, else null: what the status line says
//                                    about a message that was already judged.
//   receiverState({ marks, panes, session, pane })
//                                    one word for the receiving session, from the box's pane marks
//                                    and pane rows (below).
//   waitingOnOther(threads, me, now) whether `me` (`{ boxId, session }`) is itself the lead of an
//                                    open thread still waiting on its other agent: a middle agent
//                                    that handed part of the work on and ended its turn, as the
//                                    skill tells it to, will answer when its own report arrives,
//                                    so it is not judged to have gone quiet.
//   createHeld()                     the "held" count (below).
//   threadPhase(thread, now)         `{ phase, reportedAt }`: is the thread still going, for the
//                                    operator's thread list (below).
//
// receiverState reads agent state per PANE the way the hub does (agentMailHub.js header): `marks`
// is `{ '%N': { session, state, cause, ts } }` with own keys only, `{}` for a reachable box with
// no marker, null when the box is unreachable; a pane mark "names" a session when its `session`
// is that one. A session with several agent panes sums up as blocked, then working, then ready,
// so it counts as ended only when none of them is busy, but a message handed to one pane (`pane`)
// is judged by that pane while its mark still names the session (an idle pane takes mail while a
// sibling works, and a closed pane falls back to the summary).
//   unknown    the box's markers are not known, or no mark names the session and the pane listing
//              (`panes`: the box's `{ session, pane, cmd, ... }` rows, or null) is not known; and
//              a mark that names the session with a state this module does not know
//   absent     no mark names the session and no pane of it runs an agent (`agentKindOf`): gone
//   unmarked   no mark names it, but a pane of it runs an agent: a Claude Code at a start-up
//              prompt or between two launches is not gone, only not marked yet
//   working / blocked / ready   as above
//
// takesMail(mark) is the one rule for whether a pane can be handed a message now: it is idle
// (`ready`), or its turn is over and only background work runs (`working` with cause `delegated`: a
// subagent or a shell the agent will hear from later). Its state stays `working` for everything
// else here, so a receiver that delegated is not judged to have gone quiet. A running turn and an
// open dialog, a subagent's included, take nothing.
//
// A message that expects no reply (2026-12-29). `turn-ended` exists for a message that got no
// answer: the lead ended its turn expecting to be woken, and nothing would wake it. But a lead also
// writes what needs nothing back ("approved, no need to report", "start nothing until I write
// again"), the other agent is right to end its turn on it without a word (its skill forbids a bare
// acknowledgement), and nothing in the message said which kind it was. On the first production run
// both notes of the day, and four of the five ever written, followed such a message; each woke a lead
// for a turn that only concluded no reply had been expected. Only the sender knows, so the sender
// says it: a reply of the starter may carry `noReply: true` (`tmx reply --no-reply`; the store keeps
// it only as that). On its way it is watched like any message, so a lead still learns that it could
// not be delivered because the session runs no agent (`agent-gone`; a go-ahead that never arrived is
// worth a turn). Once its receiver has it (`noReplyTaken`) it is done with: no longer watched, so the
// turn that ends on it earns no note; its sender no longer counts as waiting on the other agent
// (`waitingOnOther`); and it does not make a reported thread active again (`threadPhase`). The watch
// then falls back to what came before it, so a task nobody answered is still told on. A lead that
// leaves the mark out gets what it always got: the note. Guessing it from the thread was tried first
// (no note once the other agent had answered) and dropped before release: it also silenced a next task
// and a new question that the other agent took and ignored, and with idle closing that worker was then
// closed unanswered.
//
// "Held". Both judgements need a state to have held for a stated time and across a newer read of
// the box: `check(key, on, ms, now, seq)` says true only when `on` has been true since the first
// look that saw it, `ms` have passed, and `seq` (the status poller's `listingSeq(boxId)`, which
// rises with every applied read of the box) is higher than at that first look. Time alone is not
// enough because the hub's `boxChanged` is called more often than once per applied read (after
// every sweep, also for a box whose read was declined, and as little as a second after a marker
// change), so counting looks would judge too early: sixty looks can be sixty views of one read.
// When either `seq` is null the box has no listing clock, and time alone judges. Anything but
// `on === true` forgets the key and answers false, so a state that stops being true starts the
// count over. The first look that is on only records and answers false.
//
// The phase of a thread (finished threads design, 2026-12-22). Nothing ever says that an exchange is
// over, so it is derived: a thread is `finished` once it is closed, or once its newest message is a
// report (the other agent's, not a progress reply) that its lead received FINISHED_AFTER_MS ago or more; everything else is
// `active`, a lead's message nobody answered included, however old. `reportedAt` is when that report
// was delivered (its own time when the record has no `deliveredAt`), null for a thread that is closed
// or whose newest message is not a delivered report. Notes are not messages here, and neither is a
// message that expects no reply once its receiver has it (`noReplyTaken`): on its way it is something
// still to be delivered, so the thread is active. It is a guess, only
// ever shown: a question nobody answers for that long reads as finished too. Never use it to decide a
// delivery, a close or a worker's name; those ask whether the thread is open.

export const FINISHED_AFTER_MS = 7_200_000;
export const NOTE_ENDED_MS = 60_000;
export const NOTE_GONE_MS = 120_000;
export const NOTE_WATCH_MS = 86_400_000;

// How a session's panes sum up to its one state: the lowest rank wins (the hub's own rule).
const STATE_RANK = Object.assign(Object.create(null), { blocked: 0, working: 1, ready: 2 });

const messagesOf = (thread) => (Array.isArray(thread?.messages) ? thread.messages : []);
// A word of the other agent: anything it posted but Tmuxifier's own notes.
const isAgentReply = (m) => m.from === 'peer' && m.kind !== 'note';
// An answer to the lead: a word of the other agent that does not say more is to come.
const isAnswer = (m) => isAgentReply(m) && m.progress !== true;

// A message its lead marked as expecting no reply, that its receiver has (see the header).
export const noReplyTaken = (m) => typeof m === 'object' && m !== null && m.from === 'starter' && m.noReply === true && m.state === 'delivered';

export function watchedMessage(thread, now) {
  if (thread?.state !== 'open') return null;
  const messages = messagesOf(thread);
  // From the end: whatever is seen before the newest starter message comes after it.
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (isAnswer(m)) return null;
    if (m.from === 'starter' && !noReplyTaken(m)) return now - m.at < NOTE_WATCH_MS ? m : null;
  }
  return null;
}

export function noteAllowed(thread) {
  const messages = messagesOf(thread);
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (isAgentReply(m)) return true;
    if (m.kind === 'note' && m.state !== 'dropped') return false;
  }
  return true;
}

export function judgedAs(thread, m) {
  const messages = messagesOf(thread);
  const at = messages.findIndex((x) => x === m || (typeof m?.id === 'string' && x.id === m.id));
  if (at < 0) return null;
  for (let i = messages.length - 1; i > at; i--) {
    const x = messages[i];
    if (isAgentReply(x)) return null;
    if (x.kind === 'note' && x.state !== 'dropped') return x.note;
  }
  return null;
}

export const takesMail = (mark) => mark?.state === 'ready' || (mark?.state === 'working' && mark.cause === 'delegated');

export function receiverState({ marks, panes, session, pane }) {
  if (marks === null || typeof marks !== 'object' || typeof session !== 'string') return 'unknown';
  const named = Object.keys(marks).filter((p) => marks[p] && marks[p].session === session);
  if (named.length === 0) {
    if (!Array.isArray(panes)) return 'unknown';
    const runsAgent = panes.some((row) => row && row.session === session && agentKindOf(row.cmd) !== null);
    return runsAgent ? 'unmarked' : 'absent';
  }
  if (typeof pane === 'string' && Object.hasOwn(marks, pane)) {
    const own = marks[pane];
    if (own && own.session === session && STATE_RANK[own.state] !== undefined) return own.state;
  }
  let best = null;
  for (const p of named) {
    const state = marks[p].state;
    if (STATE_RANK[state] !== undefined && (best === null || STATE_RANK[state] < STATE_RANK[best])) best = state;
  }
  return best ?? 'unknown';
}

// The starter is compared by name, not through the hub's `sideOf`: only an open thread has a watched
// message, and a side marked gone (a worker name handed out again) is only ever on a closed one.
export function waitingOnOther(threads, me, now) {
  for (const t of threads) {
    if (t.starter.boxId === me.boxId && t.starter.session === me.session && watchedMessage(t, now) !== null) return true;
  }
  return false;
}

export function threadPhase(thread, now) {
  if (thread?.state !== 'open') return { phase: 'finished', reportedAt: null };
  const last = messagesOf(thread).findLast((m) => m.kind !== 'note' && !noReplyTaken(m));
  if (!last || !isAnswer(last) || last.state !== 'delivered') return { phase: 'active', reportedAt: null };
  const reportedAt = last.deliveredAt ?? last.at;
  return { phase: now - reportedAt >= FINISHED_AFTER_MS ? 'finished' : 'active', reportedAt };
}

export function createHeld() {
  // key -> { since, seq }: the first look that was on, and the box's listing clock then.
  const held = new Map();
  return {
    check(key, on, ms, now, seq) {
      if (on !== true) {
        held.delete(key);
        return false;
      }
      const first = held.get(key);
      if (!first) {
        held.set(key, { since: now, seq });
        return false;
      }
      if (now - first.since < ms) return false;
      if (seq === null || first.seq === null) return true;
      return typeof seq === 'number' && typeof first.seq === 'number' && seq > first.seq;
    },
    clear(key) {
      held.delete(key);
    },
  };
}
