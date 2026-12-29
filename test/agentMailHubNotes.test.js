import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { noteWake, noteText, noteLine, renderInbox, wakeText, WORKER_ENDED_ADVICE, WORKER_PEER_ADVICE } from '../src/server/agentMailText.js';
import { createAgentMailStore } from '../src/server/agentMailStore.js';
import { createMailHarness, O, B, mark, paneRow } from './helpers/agentMailHarness.js';
import { NOTE_WATCH_MS } from '../src/server/agentMailWatch.js';

// The hub judging a delivered, unanswered message and telling the thread's starter once (worker
// status notes spec 7.2, 7.3, 11a). `h.look(id)` is one applied read of a box; a bare
// `hub.boxChanged(id)` is another look at a read the hub has already seen.

const R = { boxId: 'b', session: 'review' };
const ENDED = 60_000;
const GONE = 120_000;

let h; let ac;

beforeEach(async () => {
  // A hold long enough that a held request outlives every test; afterEach aborts them all.
  h = await createMailHarness({ holdMs: 600_000 });
  ac = new AbortController();
});
afterEach(async () => {
  ac.abort();
  await h.cleanup();
});

// Lets the hub's asynchronous pump (box and policy reads) run to the end.
async function flush() {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
}
// A promise plus whether it has settled yet.
function watch(p) {
  const w = { done: false, value: undefined };
  p.then((v) => { w.done = true; w.value = v; });
  return w;
}

const entries = (t) => h.store.thread(t).messages;
// The thread's notes that still count (every state but dropped), and all of them.
const liveNotes = (t) => entries(t).filter((m) => m.kind === 'note' && m.state !== 'dropped');
const allNotes = (t) => entries(t).filter((m) => m.kind === 'note');
const status = (t, viewer = 'starter') => h.hub.threadStatus(h.store.thread(t), viewer, h.boxes);
const note = (t, kind, delivered) => ({ note: kind, who: 'billing/main', threadId: t, delivered, worker: false });

// `post()` sends or replies; `to`'s waiter on `pane` (its session ready for the hand-off) takes the
// message and acks it, and the session then reads `after` (the turn the message started).
async function deliverBy(to, pane, post, after = mark('working')) {
  h.marks[to.boxId][to.session] = mark('ready');
  const w = h.hub.waitMail(to, pane, ac.signal);
  const out = await post();
  expect(out).toMatchObject({ ok: true });
  const got = await w;
  expect(await h.hub.ack(to, got.messageId)).toBe(true);
  h.marks[to.boxId][to.session] = after;
  return { out, messageId: got.messageId };
}

// O sends billing/main a task; billing/main's waiter takes it on %1 and acks: delivered, and
// billing/main is working on it.
async function deliverTask() {
  const { out, messageId } = await deliverBy(B, '%1', () => h.hub.send(O, 'billing', 'check the invoice totals'));
  const m = entries(out.threadId).find((x) => x.id === messageId);
  expect(m.state).toBe('delivered');
  return { t: out.threadId, m };
}

// A turn-ended note on a delivered task, left queued for the lead (orders/main, working, has no waiter).
async function queuedNote() {
  const { t, m } = await deliverTask();
  h.marks.b.main = mark('ready');
  h.look('b');
  h.clock += ENDED;
  h.look('b');
  expect(liveNotes(t)).toHaveLength(1);
  expect(liveNotes(t)[0].state).toBe('queued');
  return { t, m, n: liveNotes(t)[0] };
}

describe('agentMailHub notes: turn ended', () => {
  test('a silent turn end wakes the lead once, after 60 s on a newer read', async () => {
    const { t } = await deliverTask();
    h.marks.b.main = mark('ready');
    h.look('b'); h.clock += 59000; h.hub.boxChanged('b'); // the hold's first read, looked at again
    expect(liveNotes(t)).toHaveLength(0);
    h.clock += 1000; h.hub.boxChanged('b'); // time passed, same read
    expect(liveNotes(t)).toHaveLength(0);
    const wake = h.hub.waitMail(O, '%1', ac.signal); // the lead is asleep, listening
    h.marks.o.main = mark('ready');
    h.look('b');
    const [n] = liveNotes(t);
    const got = await wake;
    expect(got.text).toBe(noteWake({ messageId: n.id, ...note(t, 'turn-ended', true) }));
    expect(got.messageId).toBe(n.id);
    expect(n).toMatchObject({ kind: 'note', note: 'turn-ended', from: 'peer', body: '' });
    expect(liveNotes(t)[0]).toMatchObject({ state: 'handed', handedPane: '%1' });
    expect(await h.hub.ack(O, n.id)).toBe(true);
    expect(liveNotes(t)[0].state).toBe('delivered');
    // the status line follows the note, and is about the lead's own message
    expect(status(t)).toBe('delivered 60 s ago: billing/main ended its turn without replying');
    // further reads add nothing
    for (let i = 0; i < 5; i++) { h.clock += ENDED; h.look('b'); }
    expect(allNotes(t)).toHaveLength(1);
  });

  test('working, then ready inside 60 s, then working again: no note', async () => {
    const { t } = await deliverTask();
    h.marks.b.main = mark('ready');
    h.look('b');
    h.clock += 30000;
    h.marks.b.main = mark('working');
    h.look('b');
    h.clock += 30000; // 60 s after the first ready look, but the count started over
    h.marks.b.main = mark('ready');
    h.look('b');
    h.clock += 59000;
    h.look('b');
    h.marks.b.main = mark('working');
    for (let i = 0; i < 5; i++) { h.clock += ENDED; h.look('b'); }
    expect(allNotes(t)).toHaveLength(0);
  });

  test('a blocked receiver earns no note, however long', async () => {
    const { t } = await deliverTask();
    h.marks.b.main = mark('blocked', 'permission');
    for (let i = 0; i < 10; i++) { h.look('b'); h.clock += 600_000; }
    h.look('b');
    expect(allNotes(t)).toHaveLength(0);
    expect(status(t)).toBe('delivered 6000 s ago, no reply yet: billing/main is waiting on its operator');
  });

  // Spec section 12: notes judge only what the starter sent. The peer's report, delivered to a
  // starter that then sits ready and silent, is not a silence anyone is told about.
  test('a peer\'s delivered message with a silent, ready starter earns no note, however long', async () => {
    const { t } = await deliverTask();
    expect(await h.hub.reply(B, t, 'the totals match')).toMatchObject({ ok: true });
    await h.hub.read(O, t);
    expect(entries(t).at(-1)).toMatchObject({ from: 'peer', state: 'delivered' });
    h.marks.o.main = mark('ready');
    h.marks.b.main = mark('ready');
    for (let i = 0; i < 10; i++) { h.look('o'); h.look('b'); h.clock += 600_000; }
    h.look('o');
    h.look('b');
    expect(allNotes(t)).toHaveLength(0);
  });

  test('once per silence: no second note for a lead that asks again and is ignored again; a new silence after a post earns one', async () => {
    const { t } = await queuedNote();
    expect((await h.hub.inbox(O)).text).toBe(noteText(note(t, 'turn-ended', true)));
    // the lead asks again; the receiver takes it and ends its turn silently again
    await deliverBy(B, '%1', () => h.hub.reply(O, t, 'did you find the totals?'), mark('ready'));
    h.look('b');
    for (let i = 0; i < 4; i++) { h.clock += ENDED; h.look('b'); }
    expect(allNotes(t)).toHaveLength(1);
    expect(status(t)).toBe(`delivered ${4 * ENDED / 1000} s ago, no reply yet`);
    // the receiver posts; the lead asks something new and is ignored: a new silence, a new note
    expect(await h.hub.reply(B, t, 'the totals match')).toMatchObject({ ok: true });
    await h.hub.read(O, t);
    await deliverBy(B, '%1', () => h.hub.reply(O, t, 'and the taxes?'), mark('ready'));
    h.look('b');
    h.clock += ENDED;
    h.look('b');
    expect(liveNotes(t)).toHaveLength(2);
    expect(liveNotes(t)[1]).toMatchObject({ note: 'turn-ended', state: 'queued' });
  });
});

