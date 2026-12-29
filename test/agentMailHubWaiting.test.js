import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { waitingText, wakeText } from '../src/server/agentMailText.js';
import { WAITING_AFTER_MS, WAITING_AGAIN_MS } from '../src/server/agentMailHub.js';
import { createAgentMailStore } from '../src/server/agentMailStore.js';
import { createMailHarness, O, B, mark, paneMark } from './helpers/agentMailHarness.js';

// "Mail is waiting" (agentMailHub.js header): a pane in the middle of a turn asks, through its
// PostToolUse hook, whether mail is queued for its session, and is told so: once, and again only
// when it still waits 10 minutes later. The message itself is never shown and stays queued. In these tests orders/main (O) is a lead that
// keeps working on pane %1 while billing/main (B) reports.

let h; let ac;

beforeEach(async () => {
  h = await createMailHarness({ holdMs: 600_000 });
  ac = new AbortController();
  h.paneMarks.o = { '%1': paneMark('main', 'working') };
});
afterEach(async () => {
  ac.abort();
  await h.cleanup();
});

const entries = (t) => h.store.thread(t).messages;
const NONE = { waiting: false };

// O gives B a task, B takes it by its waiter and acks: the thread exists and B is working.
async function task() {
  h.marks.b.main = mark('ready');
  const w = h.hub.waitMail(B, '%1', ac.signal);
  const out = await h.hub.send(O, 'billing', 'check the invoice totals');
  expect(await h.hub.ack(B, (await w).messageId)).toBe(true);
  h.marks.b.main = mark('working');
  return out.threadId;
}
// B reports on `t`; the lead is working, so the report stays queued.
async function report(t, body = 'the totals match') {
  expect(await h.hub.reply(B, t, body)).toMatchObject({ ok: true });
  const m = entries(t).at(-1);
  expect(m.state).toBe('queued');
  return m;
}

