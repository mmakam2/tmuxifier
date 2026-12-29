import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { resolveTarget, WORKER_FAIL_MS, WORKER_STUCK_MS, ATTACHED_RETRY_MS, CLOSE_RETRY_MS } from '../src/server/agentMailHub.js';
import { createAgentMailStore, WORKER_FAILED_REASON, WORKER_CLOSED_REASON, WORKER_ENDED_REASON } from '../src/server/agentMailStore.js';
import { refusalText, wakeText, renderWho, statusPhrase, noteWake, noteText, WORKER_FRESH_ADVICE } from '../src/server/agentMailText.js';
import { createMailHarness, O, B, mark, paneMark, paneRow } from './helpers/agentMailHarness.js';

// Which session a send to a bare box name reaches (agent workers spec 5.3): the configured
// session when it can take mail, else the one other session that can, else refused. A session
// can take mail when it has a marker and its pane runs claude, opencode or something unknown.

const SIDE = { boxId: 'b', session: 'side' };
const OWN_SIDE = { boxId: 'o', session: 'side' };
const pane = (name, paneCmd) => ({ name, paneCmd });

let h; let boxes; let store; let hub;

beforeEach(async () => {
  h = await createMailHarness();
  ({ boxes, store, hub } = h);
});
afterEach(() => h.cleanup());

const peerOf = (r) => store.thread(r.threadId).peer;

describe('resolveTarget: bare', () => {
  test('"." and a whole-label match are bare; "./x" and "label/x" are not', () => {
    expect(resolveTarget('.', boxes, 'o')).toEqual({ box: boxes[0], session: 'main', bare: true });
    expect(resolveTarget('Billing', boxes, 'o')).toEqual({ box: boxes[1], session: 'main', bare: true });
    expect(resolveTarget('./main', boxes, 'o')).toEqual({ box: boxes[0], session: 'main', bare: false });
    expect(resolveTarget('billing/main', boxes, 'o')).toEqual({ box: boxes[1], session: 'main', bare: false });
  });
});

describe('agentMailHub: a bare name finds the agent that can take mail', () => {
  test('the configured session has an agent: the thread goes to it, even with another one elsewhere', async () => {
    h.marks.b = { main: mark('working'), side: mark('working') };
    h.sessions.b = [pane('main', 'claude'), pane('side', 'claude')];
    const r = await hub.send(O, 'billing', 'ping');
    expect(r.ok).toBe(true);
    expect(peerOf(r)).toEqual(B);
  });

  test('no agent in the configured session, one Claude in side: the thread goes to side', async () => {
    h.marks.b = { side: mark('working') };
    h.sessions.b = [pane('main', 'zsh'), pane('side', 'claude')];
    const r = await hub.send(O, 'billing', 'ping');
    expect(r.ok).toBe(true);
    expect(peerOf(r)).toEqual(SIDE);
    expect(r.text).toBe(`Sent. Thread ${r.threadId}. queued: billing/side is working`);
    expect(store.refusals()).toEqual([]);
  });

  test('an OpenCode pane and a pane of unknown kind count too', async () => {
    h.marks.b = { side: mark('working') };
    h.sessions.b = [pane('main', 'zsh'), pane('side', 'opencode')];
    expect(peerOf(await hub.send(O, 'billing', 'one'))).toEqual(SIDE);
    h.sessions.b = [pane('main', 'zsh'), pane('side', 'node')];
    expect(peerOf(await hub.send(O, 'billing', 'two'))).toEqual(SIDE);
    // a marker whose session the listing does not show is of unknown kind
    h.sessions.b = [pane('main', 'zsh')];
    expect(peerOf(await hub.send(O, 'billing', 'three'))).toEqual(SIDE);
  });

  test('no agent in the configured session, two elsewhere: refused several-agents and logged', async () => {
    h.marks.b = { side: mark('working'), other: mark('ready') };
    h.sessions.b = [pane('main', 'zsh'), pane('side', 'claude'), pane('other', 'opencode')];
    const r = await hub.send(O, 'Billing', 'ping');
    expect(r).toEqual({ ok: false, text: refusalText('several-agents', { target: 'Billing' }) });
    expect(store.refusals()).toEqual([{ at: h.clock, from: O, target: 'Billing', reason: r.text }]);
    expect(store.threads()).toEqual([]);
  });

  test('the configured session runs Codex (marker present), one Claude in side: the thread goes to side', async () => {
    h.marks.b = { main: mark('ready'), side: mark('working') };
    h.sessions.b = [pane('main', 'codex'), pane('side', 'claude')];
    const r = await hub.send(O, 'billing', 'ping');
    expect(r.ok).toBe(true);
    expect(peerOf(r)).toEqual(SIDE);
  });

  test('pi and agy panes do not count either', async () => {
    h.marks.b = { main: mark('ready'), side: mark('ready'), third: mark('working') };
    h.sessions.b = [pane('main', 'pi'), pane('side', 'agy'), pane('third', 'claude')];
    expect(peerOf(await hub.send(O, 'billing', 'ping'))).toEqual({ boxId: 'b', session: 'third' });
  });

  test('only a Codex session: refused no-agent, as today', async () => {
    h.marks.b = { main: mark('ready') };
    h.sessions.b = [pane('main', 'codex')];
    const r = await hub.send(O, 'billing', 'ping');
    expect(r).toEqual({ ok: false, text: refusalText('no-agent', { who: 'billing/main' }) });
    expect(store.refusals()[0]).toEqual({ at: h.clock, from: O, target: 'billing', reason: r.text });
    expect(store.threads()).toEqual([]);

    h.marks.b = { side: mark('ready') };
    h.sessions.b = [pane('main', 'zsh'), pane('side', 'codex')];
    expect(await hub.send(O, 'billing', 'ping')).toEqual({ ok: false, text: refusalText('no-agent', { who: 'billing/main' }) });
  });

  test('no session listing: every session with a marker counts', async () => {
    h.marks.b = { side: mark('working') };
    expect(h.sessions.b).toBeUndefined();
    const r = await hub.send(O, 'billing', 'ping');
    expect(r.ok).toBe(true);
    expect(peerOf(r)).toEqual(SIDE);

    h.marks.b = { side: mark('working'), other: mark('working') };
    expect(await hub.send(O, 'billing', 'ping')).toEqual({ ok: false, text: refusalText('several-agents', { target: 'billing' }) });
  });

  test('a marker under a name that is not a valid session name is never a candidate', async () => {
    h.marks.b = { 'bad name': mark('working'), side: mark('working') };
    expect(peerOf(await hub.send(O, 'billing', 'ping'))).toEqual(SIDE);
  });

  test('a caller in side of its own box sends to ".": its own session never counts', async () => {
    await h.setPolicy('o', { send: true, receive: true, sendTo: ['b'] });
    h.marks.o = { side: mark('working') };
    h.sessions.o = [pane('main', 'zsh'), pane('side', 'claude')];
    const none = await hub.send(OWN_SIDE, '.', 'ping');
    expect(none).toEqual({ ok: false, text: refusalText('no-other-agent', { target: 'orders' }) });

    h.marks.o = { side: mark('working'), other: mark('ready') };
    h.sessions.o = [pane('main', 'zsh'), pane('side', 'claude'), pane('other', 'claude')];
    const r = await hub.send(OWN_SIDE, '.', 'ping');
    expect(r.ok).toBe(true);
    expect(store.thread(r.threadId)).toMatchObject({ starter: OWN_SIDE, peer: { boxId: 'o', session: 'other' } });
  });

  test('a caller in the configured session sends to its own box name: it resolves among the other sessions', async () => {
    await h.setPolicy('o', { send: true, receive: true, sendTo: ['b'] });
    h.marks.o = { main: mark('working'), side: mark('ready') };
    const r = await hub.send(O, 'orders', 'ping');
    expect(r.ok).toBe(true);
    expect(store.thread(r.threadId)).toMatchObject({ starter: O, peer: OWN_SIDE });
    // an explicit name of its own session is still its own session
    expect(await hub.send(O, './main', 'ping')).toEqual({ ok: false, text: refusalText('own-session') });
    expect(await hub.send(O, 'orders/main', 'ping')).toEqual({ ok: false, text: refusalText('own-session') });
  });

  test('"billing/side" explicit with no agent there: refused no-agent, as today', async () => {
    h.marks.b = { main: mark('working') };
    h.sessions.b = [pane('main', 'claude'), pane('side', 'zsh')];
    const r = await hub.send(O, 'billing/side', 'ping');
    expect(r).toEqual({ ok: false, text: refusalText('no-agent', { who: 'billing/side' }) });
    expect(store.threads()).toEqual([]);
  });

  test('an explicit target whose pane runs Codex keeps today\'s marker test', async () => {
    h.marks.b = { side: mark('ready') };
    h.sessions.b = [pane('side', 'codex')];
    const r = await hub.send(O, 'billing/side', 'ping');
    expect(r.ok).toBe(true);
    expect(peerOf(r)).toEqual(SIDE);
  });

  test('the checks before reachable still come first: an unreachable box is unreachable, not no-agent', async () => {
    delete h.marks.b;
    expect(await hub.send(O, 'billing', 'ping')).toEqual({ ok: false, text: refusalText('unreachable', { target: 'billing' }) });
  });
});

