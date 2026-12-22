import { test, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { OLD_TOKEN_FILE, accountHome, tokenFilePath, writeTokenRecord, settleTokenFile } from '../src/mcp/tokenFile.js';

let base, root, home, NEW, OLD, logs;
const log = (m) => logs.push(m);
const settle = (extra = {}) => settleTokenFile({ root, home, log, ...extra });
const put = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 });
};
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const mode = (p) => fs.statSync(p).mode & 0o777;
const T1 = '2026-01-01T00:00:00.000Z'; const T2 = '2026-02-01T00:00:00.000Z';

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tmuxifier-tokenfile-')));
  root = path.join(base, 'checkout'); home = path.join(base, 'home');
  fs.mkdirSync(root); fs.mkdirSync(home);
  NEW = tokenFilePath({ root, home }); OLD = path.join(root, OLD_TOKEN_FILE); logs = [];
});
afterEach(() => { fs.rmSync(base, { recursive: true, force: true }); });

test('the place is per checkout, under ~/.config, whatever XDG says', () => {
  expect(OLD_TOKEN_FILE).toBe('data/mcp-token.json');
  expect(path.relative(home, NEW)).toMatch(/^\.config\/tmuxifier\/checkout-[0-9a-f]{8}\/mcp-token\.json$/);
  expect(tokenFilePath({ root: `${root}/`, home })).toBe(NEW);
  const link = path.join(base, 'link'); fs.symlinkSync(root, link);
  expect(tokenFilePath({ root: link, home })).toBe(NEW);
  const twin = path.join(base, 'elsewhere', 'checkout'); fs.mkdirSync(twin, { recursive: true });
  expect(tokenFilePath({ root: twin, home })).not.toBe(NEW);
  const before = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = path.join(base, 'xdg');
  try { expect(tokenFilePath({ root, home })).toBe(NEW); }
  finally { if (before === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = before; }
});

test('a write is 0600 in 0700 folders and leaves no temp file', () => {
  writeTokenRecord(NEW, { token: 'a' });
  expect(read(NEW)).toEqual({ token: 'a' });
  expect(mode(NEW)).toBe(0o600);
  expect(mode(path.dirname(NEW))).toBe(0o700);
  expect(mode(path.join(home, '.config'))).toBe(0o700);
  expect(fs.readdirSync(path.dirname(NEW))).toEqual(['mcp-token.json']);
});

test('nothing anywhere: no record, and the new place is named', () => {
  expect(settle()).toEqual({ record: null, file: NEW });
  expect(logs).toEqual([]);
});

test('an old file moves, contents unchanged', () => {
  const rec = { id: 'd1', name: 'MCP orchestrator', token: 'sekret', url: 'https://tmuxifier.example.com', enrolledAt: T1 };
  put(OLD, rec);
  expect(settle()).toEqual({ record: rec, file: NEW });
  expect(read(NEW)).toEqual(rec);
  expect(fs.existsSync(OLD)).toBe(false);
  expect(logs).toHaveLength(1);
  expect(logs[0]).toContain(OLD_TOKEN_FILE);
  expect(logs[0]).toContain(NEW);
  expect(logs[0]).not.toContain('sekret');
});

test.each([
  ['the old one is later', T2, T1, 'old'],
  ['the new one is later', T1, T2, 'new'],
  ['the dates are the same', T1, T1, 'new'],
  ['the old one has no date', undefined, T1, 'new'],
  ['the new one has no date', T1, undefined, 'new'],
])('two usable files, %s', (_name, oldAt, newAt, winner) => {
  put(OLD, { token: 'old', enrolledAt: oldAt });
  put(NEW, { token: 'new', enrolledAt: newAt });
  const got = settle();
  expect(got.record.token).toBe(winner);
  expect(got.file).toBe(NEW);
  expect(read(NEW).token).toBe(winner);
  expect(fs.existsSync(OLD)).toBe(false);
});

test.each(['{"tok', '[]', '{"token":""}', 'null'])('an unusable old file (%s) is left alone, with one line', (text) => {
  put(OLD, text);
  expect(settle()).toEqual({ record: null, file: NEW });
  expect(fs.readFileSync(OLD, 'utf8')).toBe(text);
  expect(logs).toHaveLength(1);
  expect(logs[0]).toContain(OLD_TOKEN_FILE);
  put(NEW, { token: 'new' });
  expect(settle().record).toEqual({ token: 'new' });
  expect(fs.readFileSync(OLD, 'utf8')).toBe(text);
});

test('an unusable new file is replaced by a usable old one', () => {
  put(NEW, '{"tok'); put(OLD, { token: 'old' });
  expect(settle().record).toEqual({ token: 'old' });
  expect(read(NEW)).toEqual({ token: 'old' });
  expect(fs.existsSync(OLD)).toBe(false);
});

test('a new place that cannot be written: the old file is used and stays', () => {
  put(OLD, { token: 'sekret' });
  const notAFolder = path.join(base, 'file'); fs.writeFileSync(notAFolder, '');
  expect(settle({ home: notAFolder })).toEqual({ record: { token: 'sekret' }, file: OLD });
  expect(read(OLD)).toEqual({ token: 'sekret' });
  expect(logs).toHaveLength(1);
  expect(logs[0]).not.toContain('sekret');
});

// root ignores the folder's mode, so there is nothing to see as root.
test.skipIf(process.getuid() === 0)('an old file that cannot be deleted: the new one is used, and the operator is told', () => {
  put(OLD, { token: 'sekret' });
  fs.chmodSync(path.dirname(OLD), 0o500);
  try {
    expect(settle()).toEqual({ record: { token: 'sekret' }, file: NEW });
    expect(read(NEW)).toEqual({ token: 'sekret' });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/delete it by hand/);
    expect(logs[0]).not.toContain('sekret');
  } finally { fs.chmodSync(path.dirname(OLD), 0o700); }
});