describe('agentMailHub notes: dropping', () => {
  test('a note still pending is dropped by the receiver\'s reply, and the lead is woken by the reply alone', async () => {
    const { t, n } = await queuedNote();
    expect(await h.hub.reply(B, t, 'sorry, here they are')).toMatchObject({ ok: true });
    expect(entries(t).find((x) => x.id === n.id).state).toBe('dropped');
    h.marks.o.main = mark('ready');
    const got = await h.hub.waitMail(O, '%7', ac.signal);
    const back = entries(t).findLast((x) => x.kind === 'reply');
    expect(got).toEqual({ messageId: back.id, text: wakeText({ messageId: back.id, threadId: t, from: 'billing/main', body: 'sorry, here they are', kind: 'reply', role: 'starter' }) });
    expect(await h.hub.ack(O, back.id)).toBe(true);
    expect((await h.hub.inbox(O)).text).toBe('inbox empty');
  });

  test('a handed note is dropped too, and its late ack confirms nothing', async () => {
    const { t, n } = await queuedNote();
    h.marks.o.main = mark('ready');
    const got = await h.hub.waitMail(O, '%7', ac.signal);
    expect(got.messageId).toBe(n.id);
    h.marks.o.main = mark('working');
    expect(await h.hub.reply(B, t, 'here they are')).toMatchObject({ ok: true });
    expect(entries(t).find((x) => x.id === n.id).state).toBe('dropped');
    expect(await h.hub.ack(O, n.id)).toBe(false);
  });

  test('a note still pending is dropped by the lead\'s own next message; the new message then has a silence of its own', async () => {
    const { t, n } = await queuedNote();
    await deliverBy(B, '%1', () => h.hub.reply(O, t, 'are you there?'), mark('ready'));
    expect(entries(t).find((x) => x.id === n.id).state).toBe('dropped');
    expect((await h.hub.inbox(O)).text).toBe('inbox empty');
    h.look('b');
    h.clock += ENDED;
    h.look('b');
    expect(allNotes(t)).toHaveLength(2);
    expect(liveNotes(t)).toHaveLength(1);
    expect(liveNotes(t)[0].id).not.toBe(n.id);
  });

  test('a delivered note stays when the receiver posts', async () => {
    const { t, n } = await queuedNote();
    await h.hub.inbox(O);
    expect(await h.hub.reply(B, t, 'here')).toMatchObject({ ok: true });
    expect(entries(t).find((x) => x.id === n.id).state).toBe('delivered');
  });
});

describe('agentMailHub notes: delivery', () => {
  test('an open tmx wait on the thread ends with the note', async () => {
    const { t } = await deliverTask();
    const r = h.hub.waitReplies(O, [t], 540_000, ac.signal);
    await flush();
    h.marks.b.main = mark('ready');
    h.look('b');
    h.clock += ENDED;
    h.look('b');
    expect(await r).toEqual({ got: true, text: noteText(note(t, 'turn-ended', true)) });
    expect(liveNotes(t)[0].state).toBe('delivered');
  });

  test('a tmx wait started while a note is queued takes it at once', async () => {
    const { t } = await queuedNote();
    expect(await h.hub.waitReplies(O, [t], 540_000, ac.signal)).toEqual({ got: true, text: noteText(note(t, 'turn-ended', true)) });
    expect(liveNotes(t)[0].state).toBe('delivered');
  });

  test('tmx inbox lists a pending note in its own words, oldest first among messages; never to the receiver', async () => {
    // a reply from billing/main waits for the lead on one thread
    const { t: first } = await deliverTask();
    expect(await h.hub.reply(B, first, 'one question first')).toMatchObject({ ok: true });
    const back = entries(first).findLast((x) => x.kind === 'reply');
    h.clock += 1000;
    const { t } = await queuedNote();
    expect((await h.hub.inbox(B)).text).toBe('inbox empty');
    const text = (await h.hub.inbox(O)).text;
    expect(text).toBe([
      renderInbox([{ messageId: back.id, threadId: first, from: 'billing/main', body: 'one question first', kind: 'reply', role: 'starter' }]),
      noteText(note(t, 'turn-ended', true)),
    ].join('\n\n'));
    expect(liveNotes(t)[0].state).toBe('delivered');
    expect((await h.hub.inbox(O)).text).toBe('inbox empty');
  });

  test('tmx read shows the note\'s line and marks it delivered', async () => {
    const { t, n } = await queuedNote();
    const text = (await h.hub.read(O, t)).text;
    expect(text).toContain(`--- ${n.id} note from Tmuxifier, `);
    expect(text).toContain(noteLine('turn-ended', 'billing/main'));
    expect(entries(t).find((x) => x.id === n.id).state).toBe('delivered');
  });

  test('the peer\'s tmx read leaves the note out; the starter\'s still shows it', async () => {
    const { t, m, n } = await queuedNote();
    const peerText = (await h.hub.read(B, t)).text;
    expect(peerText).toContain(`--- ${m.id} from orders/main, `);
    expect(peerText).toContain('check the invoice totals');
    expect(peerText).not.toContain(n.id);
    expect(peerText).not.toContain('note from Tmuxifier');
    expect(peerText).not.toContain(noteLine('turn-ended', 'billing/main'));
    expect(entries(t).find((x) => x.id === n.id).state).toBe('queued');
    expect((await h.hub.read(O, t)).text).toContain(`--- ${n.id} note from Tmuxifier, `);
  });
});

