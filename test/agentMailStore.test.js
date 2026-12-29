import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createAgentMailStore, WORKER_FAILED_REASON, WORKER_CLOSED_REASON, WORKER_ENDED_REASON, NOTE_KINDS, MSG_ID_RE, MAX_MESSAGES,
  FILE_KEEP_MS, FILE_REMOVED, MAX_FETCHES_KEPT, FILE_TYPES,
} from '../src/server/agentMailStore.js';
import { MAX_FILES_PER_MESSAGE } from '../src/server/agentMailFiles.js';

const A = { boxId: 'box-a', session: 'orders' };
const B = { boxId: 'box-b', session: 'billing' };
const DAY = 24 * 60 * 60 * 1000;
const ID = /^[a-hj-km-np-z2-9]{8}$/;

let dir; let clock; let stores;
const make = (extra = {}) => { const s = createAgentMailStore({ dataDir: dir, now: () => clock, ...extra }); stores.push(s); return s; };
const mailDir = () => path.join(dir, 'agent-mail');

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailstore-')); clock = 1_000_000; stores = []; });
afterEach(async () => { await Promise.all(stores.map((s) => s.whenIdle())); fs.rmSync(dir, { recursive: true, force: true }); });

describe('agentMailStore', () => {
  test('ids use the look-alike-free alphabet', () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    const m = s.addMessage(t.id, { from: 'starter', body: 'hi' });
    expect(t.id).toMatch(/^t-[a-hj-km-np-z2-9]{8}$/);
    expect(m.id).toMatch(/^m-[a-hj-km-np-z2-9]{8}$/);
  });

  test('first message is a task, later ones are replies', () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    expect(s.addMessage(t.id, { from: 'starter', body: 'do it' }).kind).toBe('task');
    expect(s.addMessage(t.id, { from: 'peer', body: 'done' }).kind).toBe('reply');
    expect(s.addMessage(t.id, { from: 'starter', body: 'ok' }).kind).toBe('reply');
  });

  test('returned threads are copies: mutating one does not touch the store', () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    s.addMessage(t.id, { from: 'starter', body: 'x' });
    const got = s.thread(t.id);
    got.messages[0].body = 'tampered'; got.state = 'closed'; got.starter.boxId = 'evil';
    s.threads()[0].messages.length = 0;
    const again = s.thread(t.id);
    expect(again.messages[0].body).toBe('x');
    expect(again.state).toBe('open');
    expect(again.starter.boxId).toBe('box-a');
    expect(s.thread('t-zzzzzzzz')).toBeNull();
    expect(s.thread('__proto__')).toBeNull();
  });

  test('threads are newest activity first', () => {
    const s = make();
    const t1 = s.createThread({ starter: A, peer: B });
    clock += 10; const t2 = s.createThread({ starter: B, peer: A });
    expect(s.threads().map((t) => t.id)).toEqual([t2.id, t1.id]);
    clock += 10; s.addMessage(t1.id, { from: 'starter', body: 'x' });
    expect(s.threads().map((t) => t.id)).toEqual([t1.id, t2.id]);
  });

  test('a thread file is 0600 and a second store loads it back', async () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    const m = s.addMessage(t.id, { from: 'starter', body: 'hello' });
    s.setMessageState(t.id, m.id, 'delivered', { deliveredAt: 77 });
    s.addRefusal({ from: A, target: 'nobody', reason: 'no such box' });
    await s.whenIdle();
    expect(fs.statSync(path.join(mailDir(), `${t.id}.json`)).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(mailDir(), 'refusals.json')).mode & 0o777).toBe(0o600);
    const s2 = make();
    await s2.load();
    expect(s2.thread(t.id)).toEqual(s.thread(t.id));
    expect(s2.thread(t.id).messages[0]).toMatchObject({ state: 'delivered', deliveredAt: 77, body: 'hello' });
    expect(s2.refusals()).toEqual(s.refusals());
  });

  test('toldAt is kept with a queued message across a reload and a hand-off; no other patch key is', async () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    const m = s.addMessage(t.id, { from: 'peer', body: 'a report' });
    s.setMessageState(t.id, m.id, 'queued', { toldAt: 41, somethingElse: 1 });
    expect(s.thread(t.id).messages[0]).toEqual({ ...m, toldAt: 41 });
    s.setMessageState(t.id, m.id, 'handed', { handedAt: 50, handedPane: '%3' });
    await s.whenIdle();
    const s2 = make();
    await s2.load();
    // back to queued, the hand-off forgotten, the telling kept: it is told once
    expect(s2.thread(t.id).messages[0]).toEqual({ ...m, toldAt: 41 });
    await s2.whenIdle();
  });

  test('load turns handed into queued and leaves delivered alone', async () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    const m1 = s.addMessage(t.id, { from: 'starter', body: 'one' });
    const m2 = s.addMessage(t.id, { from: 'peer', body: 'two' });
    s.setMessageState(t.id, m1.id, 'handed', { handedAt: 5, handedPane: '%3' });
    s.setMessageState(t.id, m2.id, 'delivered', { deliveredAt: 6 });
    await s.whenIdle();
    const s2 = make();
    await s2.load();
    const [a, b] = s2.thread(t.id).messages;
    expect(a.state).toBe('queued');
    expect(a.handedPane).toBeUndefined();
    expect(b.state).toBe('delivered');
    await s2.whenIdle();
    const onDisk = JSON.parse(fs.readFileSync(path.join(mailDir(), `${t.id}.json`), 'utf8'));
    expect(onDisk.messages[0].state).toBe('queued');
  });

  test('load ignores a file whose name is not a thread id', async () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    await s.whenIdle();
    const body = fs.readFileSync(path.join(mailDir(), `${t.id}.json`), 'utf8');
    for (const name of ['t-ABC.json', 't-abcdefg2.json.bak', 'x.json', 't-abcdefgi.json', 't-abcdefg.json']) {
      fs.writeFileSync(path.join(mailDir(), name), body.replace(t.id, name.replace('.json', '')));
    }
    const s2 = make();
    await s2.load();
    expect(s2.threads().map((x) => x.id)).toEqual([t.id]);
  });

  test('load ignores a file whose id does not match its name', async () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    await s.whenIdle();
    const body = fs.readFileSync(path.join(mailDir(), `${t.id}.json`), 'utf8');
    fs.writeFileSync(path.join(mailDir(), 't-bcdfghjk.json'), body);
    const s2 = make();
    await s2.load();
    expect(s2.threads().map((x) => x.id)).toEqual([t.id]);
  });

  test('a thread past 500 messages keeps the newest 500 and counts the rest', () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    for (let i = 0; i < 503; i++) s.addMessage(t.id, { from: i % 2 ? 'peer' : 'starter', body: `m${i}` });
    const th = s.thread(t.id);
    expect(th.messages).toHaveLength(500);
    expect(th.dropped).toBe(3);
    expect(th.messages[0].body).toBe('m3');
    expect(th.messages[499].body).toBe('m502');
    expect(th.messages.every((m) => m.kind === 'reply')).toBe(true);
  });

  test('closeThread drops undelivered messages and is false for an unknown id', () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    const m1 = s.addMessage(t.id, { from: 'starter', body: 'a' });
    const m2 = s.addMessage(t.id, { from: 'peer', body: 'b' });
    const m3 = s.addMessage(t.id, { from: 'starter', body: 'c' });
    s.setMessageState(t.id, m1.id, 'delivered', { deliveredAt: 1 });
    s.setMessageState(t.id, m2.id, 'handed', { handedAt: 2 });
    expect(s.closeThread(t.id, 'operator')).toBe(true);
    const th = s.thread(t.id);
    expect(th.state).toBe('closed');
    expect(th.reason).toBe('operator');
    expect(th.messages.map((m) => m.state)).toEqual(['delivered', 'dropped', 'dropped']);
    expect(m3.id).toBe(th.messages[2].id);
    expect(s.closeThread('t-zzzzzzzz', 'operator')).toBe(false);
    expect(s.closeThread('__proto__', 'operator')).toBe(false);
    expect(() => s.addMessage(t.id, { from: 'peer', body: 'late' })).toThrow();
  });

  test('prune deletes a thread idle 30 days and its file', async () => {
    const s = make();
    const old = s.createThread({ starter: A, peer: B });
    await s.whenIdle();
    clock += 29 * DAY;
    const fresh = s.createThread({ starter: B, peer: A });
    clock += 2 * DAY;
    s.prune();
    await s.whenIdle();
    expect(s.thread(old.id)).toBeNull();
    expect(s.thread(fresh.id)).not.toBeNull();
    expect(fs.existsSync(path.join(mailDir(), `${old.id}.json`))).toBe(false);
    expect(fs.existsSync(path.join(mailDir(), `${fresh.id}.json`))).toBe(true);
  });

  test('over 1000 threads the longest-idle closed ones go first; open ones stay', () => {
    const s = make();
    const open = s.createThread({ starter: A, peer: B }); // oldest, but open
    const closedIds = [];
    for (let i = 0; i < 1002; i++) {
      clock += 1000;
      const t = s.createThread({ starter: A, peer: B });
      closedIds.push(t.id);
      s.closeThread(t.id, 'operator');
    }
    expect(s.threads()).toHaveLength(1003);
    s.prune();
    const left = s.threads();
    expect(left).toHaveLength(1000);
    expect(left.some((t) => t.id === open.id)).toBe(true);
    expect(s.thread(closedIds[0])).toBeNull();
    expect(s.thread(closedIds[2])).toBeNull();
    expect(s.thread(closedIds[3])).not.toBeNull();
  });

  test('over 1000 threads with none closed: the longest-idle open ones are closed "storage limit" and deleted, down to 1000', async () => {
    const s = make();
    const ids = [];
    for (let i = 0; i < 1500; i++) {
      clock += 10_000; // 1500 threads over a little more than four hours
      ids.push(s.createThread({ starter: A, peer: B }).id);
    }
    await s.whenIdle();
    expect(s.count()).toBe(1500);
    const closed = [];
    s.prune({ close: (id) => { closed.push(id); return s.closeThread(id, 'storage limit'); } });
    // The survivors are the 1000 most recently active; the 500 longest idle went, oldest first.
    expect(s.count()).toBe(1000);
    expect(s.threads().map((t) => t.id).sort()).toEqual(ids.slice(500).sort());
    expect(closed).toEqual(ids.slice(0, 500));
    await s.whenIdle();
    expect(fs.readdirSync(mailDir()).filter((n) => n.startsWith('t-'))).toHaveLength(1000);
    expect(fs.existsSync(path.join(mailDir(), `${ids[0]}.json`))).toBe(false);
    // Without a close of the caller's, the store closes them itself; the result is the same.
    const s2 = make();
    await s2.load();
    for (let i = 0; i < 300; i++) { clock += 10_000; s2.createThread({ starter: A, peer: B }); }
    s2.prune();
    expect(s2.count()).toBe(1000);
    expect(s2.thread(ids[500])).toBeNull();
    expect(s2.thread(ids[800])).not.toBeNull();
  });

  test('a thread active within the last hour is never removed for storage: a flood stays, and there is no room', () => {
    const s = make();
    const old = s.createThread({ starter: A, peer: B });
    clock += 3_600_001; // just over an hour idle
    for (let i = 0; i < 1005; i++) s.createThread({ starter: A, peer: B });
    clock += 3_600_000; // the flood is exactly an hour old: still recent
    s.prune();
    // Only the one idle longer than the hour went; the rest stay above the bound.
    expect(s.thread(old.id)).toBeNull();
    expect(s.count()).toBe(1005);
    expect(s.hasRoom()).toBe(false);
    expect(s.count()).toBe(1005);
    // A millisecond later they are no longer recent: room is made for exactly one more.
    clock += 1;
    expect(s.hasRoom()).toBe(true);
    expect(s.count()).toBe(999);
  });

  test('hasRoom is true below 1000 without pruning, and at 1000 removes a closed thread before any open one', () => {
    const s = make();
    const closed = s.createThread({ starter: A, peer: B });
    s.closeThread(closed.id, 'operator');
    for (let i = 0; i < 998; i++) s.createThread({ starter: A, peer: B });
    expect(s.count()).toBe(999);
    expect(s.hasRoom()).toBe(true);
    expect(s.count()).toBe(999); // nothing pruned
    s.createThread({ starter: A, peer: B });
    expect(s.hasRoom()).toBe(true); // the closed one went, though it was active this hour
    expect(s.thread(closed.id)).toBeNull();
    expect(s.count()).toBe(999);
  });

  test('"storage limit" is a close reason; an unknown reason still throws', () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    expect(s.closeThread(t.id, 'storage limit')).toBe(true);
    expect(s.thread(t.id)).toMatchObject({ state: 'closed', reason: 'storage limit' });
    const t2 = s.createThread({ starter: A, peer: B });
    expect(() => s.closeThread(t2.id, 'because')).toThrow();
  });

  test('a worker that did not start is a close reason that drops what was not delivered', () => {
    expect(WORKER_FAILED_REASON).toBe('worker did not start');
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    const m1 = s.addMessage(t.id, { from: 'starter', body: 'a' });
    s.addMessage(t.id, { from: 'starter', body: 'b' });
    s.setMessageState(t.id, m1.id, 'delivered', { deliveredAt: 1 });
    expect(s.closeThread(t.id, WORKER_FAILED_REASON)).toBe(true);
    expect(s.thread(t.id)).toMatchObject({ state: 'closed', reason: 'worker did not start' });
    expect(s.thread(t.id).messages.map((m) => m.state)).toEqual(['delivered', 'dropped']);
    const t2 = s.createThread({ starter: A, peer: B });
    expect(() => s.closeThread(t2.id, 'worker did not start!')).toThrow();
  });

  test('refusals keep the newest 200', async () => {
    const s = make();
    for (let i = 0; i < 205; i++) { clock += 1; s.addRefusal({ from: A, target: `t${i}`, reason: 'nope' }); }
    const r = s.refusals();
    expect(r).toHaveLength(200);
    expect(r[0].target).toBe('t204');
    expect(r[199].target).toBe('t5');
    expect(r[0]).toEqual({ at: clock, from: A, target: 't204', reason: 'nope' });
    await s.whenIdle();
    const s2 = make(); await s2.load();
    expect(s2.refusals()).toHaveLength(200);
  });

  test('whenIdle resolves after the last write landed', async () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    for (let i = 0; i < 20; i++) s.addMessage(t.id, { from: 'starter', body: `b${i}` });
    await s.whenIdle();
    const onDisk = JSON.parse(fs.readFileSync(path.join(mailDir(), `${t.id}.json`), 'utf8'));
    expect(onDisk.messages).toHaveLength(20);
    expect(fs.readdirSync(mailDir()).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  test('id minting rejects out-of-range bytes and retries a collision', () => {
    const seq = [Buffer.alloc(16, 0), Buffer.alloc(16, 250), Buffer.alloc(16, 1)];
    let i = 0;
    const s = make({ randomBytes: () => seq[Math.min(i++, 2)] });
    const t1 = s.createThread({ starter: A, peer: B });
    expect(t1.id).toBe('t-aaaaaaaa');
    const t2 = s.createThread({ starter: A, peer: B });
    expect(t2.id).toBe('t-bbbbbbbb'); // 250 skipped, then byte 1
    expect(t2.id.slice(2)).toMatch(ID);
  });
});