test('a file owned by another account is used where it is, and every start says so', () => {
  put(OLD, { token: 'sekret', enrolledAt: T2 });
  const uid = process.getuid() + 1;
  expect(settle({ uid })).toEqual({ record: { token: 'sekret', enrolledAt: T2 }, file: OLD });
  expect(fs.existsSync(NEW)).toBe(false);
  expect(fs.existsSync(OLD)).toBe(true);
  expect(logs).toHaveLength(1);
  expect(logs[0]).toMatch(/belongs to another account/);
  expect(logs[0]).toContain(OLD_TOKEN_FILE);
  expect(logs[0]).not.toContain('sekret');
  put(NEW, { token: 'new', enrolledAt: T1 });
  for (const justEnrolled of [false, true]) {
    logs = [];
    expect(settle({ uid, justEnrolled })).toEqual({ record: { token: 'new', enrolledAt: T1 }, file: NEW });
    expect(fs.existsSync(OLD)).toBe(true);
    expect(logs).toHaveLength(1);
  }
});

test('whose file it is, is judged against the account this runs as', () => {
  put(OLD, { token: 'old' });
  const spy = vi.spyOn(process, 'getuid').mockReturnValue(process.getuid() + 1);
  try { expect(settle().file).toBe(OLD); } finally { spy.mockRestore(); }
  expect(fs.existsSync(OLD)).toBe(true);
});

test.skipIf(process.getuid() === 0)('an old file that cannot be read is not called empty', () => {
  put(OLD, { token: 'old' }); fs.chmodSync(OLD, 0o000);
  expect(settle()).toEqual({ record: null, file: NEW });
  expect(logs).toHaveLength(1);
  expect(logs[0]).toMatch(/cannot be read \(EACCES\)/);
});

// A client may start the server with a HOME of its own (a sandboxed app, a test
// harness). The token must not follow it there.
test('the home is the account\'s own, whatever $HOME says', () => {
  const before = process.env.HOME;
  try {
    for (const h of ['', 'relative', path.join(base, 'other')]) {
      process.env.HOME = h;
      expect(accountHome()).toBe(os.userInfo().homedir);
    }
    const spy = vi.spyOn(os, 'userInfo').mockImplementation(() => { throw new Error('no passwd entry'); });
    try {
      expect(accountHome()).toBe(path.join(base, 'other'));
      process.env.HOME = ''; expect(accountHome()).toBe(null);
    } finally { spy.mockRestore(); }
  } finally { process.env.HOME = before; }
});

test.each([null, '', 'relative/home'])('with no usable home (%s) nothing moves and nothing is written', (bad) => {
  expect(settle({ home: bad })).toEqual({ record: null, file: OLD });
  put(OLD, { token: 'sekret' });
  logs = [];
  expect(settle({ home: bad })).toEqual({ record: { token: 'sekret' }, file: OLD });
  expect(fs.existsSync(OLD)).toBe(true);
  expect(fs.existsSync('relative')).toBe(false);
  expect(logs).toHaveLength(1);
  expect(logs[0]).not.toContain('sekret');
  expect(() => tokenFilePath({ root, home: bad })).toThrow(/no home folder/);
});

test('justEnrolled: the new file wins even against a later date, and the old file goes', () => {
  put(OLD, { token: 'old', enrolledAt: '2099-01-01T00:00:00.000Z' });
  put(NEW, { token: 'new', enrolledAt: T1 });
  expect(settle({ justEnrolled: true }).record.token).toBe('new');
  expect(read(NEW).token).toBe('new');
  expect(fs.existsSync(OLD)).toBe(false);
});

// The eight processes below rarely hit the one bad instant, so it is made here:
// another process finishes the whole move right after this one's first read.
test('a move finished by another process between the two reads loses nothing', () => {
  put(OLD, { token: 'a', enrolledAt: T1 });
  const real = fs.readFileSync;
  let reads = 0;
  const spy = vi.spyOn(fs, 'readFileSync').mockImplementation((...args) => {
    const first = ++reads === 1;
    try { return real(...args); }
    finally { if (first) { put(NEW, { token: 'a', enrolledAt: T1 }); fs.unlinkSync(OLD); } }
  });
  let got;
  try { got = settle(); } finally { spy.mockRestore(); }
  expect(reads).toBe(2);
  expect(got).toEqual({ record: { token: 'a', enrolledAt: T1 }, file: NEW });
});

test('processes starting together all get the token', async () => {
  put(OLD, { token: 'a', enrolledAt: T1 });
  const mod = new URL('../src/mcp/tokenFile.js', import.meta.url).href;
  // All eight wait for the same instant, or start-up time would space them out.
  const at = Date.now() + 1500;
  const code = `import(${JSON.stringify(mod)}).then((m) => { while (Date.now() < ${at}); const r = m.settleTokenFile(${JSON.stringify({ root, home })}); process.stdout.write(String(r.record?.token)); })`;
  const runs = Array.from({ length: 8 }, () => new Promise((resolve, reject) => {
    execFile(process.execPath, ['-e', code], (err, stdout, stderr) => (err ? reject(new Error(stderr)) : resolve(stdout)));
  }));
  expect(await Promise.all(runs)).toEqual(Array(8).fill('a'));
  expect(read(NEW).token).toBe('a');
  expect(fs.existsSync(OLD)).toBe(false);
  expect(fs.readdirSync(path.dirname(NEW))).toEqual(['mcp-token.json']);
}, 15000);