describe('agentMailHub notes: gone', () => {
  test('a session with no marker and no agent pane earns an agent-gone note after 120 s; delivered says so', async () => {
    const { t } = await deliverTask();
    h.marks.b = {};
    h.panes.b = [paneRow('main', '%1', 'bash')];
    h.look('b');
    h.clock += GONE - 1000;
    h.look('b');
    expect(allNotes(t)).toHaveLength(0);
    h.clock += 1000;
    h.look('b');
    expect(liveNotes(t)).toHaveLength(1);
    expect(liveNotes(t)[0].note).toBe('agent-gone');
    expect(status(t)).toBe(`delivered ${GONE / 1000} s ago: billing/main is no longer running an agent`);
    expect((await h.hub.inbox(O)).text).toBe(noteText(note(t, 'agent-gone', true)));
  });

  test('a message still queued: the note says it was not delivered', async () => {
    const s = await h.hub.send(O, 'billing', 'ping'); // billing/main works and has no waiter
    expect(entries(s.threadId)[0].state).toBe('queued');
    h.marks.b = {};
    h.panes.b = [paneRow('main', '%1', 'bash')];
    h.look('b');
    h.clock += GONE;
    h.look('b');
    expect(liveNotes(s.threadId)).toHaveLength(1);
    expect((await h.hub.inbox(O)).text).toBe(noteText(note(s.threadId, 'agent-gone', false)));
  });

  test('a marker that returns inside 120 s starts the count over (an exit and a relaunch)', async () => {
    const { t } = await deliverTask();
    h.panes.b = [paneRow('main', '%1', 'bash')];
    h.marks.b = {};
    h.look('b');
    h.clock += 90000;
    h.marks.b = { main: mark('working') };
    h.look('b');
    h.clock += 1000;
    h.marks.b = {};
    h.look('b');
    h.clock += GONE - 1000; // 210 s after the first look, 119 s after the count started over
    h.look('b');
    expect(allNotes(t)).toHaveLength(0);
    h.clock += 1000;
    h.look('b');
    expect(liveNotes(t).map((x) => x.note)).toEqual(['agent-gone']);
  });

  test('a claude pane with no marker yet is not gone', async () => {
    const { t } = await deliverTask();
    h.marks.b = {};
    h.panes.b = [paneRow('main', '%1', 'claude')];
    for (let i = 0; i < 10; i++) { h.look('b'); h.clock += GONE; }
    h.look('b');
    expect(allNotes(t)).toHaveLength(0);
  });

  test('nothing while the hub holds a start entry for the session', async () => {
    // A bare send to a box with no agent starts one (a stand-in starter) named `helper`.
    h.hub = h.makeHub({
      workers: { start: async () => ({ ok: true, session: 'helper' }) },
      workerStore: { get: async () => ({ mailStart: true, projects: [{ name: 'api' }], max: 2, closeIdleMin: null }) },
      mailInstalled: () => true,
    });
    h.marks.b = {};
    h.panes.b = [];
    const s = await h.hub.send(O, 'billing', 'ping');
    expect(s).toMatchObject({ ok: true });
    expect(h.store.thread(s.threadId).peer).toEqual({ boxId: 'b', session: 'helper' });
    h.look('b');
    h.clock += GONE;
    h.look('b'); // the start's first failing look keeps its entry
    expect(allNotes(s.threadId)).toHaveLength(0);
  });
});

describe('agentMailHub notes: what keeps a note back', () => {
  test('a receiver waiting on a thread of its own earns no note until that thread is answered', async () => {
    // billing may send on its own box: billing/main hands part of the work to billing/review
    await h.setPolicy('b', { send: true, sendTo: [], receive: true, receiveFrom: ['o'] });
    h.marks.b.review = mark('working');
    const { t } = await deliverTask();
    const sub = await h.hub.send(B, './review', 'part of it');
    expect(sub).toMatchObject({ ok: true });
    h.marks.b.main = mark('ready');
    for (let i = 0; i < 5; i++) { h.look('b'); h.clock += ENDED; }
    h.look('b');
    expect(allNotes(t)).toHaveLength(0);
    expect(status(t)).toBe(`delivered ${5 * ENDED / 1000} s ago, no reply yet: billing/main is waiting for another agent`);
    // billing/review answers; billing/main ends its turn without answering orders
    expect(await h.hub.reply(R, sub.threadId, 'done')).toMatchObject({ ok: true });
    h.look('b');
    h.clock += ENDED;
    h.look('b');
    expect(liveNotes(t).map((x) => x.note)).toEqual(['turn-ended']);
  });

  test('nothing for a message older than 24 h', async () => {
    const { t } = await deliverTask();
    h.clock += 86_400_000 - 30_000;
    h.marks.b.main = mark('ready');
    h.look('b');
    h.clock += ENDED;
    h.look('b');
    expect(allNotes(t)).toHaveLength(0);
  });

  test('an unreachable box during the hold starts the count over', async () => {
    const { t } = await deliverTask();
    h.marks.b.main = mark('ready');
    h.look('b');
    h.clock += 30000;
    h.marks.b = null;
    h.look('b');
    h.clock += 1000;
    h.marks.b = { main: mark('ready') };
    h.look('b');
    h.clock += 29000; // 60 s after the first look, 29 s after the count started over
    h.look('b');
    expect(allNotes(t)).toHaveLength(0);
    h.clock += 31000;
    h.look('b');
    expect(liveNotes(t)).toHaveLength(1);
  });

  test('without a listing clock, time alone judges', async () => {
    const { t } = await deliverTask();
    h.marks.b.main = mark('ready');
    h.hub.boxChanged('b');
    h.clock += ENDED;
    h.hub.boxChanged('b');
    expect(liveNotes(t)).toHaveLength(1);
  });
});

