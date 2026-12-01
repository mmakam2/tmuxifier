import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import {
  createAgentMailFiles, sniffType, isFileName,
  MAX_FILES_PER_MESSAGE, STAGE_TTL_MS, STAGE_MAX_PER_SESSION, STAGE_BUDGET_BYTES, DISK_FLOOR_BYTES, SNIFF_BYTES,
} from '../src/server/agentMailFiles.js';
import { FILE_ID_RE, FILE_TYPES, mintMailId } from '../src/server/agentMailStore.js';
import { validUploadName } from '../src/server/uploads.js';

const MB = 1024 * 1024;
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const ascii = (s) => Buffer.from(s, 'latin1');
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ascii('IHDR and the rest')]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), ascii('JFIF')]);
const GIF_TAIL = Buffer.from([0x01, 0x00, 0x01, 0x00]);
const GIF = Buffer.concat([ascii('GIF89a'), GIF_TAIL]);
const GIF87 = Buffer.concat([ascii('GIF87a'), GIF_TAIL]);
const WEBP = Buffer.concat([ascii('RIFF'), Buffer.from([0x24, 0x00, 0x00, 0x00]), ascii('WEBPVP8 ')]);
const PDF = ascii('%PDF-1.7\n1 0 obj\n');
const GZ = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00]);
const ZIP = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), ascii('rest of a zip')]);

const OWNER = { boxId: 'box-a', session: 'orders' };
const OTHER_SESSION = { boxId: 'box-a', session: 'billing' };
const OTHER_BOX = { boxId: 'box-b', session: 'orders' };