// ---- files on a message (design 5.3): the catalogue; the bytes are agentMailFiles.js's ----

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const SHA = 'a'.repeat(64);
const fid = (i) => `f-bbbbbbb${'abcdefghjkmnpqrstuvwxyz23456789'[i]}`;
// An entry as the files module's `take` returns it.
const file = (i, extra = {}) => ({ id: fid(i), name: `report-${i}.txt`, size: 40, type: 'text', sha256: SHA, ...extra });
const stored = (i, extra = {}) => ({ ...file(i), fetches: [], fetchCount: 0, ...extra });
const thFile = (id) => path.join(mailDir(), `${id}.json`);

describe('agentMailStore: files', () => {
  test('the exported constants are the design\'s', () => {
    expect(FILE_KEEP_MS).toBe(60 * 60 * 1000);
    expect(FILE_REMOVED).toEqual(['storage limit', 'missing']);
    expect(MAX_FETCHES_KEPT).toBe(20);
    expect(MAX_FILES_PER_MESSAGE).toBe(5); // the store keeps its own copy of the number: it cannot import the files module
  });

  test('addMessage stores files with an empty fetch log, and a message without files has no files key', () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    const plain = s.addMessage(t.id, { from: 'starter', body: 'no files' });
    const empty = s.addMessage(t.id, { from: 'peer', body: 'empty list', files: [] });
    const withFiles = s.addMessage(t.id, { from: 'starter', body: 'two files', files: [file(0), file(1, { type: 'image/png' })] });
    expect(Object.hasOwn(plain, 'files')).toBe(false);
    expect(Object.hasOwn(empty, 'files')).toBe(false);
    expect(withFiles.files).toEqual([stored(0), stored(1, { type: 'image/png' })]);
    const msgs = s.thread(t.id).messages;
    expect(Object.hasOwn(msgs[0], 'files')).toBe(false);
    expect(Object.hasOwn(msgs[1], 'files')).toBe(false);
    expect(msgs[2].files).toEqual(withFiles.files);
  });

  test('addMessage keeps only the catalogue fields of an entry it is given', () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    const m = s.addMessage(t.id, { from: 'starter', body: 'x', files: [file(0, { removed: 'missing', path: '/etc/passwd', fetchCount: 9, fetches: [{ boxId: 'x', session: 'y', at: 1 }] })] });
    expect(m.files).toEqual([stored(0)]);
    expect(s.attachedBytes()).toBe(40);
  });

  test('addMessage refuses a file entry that could not be reloaded, and stores nothing', () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    const bad = [
      [file(0, { id: 'f-short' })],
      [file(0, { id: ['f-bbbbbbba'] })],
      [file(0, { name: '.hidden' })],
      [file(0, { name: 'a/b.txt' })],
      [file(0, { size: 0 })],
      [file(0, { size: 1.5 })],
      [file(0, { size: Number.MAX_SAFE_INTEGER + 1 })],
      [file(0, { type: 'video/mp4' })],
      [file(0, { sha256: 'A'.repeat(64) })],
      [file(0, { sha256: 'a'.repeat(63) })],
      [file(0, { sha256: undefined })],
      [0, 1, 2, 3, 4, 5].map((i) => file(i)),
      [null],
      'f-bbbbbbba',
    ];
    for (const files of bad) expect(() => s.addMessage(t.id, { from: 'starter', body: 'x', files })).toThrow(/addMessage/);
    expect(s.thread(t.id).messages).toEqual([]);
    expect(s.attachedBytes()).toBe(0);
    // Five is the most a message carries.
    expect(s.addMessage(t.id, { from: 'starter', body: 'five', files: [0, 1, 2, 3, 4].map((i) => file(i)) }).files).toHaveLength(5);
  });

  test('every type label is accepted', () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    FILE_TYPES.forEach((type, i) => { s.addMessage(t.id, { from: 'starter', body: type, files: [file(i, { type })] }); });
    expect(s.thread(t.id).messages.map((m) => m.files[0].type)).toEqual([...FILE_TYPES]);
  });

  test('files survive a reload byte for byte', async () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    const m = s.addMessage(t.id, { from: 'starter', body: 'two', files: [file(0), file(1)] });
    s.setMessageState(t.id, m.id, 'delivered', { deliveredAt: 5 });
    await s.whenIdle(); // what follows must be written by its own change, not by an earlier write still in flight
    s.noteFetch(fid(0), B);
    s.noteFetch(fid(0), { boxId: 'box-c', session: 'web01' });
    await s.whenIdle();
    clock += 2 * HOUR;
    expect(s.makeFileRoom(40, 80)).toEqual({ ok: true, removed: [fid(0)] }); // one of the two goes: the first in the message
    await s.whenIdle();
    const s2 = make();
    await s2.load();
    expect(s2.thread(t.id)).toEqual(s.thread(t.id));
    expect(s2.thread(t.id).messages[0].files[0]).toMatchObject({ removed: 'storage limit', fetchCount: 2 });
    expect(s2.thread(t.id).messages[0].files[0].fetches).toHaveLength(2);
    expect(s2.attachedBytes()).toBe(40);
  });

  test('a thread file whose files entry is malformed is quarantined', async () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    s.addMessage(t.id, { from: 'starter', body: 'x', files: [file(0)] });
    await s.whenIdle();
    const good = JSON.parse(fs.readFileSync(thFile(t.id), 'utf8'));
    const fetch = { boxId: 'box-b', session: 'billing', at: 5 };
    const cases = {
      'a bad id': (f) => { f.id = 'f-nope'; },
      'a hidden name': (f) => { f.name = '.secret'; },
      'a name with a slash': (f) => { f.name = '../x'; },
      'size 0': (f) => { f.size = 0; },
      'a negative size': (f) => { f.size = -4; },
      'a string size': (f) => { f.size = '40'; },
      'an unknown type': (f) => { f.type = 'video/mp4'; },
      'a short sha256': (f) => { f.sha256 = 'abc'; },
      'an upper-case sha256': (f) => { f.sha256 = 'A'.repeat(64); },
      'a negative fetchCount': (f) => { f.fetchCount = -1; },
      'a missing fetchCount': (f) => { delete f.fetchCount; },
      'fetches that is not a list': (f) => { f.fetches = {}; },
      'a fetch with no session': (f) => { f.fetches = [{ boxId: 'box-b', at: 5 }]; },
      'a fetch with a bad time': (f) => { f.fetches = [{ ...fetch, at: 'now' }]; },
      '21 fetches': (f) => { f.fetches = Array.from({ length: 21 }, () => fetch); },
      'an unknown removed reason': (f) => { f.removed = 'because'; },
    };
    for (const [label, breakIt] of Object.entries(cases)) {
      const doc = structuredClone(good);
      breakIt(doc.messages[0].files[0]);
      fs.writeFileSync(thFile(t.id), JSON.stringify(doc));
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      const s2 = make();
      await s2.load();
      expect(s2.thread(t.id), label).toBeNull();
      expect(logged, label).toHaveBeenCalledTimes(1);
      logged.mockRestore();
      expect(fs.existsSync(thFile(t.id)), label).toBe(false);
      for (const n of fs.readdirSync(mailDir())) if (n.includes('.corrupt-')) fs.unlinkSync(path.join(mailDir(), n));
    }
    // The structural cases: an empty list, six entries, files that is not an array.
    const structural = [
      (m) => { m.files = []; },
      (m) => { m.files = Array.from({ length: 6 }, (_, i) => ({ ...good.messages[0].files[0], id: fid(i) })); },
      (m) => { m.files = null; },
      (m) => { m.files = 'f-bbbbbbba'; },
    ];
    for (const breakIt of structural) {
      const doc = structuredClone(good);
      breakIt(doc.messages[0]);
      fs.writeFileSync(thFile(t.id), JSON.stringify(doc));
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      const s2 = make();
      await s2.load();
      expect(s2.thread(t.id)).toBeNull();
      logged.mockRestore();
      for (const n of fs.readdirSync(mailDir())) if (n.includes('.corrupt-')) fs.unlinkSync(path.join(mailDir(), n));
    }
    // The untouched file still loads, and so does one with 20 fetches and a removed mark.
    const ok = structuredClone(good);
    ok.messages[0].files[0].fetches = Array.from({ length: 20 }, () => fetch);
    ok.messages[0].files[0].fetchCount = 31;
    ok.messages[0].files[0].removed = 'missing';
    fs.writeFileSync(thFile(t.id), JSON.stringify(ok));
    const s3 = make();
    await s3.load();
    expect(s3.thread(t.id).messages[0].files[0]).toMatchObject({ fetchCount: 31, removed: 'missing' });
  });

  test('a message with no files key still loads', async () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    s.addMessage(t.id, { from: 'starter', body: 'old style' });
    await s.whenIdle();
    expect(Object.hasOwn(JSON.parse(fs.readFileSync(thFile(t.id), 'utf8')).messages[0], 'files')).toBe(false);
    const s2 = make();
    await s2.load();
    expect(s2.thread(t.id).messages[0].body).toBe('old style');
  });

  test('fileRows lists every file newest first with its thread, message, side and participants', () => {
    const s = make();
    const t1 = s.createThread({ starter: A, peer: B });
    const m1 = s.addMessage(t1.id, { from: 'starter', body: 'one', files: [file(0), file(1)] });
    clock += 10;
    const t2 = s.createThread({ starter: B, peer: A });
    const m2 = s.addMessage(t2.id, { from: 'starter', body: 'two', files: [file(2)] });
    clock += 10;
    const m3 = s.addMessage(t1.id, { from: 'peer', body: 'three', files: [file(3)] });
    s.addMessage(t1.id, { from: 'starter', body: 'no files here' });
    s.setMessageState(t1.id, m3.id, 'delivered', { deliveredAt: 1 });
    const rows = s.fileRows();
    expect(rows.map((r) => r.file.id)).toEqual([fid(3), fid(2), fid(0), fid(1)]);
    expect(rows[0]).toEqual({ threadId: t1.id, messageId: m3.id, at: m3.at, from: 'peer', state: 'delivered', starter: A, peer: B, file: stored(3) });
    expect(rows[1]).toEqual({ threadId: t2.id, messageId: m2.id, at: m2.at, from: 'starter', state: 'queued', starter: B, peer: A, file: stored(2) });
    expect(rows[2]).toMatchObject({ threadId: t1.id, messageId: m1.id, at: m1.at, from: 'starter', file: stored(0) });
    expect(s.fileRows()).toHaveLength(4);
    expect(make().fileRows()).toEqual([]);
  });

  test('fileRows breaks a tie on the clock by the order things were added', () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    s.addMessage(t.id, { from: 'starter', body: 'first', files: [file(0), file(1)] });
    s.addMessage(t.id, { from: 'peer', body: 'second', files: [file(2)] });
    expect(s.fileRows().map((r) => r.file.id)).toEqual([fid(2), fid(0), fid(1)]);
  });

  test('fileRows and findFile hand out copies', () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    s.addMessage(t.id, { from: 'starter', body: 'x', files: [file(0)] });
    const row = s.fileRows()[0];
    row.file.name = 'tampered.txt'; row.file.fetches.push({ boxId: 'x', session: 'y', at: 1 }); row.starter.boxId = 'evil';
    const found = s.findFile(fid(0));
    found.file.size = 1; found.file.removed = 'missing';
    expect(s.fileRows()[0].file).toEqual(stored(0));
    expect(s.fileRows()[0].starter).toEqual(A);
    expect(s.attachedBytes()).toBe(40);
  });

  test('findFile finds an attached file and is null for an unknown id', () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    s.addMessage(t.id, { from: 'starter', body: 'a', files: [file(0)] });
    const m = s.addMessage(t.id, { from: 'peer', body: 'b', files: [file(1)] });
    s.setMessageState(t.id, m.id, 'handed', { handedAt: 3 });
    expect(s.findFile(fid(1))).toEqual({ threadId: t.id, messageId: m.id, from: 'peer', state: 'handed', file: stored(1) });
    expect(s.findFile(fid(0))).toMatchObject({ from: 'starter', state: 'queued' });
    expect(s.findFile(fid(2))).toBeNull();
    expect(s.findFile('__proto__')).toBeNull();
    expect(s.findFile(undefined)).toBeNull();
    expect(s.findFile(['f-bbbbbbba'])).toBeNull();
  });

  test('findFile prefers the live entry when a removed one shares its id, and finds a removed one when it is alone', async () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    const old = s.addMessage(t.id, { from: 'starter', body: 'old', files: [file(0)] });
    clock += 2 * HOUR;
    expect(s.makeFileRoom(40, 40).removed).toEqual([fid(0)]);
    expect(s.findFile(fid(0))).toMatchObject({ messageId: old.id, file: { removed: 'storage limit' } });
    // The store does not refuse a second entry with that id (index.js's idTaken keeps the files
    // object from minting one); should one come, the entry with bytes is the one found.
    clock += 10;
    const fresh = s.addMessage(t.id, { from: 'peer', body: 'again', files: [file(0, { size: 7, name: 'second.txt' })] });
    const hit = s.findFile(fid(0));
    expect(hit).toMatchObject({ messageId: fresh.id, from: 'peer', file: { name: 'second.txt', size: 7 } });
    expect(Object.hasOwn(hit.file, 'removed')).toBe(false);
    // The order of the two messages in the thread does not matter: read it back the other way round.
    await s.whenIdle();
    const doc = JSON.parse(fs.readFileSync(thFile(t.id), 'utf8'));
    doc.messages.reverse();
    fs.writeFileSync(thFile(t.id), JSON.stringify(doc));
    const s2 = make();
    await s2.load();
    expect(s2.thread(t.id).messages[0].id).toBe(fresh.id);
    expect(s2.findFile(fid(0))).toMatchObject({ messageId: fresh.id, file: { name: 'second.txt' } });
    // Once the live one is removed as well, only removed entries are left and one of them is found.
    clock += 2 * HOUR;
    expect(s.makeFileRoom(7, 7).removed).toEqual([fid(0)]);
    expect(s.findFile(fid(0)).file.removed).toBe('storage limit');
  });

  test('noteFetch counts every fetch and keeps the last 20', async () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    s.addMessage(t.id, { from: 'starter', body: 'x', files: [file(0), file(1)] });
    await s.whenIdle();
    for (let i = 1; i <= 25; i++) { clock += 1000; s.noteFetch(fid(0), { boxId: `box-${i}`, session: `s${i}` }); }
    const f = s.findFile(fid(0)).file;
    expect(f.fetchCount).toBe(25);
    expect(f.fetches).toHaveLength(20);
    expect(f.fetches[0]).toEqual({ boxId: 'box-6', session: 's6', at: 1_000_000 + 6000 });
    expect(f.fetches[19]).toEqual({ boxId: 'box-25', session: 's25', at: 1_000_000 + 25000 });
    expect(s.findFile(fid(1)).file).toEqual(stored(1)); // the sibling is untouched
    await s.whenIdle();
    const s2 = make(); await s2.load();
    expect(s2.findFile(fid(0)).file).toEqual(f);
  });

  test('noteFetch records only the box and the session', () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    s.addMessage(t.id, { from: 'starter', body: 'x', files: [file(0)] });
    s.noteFetch(fid(0), { boxId: 'box-b', session: 'billing', extra: 'nope', at: 1 });
    expect(s.findFile(fid(0)).file.fetches).toEqual([{ boxId: 'box-b', session: 'billing', at: clock }]);
  });

  test('noteFetch on an unknown file does nothing, on a removed one it records the fetch; a bad caller throws', async () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    s.addMessage(t.id, { from: 'starter', body: 'x', files: [file(0)] });
    await s.whenIdle();
    const before = s.thread(t.id);
    s.noteFetch(fid(5), B);
    s.noteFetch('__proto__', B);
    expect(s.thread(t.id)).toEqual(before);
    clock += 2 * HOUR;
    s.makeFileRoom(40, 40);
    // The grant came before the removal, so the bytes went out: the fetch is part of the trace.
    s.noteFetch(fid(0), B);
    expect(s.findFile(fid(0)).file).toMatchObject({ removed: 'storage limit', fetchCount: 1, fetches: [{ ...B, at: clock }] });
    s.addMessage(t.id, { from: 'peer', body: 'y', files: [file(1)] });
    expect(() => s.noteFetch(fid(1), { boxId: 'box-b' })).toThrow(/noteFetch/);
    expect(() => s.noteFetch(fid(1), null)).toThrow(/noteFetch/);
    expect(s.findFile(fid(1)).file.fetchCount).toBe(0);
  });

  test('a fetch that completes after its file was removed for space grows the removed entry, which still counts for nothing', async () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    s.addMessage(t.id, { from: 'starter', body: 'x', files: [file(0), file(1)] });
    s.noteFetch(fid(0), B);
    clock += 2 * HOUR;
    expect(s.makeFileRoom(80, 80).removed).toEqual([fid(0), fid(1)]);
    clock += 1000;
    s.noteFetch(fid(0), B);
    clock += 1000;
    s.noteFetch(fid(0), { boxId: 'box-c', session: 'web01' });
    const f = s.findFile(fid(0)).file;
    expect(f.removed).toBe('storage limit');
    expect(f.fetchCount).toBe(3);
    expect(f.fetches).toEqual([
      { ...B, at: clock - 2 * HOUR - 2000 },
      { ...B, at: clock - 1000 },
      { boxId: 'box-c', session: 'web01', at: clock },
    ]);
    expect(s.findFile(fid(1)).file).toMatchObject({ removed: 'storage limit', fetchCount: 0, fetches: [] });
    // Still removed for every other purpose: no bytes counted, nothing more to remove.
    expect(s.attachedBytes()).toBe(0);
    expect(s.makeFileRoom(80, 80)).toEqual({ ok: true, removed: [] });
    await s.whenIdle();
    const s2 = make(); await s2.load();
    expect(s2.findFile(fid(0)).file).toEqual(f);
  });

  test('a fetch lands on the live entry when a removed one shares its id', () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    s.addMessage(t.id, { from: 'starter', body: 'old', files: [file(0)] });
    clock += 2 * HOUR;
    s.makeFileRoom(40, 40);
    s.addMessage(t.id, { from: 'peer', body: 'again', files: [file(0)] });
    s.noteFetch(fid(0), B);
    const [first, second] = s.thread(t.id).messages;
    expect(first.files[0]).toMatchObject({ removed: 'storage limit', fetchCount: 0 });
    expect(second.files[0]).toMatchObject({ fetchCount: 1 });
  });

  test('attachedBytes sums the entries that are not removed', () => {
    const s = make();
    expect(s.attachedBytes()).toBe(0);
    const t = s.createThread({ starter: A, peer: B });
    s.addMessage(t.id, { from: 'starter', body: 'a', files: [file(0, { size: 10 }), file(1, { size: 20 })] });
    const t2 = s.createThread({ starter: B, peer: A });
    s.addMessage(t2.id, { from: 'starter', body: 'b', files: [file(2, { size: 300 })] });
    expect(s.attachedBytes()).toBe(330);
    s.closeThread(t.id, 'operator'); // a closed thread keeps its files
    expect(s.attachedBytes()).toBe(330);
    expect(s.thread(t.id).messages[0].files).toHaveLength(2);
  });

  test('makeFileRoom does nothing when the new bytes already fit', () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    s.addMessage(t.id, { from: 'starter', body: 'a', files: [file(0)] });
    clock += 5 * HOUR;
    expect(s.makeFileRoom(60, 100)).toEqual({ ok: true, removed: [] });
    expect(s.makeFileRoom(0, 40)).toEqual({ ok: true, removed: [] });
    expect(s.findFile(fid(0)).file).toEqual(stored(0));
  });

  test('makeFileRoom removes the oldest files first until the new bytes fit', async () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    s.addMessage(t.id, { from: 'starter', body: 'oldest', files: [file(0, { size: 30 })] });
    const t2 = s.createThread({ starter: B, peer: A });
    clock += 1 * HOUR;
    s.addMessage(t2.id, { from: 'starter', body: 'middle', files: [file(1, { size: 30 })] });
    clock += 30 * MIN;
    s.addMessage(t.id, { from: 'peer', body: 'newest', files: [file(2, { size: 30 })] });
    // The three files are 3 h, 2 h and 90 min old at the moment of the call.
    clock += 90 * MIN;
    await s.whenIdle();
    expect(s.attachedBytes()).toBe(90);
    expect(s.makeFileRoom(40, 100)).toEqual({ ok: true, removed: [fid(0)] }); // 90 + 40 over by 30: the oldest alone is enough
    expect(s.findFile(fid(0)).file.removed).toBe('storage limit');
    expect(Object.hasOwn(s.findFile(fid(1)).file, 'removed')).toBe(false);
    expect(Object.hasOwn(s.findFile(fid(2)).file, 'removed')).toBe(false);
    expect(s.attachedBytes()).toBe(60);
    // More room needed: the next oldest goes, the newest stays.
    expect(s.makeFileRoom(70, 100)).toEqual({ ok: true, removed: [fid(1)] });
    expect(s.attachedBytes()).toBe(30);
    // Both threads were rewritten.
    await s.whenIdle();
    const s2 = make(); await s2.load();
    expect(s2.findFile(fid(0)).file.removed).toBe('storage limit');
    expect(s2.findFile(fid(1)).file.removed).toBe('storage limit');
    expect(Object.hasOwn(s2.findFile(fid(2)).file, 'removed')).toBe(false);
    expect(s2.attachedBytes()).toBe(30);
  });

  test('makeFileRoom takes as many as it needs, oldest message first, and the message text stays', () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    s.addMessage(t.id, { from: 'starter', body: 'one', files: [file(0, { size: 30 }), file(1, { size: 30 })] });
    clock += 10;
    s.addMessage(t.id, { from: 'peer', body: 'two', files: [file(2, { size: 30 })] });
    clock += 2 * HOUR;
    expect(s.makeFileRoom(50, 100)).toEqual({ ok: true, removed: [fid(0), fid(1)] }); // 90 + 50 over by 40: two files
    const msgs = s.thread(t.id).messages;
    expect(msgs.map((m) => m.body)).toEqual(['one', 'two']);
    expect(msgs[0].files.map((f) => f.removed)).toEqual(['storage limit', 'storage limit']);
    expect(msgs[0].files.map((f) => f.name)).toEqual(['report-0.txt', 'report-1.txt']);
    expect(Object.hasOwn(msgs[1].files[0], 'removed')).toBe(false);
  });

  test('makeFileRoom never removes a file under an hour old, and then changes nothing', async () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    s.addMessage(t.id, { from: 'starter', body: 'x', files: [file(0), file(1)] });
    clock += 30 * MIN;
    await s.whenIdle();
    const before = s.thread(t.id);
    expect(s.makeFileRoom(40, 100)).toEqual({ ok: false, removed: [] });
    expect(s.thread(t.id)).toEqual(before);
    expect(s.attachedBytes()).toBe(80);
    // Exactly an hour is still recent, as for threads; a millisecond more is not.
    clock += 30 * MIN;
    expect(s.makeFileRoom(40, 100)).toEqual({ ok: false, removed: [] });
    clock += 1;
    expect(s.makeFileRoom(40, 100)).toEqual({ ok: true, removed: [fid(0)] });
  });

  test('makeFileRoom that cannot reach room by removing what it may removes nothing at all', async () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    s.addMessage(t.id, { from: 'starter', body: 'old', files: [file(0, { size: 10 })] });
    clock += 3 * HOUR;
    s.addMessage(t.id, { from: 'peer', body: 'fresh', files: [file(1, { size: 90 })] });
    await s.whenIdle();
    const before = s.thread(t.id);
    // Removing the old 10 bytes would leave 90 + 40 over a limit of 100.
    expect(s.makeFileRoom(40, 100)).toEqual({ ok: false, removed: [] });
    expect(s.thread(t.id)).toEqual(before);
    expect(s.attachedBytes()).toBe(100);
  });

  test('makeFileRoom for more bytes than the limit is refused whatever is attached', () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    s.addMessage(t.id, { from: 'starter', body: 'old', files: [file(0)] });
    clock += 5 * HOUR;
    expect(s.makeFileRoom(101, 100)).toEqual({ ok: false, removed: [] });
    expect(Object.hasOwn(s.findFile(fid(0)).file, 'removed')).toBe(false);
    expect(s.makeFileRoom(100, 100)).toEqual({ ok: true, removed: [fid(0)] });
  });

  test('makeFileRoom refuses a size or limit it cannot compare, and changes nothing', async () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    s.addMessage(t.id, { from: 'starter', body: 'x', files: [file(0), file(1)] });
    clock += 3 * HOUR; // both files are old enough to be removed
    await s.whenIdle();
    const before = s.thread(t.id);
    const bad = [
      [NaN, 100], [40, NaN], [40, undefined], [undefined, 100], [undefined, undefined],
      [-1, 100], [-40, 0], [40.5, 100], [40, 100.5], ['40', 100], [40, '100'], [null, 100], [40, null],
      [Infinity, 100], [40, Infinity], [40, -Infinity], [Number.MAX_SAFE_INTEGER + 1, 100], [40, Number.MAX_SAFE_INTEGER + 1],
    ];
    for (const [bytes, limit] of bad) {
      expect(s.makeFileRoom(bytes, limit), `makeFileRoom(${String(bytes)}, ${String(limit)})`).toEqual({ ok: false, removed: [] });
    }
    expect(s.makeFileRoom(), 'no arguments').toEqual({ ok: false, removed: [] });
    expect(s.thread(t.id)).toEqual(before);
    expect(s.attachedBytes()).toBe(80);
    // The same two files are still given up for a size and limit that do compare.
    expect(s.makeFileRoom(40, 80)).toEqual({ ok: true, removed: [fid(0)] });
    // Zero bytes is a size, and fits whatever is attached.
    expect(s.makeFileRoom(0, 40)).toEqual({ ok: true, removed: [] });
  });

  test('a removed file keeps its catalogue entry and stops counting', () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    s.addMessage(t.id, { from: 'starter', body: 'x', files: [file(0), file(1)] });
    s.noteFetch(fid(0), B);
    clock += 2 * HOUR;
    expect(s.attachedBytes()).toBe(80);
    expect(s.makeFileRoom(40, 80).removed).toEqual([fid(0)]);
    expect(s.attachedBytes()).toBe(40);
    expect(s.fileRows().map((r) => r.file.id)).toEqual([fid(0), fid(1)]);
    expect(s.fileRows()[0].file).toEqual(stored(0, { removed: 'storage limit', fetchCount: 1, fetches: [{ ...B, at: 1_000_000 }] }));
    // A removed entry is not asked again.
    expect(s.makeFileRoom(40, 80)).toEqual({ ok: true, removed: [] });
    expect(s.makeFileRoom(70, 80)).toEqual({ ok: true, removed: [fid(1)] });
    expect(s.makeFileRoom(70, 80)).toEqual({ ok: true, removed: [] });
  });

  test('a removed entry that shares an id with a live one is not counted or removed again', () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    s.addMessage(t.id, { from: 'starter', body: 'old', files: [file(0, { size: 50 })] });
    clock += 2 * HOUR;
    s.makeFileRoom(50, 50);
    s.addMessage(t.id, { from: 'peer', body: 'new', files: [file(0, { size: 20 })] });
    expect(s.attachedBytes()).toBe(20);
    clock += 2 * HOUR;
    expect(s.makeFileRoom(40, 50)).toEqual({ ok: true, removed: [fid(0)] });
    const [first, second] = s.thread(t.id).messages;
    expect(first.files[0]).toMatchObject({ size: 50, removed: 'storage limit' });
    expect(second.files[0]).toMatchObject({ size: 20, removed: 'storage limit' });
  });

  test('closeThread leaves files alone', () => {
    const gone = [];
    const s = make({ onFilesGone: (ids) => gone.push(ids) });
    const t = s.createThread({ starter: A, peer: B });
    s.addMessage(t.id, { from: 'starter', body: 'x', files: [file(0)] });
    expect(s.closeThread(t.id, 'operator')).toBe(true);
    expect(s.thread(t.id).messages[0]).toMatchObject({ state: 'dropped', files: [stored(0)] });
    expect(s.attachedBytes()).toBe(40);
    expect(s.findFile(fid(0))).toMatchObject({ state: 'dropped' });
    expect(gone).toEqual([]);
  });

  test('trimming past 500 messages reports the trimmed messages\' files once', () => {
    const calls = [];
    const s = make({ onFilesGone: (ids) => calls.push(ids) });
    const t = s.createThread({ starter: A, peer: B });
    s.addMessage(t.id, { from: 'starter', body: 'm0', files: [file(0), file(1)] });
    s.addMessage(t.id, { from: 'peer', body: 'm1', files: [file(2)] });
    s.addMessage(t.id, { from: 'starter', body: 'm2', files: [file(3)] });
    for (let i = 3; i < 500; i++) s.addMessage(t.id, { from: 'peer', body: `m${i}` });
    expect(calls).toEqual([]);
    s.addMessage(t.id, { from: 'starter', body: 'm500' }); // m0 trimmed
    expect(calls).toEqual([[fid(0), fid(1)]]);
    s.addMessage(t.id, { from: 'starter', body: 'm501' }); // m1 trimmed
    expect(calls).toEqual([[fid(0), fid(1)], [fid(2)]]);
    s.addMessage(t.id, { from: 'peer', body: 'm502' }); // m2 trimmed
    s.addMessage(t.id, { from: 'peer', body: 'm503' }); // a plain one: nothing to report
    expect(calls).toEqual([[fid(0), fid(1)], [fid(2)], [fid(3)]]);
    expect(s.thread(t.id).dropped).toBe(4);
  });

  test('trimming does not name a file that was already removed, nor a re-minted id on its behalf', () => {
    const calls = [];
    const s = make({ onFilesGone: (ids) => calls.push(ids) });
    const t = s.createThread({ starter: A, peer: B });
    s.addMessage(t.id, { from: 'starter', body: 'm0', files: [file(0), file(1)] });
    clock += 2 * HOUR;
    s.makeFileRoom(40, 40); // takes both: the new 40 bytes need all of the room
    expect(s.attachedBytes()).toBe(0);
    s.addMessage(t.id, { from: 'peer', body: 'm1', files: [file(0)] }); // the id comes back
    for (let i = 2; i < 500; i++) s.addMessage(t.id, { from: 'peer', body: `m${i}` });
    s.addMessage(t.id, { from: 'peer', body: 'm500' }); // m0 trimmed: both entries already removed
    expect(calls).toEqual([]);
    s.addMessage(t.id, { from: 'peer', body: 'm501' }); // m1 trimmed: its live entry goes
    expect(calls).toEqual([[fid(0)]]);
  });

  test('prune reports the files of a thread deleted for age, not those already removed', async () => {
    const calls = [];
    const s = make({ onFilesGone: (ids) => calls.push(ids) });
    const old = s.createThread({ starter: A, peer: B });
    s.addMessage(old.id, { from: 'starter', body: 'x', files: [file(0), file(1)] });
    s.addMessage(old.id, { from: 'peer', body: 'y', files: [file(2)] });
    clock += 2 * HOUR;
    expect(s.makeFileRoom(40, 120).removed).toEqual([fid(0)]);
    clock += 29 * DAY;
    const fresh = s.createThread({ starter: B, peer: A });
    s.addMessage(fresh.id, { from: 'starter', body: 'z', files: [file(3)] });
    clock += 2 * DAY;
    s.prune();
    expect(calls).toEqual([[fid(1), fid(2)]]);
    expect(s.thread(old.id)).toBeNull();
    expect(s.findFile(fid(3))).not.toBeNull();
    s.prune();
    expect(calls).toHaveLength(1);
    await s.whenIdle();
  });

  test('prune reports the files of the threads it removes for storage, in one call', () => {
    const calls = [];
    const s = make({ onFilesGone: (ids) => calls.push(ids) });
    const closedA = s.createThread({ starter: A, peer: B });
    s.addMessage(closedA.id, { from: 'starter', body: 'x', files: [file(0)] });
    s.closeThread(closedA.id, 'operator');
    clock += 10;
    const closedB = s.createThread({ starter: A, peer: B });
    s.addMessage(closedB.id, { from: 'starter', body: 'y', files: [file(1), file(2)] });
    s.closeThread(closedB.id, 'operator');
    const keep = s.createThread({ starter: A, peer: B });
    s.addMessage(keep.id, { from: 'starter', body: 'z', files: [file(3)] });
    for (let i = 0; i < 997; i++) s.createThread({ starter: A, peer: B });
    expect(s.count()).toBe(1000);
    s.prune({ room: 2 }); // two more threads must fit: both closed ones go, the open ones stay
    expect(s.count()).toBe(998);
    expect(calls).toEqual([[fid(0), fid(1), fid(2)]]);
    expect(s.findFile(fid(3))).not.toBeNull();
  });

  test('prune reports the files of an open thread it closes and removes for storage', () => {
    const calls = [];
    const s = make({ onFilesGone: (ids) => calls.push(ids) });
    const first = s.createThread({ starter: A, peer: B });
    s.addMessage(first.id, { from: 'starter', body: 'x', files: [file(0)] });
    for (let i = 0; i < 1000; i++) { clock += 10; s.createThread({ starter: A, peer: B }); }
    clock += 2 * HOUR;
    s.prune();
    expect(s.thread(first.id)).toBeNull();
    expect(calls).toEqual([[fid(0)]]);
  });

  test('a throw from onFilesGone is caught and logged and never breaks the mutation', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const s = make({ onFilesGone: () => { throw new Error('disk gone'); } });
      const t = s.createThread({ starter: A, peer: B });
      s.addMessage(t.id, { from: 'starter', body: 'm0', files: [file(0)] });
      for (let i = 1; i < 500; i++) s.addMessage(t.id, { from: 'peer', body: `m${i}` });
      const m = s.addMessage(t.id, { from: 'peer', body: 'm500' });
      expect(m.body).toBe('m500');
      expect(s.thread(t.id).messages).toHaveLength(500);
      expect(s.thread(t.id).dropped).toBe(1);
      expect(logged).toHaveBeenCalledTimes(1);
      expect(String(logged.mock.calls[0][0])).toMatch(/agent mail.*disk gone/);
      clock += 31 * DAY;
      s.prune(); // the thread has no live file left to report; nothing more is logged
      expect(s.thread(t.id)).toBeNull();
      expect(logged).toHaveBeenCalledTimes(1);
      await s.whenIdle();
    } finally {
      logged.mockRestore();
    }
  });

  test('a rejected promise from onFilesGone is logged too', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const s = make({ onFilesGone: async () => { throw new Error('async disk gone'); } });
      const t = s.createThread({ starter: A, peer: B });
      s.addMessage(t.id, { from: 'starter', body: 'x', files: [file(0)] });
      clock += 31 * DAY;
      s.prune();
      expect(s.thread(t.id)).toBeNull();
      await new Promise((resolve) => setImmediate(resolve));
      expect(logged).toHaveBeenCalledTimes(1);
      expect(String(logged.mock.calls[0][0])).toMatch(/agent mail.*async disk gone/);
    } finally {
      logged.mockRestore();
    }
  });

  test('a throw from onFilesGone during prune still deletes the thread', () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const s = make({ onFilesGone: () => { throw new Error('nope'); } });
      const t = s.createThread({ starter: A, peer: B });
      s.addMessage(t.id, { from: 'starter', body: 'x', files: [file(0)] });
      clock += 31 * DAY;
      s.prune();
      expect(s.thread(t.id)).toBeNull();
      expect(logged).toHaveBeenCalledTimes(1);
    } finally {
      logged.mockRestore();
    }
  });

  test('reconcileFiles marks missing bytes and returns orphans', async () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    s.addMessage(t.id, { from: 'starter', body: 'x', files: [file(0), file(1)] });
    s.addMessage(t.id, { from: 'peer', body: 'y', files: [file(2)] });
    await s.whenIdle();
    const out = s.reconcileFiles([fid(0), fid(2), fid(7), fid(8)]);
    expect(out).toEqual({ orphans: [fid(7), fid(8)] });
    const [a, b] = s.thread(t.id).messages;
    expect(Object.hasOwn(a.files[0], 'removed')).toBe(false);
    expect(a.files[1].removed).toBe('missing');
    expect(Object.hasOwn(b.files[0], 'removed')).toBe(false);
    expect(s.attachedBytes()).toBe(80);
    await s.whenIdle();
    const s2 = make(); await s2.load();
    expect(s2.findFile(fid(1)).file.removed).toBe('missing');
    // Run again over the same listing: nothing changes, and the missing one is not orphaned.
    expect(s2.reconcileFiles([fid(0), fid(2)])).toEqual({ orphans: [] });
    expect(() => s2.reconcileFiles('f-bbbbbbba')).toThrow(/reconcileFiles/);
  });

  test('reconcileFiles does not let a removed entry protect its id, nor mark it again', () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    s.addMessage(t.id, { from: 'starter', body: 'x', files: [file(0), file(1)] });
    clock += 2 * HOUR;
    s.makeFileRoom(40, 80); // fid(0) removed for storage
    const before = s.thread(t.id);
    // Its bytes are still on disk (a removal that did not finish): they are an orphan now.
    expect(s.reconcileFiles([fid(0), fid(1)])).toEqual({ orphans: [fid(0)] });
    expect(s.thread(t.id)).toEqual(before);
    // The same id on disk for a live entry that came after is not an orphan.
    s.addMessage(t.id, { from: 'peer', body: 'again', files: [file(0)] });
    expect(s.reconcileFiles([fid(0), fid(1)])).toEqual({ orphans: [] });
    // With nothing on disk the live entries are marked; the removed one is neither marked again nor named.
    expect(s.reconcileFiles([])).toEqual({ orphans: [] });
    expect(s.thread(t.id).messages[0].files[0].removed).toBe('storage limit');
    expect(s.thread(t.id).messages[1].files[0].removed).toBe('missing');
  });
});

