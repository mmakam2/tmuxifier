import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { noteText, renderInbox, wakeText } from '../src/server/agentMailText.js';
// (note texts are also pinned as literals below: a text compared only with its own function proves nothing about the words)
import { createMailHarness, O, B, mark, paneRow } from './helpers/agentMailHarness.js';

// A lead's message that expects no reply (`tmx reply --no-reply`; agentMailWatch.js, "A message that
// expects no reply"): what the hub keeps, what it notes and what each reader is told. `h.look(id)`
// is one applied read of a box.

const ENDED = 60_000;
const GONE = 120_000;
const H = 3_600_000;
const R = { boxId: 'b', session: 'review' };

let h; let ac;

beforeEach(async () => {
  h = await createMailHarness({ holdMs: 600_000 });
  ac = new AbortController();
});
afterEach(async () => {
  ac.abort();
  await h.cleanup();
});

const entries = (t) => h.store.thread(t).messages;
const allNotes = (t) => entries(t).filter((m) => m.kind === 'note');
const status = (t, viewer = 'starter') => h.hub.threadStatus(h.store.thread(t), viewer, h.boxes);
const phase = (t) => h.hub.threadPhase(h.store.thread(t));

// `post()` sends or replies; `to`'s waiter on `pane` takes the message and acks it, and the session
// then reads `after` (the turn the message started, or `ready` when that turn has ended).
async function deliverBy(to, pane, post, after = mark('working'), opts = {}) {
  h.marks[to.boxId][to.session] = mark('ready');
  const w = h.hub.waitMail(to, pane, ac.signal, opts);
  const out = await post();
  expect(out).toMatchObject({ ok: true });
  const got = await w;
  expect(await h.hub.ack(to, got.messageId)).toBe(true);
  h.marks[to.boxId][to.session] = after;
  return { out, got };
}
// O gives billing/main a task; billing/main takes it and is working on it.
async function deliverTask() {
  const { out } = await deliverBy(B, '%1', () => h.hub.send(O, 'billing', 'check the invoice totals'));
  return out.threadId;
}
// The task, then billing/main's report, which the lead has read.
async function reported() {
  const t = await deliverTask();
  expect(await h.hub.reply(B, t, 'the totals match')).toMatchObject({ ok: true });
  await h.hub.read(O, t);
  return t;
}
// Four reads of billing's box, a minute apart: more than any hold needs.
function looks(ms = ENDED) {
  h.look('b');
  for (let i = 0; i < 4; i++) { h.clock += ms; h.look('b'); }
}