let dir; let clock; let free;
const make = (extra = {}) => createAgentMailFiles({ dataDir: dir, maxFileBytes: 1000, now: () => clock, freeBytes: () => free, ...extra });
const filesDir = () => path.join(dir, 'agent-mail', 'files');
const ls = () => fs.readdirSync(filesDir()).sort();
const tick = () => new Promise((resolve) => setImmediate(resolve));
// The upload's file is opened on the thread pool: wait for what the test looks at instead of guessing a number of ticks.
const until = async (fn) => {
  for (let i = 0; i < 400; i += 1) {
    if (fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('timed out waiting');
};
let files;

// A body that arrives only when the test says so: holds the upload (and its reservation) open.
const pending = () => new Readable({ read() {} });
const stageBody = (f, owner, name, body) => f.stage({ ...owner, name, size: body.length }, Readable.from([body]));
const stageOk = async (f, owner, name = 'a.txt', body = Buffer.from('hello')) => {
  const out = await stageBody(f, owner, name, body);
  expect(out.ok).toBe(true);
  return out.file;
};

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailfiles-'));
  clock = 1_000_000;
  free = 10 * 1024 * MB;
  files = make();
  await files.init();
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('agentMailFiles: staging bytes', () => {
  test('stage writes the bytes 0600 under the id, with size, sha256 and sniffed type', async () => {
    const out = await stageBody(files, OWNER, 'shot.png', PNG);
    expect(out.ok).toBe(true);
    expect(out.file).toEqual({ id: expect.stringMatching(FILE_ID_RE), name: 'shot.png', size: PNG.length, type: 'image/png', sha256: sha256(PNG) });
    expect(fs.statSync(files.pathOf(out.file.id)).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(files.pathOf(out.file.id))).toEqual(PNG);
    expect(ls()).toEqual([out.file.id]);
    expect(files.stagedBytes()).toBe(PNG.length);
  });

  test('the bytes are hashed and typed across chunk boundaries', async () => {
    const out = await files.stage({ ...OWNER, name: 'shot.png', size: PNG.length }, Readable.from([PNG.subarray(0, 3), PNG.subarray(3, 9), PNG.subarray(9)]));
    expect(out.ok).toBe(true);
    expect(out.file.sha256).toBe(sha256(PNG));
    expect(out.file.type).toBe('image/png');
    expect(fs.readFileSync(files.pathOf(out.file.id))).toEqual(PNG);
  });

  test('the upload sits in <id>.tmp, 0600, until the last byte arrives, then becomes <id>', async () => {
    const body = pending();
    const run = files.stage({ ...OWNER, name: 'a.txt', size: 10 }, body);
    body.push(Buffer.from('12345'));
    await until(() => ls().length > 0);
    const [tmp] = ls();
    expect(ls()).toHaveLength(1);
    expect(tmp).toMatch(/^f-[a-hj-km-np-z2-9]{8}\.tmp$/);
    expect(fs.statSync(path.join(filesDir(), tmp)).mode & 0o777).toBe(0o600);
    body.push(Buffer.from('67890'));
    body.push(null);
    const out = await run;
    expect(out.ok).toBe(true);
    expect(ls()).toEqual([out.file.id]);
  });

  test('a body longer or shorter than declared leaves nothing on disk', async () => {
    const longer = Readable.from([PNG]);
    expect(await files.stage({ ...OWNER, name: 'a.png', size: PNG.length - 4 }, longer)).toEqual({ ok: false, code: 'file-incomplete' });
    expect(longer.destroyed).toBe(true); // the source is cut off as soon as it passes the declared size
    expect(ls()).toEqual([]);
    expect(files.stagedBytes()).toBe(0);

    expect(await files.stage({ ...OWNER, name: 'a.png', size: PNG.length + 4 }, Readable.from([PNG]))).toEqual({ ok: false, code: 'file-incomplete' });
    expect(ls()).toEqual([]);
    expect(files.stagedBytes()).toBe(0);
    expect(files.peek(OWNER, ['f-abcdefgh'])).toBe(false);
  });

  test('a stream that errors mid-way leaves nothing on disk', async () => {
    const broken = Readable.from((async function* () { yield PNG.subarray(0, 10); throw new Error('connection reset'); })());
    expect(await files.stage({ ...OWNER, name: 'a.png', size: PNG.length }, broken)).toEqual({ ok: false, code: 'file-incomplete' });
    expect(ls()).toEqual([]);
    expect(files.stagedBytes()).toBe(0);
  });

  test('a stream cut off without an error is incomplete too', async () => {
    const body = pending();
    const run = files.stage({ ...OWNER, name: 'a.png', size: 10 }, body);
    body.push(Buffer.from('12345'));
    await tick(); await tick();
    body.destroy(); // the peer vanished: no end, no error
    expect(await run).toEqual({ ok: false, code: 'file-incomplete' });
    expect(ls()).toEqual([]);
    expect(files.stagedBytes()).toBe(0);
  });

  test('the type is read from the first SNIFF_BYTES only, and a character cut at that boundary is still text', async () => {
    const f = make({ maxFileBytes: 20000 });
    await f.init();
    const cut = Buffer.concat([ascii('a'.repeat(SNIFF_BYTES - 1)), Buffer.from('é'), ascii('zzz')]);
    expect((await stageBody(f, OWNER, 'cut.txt', cut)).file.type).toBe('text');
    const late = Buffer.concat([ascii('a'.repeat(SNIFF_BYTES)), Buffer.from([0x00, 0xff, 0x00])]);
    expect((await stageBody(f, OWNER, 'late.txt', late)).file.type).toBe('text');
    const early = Buffer.concat([ascii('a'.repeat(SNIFF_BYTES - 1)), Buffer.from([0x00]), ascii('zzz')]);
    expect((await stageBody(f, OWNER, 'early.bin', early)).file.type).toBe('binary');
  });
});

describe('agentMailFiles: check', () => {
  test('check refuses, in order: a bad name, an empty file, one over the limit, a full staging budget, a low disk', async () => {
    const f = make({ maxFileBytes: 300 * MB });
    await f.init();
    const ok = { ...OWNER, name: 'a.txt', size: 10 };
    expect(await f.check(ok)).toEqual({ ok: true });

    // each refusal wins over every one after it
    free = 0;
    expect(await f.check({ ...ok, name: '.env', size: 0 })).toEqual({ ok: false, code: 'file-bad-name' });
    expect(await f.check({ ...ok, size: 0 })).toEqual({ ok: false, code: 'file-empty' });
    expect(await f.check({ ...ok, size: 300 * MB + 1 })).toEqual({ ok: false, code: 'file-too-large' });
    expect(await f.check(ok)).toEqual({ ok: false, code: 'disk-low' });
    free = 10 * 1024 * MB;

    // fill most of the budget with an upload that is still arriving
    const held = pending();
    const run = f.stage({ ...OWNER, name: 'big.bin', size: 200 * MB }, held);
    await tick(); await tick();
    expect(f.stagedBytes()).toBe(200 * MB);
    expect(await f.check({ ...ok, size: 50 * MB })).toEqual({ ok: true }); // exactly the budget is allowed
    expect(await f.check({ ...ok, size: 50 * MB + 1 })).toEqual({ ok: false, code: 'stage-busy' });
    expect(await f.check({ ...ok, size: 301 * MB })).toEqual({ ok: false, code: 'file-too-large' });
    free = 0;
    expect(await f.check({ ...ok, size: 100 * MB })).toEqual({ ok: false, code: 'stage-busy' });

    held.destroy();
    expect(await run).toEqual({ ok: false, code: 'file-incomplete' });
    expect(f.stagedBytes()).toBe(0); // the reservation went with it
  });

  test('the free-space test is "less than the floor would be left", boundary included', async () => {
    const ok = { ...OWNER, name: 'a.txt', size: 500 };
    free = DISK_FLOOR_BYTES + 500;
    expect(await files.check(ok)).toEqual({ ok: true });
    free = DISK_FLOOR_BYTES + 499;
    expect(await files.check(ok)).toEqual({ ok: false, code: 'disk-low' });
  });

  test('a size that is not a positive whole number is refused as empty, a size at the limit passes', async () => {
    for (const size of [-1, NaN, 1.5, Infinity, '5', null, undefined]) {
      expect(await files.check({ ...OWNER, name: 'a.txt', size })).toEqual({ ok: false, code: 'file-empty' });
    }
    expect(await files.check({ ...OWNER, name: 'a.txt', size: 1000 })).toEqual({ ok: true });
    expect(await files.check({ ...OWNER, name: 'a.txt', size: 1001 })).toEqual({ ok: false, code: 'file-too-large' });
  });

  test('a refused stage never reads the stream', async () => {
    const attempts = [
      [{ name: '.env', size: 5 }, 'file-bad-name'],
      [{ name: 'a.txt', size: 0 }, 'file-empty'],
      [{ name: 'a.txt', size: 1001 }, 'file-too-large'],
    ];
    for (const [spec, code] of attempts) {
      const body = Readable.from([Buffer.from('hello')]);
      expect(await files.stage({ ...OWNER, ...spec }, body)).toEqual({ ok: false, code });
      expect(body.readableFlowing).toBe(null);
      expect(body.listenerCount('data')).toBe(0);
      expect(body.destroyed).toBe(false);
    }
    free = 0;
    const body = Readable.from([Buffer.from('hello')]);
    expect(await files.stage({ ...OWNER, name: 'a.txt', size: 5 }, body)).toEqual({ ok: false, code: 'disk-low' });
    expect(body.readableFlowing).toBe(null);
    expect(body.listenerCount('data')).toBe(0);
    expect(ls()).toEqual([]);
  });

  test('two uploads that both fit alone cannot both take the last of the budget', async () => {
    const f = make({ maxFileBytes: 300 * MB });
    await f.init();
    const a = pending();
    const b = pending();
    const spec = { ...OWNER, name: 'big.bin', size: 200 * MB };
    const runA = f.stage(spec, a);
    const runB = f.stage({ ...OTHER_BOX, name: 'big.bin', size: 200 * MB }, b);
    await tick(); await tick();
    expect(f.stagedBytes()).toBe(200 * MB); // exactly one of them holds a reservation
    a.destroy(); b.destroy();
    const codes = (await Promise.all([runA, runB])).map((r) => r.code).sort();
    expect(codes).toEqual(['file-incomplete', 'stage-busy']);
    expect(f.stagedBytes()).toBe(0);
  });

  test('without an injected freeBytes the real filesystem is asked', async () => {
    const real = createAgentMailFiles({ dataDir: dir, maxFileBytes: 1000 });
    await real.init();
    const st = fs.statfsSync(filesDir());
    const have = Number(st.bavail) * Number(st.bsize);
    const out = await real.check({ ...OWNER, name: 'a.txt', size: 1 });
    expect(out).toEqual(have - 1 >= DISK_FLOOR_BYTES ? { ok: true } : { ok: false, code: 'disk-low' });
  });

  test('names: "a b.png" passes; ".env", "-x", "a/b", "x (1).png", "résumé.pdf", 129 characters are refused', async () => {
    const okNames = ['a b.png', 'x', 'report-2.final_v3.tar.gz', 'a'.repeat(128)];
    const badNames = ['.env', '-x', 'a/b', 'x (1).png', 'résumé.pdf', 'a'.repeat(129), '', ' a', 'a\nb', '..', undefined, 42, ['a.txt']];
    for (const name of okNames) {
      expect(isFileName(name)).toBe(true);
      expect(await files.check({ ...OWNER, name, size: 5 })).toEqual({ ok: true });
    }
    for (const name of badNames) {
      expect(isFileName(name)).toBe(false);
      expect(await files.check({ ...OWNER, name, size: 5 })).toEqual({ ok: false, code: 'file-bad-name' });
    }
    expect(isFileName).toBe(validUploadName);
  });
});

describe('agentMailFiles: the staged set', () => {
  test('the sixth staged file of a session replaces its oldest; another session is untouched', async () => {
    const mine = [];
    const theirs = [];
    theirs.push(await stageOk(files, OTHER_SESSION, 'b1.txt'));
    theirs.push(await stageOk(files, OTHER_BOX, 'b2.txt'));
    for (let i = 0; i < STAGE_MAX_PER_SESSION; i += 1) { clock += 1000; mine.push(await stageOk(files, OWNER, `a${i}.txt`, Buffer.from(`body ${i}`))); }
    expect(ls()).toHaveLength(7);
    expect(files.peek(OWNER, [mine[0].id])).toBe(true);

    clock += 1000;
    const sixth = await stageOk(files, OWNER, 'a5.txt', Buffer.from('body 5'));
    expect(files.peek(OWNER, [mine[0].id])).toBe(false);
    expect(fs.existsSync(files.pathOf(mine[0].id))).toBe(false);
    for (const f of [...mine.slice(1), sixth]) {
      expect(files.peek(OWNER, [f.id])).toBe(true);
      expect(fs.existsSync(files.pathOf(f.id))).toBe(true);
    }
    expect(files.peek(OTHER_SESSION, [theirs[0].id])).toBe(true);
    expect(files.peek(OTHER_BOX, [theirs[1].id])).toBe(true);
    expect(ls()).toHaveLength(7);

    clock += 1000;
    const seventh = await stageOk(files, OWNER, 'a6.txt');
    expect(files.peek(OWNER, [mine[1].id])).toBe(false); // the next oldest goes
    expect(files.peek(OWNER, [sixth.id, seventh.id])).toBe(true);
  });

  test('a refused or failed upload costs the session none of its staged files', async () => {
    const mine = [];
    for (let i = 0; i < STAGE_MAX_PER_SESSION; i += 1) mine.push(await stageOk(files, OWNER, `a${i}.txt`));
    expect(await files.stage({ ...OWNER, name: '.env', size: 5 }, Readable.from([Buffer.from('hello')]))).toEqual({ ok: false, code: 'file-bad-name' });
    expect(await files.stage({ ...OWNER, name: 'a.txt', size: 9 }, Readable.from([Buffer.from('hello')]))).toEqual({ ok: false, code: 'file-incomplete' });
    expect(files.peek(OWNER, mine.map((f) => f.id))).toBe(true);
  });

  test('two uploads of one session landing together still leave it at most five', async () => {
    const mine = [];
    for (let i = 0; i < STAGE_MAX_PER_SESSION - 1; i += 1) mine.push(await stageOk(files, OWNER, `a${i}.txt`));
    const [x, y] = await Promise.all([stageBody(files, OWNER, 'x.txt', Buffer.from('xx')), stageBody(files, OWNER, 'y.txt', Buffer.from('yy'))]);
    expect(x.ok && y.ok).toBe(true);
    expect(ls()).toHaveLength(STAGE_MAX_PER_SESSION);
    expect(files.peek(OWNER, [mine[0].id])).toBe(false);
    expect(files.peek(OWNER, [x.file.id, y.file.id])).toBe(true);
  });

  test.each([
    ['check', (f) => f.check({ ...OWNER, name: 'n.txt', size: 1 })],
    ['stage', (f) => stageBody(f, OTHER_SESSION, 'n.txt', Buffer.from('n'))],
    ['peek', (f, file) => f.peek(OWNER, [file.id])],
    ['take', (f, file) => f.take(OWNER, [file.id])],
  ])('a staged file expires after 10 minutes, and %s deletes it', async (op, run) => {
    const file = await stageOk(files, OWNER, 'old.txt', Buffer.from('hello'));
    clock += STAGE_TTL_MS;
    expect(files.peek(OWNER, [file.id])).toBe(true); // exactly ten minutes old is still fresh
    expect(fs.existsSync(files.pathOf(file.id))).toBe(true);
    clock += 1;
    await run(files, file);
    expect(fs.existsSync(files.pathOf(file.id))).toBe(false);
    expect(files.stagedBytes()).toBe(op === 'stage' ? 1 : 0); // an expired file no longer counts against the budget
    expect(files.peek(OWNER, [file.id])).toBe(false);
    expect(files.take(OWNER, [file.id])).toBe(null);
  });

  test('a new upload refreshes the owner\'s staged files: a message\'s files live 10 minutes from its last upload', async () => {
    const first = await stageOk(files, OWNER, 'first.txt');
    clock += 6 * 60 * 1000;
    const second = await stageOk(files, OWNER, 'second.txt');
    clock += 5 * 60 * 1000; // 11 minutes after the first upload, 5 after the second
    expect(files.peek(OWNER, [first.id, second.id])).toBe(true);
    expect(fs.existsSync(files.pathOf(first.id))).toBe(true);
    expect(files.take(OWNER, [first.id, second.id]).map((f) => f.id)).toEqual([first.id, second.id]);
  });

  test('an owner that stops uploading still loses every staged file 10 minutes after its last one', async () => {
    const first = await stageOk(files, OWNER, 'first.txt');
    clock += 6 * 60 * 1000;
    const second = await stageOk(files, OWNER, 'second.txt');
    // a refused or failed upload is not an upload: it refreshes nothing
    clock += 4 * 60 * 1000;
    expect((await files.stage({ ...OWNER, name: '.env', size: 5 }, Readable.from([Buffer.from('hello')]))).ok).toBe(false);
    expect((await files.stage({ ...OWNER, name: 'short.txt', size: 9 }, Readable.from([Buffer.from('hello')]))).ok).toBe(false);
    clock += 6 * 60 * 1000 + 1; // 10 minutes and 1 ms after the second upload
    expect(files.peek(OWNER, [first.id])).toBe(false);
    expect(files.peek(OWNER, [second.id])).toBe(false);
    expect(fs.existsSync(files.pathOf(first.id))).toBe(false);
    expect(fs.existsSync(files.pathOf(second.id))).toBe(false);
    expect(files.stagedBytes()).toBe(0);
  });

  test('an upload refreshes only its own owner\'s staged files, not another session\'s or another box\'s', async () => {
    const session = await stageOk(files, OTHER_SESSION, 'b1.txt');
    const box = await stageOk(files, OTHER_BOX, 'b2.txt');
    clock += 6 * 60 * 1000;
    const mine = await stageOk(files, OWNER, 'a.txt');
    clock += 5 * 60 * 1000;
    expect(files.peek(OTHER_SESSION, [session.id])).toBe(false);
    expect(files.peek(OTHER_BOX, [box.id])).toBe(false);
    expect(fs.existsSync(files.pathOf(session.id))).toBe(false);
    expect(fs.existsSync(files.pathOf(box.id))).toBe(false);
    expect(files.peek(OWNER, [mine.id])).toBe(true);
  });

  test('peek and take: all-or-nothing, order kept, a repeated id or another owner\'s id is null', async () => {
    const [a, b, c] = [await stageOk(files, OWNER, 'a.txt', Buffer.from('aaa')), await stageOk(files, OWNER, 'b.txt', Buffer.from('bb')), await stageOk(files, OWNER, 'c.txt', Buffer.from('c'))];
    const d = await stageOk(files, OTHER_SESSION, 'd.txt');

    expect(files.peek(OWNER, [a.id, b.id, c.id])).toBe(true);
    expect(files.peek(OWNER, [])).toBe(false);
    expect(files.peek(OWNER, [a.id, a.id])).toBe(false);
    expect(files.peek(OWNER, [a.id, d.id])).toBe(false);
    expect(files.peek(OTHER_SESSION, [a.id])).toBe(false);
    expect(files.peek(OTHER_BOX, [a.id])).toBe(false);
    expect(files.peek(OWNER, [a.id, 'f-zzzzzzzz'])).toBe(false);
    expect(files.peek(OWNER, a.id)).toBe(false);
    expect(files.peek(OWNER, null)).toBe(false);
    expect(files.peek(OWNER, Array(MAX_FILES_PER_MESSAGE + 1).fill(a.id))).toBe(false);

    // a refused take changes nothing
    expect(files.take(OWNER, [a.id, a.id])).toBe(null);
    expect(files.take(OWNER, [b.id, d.id])).toBe(null);
    expect(files.take(OWNER, [])).toBe(null);
    expect(files.take(OTHER_BOX, [a.id])).toBe(null);
    expect(files.peek(OWNER, [a.id, b.id, c.id])).toBe(true);
    expect(files.stagedBytes()).toBe(3 + 2 + 1 + 5);

    expect(files.take(OWNER, [c.id, a.id])).toEqual([c, a]); // the order asked for, not the order staged
    expect(files.peek(OWNER, [a.id])).toBe(false);
    expect(files.peek(OWNER, [c.id])).toBe(false);
    expect(files.peek(OWNER, [b.id])).toBe(true);
    expect(files.take(OWNER, [a.id])).toBe(null);
    expect(files.stagedBytes()).toBe(2 + 5);
  });

  test('take hands back copies', async () => {
    const a = await stageOk(files, OWNER, 'a.txt');
    const [got] = files.take(OWNER, [a.id]);
    got.name = 'changed';
    expect(a.name).toBe('a.txt');
    expect(Object.keys(got).sort()).toEqual(['id', 'name', 'sha256', 'size', 'type']);
  });

  test('take forgets the staging but keeps the bytes; remove deletes them', async () => {
    const a = await stageOk(files, OWNER, 'a.txt', Buffer.from('keep me'));
    expect(files.take(OWNER, [a.id])).toEqual([a]);
    expect(files.stagedBytes()).toBe(0);
    expect(fs.readFileSync(files.pathOf(a.id), 'utf8')).toBe('keep me');
    clock += STAGE_TTL_MS * 10;
    expect(files.peek(OWNER, [a.id])).toBe(false);
    expect(fs.existsSync(files.pathOf(a.id))).toBe(true); // an attached file is no longer ours to expire

    await files.remove([a.id]);
    expect(fs.existsSync(files.pathOf(a.id))).toBe(false);
  });

  test('remove ignores what it cannot remove, and takes a staged file out of the staged set', async () => {
    const a = await stageOk(files, OWNER, 'a.txt');
    const b = await stageOk(files, OWNER, 'b.txt');
    await files.remove(['../x', 'nope', 7, null, 'f-zzzzzzzz', 'f-AAAAAAAA', a.id, a.id]);
    expect(fs.existsSync(files.pathOf(a.id))).toBe(false);
    expect(files.peek(OWNER, [a.id])).toBe(false);
    expect(files.peek(OWNER, [b.id])).toBe(true);
    expect(files.stagedBytes()).toBe(5);
    await files.remove([]);
    await files.remove(undefined);
    expect(ls()).toEqual([b.id]);
  });

  test('discard deletes only what the owner has staged', async () => {
    const a = await stageOk(files, OWNER, 'a.txt');
    const b = await stageOk(files, OWNER, 'b.txt');
    const other = await stageOk(files, OTHER_SESSION, 'o.txt');
    const attached = await stageOk(files, OWNER, 'attached.txt');
    files.take(OWNER, [attached.id]); // now a message's file, not staging

    await files.discard(OWNER, [a.id, other.id, attached.id, 'f-zzzzzzzz', '../x', 3, a.id]);
    expect(fs.existsSync(files.pathOf(a.id))).toBe(false);
    expect(files.peek(OWNER, [a.id])).toBe(false);
    expect(files.peek(OWNER, [b.id])).toBe(true);
    expect(files.peek(OTHER_SESSION, [other.id])).toBe(true); // not this owner's
    expect(fs.existsSync(files.pathOf(other.id))).toBe(true);
    expect(fs.existsSync(files.pathOf(attached.id))).toBe(true); // attached bytes are never discarded
    expect(files.stagedBytes()).toBe(5 + 5);
    await files.discard(OWNER, []);
    await files.discard(OWNER, undefined);
    await files.discard(OWNER, [a.id]); // already gone: quiet
  });

  test('ids are never reused: not one that is staged, not one in flight, not one that is on disk', async () => {
    const script = [0, 0, 1, 1, 2, 2, 3, 3];
    let calls = 0;
    const randomBytes = () => Buffer.alloc(16, script[calls++] ?? 4);
    const f = make({ randomBytes });
    await f.init();
    const first = await stageOk(f, OWNER, 'a.txt'); // draws 0 -> f-aaaaaaaa
    expect(first.id).toBe('f-aaaaaaaa');
    fs.writeFileSync(path.join(filesDir(), 'f-cccccccc'), 'attached earlier'); // 2 -> c: on disk, in no staged set
    const held = pending();
    const run = f.stage({ ...OWNER, name: 'b.txt', size: 3 }, held); // draws 0 (staged), then 1 -> f-bbbbbbbb
    await until(() => ls().includes('f-bbbbbbbb.tmp'));
    const third = await stageBody(f, OWNER, 'c.txt', Buffer.from('ccc')); // draws 1 (in flight), 2 (on disk), then 3 -> f-dddddddd
    expect(third.file.id).toBe('f-dddddddd');
    held.push(Buffer.from('bbb')); held.push(null);
    expect((await run).file.id).toBe('f-bbbbbbbb');
    expect(fs.readFileSync(path.join(filesDir(), 'f-cccccccc'), 'utf8')).toBe('attached earlier');
  });

  test('nor one that idTaken names: a catalogue entry whose bytes are gone keeps its id', async () => {
    const script = [0, 1];
    let calls = 0;
    const randomBytes = () => Buffer.alloc(16, script[calls++] ?? 2);
    const asked = [];
    const f = make({ randomBytes, idTaken: (id) => { asked.push(id); return id === 'f-aaaaaaaa'; } });
    await f.init();
    const file = await stageOk(f, OWNER, 'a.txt'); // draws 0 -> f-aaaaaaaa (named elsewhere), then 1 -> f-bbbbbbbb
    expect(file.id).toBe('f-bbbbbbbb');
    expect(asked).toEqual(['f-aaaaaaaa', 'f-bbbbbbbb']);
    expect(ls()).toEqual(['f-bbbbbbbb']);
  });
});

describe('agentMailFiles: init and paths', () => {
  test('init makes the folder 0700, deletes *.tmp, returns the ids on disk and leaves a foreign file alone', async () => {
    const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'mailfiles-init-'));
    try {
      const f = createAgentMailFiles({ dataDir: fresh, maxFileBytes: 1000, freeBytes: () => free });
      const folder = path.join(fresh, 'agent-mail', 'files');
      expect(await f.init()).toEqual([]);
      expect(fs.statSync(folder).mode & 0o777).toBe(0o700);

      fs.chmodSync(folder, 0o755);
      for (const name of ['f-abcdefgh', 'f-jkmnpqrs', 'f-abcdefgh.tmp', 'f-zzzzzzzz.tmp', 'half.tmp', 'notes.txt', 'f-ABCDEFGH', 'f-abcdefg', 'f-abcdefghi', 't-abcdefgh.json', 'f-abcdefgh.bak']) {
        fs.writeFileSync(path.join(folder, name), 'x');
      }
      fs.mkdirSync(path.join(folder, 'f-dddddddd'));
      fs.mkdirSync(path.join(folder, 'work.tmp'));
      const g = createAgentMailFiles({ dataDir: fresh, maxFileBytes: 1000, freeBytes: () => free });
      expect(await g.init()).toEqual(['f-abcdefgh', 'f-jkmnpqrs']);
      expect(fs.statSync(folder).mode & 0o777).toBe(0o700);
      expect(fs.readdirSync(folder).sort()).toEqual(['f-ABCDEFGH', 'f-abcdefg', 'f-abcdefgh', 'f-abcdefgh.bak', 'f-abcdefghi', 'f-dddddddd', 'f-jkmnpqrs', 'notes.txt', 't-abcdefgh.json', 'work.tmp']);
    } finally {
      fs.rmSync(fresh, { recursive: true, force: true });
    }
  });

  test('pathOf names the file under the folder, and throws for anything that is not a file id', () => {
    expect(files.pathOf('f-abcdefgh')).toBe(path.join(filesDir(), 'f-abcdefgh'));
    for (const bad of ['../x', 'f-AAAAAAAA', 't-abcdefgh', 'f-abcdefgh/..', 'f-abcdefgh\n', 'f-abcdefgh.tmp', '', ['f-abcdefgh'], undefined, null, 5]) {
      expect(() => files.pathOf(bad)).toThrow();
    }
  });

  test('it refuses to be built with no usable limit: a NaN limit would otherwise mean no limit', () => {
    for (const maxFileBytes of [undefined, NaN, 0, -5, 1.5, '1000', Infinity]) {
      expect(() => createAgentMailFiles({ dataDir: dir, maxFileBytes })).toThrow(/maxFileBytes/);
    }
    expect(() => createAgentMailFiles({ maxFileBytes: 1000 })).toThrow(/dataDir/);
  });

  test('the constants are the plan\'s', () => {
    expect([MAX_FILES_PER_MESSAGE, STAGE_TTL_MS, STAGE_MAX_PER_SESSION, STAGE_BUDGET_BYTES, DISK_FLOOR_BYTES, SNIFF_BYTES])
      .toEqual([5, 600000, 5, 250 * 1024 * 1024, 1024 ** 3, 8192]);
  });
});

