import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, expect } from 'vitest';
import {
  nameOf, participant, pairLine, statusLine, threadRow, messageRow, refusalRow, policyChanged, relAge, mailEnabledFrom,
  NO_MIRROR, mirrorOnAdd, mirrorOnRemove, mirrorToSend, addableBoxes,
  threadHead, operatorStatus, MAIL_NO_THREADS, MAIL_NO_REFUSALS, messagesLoadError, stopFailedLine,
  fmtSize, usageLine, fileStatus, fileRow, messageFiles, fileHref, MAIL_NO_FILES, noteLine, groupThreads,
} from '../src/web/agentMailView.ts';
import { mailFileHref } from '../src/web/agentMail.ts';
import { STATUS_KINDS, statusPhrase, fmtSize as serverFmtSize, noteLine as serverNoteLine } from '../src/server/agentMailText.js';
import { NOTE_KINDS, createAgentMailStore } from '../src/server/agentMailStore.js';

const boxes = [
  { id: 'o', label: 'orders' },
  { id: 'b', label: 'billing' },
  { id: 's', label: 'search' },
];

test('pairLine says what is missing in the operator words', () => {
  expect(pairLine({ boxId: 's', send: { ok: false, code: 'receive-off' }, receive: null }, boxes, 'orders')).toBe("search   send: waiting, search's receive switch is off");
  expect(pairLine({ boxId: 'b', send: { ok: true }, receive: { ok: true } }, boxes, 'orders')).toBe('billing   send ✓   receive ✓');
});

test('every policy code has a pair wording, in both directions', () => {
  const send = (code) => pairLine({ boxId: 's', send: { ok: false, code }, receive: null }, boxes, 'orders');
  const recv = (code) => pairLine({ boxId: 's', send: null, receive: { ok: false, code } }, boxes, 'orders');
  // orders → search: the sender is this box, the receiver is search.
  expect(send('send-off')).toBe("search   send: waiting, orders's send switch is off");
  expect(send('not-in-send-list')).toBe("search   send: waiting, orders's send list does not include search");
  expect(send('receive-off')).toBe("search   send: waiting, search's receive switch is off");
  expect(send('not-in-receive-list')).toBe("search   send: waiting, search's receive list does not include orders");
  // search → orders: the roles swap.
  expect(recv('send-off')).toBe("search   receive: waiting, search's send switch is off");
  expect(recv('not-in-send-list')).toBe("search   receive: waiting, search's send list does not include orders");
  expect(recv('receive-off')).toBe("search   receive: waiting, orders's receive switch is off");
  expect(recv('not-in-receive-list')).toBe("search   receive: waiting, orders's receive list does not include search");
  // A code this bundle does not know (a newer server) still reads as waiting.
  expect(send('something-new')).toBe('search   send: waiting');
  // Both directions on one line, the send half first.
  expect(pairLine({ boxId: 'b', send: { ok: true }, receive: { ok: false, code: 'send-off' } }, boxes, 'orders'))
    .toBe("billing   send ✓   receive: waiting, billing's send switch is off");
  // A pair naming a box that has since gone.
  expect(pairLine({ boxId: 'gone', send: { ok: true }, receive: null }, boxes, 'orders')).toBe('removed box   send ✓');
});

test('statusLine covers off, down, error, up with and without tools, and 0, 1 and several listeners', () => {
  expect(statusLine({ state: 'off', installed: null, listening: 0 })).toBe('Messaging is off');
  expect(statusLine({ state: 'down', installed: null, listening: 0 })).toBe('Socket not connected: box unreachable');
  for (const error of ['socket path too long', 'bad home', 'forward failed', 'not verified']) {
    expect(statusLine({ state: 'error', installed: null, listening: 0, error })).toBe(`Socket not connected: ${error}`);
  }
  expect(statusLine({ state: 'error', installed: true, listening: 0 })).toBe('Socket not connected');
  // A box whose ssh master already carries another box's forward (agentMailForward.js) names it.
  expect(statusLine({ state: 'error', installed: null, listening: 0, error: 'shares a connection with orders' }))
    .toBe('Socket not connected: shares a connection with orders');
  // The fail-closed readings when a box's ssh connection cannot be resolved (agentMailForward.js).
  expect(statusLine({ state: 'error', installed: null, listening: 0, error: 'connection not resolved' }))
    .toBe('Socket not connected: connection not resolved');
  // A box that waits names the boxes it waits for: one, two, then the first two and a count.
  for (const error of [
    "waiting for billing's connection to resolve",
    "waiting for billing and search's connections to resolve",
    "waiting for billing, search and 2 more's connections to resolve",
  ]) {
    expect(statusLine({ state: 'error', installed: null, listening: 0, error })).toBe(`Socket not connected: ${error}`);
  }
  expect(statusLine({ state: 'up', installed: false, listening: 0 })).toBe('Tools not installed: run setup on this box');
  expect(statusLine({ state: 'up', installed: true, listening: 0 })).toBe('Tools installed · socket connected · no sessions listening');
  expect(statusLine({ state: 'up', installed: true, listening: 1 })).toBe('Tools installed · socket connected · 1 session listening');
  expect(statusLine({ state: 'up', installed: true, listening: 2 })).toBe('Tools installed · socket connected · 2 sessions listening');
  expect(statusLine({ state: 'up', installed: null, listening: 3 })).toBe('Socket connected · 3 sessions listening');
  expect(statusLine({ state: 'warming', installed: null, listening: 0 })).toBe('Messaging status unknown');
});

const thread = (over = {}) => ({
  id: 't-abc23456',
  starter: { boxId: 'o', session: 'main' },
  peer: { boxId: 'b', session: 'main' },
  state: 'open', reason: null, createdAt: 1_000_000, activeAt: 1_000_000, count: 4, dropped: 0,
  status: 'queued: billing/main is working',
  ...over,
});