// A send that starts a worker (agent workers spec 5.3): a bare name with no agent that can take
// mail, or `fresh`, starts an interactive Claude Code in its own session on the box, through
// the real starter and start script on a worker bench (a private tmux server, see
// test/helpers/workerBench.js), and queues the message for it. Delivery is the existing path.
describe('agentMailHub: a send starts a worker', () => {
  let w;
  const WORKER = { boxId: 'b', session: 'worker-api-1' };
  const RECORD = { mailStart: true, projects: [{ name: 'api' }, { name: 'web' }] };

  async function world(record = RECORD, extra = {}) {
    w = await createMailHarness({}, {
      workers: { b: record, o: record },
      installed: ['b', 'o'],
      sessions: { b: [pane('main', 'zsh')], o: [pane('main', 'claude')] },
      ...extra,
    });
    w.marks.b = {};
    return w;
  }
  afterEach(async () => { if (w) await w.cleanup(); w = null; });

  const benchSessions = () => {
    try {
      return w.bench.tmux('list-sessions', '-F', '#{session_name}').split('\n').filter(Boolean).sort();
    } catch { return []; } // no sessions at all
  };
  const peer = (r) => w.store.thread(r.threadId).peer;
  // A starter that counts the calls made to it, over the harness's real one.
  const counting = () => {
    const c = { calls: 0 };
    c.start = (...a) => { c.calls += 1; return w.workers.start(...a); };
    return c;
  };

  test('a bare name on a box with no agent starts worker-api-1 and queues the message for it', async () => {
    await world();
    const r = await w.hub.send(O, 'billing', 'build the thing');
    expect(r.ok, r.text).toBe(true);
    expect(peer(r)).toEqual(WORKER);
    expect(r.text.startsWith(`Sent. Thread ${r.threadId}. `)).toBe(true);
    expect(benchSessions()).toEqual(['worker-api-1']);
    expect(w.store.thread(r.threadId).messages.map((m) => m.state)).toEqual(['queued']);
    expect(w.store.refusals()).toEqual([]);

    // The worker's agent comes up: its marker reads ready and its waiter connects.
    w.marks.b = { 'worker-api-1': mark('ready', 'start') };
    w.sessions.b = [pane('main', 'zsh'), pane('worker-api-1', 'claude')];
    const ac = new AbortController();
    const got = await w.hub.waitMail(WORKER, '%3', ac.signal);
    const m = w.store.thread(r.threadId).messages[0];
    expect(got).toEqual({ messageId: m.id, text: wakeText({ messageId: m.id, threadId: r.threadId, from: 'orders/main', body: 'build the thing', kind: 'task', role: 'peer' }) });
    // A session Tmuxifier started is the thread's peer: its first message is work from a colleague.
    expect(got.text.split('\n')[0]).toBe(`[tmuxifier-mail ${m.id}] Message from the agent in orders/main, thread ${r.threadId}.`);
    expect(got.text).toContain('Start now, without waiting to be asked');
    expect(m.state).toBe('handed');
  });

  test('mailStart off: a bare name is refused no-agent as today, fresh is workers-off; nothing started', async () => {
    await world({ ...RECORD, mailStart: false });
    const c = counting();
    const hub = w.makeHub({ workers: c });
    expect(await hub.send(O, 'billing', 'x')).toEqual({ ok: false, text: refusalText('no-agent', { who: 'billing/main' }) });
    expect(await hub.send(O, 'billing', 'x', { fresh: '' })).toEqual({ ok: false, text: refusalText('workers-off', { target: 'billing' }) });
    expect(c.calls).toBe(0);
    expect(benchSessions()).toEqual([]);
    expect(w.store.threads()).toEqual([]);
    expect(w.store.refusals()).toHaveLength(2);
  });

  const asked = (r) => w.store.thread(r.threadId).messages[0].ask;
  test('a model and an effort start the new agent with them, by a bare name or fresh', async () => {
    await world();
    const seen = [];
    const hub = w.makeHub({ workers: { start: (b, o) => { seen.push(o); return w.workers.start(b, o); } } });
    const bare = await hub.send(O, 'billing', 'x', { model: 'opus', effort: 'high' });
    const fresh = await hub.send(O, 'billing', 'x', { fresh: 'web', model: 'haiku' });
    const plain = await hub.send(O, 'billing', 'x', { fresh: 'web' });
    expect(seen).toEqual([
      { origin: 'mail', model: 'opus', effort: 'high' }, { project: 'web', origin: 'mail', model: 'haiku' }, { project: 'web', origin: 'mail' },
    ]);
    expect([asked(bare), asked(fresh), asked(plain)]).toEqual([{ model: 'opus', effort: 'high', via: 'launch' }, { model: 'haiku', via: 'launch' }, undefined]);
    await expect.poll(() => w.bench.standInLog('worker-api-1')).toMatch(/ args=--model opus --effort high$/);
  });

  test('to an agent already running, or joining a start under way, they are for its subagent', async () => {
    await world();
    const c = counting();
    const hub = w.makeHub({ workers: c });
    const [one, two] = await Promise.all([hub.send(O, 'billing', 'one', { model: 'haiku' }), hub.send(O, 'billing', 'two', { model: 'opus' })]);
    const three = await hub.send(O, 'billing', 'three', { effort: 'low' });
    expect(c.calls).toBe(1);
    expect([asked(one), asked(two), asked(three)]).toEqual([{ model: 'haiku', via: 'launch' }, { model: 'opus', via: 'subagent' }, { effort: 'low', via: 'subagent' }]);
    w.marks.b = { main: mark('working') };
    w.sessions.b = [pane('main', 'claude')];
    const running = await hub.send(O, 'billing/main', 'x', { model: 'sonnet', effort: 'medium' });
    expect(asked(running)).toEqual({ model: 'sonnet', effort: 'medium', via: 'subagent' });
    expect(c.calls).toBe(1);
  });

  test('the wake of a running agent says what was asked for', async () => {
    await world();
    w.marks.b = { main: mark('ready') };
    w.sessions.b = [pane('main', 'claude')];
    const got = w.hub.waitMail(B, '%1', new AbortController().signal);
    const r = await w.hub.send(O, 'billing', 'x', { model: 'opus' });
    const m = w.store.thread(r.threadId).messages[0];
    expect((await got).text).toBe(wakeText({ messageId: m.id, threadId: r.threadId, from: 'orders/main', body: 'x', kind: 'task', role: 'peer', ask: { model: 'opus', via: 'subagent' } }));
    expect((await w.hub.read(B, r.threadId)).text).toContain('(asked for opus)');
  });

  test('mail tools not installed on the box: refused mail-not-set-up, nothing started', async () => {
    await world();
    w.installed.delete('b');
    const c = counting();
    const hub = w.makeHub({ workers: c });
    expect(await hub.send(O, 'billing', 'x')).toEqual({ ok: false, text: refusalText('mail-not-set-up', { target: 'billing' }) });
    expect(await hub.send(O, 'billing', 'x', { fresh: 'web' })).toEqual({ ok: false, text: refusalText('mail-not-set-up', { target: 'billing' }) });
    expect(c.calls).toBe(0);
    expect(benchSessions()).toEqual([]);
  });

  test('fresh names a project: "web" starts worker-web-1; an unknown one is no-project naming it', async () => {
    await world();
    const r = await w.hub.send(O, 'billing', 'x', { fresh: 'web' });
    expect(r.ok, r.text).toBe(true);
    expect(peer(r)).toEqual({ boxId: 'b', session: 'worker-web-1' });
    const nope = await w.hub.send(O, 'billing', 'x', { fresh: 'nope' });
    expect(nope).toEqual({ ok: false, text: refusalText('no-project', { target: 'billing', project: 'nope' }) });
    expect(nope.text).toBe('refused: billing has no project named "nope"; run "tmx who"');
    expect(benchSessions()).toEqual(['worker-web-1']);
  });

  test('fresh "" starts a worker even while an agent runs in the configured session', async () => {
    await world();
    w.marks.b = { main: mark('ready') };
    w.sessions.b = [pane('main', 'claude')];
    const r = await w.hub.send(O, 'billing', 'x', { fresh: '' });
    expect(r.ok, r.text).toBe(true);
    expect(peer(r)).toEqual(WORKER);
    // a bare send still goes to the running agent
    expect(peer(await w.hub.send(O, 'billing', 'y'))).toEqual(B);
  });

  test('fresh with a box/session target is refused fresh-needs-box', async () => {
    await world();
    w.marks.b = { side: mark('ready') };
    const c = counting();
    const hub = w.makeHub({ workers: c });
    expect(await hub.send(O, 'billing/side', 'x', { fresh: '' })).toEqual({ ok: false, text: refusalText('fresh-needs-box') });
    expect(c.calls).toBe(0);
  });

  test('the box already runs its maximum of workers: refused worker-cap', async () => {
    await world({ ...RECORD, max: 1 });
    w.sessions.b = [pane('main', 'zsh'), pane('worker-api-1', 'claude')];
    expect(await w.hub.send(O, 'billing', 'x')).toEqual({ ok: false, text: refusalText('worker-cap', { target: 'billing' }) });
    expect(benchSessions()).toEqual([]);
  });

  // Issue #45: a start that could not answer inside the 30 s a lead waits starts nothing.
  test('the starter answers busy: refused in the try-again wording, no thread, and a second send starts the one worker', async () => {
    await world();
    let busy = true;
    w.hub = w.makeHub({ workers: { start: (...a) => (busy ? Promise.resolve({ ok: false, code: 'busy' }) : w.workers.start(...a)) } });
    const text = 'billing is busy starting or closing another agent, so no agent was started; try again shortly';
    expect(refusalText('busy', { target: 'billing' })).toBe(text);
    expect(await w.hub.send(O, 'billing', 'build it', { fresh: '' })).toEqual({ ok: false, text });
    expect(w.store.threads()).toEqual([]);
    expect(benchSessions()).toEqual([]);
    busy = false;
    const r = await w.hub.send(O, 'billing', 'build it', { fresh: '' });
    expect(r.ok, r.text).toBe(true);
    expect(benchSessions()).toEqual(['worker-api-1']);
    expect(w.store.threads()).toHaveLength(1);
  });

  test('the starter has no listing of the box: refused unreachable, in the existing wording', async () => {
    await world();
    delete w.sessions.b;
    expect(await w.hub.send(O, 'billing', 'x')).toEqual({ ok: false, text: refusalText('unreachable', { target: 'billing' }) });
  });

  test('the sender\'s send switch off: send-off, and the starter is never asked', async () => {
    await world();
    await w.setPolicy('o', { send: false, sendTo: ['b'] });
    const c = counting();
    const hub = w.makeHub({ workers: c });
    expect(await hub.send(O, 'billing', 'x')).toEqual({ ok: false, text: refusalText('send-off') });
    expect(await hub.send(O, 'billing', 'x', { fresh: '' })).toEqual({ ok: false, text: refusalText('send-off') });
    expect(c.calls).toBe(0);
  });

  test('no room in the store before the start: store-full, nothing started', async () => {
    await world();
    const c = counting();
    const hub = w.makeHub({ workers: c, store: { ...w.store, hasRoom: () => false } });
    expect(await hub.send(O, 'billing', 'x')).toEqual({ ok: false, text: refusalText('store-full') });
    expect(c.calls).toBe(0);
    expect(benchSessions()).toEqual([]);
  });

  test('the store fills while the worker starts: store-full, the worker stays up, a later bare send joins it', async () => {
    await world();
    let room = [true, false];
    const hub = w.makeHub({ store: { ...w.store, hasRoom: () => (room.length ? room.shift() : true) } });
    expect(await hub.send(O, 'billing', 'x')).toEqual({ ok: false, text: refusalText('store-full') });
    expect(benchSessions()).toEqual(['worker-api-1']);
    expect(w.store.threads()).toEqual([]);
    room = [];
    const r = await hub.send(O, 'billing', 'y');
    expect(r.ok, r.text).toBe(true);
    expect(peer(r)).toEqual(WORKER);
    expect(benchSessions()).toEqual(['worker-api-1']);
  });

  test('a second bare send while the first worker has no marker yet goes to that worker', async () => {
    await world();
    const c = counting();
    const hub = w.makeHub({ workers: c });
    const one = await hub.send(O, 'billing', 'one');
    // joining starts nothing, so it needs none of a start's conditions
    w.installed.delete('b');
    const two = await hub.send(O, 'billing', 'two');
    expect(two.ok, two.text).toBe(true);
    expect(peer(two)).toEqual(WORKER);
    expect(c.calls).toBe(1);
    expect(benchSessions()).toEqual(['worker-api-1']);
    expect(w.store.thread(one.threadId).peer).toEqual(WORKER);
  });

  test('two bare sends awaited together: one worker, two threads on it', async () => {
    await world();
    const [one, two] = await Promise.all([w.hub.send(O, 'billing', 'one'), w.hub.send(O, 'billing', 'two')]);
    expect(one.ok, one.text).toBe(true);
    expect(two.ok, two.text).toBe(true);
    expect(one.threadId).not.toBe(two.threadId);
    expect(peer(one)).toEqual(WORKER);
    expect(peer(two)).toEqual(WORKER);
    expect(benchSessions()).toEqual(['worker-api-1']);
  });

  test('two fresh sends together: two workers with different names', async () => {
    await world();
    const [one, two] = await Promise.all([
      w.hub.send(O, 'billing', 'one', { fresh: '' }),
      w.hub.send(O, 'billing', 'two', { fresh: '' }),
    ]);
    expect([peer(one).session, peer(two).session].sort()).toEqual(['worker-api-1', 'worker-api-2']);
    expect(benchSessions()).toEqual(['worker-api-1', 'worker-api-2']);
  });

  test('a fresh send never joins a pending bare start', async () => {
    await world();
    const bare = await w.hub.send(O, 'billing', 'one');
    const fresh = await w.hub.send(O, 'billing', 'two', { fresh: '' });
    expect(peer(bare)).toEqual(WORKER);
    expect(peer(fresh)).toEqual({ boxId: 'b', session: 'worker-api-2' });
  });

  test('messaging without the starter (workers: null): a bare name with no agent is no-agent', async () => {
    await world();
    const hub = w.makeHub({ workers: null });
    expect(await hub.send(O, 'billing', 'x')).toEqual({ ok: false, text: refusalText('no-agent', { who: 'billing/main' }) });
    expect(await hub.send(O, 'billing', 'x', { fresh: '' })).toEqual({ ok: false, text: refusalText('workers-off', { target: 'billing' }) });
    expect(benchSessions()).toEqual([]);
  });

  test('a lead starts a worker beside itself on its own box (its own send and receive switches, and mailStart)', async () => {
    await world(RECORD, { policies: { o: { send: true, receive: true, sendTo: ['b'] }, b: { receive: true, receiveFrom: ['o'] } } });
    // a bare name of its own box, with no other agent there
    const r = await w.hub.send(O, '.', 'help me');
    expect(r.ok, r.text).toBe(true);
    expect(w.store.thread(r.threadId)).toMatchObject({ starter: O, peer: { boxId: 'o', session: 'worker-api-1' } });
    // and a fresh one beside both
    const fresh = await w.hub.send(O, 'orders', 'and this', { fresh: 'api' });
    expect(fresh.ok, fresh.text).toBe(true);
    expect(peer(fresh)).toEqual({ boxId: 'o', session: 'worker-api-2' });
    // without its own receive switch, no thread to its own box, and no start
    await w.setPolicy('o', { send: true, sendTo: ['b'] });
    expect(await w.hub.send(O, '.', 'x', { fresh: '' })).toEqual({ ok: false, text: refusalText('receive-off', { target: '.' }) });
    expect(benchSessions()).toEqual(['worker-api-1', 'worker-api-2']);
  });

  test('own box, no other agent and no worker started: refused no-other-agent', async () => {
    await world({ ...RECORD, mailStart: false }, { policies: { o: { send: true, receive: true, sendTo: ['b'] }, b: { receive: true, receiveFrom: ['o'] } } });
    const r = await w.hub.send(O, '.', 'x');
    // the box is named by its label, not by what the caller typed; the log keeps what was typed
    expect(r).toEqual({ ok: false, text: 'refused: no other agent is running on orders' });
    expect(w.store.refusals()[0]).toMatchObject({ target: '.', reason: r.text });
    expect(await w.hub.send(O, 'ORDERS', 'x')).toEqual({ ok: false, text: refusalText('no-other-agent', { target: 'orders' }) });
  });
  test('the answer to a send that started a worker says it is starting', async () => {
    await world();
    const r = await w.hub.send(O, 'billing', 'x');
    expect(r.ok, r.text).toBe(true);
    expect(r.text).toBe(`Sent. Thread ${r.threadId}. queued: billing/worker-api-1 is starting`);
  });

  // A starter that runs `during()` while the real start is in flight, before it resolves.
  const inFlight = (during) => ({ start: async (...a) => { const res = await w.workers.start(...a); await during(); return res; } });

  test('the target box is removed while its worker starts: unknown-box, the worker stays up, no thread', async () => {
    await world();
    const hub = w.makeHub({ workers: inFlight(() => { w.boxes = w.boxes.filter((b) => b.id !== 'b'); }) });
    const r = await hub.send(O, 'billing', 'x');
    expect(r).toEqual({ ok: false, text: refusalText('unknown-box', { target: 'billing' }) });
    expect(benchSessions()).toEqual(['worker-api-1']);
    expect(w.store.threads()).toEqual([]);
    expect(w.store.refusals()[0]).toMatchObject({ from: O, target: 'billing', reason: r.text });
  });

  test('the target\'s receive switch goes off while its worker starts: refused with mayStart\'s code, no thread', async () => {
    await world();
    const hub = w.makeHub({ workers: inFlight(() => w.setPolicy('b', { receive: false, receiveFrom: ['o'] })) });
    const r = await hub.send(O, 'billing', 'x', { fresh: '' });
    expect(r).toEqual({ ok: false, text: refusalText('receive-off', { target: 'billing' }) });
    expect(benchSessions()).toEqual(['worker-api-1']);
    expect(w.store.threads()).toEqual([]);
  });

  test('the start refusals name the box by its label, not what was typed; the log keeps what was typed', async () => {
    await world(RECORD, { policies: { o: { send: true, receive: true, sendTo: ['b'] }, b: { receive: true, receiveFrom: ['o'] } } });
    w.installed.delete('o');
    expect(await w.hub.send(O, '.', 'x', { fresh: '' })).toEqual({ ok: false, text: 'refused: agent messaging is not set up on orders; tell your operator' });
    w.installed.add('o');
    expect(await w.hub.send(O, ' Orders ', 'x', { fresh: 'nope' })).toEqual({ ok: false, text: refusalText('no-project', { target: 'orders', project: 'nope' }) });
    await w.workerStore.set('o', { mailStart: false, projects: [] });
    await w.workerStore.set('b', { mailStart: false, projects: [] });
    expect(await w.hub.send(O, '.', 'x', { fresh: '' })).toEqual({ ok: false, text: 'refused: orders does not start agents on request' });
    expect(await w.hub.send(O, 'BILLING', 'x', { fresh: '' })).toEqual({ ok: false, text: refusalText('workers-off', { target: 'billing' }) });
    expect(w.store.refusals().map((r) => r.target)).toEqual(['BILLING', '.', ' Orders ', '.']); // newest first
  });

  test('a worker store whose read rejects: the box does not start agents, and one line is logged per failed read', async () => {
    await world(RECORD, { policies: { o: { send: true, receive: true, sendTo: ['b'] }, b: { receive: true, receiveFrom: ['o'] } } });
    const c = counting();
    const hub = w.makeHub({ workers: c, workerStore: { get: async () => { throw new Error('disk gone'); } } });
    const logged = [];
    const saved = console.error;
    console.error = (...a) => { logged.push(a.join(' ')); };
    try {
      expect(await hub.send(O, 'billing', 'x')).toEqual({ ok: false, text: refusalText('no-agent', { who: 'billing/main' }) });
      expect(await hub.send(O, '.', 'x')).toEqual({ ok: false, text: refusalText('no-other-agent', { target: 'orders' }) });
      expect(await hub.send(O, 'billing', 'x', { fresh: '' })).toEqual({ ok: false, text: refusalText('workers-off', { target: 'billing' }) });
      expect(logged).toHaveLength(3);
      for (const line of logged) expect(line).toMatch(/^\[tmuxifier\] agent workers: .*disk gone$/);
    } finally {
      console.error = saved;
    }
    expect(c.calls).toBe(0);
    expect(benchSessions()).toEqual([]);
  });

  test('mailStart on but no projects: a bare send is no-agent, fresh "" is workers-off, a named project is no-project', async () => {
    await world({ mailStart: true, projects: [] }, { policies: { o: { send: true, receive: true, sendTo: ['b'] }, b: { receive: true, receiveFrom: ['o'] } } });
    const c = counting();
    const hub = w.makeHub({ workers: c });
    expect(await hub.send(O, 'billing', 'x')).toEqual({ ok: false, text: refusalText('no-agent', { who: 'billing/main' }) });
    expect(await hub.send(O, '.', 'x')).toEqual({ ok: false, text: refusalText('no-other-agent', { target: 'orders' }) });
    expect(await hub.send(O, 'billing', 'x', { fresh: '' })).toEqual({ ok: false, text: refusalText('workers-off', { target: 'billing' }) });
    expect(c.calls).toBe(0);
    expect(await hub.send(O, 'billing', 'x', { fresh: 'web' })).toEqual({ ok: false, text: refusalText('no-project', { target: 'billing', project: 'web' }) });
    expect(benchSessions()).toEqual([]);
    expect(w.store.threads()).toEqual([]);
  });
});