describe('agentMailHub: a message that expects no reply', () => {
  test('the hub keeps the lead\'s word on the message, and only the lead\'s', async () => {
    const t = await reported();
    expect(await h.hub.reply(O, t, 'approved, nothing to report', { noReply: true })).toMatchObject({ ok: true });
    expect(entries(t).at(-1)).toMatchObject({ from: 'starter', body: 'approved, nothing to report', noReply: true });
    // the side that reports cannot say it: its lead is never expected to answer anyway
    expect(await h.hub.reply(B, t, 'noted', { noReply: true })).toMatchObject({ ok: true });
    expect(Object.hasOwn(entries(t).at(-1), 'noReply')).toBe(false);
    // and only `true` says it
    for (const v of [false, undefined, 'true', 1]) {
      expect(await h.hub.reply(O, t, 'and the taxes?', { noReply: v })).toMatchObject({ ok: true });
      expect(Object.hasOwn(entries(t).at(-1), 'noReply'), String(v)).toBe(false);
    }
  });

  test('the turn that ends on it earns no note', async () => {
    const t = await reported();
    await deliverBy(B, '%1', () => h.hub.reply(O, t, 'approved, nothing to report', { noReply: true }), mark('ready'));
    expect(entries(t).at(-1)).toMatchObject({ state: 'delivered', noReply: true });
    looks();
    expect(allNotes(t)).toHaveLength(0);
  });

  // What guessing it from the thread gave up, and the mark does not.
  test('without the mark the same exchange earns the note: a next task taken and dropped is told on', async () => {
    const t = await reported();
    await deliverBy(B, '%1', () => h.hub.reply(O, t, 'now the taxes, please'), mark('ready'));
    looks();
    expect(allNotes(t).map((n) => n.note)).toEqual(['turn-ended']);
    expect((await h.hub.inbox(O)).text).toBe(noteText({ note: 'turn-ended', who: 'billing/main', threadId: t, delivered: true, worker: false }));
  });

  // The watch falls back to the task. The note about it must not say "your last message": that is
  // the one that expected nothing, and a lead reading it so would drop the task as a false alarm.
  test('it hides nothing: a task nobody answered before it is still told on, and the note names the task, not the lead\'s last message', async () => {
    const t = await deliverTask();
    await deliverBy(B, '%1', () => h.hub.reply(O, t, 'the branch is release-4, by the way', { noReply: true }), mark('ready'));
    h.marks.o.main = mark('ready');
    const wake = h.hub.waitMail(O, '%1', ac.signal);
    looks();
    expect(allNotes(t).map((n) => n.note)).toEqual(['turn-ended']);
    const [n] = allNotes(t);
    const first = `Note from Tmuxifier, thread ${t}: the agent in billing/main ended its turn without replying to the last message of yours that expected a reply (the one you sent after it expected none).`;
    const got = await wake;
    expect(got.text.split('\n')[0]).toBe(`[tmuxifier-mail ${n.id}] ${first}`);
    expect(got.text).not.toContain('your last message');
    // unconfirmed, it is offered again, and `tmx inbox` prints the same words
    const again = (await h.hub.inbox(O)).text;
    expect(again.split('\n')[0]).toBe(first);
    expect(again).toBe(got.text.replace(`[tmuxifier-mail ${n.id}] `, ''));
  });

  test('with no such message in between, a note still says "your last message"', async () => {
    const t = await deliverTask();
    h.marks.b.main = mark('ready');
    looks();
    expect((await h.hub.inbox(O)).text.split('\n')[0]).toBe(`Note from Tmuxifier, thread ${t}: the agent in billing/main ended its turn without replying to your last message.`);
  });

  // One still on its way has not been passed over: it is the message the note is about.
  test('a note about one still on its way calls it the lead\'s last message', async () => {
    const t = await reported();
    expect(await h.hub.reply(O, t, 'approved: deploy, nothing to report', { noReply: true })).toMatchObject({ ok: true });
    h.marks.b = {};
    h.panes.b = [paneRow('main', '%1', 'bash')];
    looks(GONE);
    expect((await h.hub.inbox(O)).text.split('\n')[0]).toBe(`Note from Tmuxifier, thread ${t}: the agent in billing/main is no longer running. Your last message has not been delivered and waits for an agent in that session.`);
  });

  test('an agent that stops with a task unanswered behind it: the note names the task too', async () => {
    const t = await deliverTask();
    await deliverBy(B, '%1', () => h.hub.reply(O, t, 'the branch is release-4, by the way', { noReply: true }));
    h.marks.b = {};
    h.panes.b = [paneRow('main', '%1', 'bash')];
    looks(GONE);
    expect(allNotes(t).map((n) => n.note)).toEqual(['agent-gone']);
    expect((await h.hub.inbox(O)).text.split('\n')[0]).toBe(`Note from Tmuxifier, thread ${t}: the agent in billing/main is no longer running. The last message of yours that expected a reply was delivered before it stopped.`);
  });

  // "said it had started" is read from the task, across the message that expects nothing: in the
  // thread view, in `tmx inbox`, and in the wake (which until 2026-12-29 never said it).
  test('after a progress reply the note says the agent had started, to a woken lead as in the inbox and the thread view', async () => {
    const t = await deliverTask();
    expect(await h.hub.reply(B, t, 'started', { progress: true })).toMatchObject({ ok: true });
    await h.hub.read(O, t);
    await deliverBy(B, '%1', () => h.hub.reply(O, t, 'the branch is release-4, by the way', { noReply: true }), mark('ready'));
    h.marks.o.main = mark('ready');
    const wake = h.hub.waitMail(O, '%1', ac.signal);
    looks();
    expect(allNotes(t).map((n) => n.note)).toEqual(['turn-ended']);
    const [n] = allNotes(t);
    const first = `Note from Tmuxifier, thread ${t}: the agent in billing/main said it had started, then ended its turn without a report.`;
    expect((await wake).text.split('\n')[0]).toBe(`[tmuxifier-mail ${n.id}] ${first}`);
    expect((await h.hub.inbox(O)).text.split('\n')[0]).toBe(first);
    expect((await h.hub.read(O, t)).text).toContain('billing/main said it had started, then ended its turn without a report');
    expect(entries(t).at(-1)).toMatchObject({ kind: 'note', state: 'delivered' });
  });

  // The answer `tmx reply --no-reply` prints is about the message just sent. An agent that waits
  // on the thread with `tmx wait` takes it at once.
  test('sent to an agent that takes it at once, the lead reads "delivered, no reply expected", never "no reply yet"', async () => {
    const t = await reported();
    h.marks.b.main = mark('working');
    const taking = () => h.hub.waitReplies(B, [t], 540_000, ac.signal);
    let waited = taking();
    expect((await h.hub.reply(O, t, 'now the taxes, please')).text).toBe(`Sent. Thread ${t}. delivered 0 s ago, no reply yet: billing/main is working`);
    expect((await waited).got).toBe(true);
    waited = taking();
    expect((await h.hub.reply(O, t, 'approved, nothing to report', { noReply: true })).text).toBe(`Sent. Thread ${t}. delivered, no reply expected`);
    expect((await waited).text).toContain('That agent expects no reply to this message.');
    expect(entries(t).at(-1)).toMatchObject({ state: 'delivered', noReply: true });
  });
  test('sent to an agent that is busy, it reads as queued like any message', async () => {
    const t = await reported();
    h.marks.b.main = mark('working');
    expect((await h.hub.reply(O, t, 'approved, nothing to report', { noReply: true })).text).toBe(`Sent. Thread ${t}. queued: billing/main is working`);
  });

  test('on its way to a session that runs no agent it is still told on: a go-ahead that never arrived', async () => {
    const t = await reported();
    expect(await h.hub.reply(O, t, 'approved: deploy, nothing to report', { noReply: true })).toMatchObject({ ok: true });
    h.marks.b = {};
    h.panes.b = [paneRow('main', '%1', 'bash')];
    looks(GONE);
    expect(allNotes(t).map((n) => n.note)).toEqual(['agent-gone']);
    expect((await h.hub.inbox(O)).text).toBe(noteText({ note: 'agent-gone', who: 'billing/main', threadId: t, delivered: false, worker: false }));
  });

  test('once taken, an agent that later stops is not told on: nobody waits on it', async () => {
    const t = await reported();
    await deliverBy(B, '%1', () => h.hub.reply(O, t, 'approved, nothing to report', { noReply: true }), mark('ready'));
    h.marks.b = {};
    h.panes.b = [paneRow('main', '%1', 'bash')];
    looks(GONE);
    expect(allNotes(t)).toHaveLength(0);
  });

  test('the lead and the operator read the thread as it stood before it; the agent that got it reads it as the last word', async () => {
    const t = await reported();
    expect(status(t)).toBe('nothing new since the last reply');
    expect(status(t, 'operator')).toBe('billing/main reported back');
    const reportedAt = phase(t).reportedAt;
    expect(reportedAt).toBeTypeOf('number');
    // on its way it is the newest thing: where it stands is what the lead reads
    expect(await h.hub.reply(O, t, 'approved, nothing to report', { noReply: true })).toMatchObject({ ok: true });
    h.marks.b.main = mark('working');
    expect(status(t)).toBe('queued: billing/main is working');
    expect(phase(t)).toEqual({ phase: 'active', reportedAt: null });
    // taken: nothing is owed on it
    const w = h.hub.waitMail(B, '%1', ac.signal);
    h.marks.b.main = mark('ready');
    h.look('b');
    expect(await h.hub.ack(B, (await w).messageId)).toBe(true);
    expect(status(t)).toBe('nothing new since the last reply');
    expect(status(t, 'operator')).toBe('billing/main reported back');
    expect(status(t, 'peer')).toBe('nothing new since the last reply');
    expect(phase(t)).toEqual({ phase: 'active', reportedAt });
    h.clock += 2 * H;
    expect(phase(t)).toEqual({ phase: 'finished', reportedAt });
  });

  test('with a task still open behind it, the lead\'s line is about the task', async () => {
    const t = await deliverTask();
    await deliverBy(B, '%1', () => h.hub.reply(O, t, 'the branch is release-4, by the way', { noReply: true }));
    h.clock += 5000;
    expect(status(t)).toBe('delivered 5 s ago, no reply yet: billing/main is working');
    expect(status(t, 'operator')).toBe('delivered 5 s ago, no reply yet: billing/main is working');
  });

  test('the agent that receives it is told that no reply is expected, woken or reading its inbox', async () => {
    const t = await reported();
    const { got } = await deliverBy(B, '%1', () => h.hub.reply(O, t, 'approved, nothing to report', { noReply: true }), mark('ready'), { delegates: true });
    const item = { messageId: got.messageId, threadId: t, from: 'orders/main', body: 'approved, nothing to report', kind: 'reply', role: 'peer', noReply: true };
    expect(got.text).toBe(wakeText(item));
    expect(got.text).toContain('That agent expects no reply to this message.');
    // the inbox words one that waits the same way
    expect(await h.hub.reply(O, t, 'and hold the deploy until I write again', { noReply: true })).toMatchObject({ ok: true });
    const waiting = entries(t).at(-1);
    expect((await h.hub.inbox(B, { delegates: true })).text).toBe(renderInbox([{ ...item, messageId: waiting.id, body: waiting.body }]));
    // tmx read marks both
    expect((await h.hub.read(B, t)).text.match(/delivered \(no reply expected\)/g)).toHaveLength(2);
  });

  test('a lead is told of the option only when its tmx said it knows it', async () => {
    const t = await deliverTask();
    const USE = `tmx reply --no-reply ${t} "<your answer>"`;
    // woken by a waiter that knows it
    const { got } = await deliverBy(O, '%1', () => h.hub.reply(B, t, 'the totals match'), mark('working'), { knowsNoReply: true });
    expect(got.text).toContain(USE);
    // a waiter that does not say so, and an inbox either way
    const older = await deliverBy(O, '%1', () => h.hub.reply(B, t, 'and the taxes too'), mark('working'));
    expect(older.got.text).not.toContain('--no-reply');
    expect(await h.hub.reply(B, t, 'one more thing')).toMatchObject({ ok: true });
    expect((await h.hub.inbox(O)).text).not.toContain('--no-reply');
    expect(await h.hub.reply(B, t, 'and another')).toMatchObject({ ok: true });
    expect((await h.hub.inbox(O, { knowsNoReply: true })).text).toContain(USE);
  });

  // billing/main is given work by orders/main and hands part of it to billing/review: a middle agent.
  async function middle() {
    await h.setPolicy('b', { send: true, sendTo: [], receive: true, receiveFrom: ['o'] });
    h.marks.b.review = mark('working');
    const t = await deliverTask();
    const { out } = await deliverBy(R, '%2', () => h.hub.send(B, './review', 'part of it'));
    expect(await h.hub.reply(R, out.threadId, 'done')).toMatchObject({ ok: true });
    await h.hub.read(B, out.threadId);
    return { t, sub: out.threadId };
  }

  test('a lead whose last word is taken is not waiting on that agent: its own silence is told on', async () => {
    const { t, sub } = await middle();
    await deliverBy(R, '%2', () => h.hub.reply(B, sub, 'thanks, that settles it', { noReply: true }), mark('ready'));
    h.marks.b.main = mark('ready');
    looks();
    expect(allNotes(t).map((n) => n.note)).toEqual(['turn-ended']);
    expect(allNotes(sub)).toHaveLength(0);
  });

  test('while that last word is still on its way, the lead still counts as waiting', async () => {
    const { t, sub } = await middle();
    expect(await h.hub.reply(B, sub, 'thanks, that settles it', { noReply: true })).toMatchObject({ ok: true });
    expect(entries(sub).at(-1)).toMatchObject({ state: 'queued', noReply: true });
    h.marks.b.main = mark('ready');
    looks();
    expect(allNotes(t)).toHaveLength(0);
    expect(status(t)).toBe(`delivered ${4 * ENDED / 1000} s ago, no reply yet: billing/main is waiting for another agent`);
  });
});
