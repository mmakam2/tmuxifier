import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createAgentMailFiles, STAGE_TTL_MS, STAGE_BUDGET_BYTES } from '../src/server/agentMailFiles.js';
import { FILE_ID_RE, FILE_KEEP_MS, IDLE_DELETE_MS, WORKER_CLOSED_REASON, WORKER_ENDED_REASON } from '../src/server/agentMailStore.js';
import {
  refusalText, statusPhrase, agentStatusPhrase, wakeText, renderInbox, renderReply, renderThread, attachedLines, FILES_TASK, FILES_REPORT,
} from '../src/server/agentMailText.js';
import { createMailHarness, O, B, mark } from './helpers/agentMailHarness.js';

// Attached files in the hub (attachments design 5.3, 5.4): who may stage a file, attach staged
// files to a send or a reply, and fetch a file. The harness gives the hub a real files object on
// its temp dir (1 MiB per file) and a store that deletes a gone message's bytes through it.

const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('IHDR and the rest')]);
const SCRIPT = Buffer.from('#!/bin/sh\necho migrate\n');
const GZ = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00]);
const sixty = (c) => Buffer.alloc(60, c);
const NOT_STAGED = refusalText('file-not-staged');
const OUTSIDE = refusalText('not-a-participant');
// The refusal of a call on a closed thread (the hub's closedText): what to do, then why it closed.
const closedBy = (kind) => `${refusalText('closed')}\n${statusPhrase(kind)}`;

let h; let store; let hub; let ac;

beforeEach(async () => {
  // A hold long enough that a held waiter outlives every test; afterEach aborts them all.
  h = await createMailHarness({ holdMs: 60_000 });
  ({ store, hub } = h);
  ac = new AbortController();
});
afterEach(async () => {
  ac.abort();
  await h.cleanup();
});