// A worker that does not come up (agent workers spec 5.6): every `boxChanged` of the box looks at
// each start the hub made there. A marker means it is up; 30 s with the session not listed, or
// listed with a pane that does not run claude, closes its threads; 60 s listed on claude with no
// marker reads as stuck at a start-up prompt. No listing changes nothing.
describe('agentMailHub: a worker that does not come up', () => {
  let w;
  const WORKER = { boxId: 'b', session: 'worker-api-1' };
  const RECORD = { mailStart: true, projects: [{ name: 'api' }] };
  const FAILED = 'closed: the new agent did not start; tell your operator';
  const STARTING = 'queued: billing/worker-api-1 is starting';
  const STUCK = 'queued: billing/worker-api-1 is waiting for its operator at a start-up prompt';

  beforeEach(async () => {
    w = await createMailHarness({}, { workers: { b: RECORD }, installed: ['b'], sessions: { b: [pane('main', 'zsh')] } });
    w.marks.b = {};
  });
  afterEach(async () => { await w.cleanup(); });

  const status = (r) => w.hub.threadStatus(w.store.thread(r.threadId), 'starter');
  const state = (r) => w.store.thread(r.threadId).state;
  const at = (seconds, sessions) => {
    w.clock = start + seconds * 1000;
    if (sessions === null) delete w.sessions.b;
    else if (sessions) w.sessions.b = sessions;
    w.hub.boxChanged('b');
  };
  let start;
  const send = async (body = 'build it', opts) => {
    const r = await w.hub.send(O, 'billing', body, opts);
    expect(r.ok, r.text).toBe(true);
    start = start ?? w.clock;
    return r;
  };
  beforeEach(() => { start = undefined; });

  test('the thresholds', () => {
    expect(WORKER_FAIL_MS).toBe(30000);
    expect(WORKER_STUCK_MS).toBe(60000);
  });

  test('too young to judge (+5 s, not listed): the thread stays open, starting', async () => {
    const r = await send();
    at(5, [pane('main', 'zsh')]);
    expect(state(r)).toBe('open');
    expect(status(r)).toBe(STARTING);
    expect(w.store.refusals()).toEqual([]);
  });

  test('a stale listing first seen at +35 s does not close; a second failing look does', async () => {
    const r = await send();
    at(35, [pane('main', 'zsh')]); // e.g. a sweep that read the box before the start
    expect(state(r)).toBe('open');
    expect(status(r)).toBe(STARTING);
    expect(w.store.refusals()).toEqual([]);
    at(36, [pane('main', 'zsh')]);
    expect(w.store.thread(r.threadId)).toMatchObject({ state: 'closed', reason: WORKER_FAILED_REASON });
    expect(w.store.refusals()).toEqual([{ at: w.clock, from: O, target: 'billing', reason: FAILED }]);
  });

  test('a failing look, then the session listed on claude: cleared; a later single failing look does not close', async () => {
    const r = await send();
    at(35, [pane('main', 'zsh')]);
    at(36, [pane('main', 'zsh'), pane('worker-api-1', 'claude')]);
    at(37, [pane('main', 'zsh')]);
    expect(state(r)).toBe('open');
    at(38, [pane('main', 'zsh')]);
    expect(state(r)).toBe('closed');
  });

  test('a failing look, then no listing: not closed, and cleared', async () => {
    const r = await send();
    at(35, [pane('main', 'zsh')]);
    at(36, null);
    expect(state(r)).toBe('open');
    at(37, [pane('main', 'zsh')]);
    expect(state(r)).toBe('open');
    at(38, [pane('main', 'zsh')]);
    expect(state(r)).toBe('closed');
  });

  test('+31 s, not listed on two looks: closed "worker did not start", the held wait ends with it, one refusal logged', async () => {
    const r = await send();
    const wait = w.hub.waitReplies(O, [r.threadId], 60000);
    await new Promise((res) => setImmediate(res)); // the wait is held
    at(31, [pane('main', 'zsh')]);
    expect(state(r)).toBe('open');
    at(32, [pane('main', 'zsh')]);
    expect(w.store.thread(r.threadId)).toMatchObject({ state: 'closed', reason: WORKER_FAILED_REASON });
    expect(await wait).toEqual({ got: false, text: `thread ${r.threadId}: ${FAILED}` });
    expect(w.store.refusals()).toEqual([{ at: w.clock, from: O, target: 'billing', reason: FAILED }]);
    // the entry is gone: later looks close and log nothing more
    at(40, [pane('main', 'zsh')]);
    at(41, [pane('main', 'zsh')]);
    expect(w.store.refusals()).toHaveLength(1);
  });

  test('+31 s, listed with a shell pane on two looks: the same close; listed on claude: still open', async () => {
    const one = await send('one', { fresh: '' });
    at(31, [pane('main', 'zsh'), pane('worker-api-1', 'zsh')]);
    at(32, [pane('main', 'zsh'), pane('worker-api-1', 'zsh')]);
    expect(state(one)).toBe('closed');
    expect(w.store.thread(one.threadId).reason).toBe(WORKER_FAILED_REASON);

    start = undefined;
    const two = await send('two', { fresh: '' });
    const two2 = w.store.thread(two.threadId).peer.session;
    at(31, [pane('main', 'zsh'), pane('worker-api-1', 'zsh'), pane(two2, 'claude')]);
    at(32, [pane('main', 'zsh'), pane('worker-api-1', 'zsh'), pane(two2, 'claude')]);
    expect(state(two)).toBe('open');
    expect(w.hub.threadStatus(w.store.thread(two.threadId), 'starter')).toBe(`queued: billing/${two2} is starting`);
  });

  test('+61 s, listed on claude with no marker: stuck at a start-up prompt; a marker later delivers', async () => {
    const r = await send();
    at(61, [pane('main', 'zsh'), pane('worker-api-1', 'claude')]);
    expect(state(r)).toBe('open');
    expect(status(r)).toBe(STUCK);
    expect(w.hub.threadStatus(w.store.thread(r.threadId), 'operator')).toBe(STUCK);

    w.marks.b = { 'worker-api-1': mark('ready', 'start') };
    at(90);
    const got = await w.hub.waitMail(WORKER, '%3');
    const m = w.store.thread(r.threadId).messages[0];
    expect(got.messageId).toBe(m.id);
    expect(await w.hub.ack(WORKER, m.id)).toBe(true);
    expect(w.store.thread(r.threadId).messages[0].state).toBe('delivered');
  });

  test('a pane mark naming the worker session means up, on whichever pane it is', async () => {
    const r = await send();
    delete w.sessions.b;
    w.panes.b = [paneRow('main', '%1', 'zsh'), paneRow('worker-api-1', '%3', 'zsh'), paneRow('worker-api-1', '%4', 'claude', { active: false })];
    w.paneMarks.b = { '%4': paneMark('worker-api-1', 'working') };
    at(2);
    w.paneMarks.b = {};
    w.panes.b = [paneRow('main', '%1', 'zsh')];
    at(45);
    at(46);
    expect(state(r)).toBe('open');
    expect(status(r)).toBe('queued: billing/worker-api-1 is not running an agent');
  });

  test('on claude is any pane of the worker session, not only its active one', async () => {
    const r = await send();
    delete w.sessions.b;
    w.paneMarks.b = {};
    // the active pane is a shell (the operator split the window); claude runs behind it
    w.panes.b = [paneRow('main', '%1', 'zsh'), paneRow('worker-api-1', '%3', 'zsh'), paneRow('worker-api-1', '%4', 'claude', { active: false })];
    at(31);
    at(32);
    expect(state(r)).toBe('open');
    expect(status(r)).toBe(STARTING);
    at(61);
    expect(status(r)).toBe(STUCK);
    // and with no pane on claude, two looks close it
    w.panes.b = [paneRow('main', '%1', 'zsh'), paneRow('worker-api-1', '%3', 'zsh'), paneRow('worker-api-1', '%4', 'bash', { active: false })];
    at(62);
    expect(state(r)).toBe('open');
    at(63);
    expect(w.store.thread(r.threadId)).toMatchObject({ state: 'closed', reason: WORKER_FAILED_REASON });
  });

  test('a marker at +2 s drops the entry: a later listing without the session closes nothing', async () => {
    const r = await send();
    w.marks.b = { 'worker-api-1': mark('working') };
    at(2, [pane('main', 'zsh'), pane('worker-api-1', 'claude')]);
    w.marks.b = {};
    at(45, [pane('main', 'zsh')]);
    at(46, [pane('main', 'zsh')]);
    expect(state(r)).toBe('open');
    expect(status(r)).toBe('queued: billing/worker-api-1 is not running an agent');
    expect(w.store.refusals()).toEqual([]);
  });

  test('no listing (+90 s): nothing changes; the next two listings decide', async () => {
    const r = await send();
    at(90, null);
    expect(state(r)).toBe('open');
    expect(status(r)).toBe(STARTING);
    at(91, [pane('main', 'zsh')]);
    at(92, [pane('main', 'zsh')]);
    expect(state(r)).toBe('closed');
  });

  test('an entry holding two threads (two bare sends joined): both close, one refusal each', async () => {
    const one = await send('one');
    const two = await send('two');
    expect(w.store.thread(two.threadId).peer).toEqual(WORKER);
    at(31, [pane('main', 'zsh')]);
    at(32, [pane('main', 'zsh')]);
    expect(state(one)).toBe('closed');
    expect(state(two)).toBe('closed');
    expect(w.store.refusals().map((x) => x.reason)).toEqual([FAILED, FAILED]);
  });

  test('a thread the operator stopped before the second failing look: no refusal is logged for it', async () => {
    const r = await send();
    at(31, [pane('main', 'zsh')]);
    expect(await w.hub.closeThread(r.threadId)).toBe(true);
    at(32, [pane('main', 'zsh')]);
    expect(w.store.thread(r.threadId)).toMatchObject({ state: 'closed', reason: 'operator' });
    expect(w.store.refusals()).toEqual([]);
  });

  test('a bare send whose joined entry the second failing look drops while the send is in flight: refused start-failed, no thread', async () => {
    let armed = 0;
    let hub;
    hub = w.makeHub({
      listBoxes: async () => {
        if (armed > 0 && --armed === 0) {
          w.clock = start + 32000;
          hub.boxChanged('b'); // the second failing look, between the join and the thread
        }
        return w.boxes.map((b) => ({ ...b }));
      },
    });
    const one = await hub.send(O, 'billing', 'one');
    expect(one.ok, one.text).toBe(true);
    start = w.clock;
    w.clock = start + 31000;
    hub.boxChanged('b'); // the first failing look
    expect(w.store.thread(one.threadId).state).toBe('open');
    armed = 2; // send's own read of the boxes, then its read again after the join
    const two = await hub.send(O, 'billing', 'two');
    expect(two).toEqual({ ok: false, text: refusalText('start-failed', { target: 'billing' }) });
    expect(w.store.thread(one.threadId)).toMatchObject({ state: 'closed', reason: WORKER_FAILED_REASON });
    expect(w.store.threads()).toHaveLength(1);
    expect(w.store.refusals().map((x) => x.reason)).toEqual([two.text, FAILED]); // newest first
  });

  test('an entry holding no thread (the store filled after the start) is dropped under the same rules', async () => {
    let room = [true, false];
    const hub = w.makeHub({ store: { ...w.store, hasRoom: () => (room.length ? room.shift() : true) } });
    const full = await hub.send(O, 'billing', 'x');
    expect(full).toEqual({ ok: false, text: refusalText('store-full') });
    start = w.clock;
    w.clock = start + 31000;
    hub.boxChanged('b');
    hub.boxChanged('b'); // not listed on two looks: dropped, with nothing to close or log
    expect(w.store.refusals()).toHaveLength(1);
    // dropped, so a bare send no longer joins it: it starts worker-api-2 beside the leftover
    w.sessions.b = [pane('main', 'zsh'), pane('worker-api-1', 'zsh')];
    room = [];
    const r = await hub.send(O, 'billing', 'y');
    expect(r.ok, r.text).toBe(true);
    expect(w.store.thread(r.threadId).peer).toEqual({ boxId: 'b', session: 'worker-api-2' });
  });

  test('boxRemoved drops the box\'s starts: a re-added box of the same id does not join a ghost', async () => {
    const r = await send();
    await w.hub.boxRemoved('b');
    expect(w.store.thread(r.threadId).reason).toBe('box removed');
    const again = await w.hub.send(O, 'billing', 'y');
    expect(again.ok, again.text).toBe(true);
    expect(w.store.thread(again.threadId).peer).toEqual({ boxId: 'b', session: 'worker-api-2' });
  });

  test('a box removed while its bare start is under way: the start is not recorded, nothing joins it', async () => {
    const saved = w.boxes;
    let removeDuring = true;
    const hub = w.makeHub({
      workers: {
        start: async (...a) => {
          const res = await w.workers.start(...a);
          if (removeDuring) {
            removeDuring = false;
            w.boxes = saved.filter((b) => b.id !== 'b');
            await hub.boxRemoved('b');
          }
          return res;
        },
      },
    });
    expect(await hub.send(O, 'billing', 'x')).toEqual({ ok: false, text: refusalText('unknown-box', { target: 'billing' }) });
    w.boxes = saved; // re-added under the same id
    const r = await hub.send(O, 'billing', 'y');
    expect(r.ok, r.text).toBe(true);
    expect(w.store.thread(r.threadId).peer).toEqual({ boxId: 'b', session: 'worker-api-2' });
  });

  test('after a restart (a second hub, no entry): not running an agent; the marker and a waiter deliver', async () => {
    const r = await send();
    const hub2 = w.makeHub();
    expect(hub2.threadStatus(w.store.thread(r.threadId), 'starter', w.boxes)).toBe('queued: billing/worker-api-1 is not running an agent');
    w.clock = start + 120000;
    hub2.boxChanged('b');
    expect(state(r)).toBe('open');
    w.marks.b = { 'worker-api-1': mark('ready', 'start') };
    w.sessions.b = [pane('main', 'zsh'), pane('worker-api-1', 'claude')];
    hub2.boxChanged('b');
    const got = await hub2.waitMail(WORKER, '%3');
    const m = w.store.thread(r.threadId).messages[0];
    expect(got.messageId).toBe(m.id);
    expect(await hub2.ack(WORKER, m.id)).toBe(true);
    expect(w.store.thread(r.threadId).messages[0].state).toBe('delivered');
  });
});

// `tmx who` also lists the boxes a send could start an agent on (agent workers spec 5.3): one
// line each after the session rows, for a box the caller may send to that is reachable, whose
// record has `mailStart` on and at least one project, and whose mail tools are installed.
describe('agentMailHub: who lists boxes that can start an agent', () => {
  let w;
  const RECORD = { mailStart: true, projects: [{ name: 'api' }, { name: 'web' }] };
  const NOBODY = renderWho([]);
  const STARTER = 'billing  can start an agent (projects: api, web)';

  async function world(record = RECORD, extra = {}) {
    w = await createMailHarness({}, {
      workers: { b: record, o: record },
      installed: ['b', 'o'],
      sessions: { b: [], o: [pane('main', 'claude')] },
      ...extra,
    });
    w.marks.b = {};
    return w;
  }
  afterEach(async () => { if (w) await w.cleanup(); w = null; });
  const whoText = async () => {
    const r = await w.hub.who(O);
    expect(r.ok, r.text).toBe(true);
    return r.text;
  };

  test('a reachable box with no session, mailStart on and projects: a starter line, projects in order', async () => {
    await world();
    expect(await whoText()).toBe(STARTER);
    await w.workerStore.set('b', { mailStart: true, projects: [{ name: 'web', dir: '/opt/web' }, { name: 'api', dir: '/opt/billing-api' }, { name: 'ops', dir: '/opt/ops' }] });
    expect(await whoText()).toBe('billing  can start an agent (projects: web, api, ops)');
  });

  test('session rows come first, the starter line after them', async () => {
    await world();
    w.marks.b = { side: mark('ready'), main: mark('working') };
    expect((await whoText()).split('\n')).toEqual([
      'billing/main  working, not listening',
      'billing/side  idle, not listening',
      STARTER,
    ]);
  });

  test('mailStart off: no line', async () => {
    await world({ ...RECORD, mailStart: false });
    expect(await whoText()).toBe(NOBODY);
  });

  test('mail tools not installed on the box: no line', async () => {
    await world();
    w.installed.delete('b');
    expect(await whoText()).toBe(NOBODY);
    w.installed.add('b');
    expect(await whoText()).toBe(STARTER);
  });

  test('no project: no line, though mailStart is on', async () => {
    await world({ mailStart: true, projects: [] });
    expect(await whoText()).toBe(NOBODY);
  });

  test('a box with no worker record at all: no line', async () => {
    await world();
    await w.workerStore.removeBox('b');
    expect(await whoText()).toBe(NOBODY);
  });

  test('an unreachable box (its markers unknown): no line', async () => {
    await world();
    delete w.marks.b;
    expect(await whoText()).toBe(NOBODY);
  });

  test('a box the policy does not let the caller message: no line', async () => {
    await world();
    await w.setPolicy('b', { receive: false, receiveFrom: ['o'] });
    expect(await whoText()).toBe(NOBODY);
    await w.setPolicy('b', { receive: true, receiveFrom: [] });
    expect(await whoText()).toBe(NOBODY);
    await w.setPolicy('b', { receive: true, receiveFrom: ['o'] });
    expect(await whoText()).toBe(STARTER);
    await w.setPolicy('o', { send: false, sendTo: ['b'] });
    expect(await whoText()).toBe(NOBODY);
  });

  test('the caller\'s own box gets a line when its own two switches allow it', async () => {
    await world();
    expect(await whoText()).toBe(STARTER);
    await w.setPolicy('o', { send: true, receive: true, sendTo: ['b'] });
    expect((await whoText()).split('\n')).toEqual(['orders  can start an agent (projects: api, web)', STARTER]);
  });

  test('a worker store whose read rejects: no line, the session rows stay, one line logged per box read', async () => {
    await world();
    w.marks.b = { main: mark('ready') };
    const hub = w.makeHub({ workerStore: { get: async () => { throw new Error('disk gone'); } } });
    const logged = [];
    const saved = console.error;
    console.error = (...a) => { logged.push(a.join(' ')); };
    try {
      expect(await hub.who(O)).toEqual({ ok: true, text: 'billing/main  idle, not listening' });
    } finally {
      console.error = saved;
    }
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatch(/^\[tmuxifier\] agent workers: .*disk gone$/);
  });

  test('without a starter or a worker store: no line', async () => {
    await world();
    expect(await w.makeHub({ workers: null }).who(O)).toEqual({ ok: true, text: NOBODY });
    expect(await w.makeHub({ workerStore: null }).who(O)).toEqual({ ok: true, text: NOBODY });
  });
});

