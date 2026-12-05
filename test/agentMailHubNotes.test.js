import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { noteWake, noteText, noteLine, renderInbox, wakeText } from '../src/server/agentMailText.js';
import { createAgentMailStore } from '../src/server/agentMailStore.js';
import { createMailHarness, O, B, mark, paneRow } from './helpers/agentMailHarness.js';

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