// Issue #43: a note is about a silence, and goes stale. One nobody took is dropped once it is 24 h
// old (NOTE_WATCH_MS, the same day a message is watched for), at the next look at its lead's box.
describe('agentMailHub notes: a note nobody takes expires', () => {
  const DAY = 86_400_000;

  test('the length of a note\'s life is the watch\'s', () => {
    expect(NOTE_WATCH_MS).toBe(DAY);
  });

  test('a queued note one second short of 24 h is still handed', async () => {
    const { t, n } = await queuedNote();
    h.clock = n.at + DAY - 1000;
    h.look('o');
    expect(liveNotes(t)[0].state).toBe('queued');
    h.marks.o.main = mark('ready');
    const got = await h.hub.waitMail(O, '%1', ac.signal);
    expect(got.messageId).toBe(n.id);
  });

  test('at 24 h it is dropped at the next look at the lead\'s box, and a lead that comes back is handed nothing', async () => {
    const { t, n } = await queuedNote();
    h.clock = n.at + DAY;
    h.look('o');
    expect(allNotes(t)).toHaveLength(1);
    expect(allNotes(t)[0].state).toBe('dropped');
    h.marks.o.main = mark('ready');
    const wake = watch(h.hub.waitMail(O, '%1', ac.signal));
    h.look('o');
    await flush();
    expect(wake.done).toBe(false);
    expect((await h.hub.inbox(O)).text).not.toContain('Tmuxifier');
    // and the day-old silence earns no second note
    for (let i = 0; i < 3; i++) { h.clock += ENDED; h.look('b'); h.look('o'); }
    expect(allNotes(t)).toHaveLength(1);
  });

  test('a note handed and never confirmed expires too, and its late ack confirms nothing', async () => {
    const { t, m } = await deliverTask();
    h.marks.b.main = mark('ready');
    h.look('b');
    h.clock += ENDED;
    const wake = h.hub.waitMail(O, '%1', ac.signal);
    h.marks.o.main = mark('ready');
    h.look('b');
    const got = await wake;
    const [n] = liveNotes(t);
    expect(n).toMatchObject({ id: got.messageId, state: 'handed' });
    h.marks.o.main = mark('working');
    h.clock = n.at + DAY;
    h.look('o');
    expect(allNotes(t)[0].state).toBe('dropped');
    expect(await h.hub.ack(O, n.id)).toBe(false);
    expect(allNotes(t)[0].state).toBe('dropped');
    expect(entries(t).find((x) => x.id === m.id).state).toBe('delivered');
  });

  test('only notes expire: a reply waiting just as long is still delivered', async () => {
    const { t } = await deliverTask();
    expect((await h.hub.reply(B, t, 'the totals are right')).ok).toBe(true);
    h.clock += 3 * DAY;
    h.look('o');
    h.look('b');
    const reply = entries(t).find((x) => x.from === 'peer');
    expect(reply.state).toBe('queued');
    h.marks.o.main = mark('ready');
    expect((await h.hub.waitMail(O, '%1', ac.signal)).messageId).toBe(reply.id);
  });

  test('a note that passed 24 h while Tmuxifier was down is dropped when the hub is built', async () => {
    const { t, n } = await queuedNote();
    await h.store.whenIdle();
    h.clock = n.at + DAY;
    const reloaded = createAgentMailStore({ dataDir: h.dir, now: () => h.clock });
    await reloaded.load();
    h.store = reloaded;
    h.hub = h.makeHub({ store: reloaded });
    expect(allNotes(t)[0].state).toBe('dropped');
    h.marks.o.main = mark('ready');
    const wake = watch(h.hub.waitMail(O, '%1', ac.signal));
    await flush();
    expect(wake.done).toBe(false);
    await reloaded.whenIdle();
  });
});

describe('agentMailHub notes: a restart', () => {
  test('a handed note is offered again after a reload, handed once, and no second note follows', async () => {
    const { t, n } = await queuedNote();
    h.marks.o.main = mark('ready');
    expect((await h.hub.waitMail(O, '%1', ac.signal)).messageId).toBe(n.id);
    expect(liveNotes(t)[0].state).toBe('handed');
    await h.store.whenIdle();

    const reloaded = createAgentMailStore({ dataDir: h.dir, now: () => h.clock });
    await reloaded.load();
    h.store = reloaded;
    h.hub = h.makeHub({ store: reloaded });
    expect(liveNotes(t)).toHaveLength(1);
    expect(liveNotes(t)[0].state).toBe('queued');
    const got = await h.hub.waitMail(O, '%2', ac.signal);
    expect(got).toEqual({ messageId: n.id, text: noteWake({ messageId: n.id, ...note(t, 'turn-ended', true) }) });
    const other = watch(h.hub.waitMail(O, '%3', ac.signal));
    for (let i = 0; i < 4; i++) { h.clock += ENDED; h.look('b'); }
    await flush();
    expect(other.done).toBe(false);
    expect(allNotes(t)).toHaveLength(1);
    await reloaded.whenIdle();
  });
});

// One applied read of `boxId` during which the real store's addNote fails for thread `failing` (a
// full disk, say): what the hub logged.
function lookWithFailingNote(boxId, failing) {
  const real = h.store.addNote;
  h.store.addNote = (id, kind) => {
    if (id === failing) throw new Error('disk full');
    return real(id, kind);
  };
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    h.look(boxId);
    return errors.mock.calls.map((c) => String(c[0]));
  } finally {
    errors.mockRestore();
    h.store.addNote = real;
  }
}

describe('agentMailHub notes: one thread\'s failure', () => {
  test('a throw while judging one thread does not skip the box\'s other threads on that look', async () => {
    const { t: first } = await deliverTask();
    const { t: second } = await deliverTask();
    h.marks.b.main = mark('ready');
    h.look('b');
    h.clock += ENDED;
    const logged = lookWithFailingNote('b', first);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain('disk full');
    expect(allNotes(first)).toHaveLength(0);
    expect(liveNotes(second).map((x) => x.note)).toEqual(['turn-ended']);
  });
});