// Closing an idle worker (worker status notes spec 8.3, 8.4): the hub keeps, in memory, since when
// each worker session has looked quiet (`workerQuiet`: a claude pane, every mark naming it ready,
// its session row not attached), and closes a mail-started worker through the real starter's
// `close` on a worker bench once it has been quiet for the box's `closeIdleMin` minutes and its
// mail has too. The listings are the test's; the session, its origin mark and its clients are the
// bench's own.
describe('agentMailHub: closing an idle worker', () => {
  let w; let c; let ac;
  const MIN = 60_000;
  const W = { boxId: 'b', session: 'worker-api-1' };
  const RECORD = { projects: [{ name: 'api' }], mailStart: true, max: 3, closeIdleMin: 5 };
  const IDLE_CLOSED = `${statusPhrase('closed-worker-idle')}. ${WORKER_FRESH_ADVICE}`;

  // A starter that passes every call through to the harness's real one and keeps each close's
  // session and answer.
  const counting = () => {
    const k = { closes: [], answers: [] };
    k.start = (...a) => w.workers.start(...a);
    k.close = (...a) => {
      const p = w.workers.close(...a);
      k.closes.push(a[1]);
      p.then((res) => k.answers.push(res));
      return p;
    };
    return k;
  };

  beforeEach(async () => {
    w = await createMailHarness({ holdMs: 600_000 }, { workers: { b: RECORD }, installed: ['b'], sessions: { b: [pane('main', 'zsh')] } });
    w.marks.b = {};
    c = counting();
    w.hub = w.makeHub({ workers: c });
    ac = new AbortController();
  });
  afterEach(async () => { ac.abort(); await w.cleanup(); });

  const benchHas = (name) => {
    try {
      w.bench.tmux('has-session', '-t', `=${name}`);
      return true;
    } catch { return false; }
  };
  // The hub's close runs on its own: let it, and any close it started, finish.
  async function settle() {
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  }
  const look = async () => { w.look('b'); await settle(); };
  const listed = (attached = false) => [pane('main', 'zsh'), { name: 'worker-api-1', paneCmd: 'claude', attached }];
  const thread = (t) => w.store.thread(t);

  // O sends a fresh worker a task through the hub (origin `mail`); it comes up, its waiter takes
  // the task on %3 and acks, and it starts working on it. Returns the thread id.
  async function startWorker() {
    const r = await w.hub.send(O, 'billing', 'build the api', { fresh: '' });
    expect(r.ok, r.text).toBe(true);
    expect(thread(r.threadId).peer).toEqual(W);
    expect(benchHas('worker-api-1')).toBe(true);
    w.sessions.b = listed();
    w.marks.b = { 'worker-api-1': mark('ready', 'start') };
    const got = await w.hub.waitMail(W, '%3', ac.signal);
    expect(await w.hub.ack(W, got.messageId)).toBe(true);
    w.marks.b['worker-api-1'] = mark('working');
    await look(); // the marker drops the start's entry
    return r.threadId;
  }

  // The worker reports and ends its turn; the lead takes the report `readAfter` ms later. The
  // worker has looked quiet since the time returned.
  async function answered(t, readAfter = 0) {
    const rep = await w.hub.reply(W, t, 'done: the api is built');
    expect(rep.ok, rep.text).toBe(true);
    w.marks.b['worker-api-1'] = mark('ready');
    await look();
    const quietFrom = w.clock;
    w.clock += readAfter;
    await w.hub.read(O, t);
    expect(thread(t).messages.every((m) => m.state === 'delivered')).toBe(true);
    return quietFrom;
  }

  // Asked, and the worker was left as it is.
  const notClosedYet = (t) => {
    expect(benchHas('worker-api-1')).toBe(true);
    expect(thread(t).state).toBe('open');
    expect(w.closedWorkers).toEqual([]);
  };
  const notClosed = (t) => {
    expect(c.closes).toEqual([]);
    expect(benchHas('worker-api-1')).toBe(true);
    expect(thread(t).state).toBe('open');
    expect(w.closedWorkers).toEqual([]);
  };

  test('the retry interval of an attached answer', () => {
    expect(ATTACHED_RETRY_MS).toBe(300_000);
  });

  test('closes after 5 quiet minutes with an answered thread: the session is gone, the thread closed "worker closed", the box re-probed', async () => {
    const t = await startWorker();
    const from = await answered(t);
    w.clock = from + 5 * MIN - 1000;
    await look();
    expect(c.closes).toEqual([]);
    w.clock = from + 5 * MIN;
    await look();
    expect(c.closes).toEqual(['worker-api-1']);
    expect(c.answers).toEqual([{ ok: true }]);
    expect(benchHas('worker-api-1')).toBe(false);
    expect(thread(t)).toMatchObject({ state: 'closed', reason: WORKER_CLOSED_REASON });
    expect(w.closedWorkers).toEqual(['b']);
    expect(w.hub.threadStatus(thread(t), 'operator')).toBe('closed: the worker was closed after sitting idle');
  });

  // Issues #45 and #49: a close never waits behind a start (agentWorkers.js). `held()` makes every
  // start script wait until its `release()`; closes run as they come.
  function held() {
    let release;
    const gate = new Promise((r) => { release = r; });
    w.beforeExec = (remote) => (remote.includes('WORKER-CLOSE:') ? undefined : gate);
    return () => { w.beforeExec = null; release(); };
  }
  const box = () => w.boxes.find((b) => b.id === 'b');
  // A second project, for a start that is not the worker under test.
  async function withWeb() {
    const record = await w.workerStore.get('b');
    const dir = path.join(w.bench.home, 'web');
    fs.mkdirSync(dir, { recursive: true });
    await w.workerStore.set('b', { ...record, projects: [...record.projects, { name: 'web', dir }] });
  }

  test('a close asked while a start of the box runs is busy: the worker stays, takes mail again, and the next look closes it', async () => {
    await withWeb();
    const t = await startWorker();
    const from = await answered(t);
    w.clock = from + 5 * MIN;
    const release = held();
    const opStart = w.workers.start(box(), { project: 'web' });
    await settle();
    await look();
    expect(c.closes).toEqual(['worker-api-1']);
    expect(c.answers).toEqual([{ ok: false, code: 'busy' }]);
    notClosedYet(t);
    release();
    expect(await opStart).toMatchObject({ ok: true, session: 'worker-web-1' });
    w.clock += 30_000;
    await look();
    expect(c.answers).toEqual([{ ok: false, code: 'busy' }, { ok: true }]);
    expect(benchHas('worker-api-1')).toBe(false);
    expect(thread(t)).toMatchObject({ state: 'closed', reason: WORKER_CLOSED_REASON });
  });

  // The whole of issue #49: the old worker-api-1 sits idle with its thread closed by the operator,
  // so nothing reserves the name. A fresh send waits behind an operator's start; the look that finds
  // the old worker idle asks for its close; the old worker ends by itself; the send's start then
  // puts a new worker under the name. The close must not reach that one.
  test('a close asked for a name that a start ahead of it then hands out again never closes the new worker', async () => {
    await withWeb();
    const t = await startWorker();
    const from = await answered(t);
    expect(await w.hub.closeThread(t)).toBe(true);
    expect(w.hub.openWorkerNames('b')).toEqual([]);
    w.clock = from + 5 * MIN;

    const release = held();
    const opStart = w.workers.start(box(), { project: 'web' });
    const sent = w.hub.send(O, 'billing', 'the second task', { fresh: '' });
    await settle();
    await look(); // the listing still shows the old worker, idle five minutes
    expect(c.closes).toEqual(['worker-api-1']);
    // it ends by itself, and the read that shows so is applied before the hub looks again
    w.bench.tmux('kill-session', '-t', '=worker-api-1');
    w.sessions.b = [pane('main', 'zsh')];
    w.marks.b = {};
    release();
    expect(await opStart).toMatchObject({ ok: true, session: 'worker-web-1' });
    const r = await sent;
    await settle();

    expect(r.ok, r.text).toBe(true);
    expect(thread(r.threadId)).toMatchObject({ state: 'open', peer: W });
    expect(benchHas('worker-api-1')).toBe(true);
    expect(c.answers).toEqual([{ ok: false, code: 'busy' }]);
    // the new worker comes up and takes the task
    w.sessions.b = [pane('main', 'zsh'), pane('worker-api-1', 'claude'), pane('worker-web-1', 'claude')];
    w.marks.b = { 'worker-api-1': mark('ready', 'start') };
    const got = await w.hub.waitMail(W, '%4', ac.signal);
    expect(got.messageId).toBe(thread(r.threadId).messages[0].id);
  });

  test('the setting off (null) prevents it', async () => {
    const t = await startWorker();
    const from = await answered(t);
    await w.workerStore.set('b', { ...(await w.workerStore.get('b')), closeIdleMin: null });
    w.clock = from + 30 * MIN;
    await look();
    notClosed(t);
  });

  test('quiet for 4 min 59 s prevents it', async () => {
    const t = await startWorker();
    const from = await answered(t);
    w.clock = from + 5 * MIN - 1000;
    await look();
    notClosed(t);
  });

  test('a working mark prevents it', async () => {
    const t = await startWorker();
    const from = await answered(t);
    w.marks.b['worker-api-1'] = mark('working');
    w.clock = from + 5 * MIN;
    await look();
    notClosed(t);
  });

  test('attached: true in the session row prevents it', async () => {
    const t = await startWorker();
    const from = await answered(t);
    w.sessions.b = listed(true);
    w.clock = from + 5 * MIN;
    await look();
    notClosed(t);
  });

  test('a queued message for it prevents it', async () => {
    const t = await startWorker();
    const from = await answered(t);
    // the lead asks for more; the worker has no waiter, so it stays queued
    expect((await w.hub.reply(O, t, 'and the docs?')).ok).toBe(true);
    w.clock = from + 30 * MIN;
    await look();
    notClosed(t);
  });

  test('its own report, not yet taken by a lead that still runs an agent, prevents it', async () => {
    const t = await startWorker();
    expect((await w.hub.reply(W, t, 'done: the api is built')).ok).toBe(true);
    w.marks.b['worker-api-1'] = mark('ready');
    await look();
    w.clock += 30 * MIN;
    await look();
    notClosed(t);
    expect(thread(t).messages.at(-1).state).toBe('queued');
  });

  // Issue #43, the report half. A report the worker sent holds it open only while its lead can still
  // be expected to take it: the lead's session runs an agent, and the report is under 24 h old. Then
  // the worker closes like any idle one, and the close keeps the report for the lead.
  const DAY = 24 * 60 * MIN;
  const report = (t) => thread(t).messages.find((m) => m.from === 'peer' && m.kind !== 'note');
  // The worker reports and goes quiet; nobody takes the report. Returns when.
  async function reported(t, files = []) {
    const rep = await w.hub.reply(W, t, 'done: the api is built', { files });
    expect(rep.ok, rep.text).toBe(true);
    w.marks.b['worker-api-1'] = mark('ready');
    await look();
    return w.clock;
  }
  // The lead's session (orders/main) runs no agent any more: no marker names it, its pane is a shell.
  const leadGone = () => { w.marks.o = {}; w.panes.o = [paneRow('main', '%1', 'zsh')]; };
  const leadBack = (state = 'working') => { w.marks.o = { main: mark(state) }; delete w.panes.o; };
  const closedKeepingTheReport = (t) => {
    expect(c.closes).toEqual(['worker-api-1']);
    expect(benchHas('worker-api-1')).toBe(false);
    expect(thread(t)).toMatchObject({ state: 'closed', reason: WORKER_CLOSED_REASON });
    expect(report(t).state).toBe('queued');
  };

  test('the lead gone for the box\'s idle minutes: the worker closes, the report is kept, and the lead is handed it when its session runs an agent again', async () => {
    const t = await startWorker();
    const from = await reported(t);
    w.clock = from + MIN;
    leadGone();
    w.look('o'); // first seen gone, one minute after the report
    w.clock = from + 6 * MIN - 1000;
    w.look('o');
    await look();
    notClosed(t);
    w.clock = from + 6 * MIN;
    w.look('o');
    await look();
    closedKeepingTheReport(t);
    expect(w.closedWorkers).toEqual(['b']);
    expect(w.hub.openWorkerNames('b')).toEqual([]);

    leadBack('ready');
    const got = await w.hub.waitMail(O, '%1', ac.signal);
    expect(got.messageId).toBe(report(t).id);
    expect(got.text).toContain('done: the api is built');
    expect(await w.hub.ack(O, got.messageId)).toBe(true);
    expect(report(t).state).toBe('delivered');
    const read = (await w.hub.read(O, t)).text;
    expect(read).toContain('done: the api is built');
    expect(read).toContain('closed: worker closed');
    expect(w.hub.threadStatus(thread(t), 'starter')).toContain('closed: the worker was closed after sitting idle');
  });

  test('a lead back inside those minutes starts the count over', async () => {
    const t = await startWorker();
    const from = await reported(t);
    leadGone();
    w.look('o');
    w.clock = from + 3 * MIN;
    leadBack();
    w.look('o');
    w.clock = from + 4 * MIN;
    leadGone();
    w.look('o');
    w.clock = from + 8 * MIN;
    w.look('o');
    await look();
    notClosed(t);
    w.clock = from + 9 * MIN;
    w.look('o');
    await look();
    closedKeepingTheReport(t);
  });

  test('looks at one read of the lead\'s box judge nothing: it takes a newer read', async () => {
    const t = await startWorker();
    const from = await reported(t);
    leadGone();
    w.look('o');
    w.clock = from + 10 * MIN;
    w.hub.boxChanged('o'); // the same read, looked at again
    await look();
    notClosed(t);
    w.look('o');
    await look();
    closedKeepingTheReport(t);
  });

  test('an unreachable lead box, or a lead still starting (an agent pane, no marker yet), is not gone', async () => {
    const t = await startWorker();
    const from = await reported(t);
    delete w.marks.o; // unreachable
    w.look('o');
    w.clock = from + 10 * MIN;
    w.look('o');
    await look();
    notClosed(t);
    w.marks.o = {};
    w.panes.o = [paneRow('main', '%1', 'claude')];
    w.look('o');
    w.clock = from + 20 * MIN;
    w.look('o');
    await look();
    notClosed(t);
  });

  test('a lead that still runs an agent and never takes the report: held for 24 h, then closed, the report and its file kept', async () => {
    const t = await startWorker();
    const fid = await w.stage(W, 'api.patch', Buffer.from('diff --git a/x b/x\n'));
    const from = await reported(t, [fid]);
    w.clock = from + DAY - 1000;
    w.look('o');
    await look();
    notClosed(t);
    w.clock = from + DAY;
    await look();
    closedKeepingTheReport(t);
    expect(await w.hub.fetchFile(O, fid)).toMatchObject({ ok: true, name: 'api.patch' });
    w.marks.o.main = mark('ready');
    expect((await w.hub.waitMail(O, '%1', ac.signal)).messageId).toBe(report(t).id);
  });

  test('the name handed out again while the report waits: the lead still gets the old worker\'s report, the new worker none of it', async () => {
    const t = await startWorker();
    const from = await reported(t);
    leadGone();
    w.look('o');
    w.clock = from + 5 * MIN;
    w.look('o');
    await look();
    closedKeepingTheReport(t);
    w.sessions.b = [pane('main', 'zsh')];
    w.marks.b = {};
    await look();
    leadBack();
    const r = await w.hub.send(O, 'billing', 'the next task', { fresh: '' });
    expect(r.ok, r.text).toBe(true);
    expect(thread(r.threadId).peer).toEqual(W);
    expect(thread(t).peer).toEqual({ ...W, gone: true });
    expect(report(t).state).toBe('queued');
    w.sessions.b = listed();
    w.marks.b = { 'worker-api-1': mark('ready', 'start') };
    expect((await w.hub.read(W, t)).ok).toBe(false);
    expect((await w.hub.waitMail(W, '%4', ac.signal)).messageId).toBe(thread(r.threadId).messages[0].id);
    w.marks.o.main = mark('ready');
    expect((await w.hub.waitMail(O, '%1', ac.signal)).messageId).toBe(report(t).id);
  });

  test('the thread\'s last delivery 4 minutes ago prevents it; a minute later it closes', async () => {
    const t = await startWorker();
    const from = await answered(t, 1 * MIN);
    w.clock = from + 5 * MIN;
    await look();
    notClosed(t);
    w.clock = from + 6 * MIN;
    await look();
    expect(c.closes).toEqual(['worker-api-1']);
    expect(thread(t).reason).toBe(WORKER_CLOSED_REASON);
  });

  test('the worker waiting on a thread it started prevents it', async () => {
    await w.setPolicy('b', { send: true, receive: true, receiveFrom: ['o'] });
    const t = await startWorker();
    // it hands part of the work to billing/main, which takes it and works on it
    w.marks.b.main = mark('working');
    const sub = await w.hub.send(W, './main', 'review the schema');
    expect(sub.ok, sub.text).toBe(true);
    await w.hub.read(B, sub.threadId);
    expect(thread(sub.threadId).messages[0].state).toBe('delivered');
    const from = await answered(t);
    w.clock = from + 30 * MIN;
    await look();
    notClosed(t);
    expect(thread(sub.threadId).state).toBe('open');
  });

  test('a starts entry for the session prevents it (one recorded while the close was being decided)', async () => {
    let room = [];
    let fake = false;
    let armed = false;
    const k = counting();
    k.start = (...a) => (fake ? Promise.resolve({ ok: true, session: 'worker-api-1', project: 'api', trust: null }) : w.workers.start(...a));
    const hub = w.makeHub({
      workers: k,
      store: { ...w.store, hasRoom: () => (room.length ? room.shift() : true) },
      listBoxes: async () => {
        if (armed) {
          // A send starts "worker-api-1" again while the hub reads the boxes for its close: the
          // store fills after the start, so the send leaves a starts entry and no thread.
          armed = false;
          fake = true;
          room = [true, false];
          expect(await hub.send(O, 'billing', 'more', { fresh: '' })).toEqual({ ok: false, text: refusalText('store-full') });
        }
        return w.boxes.map((b) => ({ ...b }));
      },
    });
    w.hub = hub;
    c = k;
    const t = await startWorker();
    const from = await answered(t);
    w.clock = from + 5 * MIN;
    armed = true;
    await look();
    expect(fake).toBe(true);
    notClosed(t);
  });

  // A message that expects no reply (`tmx reply --no-reply`): once the worker has it nothing is
  // noted, so no note and no wait for the lead to take one stand before the close.
  describe('and the lead\'s last word', () => {
    // The worker has reported and its lead has read the report. The lead writes back, the worker's
    // waiter takes that on %3, and the worker ends the turn it started at once. Returns when.
    async function lastWord(t, text, opts) {
      const wait = w.hub.waitMail(W, '%3', ac.signal);
      const rep = await w.hub.reply(O, t, text, opts);
      expect(rep.ok, rep.text).toBe(true);
      expect(await w.hub.ack(W, (await wait).messageId)).toBe(true);
      expect(thread(t).messages.at(-1)).toMatchObject({ from: 'starter', state: 'delivered' });
      await look();
      return w.clock;
    }
    const notes = (t) => thread(t).messages.filter((m) => m.kind === 'note');

    test('sent with --no-reply: no note, and the worker is closed N minutes after taking it', async () => {
      const t = await startWorker();
      await answered(t);
      w.clock += 2 * MIN;
      const took = await lastWord(t, 'approved, nothing more', { noReply: true });
      for (let i = 1; i < 5; i++) {
        w.clock = took + i * MIN;
        await look();
        expect(notes(t)).toEqual([]);
        notClosed(t);
      }
      w.clock = took + 5 * MIN - 1000;
      await look();
      notClosed(t);
      w.clock = took + 5 * MIN;
      await look();
      expect(c.closes).toEqual(['worker-api-1']);
      expect(notes(t)).toEqual([]);
      expect(thread(t)).toMatchObject({ state: 'closed', reason: WORKER_CLOSED_REASON });
      expect(benchHas('worker-api-1')).toBe(false);
    });

    test('sent without it: the silent turn end is noted after a minute, and the note holds the worker until its lead takes it', async () => {
      const t = await startWorker();
      await answered(t);
      w.clock += 2 * MIN;
      const took = await lastWord(t, 'now the tests, please');
      w.clock = took + MIN;
      await look();
      expect(notes(t).map((n) => [n.note, n.state])).toEqual([['turn-ended', 'queued']]);
      w.clock = took + 30 * MIN;
      await look();
      notClosed(t);
    });
  });

  // Issue #43: an undelivered note used to hold its worker open for good when the lead's session
  // never took it. A note expires after 24 h (agentMailHub.js, "A note nobody takes expires").
  test('a silent worker whose lead never takes the note: held while the note waits, closed once the note has expired', async () => {
    const DAY = 24 * 60 * MIN;
    const t = await startWorker();
    w.marks.b['worker-api-1'] = mark('ready');
    await look();
    w.clock += MIN;
    await look();
    const note = () => thread(t).messages.find((m) => m.kind === 'note');
    expect(note()).toMatchObject({ note: 'turn-ended', state: 'queued' });
    const noted = note().at;
    w.clock = noted + DAY - 1000;
    w.look('o');
    await look();
    notClosed(t);
    expect(note().state).toBe('queued');
    w.clock = noted + DAY;
    w.look('o'); // the lead's box: the note is dropped there
    expect(note().state).toBe('dropped');
    await look();
    expect(c.closes).toEqual(['worker-api-1']);
    expect(benchHas('worker-api-1')).toBe(false);
    expect(thread(t)).toMatchObject({ state: 'closed', reason: WORKER_CLOSED_REASON });
    // the lead, should it come back, is handed nothing and reads the close
    w.marks.o.main = mark('ready');
    expect((await w.hub.inbox(O)).text).not.toContain('Tmuxifier');
    expect(w.hub.threadStatus(thread(t), 'starter')).toContain('closed: the worker was closed after sitting idle');
  });

  test('a turn longer than N that ends silently: no close at its first quiet look, the note at one minute, the close N minutes after the lead got it', async () => {
    const t = await startWorker(); // delivered, working
    for (let i = 1; i <= 10; i++) {
      w.clock += MIN;
      await look();
    }
    // the turn ends without a reply, ten minutes after the task was delivered
    w.marks.b['worker-api-1'] = mark('ready');
    await look();
    const from = w.clock;
    expect(c.closes).toEqual([]);
    w.clock = from + MIN;
    await look();
    const notes = thread(t).messages.filter((m) => m.kind === 'note');
    expect(notes.map((n) => n.note)).toEqual(['turn-ended']);
    expect(notes[0].state).toBe('queued');
    // still queued for the lead: nothing closes
    w.clock = from + 3 * MIN;
    await look();
    expect(c.closes).toEqual([]);
    await w.hub.inbox(O); // the lead reads the note at three minutes and does not ask again
    expect(thread(t).messages.at(-1).state).toBe('delivered');
    w.clock = from + 5 * MIN;
    await look();
    expect(c.closes).toEqual([]);
    w.clock = from + 8 * MIN - 1000;
    await look();
    expect(c.closes).toEqual([]);
    w.clock = from + 8 * MIN;
    await look();
    expect(c.closes).toEqual(['worker-api-1']);
    expect(thread(t).reason).toBe(WORKER_CLOSED_REASON);
  });

  test('attaching (the row attached for one look) restarts the quiet clock', async () => {
    const t = await startWorker();
    const from = await answered(t);
    w.clock = from + 3 * MIN;
    w.sessions.b = listed(true);
    await look();
    w.sessions.b = listed(false);
    w.clock = from + 4 * MIN;
    await look();
    w.clock = from + 8 * MIN;
    await look();
    notClosed(t);
    w.clock = from + 9 * MIN;
    await look();
    expect(c.closes).toEqual(['worker-api-1']);
  });

  test('an unreachable look (marks null) clears the quiet time', async () => {
    const t = await startWorker();
    const from = await answered(t);
    w.clock = from + 3 * MIN;
    const saved = w.marks.b;
    w.marks.b = null;
    await look();
    w.marks.b = saved;
    w.clock = from + 4 * MIN;
    await look();
    w.clock = from + 8 * MIN;
    await look();
    notClosed(t);
    w.clock = from + 9 * MIN;
    await look();
    expect(c.closes).toEqual(['worker-api-1']);
  });

  test('an incomplete listing clears the quiet time', async () => {
    const t = await startWorker();
    const from = await answered(t);
    w.clock = from + 3 * MIN;
    const saved = w.sessions.b;
    delete w.sessions.b;
    await look();
    w.sessions.b = saved;
    w.clock = from + 4 * MIN;
    await look();
    w.clock = from + 8 * MIN;
    await look();
    notClosed(t);
  });

  test('a hand-made worker-foo-1 with no origin mark: close runs once, answers not-mail, and no command runs again', async () => {
    const F = { boxId: 'b', session: 'worker-foo-1' };
    w.bench.tmux('new-session', '-d', '-s', 'worker-foo-1', path.join(w.bench.home, '.local', 'bin', 'claude'));
    w.sessions.b = [pane('main', 'zsh'), pane('worker-foo-1', 'claude')];
    w.marks.b = { 'worker-foo-1': mark('ready') };
    const got = w.hub.waitMail(F, '%4', ac.signal);
    const s = await w.hub.send(O, 'billing/worker-foo-1', 'look at this');
    expect(s.ok, s.text).toBe(true);
    expect(await w.hub.ack(F, (await got).messageId)).toBe(true);
    expect((await w.hub.reply(F, s.threadId, 'looked')).ok).toBe(true);
    await w.hub.read(O, s.threadId);
    await look();
    let runs = 0;
    const run = w.bench.run;
    w.bench.run = (...a) => { runs += 1; return run(...a); };
    w.clock += 5 * MIN;
    await look();
    expect(c.closes).toEqual(['worker-foo-1']);
    expect(c.answers).toEqual([{ ok: false, code: 'not-mail' }]);
    expect(runs).toBe(1);
    for (let i = 0; i < 10; i++) {
      w.clock += MIN;
      await look();
    }
    expect(runs).toBe(1);
    expect(c.closes).toEqual(['worker-foo-1']);
    expect(benchHas('worker-foo-1')).toBe(true);
    expect(thread(s.threadId).state).toBe('open');
    expect(w.closedWorkers).toEqual([]);
  });

  test('not-mail is forgotten once the session leaves a complete listing', async () => {
    w.bench.tmux('new-session', '-d', '-s', 'worker-foo-1', 'sleep 600');
    w.sessions.b = [pane('main', 'zsh'), pane('worker-foo-1', 'claude')];
    w.marks.b = { 'worker-foo-1': mark('ready') };
    await look();
    w.clock += 5 * MIN;
    await look();
    expect(c.answers).toEqual([{ ok: false, code: 'not-mail' }]);
    // an incomplete listing keeps the memory; a complete one without the session drops it
    delete w.sessions.b;
    await look();
    w.sessions.b = [pane('main', 'zsh'), pane('worker-foo-1', 'claude')];
    await look();
    w.clock += 5 * MIN;
    await look();
    expect(c.answers).toEqual([{ ok: false, code: 'not-mail' }]);
    w.sessions.b = [pane('main', 'zsh')];
    await look();
    w.bench.tmux('set-option', '-t', '=worker-foo-1:', '@tmuxifier-worker', 'mail');
    w.sessions.b = [pane('main', 'zsh'), pane('worker-foo-1', 'claude')];
    await look();
    w.clock += 5 * MIN;
    await look();
    expect(c.answers).toEqual([{ ok: false, code: 'not-mail' }, { ok: true }]);
    expect(benchHas('worker-foo-1')).toBe(false);
  });

  test('the box answers attached (a client the listing did not show): no second attempt for 5 minutes', async () => {
    const t = await startWorker();
    const from = await answered(t);
    const client = await attachClient(w.bench, 'worker-api-1');
    try {
      w.clock = from + 5 * MIN;
      await look();
      expect(c.answers).toEqual([{ ok: false, code: 'attached' }]);
      for (let i = 1; i <= 4; i++) {
        w.clock = from + 5 * MIN + i * MIN;
        await look();
      }
      w.clock = from + 10 * MIN - 1000;
      await look();
      expect(c.closes).toEqual(['worker-api-1']);
    } finally { client.kill('SIGKILL'); }
    await waitUntil(() => w.bench.tmux('display-message', '-p', '-t', '=worker-api-1:', '#{session_attached}').trim() === '0', 'the client to go');
    w.clock = from + 10 * MIN;
    await look();
    expect(c.answers).toEqual([{ ok: false, code: 'attached' }, { ok: true }]);
    expect(benchHas('worker-api-1')).toBe(false);
    expect(thread(t).reason).toBe(WORKER_CLOSED_REASON);
  });

  // Issue #46: the operator's grouped session holds the worker's window. The box refuses whether
  // or not a client is on it (the kill would not end the agent), and the hub waits as it does
  // for `attached`.
  test('the box answers shared (a grouped session holds its window): no second attempt for 5 minutes, closed once that session is gone', async () => {
    const t = await startWorker();
    const from = await answered(t);
    w.bench.tmux('new-session', '-d', '-s', 'mine', '-t', '=worker-api-1');
    w.clock = from + 5 * MIN;
    await look();
    expect(c.answers).toEqual([{ ok: false, code: 'shared' }]);
    for (let i = 1; i <= 4; i++) {
      w.clock = from + 5 * MIN + i * MIN;
      await look();
    }
    w.clock = from + 10 * MIN - 1000;
    await look();
    expect(c.closes).toEqual(['worker-api-1']);
    expect(benchHas('worker-api-1')).toBe(true);
    expect(thread(t).state).toBe('open');
    w.bench.tmux('kill-session', '-t', '=mine');
    w.clock = from + 10 * MIN;
    await look();
    expect(c.answers).toEqual([{ ok: false, code: 'shared' }, { ok: true }]);
    expect(benchHas('worker-api-1')).toBe(false);
    expect(thread(t).reason).toBe(WORKER_CLOSED_REASON);
  });

  test('an operator-origin worker with an old closed thread naming its reused name is not closed (not-mail)', async () => {
    // a thread to an earlier worker-api-1, stopped by the operator long ago
    w.sessions.b = listed();
    w.marks.b = { 'worker-api-1': mark('ready') };
    const old = await w.hub.send(O, 'billing/worker-api-1', 'old work');
    expect(old.ok, old.text).toBe(true);
    expect(await w.hub.closeThread(old.threadId)).toBe(true);
    w.marks.b = {};
    w.sessions.b = [pane('main', 'zsh')];
    w.clock += 60 * MIN;
    // the operator's Start: the same name, origin `operator`
    const box = w.boxes.find((b) => b.id === 'b');
    expect(await w.workers.start(box, { project: 'api' })).toMatchObject({ ok: true, session: 'worker-api-1' });
    w.sessions.b = listed();
    w.marks.b = { 'worker-api-1': mark('ready', 'start') };
    await look();
    w.clock += 5 * MIN;
    await look();
    expect(c.answers).toEqual([{ ok: false, code: 'not-mail' }]);
    w.clock += 10 * MIN;
    await look();
    expect(c.closes).toEqual(['worker-api-1']);
    expect(benchHas('worker-api-1')).toBe(true);
    expect(thread(old.threadId)).toMatchObject({ state: 'closed', reason: 'operator' });
  });

  test('with the worker closed, a reply by the lead reads the fresh-agent guidance; no note, nothing logged for the close', async () => {
    const t = await startWorker();
    const from = await answered(t);
    w.clock = from + 5 * MIN;
    await look();
    expect(thread(t).reason).toBe(WORKER_CLOSED_REASON);
    expect(thread(t).messages.filter((m) => m.kind === 'note')).toEqual([]);
    expect(w.store.refusals()).toEqual([]);
    // the gone session's later looks add nothing either
    w.sessions.b = [pane('main', 'zsh')];
    w.marks.b = {};
    for (let i = 0; i < 4; i++) { w.clock += MIN; await look(); }
    expect(thread(t).messages.filter((m) => m.kind === 'note')).toEqual([]);
    const r = await w.hub.reply(O, t, 'and the docs?');
    expect(r).toEqual({ ok: false, text: IDLE_CLOSED });
    expect(r.text).toContain(WORKER_FRESH_ADVICE);
  });

  test('the retry interval of a failed close', () => {
    expect(CLOSE_RETRY_MS).toBe(300_000);
  });

  test('a close that throws is logged once and asked again only after 5 minutes', async () => {
    const t = await startWorker();
    const from = await answered(t);
    const k = counting();
    let failing = true;
    k.close = (...a) => {
      k.closes.push(a[1]);
      const p = failing ? Promise.reject(new Error('ssh broke')) : w.workers.close(...a);
      p.then((res) => k.answers.push(res), () => k.answers.push('threw'));
      return p;
    };
    w.hub = w.makeHub({ workers: k });
    c = k;
    await look();
    const logged = [];
    const saved = console.error;
    console.error = (...a) => { logged.push(a.join(' ')); };
    try {
      w.clock = from + 5 * MIN;
      await look();
      expect(k.answers).toEqual(['threw']);
      for (let i = 1; i <= 4; i++) {
        w.clock = from + 5 * MIN + i * MIN;
        await look();
      }
      expect(k.closes).toEqual(['worker-api-1']);
      w.clock = from + 10 * MIN;
      await look();
      expect(k.answers).toEqual(['threw', 'threw']);
    } finally { console.error = saved; }
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatch(/^\[tmuxifier\] agent workers: closing the idle worker worker-api-1 on billing failed: ssh broke;/);
    failing = false;
    w.clock = from + 15 * MIN;
    await look();
    expect(k.answers).toEqual(['threw', 'threw', { ok: true }]);
    expect(thread(t).reason).toBe(WORKER_CLOSED_REASON);
  });

  test('a close the box answers close-failed is not asked again for 5 minutes and is logged once; another idle worker of the box is closed meanwhile', async () => {
    const webDir = path.join(w.bench.home, 'web');
    fs.mkdirSync(webDir, { recursive: true });
    const rec = await w.workerStore.get('b');
    await w.workerStore.set('b', { ...rec, projects: [...rec.projects, { name: 'web', dir: webDir }] });
    const WEB = { boxId: 'b', session: 'worker-web-1' };
    const t = await startWorker();
    const r = await w.hub.send(O, 'billing', 'build the web client', { fresh: 'web' });
    expect(r.ok, r.text).toBe(true);
    expect(thread(r.threadId).peer).toEqual(WEB);
    w.sessions.b = [...listed(), pane('worker-web-1', 'claude')];
    w.marks.b['worker-web-1'] = mark('ready', 'start');
    expect(await w.hub.ack(WEB, (await w.hub.waitMail(WEB, '%4', ac.signal)).messageId)).toBe(true);
    // both report and end their turns; the lead takes both reports
    expect((await w.hub.reply(W, t, 'the api is built')).ok).toBe(true);
    expect((await w.hub.reply(WEB, r.threadId, 'the web client is built')).ok).toBe(true);
    w.marks.b['worker-api-1'] = mark('ready');
    w.marks.b['worker-web-1'] = mark('ready');
    await look();
    const from = w.clock;
    await w.hub.read(O, t);
    await w.hub.read(O, r.threadId);
    // The close script of worker-api-1 exits non-zero on the box: the starter answers close-failed.
    const run = w.bench.run;
    let failing = true;
    w.bench.run = (shell, remote, opts) => (failing && remote.includes('kill-session') && remote.includes('worker-api-1') ? { code: 1, stdout: '' } : run(shell, remote, opts));
    const logged = [];
    const saved = console.error;
    console.error = (...a) => { logged.push(a.join(' ')); };
    try {
      w.clock = from + 5 * MIN;
      await look();
      expect(c.closes).toEqual(['worker-api-1']);
      expect(c.answers).toEqual([{ ok: false, code: 'close-failed' }]);
      w.clock = from + 6 * MIN;
      await look();
      expect(c.closes).toEqual(['worker-api-1', 'worker-web-1']);
      expect(c.answers[1]).toEqual({ ok: true });
      expect(benchHas('worker-web-1')).toBe(false);
      expect(thread(r.threadId).reason).toBe(WORKER_CLOSED_REASON);
      w.sessions.b = listed();
      delete w.marks.b['worker-web-1'];
      for (let i = 7; i <= 9; i++) {
        w.clock = from + i * MIN;
        await look();
      }
      w.clock = from + 10 * MIN - 1000;
      await look();
      expect(c.closes).toEqual(['worker-api-1', 'worker-web-1']);
      w.clock = from + 10 * MIN;
      await look();
      expect(c.closes).toEqual(['worker-api-1', 'worker-web-1', 'worker-api-1']);
      expect(c.answers[2]).toEqual({ ok: false, code: 'close-failed' });
    } finally {
      console.error = saved;
    }
    expect(logged).toEqual(['[tmuxifier] agent workers: closing the idle worker worker-api-1 on billing failed: close-failed; it is asked again every 5 minutes and not logged again']);
    failing = false;
    w.bench.run = run;
    w.clock = from + 15 * MIN;
    await look();
    expect(c.answers[3]).toEqual({ ok: true });
    expect(thread(t).reason).toBe(WORKER_CLOSED_REASON);
  });

  // Ruling R10's two halves together: the hub's openWorkerNames and the starter's mailNames.
  test('a worker gone but not yet judged: a fresh send for its project inside the hold gets the next number and none of the old thread\'s mail', async () => {
    const t = await startWorker();
    // the worker's session ends on the box
    w.bench.tmux('kill-session', '-t', '=worker-api-1');
    w.sessions.b = [pane('main', 'zsh')];
    w.marks.b = {};
    await look();
    w.clock += 70_000; // past the starter's own memory of the start (START_MEMORY_MS)
    await look();
    expect(thread(t).state).toBe('open');
    const r = await w.hub.send(O, 'billing', 'build the api again', { fresh: '' });
    expect(r.ok, r.text).toBe(true);
    const W2 = { boxId: 'b', session: 'worker-api-2' };
    expect(thread(r.threadId).peer).toEqual(W2);
    expect(benchHas('worker-api-2')).toBe(true);
    // it comes up and listens: its own task only
    w.sessions.b = [pane('main', 'zsh'), pane('worker-api-2', 'claude')];
    w.marks.b = { 'worker-api-2': mark('ready', 'start') };
    const got = await w.hub.waitMail(W2, '%5', ac.signal);
    expect(got.messageId).toBe(thread(r.threadId).messages[0].id);
    const second = watch(w.hub.waitMail(W2, '%6', ac.signal));
    // the old worker is judged gone: its thread closes, and the lead is told
    w.clock += 60_000;
    await look();
    expect(thread(t)).toMatchObject({ state: 'closed', reason: WORKER_ENDED_REASON });
    expect(thread(t).messages.filter((m) => m.kind === 'note').map((n) => n.note)).toEqual(['agent-gone']);
    expect(second.done).toBe(false);
  });

  test('after an idle close the lead still fetches the file of the report it was delivered, and the fetch is logged', async () => {
    const t = await startWorker();
    const fid = await w.stage(W, 'fix.patch', Buffer.from('diff --git a/x b/x\n'));
    const rep = await w.hub.reply(W, t, 'done, patch attached', { files: [fid] });
    expect(rep.ok, rep.text).toBe(true);
    w.marks.b['worker-api-1'] = mark('ready');
    await look();
    const from = w.clock;
    await w.hub.read(O, t);
    w.clock = from + 5 * MIN;
    await look();
    expect(thread(t)).toMatchObject({ state: 'closed', reason: WORKER_CLOSED_REASON });
    const got = await w.hub.fetchFile(O, fid);
    expect(got).toMatchObject({ ok: true, name: 'fix.patch', path: w.files.pathOf(fid) });
    got.done();
    expect(w.store.findFile(fid).file).toMatchObject({ fetchCount: 1, fetches: [{ boxId: 'o', session: 'main', at: w.clock }] });
  });

  // A re-addressed box is another machine (CLAUDE.md): what the hub observed of the old one goes.
  test('a re-addressed box loses the hub\'s quiet time of its workers, and its threads are untouched', async () => {
    const t = await startWorker();
    const from = await answered(t);
    w.clock = from + 4 * MIN;
    await look();
    const before = structuredClone(thread(t));
    w.hub.boxReaddressed('b');
    expect(thread(t)).toEqual(before);
    w.clock = from + 5 * MIN;
    await look(); // quiet again from this look
    notClosed(t);
    w.clock = from + 10 * MIN - 1000;
    await look();
    expect(c.closes).toEqual([]);
    w.clock = from + 10 * MIN;
    await look();
    expect(c.closes).toEqual(['worker-api-1']);
  });

  test('a re-addressed box loses the hub\'s not-mail memory of its sessions', async () => {
    w.bench.tmux('new-session', '-d', '-s', 'worker-foo-1', 'sleep 600');
    w.sessions.b = [pane('main', 'zsh'), pane('worker-foo-1', 'claude')];
    w.marks.b = { 'worker-foo-1': mark('ready') };
    await look();
    w.clock += 5 * MIN;
    await look();
    expect(c.answers).toEqual([{ ok: false, code: 'not-mail' }]);
    w.clock += 5 * MIN;
    await look();
    expect(c.answers).toHaveLength(1);
    w.hub.boxReaddressed('b');
    await look(); // quiet again from this look
    expect(c.answers).toHaveLength(1);
    w.clock += 5 * MIN;
    await look();
    expect(c.answers).toEqual([{ ok: false, code: 'not-mail' }, { ok: false, code: 'not-mail' }]);
  });

  // A close under way (ruling R14): the starter's close waits for `release()` before it runs the
  // real one on the bench, so the test can act while the hub waits for the answer.
  const gated = () => {
    const k = counting();
    let open;
    const gate = new Promise((r) => { open = r; });
    k.release = () => open();
    k.close = (...a) => {
      k.closes.push(a[1]);
      const p = gate.then(() => w.workers.close(...a));
      p.then((res) => k.answers.push(res));
      return p;
    };
    w.hub = w.makeHub({ workers: k });
    c = k;
    return k;
  };
  // A second task to the worker on its own thread, which it takes on %3, answers, and the lead reads.
  async function secondTask() {
    w.marks.b['worker-api-1'] = mark('ready');
    const got = w.hub.waitMail(W, '%3', ac.signal);
    const s = await w.hub.send(O, 'billing/worker-api-1', 'and the client library');
    expect(s.ok, s.text).toBe(true);
    expect(await w.hub.ack(W, (await got).messageId)).toBe(true);
    expect((await w.hub.reply(W, s.threadId, 'the client is built')).ok).toBe(true);
    await w.hub.read(O, s.threadId);
    return s.threadId;
  }
  // The worker's idle close begins and waits at the gate; the worker's own waiter listens on %3.
  async function closeUnderWay(k, from) {
    const wake = watch(w.hub.waitMail(W, '%3', ac.signal));
    w.clock = from + 5 * MIN;
    await look();
    expect(k.closes).toEqual(['worker-api-1']);
    expect(k.answers).toEqual([]);
    return wake;
  }

  test('a reply sent while the close is under way stays queued and is not handed; once closed, its thread ends worker ended with the note, the other closes worker closed', async () => {
    const k = gated();
    const t = await startWorker();
    const other = await secondTask();
    const from = await answered(t);
    const wake = await closeUnderWay(k, from);
    const follow = await w.hub.reply(O, t, 'one more thing: update the docs');
    expect(follow.ok, follow.text).toBe(true);
    const fm = thread(t).messages.at(-1);
    w.clock += MIN;
    await look();
    expect(thread(t).messages.at(-1)).toMatchObject({ id: fm.id, state: 'queued' });
    expect(wake.done).toBe(false);
    w.marks.o.main = mark('ready');
    const leadWake = w.hub.waitMail(O, '%1', ac.signal);
    k.release();
    await settle();
    expect(k.answers).toEqual([{ ok: true }]);
    expect(benchHas('worker-api-1')).toBe(false);
    expect(thread(t)).toMatchObject({ state: 'closed', reason: WORKER_ENDED_REASON });
    expect(thread(t).messages.find((m) => m.id === fm.id).state).toBe('dropped');
    const notes = thread(t).messages.filter((m) => m.kind === 'note');
    expect(notes.map((n) => n.note)).toEqual(['agent-gone']);
    const got = await leadWake;
    expect(got).toEqual({
      messageId: notes[0].id,
      text: noteWake({ messageId: notes[0].id, note: 'agent-gone', who: 'billing/worker-api-1', threadId: t, delivered: false, worker: true }),
    });
    expect(got.text).toContain('was not delivered');
    expect(thread(other)).toMatchObject({ state: 'closed', reason: WORKER_CLOSED_REASON });
    expect(wake.done).toBe(false);
    expect(w.closedWorkers).toEqual(['b']);
  });

  test('a bare send during the close does not pick the session being closed', async () => {
    const k = gated();
    const t = await startWorker();
    const from = await answered(t);
    const wake = await closeUnderWay(k, from);
    const r = await w.hub.send(O, 'billing', 'a new task');
    expect(r.ok, r.text).toBe(true);
    expect(thread(r.threadId).peer).toEqual({ boxId: 'b', session: 'worker-api-2' });
    expect(wake.done).toBe(false);
    k.release();
    await settle();
    expect(k.answers).toEqual([{ ok: true }]);
    expect(thread(r.threadId).state).toBe('open');
  });

  test('a close that answers attached hands the reply that queued during it', async () => {
    const k = gated();
    const t = await startWorker();
    const from = await answered(t);
    const wake = await closeUnderWay(k, from);
    const follow = await w.hub.reply(O, t, 'one more thing: update the docs');
    expect(follow.ok, follow.text).toBe(true);
    const fm = thread(t).messages.at(-1);
    expect(wake.done).toBe(false);
    const client = await attachClient(w.bench, 'worker-api-1');
    try {
      k.release();
      await settle();
      expect(k.answers).toEqual([{ ok: false, code: 'attached' }]);
      expect(wake.done).toBe(true);
      expect(wake.value.messageId).toBe(fm.id);
      expect(thread(t).messages.at(-1)).toMatchObject({ id: fm.id, state: 'handed', handedPane: '%3' });
      expect(thread(t).state).toBe('open');
    } finally { client.kill('SIGKILL'); }
  });

  test('a second look while a close is under way starts no second close', async () => {
    const k = gated();
    const t = await startWorker();
    const from = await answered(t);
    await closeUnderWay(k, from);
    for (let i = 0; i < 5; i++) {
      w.clock += MIN;
      await look();
    }
    expect(k.closes).toEqual(['worker-api-1']);
    k.release();
    await settle();
    expect(k.answers).toEqual([{ ok: true }]);
    expect(k.closes).toEqual(['worker-api-1']);
  });

  // worker-api-1 hands part of its work to worker-web-1 (on the same box), which the test drives.
  const P = { boxId: 'b', session: 'worker-web-1' };
  async function delegate() {
    await w.setPolicy('b', { send: true, receive: true, receiveFrom: ['o'] });
    w.sessions.b = [...listed(), pane('worker-web-1', 'claude')];
    w.marks.b['worker-web-1'] = mark('working');
    const sub = await w.hub.send(W, './worker-web-1', 'write the tests');
    expect(sub.ok, sub.text).toBe(true);
    return sub.threadId;
  }
  // worker-web-1 ends; it is judged gone two reads later.
  async function delegateEnds() {
    w.sessions.b = listed();
    delete w.marks.b['worker-web-1'];
    await look();
    w.clock += 2 * MIN;
    await look();
  }

  test('an idle worker with a note kept for it on a closed thread is not closed until it has taken the note', async () => {
    const t = await startWorker();
    const sub = await delegate();
    const from = await answered(t);
    await delegateEnds();
    expect(thread(sub)).toMatchObject({ state: 'closed', reason: WORKER_ENDED_REASON });
    const kept = () => thread(sub).messages.find((m) => m.kind === 'note');
    expect(kept()).toMatchObject({ note: 'agent-gone', state: 'queued' });
    w.clock = from + 5 * MIN;
    for (let i = 0; i < 30; i++) {
      w.clock += MIN;
      await look();
    }
    notClosed(t);
    expect(kept().state).toBe('queued');
    await w.hub.inbox(W);
    expect(kept().state).toBe('delivered');
    const tookAt = w.clock;
    w.clock = tookAt + 5 * MIN - 1000;
    await look();
    expect(c.closes).toEqual([]);
    w.clock = tookAt + 5 * MIN;
    await look();
    expect(c.closes).toEqual(['worker-api-1']);
    expect(thread(t).reason).toBe(WORKER_CLOSED_REASON);
  });

  test('a worker idle-closed while a closed thread keeps an entry for it: the entry is dropped', async () => {
    const k = gated();
    const t = await startWorker();
    const sub = await delegate();
    await w.hub.read(P, sub);
    expect((await w.hub.reply(P, sub, 'the tests are written')).ok).toBe(true);
    await w.hub.read(W, sub);
    const from = await answered(t);
    await closeUnderWay(k, from);
    // worker-web-1 adds a line while the close waits, then ends
    expect((await w.hub.reply(P, sub, 'one more thing')).ok).toBe(true);
    const late = () => thread(sub).messages.at(-1);
    expect(late()).toMatchObject({ from: 'peer', state: 'queued' });
    await delegateEnds();
    expect(thread(sub)).toMatchObject({ state: 'closed', reason: WORKER_ENDED_REASON });
    expect(late().state).toBe('queued');
    k.release();
    await settle();
    expect(k.answers).toEqual([{ ok: true }]);
    expect(late().state).toBe('dropped');
    expect(w.hub.openWorkerNames('b')).toEqual([]);
  });

  // A worker close keeps what the worker's side had sent, for the thread's starter. Where the worker
  // closed IS the starter, nothing may be kept: it would be for the next holder of its name.
  test('a reply to a thread the worker itself started, arriving during its close, is dropped with the close', async () => {
    const k = gated();
    const t = await startWorker();
    const sub = await delegate();
    await w.hub.read(P, sub);
    expect((await w.hub.reply(P, sub, 'the tests are written')).ok).toBe(true);
    await w.hub.read(W, sub);
    const from = await answered(t);
    await closeUnderWay(k, from);
    expect((await w.hub.reply(P, sub, 'one more thing')).ok).toBe(true);
    const late = () => thread(sub).messages.at(-1);
    expect(late()).toMatchObject({ from: 'peer', state: 'queued' });
    k.release();
    await settle();
    expect(k.answers).toEqual([{ ok: true }]);
    expect(thread(sub)).toMatchObject({ state: 'closed', reason: WORKER_CLOSED_REASON });
    expect(late().state).toBe('dropped');
    expect(w.hub.openWorkerNames('b')).toEqual([]);
  });

  test('the box removed during the close: the answer writes nothing back', async () => {
    const k = gated();
    const t = await startWorker();
    const from = await answered(t);
    await closeUnderWay(k, from);
    w.boxes = w.boxes.filter((b) => b.id !== 'b');
    await w.hub.boxRemoved('b');
    expect(thread(t)).toMatchObject({ state: 'closed', reason: 'box removed' });
    k.release();
    await settle();
    expect(k.answers).toEqual([{ ok: true }]);
    expect(thread(t)).toMatchObject({ state: 'closed', reason: 'box removed' });
    expect(w.closedWorkers).toEqual([]);
  });
});