describe('agentMailHub: mail is waiting', () => {
  test('a working lead is told that a report waits; the report stays queued and is not shown', async () => {
    const t = await task();
    const m = await report(t, 'SECRET-BODY the totals match');
    h.clock += WAITING_AFTER_MS;
    const got = await h.hub.waiting(O, '%1');
    expect(got).toEqual({ waiting: true, text: waitingText([{ from: 'billing/main', threadId: t, kind: 'reply', role: 'starter' }]) });
    expect(got.text).not.toContain('SECRET-BODY');
    expect(entries(t).at(-1)).toMatchObject({ id: m.id, state: 'queued', toldAt: h.clock });
    // asked again a moment later: nothing
    h.clock += 1000;
    expect(await h.hub.waiting(O, '%1')).toEqual(NONE);
    expect(entries(t).at(-1).state).toBe('queued');
  });

  // The line may never have arrived (a stalled forward, a hook Claude Code ended), and a turn can
  // run for an hour: what still waits is told on again, 10 minutes after the last time.
  test('a message that still waits 10 minutes after it was told on is told on again, and not before', async () => {
    const t = await task();
    await report(t);
    h.clock += WAITING_AFTER_MS;
    const first = await h.hub.waiting(O, '%1');
    const toldAt = h.clock;
    h.clock += WAITING_AGAIN_MS - 1;
    expect(await h.hub.waiting(O, '%1')).toEqual(NONE);
    expect(entries(t).at(-1).toldAt).toBe(toldAt);
    h.clock += 1;
    expect(await h.hub.waiting(O, '%1')).toEqual(first);
    expect(entries(t).at(-1)).toMatchObject({ state: 'queued', toldAt: h.clock });
    // a newer message is told on at its own time, without the older one riding along
    await report(t, 'a correction');
    h.clock += WAITING_AFTER_MS;
    expect((await h.hub.waiting(O, '%1')).text).toBe(waitingText([{ from: 'billing/main', threadId: t, kind: 'reply', role: 'starter' }]));
  });

  test('several threads are listed oldest waiting message first, each with its count', async () => {
    const t1 = await task();
    const t2 = await task();
    await report(t2, 'second thread, first report');
    h.clock += 1000;
    await report(t1, 'first thread, first report');
    h.clock += 1000;
    await report(t2, 'second thread, second report');
    h.clock += WAITING_AFTER_MS;
    const got = await h.hub.waiting(O, '%1');
    const R = (threadId) => ({ from: 'billing/main', threadId, kind: 'reply', role: 'starter' });
    expect(got.text).toBe(waitingText([R(t2), R(t1), R(t2)]));
    expect(got.text.split('\n').slice(1, -1)).toEqual([
      `  2 replies from the agent in billing/main, thread ${t2}`,
      `  1 reply from the agent in billing/main, thread ${t1}`,
    ]);
  });

  test('the order is the age of what is told on now, not the order the threads first got mail', async () => {
    const t1 = await task();
    const t2 = await task();
    await report(t1, 'told on first, alone');
    h.clock += WAITING_AFTER_MS;
    expect(await h.hub.waiting(O, '%1')).toMatchObject({ waiting: true });
    await report(t2, 'the older of the two that wait now');
    h.clock += 1000;
    await report(t1, 'the newer');
    h.clock += WAITING_AFTER_MS;
    expect((await h.hub.waiting(O, '%1')).text.split('\n').slice(1, -1)).toEqual([
      `  1 reply from the agent in billing/main, thread ${t2}`,
      `  1 reply from the agent in billing/main, thread ${t1}`,
    ]);
  });

  test('a turn that ends while the answer is being worked out is told nothing, and nothing is marked', async () => {
    const t = await task();
    await report(t);
    h.clock += WAITING_AFTER_MS;
    // The hub reads the box list before it decides; the pane's turn ends during that read.
    h.hub = h.makeHub({ listBoxes: async () => { h.paneMarks.o = { '%1': paneMark('main', 'ready') }; return h.boxes.map((b) => ({ ...b })); } });
    expect(await h.hub.waiting(O, '%1')).toEqual(NONE);
    expect(entries(t).at(-1).toldAt).toBeUndefined();
  });

  test('nothing is said about mail queued for less than 30 s: a turn about to end takes it the usual way', async () => {
    const t = await task();
    await report(t);
    h.clock += WAITING_AFTER_MS - 1;
    expect(await h.hub.waiting(O, '%1')).toEqual(NONE);
    expect(entries(t).at(-1).toldAt).toBeUndefined();
    h.clock += 1;
    expect(await h.hub.waiting(O, '%1')).toMatchObject({ waiting: true });
  });

  test('a later message is told on alone, each when it has waited its own 30 s', async () => {
    const t = await task();
    await report(t, 'one');
    h.clock += WAITING_AFTER_MS;
    expect(await h.hub.waiting(O, '%1')).toMatchObject({ waiting: true });
    await report(t, 'two');
    h.clock += 1000;
    await report(t, 'three');
    h.clock += WAITING_AFTER_MS - 1000;
    // `three` is 1 s short: only `two` is due
    expect((await h.hub.waiting(O, '%1')).text).toBe(waitingText([{ from: 'billing/main', threadId: t, kind: 'reply', role: 'starter' }]));
    h.clock += 1000;
    expect((await h.hub.waiting(O, '%1')).text).toBe(waitingText([{ from: 'billing/main', threadId: t, kind: 'reply', role: 'starter' }]));
    expect(await h.hub.waiting(O, '%1')).toEqual(NONE);
    expect(entries(t).filter((m) => m.from === 'peer').every((m) => m.state === 'queued' && typeof m.toldAt === 'number')).toBe(true);
  });

  test('the turn ends: the waiter is handed what was told on, in its usual words', async () => {
    const t = await task();
    const m = await report(t);
    h.clock += WAITING_AFTER_MS;
    await h.hub.waiting(O, '%1');
    h.paneMarks.o = { '%1': paneMark('main', 'ready') };
    const got = await h.hub.waitMail(O, '%1', ac.signal);
    expect(got).toEqual({ messageId: m.id, text: wakeText({ messageId: m.id, threadId: t, from: 'billing/main', body: 'the totals match', kind: 'reply', role: 'starter' }) });
  });

  test('the agent that reads its inbox after being told has the message; nothing is told on afterwards', async () => {
    const t = await task();
    await report(t);
    h.clock += WAITING_AFTER_MS;
    await h.hub.waiting(O, '%1');
    expect((await h.hub.inbox(O)).text).toContain('the totals match');
    expect(entries(t).at(-1).state).toBe('delivered');
    await report(t, 'a correction');
    expect(await h.hub.waiting(O, '%1')).toEqual(NONE); // too young
    h.clock += WAITING_AFTER_MS;
    expect(await h.hub.waiting(O, '%1')).toMatchObject({ waiting: true });
  });

  test('a pane that can take mail is told nothing: its waiter is handed the message', async () => {
    const t = await task();
    await report(t);
    h.clock += WAITING_AFTER_MS;
    for (const m of [paneMark('main', 'ready'), paneMark('main', 'working', 'delegated')]) {
      h.paneMarks.o = { '%1': m };
      expect(await h.hub.waiting(O, '%1')).toEqual(NONE);
    }
    expect(entries(t).at(-1).toldAt).toBeUndefined();
  });

  test('only the pane whose own marker names the session is told', async () => {
    const t = await task();
    await report(t);
    h.clock += WAITING_AFTER_MS;
    expect(await h.hub.waiting(O, '%2')).toEqual(NONE); // no marker
    h.paneMarks.o = { '%1': paneMark('other', 'working') };
    expect(await h.hub.waiting(O, '%1')).toEqual(NONE); // another session's pane
    delete h.paneMarks.o;
    delete h.marks.o;
    expect(await h.hub.waiting(O, '%1')).toEqual(NONE); // unreachable
    expect(entries(t).at(-1).toldAt).toBeUndefined();
  });

  test('a blocked pane is told too: a subagent\'s dialog is open while the main agent still calls tools', async () => {
    const t = await task();
    await report(t);
    h.clock += WAITING_AFTER_MS;
    h.paneMarks.o = { '%1': paneMark('main', 'blocked', 'permission') };
    expect(await h.hub.waiting(O, '%1')).toMatchObject({ waiting: true });
    expect(entries(t).at(-1).toldAt).toBe(h.clock);
  });

  test('a malformed caller or pane is told nothing', async () => {
    const t = await task();
    await report(t);
    h.clock += WAITING_AFTER_MS;
    for (const [caller, pane] of [[null, '%1'], [{ boxId: 'o', session: 'bad:name' }, '%1'], [O, 'x'], [O, undefined], [O, '%1; rm']]) {
      expect(await h.hub.waiting(caller, pane)).toEqual(NONE);
    }
    expect(entries(t).at(-1).toldAt).toBeUndefined();
  });

  test('a worker in a turn is told of its lead\'s follow-up, by its side of the thread', async () => {
    const t = await task();
    h.paneMarks.b = { '%1': paneMark('main', 'working') };
    expect(await h.hub.reply(O, t, 'stop: do not change the totals')).toMatchObject({ ok: true });
    h.clock += WAITING_AFTER_MS;
    expect((await h.hub.waiting(B, '%1')).text).toBe(waitingText([{ from: 'orders/main', threadId: t, kind: 'reply', role: 'peer' }]));
  });

  test('a message handed to another pane and not yet confirmed is not told on', async () => {
    const t = await task();
    h.paneMarks.o = { '%1': paneMark('main', 'working'), '%2': paneMark('main', 'ready') };
    const w = h.hub.waitMail(O, '%2', ac.signal);
    expect(await h.hub.reply(B, t, 'the totals match')).toMatchObject({ ok: true });
    await w;
    expect(entries(t).at(-1).state).toBe('handed');
    h.clock += WAITING_AFTER_MS;
    expect(await h.hub.waiting(O, '%1')).toEqual(NONE);
  });

  test('a thread whose permission is gone is closed, as at a hand-off, and nothing is told', async () => {
    const t = await task();
    await report(t);
    h.clock += WAITING_AFTER_MS;
    await h.setPolicy('o', { send: false, sendTo: ['b'] });
    expect(await h.hub.waiting(O, '%1')).toEqual(NONE);
    expect(h.store.thread(t).state).toBe('closed');
  });

  test('a status note waiting for a lead is told on as Tmuxifier\'s own', async () => {
    const t = await task();
    // B ends its turn without answering: the note is queued for the working lead
    h.marks.b.main = mark('ready');
    h.look('b');
    h.clock += 60_000;
    h.look('b');
    expect(entries(t).at(-1)).toMatchObject({ kind: 'note', state: 'queued' });
    h.clock += WAITING_AFTER_MS;
    expect((await h.hub.waiting(O, '%1')).text).toBe(waitingText([{ from: 'billing/main', threadId: t, kind: 'note', role: 'starter' }]));
  });

  test('across a restart the time is kept with the message: not told on again before its 10 minutes', async () => {
    const t = await task();
    await report(t);
    h.clock += WAITING_AFTER_MS;
    await h.hub.waiting(O, '%1');
    await h.store.whenIdle();
    const reloaded = createAgentMailStore({ dataDir: h.dir, now: () => h.clock });
    await reloaded.load();
    h.store = reloaded;
    h.hub = h.makeHub({ store: reloaded });
    expect(entries(t).at(-1)).toMatchObject({ state: 'queued', toldAt: h.clock });
    h.clock += WAITING_AGAIN_MS - 1;
    expect(await h.hub.waiting(O, '%1')).toEqual(NONE);
    h.clock += 1;
    expect(await h.hub.waiting(O, '%1')).toMatchObject({ waiting: true });
  });
});
