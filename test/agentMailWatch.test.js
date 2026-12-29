import { describe, expect, it } from 'vitest';
import { takesMail,
  NOTE_ENDED_MS, NOTE_GONE_MS, NOTE_WATCH_MS, FINISHED_AFTER_MS,
  watchedMessage, noteAllowed, judgedAs, receiverState, waitingOnOther, createHeld, threadPhase, noReplyTaken,
} from '../src/server/agentMailWatch.js';
import { O, B, paneMark, paneRow } from './helpers/agentMailHarness.js';

// A thread as the store holds it (agentMailStore.js header), built by hand: these rules are pure.
const task = (id, at, state = 'delivered') => ({ id, kind: 'task', from: 'starter', body: 'do it', at, state });
const followUp = (id, at, state = 'delivered') => ({ id, kind: 'reply', from: 'starter', body: 'and this', at, state });
const answer = (id, at, state = 'delivered') => ({ id, kind: 'reply', from: 'peer', body: 'done', at, state });
const note = (id, kind, at, state = 'queued') => ({ id, kind: 'note', note: kind, from: 'peer', body: '', at, state });
const thread = (messages, extra = {}) => ({ id: 't-7fq2m9cd', starter: O, peer: B, state: 'open', messages, ...extra });

const H = 3_600_000;

describe('the constants', () => {
  it('are the stated durations', () => {
    expect(NOTE_ENDED_MS).toBe(60_000);
    expect(NOTE_GONE_MS).toBe(120_000);
    expect(NOTE_WATCH_MS).toBe(86_400_000);
  });
});

describe('createHeld', () => {
  it('held: many looks on one read judge nothing', () => {
    const h = createHeld();
    expect(h.check('k', true, 60000, 0, 7)).toBe(false);
    expect(h.check('k', true, 60000, 61000, 7)).toBe(false); // time passed, same read
    expect(h.check('k', true, 60000, 61000, 8)).toBe(true);
  });
  it('held: a newer read judges nothing before the time has passed', () => {
    const h = createHeld();
    h.check('k', true, 60000, 0, 7);
    expect(h.check('k', true, 60000, 59999, 8)).toBe(false);
    expect(h.check('k', true, 60000, 60000, 8)).toBe(true); // exactly ms is enough
  });
  it('held: the recorded read is the first look\'s, not the latest', () => {
    const h = createHeld();
    h.check('k', true, 60000, 0, 7);
    expect(h.check('k', true, 60000, 10000, 9)).toBe(false); // newer read, too soon
    expect(h.check('k', true, 60000, 61000, 8)).toBe(true); // 8 > 7, even though 9 was seen
  });
  it('held: a look that does not match starts over', () => {
    const h = createHeld();
    h.check('k', true, 60000, 0, 1);
    expect(h.check('k', false, 60000, 30000, 2)).toBe(false);
    expect(h.check('k', true, 60000, 61000, 3)).toBe(false);
    expect(h.check('k', true, 60000, 121000, 4)).toBe(true);
  });
  it('held: with no listing clock, time alone judges', () => {
    const h = createHeld();
    h.check('k', true, 60000, 0, null);
    expect(h.check('k', true, 60000, 59999, null)).toBe(false);
    expect(h.check('k', true, 60000, 60000, null)).toBe(true);
  });
  it('held: a clock that is missing at either look lets time alone judge', () => {
    const lost = createHeld();
    lost.check('k', true, 60000, 0, 7);
    expect(lost.check('k', true, 60000, 61000, null)).toBe(true); // had one, has none now
    const gained = createHeld();
    gained.check('k', true, 60000, 0, null);
    expect(gained.check('k', true, 60000, 61000, 7)).toBe(true); // had none, has one now
  });
  it('held: a read that is not newer than the recorded one never judges', () => {
    const h = createHeld();
    h.check('k', true, 60000, 0, 7);
    expect(h.check('k', true, 60000, 61000, 6)).toBe(false);
    expect(h.check('k', true, 60000, 61000, undefined)).toBe(false); // not a clock, not "no clock"
  });
  it('held: the first look never judges, whatever the time asked', () => {
    const h = createHeld();
    expect(h.check('k', true, 0, 5000, 1)).toBe(false);
    expect(h.check('k', true, 0, 5000, 2)).toBe(true);
  });
  it('held: a key is judged by its own clock, and clear forgets only that key', () => {
    const h = createHeld();
    h.check('a', true, 60000, 0, 1);
    h.check('b', true, 60000, 30000, 1);
    expect(h.check('a', true, 60000, 60000, 2)).toBe(true);
    expect(h.check('b', true, 60000, 60000, 2)).toBe(false);
    h.clear('a');
    expect(h.check('a', true, 60000, 61000, 3)).toBe(false); // the first look again
    expect(h.check('b', true, 60000, 90000, 3)).toBe(true); // b kept its first look
  });
  it('held: a look that is not strictly true forgets the key, as false does', () => {
    const h = createHeld();
    h.check('k', true, 60000, 0, 1);
    expect(h.check('k', null, 60000, 61000, 2)).toBe(false);
    expect(h.check('k', true, 60000, 62000, 3)).toBe(false); // started over at 62000
    expect(h.check('k', true, 60000, 122000, 4)).toBe(true);
  });
  it('held: two instances share nothing', () => {
    const a = createHeld();
    const b = createHeld();
    a.check('k', true, 60000, 0, 1);
    expect(b.check('k', true, 60000, 61000, 2)).toBe(false); // b's first look
    expect(a.check('k', true, 60000, 61000, 2)).toBe(true);
  });
});