// A worker (`worker-<project>-<n>`, spec 7.4, 11a): when it is gone its threads close `worker
// ended`, and the lead of an unanswered message gets the one note a closed thread still delivers.
describe('agentMailHub notes: a worker that is gone', () => {
  const W = { boxId: 'b', session: 'worker-api-1' };
  const W2 = { boxId: 'b', session: 'worker-api-2' };
  const workerNote = (t, delivered) => ({ note: 'agent-gone', who: 'billing/worker-api-1', threadId: t, delivered, worker: true });
  const thread = (t) => h.store.thread(t);

  // O sends worker-api-1 a task; its waiter takes it on %2 and acks: delivered, and it works on it.
  async function deliverWorkerTask() {
    const { out, messageId } = await deliverBy(W, '%2', () => h.hub.send(O, 'billing/worker-api-1', 'build the api'));
    const m = entries(out.threadId).find((x) => x.id === messageId);
    expect(m.state).toBe('delivered');
    return { t: out.threadId, m };
  }
  // The worker's session ends: no marker names it and the listing has no pane of it.
  function workerEnds(session = W.session) {
    delete h.marks.b[session];
    h.panes.b = (h.panes.b ?? [paneRow('main', '%1', 'claude')]).filter((r) => r.session !== session);
  }
  // Two applied reads 120 s apart: a gone worker is judged at the second.
  function lookGone() {
    h.look('b');
    h.clock += GONE;
    h.look('b');
  }

  test('an unanswered delivered task: after 120 s the thread closes worker ended, and the lead is woken with the note, which its ack confirms', async () => {
    const { t, m } = await deliverWorkerTask();
    workerEnds();
    h.look('b');
    h.clock += GONE - 1000;
    h.look('b');
    expect(thread(t).state).toBe('open');
    expect(allNotes(t)).toHaveLength(0);
    h.marks.o.main = mark('ready');
    const wake = h.hub.waitMail(O, '%1', ac.signal);
    h.clock += 1000;
    h.look('b');
    expect(thread(t)).toMatchObject({ state: 'closed', reason: 'worker ended' });
    const [n] = allNotes(t);
    expect(n).toMatchObject({ kind: 'note', note: 'agent-gone', from: 'peer' });
    const got = await wake;
    expect(got).toEqual({ messageId: n.id, text: noteWake({ messageId: n.id, ...workerNote(t, true) }) });
    expect(allNotes(t)[0]).toMatchObject({ state: 'handed', handedPane: '%1' });
    expect(await h.hub.ack(O, n.id)).toBe(true);
    expect(allNotes(t)[0].state).toBe('delivered');
    expect(entries(t).find((x) => x.id === m.id).state).toBe('delivered');
    // nothing more: no second note, the thread stays as it is
    for (let i = 0; i < 3; i++) { h.clock += GONE; h.look('b'); }
    expect(allNotes(t)).toHaveLength(1);
    expect((await h.hub.inbox(O)).text).toBe('inbox empty');
  });

  test('the lead\'s message still queued: the close drops it and the note says it was not delivered', async () => {
    h.marks.b[W.session] = mark('working'); // running, no waiter: the task stays queued
    const s = await h.hub.send(O, 'billing/worker-api-1', 'build the api');
    expect(s).toMatchObject({ ok: true });
    const [task] = entries(s.threadId);
    expect(task.state).toBe('queued');
    workerEnds();
    lookGone();
    expect(thread(s.threadId)).toMatchObject({ state: 'closed', reason: 'worker ended' });
    expect(entries(s.threadId).find((x) => x.id === task.id).state).toBe('dropped');
    expect((await h.hub.inbox(O)).text).toBe(noteText(workerNote(s.threadId, false)));
  });

  test('an earlier turn-ended note that was delivered: the agent-gone note is still added', async () => {
    const { t } = await deliverWorkerTask();
    h.marks.b[W.session] = mark('ready');
    h.look('b');
    h.clock += ENDED;
    h.look('b');
    expect(liveNotes(t).map((x) => x.note)).toEqual(['turn-ended']);
    await h.hub.inbox(O);
    workerEnds();
    lookGone();
    expect(thread(t).reason).toBe('worker ended');
    expect(allNotes(t).map((x) => [x.note, x.state])).toEqual([['turn-ended', 'delivered'], ['agent-gone', 'queued']]);
  });

  test('an earlier turn-ended note still pending is dropped; only the agent-gone note reaches the lead', async () => {
    const { t } = await deliverWorkerTask();
    h.marks.b[W.session] = mark('ready');
    h.look('b');
    h.clock += ENDED;
    h.look('b');
    expect(liveNotes(t).map((x) => [x.note, x.state])).toEqual([['turn-ended', 'queued']]);
    workerEnds();
    lookGone();
    expect(allNotes(t).map((x) => [x.note, x.state])).toEqual([['turn-ended', 'dropped'], ['agent-gone', 'queued']]);
    expect((await h.hub.inbox(O)).text).toBe(noteText(workerNote(t, true)));
  });

  test('a handed earlier note is dropped too, and its late ack confirms nothing', async () => {
    const { t } = await deliverWorkerTask();
    h.marks.b[W.session] = mark('ready');
    h.look('b');
    h.clock += ENDED;
    h.marks.o.main = mark('ready');
    const wake = h.hub.waitMail(O, '%1', ac.signal);
    h.look('b');
    const first = await wake;
    h.marks.o.main = mark('working');
    workerEnds();
    lookGone();
    expect(entries(t).find((x) => x.id === first.messageId).state).toBe('dropped');
    expect(await h.hub.ack(O, first.messageId)).toBe(false);
    expect(liveNotes(t).map((x) => x.note)).toEqual(['agent-gone']);
  });

  test('a thread to the worker with nothing unanswered closes with no note', async () => {
    const { t } = await deliverWorkerTask();
    expect(await h.hub.reply(W, t, 'the api is built')).toMatchObject({ ok: true });
    await h.hub.inbox(O);
    workerEnds();
    lookGone();
    expect(thread(t)).toMatchObject({ state: 'closed', reason: 'worker ended' });
    expect(allNotes(t)).toHaveLength(0);
  });

  // The close asks the watch what was still unanswered, as every note does: a message that expected
  // no reply and was taken is not (agentMailWatch.js, "A message that expects no reply").
  describe('and a message of its lead that expected no reply', () => {
    // The worker reports, its lead reads the report and writes back `text`, which the worker takes.
    async function answeredThenTook(text, opts) {
      const { t } = await deliverWorkerTask();
      expect(await h.hub.reply(W, t, 'the api is built')).toMatchObject({ ok: true });
      await h.hub.read(O, t);
      const { messageId } = await deliverBy(W, '%2', () => h.hub.reply(O, t, text, opts), mark('ready'));
      expect(entries(t).find((x) => x.id === messageId)).toMatchObject({ state: 'delivered', from: 'starter' });
      return t;
    }
    test('taken before the worker ended: the thread closes with no note', async () => {
      const t = await answeredThenTook('approved, nothing more', { noReply: true });
      expect(entries(t).at(-1).noReply).toBe(true);
      workerEnds();
      lookGone();
      expect(thread(t)).toMatchObject({ state: 'closed', reason: 'worker ended' });
      expect(allNotes(t)).toHaveLength(0);
      expect((await h.hub.inbox(O)).text).toBe('inbox empty');
    });
    test('the same message without the mark: the close notes it, as ever', async () => {
      const t = await answeredThenTook('now the tests, please');
      workerEnds();
      lookGone();
      expect(thread(t)).toMatchObject({ state: 'closed', reason: 'worker ended' });
      expect(allNotes(t).map((n) => n.note)).toEqual(['agent-gone']);
      expect((await h.hub.inbox(O)).text).toBe(noteText(workerNote(t, true)));
    });
    test('still on its way when the worker ended: the note says it was not delivered', async () => {
      const { t } = await deliverWorkerTask();
      expect(await h.hub.reply(W, t, 'the api is built')).toMatchObject({ ok: true });
      await h.hub.read(O, t);
      expect(await h.hub.reply(O, t, 'approved: deploy, nothing to report', { noReply: true })).toMatchObject({ ok: true });
      expect(entries(t).at(-1)).toMatchObject({ state: 'queued', noReply: true });
      workerEnds();
      lookGone();
      expect(thread(t)).toMatchObject({ state: 'closed', reason: 'worker ended' });
      expect(allNotes(t).map((n) => n.note)).toEqual(['agent-gone']);
      expect((await h.hub.inbox(O)).text.split('\n')[0]).toBe(`Note from Tmuxifier, thread ${t}: the worker in billing/worker-api-1 has ended and this thread is closed. Your last message was not delivered.`);
    });
    test('taken, with the task before it unanswered: the note is about the task and says so', async () => {
      const { t } = await deliverWorkerTask();
      await deliverBy(W, '%2', () => h.hub.reply(O, t, 'the branch is release-4, by the way', { noReply: true }));
      workerEnds();
      lookGone();
      expect(allNotes(t).map((n) => n.note)).toEqual(['agent-gone']);
      expect((await h.hub.inbox(O)).text.split('\n')[0]).toBe(`Note from Tmuxifier, thread ${t}: the worker in billing/worker-api-1 has ended and this thread is closed. The last message of yours that expected a reply was delivered before it ended.`);
    });
  });

  test('a thread the worker itself started closes with no note; the other side\'s tmx wait reads the peer advice', async () => {
    await h.setPolicy('b', { send: true, sendTo: [], receive: true, receiveFrom: ['o'] });
    h.marks.b[W.session] = mark('working');
    const s = await h.hub.send(W, './main', 'which schema version?');
    expect(s).toMatchObject({ ok: true });
    expect(thread(s.threadId)).toMatchObject({ starter: W, peer: B });
    await h.hub.read(B, s.threadId);
    const r = h.hub.waitReplies(B, [s.threadId], 540_000, ac.signal);
    await flush();
    workerEnds();
    lookGone();
    expect(thread(s.threadId)).toMatchObject({ state: 'closed', reason: 'worker ended' });
    expect(allNotes(s.threadId)).toHaveLength(0);
    const got = await r;
    expect(got.got).toBe(false);
    expect(got.text).toBe(`thread ${s.threadId}: closed: the worker has ended. ${WORKER_PEER_ADVICE}`);
  });

  test('a reply to the closed thread by the lead is refused with the fresh-agent guidance', async () => {
    const { t } = await deliverWorkerTask();
    workerEnds();
    lookGone();
    const r = await h.hub.reply(O, t, 'and the docs?');
    expect(r).toEqual({ ok: false, text: `closed: the worker has ended. ${WORKER_ENDED_ADVICE}` });
  });

  test('an open tmx wait of the lead on the thread ends with the note', async () => {
    const { t } = await deliverWorkerTask();
    const r = h.hub.waitReplies(O, [t], 540_000, ac.signal);
    await flush();
    workerEnds();
    lookGone();
    expect(await r).toEqual({ got: true, text: noteText(workerNote(t, true)) });
    expect(allNotes(t)[0].state).toBe('delivered');
  });

  test('a tmx wait after the close takes the note at once, then reads the close', async () => {
    const { t } = await deliverWorkerTask();
    workerEnds();
    lookGone();
    expect(await h.hub.waitReplies(O, [t], 540_000, ac.signal)).toEqual({ got: true, text: noteText(workerNote(t, true)) });
    expect(await h.hub.waitReplies(O, [t], 540_000, ac.signal)).toEqual({
      got: false, text: `thread ${t}: closed: the worker has ended. ${WORKER_ENDED_ADVICE}`,
    });
  });

  test('tmx read by the lead shows the note on the closed thread and delivers it', async () => {
    const { t } = await deliverWorkerTask();
    workerEnds();
    lookGone();
    const [n] = allNotes(t);
    const text = (await h.hub.read(O, t)).text;
    expect(text).toContain('closed: worker ended');
    expect(text).toContain(`--- ${n.id} note from Tmuxifier, `);
    expect(allNotes(t)[0].state).toBe('delivered');
  });

  test('the note on a closed thread survives a restart and is delivered once', async () => {
    const { t } = await deliverWorkerTask();
    workerEnds();
    lookGone();
    const [n] = allNotes(t);
    await h.store.whenIdle();
    const reloaded = createAgentMailStore({ dataDir: h.dir, now: () => h.clock });
    await reloaded.load();
    h.store = reloaded;
    h.hub = h.makeHub({ store: reloaded });
    h.marks.o.main = mark('ready');
    expect(await h.hub.waitMail(O, '%1', ac.signal)).toEqual({ messageId: n.id, text: noteWake({ messageId: n.id, ...workerNote(t, true) }) });
    expect(await h.hub.ack(O, n.id)).toBe(true);
    await reloaded.whenIdle();
  });

  test('the note a worker-ended close kept for the lead expires after 24 h too', async () => {
    const { t } = await deliverWorkerTask();
    workerEnds();
    lookGone();
    const [n] = allNotes(t);
    expect(n.state).toBe('queued');
    h.clock = n.at + 86_400_000;
    h.look('o');
    expect(allNotes(t)[0].state).toBe('dropped');
    h.marks.o.main = mark('ready');
    const wake = watch(h.hub.waitMail(O, '%1', ac.signal));
    await flush();
    expect(wake.done).toBe(false);
    // the lead still learns it from the closed thread
    expect((await h.hub.read(O, t)).text).toContain('closed: worker ended');
  });

  test('billing/main gone: its thread stays open and its note is not a worker\'s', async () => {
    const { t } = await deliverTask();
    h.marks.b = {};
    h.panes.b = [paneRow('main', '%1', 'bash')];
    for (let i = 0; i < 3; i++) lookGone();
    expect(thread(t).state).toBe('open');
    expect(liveNotes(t).map((x) => x.note)).toEqual(['agent-gone']);
    expect((await h.hub.inbox(O)).text).toBe(noteText(note(t, 'agent-gone', true)));
  });

  test('a worker still at a start-up prompt (a claude pane, no marker): nothing closes', async () => {
    const { t } = await deliverWorkerTask();
    delete h.marks.b[W.session];
    h.panes.b = [paneRow('main', '%1', 'claude'), paneRow(W.session, '%2', 'claude')];
    for (let i = 0; i < 5; i++) lookGone();
    expect(thread(t).state).toBe('open');
    expect(allNotes(t)).toHaveLength(0);
  });

  test('a worker back inside 120 s starts the count over', async () => {
    const { t } = await deliverWorkerTask();
    workerEnds();
    h.look('b');
    h.clock += 90_000;
    h.marks.b[W.session] = mark('working');
    h.look('b');
    h.clock += 1000;
    delete h.marks.b[W.session];
    h.look('b');
    h.clock += GONE - 1000;
    h.look('b');
    expect(thread(t).state).toBe('open');
    h.clock += 1000;
    h.look('b');
    expect(thread(t).reason).toBe('worker ended');
  });

  test('looks at one read close nothing, however long', async () => {
    const { t } = await deliverWorkerTask();
    workerEnds();
    h.look('b');
    for (let i = 0; i < 5; i++) { h.clock += GONE; h.hub.boxChanged('b'); }
    expect(thread(t).state).toBe('open');
  });

  test('the starter\'s box removed while the note is pending: the note is dropped and never handed', async () => {
    const { t } = await deliverWorkerTask();
    workerEnds();
    lookGone();
    expect(allNotes(t)[0].state).toBe('queued');
    h.boxes = h.boxes.filter((b) => b.id !== 'o');
    await h.hub.boxRemoved('o');
    expect(allNotes(t)[0].state).toBe('dropped');
    h.marks.o.main = mark('ready');
    const w = watch(h.hub.waitMail(O, '%1', ac.signal));
    await flush();
    expect(w.done).toBe(false);
    expect((await h.hub.inbox(O)).text).toBe('inbox empty');
  });

  test('a policy change keeps the note for a starter whose permission went, and drops it for one whose box is gone', async () => {
    const { t } = await deliverWorkerTask();
    workerEnds();
    lookGone();
    await h.setPolicy('b', { receive: false });
    await h.hub.policyChanged();
    expect(allNotes(t)[0].state).toBe('queued');
    h.boxes = h.boxes.filter((b) => b.id !== 'o');
    await h.hub.policyChanged();
    expect(allNotes(t)[0].state).toBe('dropped');
  });

  test('a note left for a worker that started the thread is dropped when that worker is gone too, so the next worker of that name never gets it', async () => {
    await h.setPolicy('b', { send: true, sendTo: [], receive: true, receiveFrom: ['o'] });
    h.marks.b[W.session] = mark('working');
    const { out } = await deliverBy(W2, '%3', () => h.hub.send(W, './worker-api-2', 'write the tests'));
    const t = out.threadId;
    h.panes.b = [paneRow('main', '%1', 'claude'), paneRow(W.session, '%2', 'claude')];
    workerEnds(W2.session);
    lookGone();
    expect(thread(t).reason).toBe('worker ended');
    expect(allNotes(t).map((x) => [x.note, x.state])).toEqual([['agent-gone', 'queued']]);
    workerEnds(W.session);
    lookGone();
    expect(allNotes(t)[0].state).toBe('dropped');
    // a new worker-api-1 comes up and listens: nothing is handed to it
    h.marks.b[W.session] = mark('ready');
    const w = watch(h.hub.waitMail(W, '%9', ac.signal));
    h.look('b');
    await flush();
    expect(w.done).toBe(false);
  });

  // The worker reports on the delivered task while the lead works (no waiter): the report waits, queued.
  async function workerReports(body = 'the api is built') {
    const { t } = await deliverWorkerTask();
    expect(await h.hub.reply(W, t, body)).toMatchObject({ ok: true });
    const report = entries(t).findLast((x) => x.from === 'peer' && x.kind === 'reply');
    expect(report.state).toBe('queued');
    return { t, report };
  }
  const reportWake = (t, report) => wakeText({ messageId: report.id, threadId: t, from: 'billing/worker-api-1', body: report.body, kind: 'reply', role: 'starter' });

  test('a report the lead had not taken survives the close: the next waiter gets its ordinary wake, ack delivers it, and no note is added', async () => {
    const { t, report } = await workerReports();
    workerEnds();
    lookGone();
    expect(thread(t)).toMatchObject({ state: 'closed', reason: 'worker ended' });
    expect(entries(t).find((x) => x.id === report.id).state).toBe('queued');
    expect(allNotes(t)).toHaveLength(0);
    h.marks.o.main = mark('ready');
    const got = await h.hub.waitMail(O, '%1', ac.signal);
    expect(got).toEqual({ messageId: report.id, text: reportWake(t, report) });
    expect(await h.hub.ack(O, report.id)).toBe(true);
    expect(entries(t).find((x) => x.id === report.id).state).toBe('delivered');
    expect(allNotes(t)).toHaveLength(0);
    expect((await h.hub.inbox(O)).text).toBe('inbox empty');
  });

  test('a report and a later unanswered lead message: the report comes first, then the note', async () => {
    const { t, report } = await workerReports('half of it is built');
    await deliverBy(W, '%2', () => h.hub.reply(O, t, 'and the other half?'));
    workerEnds();
    lookGone();
    expect(entries(t).map((x) => [x.kind, x.from, x.state])).toEqual([
      ['task', 'starter', 'delivered'], ['reply', 'peer', 'queued'], ['reply', 'starter', 'delivered'], ['note', 'peer', 'queued'],
    ]);
    const [n] = allNotes(t);
    h.marks.o.main = mark('ready');
    const first = await h.hub.waitMail(O, '%1', ac.signal);
    expect(first).toEqual({ messageId: report.id, text: reportWake(t, report) });
    expect(await h.hub.ack(O, report.id)).toBe(true);
    const second = await h.hub.waitMail(O, '%1', ac.signal);
    expect(second).toEqual({ messageId: n.id, text: noteWake({ messageId: n.id, ...workerNote(t, true) }) });
  });

  test('tmx inbox lists a kept report before the note, each in its own words', async () => {
    const { t, report } = await workerReports('half of it is built');
    await deliverBy(W, '%2', () => h.hub.reply(O, t, 'and the other half?'));
    workerEnds();
    lookGone();
    expect((await h.hub.inbox(O)).text).toBe([
      renderInbox([{ messageId: report.id, threadId: t, from: 'billing/worker-api-1', body: report.body, kind: 'reply', role: 'starter' }]),
      noteText(workerNote(t, true)),
    ].join('\n\n'));
  });

  test('a kept report whose permission is gone at hand-off is dropped, not handed; the note still goes', async () => {
    const { t, report } = await workerReports('half of it is built');
    await deliverBy(W, '%2', () => h.hub.reply(O, t, 'and the other half?'));
    workerEnds();
    lookGone();
    await h.setPolicy('b', { receive: false });
    h.marks.o.main = mark('ready');
    const [n] = allNotes(t);
    const got = await h.hub.waitMail(O, '%1', ac.signal);
    expect(got.messageId).toBe(n.id);
    expect(entries(t).find((x) => x.id === report.id).state).toBe('dropped');
    expect(thread(t).reason).toBe('worker ended');
  });

  test('a worker that started the thread and is gone: the other side\'s undelivered message to it is dropped', async () => {
    await h.setPolicy('b', { send: true, sendTo: [], receive: true, receiveFrom: ['o'] });
    h.marks.b[W.session] = mark('working');
    const s = await h.hub.send(W, './main', 'which schema version?');
    await h.hub.read(B, s.threadId);
    expect(await h.hub.reply(B, s.threadId, 'version 3')).toMatchObject({ ok: true });
    const answer = entries(s.threadId).findLast((x) => x.from === 'peer');
    expect(answer.state).toBe('queued');
    workerEnds();
    lookGone();
    expect(thread(s.threadId)).toMatchObject({ state: 'closed', reason: 'worker ended' });
    expect(entries(s.threadId).find((x) => x.id === answer.id).state).toBe('dropped');
    // the next worker-api-1 is handed nothing
    h.marks.b[W.session] = mark('ready');
    const w = watch(h.hub.waitMail(W, '%9', ac.signal));
    h.look('b');
    await flush();
    expect(w.done).toBe(false);
  });

  test('the file of a kept report stays fetchable by the lead after the close, and the fetch is logged', async () => {
    const { t } = await deliverWorkerTask();
    const fid = await h.stage(W, 'api.patch', Buffer.from('diff --git a/api b/api\n'));
    expect(await h.hub.reply(W, t, 'the api is built', { files: [fid] })).toMatchObject({ ok: true });
    workerEnds();
    lookGone();
    expect(thread(t)).toMatchObject({ state: 'closed', reason: 'worker ended' });
    expect(h.store.findFile(fid).state).toBe('queued');
    const got = await h.hub.fetchFile(O, fid);
    expect(got).toMatchObject({ ok: true, name: 'api.patch', path: h.files.pathOf(fid) });
    got.done();
    expect(h.store.findFile(fid).file).toMatchObject({ fetchCount: 1, fetches: [{ boxId: 'o', session: 'main', at: h.clock }] });
  });

  test('a kept report survives a restart queued and is handed once', async () => {
    const { t, report } = await workerReports();
    workerEnds();
    lookGone();
    await h.store.whenIdle();
    const reloaded = createAgentMailStore({ dataDir: h.dir, now: () => h.clock });
    await reloaded.load();
    h.store = reloaded;
    h.hub = h.makeHub({ store: reloaded });
    expect(entries(t).find((x) => x.id === report.id).state).toBe('queued');
    h.marks.o.main = mark('ready');
    expect(await h.hub.waitMail(O, '%1', ac.signal)).toEqual({ messageId: report.id, text: reportWake(t, report) });
    const other = watch(h.hub.waitMail(O, '%2', ac.signal));
    await flush();
    expect(other.done).toBe(false);
    expect(await h.hub.ack(O, report.id)).toBe(true);
    await reloaded.whenIdle();
  });

  test('the starter\'s box removed: a kept report is dropped too', async () => {
    const { t, report } = await workerReports();
    workerEnds();
    lookGone();
    h.boxes = h.boxes.filter((b) => b.id !== 'o');
    await h.hub.boxRemoved('o');
    expect(entries(t).find((x) => x.id === report.id).state).toBe('dropped');
  });

  test('a throw while closing one of a worker\'s threads does not skip its others', async () => {
    const { t: first } = await deliverWorkerTask();
    const { t: second } = await deliverWorkerTask();
    workerEnds();
    h.look('b');
    h.clock += GONE;
    const logged = lookWithFailingNote('b', first);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain('disk full');
    expect(thread(first).state).toBe('open');
    expect(thread(second)).toMatchObject({ state: 'closed', reason: 'worker ended' });
    expect(liveNotes(second).map((x) => x.note)).toEqual(['agent-gone']);
  });
});