test('threadRow: title "orders/main → billing/main", message count, relative time, closed reason in operator words ("closed by you")', () => {
  const now = 1_000_000 + 2 * 60_000;
  expect(threadRow(thread(), boxes, now)).toEqual({
    title: 'orders/main → billing/main',
    meta: '4 messages · 2 min ago',
    state: 'open',
    status: 'waiting: billing/main is working', // the server's 'queued: …', in operator words
  });
  expect(threadRow(thread({ count: 1 }), boxes, now).meta).toBe('1 message · 2 min ago');
  expect(threadRow(thread({ count: 3, dropped: 5 }), boxes, now).meta).toBe('3 messages, 5 older dropped · 2 min ago');
  expect(threadRow(thread({ state: 'closed', reason: 'operator', status: 'closed by the operator' }), boxes, now))
    .toMatchObject({ state: 'closed by you', status: 'closed by the operator' });
  expect(threadRow(thread({ state: 'closed', reason: 'permission withdrawn' }), boxes, now).state).toBe('closed: permission withdrawn');
  expect(threadRow(thread({ state: 'closed', reason: 'box removed' }), boxes, now).state).toBe('closed: box removed');
  expect(threadRow(thread({ state: 'closed', reason: 'storage limit', status: 'closed: storage limit' }), boxes, now))
    .toMatchObject({ state: 'closed: storage limit', status: 'closed: storage limit' });
  expect(threadRow(thread({ state: 'closed', reason: 'worker did not start', status: 'closed: the new agent did not start; tell your operator' }), boxes, now))
    .toMatchObject({ state: 'closed: the new agent did not start', status: 'closed: the new agent did not start; tell your operator' });
  // A worker thread Tmuxifier closed: the worker was closed for idleness, or ended by itself.
  expect(threadRow(thread({ state: 'closed', reason: 'worker closed', status: 'closed: the worker was closed after sitting idle' }), boxes, now))
    .toMatchObject({ state: 'closed: the worker was closed after sitting idle', status: 'closed: the worker was closed after sitting idle' });
  expect(threadRow(thread({ state: 'closed', reason: 'worker ended', status: 'closed: the worker has ended' }), boxes, now))
    .toMatchObject({ state: 'closed: the worker has ended', status: 'closed: the worker has ended' });
  expect(threadRow(thread({ state: 'closed', reason: null }), boxes, now).state).toBe('closed');
  // A reason this bundle does not know (a newer server) still reads as closed.
  expect(threadRow(thread({ state: 'closed', reason: 'something new' }), boxes, now).state).toBe('closed');
});

test('threadRow: a report carries its age, also one from the future', () => {
  const now = 10_000_000;
  const row = (reportedAt) => threadRow(thread({ status: 'billing/main reported back', phase: 'active', reportedAt }), boxes, now).status;
  expect(row(now - 720_000)).toBe('billing/main reported back 12 min ago');
  expect(row(now + 60_000)).toBe('billing/main reported back just now');
  expect(threadRow(thread({ phase: 'active', reportedAt: null }), boxes, now).status).toBe('waiting: billing/main is working');
});

test('groupThreads: in progress first, each in the given order with its count, an empty group left out', () => {
  const t = (id, phase) => thread({ id, phase, reportedAt: null });
  const view = (list) => groupThreads(list).map((g) => [g.key, g.heading, g.threads.map((x) => x.id)]);
  expect(view([t('a', 'finished'), t('b', 'active'), t('c', 'finished')])).toEqual([
    ['active', 'In progress (1)', ['b']],
    ['finished', 'Finished (2)', ['a', 'c']],
  ]);
  expect(view([t('a', 'finished')])).toEqual([['finished', 'Finished (1)', ['a']]]);
  expect(view([])).toEqual([]);
});

test('relAge buckets: just now, minutes, hours, days; a clock ahead of now reads just now', () => {
  expect(relAge(0, 59_000)).toBe('just now');
  expect(relAge(0, 60_000)).toBe('1 min ago');
  expect(relAge(0, 3600_000)).toBe('1 h ago');
  expect(relAge(0, 2 * 86400_000)).toBe('2 d ago');
  expect(relAge(10_000, 0)).toBe('just now');
});

test('a participant whose box was removed reads "removed box/main"', () => {
  expect(nameOf('b', boxes)).toBe('billing');
  expect(nameOf('gone', boxes)).toBe('removed box');
  expect(participant({ boxId: 'gone', session: 'main' }, boxes)).toBe('removed box/main');
  expect(threadRow(thread({ peer: { boxId: 'gone', session: 'main' } }), boxes, 1_000_000).title).toBe('orders/main → removed box/main');
});

test('messageRow: sender, delivery state in words ("waiting", "handed over", "delivered", "dropped"), body untouched', () => {
  const t = { ...thread(), v: 1, messages: [] };
  const at = new Date(2026, 10, 14, 9, 5).getTime();
  const body = '<b>not markup</b>\n  indented second line\thttps://example.com/x';
  expect(messageRow({ id: 'm-a', kind: 'task', from: 'starter', body, at, state: 'queued' }, t, boxes))
    .toEqual({ who: 'orders/main', when: '2026-11-14 09:05', state: 'waiting', body });
  expect(messageRow({ id: 'm-b', kind: 'reply', from: 'peer', body: 'ok', at, state: 'handed', handedAt: at, handedPane: '%3' }, t, boxes))
    .toEqual({ who: 'billing/main', when: '2026-11-14 09:05', state: 'handed over', body: 'ok' });
  expect(messageRow({ id: 'm-c', kind: 'reply', from: 'peer', body: 'ok', at, state: 'delivered', deliveredAt: at }, t, boxes).state).toBe('delivered');
  expect(messageRow({ id: 'm-d', kind: 'reply', from: 'peer', body: 'ok', at, state: 'dropped' }, t, boxes).state).toBe('dropped');
  // A state this bundle does not know (a newer server) passes through as it is.
  expect(messageRow({ id: 'm-e', kind: 'reply', from: 'peer', body: 'ok', at, state: 'parked' }, t, boxes).state).toBe('parked');
  // The sender of a removed box still reads as a participant.
  expect(messageRow({ id: 'm-f', kind: 'reply', from: 'peer', body: 'ok', at, state: 'queued' }, { ...t, peer: { boxId: 'gone', session: 'w2' } }, boxes).who).toBe('removed box/w2');
});