describe('sniffType', () => {
  test.each([
    ['png', PNG, 'image/png'],
    ['jpeg', JPEG, 'image/jpeg'],
    ['gif89a', GIF, 'image/gif'],
    ['gif87a', GIF87, 'image/gif'],
    ['webp', WEBP, 'image/webp'],
    ['pdf', PDF, 'pdf'],
    ['gzip', GZ, 'gzip'],
    ['zip', ZIP, 'zip'],
    ['a script', Buffer.from('#!/bin/sh\necho hi\n'), 'text'],
    ['utf-8 text', Buffer.from('café'), 'text'],
    ['a NUL in the middle', Buffer.from([0x61, 0x00, 0x62]), 'binary'],
    ['a BOM-like head with a NUL', Buffer.from([0xff, 0xfe, 0x00]), 'binary'],
    ['an invalid byte', Buffer.from([0x61, 0xff, 0x62]), 'binary'],
    ['a bad continuation', Buffer.from([0xc3, 0x28]), 'binary'],
    ['a RIFF that is not webp', Buffer.concat([ascii('RIFF'), Buffer.from([0, 0, 0, 0]), ascii('WAVEfmt ')]), 'binary'],
    ['a short PNG signature', PNG.subarray(0, 7), 'binary'],
    ['PK that is not a local file header', Buffer.from([0x50, 0x4b, 0x05, 0x06]), 'text'], // control characters, but valid UTF-8 and no NUL
  ])('sniffType: %s', (_label, head, want) => {
    expect(sniffType(head)).toBe(want);
  });

  test('a head shorter than a signature is not mistaken for it', () => {
    expect(sniffType(ascii('RIFF'))).toBe('text');
    expect(sniffType(Buffer.alloc(0))).toBe('text');
    expect(sniffType(Buffer.from([0x89]))).toBe('binary');
  });

  test('sniffType reads a multi-byte character cut at the 8 KB boundary as text', () => {
    const filler = ascii('a'.repeat(SNIFF_BYTES - 2));
    expect(sniffType(Buffer.concat([filler, Buffer.from('€').subarray(0, 2)]))).toBe('text'); // 3-byte character, 2 bytes present
    expect(sniffType(Buffer.concat([filler, Buffer.from('😀').subarray(0, 3)]))).toBe('text'); // 4-byte character, 3 bytes present
    expect(sniffType(Buffer.concat([filler, Buffer.from('é').subarray(0, 1)]))).toBe('text');
    // a cut is only allowed at the very end
    expect(sniffType(Buffer.concat([filler, Buffer.from('€').subarray(0, 2), ascii('a')]))).toBe('binary');
  });

  test('it answers only with a known type label', () => {
    const heads = [PNG, JPEG, GIF, GIF87, WEBP, PDF, GZ, ZIP, Buffer.from('plain'), Buffer.from([0, 1, 2]), Buffer.alloc(0)];
    for (const h of heads) expect(FILE_TYPES).toContain(sniffType(h));
    expect(Object.isFrozen(FILE_TYPES)).toBe(true);
    expect(FILE_TYPES).toEqual(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'pdf', 'gzip', 'zip', 'text', 'binary']);
  });
});