describe('receiverState', () => {
  it('receiverState: the taking pane wins over a working sibling; a closed taking pane falls back to the summary', () => {
    const marks = { '%1': paneMark('main', 'ready'), '%2': paneMark('main', 'working') };
    expect(receiverState({ marks, panes: [], session: 'main', pane: '%1' })).toBe('ready');
    expect(receiverState({ marks: { '%2': marks['%2'] }, panes: [], session: 'main', pane: '%1' })).toBe('working');
  });
  it('receiverState: the taking pane\'s own blocked or working state is reported even beside a ready sibling', () => {
    const marks = { '%1': paneMark('main', 'blocked'), '%2': paneMark('main', 'ready') };
    expect(receiverState({ marks, panes: [], session: 'main', pane: '%1' })).toBe('blocked');
    expect(receiverState({ marks: { '%1': paneMark('main', 'working'), '%2': marks['%2'] }, panes: [], session: 'main', pane: '%1' })).toBe('working');
  });
  it('receiverState: a taking pane whose mark names another session is not the receiver\'s pane', () => {
    const marks = { '%1': paneMark('other', 'working'), '%2': paneMark('main', 'ready') };
    expect(receiverState({ marks, panes: [], session: 'main', pane: '%1' })).toBe('ready');
  });
  it('receiverState: with no taking pane the summary is blocked, then working, then ready', () => {
    const at = (...states) => Object.fromEntries(states.map((s, i) => [`%${i + 1}`, paneMark('main', s)]));
    const state = (marks) => receiverState({ marks, panes: [], session: 'main' });
    expect(state(at('ready', 'working', 'blocked'))).toBe('blocked');
    expect(state(at('ready', 'working'))).toBe('working');
    expect(state(at('ready', 'ready'))).toBe('ready');
    expect(state(at('working'))).toBe('working');
    expect(receiverState({ marks: at('ready', 'working'), panes: [], session: 'main', pane: null })).toBe('working');
  });
  it('receiverState: only the marks that name the session count', () => {
    const marks = { '%1': paneMark('other', 'blocked'), '%2': paneMark('main', 'ready') };
    expect(receiverState({ marks, panes: [], session: 'main' })).toBe('ready');
  });
  it('receiverState: marks that name the session are enough, with or without a pane listing', () => {
    const marks = { '%1': paneMark('main', 'working') };
    expect(receiverState({ marks, panes: null, session: 'main' })).toBe('working');
    expect(receiverState({ marks, panes: [], session: 'main' })).toBe('working');
  });
  it('receiverState: unknown when the marks are not known, or no mark names it and the listing is not known', () => {
    expect(receiverState({ marks: null, panes: [], session: 'main' })).toBe('unknown');
    expect(receiverState({ marks: null, panes: [paneRow('main', '%1', 'claude')], session: 'main' })).toBe('unknown');
    expect(receiverState({ marks: {}, panes: null, session: 'main' })).toBe('unknown');
    expect(receiverState({ marks: { '%1': paneMark('other', 'ready') }, panes: null, session: 'main' })).toBe('unknown');
    expect(receiverState({ marks: {}, panes: undefined, session: 'main' })).toBe('unknown');
  });
  it('receiverState: a mark naming the session with no state we know is unknown, not ready', () => {
    const marks = { '%1': { session: 'main', state: 'asleep', cause: 'x', ts: 1 } };
    expect(receiverState({ marks, panes: [], session: 'main' })).toBe('unknown');
    expect(receiverState({ marks, panes: [], session: 'main', pane: '%1' })).toBe('unknown');
  });
  it('receiverState: a claude pane with no marker is unmarked, a shell pane is absent', () => {
    const claude = [paneRow('main', '%1', 'claude')];
    expect(receiverState({ marks: {}, panes: claude, session: 'main' })).toBe('unmarked');
    expect(receiverState({ marks: {}, panes: [paneRow('main', '%1', 'bash')], session: 'main' })).toBe('absent');
    expect(receiverState({ marks: {}, panes: [], session: 'main' })).toBe('absent');
    // any agent counts, and any pane of the session, not only its active one
    expect(receiverState({ marks: {}, panes: [paneRow('main', '%1', 'bash'), paneRow('main', '%2', 'codex', { active: false })], session: 'main' })).toBe('unmarked');
    expect(receiverState({ marks: {}, panes: [paneRow('main', '%1', 'opencode')], session: 'main' })).toBe('unmarked');
  });
  it('receiverState: another session\'s agent pane, or another session\'s mark, does not make this one present', () => {
    const rows = [paneRow('other', '%1', 'claude'), paneRow('main', '%2', 'zsh')];
    expect(receiverState({ marks: { '%1': paneMark('other', 'ready') }, panes: rows, session: 'main' })).toBe('absent');
  });
  it('receiverState: a taking pane given with no mark at all changes nothing', () => {
    expect(receiverState({ marks: {}, panes: [paneRow('main', '%1', 'zsh')], session: 'main', pane: '%1' })).toBe('absent');
    expect(receiverState({ marks: {}, panes: [paneRow('main', '%1', 'claude')], session: 'main', pane: '%1' })).toBe('unmarked');
  });
  it('receiverState: reads a null-prototype marks object and ignores a prototype-named state', () => {
    const marks = Object.create(null);
    marks['%1'] = paneMark('main', 'ready');
    marks['%2'] = { session: 'main', state: '__proto__', cause: 'x', ts: 1 };
    marks['%3'] = { session: 'main', state: 'constructor', cause: 'x', ts: 1 };
    expect(receiverState({ marks, panes: [], session: 'main', pane: '%1' })).toBe('ready');
    expect(receiverState({ marks, panes: [], session: 'main', pane: '%2' })).toBe('ready'); // falls back to the summary
    expect(receiverState({ marks, panes: [], session: 'main' })).toBe('ready');
  });
});

