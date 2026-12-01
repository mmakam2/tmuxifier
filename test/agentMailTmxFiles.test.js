import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { createAgentMailListener } from '../src/server/agentMailListener.js';
import { refusalText } from '../src/server/agentMailText.js';
import { mark } from './helpers/agentMailHarness.js';
import { createTmxBench, until, staleSocket, writeExe, REAL_CURL } from './helpers/tmxBench.js';

// `tmx send|reply --attach` and `tmx fetch` (attachments design 5.1, 5.6) run by a real shell
// against the real listener, hub and files store, on the bench of test/helpers/tmxBench.js. The
// listener of that bench is box `o` (orders/main, HOME = the bench's temp dir); a second real
// listener is box `b` (billing/main) on its own socket, with its own HOME, for the receiving side.
// Where a test needs an answer the real listener never gives (a cut-off body, a wrong digest, a
// bad name), a small server stands on its own socket in front of, or instead of, the listener.

const HIDDEN = 'tmx: a hidden file, or a file in a hidden folder, is not sent; copy it to a plain name first if it should be\n';
const BAD_NAME = (name) => `tmx: ${name}: a file name is letters, digits, space, . _ - (at most 128, starting with a letter or digit); copy the file to such a name\n`;
const NOT_READABLE = (p) => `tmx: ${p} is not a readable file\n`;
const UNIDENTIFIED = "tmx: this agent's tmux session cannot be identified for messaging\n";
const UNREACHABLE = 'tmx: mail service unreachable, try again shortly\n';
const NOT_INTACT = 'tmx: the file did not arrive intact; try again\n';
const FILE_ID_RE = /^f-[a-hjkmnp-z2-9]{8}$/;
const DAY = 24 * 3600;

let t; let h; let dir; let homeB; let sockB;

beforeEach(async () => {
  t = await createTmxBench();
  ({ h, dir } = t);
  homeB = path.join(dir, 'home-b');
  fs.mkdirSync(homeB);
  sockB = path.join(dir, 'sb', 'sock');
  const lb = createAgentMailListener({ hub: h.hub, boxId: 'b', socketPath: sockB });
  t.extra.push(lb);
  await lb.listen();
});

afterEach(async () => {
  await t.cleanup();
});

const env = (over) => t.env(over);
const envB = (over = {}) => t.env({ HOME: homeB, TMUXIFIER_MAIL_SOCK: sockB, ...over });
const run = (args, opts) => t.run(args, opts);
const curlCalls = () => t.curlCalls();
const uploads = () => curlCalls().filter((c) => c.includes('http://localhost/v1/files') && !c.includes('/v1/files/f-'));
const sends = () => curlCalls().filter((c) => c.includes('http://localhost/v1/threads'));
const threadOf = (stdout) => /Thread (t-[a-z2-9]{8})\./.exec(stdout)[1];
const idsOf = (stdout) => [...stdout.matchAll(/^attached (f-[a-z2-9]{8}) {2}/gm)].map((m) => m[1]);
const filesDir = (home) => path.join(home, '.tmuxifier-mail', 'files');
const modeOf = (p) => fs.statSync(p).mode & 0o777;
const listAll = (p) => (fs.existsSync(p) ? fs.readdirSync(p, { recursive: true }).map(String).sort() : []);

// A file under <dir>/work (folders made as needed); returns its absolute path.
function file(rel, content = 'some text\n') {
  const p = path.join(dir, 'work', rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  return p;
}

// A server of our own on a unix socket, closed with the bench.
async function serve(socketPath, server) {
  fs.mkdirSync(path.dirname(socketPath), { recursive: true });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  t.extra.push({
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  });
  return socketPath;
}

// A download shim: answers GET /v1/files/<id> with `body` and the given headers (`requests` logs
// each request line).
async function downloadShim({ body, name = 'shot.png', sha256 = crypto.createHash('sha256').update(body).digest('hex'), omit = [] }) {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    const headers = { 'Content-Type': 'application/octet-stream', 'Content-Length': body.length, 'X-Mail-Name': name, 'X-Mail-Sha256': sha256, 'Cache-Control': 'no-store' };
    for (const k of omit) delete headers[k];
    res.writeHead(200, headers);
    res.end(body);
  });
  const socketPath = await serve(path.join(dir, `shim-${crypto.randomBytes(3).toString('hex')}`, 'sock'), server);
  return { socketPath, requests };
}

// Sends one file from o to b; returns { threadId, fileId, bytes }.
async function sendOne(name = 'shot.png', bytes = crypto.randomBytes(5000)) {
  if (!t.listening) {
    await t.listener.listen();
    t.listening = true;
  }
  const p = file(name, bytes);
  const r = await run(['send', '--attach', p, 'billing', `here is ${name}`]);
  expect(r.code, r.stderr).toBe(0);
  const [fileId] = idsOf(r.stdout);
  return { threadId: threadOf(r.stdout), fileId, bytes };
}