// A note is Tmuxifier's own status line about the peer, stored as a kind with no body: the drawer
// names Tmuxifier as its sender and words it about the peer, as `tmx read` does (renderThread).
test('messageRow: a note reads as from Tmuxifier, worded about the peer', () => {
  const t = { ...thread(), v: 1, messages: [], peer: { boxId: 'b', session: 'worker-api-1' } };
  const at = new Date(2026, 11, 5, 10, 30).getTime();
  const note = (n, state = 'queued') => ({ id: 'm-abc23456', kind: 'note', note: n, from: 'peer', body: '', at, state });
  expect(messageRow(note('turn-ended'), t, boxes)).toEqual({
    who: 'Tmuxifier', when: '2026-12-05 10:30', state: 'waiting', body: 'billing/worker-api-1 ended its turn without replying',
  });
  expect(messageRow(note('agent-gone', 'delivered'), t, boxes)).toEqual({
    who: 'Tmuxifier', when: '2026-12-05 10:30', state: 'delivered', body: 'billing/worker-api-1 is no longer running an agent',
  });
  // The peer's box removed since: still worded about it.
  expect(messageRow(note('agent-gone'), { ...t, peer: { boxId: 'gone', session: 'w2' } }, boxes).body).toBe('removed box/w2 is no longer running an agent');
  // A note kind this bundle does not know (a newer server) still names Tmuxifier, with a neutral line.
  expect(messageRow(note('something-new'), t, boxes)).toMatchObject({ who: 'Tmuxifier', body: 'a status note about billing/worker-api-1' });
});