describe('watchedMessage', () => {
  it('watchedMessage: the newest message the starter sent, while nobody has answered it', () => {
    const t = thread([task('m-1', 1000), answer('m-2', 2000), followUp('m-3', 3000)]);
    expect(watchedMessage(t, 4000)).toBe(t.messages[2]);
    const onlyTask = thread([task('m-1', 1000)]);
    expect(watchedMessage(onlyTask, 4000)).toBe(onlyTask.messages[0]);
  });
  it('watchedMessage: null once the peer replied, null past 24 h, a note after it does not count as a reply', () => {
    // the peer replied after it
    expect(watchedMessage(thread([task('m-1', 1000), answer('m-2', 2000)]), 3000)).toBeNull();
    // a state does not matter: even a dropped answer is the other side's word
    expect(watchedMessage(thread([task('m-1', 1000), answer('m-2', 2000, 'dropped')]), 3000)).toBeNull();
    // past 24 h, and the last millisecond before it
    const t = thread([task('m-1', 0)]);
    expect(watchedMessage(t, NOTE_WATCH_MS - 1)).toBe(t.messages[0]);
    expect(watchedMessage(t, NOTE_WATCH_MS)).toBeNull();
    expect(watchedMessage(t, NOTE_WATCH_MS + 1)).toBeNull();
    // a note is not a reply: the message stays watched
    const noted = thread([task('m-1', 1000), note('m-2', 'turn-ended', 2000)]);
    expect(watchedMessage(noted, 3000)).toBe(noted.messages[0]);
    const notedTwice = thread([task('m-1', 1000), note('m-2', 'turn-ended', 2000), note('m-3', 'agent-gone', 3000, 'delivered')]);
    expect(watchedMessage(notedTwice, 4000)).toBe(notedTwice.messages[0]);
  });
  it('watchedMessage: a closed thread watches nothing', () => {
    expect(watchedMessage(thread([task('m-1', 1000)], { state: 'closed' }), 2000)).toBeNull();
  });
  it('watchedMessage: a thread with no message from the starter watches nothing', () => {
    expect(watchedMessage(thread([]), 2000)).toBeNull();
    expect(watchedMessage(thread([note('m-1', 'turn-ended', 1000)]), 2000)).toBeNull();
  });
  it('watchedMessage: the age is the newest starter message\'s, not the thread\'s', () => {
    const t = thread([task('m-1', 0), answer('m-2', 1000), followUp('m-3', 25 * H)]);
    expect(watchedMessage(t, 25 * H + 1000)).toBe(t.messages[2]);
  });
});