const onDisk = (id) => fs.existsSync(h.files.pathOf(id));
const filesDir = () => path.join(h.dir, 'agent-mail', 'files');
// Bytes the hub deletes without waiting (a file removed for space, a deleted thread's files).
async function until(fn, what) {
  for (let i = 0; i < 400; i += 1) {
    if (fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}
// A hub with a total limit of `bytes`, which h.stage uses too.
function withTotal(bytes) {
  h.maxTotal = bytes;
  h.hub = h.makeHub();
  hub = h.hub;
}

describe('agentMailHub files: staging', () => {
  test('stageFile answers the id, alone, as its text; the file is staged for that session', async () => {
    const r = await hub.stageFile(O, { name: 'shot.png', size: PNG.length }, Readable.from([PNG]));
    expect(r).toEqual({ ok: true, id: expect.stringMatching(FILE_ID_RE), text: r.id });
    expect(h.files.peek(O, [r.id])).toBe(true);
    expect(h.files.peek(B, [r.id])).toBe(false);
    expect(fs.readFileSync(h.files.pathOf(r.id))).toEqual(PNG);
    expect(store.refusals()).toEqual([]);
  });

  test('a session with no agent cannot stage', async () => {
    h.marks.o = {};
    let reads = 0;
    const body = new Readable({ read() { reads += 1; this.push(null); } });
    const r = await hub.stageFile(O, { name: 'shot.png', size: 10 }, body);
    expect(r).toEqual({ ok: false, text: refusalText('no-agent', { who: 'orders/main' }) });
    expect(reads).toBe(0);
    expect(fs.readdirSync(filesDir())).toEqual([]);
    expect(store.refusals()).toEqual([{ at: h.clock, from: O, target: 'file shot.png', reason: r.text }]);
    // an unreachable box's session neither
    delete h.marks.o;
    expect((await hub.stageFile(O, { name: 'shot.png', size: 10 }, body)).text).toBe(r.text);
    // a malformed caller is answered as every call answers it, and not logged
    expect(await hub.stageFile({ boxId: 'o', session: 'bad name' }, { name: 'shot.png', size: 10 }, body))
      .toEqual({ ok: false, text: refusalText('no-agent', { who: 'this session' }) });
    expect(store.refusals()).toHaveLength(2);
    expect(reads).toBe(0);
  });

  test('a refused stage is logged as "file <name>", except a busy one; the size limit reads in MB', async () => {
    const one = () => Readable.from([Buffer.from('abc')]);
    const big = await hub.stageFile(O, { name: 'big.bin', size: h.maxFile + 1 }, one());
    expect(big).toEqual({ ok: false, text: refusalText('file-too-large', { mb: 1 }) });
    expect(big.text).toBe('refused: the file is larger than 1 MB');
    const hidden = await hub.stageFile(O, { name: '.env', size: 3 }, one());
    expect(hidden).toEqual({ ok: false, text: refusalText('file-bad-name') });
    h.free = 0;
    const low = await hub.stageFile(O, { name: 'a.txt', size: 3 }, one());
    expect(low).toEqual({ ok: false, text: refusalText('disk-low') });
    h.free = 100 * 1024 ** 3;

    // Busy: one upload holds the whole staging budget (a files object whose per-file limit allows it).
    const roomy = createAgentMailFiles({ dataDir: h.dir, maxFileBytes: STAGE_BUDGET_BYTES, now: () => h.clock, freeBytes: async () => h.free });
    const roomyHub = h.makeHub({ files: roomy });
    const held = new Readable({ read() {} });
    const first = roomyHub.stageFile(O, { name: 'huge.bin', size: STAGE_BUDGET_BYTES }, held);
    await until(() => roomy.stagedBytes() === STAGE_BUDGET_BYTES, 'the first upload to reserve the budget');
    const busy = await roomyHub.stageFile(B, { name: 'small.txt', size: 3 }, one());
    expect(busy).toEqual({ ok: false, text: refusalText('stage-busy') });
    held.destroy(); // the first upload is cut off
    const cut = await first;
    expect(cut).toEqual({ ok: false, text: refusalText('file-incomplete') });

    expect(store.refusals().map((x) => [x.from, x.target, x.reason])).toEqual([
      [O, 'file huge.bin', cut.text],
      [O, 'file a.txt', low.text],
      [O, 'file .env', hidden.text],
      [O, 'file big.bin', big.text],
    ]);
    expect(fs.readdirSync(filesDir())).toEqual([]);
  });

  test('after a restart (a new files object and hub on the same dir) a staged id is refused with the attach-again wording', async () => {
    const a = await h.stage(O, 'shot.png', PNG);
    // The server restarts: nothing is staged any more, and boot sweeps the bytes no message names.
    h.files = h.makeFiles();
    const listed = await h.files.init();
    expect(listed).toEqual([a]);
    const { orphans } = store.reconcileFiles(listed);
    expect(orphans).toEqual([a]);
    await h.files.remove(orphans);
    expect(onDisk(a)).toBe(false);
    const restarted = h.makeHub();
    const r = await restarted.send(O, 'billing', 'see the screenshot', { files: [a] });
    expect(r).toEqual({ ok: false, text: NOT_STAGED });
    expect(r.text).toContain('attach the file again');
    expect(store.threads()).toEqual([]);
  });
});

describe('agentMailHub files: attaching', () => {
  test('a send with two staged files stores them on the message and prints their ids', async () => {
    const a = await h.stage(O, 'shot.png', PNG);
    const b = await h.stage(O, 'migrate.sh', SCRIPT);
    const r = await hub.send(O, 'billing', 'the screenshot and the migration', { files: [a, b] });
    expect(r.ok, r.text).toBe(true);
    const m = store.thread(r.threadId).messages[0];
    expect(m.files).toEqual([
      { id: a, name: 'shot.png', size: PNG.length, type: 'image/png', sha256: sha256(PNG), fetches: [], fetchCount: 0 },
      { id: b, name: 'migrate.sh', size: SCRIPT.length, type: 'text', sha256: sha256(SCRIPT), fetches: [], fetchCount: 0 },
    ]);
    expect(r.text).toBe([
      `Sent. Thread ${r.threadId}. queued: billing/main is working`,
      `attached ${a}  shot.png  ${PNG.length} B`,
      `attached ${b}  migrate.sh  ${SCRIPT.length} B`,
    ].join('\n'));
    expect(fs.readFileSync(h.files.pathOf(a))).toEqual(PNG);
    // Attached, they are no longer staged: naming one again is refused, and that refusal leaves
    // the attached bytes alone.
    expect(await hub.send(O, 'billing', 'once more', { files: [a] })).toEqual({ ok: false, text: NOT_STAGED });
    expect(onDisk(a)).toBe(true);
    expect(store.threads()).toHaveLength(1);
    // a send with no files prints what it always printed
    const plain = await hub.send(O, 'billing', 'no files', { files: [] });
    expect(plain.text).toBe(`Sent. Thread ${plain.threadId}. queued: billing/main is working`);
    expect(Object.hasOwn(store.thread(plain.threadId).messages[0], 'files')).toBe(false);
  });

  test('the wake, tmx read, tmx inbox and tmx wait texts list the files; the peer reads FILES_TASK, the starter FILES_REPORT', async () => {
    // The wake: the peer reads the task's files as part of the work it is handed.
    h.marks.b = { main: mark('ready') };
    const waiter = hub.waitMail(B, '%1', ac.signal);
    const a = await h.stage(O, 'shot.png', PNG);
    const s = await hub.send(O, 'billing', 'what is wrong here?', { files: [a] });
    const task = store.thread(s.threadId).messages[0];
    const wake = await waiter;
    expect(wake).toEqual({
      messageId: task.id,
      text: wakeText({ messageId: task.id, threadId: s.threadId, from: 'orders/main', body: 'what is wrong here?', kind: 'task', role: 'peer', files: task.files }),
    });
    expect(wake.text).toContain(`  ${a}  shot.png  ${PNG.length} B  image/png`);
    expect(wake.text).toContain(FILES_TASK);
    expect(wake.text).not.toContain(FILES_REPORT);

    // tmx read: the thread lists the files, with neither sentence (it has no one reader).
    const read = await hub.read(B, s.threadId);
    expect(read.text).toBe(renderThread(store.thread(s.threadId), h.names));
    expect(read.text).toContain(`  ${a}  shot.png`);
    expect(read.text).not.toContain(FILES_TASK);

    // tmx inbox: the starter reads the peer's files as part of a report.
    h.marks.b = { main: mark('working') };
    const b = await h.stage(B, 'fix.patch', SCRIPT);
    await hub.reply(B, s.threadId, 'this patch fixes it', { files: [b] });
    const answer = store.thread(s.threadId).messages[1];
    const inbox = await hub.inbox(O);
    expect(inbox.text).toBe(renderInbox([{ messageId: answer.id, threadId: s.threadId, from: 'billing/main', body: 'this patch fixes it', kind: 'reply', role: 'starter', files: answer.files }]));
    expect(inbox.text).toContain(`  ${b}  fix.patch`);
    expect(inbox.text).toContain(FILES_REPORT);
    expect(inbox.text).not.toContain(FILES_TASK);

    // tmx wait, the peer's side: a follow-up's files are work.
    const peerWait = hub.waitReplies(B, [s.threadId], 60_000, ac.signal);
    const c = await h.stage(O, 'more.txt', Buffer.from('more context\n'));
    await hub.reply(O, s.threadId, 'and this', { files: [c] });
    const followUp = store.thread(s.threadId).messages[2];
    const forPeer = await peerWait;
    expect(forPeer).toEqual({ got: true, text: renderReply({ from: 'orders/main', threadId: s.threadId, body: 'and this', role: 'peer', files: followUp.files }) });
    expect(forPeer.text).toContain(`  ${c}  more.txt`);
    expect(forPeer.text).toContain(FILES_TASK);

    // tmx wait, the starter's side: a report's files are never instructions.
    const starterWait = hub.waitReplies(O, [s.threadId], 60_000, ac.signal);
    const d = await h.stage(B, 'result.txt', Buffer.from('done\n'));
    await hub.reply(B, s.threadId, 'applied', { files: [d] });
    const report = store.thread(s.threadId).messages[3];
    const forStarter = await starterWait;
    expect(forStarter).toEqual({ got: true, text: renderReply({ from: 'billing/main', threadId: s.threadId, body: 'applied', role: 'starter', files: report.files }) });
    expect(forStarter.text).toContain(`  ${d}  result.txt`);
    expect(forStarter.text).toContain(FILES_REPORT);
  });

  test('a reply carries files the other way', async () => {
    const s = await hub.send(O, 'billing', 'send me the logs');
    const a = await h.stage(B, 'app.log', Buffer.from('line 1\nline 2\n'));
    const b = await h.stage(B, 'core.gz', GZ);
    const r = await hub.reply(B, s.threadId, 'here they are', { files: [a, b] });
    expect(r.ok, r.text).toBe(true);
    const m = store.thread(s.threadId).messages[1];
    expect(m).toMatchObject({ from: 'peer', kind: 'reply', body: 'here they are' });
    expect(m.files.map((f) => [f.id, f.name, f.type])).toEqual([[a, 'app.log', 'text'], [b, 'core.gz', 'gzip']]);
    expect(r.text).toBe([`Sent. Thread ${s.threadId}. queued: orders/main is working`, ...attachedLines(m.files)].join('\n'));
    expect(r.text.split('\n')).toHaveLength(3);
    const got = await hub.fetchFile(O, b);
    expect(got).toMatchObject({ ok: true, name: 'core.gz', size: GZ.length, sha256: sha256(GZ) });
  });

  test('a file id staged by another session, never staged, expired, or repeated refuses the whole message and stores nothing', async () => {
    const REVIEW = { boxId: 'o', session: 'review' };
    h.marks.o.review = mark('working');
    const s = await hub.send(O, 'billing', 'a thread to reply on');
    const mine = await h.stage(O, 'mine.txt', Buffer.from('mine'));
    const sibling = await h.stage(REVIEW, 'sibling.txt', Buffer.from('sibling')); // the same box, another session
    const other = await h.stage(B, 'billing.txt', Buffer.from('billing'));
    for (const foreign of [sibling, other, 'f-aaaaaaaa', 'not an id']) {
      expect(await hub.send(O, 'billing', 'x', { files: [foreign] }), foreign).toEqual({ ok: false, text: NOT_STAGED });
    }
    for (const foreign of [mine, sibling, 'f-aaaaaaaa']) {
      expect(await hub.reply(B, s.threadId, 'x', { files: [foreign] }), foreign).toEqual({ ok: false, text: NOT_STAGED });
    }
    expect(store.threads()).toHaveLength(1);
    expect(store.thread(s.threadId).messages).toHaveLength(1);
    // nobody's staged file was touched by those refusals
    expect(h.files.peek(O, [mine])).toBe(true);
    expect(h.files.peek(REVIEW, [sibling])).toBe(true);
    expect(h.files.peek(B, [other])).toBe(true);

    // One good id and one foreign: refused whole; the caller's own staged file goes, nobody else's.
    expect(await hub.send(O, 'billing', 'x', { files: [mine, other] })).toEqual({ ok: false, text: NOT_STAGED });
    expect(onDisk(mine)).toBe(false);
    expect(onDisk(other)).toBe(true);
    // repeated
    const twice = await h.stage(O, 'twice.txt', Buffer.from('twice'));
    expect(await hub.send(O, 'billing', 'x', { files: [twice, twice] })).toEqual({ ok: false, text: NOT_STAGED });
    expect(onDisk(twice)).toBe(false);
    // expired
    const old = await h.stage(O, 'old.txt', Buffer.from('old'));
    h.clock += STAGE_TTL_MS + 1;
    expect(await hub.send(O, 'billing', 'x', { files: [old] })).toEqual({ ok: false, text: NOT_STAGED });
    expect(onDisk(old)).toBe(false);

    expect(store.threads()).toHaveLength(1);
    expect(store.thread(s.threadId).messages).toHaveLength(1);
    expect(store.refusals().map((r) => r.reason)).toEqual(Array(10).fill(NOT_STAGED));
  });

  test('a refused send discards its staged files', async () => {
    const a = await h.stage(O, 'a.txt', Buffer.from('a'));
    await h.setPolicy('o', { send: false, sendTo: ['b'] });
    expect(await hub.send(O, 'billing', 'x', { files: [a] })).toEqual({ ok: false, text: refusalText('send-off') });
    expect(onDisk(a)).toBe(false);
    expect(h.files.peek(O, [a])).toBe(false);
    await h.setPolicy('o', { send: true, sendTo: ['b'] });

    const b = await h.stage(O, 'b.txt', Buffer.from('b'));
    expect(await hub.send(O, 'billing', '   ', { files: [b] })).toEqual({ ok: false, text: refusalText('empty') });
    expect(onDisk(b)).toBe(false);

    // a refused reply too (here: the operator stopped the thread)
    const s = await hub.send(O, 'billing', 'x');
    await hub.closeThread(s.threadId);
    const c = await h.stage(B, 'c.txt', Buffer.from('c'));
    expect(await hub.reply(B, s.threadId, 'y', { files: [c] })).toEqual({ ok: false, text: closedBy('closed-operator') });
    expect(onDisk(c)).toBe(false);
    expect(store.thread(s.threadId).messages).toHaveLength(1);
  });

  test('six ids are refused too-many-files', async () => {
    const ids = [];
    for (let i = 0; i < 5; i += 1) ids.push(await h.stage(O, `part${i}.txt`, Buffer.from(`part ${i}`)));
    const six = [...ids, 'f-aaaaaaaa'];
    // decided before anything else: even with the send switch off, and on a thread that does not exist
    await h.setPolicy('o', { send: false, sendTo: ['b'] });
    expect(await hub.send(O, 'billing', 'x', { files: six })).toEqual({ ok: false, text: refusalText('too-many-files') });
    expect(await hub.reply(B, 't-aaaaaaaa', 'x', { files: six })).toEqual({ ok: false, text: refusalText('too-many-files') });
    for (const id of ids) expect(onDisk(id)).toBe(false);
    expect(store.threads()).toEqual([]);
    expect(store.refusals().map((r) => [r.from, r.target, r.reason])).toEqual([
      [B, 't-aaaaaaaa', refusalText('too-many-files')],
      [O, 'billing', refusalText('too-many-files')],
    ]);
    // five is the most, and fine
    await h.setPolicy('o', { send: true, sendTo: ['b'] });
    const five = [];
    for (let i = 0; i < 5; i += 1) five.push(await h.stage(O, `part${i}.txt`, Buffer.from(`part ${i}`)));
    const r = await hub.send(O, 'billing', 'all five', { files: five });
    expect(r.ok, r.text).toBe(true);
    expect(store.thread(r.threadId).messages[0].files.map((f) => f.id)).toEqual(five);
  });

  test('over the total, the oldest file older than an hour is removed and its entry says so', async () => {
    withTotal(150);
    const a = await h.stage(O, 'a.bin', sixty('a'));
    const first = await hub.send(O, 'billing', 'first', { files: [a] });
    h.clock += 1000;
    const b = await h.stage(O, 'b.bin', sixty('b'));
    await hub.send(O, 'billing', 'second', { files: [b] });
    h.clock += FILE_KEEP_MS + 1; // both messages are now older than an hour
    const c = await h.stage(O, 'c.bin', sixty('c'));
    const third = await hub.send(O, 'billing', 'third', { files: [c] });
    expect(third.ok, third.text).toBe(true);
    // 180 bytes would be over 150: the oldest file goes, which is enough
    expect(store.findFile(a).file.removed).toBe('storage limit');
    expect(store.findFile(b).file.removed).toBeUndefined();
    expect(store.attachedBytes()).toBe(120);
    await until(() => !onDisk(a), 'the removed file\'s bytes to be deleted');
    expect(onDisk(b)).toBe(true);
    expect(onDisk(c)).toBe(true);
    // the message and its entry stay, and say why the file is gone
    expect(store.thread(first.threadId).messages[0].body).toBe('first');
    expect((await hub.read(B, first.threadId)).text).toContain(`  ${a}  a.bin  60 B  removed: storage limit`);
  });

  test('when only files under an hour old remain, the message is refused files-full and nothing is removed', async () => {
    withTotal(100);
    const a = await h.stage(O, 'a.bin', sixty('a'));
    const s = await hub.send(O, 'billing', 'first', { files: [a] });
    h.clock += FILE_KEEP_MS; // an hour old exactly: still kept
    const b = await h.stage(O, 'b.bin', sixty('b'));
    expect(await hub.send(O, 'billing', 'second', { files: [b] })).toEqual({ ok: false, text: refusalText('files-full') });
    expect(store.findFile(a).file.removed).toBeUndefined();
    expect(onDisk(a)).toBe(true);
    expect(onDisk(b)).toBe(false); // the refused message's own files are deleted
    expect(store.threads()).toHaveLength(1);
    // a reply is refused the same way and adds no message
    const c = await h.stage(B, 'c.bin', sixty('c'));
    expect(await hub.reply(B, s.threadId, 'answer', { files: [c] })).toEqual({ ok: false, text: refusalText('files-full') });
    expect(onDisk(c)).toBe(false);
    expect(store.thread(s.threadId).messages).toHaveLength(1);
    expect(store.refusals()[0]).toEqual({ at: h.clock, from: B, target: s.threadId, reason: refusalText('files-full') });
    expect(store.attachedBytes()).toBe(60);
  });

  test('two sessions of one box: one fetches what the other attached, and neither can attach the other\'s staged file', async () => {
    const REVIEW = { boxId: 'o', session: 'review' };
    await h.setPolicy('o', { send: true, receive: true, sendTo: ['b'] });
    h.marks.o.review = mark('working');
    const theirs = await h.stage(REVIEW, 'notes.txt', Buffer.from('notes\n'));
    expect(await hub.send(O, './review', 'x', { files: [theirs] })).toEqual({ ok: false, text: NOT_STAGED });
    const a = await h.stage(O, 'shot.png', PNG);
    const s = await hub.send(O, './review', 'have a look', { files: [a] });
    expect(s.ok, s.text).toBe(true);
    expect(await hub.fetchFile(REVIEW, a)).toMatchObject({ ok: true, name: 'shot.png' });
    expect(await hub.fetchFile(B, a)).toEqual({ ok: false, text: OUTSIDE });
  });
});

describe('agentMailHub files: a send that would start a worker', () => {
  let w;
  afterEach(async () => { if (w) await w.cleanup(); w = null; });
  const benchSessions = () => {
    try {
      return w.bench.tmux('list-sessions', '-F', '#{session_name}').split('\n').filter(Boolean).sort();
    } catch { return []; } // no sessions at all
  };

  test('a bare send that would start a worker starts none when a file id is stale', async () => {
    w = await createMailHarness({}, {
      workers: { b: { mailStart: true, projects: [{ name: 'api' }] } },
      installed: ['b'],
      sessions: { b: [{ name: 'main', paneCmd: 'zsh' }] },
    });
    w.marks.b = {};
    let calls = 0;
    w.hub = w.makeHub({ workers: { start: (...a) => { calls += 1; return w.workers.start(...a); } } });
    const stale = await w.stage(O, 'spec.md', Buffer.from('# spec\n'));
    w.clock += STAGE_TTL_MS + 1;
    expect(await w.hub.send(O, 'billing', 'build it', { files: [stale] })).toEqual({ ok: false, text: NOT_STAGED });
    expect(await w.hub.send(O, 'billing', 'build it', { fresh: '', files: ['f-aaaaaaaa'] })).toEqual({ ok: false, text: NOT_STAGED });
    expect(calls).toBe(0);
    expect(benchSessions()).toEqual([]);
    expect(w.store.threads()).toEqual([]);

    // A staged one rides along to the worker the send starts.
    const spec = await w.stage(O, 'spec.md', Buffer.from('# spec\n'));
    const r = await w.hub.send(O, 'billing', 'build it', { files: [spec] });
    expect(r.ok, r.text).toBe(true);
    expect(calls).toBe(1);
    expect(benchSessions()).toEqual(['worker-api-1']);
    expect(w.store.thread(r.threadId).peer).toEqual({ boxId: 'b', session: 'worker-api-1' });
    expect(w.store.thread(r.threadId).messages[0].files.map((f) => f.id)).toEqual([spec]);
  });
});

describe('agentMailHub files: fetching', () => {
  test('either side may fetch; done() logs who and when, once', async () => {
    const a = await h.stage(O, 'shot.png', PNG);
    await hub.send(O, 'billing', 'look', { files: [a] });
    const got = await hub.fetchFile(B, a);
    expect(got).toEqual({ ok: true, path: h.files.pathOf(a), name: 'shot.png', size: PNG.length, sha256: sha256(PNG), done: expect.any(Function) });
    expect(fs.readFileSync(got.path)).toEqual(PNG);
    // granted is not fetched: only done() records it, and only once
    expect(store.findFile(a).file).toMatchObject({ fetches: [], fetchCount: 0 });
    h.clock += 5000;
    const at = h.clock;
    got.done();
    h.clock += 1000;
    got.done();
    expect(store.findFile(a).file).toMatchObject({ fetches: [{ boxId: 'b', session: 'main', at }], fetchCount: 1 });
    // the sender may fetch its own file
    const own = await hub.fetchFile(O, a);
    expect(own.ok).toBe(true);
    own.done();
    expect(store.findFile(a).file).toMatchObject({
      fetches: [{ boxId: 'b', session: 'main', at }, { boxId: 'o', session: 'main', at: h.clock }],
      fetchCount: 2,
    });
    expect(store.refusals()).toEqual([]);
  });

  test('a session outside the thread, an unknown id and the other side of a dropped message get the same refusal', async () => {
    const REVIEW = { boxId: 'b', session: 'review' };
    h.marks.b.review = mark('working');
    const a = await h.stage(O, 'shot.png', PNG);
    const s = await hub.send(O, 'billing', 'look', { files: [a] });
    expect(await hub.fetchFile(REVIEW, a)).toEqual({ ok: false, text: OUTSIDE });
    expect(await hub.fetchFile(B, 'f-aaaaaaaa')).toEqual({ ok: false, text: OUTSIDE });
    expect(await hub.fetchFile(B, 'not an id')).toEqual({ ok: false, text: OUTSIDE });
    // The operator stops the thread before billing got the message: it was dropped, and its file
    // never reached billing either.
    await hub.closeThread(s.threadId);
    expect(store.thread(s.threadId).messages[0].state).toBe('dropped');
    expect(await hub.fetchFile(B, a)).toEqual({ ok: false, text: OUTSIDE });
    // its sender is a participant, of a closed thread
    expect(await hub.fetchFile(O, a)).toEqual({ ok: false, text: closedBy('closed-operator') });
    expect(store.refusals().map((r) => [r.from, r.target, r.reason])).toEqual([
      [O, a, closedBy('closed-operator')],
      [B, a, OUTSIDE],
      [B, 'not an id', OUTSIDE],
      [B, 'f-aaaaaaaa', OUTSIDE],
      [REVIEW, a, OUTSIDE],
    ]);
    // a session that runs no agent is refused as a send is
    h.marks.o = {};
    expect(await hub.fetchFile(O, a)).toEqual({ ok: false, text: refusalText('no-agent', { who: 'orders/main' }) });
  });

  test('a closed thread and a thread whose permission was withdrawn refuse the fetch; tmx read still shows the file line', async () => {
    const a = await h.stage(O, 'shot.png', PNG);
    const stopped = await hub.send(O, 'billing', 'one', { files: [a] });
    await hub.read(B, stopped.threadId); // delivered before the stop: billing has it
    await hub.closeThread(stopped.threadId);
    expect(await hub.fetchFile(B, a)).toEqual({ ok: false, text: closedBy('closed-operator') });
    expect((await hub.read(B, stopped.threadId)).text).toContain(`  ${a}  shot.png  ${PNG.length} B  image/png`);

    const b = await h.stage(O, 'plan.txt', Buffer.from('the plan\n'));
    const withdrawn = await hub.send(O, 'billing', 'two', { files: [b] });
    await hub.read(B, withdrawn.threadId);
    expect((await hub.fetchFile(B, b)).ok).toBe(true);
    await h.setPolicy('b', { receive: false, receiveFrom: ['o'] });
    expect(await hub.fetchFile(B, b)).toEqual({ ok: false, text: closedBy('closed-withdrawn') });
    expect(store.thread(withdrawn.threadId)).toMatchObject({ state: 'closed', reason: 'permission withdrawn' });
    expect((await hub.read(B, withdrawn.threadId)).text).toContain(`  ${b}  plan.txt`);
    // a closed thread keeps its files until it is deleted
    expect(onDisk(a)).toBe(true);
    expect(onDisk(b)).toBe(true);
  });

  test('a removed file refuses the fetch with its reason', async () => {
    withTotal(100);
    const a = await h.stage(O, 'a.bin', sixty('a'));
    await hub.send(O, 'billing', 'first', { files: [a] });
    h.clock += FILE_KEEP_MS + 1;
    const b = await h.stage(O, 'b.bin', sixty('b'));
    await hub.send(O, 'billing', 'second', { files: [b] });
    const full = await hub.fetchFile(B, a);
    expect(full).toEqual({ ok: false, text: refusalText('file-removed', { reason: 'storage limit' }) });
    expect(full.text).toBe('refused: that file is no longer kept (removed: storage limit)');
    // bytes found missing at boot
    store.reconcileFiles([]);
    expect(await hub.fetchFile(B, b)).toEqual({ ok: false, text: refusalText('file-removed', { reason: 'missing' }) });
  });

  test('a download granted before its file was removed for space is recorded when it completes; a new fetch is refused', async () => {
    withTotal(100);
    const a = await h.stage(O, 'a.bin', sixty('a'));
    await hub.send(O, 'billing', 'first', { files: [a] });
    const granted = await hub.fetchFile(B, a);
    expect(granted.ok).toBe(true);
    h.clock += FILE_KEEP_MS + 1;
    const b = await h.stage(O, 'b.bin', sixty('b'));
    await hub.send(O, 'billing', 'second', { files: [b] });
    expect(store.findFile(a).file.removed).toBe('storage limit');
    // only a grant made before the removal can reach done(): a fetch now is refused up front
    expect(await hub.fetchFile(B, a)).toEqual({ ok: false, text: refusalText('file-removed', { reason: 'storage limit' }) });
    granted.done();
    expect(store.findFile(a).file).toMatchObject({ removed: 'storage limit', fetchCount: 1, fetches: [{ boxId: 'b', session: 'main', at: h.clock }] });
  });

  test('a dropped message hides its file lines from the side that never got it and shows them to its sender', async () => {
    const a = await h.stage(O, 'shot.png', PNG);
    const s = await hub.send(O, 'billing', 'look', { files: [a] });
    await hub.read(B, s.threadId);
    const b = await h.stage(B, 'answer.txt', Buffer.from('answer\n'));
    await hub.reply(B, s.threadId, 'here', { files: [b] });
    await hub.closeThread(s.threadId); // the reply is dropped before orders got it
    const forO = (await hub.read(O, s.threadId)).text;
    expect(forO).toContain(`  ${a}  shot.png`); // its own task, delivered
    expect(forO).toContain('[not delivered]');
    expect(forO).not.toContain(b);
    expect(forO).not.toContain('answer.txt');
    const forB = (await hub.read(B, s.threadId)).text;
    expect(forB).toContain(`  ${b}  answer.txt`);
    expect(forB).toContain(`  ${a}  shot.png`);
    // the stored message keeps its files: the operator still sees them
    expect(store.thread(s.threadId).messages[1].files.map((f) => f.id)).toEqual([b]);
  });

  test('deleting a thread for age deletes its files\' bytes', async () => {
    const a = await h.stage(O, 'shot.png', PNG);
    const s = await hub.send(O, 'billing', 'look', { files: [a] });
    h.clock += IDLE_DELETE_MS + 24 * 60 * 60 * 1000; // 31 days
    hub.prune();
    expect(store.thread(s.threadId)).toBeNull();
    expect(store.findFile(a)).toBeNull();
    await until(() => !onDisk(a), 'the deleted thread\'s file bytes to be deleted');
  });
});

// A worker close (ruling R15): the lead that gave the work may still fetch the files of the worker's
// messages it can see; everything else about a closed thread still refuses. The closes are made
// through closeThread with the store's reasons, so both sides keep running agents; the real closes
// (an idle close, a gone worker) are in agentMailHubWorkers.test.js and agentMailHubNotes.test.js.
describe('agentMailHub files: after a worker close', () => {
  const ROLE_KIND = { [WORKER_CLOSED_REASON]: 'closed-worker-idle', [WORKER_ENDED_REASON]: 'closed-worker-ended' };
  // O gives billing/main a task with a file; billing reports with a file. `taken`: O takes the report.
  async function reported(taken = true) {
    const task = await h.stage(O, 'spec.txt', SCRIPT);
    const s = await hub.send(O, 'billing', 'build it', { files: [task] });
    expect(s.ok, s.text).toBe(true);
    await hub.read(B, s.threadId);
    const report = await h.stage(B, 'shot.png', PNG);
    expect((await hub.reply(B, s.threadId, 'built', { files: [report] })).ok).toBe(true);
    if (taken) await hub.read(O, s.threadId);
    return { t: s.threadId, task, report };
  }

  test.each([WORKER_CLOSED_REASON, WORKER_ENDED_REASON])('closed "%s": the starter fetches the peer\'s file and the fetch is logged; its own file and the peer\'s side stay refused', async (reason) => {
    const { t, task, report } = await reported();
    expect(await hub.closeThread(t, reason)).toBe(true);
    const got = await hub.fetchFile(O, report);
    expect(got).toEqual({ ok: true, path: h.files.pathOf(report), name: 'shot.png', size: PNG.length, sha256: sha256(PNG), done: expect.any(Function) });
    got.done();
    expect(store.findFile(report).file).toMatchObject({ fetchCount: 1, fetches: [{ boxId: 'o', session: 'main', at: h.clock }] });
    const kind = ROLE_KIND[reason];
    expect(await hub.fetchFile(O, task)).toEqual({ ok: false, text: agentStatusPhrase(kind, { role: 'starter' }) });
    expect(await hub.fetchFile(B, report)).toEqual({ ok: false, text: agentStatusPhrase(kind, { role: 'peer' }) });
    expect(await hub.fetchFile(B, task)).toEqual({ ok: false, text: agentStatusPhrase(kind, { role: 'peer' }) });
    expect(store.thread(t)).toMatchObject({ state: 'closed', reason });
  });

  test('a thread closed by the operator, or for its permission, still refuses the starter', async () => {
    const stopped = await reported();
    await hub.closeThread(stopped.t);
    expect(await hub.fetchFile(O, stopped.report)).toEqual({ ok: false, text: closedBy('closed-operator') });
    const withdrawn = await reported();
    await hub.closeThread(withdrawn.t, 'permission withdrawn');
    expect(await hub.fetchFile(O, withdrawn.report)).toEqual({ ok: false, text: closedBy('closed-withdrawn') });
  });

  // Either worker close keeps a report its lead had not taken (issue #43 for the idle close), so its
  // file is the starter's to fetch, as a delivered report's is.
  test.each([WORKER_CLOSED_REASON, WORKER_ENDED_REASON])('closed "%s" with the report still queued: it is kept, and the starter fetches its file', async (reason) => {
    const { t, report } = await reported(false);
    expect(await hub.closeThread(t, reason)).toBe(true);
    expect(store.findFile(report).state).toBe('queued');
    expect(await hub.fetchFile(O, report)).toMatchObject({ ok: true, name: 'shot.png', size: PNG.length });
    expect(await hub.fetchFile(B, report)).toEqual({ ok: false, text: agentStatusPhrase(ROLE_KIND[reason], { role: 'peer' }) });
  });

  test.each([WORKER_CLOSED_REASON, WORKER_ENDED_REASON])('closed "%s", a kept report whose permission is gone: refused as the close reads, and nothing about the thread changes', async (reason) => {
    const { t, report } = await reported(false);
    expect(await hub.closeThread(t, reason)).toBe(true);
    expect(store.findFile(report).state).toBe('queued');
    await h.setPolicy('b', { receive: false, receiveFrom: ['o'] });
    expect(await hub.fetchFile(O, report)).toEqual({ ok: false, text: agentStatusPhrase(ROLE_KIND[reason], { role: 'starter' }) });
    expect(store.thread(t)).toMatchObject({ state: 'closed', reason });
    expect(store.findFile(report).state).toBe('queued');
  });

  test('a peer file removed for space is refused with its reason', async () => {
    withTotal(100);
    const s = await hub.send(O, 'billing', 'build it');
    await hub.read(B, s.threadId);
    const a = await h.stage(B, 'a.bin', sixty('a'));
    expect((await hub.reply(B, s.threadId, 'first', { files: [a] })).ok).toBe(true);
    await hub.read(O, s.threadId);
    h.clock += FILE_KEEP_MS + 1;
    const b = await h.stage(O, 'b.bin', sixty('b'));
    await hub.reply(O, s.threadId, 'second', { files: [b] });
    expect(store.findFile(a).file.removed).toBe('storage limit');
    expect(await hub.closeThread(s.threadId, WORKER_CLOSED_REASON)).toBe(true);
    expect(await hub.fetchFile(O, a)).toEqual({ ok: false, text: refusalText('file-removed', { reason: 'storage limit' }) });
  });
});

describe('agentMailHub files: without a files object', () => {
  test('every call about files refuses file-not-staged; mail without files works as before', async () => {
    const plain = h.makeHub({ files: null });
    const refused = { ok: false, text: NOT_STAGED };
    expect(await plain.stageFile(O, { name: 'a.txt', size: 1 }, Readable.from([Buffer.from('a')]))).toEqual(refused);
    expect(await plain.send(O, 'billing', 'x', { files: ['f-aaaaaaaa'] })).toEqual(refused);
    const s = await plain.send(O, 'billing', 'no files');
    expect(s.text).toBe(`Sent. Thread ${s.threadId}. queued: billing/main is working`);
    expect(await plain.reply(B, s.threadId, 'y', { files: ['f-aaaaaaaa'] })).toEqual(refused);
    expect((await plain.reply(B, s.threadId, 'a plain reply')).ok).toBe(true);
    expect(await plain.fetchFile(B, 'f-aaaaaaaa')).toEqual(refused);
    expect(fs.readdirSync(filesDir())).toEqual([]);
  });

  test('a hub given files but no usable limits is not built', () => {
    for (const limits of [{ maxFileBytes: undefined }, { maxTotalBytes: undefined }, { maxTotalBytes: Infinity }, { maxFileBytes: 0 }, { maxTotalBytes: 1.5 }]) {
      expect(() => h.makeHub(limits), JSON.stringify(limits)).toThrow(/maxFileBytes and maxTotalBytes must be positive whole numbers/);
    }
    expect(() => h.makeHub({ files: null, maxFileBytes: undefined, maxTotalBytes: undefined })).not.toThrow();
  });
});