// A note exactly as the real store writes it (addNote: its id, `from`, empty body, state) reads as
// the drawer's note row, for every kind the store accepts: the fixtures above are hand-made.
test('messageRow: a note the real store added reads as from Tmuxifier, in the server\'s words', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailview-'));
  try {
    const at = new Date(2026, 11, 5, 10, 30).getTime();
    const store = createAgentMailStore({ dataDir: dir, now: () => at });
    await store.load();
    for (const kind of NOTE_KINDS) {
      const created = store.createThread({ starter: { boxId: 'o', session: 'main' }, peer: { boxId: 'b', session: 'worker-api-1' } });
      store.addMessage(created.id, { from: 'starter', body: 'build the api' });
      store.addNote(created.id, kind);
      const stored = store.thread(created.id);
      const n = stored.messages.at(-1);
      expect(n.kind).toBe('note');
      expect(messageRow(n, stored, boxes), kind).toEqual({
        who: 'Tmuxifier', when: '2026-12-05 10:30', state: 'waiting', body: serverNoteLine(kind, 'billing/worker-api-1'),
      });
    }
    await store.whenIdle();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The drawer keeps its own copy of the note lines (the bundle does not import server code); this
// pins the copy to the server's, for every kind the store accepts.
test('noteLine is the server\'s noteLine for every note kind', () => {
  expect(NOTE_KINDS.length).toBeGreaterThan(0);
  for (const kind of NOTE_KINDS) {
    for (const who of ['billing/main', 'removed box/worker-api-1']) {
      expect(noteLine(kind, who), `${kind} ${who}`).toBe(serverNoteLine(kind, who));
      expect(noteLine(kind, who, true), `${kind} ${who} started`).toBe(serverNoteLine(kind, who, true));
    }
  }
});

test('refusalRow shows the server reason as it is', () => {
  const r = { at: 0, from: { boxId: 'o', session: 'main' }, target: 'billing/main', reason: 'refused: billing/main is not accepting mail from agents' };
  expect(refusalRow(r, boxes, 3 * 3600_000)).toEqual({
    when: '3 h ago', who: 'orders/main', target: 'billing/main', reason: 'refused: billing/main is not accepting mail from agents',
  });
});

test('refusalRow names the sender, the target as typed and the reason', () => {
  // The target is what the agent typed: not resolved against the box list, not re-cased.
  const r = { at: 60_000, from: { boxId: 's', session: 'w1' }, target: 'Billing/MAIN', reason: 'refused: there is no box named Billing' };
  expect(refusalRow(r, boxes, 120_000)).toEqual({
    when: '1 min ago', who: 'search/w1', target: 'Billing/MAIN', reason: 'refused: there is no box named Billing',
  });
  // A thread id typed as the target, from a box removed since.
  expect(refusalRow({ at: 0, from: { boxId: 'gone', session: 'main' }, target: 't-abc23456', reason: 'refused: that thread is closed' }, boxes, 0))
    .toEqual({ when: 'just now', who: 'removed box/main', target: 't-abc23456', reason: 'refused: that thread is closed' });
});

test('a thread with dropped older messages says how many are no longer kept', () => {
  const t = (over) => ({ ...thread(), v: 1, messages: [], ...over });
  expect(threadHead(t({ dropped: 5 }), boxes)).toEqual({
    title: 'orders/main → billing/main', state: 'open', dropped: '5 older messages are no longer kept',
  });
  expect(threadHead(t({ dropped: 1 }), boxes).dropped).toBe('1 older message is no longer kept');
  expect(threadHead(t({ dropped: 0 }), boxes).dropped).toBe(null);
  // The full thread carries `reason` only once closed; the state reads as in the list.
  expect(threadHead(t({ state: 'closed', reason: 'operator' }), boxes).state).toBe('closed by you');
  expect(threadHead(t({ state: 'closed', reason: undefined }), boxes).state).toBe('closed');
  expect(threadHead(t({ state: 'closed', reason: 'worker closed' }), boxes).state).toBe('closed: the worker was closed after sitting idle');
  expect(threadHead(t({ state: 'closed', reason: 'worker ended' }), boxes).state).toBe('closed: the worker has ended');
});

test('the drawer: empty states and the one-line failures', () => {
  expect(MAIL_NO_THREADS).toBe('No messages yet.');
  expect(MAIL_NO_REFUSALS).toBe('Nothing refused.');
  expect(messagesLoadError('agent messaging is off')).toBe('Messages could not be loaded: agent messaging is off');
  expect(stopFailedLine('no open thread with that id')).toBe('Could not stop this thread: no open thread with that id');
  // A message with a line break still makes one line.
  expect(stopFailedLine('a\nb')).toBe('Could not stop this thread: a b');
});

test('policyChanged ignores list order and detects each field', () => {
  const base = { send: true, sendTo: ['b', 's'], receive: false, receiveFrom: ['b'] };
  expect(policyChanged(base, { ...base, sendTo: ['s', 'b'] })).toBe(false);
  expect(policyChanged(base, { ...base })).toBe(false);
  expect(policyChanged(base, { ...base, send: false })).toBe(true);
  expect(policyChanged(base, { ...base, receive: true })).toBe(true);
  expect(policyChanged(base, { ...base, sendTo: ['b'] })).toBe(true);
  expect(policyChanged(base, { ...base, sendTo: ['b', 'o'] })).toBe(true);
  expect(policyChanged(base, { ...base, receiveFrom: [] })).toBe(true);
  expect(policyChanged(base, { ...base, receiveFrom: ['s'] })).toBe(true);
});

test('mailEnabledFrom: only an explicit true from /api/ui-config turns messaging on', () => {
  expect(mailEnabledFrom({ termFont: null, agentMail: true })).toBe(true);
  expect(mailEnabledFrom({ agentMail: false })).toBe(false);
  // An older server without the field, a malformed value, or no config at all reads as off.
  expect(mailEnabledFrom({ termFont: null })).toBe(false);
  expect(mailEnabledFrom({ agentMail: 'true' })).toBe(false);
  expect(mailEnabledFrom(null)).toBe(false);
  expect(mailEnabledFrom(undefined)).toBe(false);
});

// The Edit Box section's "also write the matching entry" choice, per list entry.
// `listed` is the list as it was when the modal opened. mirrorToSend returns the
// per-list object the PUT carries; the server mirrors each list only from its own key.
const none = { sendTo: [], receiveFrom: [] };
test('mirror: a box added with the tick on is mirrored; one added with it off is not', () => {
  const draft = { sendTo: ['b'], receiveFrom: [] };
  expect(mirrorToSend(mirrorOnAdd(NO_MIRROR, 'sendTo', 'b', { tick: true, listed: [] }), draft)).toEqual({ sendTo: ['b'], receiveFrom: [] });
  expect(mirrorToSend(mirrorOnAdd(NO_MIRROR, 'sendTo', 'b', { tick: false, listed: [] }), draft)).toEqual(none);
  // A box that was in the list when the modal opened has nothing new to mirror.
  expect(mirrorToSend(mirrorOnAdd(NO_MIRROR, 'sendTo', 'b', { tick: true, listed: ['b'] }), draft)).toEqual(none);
});

test('mirror: removed, then added again with the tick off, is not mirrored', () => {
  let marks = mirrorOnAdd(NO_MIRROR, 'sendTo', 'b', { tick: true, listed: [] });
  marks = mirrorOnRemove(marks, 'sendTo', 'b');
  expect(mirrorToSend(marks, { sendTo: [], receiveFrom: [] })).toEqual(none);
  marks = mirrorOnAdd(marks, 'sendTo', 'b', { tick: false, listed: [] });
  expect(mirrorToSend(marks, { sendTo: ['b'], receiveFrom: [] })).toEqual(none);
  // ...and added again with the tick back on, it is mirrored again.
  expect(mirrorToSend(mirrorOnAdd(marks, 'sendTo', 'b', { tick: true, listed: [] }), { sendTo: ['b'], receiveFrom: [] })).toEqual({ sendTo: ['b'], receiveFrom: [] });
});

test('mirror: added to one list with the tick on and to the other with it off, only the ticked list is mirrored', () => {
  let marks = mirrorOnAdd(NO_MIRROR, 'sendTo', 'b', { tick: true, listed: [] });
  marks = mirrorOnAdd(marks, 'receiveFrom', 'b', { tick: false, listed: [] });
  expect(mirrorToSend(marks, { sendTo: ['b'], receiveFrom: ['b'] })).toEqual({ sendTo: ['b'], receiveFrom: [] });
  // The reverse.
  let rev = mirrorOnAdd(NO_MIRROR, 'sendTo', 'b', { tick: false, listed: [] });
  rev = mirrorOnAdd(rev, 'receiveFrom', 'b', { tick: true, listed: [] });
  expect(mirrorToSend(rev, { sendTo: ['b'], receiveFrom: ['b'] })).toEqual({ sendTo: [], receiveFrom: ['b'] });
  // Ticked in the send list while already in the receive list when the modal opened:
  // the receive entry is not touched.
  const pre = mirrorOnAdd(NO_MIRROR, 'sendTo', 's', { tick: true, listed: [] });
  expect(mirrorToSend(pre, { sendTo: ['s'], receiveFrom: ['s'] })).toEqual({ sendTo: ['s'], receiveFrom: [] });
  // Removing it from the ticked list leaves nothing to mirror.
  marks = mirrorOnRemove(marks, 'sendTo', 'b');
  expect(mirrorToSend(marks, { sendTo: [], receiveFrom: ['b'] })).toEqual(none);
  // A mark on one list never survives in the other: removing from the other list
  // leaves the ticked one standing.
  let both = mirrorOnAdd(NO_MIRROR, 'sendTo', 's', { tick: true, listed: [] });
  both = mirrorOnAdd(both, 'receiveFrom', 's', { tick: true, listed: [] });
  both = mirrorOnRemove(both, 'receiveFrom', 's');
  expect(mirrorToSend(both, { sendTo: ['s'], receiveFrom: [] })).toEqual({ sendTo: ['s'], receiveFrom: [] });
});

test('operatorStatus: every server status phrase reads "waiting" where agents read "queued", the rest unchanged', () => {
  const ctx = { who: 'billing/main', seconds: 12 };
  for (const kind of STATUS_KINDS) {
    const phrase = statusPhrase(kind, ctx);
    const shown = operatorStatus(phrase);
    if (kind === 'queued' || kind.startsWith('queued-')) {
      expect(phrase.startsWith('queued')).toBe(true);
      expect(shown).toBe(`waiting${phrase.slice('queued'.length)}`);
    } else {
      expect(shown).toBe(phrase);
    }
  }
  expect(operatorStatus(statusPhrase('queued-working', ctx))).toBe('waiting: billing/main is working');
  // The phrases without a leading "queued" pass through as they are.
  expect(operatorStatus(statusPhrase('nothing-new', ctx))).toBe('nothing new since the last reply');
  expect(operatorStatus(statusPhrase('closed', ctx))).toBe('closed');
  expect(operatorStatus(statusPhrase('closed-storage-limit', ctx))).toBe('closed: storage limit');
  expect(operatorStatus('queued')).toBe('waiting');
  // Only a leading word is replaced: a box or session named "queued" is left alone.
  expect(operatorStatus('delivered 3 s ago, no reply yet')).toBe('delivered 3 s ago, no reply yet');
  expect(operatorStatus('queuedx: odd')).toBe('queuedx: odd');
  // The thread row shows the operator form.
  expect(threadRow(thread(), boxes, 1_000_000).status).toBe('waiting: billing/main is working');
  // What the receiving agent does since a message arrived, and the two worker closes: as they are.
  expect(operatorStatus(statusPhrase('delivered-working', ctx))).toBe('delivered 12 s ago, no reply yet: billing/main is working');
  expect(operatorStatus(statusPhrase('delivered-blocked', ctx))).toBe('delivered 12 s ago, no reply yet: billing/main is waiting on its operator');
  expect(operatorStatus(statusPhrase('delivered-waiting-other', ctx))).toBe('delivered 12 s ago, no reply yet: billing/main is waiting for another agent');
  expect(operatorStatus(statusPhrase('delivered-turn-ended', ctx))).toBe('delivered 12 s ago: billing/main ended its turn without replying');
  expect(operatorStatus(statusPhrase('delivered-gone', ctx))).toBe('delivered 12 s ago: billing/main is no longer running an agent');
  expect(operatorStatus(statusPhrase('closed-worker-idle', ctx))).toBe('closed: the worker was closed after sitting idle');
  expect(operatorStatus(statusPhrase('closed-worker-ended', ctx))).toBe('closed: the worker has ended');
});

test('addableBoxes: the add-box dropdown lists the other boxes alphabetically, without the box itself or boxes already listed', () => {
  const all = [
    { id: 'z', label: 'zeta' }, { id: 'b10', label: 'box10' }, { id: 'me', label: 'orders' },
    { id: 'B', label: 'Billing' }, { id: 'b2', label: 'box2' }, { id: 'a', label: 'alpha' }, { id: 's', label: 'search' },
  ];
  expect(addableBoxes(all, 'me', ['s']).map((b) => b.label)).toEqual(['alpha', 'Billing', 'box2', 'box10', 'zeta']);
  // The input is not reordered: the caller's box list is shared with the rest of the page.
  expect(all.map((b) => b.id)).toEqual(['z', 'b10', 'me', 'B', 'b2', 'a', 's']);
  expect(addableBoxes(all, 'me', all.map((b) => b.id))).toEqual([]);
});

// --- Attached files (attachments design 5.7) ---------------------------------

const KB = 1024;
const MB = 1024 * 1024;
const GB = 1024 * 1024 * 1024;

// One rule, two runtimes: the drawer's sizes must read exactly as the agents read them in
// `tmx read` and the wake text (agentMailText.js), so the operator and the agents name a file
// the same way. Boundaries of every branch, and the roundings on both sides of them.
const SIZES = [
  1, 2, 512, 1023, 1024, 1025, 2047, 2048, 48 * KB, 48 * KB + 1, 1000 * KB, 1023 * KB + 1, MB - 1,
  MB, MB + 1, 1.04 * MB, 1.05 * MB, 1.06 * MB, 1.5 * MB, 2.25 * MB, 9.94 * MB, 9.95 * MB, 9.96 * MB,
  10 * MB - 1, 10 * MB, 10.4 * MB, 10.5 * MB, 24.5 * MB, 25 * MB, 99.5 * MB, 100 * MB, 5 * GB,
].map(Math.floor);

test('fmtSize is the server\'s rule exactly, over every branch and rounding', () => {
  for (const n of SIZES) expect(fmtSize(n), `${n} bytes`).toBe(serverFmtSize(n));
  // The rule itself, so the table is not two copies of one bug.
  expect(fmtSize(1)).toBe('1 B');
  expect(fmtSize(1023)).toBe('1023 B');
  expect(fmtSize(1024)).toBe('1 KB');
  expect(fmtSize(1025)).toBe('2 KB'); // whole KB, rounded up
  expect(fmtSize(48 * KB)).toBe('48 KB');
  expect(fmtSize(MB - 1)).toBe('1024 KB');
  expect(fmtSize(MB)).toBe('1.0 MB');
  expect(fmtSize(Math.floor(1.5 * MB))).toBe('1.5 MB');
  expect(fmtSize(Math.floor(9.96 * MB))).toBe('10 MB'); // a tenth that rounds to 10 prints as whole
  expect(fmtSize(Math.floor(24.5 * MB))).toBe('25 MB'); // from 10 MB on, whole MB, half up
  expect(fmtSize(25 * MB)).toBe('25 MB');
});

test('usageLine: below 1 GB the size as a file\'s, from 1 GB in GB with one decimal; the limit a whole number', () => {
  // Below 1 GiB: the file size rule, so a few small files never read as nothing.
  expect(usageLine(0, 5 * GB)).toBe('0 B of 5 GB');
  expect(usageLine(512, 5 * GB)).toBe('512 B of 5 GB');
  expect(usageLine(48 * KB, 5 * GB)).toBe('48 KB of 5 GB');
  expect(usageLine(25 * MB, 5 * GB)).toBe('25 MB of 5 GB');
  expect(usageLine(Math.round(0.96 * GB), 1 * GB)).toBe('983 MB of 1 GB');
  expect(usageLine(GB - 1, 5 * GB)).toBe('1024 MB of 5 GB'); // fmtSize's own rounding, just under the step
  for (const n of SIZES.filter((x) => x < GB)) expect(usageLine(n, 5 * GB), `${n} bytes`).toBe(`${fmtSize(n)} of 5 GB`);
  // From 1 GiB: GB with one decimal.
  expect(usageLine(GB, 5 * GB)).toBe('1.0 GB of 5 GB');
  expect(usageLine(Math.round(1.2 * GB), 5 * GB)).toBe('1.2 GB of 5 GB');
  expect(usageLine(5 * GB, 5 * GB)).toBe('5.0 GB of 5 GB');
  expect(usageLine(Math.round(12.34 * GB), 100 * GB)).toBe('12.3 GB of 100 GB');
  expect(usageLine(0, 100 * GB)).toBe('0 B of 100 GB');
});

test('fileStatus: removed with its reason, else not fetched, else the time of the last fetch', () => {
  const at = new Date(2026, 11, 1, 14, 2).getTime();
  expect(fileStatus({ removed: null, fetchCount: 0, lastFetchAt: null })).toBe('not fetched');
  expect(fileStatus({ removed: null, fetchCount: 3, lastFetchAt: at })).toBe('fetched 2026-12-01 14:02');
  expect(fileStatus({ removed: 'storage limit', fetchCount: 0, lastFetchAt: null })).toBe('removed: storage limit');
  expect(fileStatus({ removed: 'missing', fetchCount: 0, lastFetchAt: null })).toBe('removed: missing');
  // Removed wins over a fetch made before the bytes went.
  expect(fileStatus({ removed: 'storage limit', fetchCount: 2, lastFetchAt: at })).toBe('removed: storage limit');
  // A count with no time (never written by this server) still says it was fetched, and no 1970 date.
  expect(fileStatus({ removed: null, fetchCount: 1, lastFetchAt: null })).toBe('fetched');
});

// Local times, as the drawer's clock prints them.
const at0 = new Date(2026, 11, 1, 9, 30).getTime();
const at1 = new Date(2026, 11, 1, 11, 5).getTime();
const at2 = new Date(2026, 11, 1, 14, 2).getTime();

const fileEntry = (over = {}) => ({
  id: 'f-k7qm2rxa', name: 'shot.png', size: 48 * KB, type: 'image/png', sha256: 'a'.repeat(64),
  removed: null, fetchCount: 0, lastFetchAt: null,
  threadId: 't-k7qm2rxa', messageId: 'm-abc23456', at: 1_000_000,
  from: { boxId: 'o', session: 'main' }, to: { boxId: 'b', session: 'main' }, state: 'delivered',
  ...over,
});

test('fileRow: name, size, type, the route sender → recipient, its thread, the status and its tone, and whether it downloads', () => {
  expect(fileRow(fileEntry(), boxes)).toEqual({
    name: 'shot.png', size: '48 KB', type: 'image/png', route: 'orders/main → billing/main',
    thread: 't-k7qm2rxa', status: 'not fetched', tone: '', canDownload: true,
  });
  const at = new Date(2026, 11, 1, 14, 2).getTime();
  expect(fileRow(fileEntry({ name: 'migrate.sh', size: 2 * KB, type: 'text', fetchCount: 1, lastFetchAt: at,
    from: { boxId: 'b', session: 'w1' }, to: { boxId: 'o', session: 'main' } }), boxes))
    .toEqual({ name: 'migrate.sh', size: '2 KB', type: 'text', route: 'billing/w1 → orders/main', thread: 't-k7qm2rxa', status: 'fetched 2026-12-01 14:02', tone: 'fetched', canDownload: true });
});

test('fileRow: a removed file keeps its row and its type, says why, and does not download', () => {
  expect(fileRow(fileEntry({ name: 'core.tar.gz', size: 24 * MB, type: 'gzip', removed: 'storage limit', threadId: 't-b2n8wq4d' }), boxes))
    .toEqual({ name: 'core.tar.gz', size: '24 MB', type: 'gzip', route: 'orders/main → billing/main', thread: 't-b2n8wq4d', status: 'removed: storage limit', tone: 'removed', canDownload: false });
  expect(fileRow(fileEntry({ removed: 'missing' }), boxes)).toMatchObject({ status: 'removed: missing', tone: 'removed', canDownload: false });
  // Removed wins the tone over a fetch made before the bytes went.
  expect(fileRow(fileEntry({ removed: 'storage limit', fetchCount: 2, lastFetchAt: at0 }), boxes).tone).toBe('removed');
});

test('fileRow: an id that is not a file id offers no download, whatever the server sent', () => {
  for (const id of ['..', '../x', 'f-k7qm2rx', 'f-k7qm2rxa2', 'f-K7QM2RXA', 't-k7qm2rxa', '']) {
    expect(fileRow(fileEntry({ id }), boxes).canDownload, id).toBe(false);
  }
});

test('fileRow: names pass through as they are, and a removed box reads "removed box"', () => {
  expect(fileRow(fileEntry({ name: 'a b.txt', type: 'text' }), boxes).name).toBe('a b.txt');
  expect(fileRow(fileEntry({ to: { boxId: 'gone', session: 'w2' } }), boxes).route).toBe('orders/main → removed box/w2');
});

const msg = (over = {}) => ({ id: 'm-abc23456', kind: 'task', from: 'starter', body: 'see the files', at: 1_000_000, state: 'delivered', ...over });
const msgFile = (over = {}) => ({ id: 'f-k7qm2rxa', name: 'shot.png', size: 48 * KB, type: 'image/png', sha256: 'b'.repeat(64), fetches: [], fetchCount: 0, ...over });

test('messageFiles: a message without files lists none', () => {
  expect(messageFiles(msg(), boxes)).toEqual([]);
  expect(messageFiles(msg({ files: [] }), boxes)).toEqual([]);
});

test('messageFiles: each file with its size, type, SHA-256, status and tone, its fetches, and whether it downloads', () => {
  const m = msg({ files: [
    msgFile(),
    msgFile({ id: 'f-p3wd9hn2', name: 'migrate.sh', size: 2 * KB, type: 'text', sha256: 'c'.repeat(64), fetchCount: 1,
      fetches: [{ boxId: 'b', session: 'main', at: at2 }] }),
  ] });
  expect(messageFiles(m, boxes)).toEqual([
    { id: 'f-k7qm2rxa', name: 'shot.png', size: '48 KB', type: 'image/png', sha256: 'b'.repeat(64), status: 'not fetched', tone: '', fetches: [], canDownload: true },
    { id: 'f-p3wd9hn2', name: 'migrate.sh', size: '2 KB', type: 'text', sha256: 'c'.repeat(64), status: 'fetched 2026-12-01 14:02', tone: 'fetched',
      fetches: ['fetched by billing/main 2026-12-01 14:02'], canDownload: true },
  ]);
});

test('messageFiles: who fetched a file and when, newest first', () => {
  // The store keeps fetches oldest first; the thread view reads them newest first.
  const [f] = messageFiles(msg({ files: [msgFile({ fetchCount: 3, fetches: [
    { boxId: 'b', session: 'main', at: at0 }, { boxId: 'o', session: 'w1', at: at1 }, { boxId: 's', session: 'worker-site-1', at: at2 },
  ] })] }), boxes);
  expect(f.fetches).toEqual([
    'fetched by search/worker-site-1 2026-12-01 14:02',
    'fetched by orders/w1 2026-12-01 11:05',
    'fetched by billing/main 2026-12-01 09:30',
  ]);
  // The head line still names the newest fetch, as the Files tab does.
  expect(f.status).toBe('fetched 2026-12-01 14:02');
  // Out of order in the store, still newest first.
  const [g] = messageFiles(msg({ files: [msgFile({ fetchCount: 2, fetches: [{ boxId: 'b', session: 'main', at: at2 }, { boxId: 'o', session: 'main', at: at0 }] })] }), boxes);
  expect(g.fetches).toEqual(['fetched by billing/main 2026-12-01 14:02', 'fetched by orders/main 2026-12-01 09:30']);
});

test('messageFiles: more fetches than the store keeps end with "and <n> earlier"', () => {
  const kept = Array.from({ length: 20 }, (_, i) => ({ boxId: 'b', session: 'main', at: at0 + i * 60_000 }));
  const [f] = messageFiles(msg({ files: [msgFile({ fetchCount: 27, fetches: kept })] }), boxes);
  expect(f.fetches).toHaveLength(21);
  expect(f.fetches[0]).toBe('fetched by billing/main 2026-12-01 09:49');
  expect(f.fetches[19]).toBe('fetched by billing/main 2026-12-01 09:30');
  expect(f.fetches[20]).toBe('and 7 earlier');
  // Exactly as many as kept: no such line.
  expect(messageFiles(msg({ files: [msgFile({ fetchCount: 20, fetches: kept })] }), boxes)[0].fetches).toHaveLength(20);
});

test('messageFiles: a removed file says why and keeps the trace of who took it before', () => {
  const [f] = messageFiles(msg({ files: [msgFile({ id: 'f-x9z8w7v6', name: 'core.tar.gz', size: 24 * MB, type: 'gzip', removed: 'storage limit',
    fetchCount: 2, fetches: [{ boxId: 'b', session: 'main', at: at0 }, { boxId: 'o', session: 'main', at: at1 }] })] }), boxes);
  expect(f).toMatchObject({ status: 'removed: storage limit', tone: 'removed', canDownload: false });
  expect(f.fetches).toEqual(['fetched by orders/main 2026-12-01 11:05', 'fetched by billing/main 2026-12-01 09:30']);
  // Removed and never fetched: the reason alone.
  expect(messageFiles(msg({ files: [msgFile({ removed: 'missing' })] }), boxes)[0]).toMatchObject({ status: 'removed: missing', fetches: [] });
});

test('messageFiles: a fetch by a box removed since reads "removed box", names pass through as they are', () => {
  const [f] = messageFiles(msg({ files: [msgFile({ name: 'a b.txt', fetchCount: 1, fetches: [{ boxId: 'gone', session: 'w2', at: at2 }] })] }), boxes);
  expect(f.fetches).toEqual(['fetched by removed box/w2 2026-12-01 14:02']);
  expect(f.name).toBe('a b.txt');
  // An id that is not a file id offers no download.
  expect(messageFiles(msg({ files: [msgFile({ id: '../x' })] }), boxes)[0].canDownload).toBe(false);
});

test('the Files tab: its empty state, and a download is a plain link to the file route', () => {
  expect(MAIL_NO_FILES).toBe('No files shared yet.');
  expect(mailFileHref('f-k7qm2rxa')).toBe('/api/mail/files/f-k7qm2rxa');
  // mailFileHref encodes whatever it is given: it is one path segment.
  expect(mailFileHref('../x?y')).toBe('/api/mail/files/..%2Fx%3Fy');
});

test('fileHref: a link only for a file id (f- and 8 of the store alphabet), never for anything else', () => {
  expect(fileHref('f-k7qm2rxa')).toBe('/api/mail/files/f-k7qm2rxa');
  expect(fileHref('f-abcdefgh')).toBe('/api/mail/files/f-abcdefgh');
  expect(fileHref('f-23456789')).toBe('/api/mail/files/f-23456789');
  for (const id of [
    '..', '../x', '/etc/passwd', 'f-k7qm2rx', 'f-k7qm2rxa2', 'f-K7QM2RXA', 't-k7qm2rxa', 'm-k7qm2rxa', 'F-k7qm2rxa', '',
    'f-k7qm2rxl', 'f-k7qm2rxi', 'f-k7qm2rxo', 'f-k7qm2rx1', 'f-k7qm2rx0', 'f-k7qm2rx/', ' f-k7qm2rxa', 'f-k7qm2rxa\n', '__proto__',
  ]) expect(fileHref(id), JSON.stringify(id)).toBe(null);
});

test('messageRow: what the message asked for, or what the new agent runs on, in the words tmx read uses', () => {
  const t = { ...thread(), v: 1, messages: [] };
  const row = (ask) => messageRow({ id: 'm-a', kind: 'task', from: 'starter', body: 'x', at: 1, state: 'queued', ...(ask ? { ask } : {}) }, t, boxes);
  expect(row({ model: 'opus', effort: 'high', via: 'launch' }).ask).toBe('runs on opus, high effort');
  expect(row({ model: 'haiku', via: 'subagent' }).ask).toBe('asked for haiku');
  expect(Object.hasOwn(row(null), 'ask')).toBe(false);
});

test('messageRow: a progress reply says a report is to come, and the note after it does not say nobody replied', () => {
  const messages = [
    { id: 'm-1', kind: 'task', from: 'starter', body: 'x', at: 1, state: 'delivered' },
    { id: 'm-2', kind: 'reply', from: 'peer', body: 'Started', at: 2, state: 'delivered', progress: true },
    { id: 'm-3', kind: 'note', note: 'turn-ended', from: 'peer', body: '', at: 3, state: 'delivered' },
  ];
  const t = { starter: { boxId: 'a', session: 'main' }, peer: { boxId: 'b', session: 'main' }, messages };
  const list = [{ id: 'a', label: 'orders' }, { id: 'b', label: 'billing' }];
  expect(messages.map((m) => messageRow(m, t, list).state)).toEqual(['delivered', 'delivered, report to come', 'delivered']);
  expect(messageRow(messages[2], t, list).body).toBe('billing/main said it had started, then ended its turn without a report');
});

test('messageRow: a message that expects no reply says so, and a note about the task is read across it once it is taken', () => {
  const build = (state) => [
    { id: 'm-1', kind: 'task', from: 'starter', body: 'x', at: 1, state: 'delivered' },
    { id: 'm-2', kind: 'reply', from: 'peer', body: 'Started', at: 2, state: 'delivered', progress: true },
    { id: 'm-3', kind: 'reply', from: 'starter', body: 'the branch is release-4', at: 3, state, noReply: true },
    { id: 'm-4', kind: 'note', note: 'turn-ended', from: 'peer', body: '', at: 4, state: 'delivered' },
  ];
  const list = [{ id: 'a', label: 'orders' }, { id: 'b', label: 'billing' }];
  const rows = (messages) => {
    const t = { starter: { boxId: 'a', session: 'main' }, peer: { boxId: 'b', session: 'main' }, messages };
    return messages.map((m) => messageRow(m, t, list));
  };
  const taken = rows(build('delivered'));
  expect(taken.map((r) => r.state)).toEqual(['delivered', 'delivered, report to come', 'delivered, no reply expected', 'delivered']);
  expect(taken[3].body).toBe('billing/main said it had started, then ended its turn without a report');
  // on its way it is the message the note is about, as on the server
  const waiting = rows(build('queued'));
  expect(waiting[2].state).toBe('waiting, no reply expected');
  expect(waiting[3].body).toBe('billing/main ended its turn without replying');
  // without the mark, a lead's message between the two is what the note is about
  const plain = build('delivered');
  delete plain[2].noReply;
  expect(rows(plain)[2].state).toBe('delivered');
  expect(rows(plain)[3].body).toBe('billing/main ended its turn without replying');
});