describe('noteAllowed', () => {
  it('noteAllowed: once per silence: false after a note, true again after the peer posts, a dropped note does not count', () => {
    const base = [task('m-1', 1000)];
    expect(noteAllowed(thread(base))).toBe(true);
    // a note in any state but dropped
    for (const state of ['queued', 'handed', 'delivered']) {
      expect(noteAllowed(thread([...base, note('m-2', 'turn-ended', 2000, state)]))).toBe(false);
    }
    // a dropped note does not count
    expect(noteAllowed(thread([...base, note('m-2', 'turn-ended', 2000, 'dropped')]))).toBe(true);
    expect(noteAllowed(thread([...base, note('m-2', 'agent-gone', 2000, 'dropped')]))).toBe(true);
    // true again after the peer posts
    const answered = [...base, note('m-2', 'turn-ended', 2000, 'delivered'), answer('m-3', 3000), followUp('m-4', 4000)];
    expect(noteAllowed(thread(answered))).toBe(true);
    // and the next silence is limited again
    expect(noteAllowed(thread([...answered, note('m-5', 'turn-ended', 5000)]))).toBe(false);
  });
  it('noteAllowed: a note of one kind blocks the other kind, both ways', () => {
    const base = [task('m-1', 1000)];
    expect(noteAllowed(thread([...base, note('m-2', 'turn-ended', 2000, 'delivered')]))).toBe(false); // no agent-gone after it
    expect(noteAllowed(thread([...base, note('m-2', 'agent-gone', 2000, 'delivered')]))).toBe(false); // no turn-ended after it
    // a dropped one of either kind beside a live one of the other still blocks
    expect(noteAllowed(thread([...base, note('m-2', 'turn-ended', 2000, 'dropped'), note('m-3', 'agent-gone', 3000)]))).toBe(false);
  });
  it('noteAllowed: a message from the starter after the note does not allow another', () => {
    // a lead that asks again and is ignored again gets no second note
    const asked = [task('m-1', 1000), note('m-2', 'turn-ended', 2000, 'delivered'), followUp('m-3', 3000)];
    expect(noteAllowed(thread(asked))).toBe(false);
    expect(noteAllowed(thread([...asked, followUp('m-4', 4000)]))).toBe(false);
  });
  it('noteAllowed: a note before a reply does not count, and a thread with no entries allows one', () => {
    expect(noteAllowed(thread([]))).toBe(true);
    const t = thread([task('m-1', 1000), note('m-2', 'agent-gone', 2000), answer('m-3', 3000)]);
    expect(noteAllowed(t)).toBe(true);
  });
});