// The names a new worker must not take (spec 7.4, ruling R10): a worker-shaped session of the box
// that an OPEN thread still names, on either side.
describe('agentMailHub: openWorkerNames', () => {
  const W1 = { boxId: 'b', session: 'worker-api-1' };

  test('a thread to worker-api-1 whose worker is gone but not yet judged holds the name; the worker-ended close frees it', async () => {
    const h = await createMailHarness({ holdMs: 600_000 });
    try {
      expect(h.hub.openWorkerNames('b')).toEqual([]);
      h.sessions.b = [pane('main', 'claude'), pane('worker-api-1', 'claude')];
      h.marks.b = { main: mark('working'), 'worker-api-1': mark('working') };
      const s = await h.hub.send(O, 'billing/worker-api-1', 'build it');
      expect(s.ok, s.text).toBe(true);
      const other = await h.hub.send(O, 'billing/main', 'not a worker');
      expect(other.ok, other.text).toBe(true);
      expect(h.hub.openWorkerNames('b')).toEqual(['worker-api-1']);
      expect(h.hub.openWorkerNames('o')).toEqual([]);
      // the worker is gone
      h.sessions.b = [pane('main', 'claude')];
      h.marks.b = { main: mark('working') };
      h.look('b');
      expect(h.hub.openWorkerNames('b')).toEqual(['worker-api-1']);
      h.clock += 120_000;
      h.look('b');
      expect(h.store.thread(s.threadId)).toMatchObject({ state: 'closed', reason: 'worker ended' });
      expect(h.hub.openWorkerNames('b')).toEqual([]);
      expect(h.hub.openWorkerNames('nope')).toEqual([]);
    } finally { await h.cleanup(); }
  });

  test('a thread a worker started holds its name too', async () => {
    const h = await createMailHarness({ holdMs: 600_000 }, {
      policies: { o: { send: true, sendTo: ['b'], receive: true, receiveFrom: ['b'] }, b: { send: true, sendTo: ['o'], receive: true, receiveFrom: ['o'] } },
    });
    try {
      h.marks.b = { [W1.session]: mark('working') };
      h.marks.o = { main: mark('working') };
      const s = await h.hub.send(W1, 'orders/main', 'a question');
      expect(s.ok, s.text).toBe(true);
      expect(h.hub.openWorkerNames('b')).toEqual(['worker-api-1']);
      expect(await h.hub.closeThread(s.threadId)).toBe(true);
      expect(h.hub.openWorkerNames('b')).toEqual([]);
    } finally { await h.cleanup(); }
  });

  // A closed `worker ended` thread that still holds a note for its starter, itself a worker, is live
  // for that starter: its name stays taken until the starter took the note or is judged gone.
  test('a note kept for a worker on a closed thread holds its name: the next worker of that project is numbered past it and is handed nothing of it; once the old one is judged gone the note is dropped and the name is free', async () => {
    const ac = new AbortController();
    const h = await createMailHarness({ holdMs: 600_000 }, {
      workers: { b: { projects: [{ name: 'api' }, { name: 'web' }], mailStart: true, max: 3, closeIdleMin: null } },
      installed: ['b'],
      sessions: { b: [pane('main', 'zsh')] },
      policies: { o: { send: true, sendTo: ['b'] }, b: { send: true, sendTo: [], receive: true, receiveFrom: ['o'] } },
    });
    try {
      const W2 = { boxId: 'b', session: 'worker-api-2' };
      h.sessions.b = [pane('main', 'zsh'), pane('worker-api-1', 'claude'), pane('worker-web-1', 'claude')];
      h.marks.b = { 'worker-api-1': mark('working'), 'worker-web-1': mark('working') };
      // worker-api-1 hands part of its work to worker-web-1, which ends before taking it
      const s = await h.hub.send(W1, './worker-web-1', 'write the tests');
      expect(s.ok, s.text).toBe(true);
      h.sessions.b = [pane('main', 'zsh'), pane('worker-api-1', 'claude')];
      delete h.marks.b['worker-web-1'];
      h.look('b');
      h.clock += 120_000;
      h.look('b');
      expect(h.store.thread(s.threadId)).toMatchObject({ state: 'closed', reason: 'worker ended' });
      const kept = () => h.store.thread(s.threadId).messages.find((m) => m.kind === 'note');
      expect(kept()).toMatchObject({ note: 'agent-gone', state: 'queued' });
      expect(h.hub.openWorkerNames('b')).toEqual(['worker-api-1']);
      // worker-api-1 is killed before it took the note; a fresh send for project api comes inside the hold
      h.sessions.b = [pane('main', 'zsh')];
      h.marks.b = {};
      h.look('b');
      h.clock += 20_000;
      const r = await h.hub.send(O, 'billing', 'build the api', { fresh: 'api' });
      expect(r.ok, r.text).toBe(true);
      expect(h.store.thread(r.threadId).peer).toEqual(W2);
      // it comes up and listens: its own task only
      h.sessions.b = [pane('main', 'zsh'), pane('worker-api-2', 'claude')];
      h.marks.b = { 'worker-api-2': mark('ready', 'start') };
      const got = await h.hub.waitMail(W2, '%7', ac.signal);
      expect(got.messageId).toBe(h.store.thread(r.threadId).messages[0].id);
      expect(kept().state).toBe('queued');
      // the old worker-api-1 is judged gone: what was kept for it is dropped, and its name is free
      h.look('b');
      h.clock += 120_000;
      h.look('b');
      expect(kept().state).toBe('dropped');
      expect(h.hub.openWorkerNames('b')).toEqual(['worker-api-2']);
    } finally {
      ac.abort();
      await h.cleanup();
    }
  });
});