// ---- notes: a status line Tmuxifier adds to a thread, for its starter ----

describe('agentMailStore: notes', () => {
  // A thread with its first message in, as the hub always has before it judges anything.
  const started = (s) => {
    const t = s.createThread({ starter: A, peer: B });
    s.addMessage(t.id, { from: 'starter', body: 'task' });
    return t;
  };
  // Writes `doc` as the thread's file and asserts a fresh store refuses it the way load() refuses
  // any unreadable thread: nothing loaded, one log line, the file moved aside.
  const quarantined = async (doc, label) => {
    fs.writeFileSync(thFile(doc.id), JSON.stringify(doc));
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const s2 = make();
      await s2.load();
      expect(s2.thread(doc.id), label).toBeNull();
      expect(logged, label).toHaveBeenCalledTimes(1);
      expect(fs.existsSync(thFile(doc.id)), label).toBe(false);
      expect(fs.readdirSync(mailDir()).filter((n) => n.startsWith(`${doc.id}.json.corrupt-`)), label).toHaveLength(1);
    } finally {
      logged.mockRestore();
      for (const n of fs.readdirSync(mailDir())) if (n.includes('.corrupt-')) fs.unlinkSync(path.join(mailDir(), n));
    }
  };

  test('the exported constants are the design\'s', () => {
    expect(NOTE_KINDS).toEqual(['turn-ended', 'agent-gone']);
    expect(WORKER_CLOSED_REASON).toBe('worker closed');
    expect(WORKER_ENDED_REASON).toBe('worker ended');
    expect(Object.isFrozen(NOTE_KINDS)).toBe(true);
  });

  test('addNote adds a queued note from the peer side with no body', () => {
    const s = make();
    const t = started(s);
    clock += 25;
    const n = s.addNote(t.id, 'turn-ended');
    expect(n).toEqual({ id: n.id, kind: 'note', note: 'turn-ended', from: 'peer', body: '', at: clock, state: 'queued' });
    expect(MSG_ID_RE.test(n.id)).toBe(true);
    const th = s.thread(t.id);
    expect(th.messages).toHaveLength(2);
    expect(th.messages[1]).toEqual(n);
    expect(th.activeAt).toBe(clock);
    // Both kinds of the closed set are accepted.
    expect(s.addNote(t.id, 'agent-gone')).toMatchObject({ kind: 'note', note: 'agent-gone', from: 'peer', body: '', state: 'queued' });
  });

  test('a note is not a message: the first message is still the task, and the next one a reply', () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    expect(s.addMessage(t.id, { from: 'starter', body: 'do it' }).kind).toBe('task');
    s.addNote(t.id, 'turn-ended');
    expect(s.addMessage(t.id, { from: 'peer', body: 'done' }).kind).toBe('reply');
    expect(s.thread(t.id).messages.map((m) => m.kind)).toEqual(['task', 'note', 'reply']);
  });

  test('a returned note is a copy: mutating it does not touch the store', () => {
    const s = make();
    const t = started(s);
    const n = s.addNote(t.id, 'turn-ended');
    n.note = 'agent-gone'; n.state = 'delivered'; n.body = 'tampered';
    expect(s.thread(t.id).messages[1]).toMatchObject({ note: 'turn-ended', state: 'queued', body: '' });
  });

  test('addNote refuses an unknown kind, an unknown thread and a closed thread, and stores nothing', () => {
    const s = make();
    const t = started(s);
    for (const bad of ['thanks', '', 'TURN-ENDED', 'turn-ended ', undefined, null, 7, ['turn-ended'], { note: 'turn-ended' }, '__proto__', 'constructor']) {
      expect(() => s.addNote(t.id, bad), String(bad)).toThrow(/note/);
    }
    expect(() => s.addNote('t-zzzzzzzz', 'turn-ended')).toThrow(/unknown thread/);
    expect(() => s.addNote('__proto__', 'turn-ended')).toThrow(/unknown thread/);
    expect(s.thread(t.id).messages).toHaveLength(1);
    s.closeThread(t.id, 'operator');
    expect(() => s.addNote(t.id, 'agent-gone')).toThrow(/closed/);
    expect(s.thread(t.id).messages).toHaveLength(1);
  });

  test('addNote trims past 500 entries as addMessage does', () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    for (let i = 0; i < MAX_MESSAGES; i++) s.addMessage(t.id, { from: i % 2 ? 'peer' : 'starter', body: `m${i}` });
    clock += 5;
    const n = s.addNote(t.id, 'turn-ended');
    const th = s.thread(t.id);
    expect(th.messages).toHaveLength(500);
    expect(th.dropped).toBe(1);
    expect(th.messages[0].body).toBe('m1');
    expect(th.messages[499]).toEqual(n);
    expect(th.activeAt).toBe(clock);
  });

  test('a message that is not a note takes no `note` from its caller', () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    const m = s.addMessage(t.id, { from: 'starter', body: 'x', note: 'turn-ended', kind: 'note' });
    expect(m.kind).toBe('task');
    expect(Object.hasOwn(m, 'note')).toBe(false);
    expect(Object.hasOwn(s.thread(t.id).messages[0], 'note')).toBe(false);
  });

  test('a close drops everything undelivered, except what the peer\'s side sent on a worker close', () => {
    const s = make();
    for (const reason of ['operator', 'permission withdrawn', 'box removed', 'storage limit', WORKER_FAILED_REASON]) {
      const t = started(s);
      s.addMessage(t.id, { from: 'peer', body: 'a report' });
      const n = s.addNote(t.id, 'turn-ended');
      expect(s.closeThread(t.id, reason), reason).toBe(true);
      expect(s.thread(t.id), reason).toMatchObject({ state: 'closed', reason });
      expect(s.thread(t.id).messages.map((m) => m.state), reason).toEqual(['dropped', 'dropped', 'dropped']);
      expect(s.thread(t.id).messages[2].id).toBe(n.id);
    }
    // A worker ended, or was closed for sitting idle: the lead's undelivered message goes; the
    // worker's report and the note for the lead stay deliverable.
    for (const reason of [WORKER_ENDED_REASON, WORKER_CLOSED_REASON]) {
      const t = started(s);
      const report = s.addMessage(t.id, { from: 'peer', body: 'a report' });
      s.addMessage(t.id, { from: 'starter', body: 'and the docs?' });
      const note = s.addNote(t.id, 'agent-gone');
      expect(s.closeThread(t.id, reason), reason).toBe(true);
      const th = s.thread(t.id);
      expect(th, reason).toMatchObject({ state: 'closed', reason });
      expect(th.messages.map((m) => [m.kind, m.from, m.state]), reason).toEqual([
        ['task', 'starter', 'dropped'], ['reply', 'peer', 'queued'], ['reply', 'starter', 'dropped'], ['note', 'peer', 'queued'],
      ]);
      expect(th.messages[1]).toEqual(report);
      expect(th.messages[3]).toEqual(note);
    }
  });

  test('a worker-ended close leaves the peer\'s handed entries handed and a delivered one delivered, and drops the starter\'s handed message', () => {
    const s = make();
    const t = started(s);
    const m = s.addMessage(t.id, { from: 'peer', body: 'reply' });
    const n1 = s.addNote(t.id, 'turn-ended');
    const n2 = s.addNote(t.id, 'agent-gone');
    const mine = s.addMessage(t.id, { from: 'starter', body: 'more' });
    s.setMessageState(t.id, m.id, 'handed', { handedAt: 3, handedPane: '%1' });
    s.setMessageState(t.id, n1.id, 'handed', { handedAt: 4, handedPane: '%2' });
    s.setMessageState(t.id, n2.id, 'delivered', { deliveredAt: 5 });
    s.setMessageState(t.id, mine.id, 'handed', { handedAt: 6, handedPane: '%3' });
    s.closeThread(t.id, WORKER_ENDED_REASON);
    expect(s.thread(t.id).messages.map((x) => x.state)).toEqual(['dropped', 'handed', 'handed', 'delivered', 'dropped']);
    // Closing again keeps the first reason and changes nothing.
    expect(s.closeThread(t.id, 'operator')).toBe(true);
    expect(s.thread(t.id)).toMatchObject({ reason: 'worker ended' });
    expect(s.thread(t.id).messages.map((x) => x.state)).toEqual(['dropped', 'handed', 'handed', 'delivered', 'dropped']);
  });

  test('a worker-closed close leaves the peer\'s handed message handed, as a worker-ended one does', () => {
    const s = make();
    const t = started(s);
    const m = s.addMessage(t.id, { from: 'peer', body: 'reply' });
    s.setMessageState(t.id, m.id, 'handed', { handedAt: 3, handedPane: '%1' });
    s.closeThread(t.id, WORKER_CLOSED_REASON);
    expect(s.thread(t.id).messages.map((x) => x.state)).toEqual(['dropped', 'handed']);
  });

  test('a note survives a reload, a handed one comes back queued, and a closed thread keeps its note', async () => {
    const s = make();
    const t = started(s);
    const n = s.addNote(t.id, 'turn-ended');
    s.setMessageState(t.id, n.id, 'handed', { handedAt: 9, handedPane: '%4' });
    const t2 = started(s);
    const n2 = s.addNote(t2.id, 'agent-gone');
    s.closeThread(t2.id, WORKER_ENDED_REASON);
    await s.whenIdle();
    const s2 = make();
    await s2.load();
    expect(s2.thread(t.id).messages[1]).toEqual({ id: n.id, kind: 'note', note: 'turn-ended', from: 'peer', body: '', at: clock, state: 'queued' });
    expect(s2.thread(t2.id)).toEqual(s.thread(t2.id));
    expect(s2.thread(t2.id)).toMatchObject({ state: 'closed', reason: 'worker ended' });
    expect(s2.thread(t2.id).messages[1]).toEqual(n2);
  });

  test('a thread file with a malformed note is quarantined, and a well-formed one loads', async () => {
    const s = make();
    const t = started(s);
    s.addMessage(t.id, { from: 'peer', body: 'a reply' });
    s.addNote(t.id, 'turn-ended');
    await s.whenIdle();
    const good = JSON.parse(fs.readFileSync(thFile(t.id), 'utf8'));
    expect(good.messages.map((m) => m.kind)).toEqual(['task', 'reply', 'note']);
    const cases = {
      'a note with no `note`': (d) => { delete d.messages[2].note; },
      'a note of an unknown kind': (d) => { d.messages[2].note = 'x'; },
      'a note of an empty kind': (d) => { d.messages[2].note = ''; },
      'a note whose kind is not a string': (d) => { d.messages[2].note = ['turn-ended']; },
      'a note from the starter': (d) => { d.messages[2].from = 'starter'; },
      'a note with a body': (d) => { d.messages[2].body = 'hello'; },
      'a note with a missing body': (d) => { delete d.messages[2].body; },
      'a `note` on a reply': (d) => { d.messages[1].note = 'turn-ended'; },
      'a `note` on a task': (d) => { d.messages[0].note = 'agent-gone'; },
      'a null `note` on a reply': (d) => { d.messages[1].note = null; },
    };
    for (const [label, breakIt] of Object.entries(cases)) {
      const doc = structuredClone(good);
      breakIt(doc);
      await quarantined(doc, label);
    }
    // The untouched file, and the other kind, still load.
    const ok = structuredClone(good);
    ok.messages[2].note = 'agent-gone';
    fs.writeFileSync(thFile(t.id), JSON.stringify(ok));
    const s3 = make();
    await s3.load();
    expect(s3.thread(t.id).messages[2]).toMatchObject({ kind: 'note', note: 'agent-gone', from: 'peer', body: '' });
  });
});