describe('judgedAs', () => {
  it('judgedAs: the kind of the newest note after the message, null when there is none', () => {
    const t = thread([task('m-1', 1000), note('m-2', 'turn-ended', 2000)]);
    expect(judgedAs(t, t.messages[0])).toBe('turn-ended');
    expect(judgedAs(thread([task('m-1', 1000)]), task('m-1', 1000))).toBeNull();
    const both = thread([task('m-1', 1000), note('m-2', 'turn-ended', 2000, 'delivered'), note('m-3', 'agent-gone', 3000)]);
    expect(judgedAs(both, both.messages[0])).toBe('agent-gone');
  });
  it('judgedAs: a dropped note, a note before the message, or a peer message after the note judges nothing', () => {
    const dropped = thread([task('m-1', 1000), note('m-2', 'turn-ended', 2000, 'dropped')]);
    expect(judgedAs(dropped, dropped.messages[0])).toBeNull();
    // the newest note that is not dropped is the one that counts
    const older = thread([task('m-1', 1000), note('m-2', 'turn-ended', 2000, 'delivered'), note('m-3', 'agent-gone', 3000, 'dropped')]);
    expect(judgedAs(older, older.messages[0])).toBe('turn-ended');
    // a note about an earlier message is not about this one
    const before = thread([task('m-1', 1000), note('m-2', 'turn-ended', 2000, 'delivered'), answer('m-3', 3000), followUp('m-4', 4000)]);
    expect(judgedAs(before, before.messages[3])).toBeNull();
    // the peer answered after the note
    const answered = thread([task('m-1', 1000), note('m-2', 'turn-ended', 2000, 'delivered'), answer('m-3', 3000)]);
    expect(judgedAs(answered, answered.messages[0])).toBeNull();
  });
  it('judgedAs: finds the message by id, so a copy of the thread works', () => {
    const t = thread([task('m-1', 1000), note('m-2', 'agent-gone', 2000)]);
    const copy = JSON.parse(JSON.stringify(t));
    expect(judgedAs(copy, t.messages[0])).toBe('agent-gone');
    expect(judgedAs(copy, task('m-9', 1000))).toBeNull(); // not in this thread
  });
});

describe('waitingOnOther', () => {
  it('waitingOnOther: true only for an open thread this session started whose last word is its own', () => {
    const mine = thread([task('m-1', 1000)], { starter: O, peer: B });
    expect(waitingOnOther([mine], O, 2000)).toBe(true);
    // the same thread seen from the receiver's side: it is the peer, not the starter
    expect(waitingOnOther([mine], B, 2000)).toBe(false);
    // another session of the same box, and the same session name on another box
    expect(waitingOnOther([mine], { boxId: 'o', session: 'other' }, 2000)).toBe(false);
    expect(waitingOnOther([mine], { boxId: 'x', session: 'main' }, 2000)).toBe(false);
    // closed, answered, and past the watch window
    expect(waitingOnOther([thread([task('m-1', 1000)], { starter: O, state: 'closed' })], O, 2000)).toBe(false);
    expect(waitingOnOther([thread([task('m-1', 1000), answer('m-2', 1500)], { starter: O })], O, 2000)).toBe(false);
    expect(waitingOnOther([thread([task('m-1', 0)], { starter: O })], O, NOTE_WATCH_MS)).toBe(false);
    // a note is not the other agent's word
    expect(waitingOnOther([thread([task('m-1', 1000), note('m-2', 'turn-ended', 1500)], { starter: O })], O, 2000)).toBe(true);
  });
  it('waitingOnOther: any one thread is enough, and no threads is false', () => {
    const answered = thread([task('m-1', 1000), answer('m-2', 1500)], { starter: O });
    const waiting = thread([task('m-3', 1000)], { id: 't-9k2m7qdr', starter: O });
    const others = thread([task('m-4', 1000)], { id: 't-3h8w5nzc', starter: B, peer: O });
    expect(waitingOnOther([answered, others, waiting], O, 2000)).toBe(true);
    expect(waitingOnOther([answered, others], O, 2000)).toBe(false);
    expect(waitingOnOther([], O, 2000)).toBe(false);
  });
});