// A worker's name is handed out again (issue #44). The starter says so (`onStarted`), and the hub
// stops reading the session now under that name as a side of the threads that named the earlier
// holder: `workerStarted`. These call it directly, on threads addressed by name; the last block runs
// it through the real starter.
describe('agentMailHub: a worker name handed out again', () => {
  const W = { boxId: 'b', session: 'worker-api-1' };
  const W2 = { boxId: 'b', session: 'worker-api-2' };
  const NOT_MINE = { ok: false, text: refusalText('not-a-participant') };
  const REPORT = Buffer.from('the report\n');
  const thread = (t) => store.thread(t);
  let ac;

  beforeEach(async () => {
    ac = new AbortController();
    // box b's agents may also start threads (to their own box: no list entry is needed)
    await h.setPolicy('b', { send: true, receive: true, receiveFrom: ['o'] });
    h.marks.b = { main: mark('working'), 'worker-api-1': mark('working'), 'worker-api-2': mark('working') };
  });
  afterEach(() => ac.abort());

  // `from` gives `to` a task, `to` reports with a file and `from` takes the report: everything
  // delivered. Returns the thread id and the report's file id.
  async function reported(from, target, to) {
    const s = await hub.send(from, target, 'build the api');
    expect(s.ok, s.text).toBe(true);
    expect(thread(s.threadId)).toMatchObject({ starter: from, peer: to });
    await hub.read(to, s.threadId);
    const file = await h.stage(to, 'report.txt', REPORT);
    const rep = await hub.reply(to, s.threadId, 'done', { files: [file] });
    expect(rep.ok, rep.text).toBe(true);
    await hub.read(from, s.threadId);
    expect(thread(s.threadId).messages.every((m) => m.state === 'delivered')).toBe(true);
    return { t: s.threadId, file };
  }

  test('the old worker was the peer: the new holder reads nothing of the thread, its lead still reads it and fetches the report', async () => {
    const { t, file } = await reported(O, 'billing/worker-api-1', W);
    expect(await hub.closeThread(t, WORKER_ENDED_REASON)).toBe(true);
    // until the name is handed out, the session under it is the thread's peer
    expect((await hub.read(W, t)).ok).toBe(true);

    hub.workerStarted('b', 'worker-api-1');

    expect(thread(t).peer).toEqual({ ...W, gone: true });
    expect(thread(t).starter).toEqual(O);
    expect(thread(t)).toMatchObject({ state: 'closed', reason: WORKER_ENDED_REASON });
    expect(await hub.read(W, t)).toEqual(NOT_MINE);
    expect(await hub.fetchFile(W, file)).toEqual(NOT_MINE);
    expect(await hub.reply(W, t, 'hello?')).toEqual(NOT_MINE);
    expect(await hub.waitReplies(W, [t], 1000, ac.signal)).toEqual({ got: false, text: NOT_MINE.text });
    expect((await hub.inbox(W)).text).toBe('inbox empty');
    // the lead's side is as it was
    expect((await hub.read(O, t)).ok).toBe(true);
    expect(await hub.fetchFile(O, file)).toMatchObject({ ok: true, name: 'report.txt', path: h.files.pathOf(file) });
  });

  test('the old worker started the thread: the new holder cannot fetch the other side\'s file, which it could by name alone', async () => {
    const { t, file } = await reported(W, './main', B);
    expect(await hub.closeThread(t, WORKER_ENDED_REASON)).toBe(true);
    // the closed-thread exception gives a worker close's starter the peer's files
    expect(await hub.fetchFile(W, file)).toMatchObject({ ok: true, name: 'report.txt' });

    hub.workerStarted('b', 'worker-api-1');

    expect(thread(t).starter).toEqual({ ...W, gone: true });
    expect(thread(t).peer).toEqual(B);
    expect(await hub.fetchFile(W, file)).toEqual(NOT_MINE);
    expect(await hub.read(W, t)).toEqual(NOT_MINE);
    expect((await hub.read(B, t)).ok).toBe(true);
  });

  test('after a restart (the thread files read again by a new store, a new hub on it) the new holder is still refused', async () => {
    const { t, file } = await reported(W, './main', B);
    await hub.closeThread(t, WORKER_ENDED_REASON);
    hub.workerStarted('b', 'worker-api-1');
    await store.whenIdle();
    // the harness's hub reads `h.store` when it is made
    h.store = createAgentMailStore({ dataDir: h.dir, now: () => h.clock, onFilesGone: (ids) => h.files.remove(ids) });
    await h.store.load();
    expect(h.store.thread(t).starter).toEqual({ ...W, gone: true });
    const hub2 = h.makeHub();
    h.hub = hub2;
    expect(await hub2.read(W, t)).toEqual(NOT_MINE);
    expect(await hub2.fetchFile(W, file)).toEqual(NOT_MINE);
    expect((await hub2.read(B, t)).ok).toBe(true);
  });

  test('a thread made for the new holder is its own: delivered to it and read by it, the old one still refused', async () => {
    const { t } = await reported(O, 'billing/worker-api-1', W);
    await hub.closeThread(t, WORKER_ENDED_REASON);
    hub.workerStarted('b', 'worker-api-1');
    h.marks.b['worker-api-1'] = mark('ready', 'start');
    const wake = hub.waitMail(W, '%7', ac.signal);
    const s = await hub.send(O, 'billing/worker-api-1', 'a second task');
    expect(s.ok, s.text).toBe(true);
    expect(thread(s.threadId).peer).toEqual(W);
    const got = await wake;
    expect(got.messageId).toBe(thread(s.threadId).messages[0].id);
    expect(await hub.ack(W, got.messageId)).toBe(true);
    expect((await hub.read(W, s.threadId)).ok).toBe(true);
    expect((await hub.reply(W, s.threadId, 'on it')).ok).toBe(true);
    expect(await hub.read(W, t)).toEqual(NOT_MINE);
  });

  test('a thread closed by the operator while the worker lived is the new holder\'s no more than any other', async () => {
    const { t } = await reported(O, 'billing/worker-api-1', W);
    expect(await hub.closeThread(t)).toBe(true);
    hub.workerStarted('b', 'worker-api-1');
    expect(thread(t)).toMatchObject({ state: 'closed', reason: 'operator', peer: { ...W, gone: true } });
    expect(await hub.read(W, t)).toEqual(NOT_MINE);
  });

  test('a thread still open to the name at the hand-out ends as a gone worker\'s: closed worker ended, the lead noted, nothing for the new holder', async () => {
    h.marks.b['worker-api-1'] = mark('working'); // no waiter: the task stays queued
    const s = await hub.send(O, 'billing/worker-api-1', 'build the api');
    expect(thread(s.threadId).messages[0].state).toBe('queued');

    hub.workerStarted('b', 'worker-api-1');

    expect(thread(s.threadId)).toMatchObject({ state: 'closed', reason: WORKER_ENDED_REASON, peer: { ...W, gone: true } });
    expect(thread(s.threadId).messages.map((m) => [m.kind, m.state])).toEqual([['task', 'dropped'], ['note', 'queued']]);
    // the new holder listens and is handed nothing
    h.marks.b['worker-api-1'] = mark('ready', 'start');
    const wake = watch(hub.waitMail(W, '%7', ac.signal));
    h.look('b');
    await new Promise((r) => setImmediate(r));
    expect(wake.done).toBe(false);
    expect((await hub.inbox(W)).text).toBe('inbox empty');
    // the lead takes the note that says its message was not delivered
    expect((await hub.inbox(O)).text).toBe(noteText({ note: 'agent-gone', who: 'billing/worker-api-1', threadId: s.threadId, delivered: false, worker: true }));
    expect(hub.openWorkerNames('b')).toEqual([]);
  });

  test('an open thread the old worker started closes too, and what was queued for it is dropped', async () => {
    const s = await hub.send(W, './main', 'a question');
    expect(s.ok, s.text).toBe(true);
    await hub.read(B, s.threadId);
    expect((await hub.reply(B, s.threadId, 'the answer')).ok).toBe(true);

    hub.workerStarted('b', 'worker-api-1');

    expect(thread(s.threadId)).toMatchObject({ state: 'closed', reason: WORKER_ENDED_REASON, starter: { ...W, gone: true }, peer: B });
    expect(thread(s.threadId).messages.map((m) => m.state)).toEqual(['delivered', 'dropped']);
    expect((await hub.inbox(W)).text).toBe('inbox empty');
    expect(await hub.read(W, s.threadId)).toEqual(NOT_MINE);
  });

  test('two workers of one box in a thread: only the side whose name was handed out goes', async () => {
    const { t, file } = await reported(W, './worker-api-2', W2);
    await hub.closeThread(t, WORKER_ENDED_REASON);
    hub.workerStarted('b', 'worker-api-1');
    expect(thread(t).starter).toEqual({ ...W, gone: true });
    expect(thread(t).peer).toEqual(W2);
    expect(await hub.read(W, t)).toEqual(NOT_MINE);
    expect((await hub.read(W2, t)).ok).toBe(true);
    // then the other name
    hub.workerStarted('b', 'worker-api-2');
    expect(thread(t).peer).toEqual({ ...W2, gone: true });
    expect(await hub.read(W2, t)).toEqual(NOT_MINE);
    expect(await hub.fetchFile(W2, file)).toEqual(NOT_MINE);
  });

  test('a name that is not a worker\'s, another box, or garbage changes nothing and never throws', async () => {
    const { t } = await reported(O, 'billing/worker-api-1', W);
    await hub.closeThread(t, WORKER_ENDED_REASON);
    const main = await hub.send(O, 'billing', 'ping');
    await store.whenIdle();
    const before = [thread(t), thread(main.threadId)];
    for (const args of [['b', 'main'], ['o', 'worker-api-1'], ['nope', 'worker-api-1'], ['b', 'worker-api-10'], ['b', 'worker-'], ['b', ['worker-api-1']], ['b'], [], [null, null], [{}, 5]]) {
      expect(() => hub.workerStarted(...args), JSON.stringify(args)).not.toThrow();
    }
    expect([thread(t), thread(main.threadId)]).toEqual(before);
    expect((await hub.read(W, t)).ok).toBe(true);
    expect((await hub.read(B, main.threadId)).ok).toBe(true);
  });

  test('a store that fails on one thread is logged and the other threads of the name are still marked', async () => {
    const one = await reported(O, 'billing/worker-api-1', W);
    const two = await reported(O, 'billing/worker-api-1', W);
    await hub.closeThread(one.t, WORKER_ENDED_REASON);
    await hub.closeThread(two.t, WORKER_ENDED_REASON);
    const real = store.sideGone;
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      store.sideGone = (id, side) => { if (id === one.t) throw new Error('disk full'); return real(id, side); };
      expect(() => hub.workerStarted('b', 'worker-api-1')).not.toThrow();
      expect(logged).toHaveBeenCalledTimes(1);
      expect(String(logged.mock.calls[0][0])).toContain('disk full');
    } finally {
      store.sideGone = real;
      logged.mockRestore();
    }
    expect(thread(two.t).peer).toEqual({ ...W, gone: true });
    expect(await hub.read(W, two.t)).toEqual(NOT_MINE);
  });
});