describe('a receiver whose subagent runs', () => {
  test('is not told on as silent; it is once its turn has really ended', async () => {
    const { t } = await deliverTask();
    h.marks.b.main = mark('working', 'delegated');
    h.look('b');
    h.clock += 10 * ENDED;
    h.look('b');
    expect(allNotes(t)).toEqual([]);
    expect(status(t)).toContain('billing/main is working');
    h.marks.b.main = mark('ready');
    h.look('b');
    h.clock += ENDED;
    h.look('b');
    expect(liveNotes(t).map((n) => n.note)).toEqual(['turn-ended']);
  });
});

describe('agentMailHub notes: a progress reply', () => {
  // billing/main says the work has started and ends its turn; a subagent goes on with it.
  async function started() {
    const { t, m } = await deliverTask();
    const { messageId } = await deliverBy(O, '%1', () => h.hub.reply(B, t, 'Started.', { progress: true }));
    h.marks.b.main = mark('working', 'delegated');
    h.look('b');
    return { t, m, messageId };
  }
  test('the lead reads that a report is still to come, and where the work stands', async () => {
    const { t, messageId } = await started();
    expect(entries(t).find((x) => x.id === messageId).progress).toBe(true);
    h.clock += 90_000;
    expect(status(t)).toBe('delivered 90 s ago, no report yet: billing/main is working');
    h.clock += 7_200_000; h.look('b');
    expect(allNotes(t)).toHaveLength(0);
  });
  test('a session that goes silent after it still earns the note, worded for it', async () => {
    const { t } = await started();
    h.marks.b.main = mark('ready');
    h.look('b'); h.clock += ENDED; h.look('b');
    expect(liveNotes(t).map((n) => n.note)).toEqual(['turn-ended']);
    expect((await h.hub.inbox(O)).text).toBe(noteText({ ...note(t, 'turn-ended', true), started: true }));
    expect(status(t)).toBe('delivered 60 s ago: billing/main ended its turn without a report');
  });
  test('so does one that is gone', async () => {
    const { t } = await started();
    delete h.marks.b.main; h.panes.b = [];
    h.look('b'); h.clock += GONE; h.look('b');
    expect(liveNotes(t).map((n) => n.note)).toEqual(['agent-gone']);
  });
  test('the operator reads the work, not the reply about it: while it runs, and once it went silent', async () => {
    const { t } = await started();
    const shown = () => h.hub.threadStatus(h.store.thread(t), 'operator');
    h.clock += 90_000;
    expect(shown()).toBe('delivered 90 s ago, no report yet: billing/main is working');
    h.marks.b.main = mark('ready');
    h.look('b'); h.clock += ENDED; h.look('b');
    expect(shown()).toBe('delivered 150 s ago: billing/main ended its turn without a report');
    await h.hub.inbox(O); // the note
    await deliverBy(O, '%1', () => h.hub.reply(B, t, 'Done.'));
    expect(shown()).toBe('billing/main reported back');
  });
  test('from the lead the word means nothing: it is an ordinary message', async () => {
    const { t } = await deliverTask();
    await h.hub.reply(O, t, 'and this', { progress: true });
    expect(entries(t).some((x) => x.progress)).toBe(false);
  });
});