describe('threadPhase', () => {
  const T = 1_000_000;
  const report = { ...answer('m-2', T - 5000), deliveredAt: T };
  const at = (messages, now, extra) => threadPhase(thread(messages, extra), now);

  it('a delivered report is active until two hours after its delivery, then finished', () => {
    expect(FINISHED_AFTER_MS).toBe(7_200_000);
    expect(at([task('m-1', 1), report], T + 7_199_999)).toEqual({ phase: 'active', reportedAt: T });
    expect(at([task('m-1', 1), report], T + 7_200_000)).toEqual({ phase: 'finished', reportedAt: T });
  });
  it('a report not delivered yet is active however old', () => {
    for (const state of ['queued', 'handed']) {
      expect(at([task('m-1', 1), answer('m-2', 2, state)], 90 * H)).toEqual({ phase: 'active', reportedAt: null });
    }
  });
  it('a starter message nobody answered stays active, also with a note after it', () => {
    expect(at([task('m-1', 1)], 90 * H)).toEqual({ phase: 'active', reportedAt: null });
    expect(at([task('m-1', 1), note('m-2', 'turn-ended', 2, 'delivered')], 90 * H)).toEqual({ phase: 'active', reportedAt: null });
  });
  it('a new message after a finished report makes it active again', () => {
    expect(at([task('m-1', 1), report, followUp('m-3', 90 * H)], 90 * H)).toEqual({ phase: 'active', reportedAt: null });
  });
  it('a closed thread is finished whatever its messages', () => {
    expect(at([task('m-1', 1)], 2, { state: 'closed' })).toEqual({ phase: 'finished', reportedAt: null });
    expect(at([task('m-1', 1), report], T, { state: 'closed' })).toEqual({ phase: 'finished', reportedAt: null });
  });
  it('ages a report with no deliveredAt from its own time, and one from the future is active', () => {
    expect(at([task('m-1', 1), answer('m-2', T)], T + 7_200_000)).toEqual({ phase: 'finished', reportedAt: T });
    expect(at([task('m-1', 1), report], T - 60_000)).toEqual({ phase: 'active', reportedAt: T });
  });
  it('a thread with no messages is active', () => {
    expect(at([], 5)).toEqual({ phase: 'active', reportedAt: null });
  });
});

describe('takesMail', () => {
  it('is an idle pane, or one whose turn is over while background work runs', () => {
    for (const [state, cause] of [['ready', 'stop'], ['ready', 'start'], ['working', 'delegated']]) expect(takesMail({ state, cause }), `${state}/${cause}`).toBe(true);
    for (const [state, cause] of [['working', 'prompt'], ['working', 'resume'], ['working', 'unblock'], ['working', undefined], ['blocked', 'permission'], ['blocked', 'delegated'], ['odd', 'delegated']]) expect(takesMail({ state, cause }), `${state}/${cause}`).toBe(false);
    for (const m of [null, undefined, 'ready', {}]) expect(takesMail(m)).toBe(false);
  });
});

describe('a progress reply', () => {
  const progress = (id, at) => ({ ...answer(id, at), progress: true });
  it('does not answer the lead: the message stays watched, the thread active, and a middle agent waiting', () => {
    const t = thread([task('m-1', 1000), progress('m-2', 2000)]);
    expect(watchedMessage(t, 3000)).toBe(t.messages[0]);
    expect(threadPhase(t, 2000 + FINISHED_AFTER_MS)).toEqual({ phase: 'active', reportedAt: null });
    expect(waitingOnOther([t], O, 3000)).toBe(true);
    const done = thread([...t.messages, answer('m-3', 3000), progress('m-4', 4000)]);
    expect(watchedMessage(done, 5000)).toBe(null);
  });
  it('is still a word of the other agent: a note before it is answered, and a new silence earns its own', () => {
    const t = thread([task('m-1', 1000), note('m-2', 'turn-ended', 2000, 'delivered'), progress('m-3', 3000)]);
    expect(noteAllowed(t)).toBe(true);
    expect(judgedAs(t, t.messages[0])).toBe(null);
  });
});