// A worker's name is handed out again (issue #44): the hub marks the side that named the earlier
// holder, and the flag is the thread's own, persisted with it.
describe('agentMailStore: a side that is gone', () => {
  const W = { boxId: 'box-b', session: 'worker-api-1' };

  test('sideGone marks one side, once, and the other side is untouched', () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: W });
    expect(s.sideGone(t.id, 'peer')).toBe(true);
    expect(s.thread(t.id).peer).toEqual({ ...W, gone: true });
    expect(s.thread(t.id).starter).toEqual(A);
    expect(s.sideGone(t.id, 'peer')).toBe(false);
    expect(s.sideGone(t.id, 'starter')).toBe(true);
    expect(s.thread(t.id).starter).toEqual({ ...A, gone: true });
  });

  test('the flag is written and read back by another store', async () => {
    const s = make();
    const t = s.createThread({ starter: W, peer: B });
    s.sideGone(t.id, 'starter');
    await s.whenIdle();
    expect(JSON.parse(fs.readFileSync(thFile(t.id), 'utf8')).starter).toEqual({ ...W, gone: true });
    const s2 = make();
    await s2.load();
    expect(s2.thread(t.id).starter).toEqual({ ...W, gone: true });
    expect(s2.thread(t.id).peer).toEqual(B);
  });

  test('an unknown thread or a word that is not a side changes nothing', async () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: W });
    await s.whenIdle();
    const before = fs.readFileSync(thFile(t.id), 'utf8');
    expect(s.sideGone('t-bcdfghjk', 'peer')).toBe(false);
    for (const side of ['other', 'messages', 'id', '__proto__', undefined, null, 1]) expect(s.sideGone(t.id, side), String(side)).toBe(false);
    await s.whenIdle();
    expect(s.thread(t.id)).toEqual(JSON.parse(before));
    expect(fs.readFileSync(thFile(t.id), 'utf8')).toBe(before);
  });

  test('a new thread never carries the flag, whatever it is given', () => {
    const s = make();
    const t = s.createThread({ starter: { ...A, gone: true }, peer: { ...W, gone: true } });
    expect(t.starter).toEqual(A);
    expect(t.peer).toEqual(W);
    expect(s.thread(t.id).starter).toEqual(A);
  });

  test('a thread file whose `gone` is anything but true is quarantined', async () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: W });
    s.sideGone(t.id, 'peer');
    await s.whenIdle();
    const good = JSON.parse(fs.readFileSync(thFile(t.id), 'utf8'));
    for (const [label, value] of Object.entries({ false: false, 'a string': 'yes', one: 1, null: null })) {
      for (const side of ['starter', 'peer']) {
        const doc = structuredClone(good);
        doc[side].gone = value;
        fs.writeFileSync(thFile(doc.id), JSON.stringify(doc));
        const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
          const s2 = make();
          await s2.load();
          expect(s2.thread(doc.id), `${side}: ${label}`).toBeNull();
          expect(logged, `${side}: ${label}`).toHaveBeenCalledTimes(1);
        } finally {
          logged.mockRestore();
        }
        for (const n of fs.readdirSync(mailDir())) if (n.includes('.corrupt-')) fs.rmSync(path.join(mailDir(), n));
      }
    }
  });
});

