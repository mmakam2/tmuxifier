import { test, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { seedKnownHosts } from '../src/server/knownHostsSeed.js';

const made = [];
afterEach(() => { for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

const LINES = [
  'box1.example.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA1111111111111111111111111111111111111111111',
  '[192.168.1.10]:2222 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA2222222222222222222222222222222222222222222',
  '|1|aGFzaGVk|c2FsdGVk= ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA3333333333333333333333333333333333333333333',
].join('\n') + '\n';

// A service user's home with (optionally) a known_hosts, and a data directory beside it.
function world({ source = LINES } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kh-seed-'));
  made.push(root);
  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
  const src = path.join(home, '.ssh', 'known_hosts');
  if (source !== null) fs.writeFileSync(src, source, { mode: 0o644 });
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir);
  return { root, home, src, dataDir, file: path.join(dataDir, 'known_hosts') };
}

test('no file configured (direct mode): nothing happens', () => {
  const w = world();
  for (const file of [undefined, null, '']) expect(seedKnownHosts({ file, home: w.home })).toBe('none');
  expect(fs.readdirSync(w.dataDir)).toEqual([]);
});

test('the first start copies the service user\'s known_hosts, 0600, and leaves the source alone', () => {
  const w = world();
  expect(seedKnownHosts({ file: w.file, home: w.home })).toBe('copied');
  expect(fs.readFileSync(w.file, 'utf8')).toBe(LINES);
  expect(fs.statSync(w.file).mode & 0o777).toBe(0o600);
  expect(fs.readFileSync(w.src, 'utf8')).toBe(LINES);
  expect(fs.statSync(w.src).mode & 0o777).toBe(0o644);
  expect(fs.readdirSync(w.dataDir)).toEqual(['known_hosts']);
});

test('a file that is already there is never overwritten, even an empty one, and the source is not read', () => {
  for (const existing of ['', 'kept.example.com ssh-ed25519 AAAA\n']) {
    const w = world();
    fs.writeFileSync(w.file, existing, { mode: 0o600 });
    // An unreadable source proves it is not consulted.
    fs.rmSync(w.src);
    fs.mkdirSync(w.src);
    expect(seedKnownHosts({ file: w.file, home: w.home })).toBe('exists');
    expect(fs.readFileSync(w.file, 'utf8')).toBe(existing);
  }
});

test('a dangling symlink at the file counts as there: it is the operator\'s, nothing is written through it', () => {
  const w = world();
  fs.symlinkSync(path.join(w.root, 'nowhere'), w.file);
  expect(seedKnownHosts({ file: w.file, home: w.home })).toBe('exists');
  expect(fs.existsSync(path.join(w.root, 'nowhere'))).toBe(false);
});

test('a new install with no known_hosts at all: nothing is created (ssh makes the file)', () => {
  const w = world({ source: null });
  expect(seedKnownHosts({ file: w.file, home: w.home })).toBe('absent');
  expect(fs.readdirSync(w.dataDir)).toEqual([]);
  // No ~/.ssh either.
  fs.rmSync(path.join(w.home, '.ssh'), { recursive: true });
  expect(seedKnownHosts({ file: w.file, home: w.home })).toBe('absent');
});

test('a missing data directory is created 0700 for the copy', () => {
  const w = world();
  fs.rmdirSync(w.dataDir);
  expect(seedKnownHosts({ file: w.file, home: w.home })).toBe('copied');
  expect(fs.statSync(w.dataDir).mode & 0o777).toBe(0o700);
  expect(fs.readFileSync(w.file, 'utf8')).toBe(LINES);
});

test('a source that cannot be read stops with one line naming both paths, and leaves nothing behind', () => {
  const w = world({ source: null });
  fs.mkdirSync(w.src); // a directory where the file should be
  let message = '';
  try { seedKnownHosts({ file: w.file, home: w.home }); } catch (e) { message = e.message; }
  expect(message).toContain(w.src);
  expect(message).toContain(w.file);
  expect(message).not.toContain('\n');
  expect(message).toMatch(/^could not copy /);
  expect(message).toMatch(/Copy it by hand, or create an empty /);
  expect(fs.readdirSync(w.dataDir)).toEqual([]);
});

test('a copy that cannot be written stops the same way and leaves no temp file', () => {
  if (process.getuid && process.getuid() === 0) return; // root writes through a 0500 directory
  const w = world();
  fs.chmodSync(w.dataDir, 0o500);
  try {
    expect(() => seedKnownHosts({ file: w.file, home: w.home })).toThrow(/^could not copy /);
    expect(fs.readdirSync(w.dataDir)).toEqual([]);
  } finally {
    fs.chmodSync(w.dataDir, 0o700);
  }
});

test('a leftover temp file from a killed start, whatever its pid was, does not block the next one and is gone after it', () => {
  const w = world();
  fs.writeFileSync(`${w.file}.tmp`, 'half', { mode: 0o600 });
  expect(seedKnownHosts({ file: w.file, home: w.home })).toBe('copied');
  expect(fs.readFileSync(w.file, 'utf8')).toBe(LINES);
  expect(fs.readdirSync(w.dataDir)).toEqual(['known_hosts']);
});