describe('a message that expects no reply', () => {
  const progress = (id, at) => ({ ...answer(id, at), progress: true });
  const lastWord = (id, at, state = 'delivered') => ({ ...followUp(id, at, state), noReply: true });
  const T = 1_000_000;
  const report = { ...answer('m-2', T - 5000), deliveredAt: T };

  it('is watched only until its receiver has it: after a report nothing then is', () => {
    expect(watchedMessage(thread([task('m-1', 1000), answer('m-2', 2000), lastWord('m-3', 3000)]), 4000)).toBeNull();
    // on its way it is watched like any message: a session that runs no agent must still be told on
    for (const state of ['queued', 'handed']) {
      const t = thread([task('m-1', 1000), answer('m-2', 2000), lastWord('m-3', 3000, state)]);
      expect(watchedMessage(t, 4000), state).toBe(t.messages[2]);
    }
  });
  it('hides nothing: a message before it that nobody answered stays watched, by its own age', () => {
    const t = thread([task('m-1', 1000), lastWord('m-2', 2000)]);
    expect(watchedMessage(t, 3000)).toBe(t.messages[0]);
    // behind a progress reply and two of them
    const p = thread([task('m-1', 1000), progress('m-2', 2000), lastWord('m-3', 3000), lastWord('m-4', 4000)]);
    expect(watchedMessage(p, 5000)).toBe(p.messages[0]);
    // the age is the watched message's, not the newer one's
    expect(watchedMessage(thread([task('m-1', 0), lastWord('m-2', 25 * H)]), 25 * H + 1000)).toBeNull();
  });
  it('a later message that does expect a reply is watched as ever', () => {
    const t = thread([task('m-1', 1000), answer('m-2', 2000), lastWord('m-3', 3000), followUp('m-4', 4000)]);
    expect(watchedMessage(t, 5000)).toBe(t.messages[3]);
  });
  it('only `true` on a starter message marks one', () => {
    for (const v of [false, 1, 'true', null, undefined]) {
      const t = thread([task('m-1', 1000), answer('m-2', 2000), { ...followUp('m-3', 3000), noReply: v }]);
      expect(watchedMessage(t, 4000), String(v)).toBe(t.messages[2]);
    }
    // the other agent's own report is an answer whatever it carries
    expect(watchedMessage(thread([task('m-1', 1000), { ...answer('m-2', 2000), noReply: true }]), 3000)).toBeNull();
  });
  it('a lead whose last word expects no reply is not waiting on the other agent once it is taken; one with an open question still is', () => {
    expect(waitingOnOther([thread([task('m-1', 1000), answer('m-2', 1500), lastWord('m-3', 1800)], { starter: O })], O, 2000)).toBe(false);
    expect(waitingOnOther([thread([task('m-1', 1000), answer('m-2', 1500), lastWord('m-3', 1800, 'queued')], { starter: O })], O, 2000)).toBe(true);
    expect(waitingOnOther([thread([task('m-1', 1000), lastWord('m-2', 1800)], { starter: O })], O, 2000)).toBe(true);
  });
  it('once its receiver has it, the thread reads as it did before it: reported, then finished', () => {
    const t = [task('m-1', 1), report, lastWord('m-3', T + 60_000)];
    expect(threadPhase(thread(t), T + 7_199_999)).toEqual({ phase: 'active', reportedAt: T });
    expect(threadPhase(thread(t), T + 7_200_000)).toEqual({ phase: 'finished', reportedAt: T });
    // with no report before it, the thread is as active as the unanswered message makes it
    expect(threadPhase(thread([task('m-1', 1), lastWord('m-2', 2)]), 90 * H)).toEqual({ phase: 'active', reportedAt: null });
  });
  it('while it is on its way, the thread is active: something is still to be delivered', () => {
    for (const state of ['queued', 'handed']) {
      expect(threadPhase(thread([task('m-1', 1), report, lastWord('m-3', T + 60_000, state)]), 90 * H), state).toEqual({ phase: 'active', reportedAt: null });
    }
  });
  it('noReplyTaken: true only for a starter message marked so that its receiver has', () => {
    expect(noReplyTaken(lastWord('m-3', 1))).toBe(true);
    for (const state of ['queued', 'handed', 'dropped']) expect(noReplyTaken(lastWord('m-3', 1, state)), state).toBe(false);
    expect(noReplyTaken(followUp('m-3', 1))).toBe(false);
    expect(noReplyTaken({ ...answer('m-3', 1), noReply: true })).toBe(false);
    expect(noReplyTaken({ ...followUp('m-3', 1), noReply: 'true' })).toBe(false);
    for (const m of [null, undefined, 'x']) expect(noReplyTaken(m)).toBe(false);
  });
});