describe('agentMailStore: what a sender asked the work to run on', () => {
  const A = { boxId: 'o', session: 'main' };
  const B = { boxId: 'b', session: 'main' };
  test('is kept with the message across a reload, and absent when nothing was asked', async () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    s.addMessage(t.id, { from: 'starter', body: 'x', ask: { model: 'opus', effort: 'high', via: 'launch' } });
    const m = s.addMessage(t.id, { from: 'starter', body: 'y' });
    expect(Object.hasOwn(m, 'ask')).toBe(false);
    await s.whenIdle();
    const s2 = make();
    await s2.load();
    expect(s2.thread(t.id).messages.map((x) => x.ask)).toEqual([{ model: 'opus', effort: 'high', via: 'launch' }, undefined]);
  });
  test('addMessage refuses one outside the lists', () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    for (const ask of [{ model: 'fable', via: 'launch' }, { model: 'opus' }, { via: 'launch' }, { effort: 'max', via: 'subagent' }, { model: 'opus', via: 'x' }, 'opus', []]) {
      expect(() => s.addMessage(t.id, { from: 'starter', body: 'x', ask }), JSON.stringify(ask)).toThrow('addMessage: ask');
    }
  });
  test('one this build does not know in a file is dropped, and the thread still loads', async () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    s.addMessage(t.id, { from: 'starter', body: 'x', ask: { model: 'opus', via: 'launch' } });
    await s.whenIdle();
    const file = path.join(mailDir(), `${t.id}.json`);
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const ask of [{ model: 'gpt', via: 'launch' }, 'x', { model: 'opus', via: 'later' }, null]) {
      doc.messages[0].ask = ask;
      fs.writeFileSync(file, JSON.stringify(doc));
      const s2 = make();
      await s2.load();
      expect(s2.thread(t.id).messages[0].body, JSON.stringify(ask)).toBe('x');
      expect(Object.hasOwn(s2.thread(t.id).messages[0], 'ask')).toBe(false);
    }
  });
});