describe('mintMailId and FILE_ID_RE', () => {
  test('FILE_ID_RE is the store alphabet behind f-', () => {
    expect(FILE_ID_RE.source).toBe('^f-[a-hj-km-np-z2-9]{8}$');
    expect(FILE_ID_RE.test('f-abcdefgh')).toBe(true);
    for (const bad of ['f-abcdefgi', 'f-abcdefg0', 'f-abcdefg1', 'f-abcdefgl', 'f-abcdefgo', 'F-abcdefgh', 'm-abcdefgh', 'f-abcdefgh\n']) expect(FILE_ID_RE.test(bad)).toBe(false);
  });

  test('mintMailId draws from the alphabet, drops the biased tail, and retries until the id is free', () => {
    const batches = [Buffer.alloc(16, 255), Buffer.alloc(16, 0), Buffer.alloc(16, 1), Buffer.alloc(16, 31)];
    let n = 0;
    const rb = () => batches[n++];
    const seen = [];
    const id = mintMailId('f', (x) => { seen.push(x); return seen.length < 3; }, rb);
    expect(seen).toEqual(['f-aaaaaaaa', 'f-bbbbbbbb', 'f-aaaaaaaa']); // 255 is skipped, 31 % 31 is 0 again
    expect(id).toBe('f-aaaaaaaa');
    expect(mintMailId('t', () => false, crypto.randomBytes)).toMatch(/^t-[a-hj-km-np-z2-9]{8}$/);
  });
});