describe('tmx: --attach and fetch', () => {
  test('send --attach uploads the file and the other side fetches the same bytes, 0600, under the sender\'s file name', async () => {
    await t.listener.listen();
    const bytes = crypto.randomBytes(200_000);
    const p = file('shot one.png', bytes);
    const r = await run(['send', '--attach', p, 'billing', 'see the screenshot']);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).toBe('');
    expect(r.stdout).toMatch(/^Sent\. Thread t-[a-z2-9]{8}\./);
    const ids = idsOf(r.stdout);
    expect(ids).toHaveLength(1);
    expect(ids[0]).toMatch(FILE_ID_RE);
    const msg = h.store.thread(threadOf(r.stdout)).messages[0];
    expect(msg.body).toBe('see the screenshot');
    expect(msg.files.map((f) => [f.id, f.name, f.size])).toEqual([[ids[0], 'shot one.png', bytes.length]]);
    expect(uploads()).toHaveLength(1);
    expect(sends()).toHaveLength(1);
    expect(sends()[0]).toContain(`--data-urlencode files=${ids[0]} `);

    const f = await run(['fetch', ids[0]], { env: envB() });
    expect(f.code, f.stderr).toBe(0);
    expect(f.stderr).toBe('');
    const dest = path.join(filesDir(homeB), ids[0], 'shot one.png');
    expect(f.stdout).toBe(`${dest}\n`);
    expect(fs.readFileSync(dest).equals(bytes)).toBe(true);
    expect(modeOf(dest)).toBe(0o600);
    expect(modeOf(path.join(filesDir(homeB), ids[0]))).toBe(0o700);
    expect(modeOf(filesDir(homeB))).toBe(0o700);
    expect(listAll(filesDir(homeB))).toEqual([ids[0], path.join(ids[0], 'shot one.png')]); // no temp file left
  });

  test('reply --attach works the other way, and two files with the same base name both arrive (different ids)', async () => {
    await t.listener.listen();
    const sent = await run(['send', 'billing', 'send me the notes']);
    const id = threadOf(sent.stdout);
    const one = file('a/notes.txt', 'first notes\n');
    const two = file('b/notes.txt', 'second notes\n');
    // The text from stdin: it is read before the uploads, whose curl reads the files on stdin.
    const r = await run(['reply', '--attach', one, '--attach', two, id], { env: envB(), stdin: 'both notes,\nfrom stdin\n' });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toMatch(new RegExp(`^Sent\\. Thread ${id}\\.`));
    const ids = idsOf(r.stdout);
    expect(ids).toHaveLength(2);
    expect(ids[0]).not.toBe(ids[1]);
    expect(h.store.thread(id).messages[1].body).toBe('both notes,\nfrom stdin');
    expect(h.store.thread(id).messages[1].files.map((f) => f.name)).toEqual(['notes.txt', 'notes.txt']);
    expect(sends().at(-1)).not.toContain('from stdin');
    for (const [fid, text] of [[ids[0], 'first notes\n'], [ids[1], 'second notes\n']]) {
      const f = await run(['fetch', fid]);
      expect(f.code, f.stderr).toBe(0);
      const dest = path.join(filesDir(dir), fid, 'notes.txt');
      expect(f.stdout).toBe(`${dest}\n`);
      expect(fs.readFileSync(dest, 'utf8')).toBe(text);
    }
  });

  test('fetch prints only the path on stdout; a second fetch overwrites the same path', async () => {
    const { fileId, bytes } = await sendOne('report.txt');
    const first = await run(['fetch', fileId], { env: envB() });
    const dest = path.join(filesDir(homeB), fileId, 'report.txt');
    expect(first).toMatchObject({ code: 0, stdout: `${dest}\n`, stderr: '' });
    fs.writeFileSync(dest, 'changed locally');
    fs.chmodSync(dest, 0o644);
    const second = await run(['fetch', fileId], { env: envB() });
    expect(second).toMatchObject({ code: 0, stdout: `${dest}\n`, stderr: '' });
    expect(fs.readFileSync(dest).equals(bytes)).toBe(true);
    expect(modeOf(dest)).toBe(0o600);
    expect(fs.readdirSync(path.join(filesDir(homeB), fileId))).toEqual(['report.txt']);
  });

  test('a path never appears in curl\'s argv', async () => {
    await t.listener.listen();
    const abs = file('secret plans/report-2026.txt', 'plans\n');
    const r = await run(['send', '--attach', abs, 'billing', 'absolute']);
    expect(r.code, r.stderr).toBe(0);
    const r2 = await run(['send', '--attach', 'secret plans/report-2026.txt', 'billing', 'relative'], { cwd: path.join(dir, 'work') });
    expect(r2.code, r2.stderr).toBe(0);
    for (const fid of [...idsOf(r.stdout), ...idsOf(r2.stdout)]) {
      expect((await run(['fetch', fid], { env: envB() })).code).toBe(0);
    }
    const calls = curlCalls();
    expect(calls).toHaveLength(6);
    expect(uploads()).toHaveLength(2);
    for (const c of calls) {
      expect(c).not.toContain('secret plans');
      expect(c).not.toContain(path.join(dir, 'work'));
      // The base name travels only as the X-Mail-Name header's value.
      expect(c.replace('X-Mail-Name: report-2026.txt', '')).not.toContain('report-2026.txt');
    }
    for (const c of uploads()) {
      expect(c).toContain('X-Mail-Name: report-2026.txt');
      expect(c).toContain('--data-binary @-');
    }
  });

  test('a symlink, a hidden file, a file in a hidden folder, and a plain path through a symlinked folder that resolves into a hidden one are refused with the hidden-file message, exit 2, no request', async () => {
    await t.listener.listen();
    const plain = file('plain.txt');
    const link = path.join(dir, 'work', 'link.txt');
    fs.symlinkSync(plain, link);
    const secret = file('.hidden/notes.txt');
    fs.symlinkSync(path.join(dir, 'work', '.hidden'), path.join(dir, 'work', 'shown'));
    const linkIntoHidden = path.join(dir, 'work', 'to-secret.txt');
    fs.symlinkSync(secret, linkIntoHidden);
    const cases = [
      link,
      linkIntoHidden,
      file('.env', 'TOKEN=x\n'),
      secret,
      file('.config/app/settings.txt'),
      path.join(dir, 'work', 'shown', 'notes.txt'), // a plain path; its real one is in .hidden
      'shown/notes.txt', // the same, relative to the work folder
    ];
    for (const p of cases) {
      const r = await run(['send', '--attach', p, 'billing', 'x'], { cwd: path.join(dir, 'work') });
      expect(r, p).toMatchObject({ code: 2, stdout: '', stderr: HIDDEN });
    }
    // A good file before a bad one: still nothing is uploaded, all paths are checked first.
    const r = await run(['send', '--attach', plain, '--attach', secret, 'billing', 'x']);
    expect(r).toMatchObject({ code: 2, stdout: '', stderr: HIDDEN });
    const r2 = await run(['reply', '--attach', link, 't-abcdefgh', 'x']);
    expect(r2).toMatchObject({ code: 2, stdout: '', stderr: HIDDEN });
    expect(curlCalls()).toEqual([]);
    expect(h.store.threads()).toEqual([]);
  });

  test('a file under <project>/.claude/worktrees/x/ is sent; .claude/settings.json, .claude/worktrees/x/.env, .claude/worktrees/x/.git/config, .claude/other/x.txt and a FILE named .claude/worktrees are refused', async () => {
    await t.listener.listen();
    const ok = file('project/.claude/worktrees/x/notes.txt', 'from a worktree\n');
    const r = await run(['send', '--attach', ok, 'billing', 'from the worktree']);
    expect(r.code, r.stderr).toBe(0);
    expect(idsOf(r.stdout)).toHaveLength(1);
    const before = curlCalls().length;
    for (const rel of [
      'project/.claude/settings.json',
      'project/.claude/worktrees/x/.env',
      'project/.claude/worktrees/x/.git/config',
      'project/.claude/other/x.txt',
      'project/.claude/worktrees/x/.claude/settings.json', // a .claude after the pair is checked as usual
      'project/.worktrees/.claude/x.txt',
      // The pair is skipped only when `worktrees` is a folder in the path: a file of that name
      // directly in .claude is a file in the hidden folder .claude.
      'other/.claude/worktrees',
    ]) {
      const r2 = await run(['send', '--attach', file(rel), 'billing', 'x']);
      expect(r2, rel).toMatchObject({ code: 2, stdout: '', stderr: HIDDEN });
    }
    expect(curlCalls()).toHaveLength(before);
  });

  test('a file under /proc, /sys or /dev is refused with the hidden-file message, exit 2, no request, also through a symlinked folder', async () => {
    await t.listener.listen();
    // A live process of this user whose environment tmx could otherwise read.
    const other = spawn('sleep', ['30'], { detached: true, stdio: 'ignore', env: { ...process.env, TMX_SECRET: 'not-for-sending' } });
    t.children.push(Object.assign(other, { done: new Promise((r) => other.on('close', r)) }));
    const environ = `/proc/${other.pid}/environ`;
    await until(() => fs.existsSync(environ));
    expect(fs.readFileSync(environ, 'utf8')).toContain('TMX_SECRET=not-for-sending'); // readable, so only the rule stops it
    fs.mkdirSync(path.join(dir, 'work'), { recursive: true });
    fs.symlinkSync(`/proc/${other.pid}`, path.join(dir, 'work', 'proc-dir'));
    const sys = ['/sys/kernel/hostname', '/sys/devices/system/cpu/online', '/sys/class/net/lo/address']
      .filter((p) => { try { return fs.statSync(p).isFile() && (fs.accessSync(p, fs.constants.R_OK), true); } catch { return false; } });
    expect(sys.length).toBeGreaterThan(0);
    const cases = [
      '/proc/self/environ', // refused by the rule, not because the subshell that resolved `self` is gone
      environ,
      path.join(dir, 'work', 'proc-dir', 'environ'), // a plain path; its real one is under /proc
      ...sys,
      '/dev/stdin', // a symlink
    ];
    // A regular file under /dev: only the rule stops it. Only where /dev/shm is a real folder (on
    // a host where it is a symlink, or missing, the file's real path is not under /dev).
    let shm = null;
    try {
      if (fs.lstatSync('/dev/shm').isDirectory() && fs.realpathSync('/dev/shm') === '/dev/shm') {
        shm = path.join('/dev/shm', `tmx-test-${process.pid}-${crypto.randomBytes(3).toString('hex')}.txt`);
        fs.writeFileSync(shm, 'in shared memory\n');
        cases.push(shm);
      }
    } catch {
      shm = null; // missing, or not writable here: the case is skipped
    }
    try {
      for (const p of cases) {
        const r = await run(['send', '--attach', p, 'billing', 'x']);
        expect(r, p).toMatchObject({ code: 2, stdout: '', stderr: HIDDEN });
      }
    } finally {
      if (shm) fs.rmSync(shm, { force: true });
    }
    expect(curlCalls()).toEqual([]);
    expect(h.store.threads()).toEqual([]);
  });

  // bash keeps exactly two leading slashes in what `pwd -P` prints (POSIX lets it): from a `//`
  // argument, from a symlink whose target starts with `//`, and from an inherited PWD that does.
  // dash and busybox print one. The fence must see the same path under every shell.
  test('leading slashes change nothing: //proc, ///proc, a symlink to //proc/<pid>, a //proc working folder, //sys and a // path into a hidden folder are refused; a // path to a plain file is sent', async () => {
    await t.listener.listen();
    const other = spawn('sleep', ['30'], { detached: true, stdio: 'ignore', env: { ...process.env, TMX_SECRET: 'not-for-sending' } });
    t.children.push(Object.assign(other, { done: new Promise((r) => other.on('close', r)) }));
    const procDir = `/proc/${other.pid}`;
    await until(() => fs.existsSync(`${procDir}/environ`));
    const work = path.join(dir, 'work');
    fs.mkdirSync(work, { recursive: true });
    fs.symlinkSync(`/${procDir}`, path.join(work, 'proc-link')); // target //proc/<pid>
    const sys = ['/sys/kernel/hostname', '/sys/devices/system/cpu/online', '/sys/class/net/lo/address']
      .find((p) => { try { return fs.statSync(p).isFile() && (fs.accessSync(p, fs.constants.R_OK), true); } catch { return false; } });
    expect(sys).toBeDefined();
    const secret = file('.h/f.txt', 'hidden\n');
    for (const [p, opts] of [
      [`/${procDir}/environ`, {}], // //proc/<pid>/environ
      [`//${procDir}/environ`, {}], // ///proc/<pid>/environ
      [path.join(work, 'proc-link', 'environ'), {}],
      ['environ', { cwd: procDir, env: env({ PWD: `/${procDir}` }) }], // after `cd //proc/<pid>` in bash
      [`/${sys}`, {}], // //sys/...
      [`/${secret}`, {}], // //<tmp>/.../.h/f.txt
    ]) {
      const r = await run(['send', '--attach', p, 'billing', 'x'], opts);
      expect(r, p).toMatchObject({ code: 2, stdout: '', stderr: HIDDEN });
    }
    expect(curlCalls()).toEqual([]);
    // The same leading slashes on an ordinary file are an ordinary path.
    const plain = file('plain/ok.txt', 'ok\n');
    for (const p of [`/${plain}`, `//${plain}`]) {
      const r = await run(['send', '--attach', p, 'billing', 'plain file']);
      expect(r.code, `${p}: ${r.stderr}`).toBe(0);
      expect(idsOf(r.stdout)).toHaveLength(1);
      expect(h.store.thread(threadOf(r.stdout)).messages[0].files.map((f) => f.name)).toEqual(['ok.txt']);
    }
  });

  test('a directory, a FIFO and /dev/zero are refused at once, exit 2, no request', async () => {
    await t.listener.listen();
    const folder = path.join(dir, 'work', 'a folder');
    fs.mkdirSync(folder, { recursive: true });
    const fifo = path.join(dir, 'work', 'pipe');
    execFileSync('mkfifo', [fifo]);
    const gone = path.join(dir, 'work', 'not-there.txt');
    for (const p of [folder, fifo, '/dev/zero', gone, `${file('plain.txt')}/`]) {
      const r = await run(['send', '--attach', p, 'billing', 'x']);
      expect(r, p).toMatchObject({ code: 2, stdout: '', stderr: NOT_READABLE(p) });
      expect(r.ms, p).toBeLessThan(2000);
    }
    if (process.getuid() !== 0) {
      const locked = file('locked.txt');
      fs.chmodSync(locked, 0o000);
      const r = await run(['send', '--attach', locked, 'billing', 'x']);
      expect(r).toMatchObject({ code: 2, stdout: '', stderr: NOT_READABLE(locked) });
    }
    expect(curlCalls()).toEqual([]);
  });

  test('an empty file and a 101 MB sparse file are refused before any request', async () => {
    await t.listener.listen();
    const empty = file('empty.txt', '');
    const big = file('big.bin', '');
    fs.truncateSync(big, 101 * 1024 * 1024);
    const r = await run(['send', '--attach', empty, 'billing', 'x']);
    expect(r).toMatchObject({ code: 2, stdout: '', stderr: `tmx: ${empty} is empty\n` });
    const r2 = await run(['send', '--attach', big, 'billing', 'x']);
    expect(r2).toMatchObject({ code: 2, stdout: '', stderr: `tmx: ${big} is larger than 100 MB\n` });
    expect(curlCalls()).toEqual([]);
  });

  test('"Screenshot 2026-12-01 at 10.03.11 (1).png" and "résumé.pdf" are refused with the name sentence; "Screenshot 2026-12-01 at 10.03.11.png" is sent and lands under that name', async () => {
    await t.listener.listen();
    for (const name of ['Screenshot 2026-12-01 at 10.03.11 (1).png', 'résumé.pdf', 'notes.txt ', '_notes.txt', `${'a'.repeat(125)}.txt`]) {
      const r = await run(['send', '--attach', file(name), 'billing', 'x']);
      expect(r, name).toMatchObject({ code: 2, stdout: '', stderr: BAD_NAME(name) });
    }
    expect(curlCalls()).toEqual([]);
    const good = 'Screenshot 2026-12-01 at 10.03.11.png';
    const r = await run(['send', '--attach', file(good, 'png bytes'), 'billing', 'the screenshot']);
    expect(r.code, r.stderr).toBe(0);
    const [fid] = idsOf(r.stdout);
    const f = await run(['fetch', fid], { env: envB() });
    expect(f).toMatchObject({ code: 0, stdout: `${path.join(filesDir(homeB), fid, good)}\n`, stderr: '' });
    // 128 characters is still a name.
    const long = `${'b'.repeat(124)}.txt`;
    const r2 = await run(['send', '--attach', file(long), 'billing', 'long name']);
    expect(r2.code, r2.stderr).toBe(0);
  });

  test('six --attach is a misuse; --attach after the target is a misuse', async () => {
    await t.listener.listen();
    const p = file('a.txt');
    const six = Array.from({ length: 6 }, () => ['--attach', p]).flat();
    for (const [args, stderr] of [
      [['send', ...six, 'billing', 'x'], 'tmx: a message carries at most 5 files\n'],
      [['reply', ...six, 't-abcdefgh', 'x'], 'tmx: a message carries at most 5 files\n'],
      [['send', 'billing', '--attach'], 'tmx: options come before the target\n'],
      [['send', '--attach', p, 'billing', '--attach'], 'tmx: options come before the target\n'],
      [['reply', 't-abcdefgh', '--attach'], 'tmx: options come before the thread id\n'],
      [['send', '--attach'], 'tmx: --attach needs a file path\n'],
      [['send', '--attach', '--fresh', 'billing', 'x'], 'tmx: --attach needs a file path\n'],
      [['reply', '--attach'], 'tmx: --attach needs a file path\n'],
      // The form an agent writes first (seen twice in the live walk): the option after the thread
      // id or the target, with a text. One line that shows the form that works, not the usage.
      [['reply', 't-abcdefgh', '--attach', p, 'x'], 'tmx: options come before the thread id: tmx reply --attach <path> <thread> "text"\n'],
      [['reply', 't-abcdefgh', 'x', '--attach', p], 'tmx: options come before the thread id: tmx reply --attach <path> <thread> "text"\n'],
      [['send', 'billing', '--attach', p, 'x'], 'tmx: options come before the target: tmx send --attach <path> <target> "text"\n'],
      [['send', 'billing', 'x', '--attach', p], 'tmx: options come before the target: tmx send --attach <path> <target> "text"\n'],
      [['send', 'billing', '--fresh', 'x'], 'tmx: options come before the target\n'],
    ]) {
      const r = await run(args);
      expect(r, args.join(' ')).toMatchObject({ code: 2, stdout: '', stderr });
    }
    for (const args of [['send', 'billing', 'x', 'y'], ['reply', 't-abcdefgh', 'x', 'y'], ['send', '--attach', p], ['reply', '--attach', p]]) {
      const r = await run(args);
      expect(r.code, args.join(' ')).toBe(2);
      expect(r.stdout).toBe('');
      expect(r.stderr).toMatch(/^usage:/);
    }
    expect(curlCalls()).toEqual([]);
    // Five is the most, and is sent.
    const five = Array.from({ length: 5 }, (_, i) => ['--attach', file(`f${i}.txt`, `file ${i}\n`)]).flat();
    const r = await run(['send', ...five, 'billing', 'five files']);
    expect(r.code, r.stderr).toBe(0);
    expect(idsOf(r.stdout)).toHaveLength(5);
  });

  test('with files attached, an empty text (an empty argument, blanks only, an empty stdin) is refused before any upload', async () => {
    await t.listener.listen();
    const p = file('a.txt');
    const EMPTY = 'tmx: the message is empty; say what the files are\n';
    for (const [args, stdin] of [
      [['send', '--attach', p, 'billing', ''], ''],
      [['send', '--attach', p, 'billing', ' \t\n\r\v\f '], ''],
      [['send', '--attach', p, 'billing'], ''],
      [['send', '--attach', p, 'billing'], ' \n\n\t \n'],
      [['send', '--fresh', '--attach', p, 'billing', '  '], ''],
      [['reply', '--attach', p, 't-abcdefgh', ''], ''],
      [['reply', '--attach', p, '--attach', p, 't-abcdefgh'], '\n'],
    ]) {
      const r = await run(args, { stdin });
      expect(r, JSON.stringify([args, stdin])).toMatchObject({ code: 2, stdout: '', stderr: EMPTY });
    }
    expect(curlCalls()).toEqual([]);
    expect(h.store.threads()).toEqual([]);
    // One character that is not a blank is a text: the file goes.
    const r = await run(['send', '--attach', p, 'billing', ' . ']);
    expect(r.code, r.stderr).toBe(0);
    expect(uploads()).toHaveLength(1);
    expect(sends()).toHaveLength(1);
  });

  test('without files an empty text is sent as before, and Tmuxifier refuses it', async () => {
    await t.listener.listen();
    const r = await run(['send', 'billing', '']);
    expect(r).toMatchObject({ code: 1, stdout: '', stderr: `${refusalText('empty')}\n` });
    const r2 = await run(['send', 'billing'], { stdin: ' \n\t\n' });
    expect(r2).toMatchObject({ code: 1, stdout: '', stderr: `${refusalText('empty')}\n` });
    expect(sends()).toHaveLength(2);
    expect(uploads()).toEqual([]);
    expect(h.store.threads()).toEqual([]);
  });

  test('send --attach goes with --fresh and --project in any order before the target', async () => {
    await t.listener.listen();
    const p = file('a.txt');
    for (const args of [
      ['send', '--fresh', '--attach', p, 'billing', 'x'],
      ['send', '--attach', p, '--fresh', '--project', 'web', 'billing', 'x'],
      ['send', '--fresh', '--attach', p, '--project', 'web', 'billing', 'x'],
    ]) {
      const before = curlCalls().length;
      const r = await run(args);
      expect(r.stderr, args.join(' ')).not.toMatch(/^(tmx: |usage:)/); // past the parser: the hub answers
      const calls = curlCalls().slice(before);
      expect(calls).toHaveLength(2); // one upload, one send
      expect(calls[1]).toMatch(/--data-urlencode fresh=(web)? /);
      expect(calls[1]).toMatch(/--data-urlencode files=f-[a-z2-9]{8} /);
    }
    const r = await run(['send', '--attach', p, '--project', 'web', 'billing', 'x']);
    expect(r).toMatchObject({ code: 2, stderr: 'tmx: --project goes with --fresh: tmx send --fresh --project <name> <box> ["text"]\n' });
  });

  test('a failed upload sends nothing and names the server\'s reason', async () => {
    const small = path.join(dir, 'small', 'sock');
    const l = createAgentMailListener({ hub: h.hub, boxId: 'o', socketPath: small, maxFileBytes: 1024 * 1024 });
    t.extra.push(l);
    await l.listen();
    const ok = file('ok.txt', 'fine\n');
    const big = file('big.bin', crypto.randomBytes(1024 * 1024 + 1));
    const r = await run(['send', '--attach', ok, '--attach', big, 'billing', 'two files'], { env: env({ TMUXIFIER_MAIL_SOCK: small }) });
    expect(r.code).toBe(1);
    expect(r.stdout).toBe('');
    expect(r.stderr).toBe(`tmx: nothing was sent; ${big}: too large: a file is at most 1 MB\n`);
    expect(uploads()).toHaveLength(2);
    expect(sends()).toEqual([]);
    expect(h.store.threads()).toEqual([]);
  });

  test('an upload is retried when the socket does not answer at first; the send that follows is still sent once', async () => {
    await staleSocket(t.sock);
    const p = file('late.txt', 'late\n');
    // A curl shim that logs as the bench's does and also records each attempt's exit status, so
    // the listener comes up only once the first attempt has failed (the bench's shim logs before
    // curl runs, which could let the first attempt find the listener already up).
    const rcBin = path.join(dir, 'bin-rc');
    const rcLog = path.join(dir, 'curl-rc.log');
    fs.mkdirSync(rcBin);
    writeExe(path.join(rcBin, 'curl'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${t.curlLog}'\n'${REAL_CURL}' "$@"\nrc=$?\nprintf '%s\\n' "$rc" >> '${rcLog}'\nexit $rc\n`);
    const child = t.start(['send', '--attach', p, 'billing', 'late but fine'],
      { env: env({ TMUXIFIER_MAIL_TEST_SLEEP: '0.3', PATH: `${rcBin}:${t.bin}:/usr/bin:/bin` }) });
    await until(() => fs.existsSync(rcLog) && fs.readFileSync(rcLog, 'utf8').split('\n').includes('7'));
    await t.listener.listen();
    const r = await child.done;
    expect(r.code, r.stderr).toBe(0);
    expect(uploads().length).toBeGreaterThan(1);
    expect(sends()).toHaveLength(1);
    expect(h.store.threads()).toHaveLength(1);
    expect(h.store.threads()[0].messages.map((m) => m.files.map((f) => f.name))).toEqual([['late.txt']]);
  });

  test('a fetch whose download is cut off leaves no file and no temp file, and the next fetch succeeds', async () => {
    const { fileId, bytes } = await sendOne('big.bin', crypto.randomBytes(300_000));
    // A proxy in front of b's listener that passes the answer's head and half its body, then
    // closes the connection.
    const server = net.createServer((client) => {
      const up = net.connect(sockB);
      client.pipe(up);
      let head = Buffer.alloc(0);
      let limit = null;
      let passed = 0;
      up.on('data', (chunk) => {
        if (limit !== null && passed >= limit) return;
        let part = chunk;
        if (limit === null) {
          head = Buffer.concat([head, chunk]);
          const end = head.indexOf('\r\n\r\n');
          if (end === -1) return;
          const length = Number(/\r\ncontent-length: *(\d+)/i.exec(head.subarray(0, end).toString('latin1'))[1]);
          limit = end + 4 + Math.floor(length / 2);
          part = head;
        }
        const take = part.subarray(0, limit - passed);
        passed += take.length;
        if (passed >= limit) {
          client.end(take);
          up.destroy();
        } else client.write(take);
      });
      up.on('error', () => client.destroy());
      client.on('error', () => up.destroy());
    });
    const proxy = await serve(path.join(dir, 'cut', 'sock'), server);
    const cut = await run(['fetch', fileId], { env: envB({ TMUXIFIER_MAIL_SOCK: proxy }) });
    expect(cut).toMatchObject({ code: 3, stdout: '', stderr: UNREACHABLE });
    expect(listAll(filesDir(homeB))).toEqual([]);
    const f = await run(['fetch', fileId], { env: envB() });
    expect(f.code, f.stderr).toBe(0);
    expect(fs.readFileSync(path.join(filesDir(homeB), fileId, 'big.bin')).equals(bytes)).toBe(true);
  });

  test('a digest mismatch deletes the file and fails', async () => {
    const body = crypto.randomBytes(4000);
    const shim = await downloadShim({ body, sha256: '0'.repeat(64) });
    const r = await run(['fetch', 'f-abcdefgh'], { env: envB({ TMUXIFIER_MAIL_SOCK: shim.socketPath }) });
    expect(r).toMatchObject({ code: 1, stdout: '', stderr: NOT_INTACT });
    expect(shim.requests).toEqual(['GET /v1/files/f-abcdefgh?session=main']);
    expect(listAll(filesDir(homeB))).toEqual([]);
    // No digest header is no match either.
    const none = await downloadShim({ body, omit: ['X-Mail-Sha256'] });
    expect(await run(['fetch', 'f-abcdefgh'], { env: envB({ TMUXIFIER_MAIL_SOCK: none.socketPath }) })).toMatchObject({ code: 1, stderr: NOT_INTACT });
    expect(listAll(filesDir(homeB))).toEqual([]);
    // The same shim with the right digest is accepted.
    const right = await downloadShim({ body });
    const ok = await run(['fetch', 'f-abcdefgh'], { env: envB({ TMUXIFIER_MAIL_SOCK: right.socketPath }) });
    expect(ok).toMatchObject({ code: 0, stdout: `${path.join(filesDir(homeB), 'f-abcdefgh', 'shot.png')}\n`, stderr: '' });
    expect(fs.readFileSync(path.join(filesDir(homeB), 'f-abcdefgh', 'shot.png')).equals(body)).toBe(true);
  });

  test('a server-sent name that breaks the rule lands as "file"', async () => {
    const body = Buffer.from('payload\n');
    const dest = path.join(filesDir(homeB), 'f-abcdefgh', 'file');
    for (const name of ['../../x', '.profile', 'a/b', '-rf', 'x ', 'résumé.pdf', 'a'.repeat(129), null]) {
      const shim = await downloadShim(name === null ? { body, omit: ['X-Mail-Name'] } : { body, name });
      const r = await run(['fetch', 'f-abcdefgh'], { env: envB({ TMUXIFIER_MAIL_SOCK: shim.socketPath }) });
      expect(r, String(name)).toMatchObject({ code: 0, stdout: `${dest}\n`, stderr: '' });
      expect(fs.readFileSync(dest).equals(body)).toBe(true);
      expect(listAll(path.join(homeB, '.tmuxifier-mail')), String(name)).toEqual(['files', 'files/f-abcdefgh', 'files/f-abcdefgh/file']);
    }
    expect(fs.existsSync(path.join(homeB, 'x'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'x'))).toBe(false);
  });

  test('fetch of a thread this session is not in prints the refusal and writes nothing', async () => {
    await t.listener.listen();
    const side = { boxId: 'o', session: 'side' };
    h.marks.o.side = mark('working');
    const fid = await h.stage(side, 'plan.txt', Buffer.from('the plan\n'));
    expect((await h.hub.send(side, 'billing', 'from the side session', { files: [fid] })).ok).toBe(true);
    for (const id of [fid, 'f-abcdefgh']) {
      const r = await run(['fetch', id]); // orders/main is not part of that thread
      expect(r, id).toMatchObject({ code: 1, stdout: '', stderr: `${refusalText('not-a-participant')}\n` });
    }
    expect(listAll(filesDir(dir))).toEqual([]);
    const before = curlCalls().length;
    for (const id of ['f-ABCDEFGH', 'f-abc', '../x', 'f-abcdefgi', 't-abcdefgh', 'f-abcdefgh/..', '']) {
      const r = await run(['fetch', id]);
      expect(r, id).toMatchObject({ code: 1, stdout: '', stderr: 'tmx: not a file id (f- and 8 letters or digits)\n' });
    }
    for (const args of [['fetch'], ['fetch', fid, fid]]) {
      const r = await run(args);
      expect(r.code).toBe(2);
      expect(r.stderr).toMatch(/^usage:/);
    }
    expect(curlCalls()).toHaveLength(before);
  });

  test('folders older than 7 days are pruned on a fetch; a foreign file in the folder is left alone', async () => {
    const files = filesDir(homeB);
    const old = Date.now() / 1000 - 8 * DAY;
    const recent = Date.now() / 1000 - 2 * DAY;
    const put = (rel, content = 'x') => {
      const p = path.join(files, rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, content);
      return p;
    };
    put('f-aaaaaaaa/old.txt');
    put('f-bbbbbbbb/recent.txt');
    put('notes.txt');
    put('keepme/old.txt');
    put('f-AAAAAAAA/old.txt'); // not an id
    // Named like an id but not a folder: a plain file, a FIFO and a socket are never removed.
    put('f-dddddddd');
    execFileSync('mkfifo', [path.join(files, 'f-eeeeeeee')]);
    await staleSocket(path.join(files, 'f-ffffffff'));
    const outside = path.join(dir, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'precious.txt'), 'keep');
    fs.symlinkSync(outside, path.join(files, 'f-cccccccc'));
    for (const rel of ['f-aaaaaaaa/old.txt', 'f-aaaaaaaa', 'notes.txt', 'keepme/old.txt', 'keepme', 'f-AAAAAAAA/old.txt', 'f-AAAAAAAA',
      'f-dddddddd', 'f-eeeeeeee', 'f-ffffffff']) {
      fs.utimesSync(path.join(files, rel), old, old);
    }
    fs.utimesSync(path.join(files, 'f-bbbbbbbb'), recent, recent);
    fs.utimesSync(outside, old, old);
    fs.lutimesSync(path.join(files, 'f-cccccccc'), old, old);

    const { fileId } = await sendOne('new.txt');
    const f = await run(['fetch', fileId], { env: envB() });
    expect(f.code, f.stderr).toBe(0);
    expect(fs.readdirSync(files).sort())
      .toEqual(['f-AAAAAAAA', 'f-bbbbbbbb', 'f-cccccccc', 'f-dddddddd', 'f-eeeeeeee', 'f-ffffffff', fileId, 'keepme', 'notes.txt'].sort());
    expect(fs.lstatSync(path.join(files, 'f-dddddddd')).isFile()).toBe(true);
    expect(fs.lstatSync(path.join(files, 'f-eeeeeeee')).isFIFO()).toBe(true);
    expect(fs.lstatSync(path.join(files, 'f-ffffffff')).isSocket()).toBe(true);
    expect(fs.lstatSync(path.join(files, 'f-cccccccc')).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(outside, 'precious.txt'), 'utf8')).toBe('keep');
    expect(fs.existsSync(path.join(files, 'keepme', 'old.txt'))).toBe(true);
    expect(fs.existsSync(path.join(files, 'f-bbbbbbbb', 'recent.txt'))).toBe(true);
  });

  test('fetch works with TMUXIFIER_MAIL_PANE set, and refuses under OpenCode without it', async () => {
    const { fileId } = await sendOne('pane.txt');
    const dest = path.join(filesDir(homeB), fileId, 'pane.txt');
    const tagged = await run(['fetch', fileId], { env: envB({ TMUXIFIER_MAIL_PANE: '%3', TMUX: undefined, TMUX_PANE: undefined }) });
    expect(tagged).toMatchObject({ code: 0, stdout: `${dest}\n`, stderr: '' });
    expect(curlCalls().at(-1)).toContain('session=main');
    const before = curlCalls().length;
    for (const over of [{ OPENCODE: '1' }, { OPENCODE_TERMINAL: '1' }, { TMUXIFIER_MAIL_PANE: 'none' }, { OPENCODE: '1', TMUXIFIER_MAIL_PANE: '' }]) {
      const r = await run(['fetch', fileId], { env: envB(over) });
      expect(r, JSON.stringify(over)).toMatchObject({ code: 2, stdout: '', stderr: UNIDENTIFIED });
    }
    expect(curlCalls()).toHaveLength(before);
    const both = await run(['fetch', fileId], { env: envB({ OPENCODE: '1', TMUXIFIER_MAIL_PANE: '%3' }) });
    expect(both).toMatchObject({ code: 0, stdout: `${dest}\n` });
    // And --attach takes the pane the same way.
    const p = file('tagged.txt');
    const s = await run(['send', '--attach', p, 'billing', 'tagged'], { env: env({ OPENCODE: '1' }) });
    expect(s).toMatchObject({ code: 2, stderr: UNIDENTIFIED });
    const s2 = await run(['send', '--attach', p, 'billing', 'tagged'], { env: env({ OPENCODE: '1', TMUXIFIER_MAIL_PANE: '%3' }) });
    expect(s2.code, s2.stderr).toBe(0);
  });

  test('fetch writes only into real folders under an absolute HOME: a relative HOME or a symlinked files/ or <id>/ folder is refused before any request', async () => {
    const { fileId } = await sendOne('home.txt');
    const before = curlCalls().length;
    const rel = await run(['fetch', fileId], { env: envB({ HOME: 'home-b' }), cwd: dir });
    expect(rel).toMatchObject({ code: 2, stdout: '' });
    expect(rel.stderr).toMatch(/^tmx: /);
    const elsewhere = path.join(dir, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.mkdirSync(path.join(homeB, '.tmuxifier-mail'), { recursive: true });
    fs.symlinkSync(elsewhere, filesDir(homeB));
    const r = await run(['fetch', fileId], { env: envB() });
    expect(r).toMatchObject({ code: 2, stdout: '' });
    expect(r.stderr).toMatch(/^tmx: .*symbolic link/);
    fs.unlinkSync(filesDir(homeB));
    fs.mkdirSync(filesDir(homeB));
    fs.symlinkSync(elsewhere, path.join(filesDir(homeB), fileId));
    const r2 = await run(['fetch', fileId], { env: envB() });
    expect(r2).toMatchObject({ code: 2, stdout: '' });
    expect(r2.stderr).toMatch(/^tmx: .*symbolic link/);
    expect(fs.readdirSync(elsewhere)).toEqual([]);
    expect(curlCalls()).toHaveLength(before);
  });

  // `mv -f` onto a symlink to a folder (GNU and busybox alike) moves the source INTO that folder,
  // so a symlink waiting at <id>/<name> would carry the fetched file out of <id>/.
  test('a symlink to a folder waiting at <id>/<name> is replaced: the file lands there as a regular file and nothing reaches the folder', async () => {
    const { fileId, bytes } = await sendOne('landing.txt');
    const outside = path.join(dir, 'outside');
    fs.mkdirSync(outside);
    const idDir = path.join(filesDir(homeB), fileId);
    fs.mkdirSync(idDir, { recursive: true });
    const dest = path.join(idDir, 'landing.txt');
    fs.symlinkSync(outside, dest);
    const f = await run(['fetch', fileId], { env: envB() });
    expect(f).toMatchObject({ code: 0, stdout: `${dest}\n`, stderr: '' });
    expect(fs.readdirSync(outside)).toEqual([]);
    expect(fs.lstatSync(dest).isFile()).toBe(true);
    expect(fs.readFileSync(dest).equals(bytes)).toBe(true);
    expect(modeOf(dest)).toBe(0o600);
    expect(fs.readdirSync(idDir)).toEqual(['landing.txt']);
  });

  test('a folder waiting at <id>/<name> is refused after the download and nothing is written', async () => {
    const { fileId } = await sendOne('landing.txt');
    const idDir = path.join(filesDir(homeB), fileId);
    const dest = path.join(idDir, 'landing.txt');
    fs.mkdirSync(path.join(dest, 'inside'), { recursive: true });
    const f = await run(['fetch', fileId], { env: envB() });
    expect(f).toMatchObject({ code: 1, stdout: '', stderr: `tmx: ${dest} is a folder; remove it and fetch again\n` });
    expect(listAll(idDir)).toEqual(['landing.txt', path.join('landing.txt', 'inside')]); // no temp file, nothing moved in
  });
});