describe('agentMailStore: a progress reply', () => {
  const A = { boxId: 'o', session: 'main' };
  const B = { boxId: 'b', session: 'main' };
  test('is kept on the message and across a restart, for the peer only; anything but true on disk is dropped', async () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    s.addMessage(t.id, { from: 'starter', body: 'do it' });
    expect(() => s.addMessage(t.id, { from: 'starter', body: 'x', progress: true })).toThrow(/progress/);
    expect(() => s.addMessage(t.id, { from: 'peer', body: 'x', progress: 'yes' })).toThrow(/progress/);
    expect(s.addMessage(t.id, { from: 'peer', body: 'started', progress: true }).progress).toBe(true);
    expect(Object.hasOwn(s.addMessage(t.id, { from: 'peer', body: 'done' }), 'progress')).toBe(false);
    await s.whenIdle();
    const file = thFile(t.id);
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    doc.messages[2].progress = 'maybe';
    fs.writeFileSync(file, JSON.stringify(doc));
    const s2 = make();
    await s2.load();
    expect(s2.thread(t.id).messages.map((m) => m.progress)).toEqual([undefined, true, undefined]);
  });
});

describe('agentMailStore: a message that expects no reply', () => {
  const A = { boxId: 'o', session: 'main' };
  const B = { boxId: 'b', session: 'main' };
  test('is kept on the message and across a restart, for a reply of the starter only; anything else on disk is dropped', async () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    // never a thread's first message: that one gives work, and work is answered
    expect(() => s.addMessage(t.id, { from: 'starter', body: 'do it', noReply: true })).toThrow(/noReply/);
    s.addMessage(t.id, { from: 'starter', body: 'do it' });
    s.addMessage(t.id, { from: 'peer', body: 'done' });
    expect(() => s.addMessage(t.id, { from: 'peer', body: 'x', noReply: true })).toThrow(/noReply/);
    expect(() => s.addMessage(t.id, { from: 'starter', body: 'x', noReply: 'yes' })).toThrow(/noReply/);
    expect(s.addMessage(t.id, { from: 'starter', body: 'approved, nothing to report', noReply: true }).noReply).toBe(true);
    expect(Object.hasOwn(s.addMessage(t.id, { from: 'starter', body: 'and the taxes?' }), 'noReply')).toBe(false);
    expect(s.thread(t.id).messages.map((m) => m.noReply)).toEqual([undefined, undefined, true, undefined]);
    await s.whenIdle();
    const file = thFile(t.id);
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(doc.messages[2].noReply).toBe(true);
    doc.messages[0].noReply = true; // a first message
    doc.messages[1].noReply = true; // the other agent's
    doc.messages[3].noReply = 'maybe';
    fs.writeFileSync(file, JSON.stringify(doc));
    const s2 = make();
    await s2.load();
    expect(s2.thread(t.id).messages.map((m) => m.noReply)).toEqual([undefined, undefined, true, undefined]);
    expect(s2.thread(t.id).messages.map((m) => m.body)).toEqual(['do it', 'done', 'approved, nothing to report', 'and the taxes?']);
  });
  test('the state changes of a hand-off and a delivery leave it in place', async () => {
    const s = make();
    const t = s.createThread({ starter: A, peer: B });
    s.addMessage(t.id, { from: 'starter', body: 'do it' });
    const m = s.addMessage(t.id, { from: 'starter', body: 'by the way', noReply: true });
    s.setMessageState(t.id, m.id, 'handed', { handedAt: 5, handedPane: '%1' });
    s.setMessageState(t.id, m.id, 'delivered', { deliveredAt: 6 });
    expect(s.thread(t.id).messages[1]).toMatchObject({ state: 'delivered', noReply: true });
  });
});