// The same through the real starter (the harness wires `onStarted` to the hub as index.js does).
describe('agentMailHub: the starter hands a worker name out again', () => {
  let w; let ac;
  const MIN = 60_000;
  const W = { boxId: 'b', session: 'worker-api-1' };
  const RECORD = { projects: [{ name: 'api' }], mailStart: true, max: 3, closeIdleMin: 5 };
  const NOT_MINE = { ok: false, text: refusalText('not-a-participant') };
  const thread = (t) => w.store.thread(t);
  const listed = () => [pane('main', 'zsh'), pane('worker-api-1', 'claude')];
  const benchHas = (name) => {
    try {
      w.bench.tmux('has-session', '-t', `=${name}`);
      return true;
    } catch { return false; }
  };
  async function settle() {
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  }
  const look = async () => { w.look('b'); await settle(); };

  beforeEach(async () => {
    w = await createMailHarness({ holdMs: 600_000 }, { workers: { b: RECORD }, installed: ['b'], sessions: { b: [pane('main', 'zsh')] } });
    w.marks.b = {};
    ac = new AbortController();
  });
  afterEach(async () => { ac.abort(); await w.cleanup(); });

  // O sends a fresh worker a task; it comes up as worker-api-1, takes the task on `pane` and works.
  async function freshWorker(pane_ = '%3') {
    const r = await w.hub.send(O, 'billing', 'build the api', { fresh: '' });
    expect(r.ok, r.text).toBe(true);
    expect(thread(r.threadId).peer).toEqual(W);
    expect(benchHas('worker-api-1')).toBe(true);
    w.sessions.b = listed();
    w.marks.b = { 'worker-api-1': mark('ready', 'start') };
    const got = await w.hub.waitMail(W, pane_, ac.signal);
    expect(got.messageId).toBe(thread(r.threadId).messages[0].id);
    expect(await w.hub.ack(W, got.messageId)).toBe(true);
    w.marks.b['worker-api-1'] = mark('working');
    await look();
    return r.threadId;
  }

  test('a second fresh send that gets worker-api-1 again: the new worker is no side of the first one\'s thread, and is one of its own', async () => {
    const t = await freshWorker();
    const fid = await w.stage(W, 'fix.patch', Buffer.from('diff --git a/x b/x\n'));
    expect((await w.hub.reply(W, t, 'done, patch attached', { files: [fid] })).ok).toBe(true);
    await w.hub.read(O, t);
    // the worker ends on the box, and is judged gone
    w.bench.tmux('kill-session', '-t', '=worker-api-1');
    w.sessions.b = [pane('main', 'zsh')];
    w.marks.b = {};
    await look();
    w.clock += 2 * MIN;
    await look();
    expect(thread(t)).toMatchObject({ state: 'closed', reason: WORKER_ENDED_REASON, peer: W });
    expect(w.hub.openWorkerNames('b')).toEqual([]);

    const t2 = await freshWorker('%4');

    expect(t2).not.toBe(t);
    expect(thread(t).peer).toEqual({ ...W, gone: true });
    expect(thread(t2).peer).toEqual(W);
    expect(await w.hub.read(W, t)).toEqual(NOT_MINE);
    expect(await w.hub.fetchFile(W, fid)).toEqual(NOT_MINE);
    expect((await w.hub.read(W, t2)).ok).toBe(true);
    expect(await w.hub.fetchFile(O, fid)).toMatchObject({ ok: true, name: 'fix.patch' });
  });

  // The old thread no longer names the new worker, so nothing that happens on it is the new worker's
  // mail: the lead taking the old worker's report must not restart the new worker's idle time.
  test.each([['the same hub', false], ['a hub built again on the same store', true]])('the lead reading the old worker\'s thread does not delay the new worker\'s idle close (%s)', async (_, restart) => {
    const t = await freshWorker();
    expect((await w.hub.reply(W, t, 'done: the first build')).ok).toBe(true);
    // the worker ends with its report not yet taken: the thread closes and keeps it for the lead
    w.bench.tmux('kill-session', '-t', '=worker-api-1');
    w.sessions.b = [pane('main', 'zsh')];
    w.marks.b = {};
    await look();
    w.clock += 2 * MIN;
    await look();
    expect(thread(t)).toMatchObject({ state: 'closed', reason: WORKER_ENDED_REASON });
    expect(thread(t).messages[1]).toMatchObject({ from: 'peer', state: 'queued' });

    const t2 = await freshWorker('%4');
    expect(thread(t).peer).toEqual({ ...W, gone: true });
    if (restart) {
      await w.store.whenIdle();
      w.hub = w.makeHub();
    }
    // the new worker reports and goes quiet; the lead takes that report at once
    expect((await w.hub.reply(W, t2, 'done: the second build')).ok).toBe(true);
    w.marks.b['worker-api-1'] = mark('ready');
    await look();
    await w.hub.read(O, t2);
    // four minutes on, the lead reads the OLD thread
    w.clock += 4 * MIN;
    expect((await w.hub.read(O, t)).ok).toBe(true);
    expect(thread(t).messages[1]).toMatchObject({ state: 'delivered', deliveredAt: w.clock });
    await look();
    expect(benchHas('worker-api-1')).toBe(true);
    w.clock += MIN;
    await look();
    expect(benchHas('worker-api-1')).toBe(false);
    expect(thread(t2)).toMatchObject({ state: 'closed', reason: WORKER_CLOSED_REASON });
  });

  test('the operator\'s own start hands the name out too', async () => {
    const t = await freshWorker();
    await w.hub.read(O, t);
    expect(await w.hub.closeThread(t)).toBe(true);
    w.bench.tmux('kill-session', '-t', '=worker-api-1');
    w.sessions.b = [pane('main', 'zsh')];
    w.marks.b = {};
    await look();
    w.clock += 2 * MIN;
    await look();
    const box = w.boxes.find((b) => b.id === 'b');
    expect(await w.workers.start(box, { project: 'api' })).toMatchObject({ ok: true, session: 'worker-api-1' });
    expect(thread(t).peer).toEqual({ ...W, gone: true });
    w.marks.b = { 'worker-api-1': mark('ready', 'start') };
    expect(await w.hub.read(W, t)).toEqual(NOT_MINE);
  });

  test('what the hub remembered about the name is not the new worker\'s: a not-mail answer to the old one does not keep the new one open', async () => {
    const answers = [];
    const c = { start: (...a) => w.workers.start(...a), close: (...a) => { const p = w.workers.close(...a); p.then((res) => answers.push(res)); return p; } };
    w.hub = w.makeHub({ workers: c });
    // the operator's own worker-api-1: quiet for five minutes, asked to close, answers not-mail
    const box = w.boxes.find((b) => b.id === 'b');
    expect(await w.workers.start(box, { project: 'api' })).toMatchObject({ ok: true, session: 'worker-api-1' });
    w.sessions.b = listed();
    w.marks.b = { 'worker-api-1': mark('ready') };
    await look();
    w.clock += 5 * MIN;
    await look();
    expect(answers).toEqual([{ ok: false, code: 'not-mail' }]);
    // it ends; the hub's next looks see no complete listing, so they prune nothing
    w.bench.tmux('kill-session', '-t', '=worker-api-1');
    w.marks.b = {};
    w.sessions.b = [pane('main', 'zsh')];
    w.panes.b = null;
    w.clock += 2 * MIN;
    await look();
    // a message starts the next worker under the same name
    const t = await (async () => {
      const r = await w.hub.send(O, 'billing', 'build the api', { fresh: '' });
      expect(r.ok, r.text).toBe(true);
      expect(thread(r.threadId).peer).toEqual(W);
      return r.threadId;
    })();
    delete w.panes.b;
    w.sessions.b = listed();
    w.marks.b = { 'worker-api-1': mark('ready', 'start') };
    const got = await w.hub.waitMail(W, '%3', ac.signal);
    expect(await w.hub.ack(W, got.messageId)).toBe(true);
    expect((await w.hub.reply(W, t, 'done')).ok).toBe(true);
    w.marks.b['worker-api-1'] = mark('ready');
    await look();
    await w.hub.read(O, t);
    w.clock += 5 * MIN;
    await look();
    expect(answers).toEqual([{ ok: false, code: 'not-mail' }, { ok: true }]);
    expect(benchHas('worker-api-1')).toBe(false);
    expect(thread(t)).toMatchObject({ state: 'closed', reason: WORKER_CLOSED_REASON });
  });
});

// A promise plus whether it has settled yet.
function watch(p) {
  const out = { done: false, value: undefined };
  p.then((v) => { out.done = true; out.value = v; });
  return out;
}

// Waits (real time) until `fn()` is truthy.
async function waitUntil(fn, what) {
  const end = Date.now() + 5000;
  for (;;) {
    let v;
    try { v = fn(); } catch { v = false; }
    if (v) return;
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

// A real client on the bench's session `name` (control mode, so it needs no terminal), which the
// test's listing does not show.
async function attachClient(bench, name) {
  const wrapper = path.join(bench.env.PATH.split(':')[0], 'tmux');
  const child = spawn(wrapper, ['-C', 'attach', '-t', `=${name}`], { env: bench.env, stdio: ['pipe', 'ignore', 'ignore'] });
  try {
    await waitUntil(() => bench.tmux('display-message', '-p', '-t', `=${name}:`, '#{session_attached}').trim() === '1', `a client on ${name}`);
  } catch (e) { child.kill('SIGKILL'); throw e; }
  return child;
}
