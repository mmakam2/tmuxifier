import { test, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, statSync, readdirSync, chmodSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { createSessionStore, SESSION_TOKEN_RE, MAX_SESSIONS } from '../src/server/sessionStore.js';

const WEEK = 7 * 24 * 3600 * 1000;
let dir;
let t;
const now = () => t;
const file = () => path.join(dir, 'sessions.json');
const hex = (i) => createHash('sha256').update(`seed-${i}`).digest('hex');

beforeEach(() => { dir = mkdtempSync(path.join(os.tmpdir(), 'tmuxifier-sess-')); t = 1_800_000_000_000; });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

test('create returns a 43-character token and find answers its record', () => {
  const s = createSessionStore({ dataDir: dir, now });
  const token = s.create({ via: 'passkey' });
  expect(token).toMatch(SESSION_TOKEN_RE);
  const rec = s.find(token);
  expect(rec).toEqual({ digest: createHash('sha256').update(token).digest('hex'), created: t, expires: t + WEEK, via: 'passkey' });
  expect(s.alive(rec.digest)).toBe(true);
});

test('the file holds the digest and never the token', () => {
  const s = createSessionStore({ dataDir: dir, now });
  const token = s.create({ via: 'password' });
  const text = readFileSync(file(), 'utf8');
  expect(text).not.toContain(token);
  expect(JSON.parse(text)).toEqual({ version: 1, sessions: [s.find(token)] });
  expect(statSync(file()).mode & 0o777).toBe(0o600);
});

test('a session survives a new store on the same directory', () => {
  const token = createSessionStore({ dataDir: dir, now }).create({ via: 'oidc' });
  expect(createSessionStore({ dataDir: dir, now }).find(token)?.via).toBe('oidc');
});

test('a session ends at 7 days, to the millisecond', () => {
  const s = createSessionStore({ dataDir: dir, now });
  const token = s.create({ via: 'password' });
  const { digest } = s.find(token);
  t += WEEK - 1;
  expect(s.find(token)).not.toBeNull();
  t += 1;
  expect(s.find(token)).toBeNull();
  expect(s.alive(digest)).toBe(false);
});

test('revoke ends one session and answers its digest; revokeAll ends the rest', () => {
  const s = createSessionStore({ dataDir: dir, now });
  const a = s.create({ via: 'password' }); const b = s.create({ via: 'password' }); const c = s.create({ via: 'password' });
  const da = s.find(a).digest; const db = s.find(b).digest; const dc = s.find(c).digest;
  expect(s.revoke(a)).toEqual([da]);
  expect(s.revoke(a)).toEqual([]);
  expect(s.find(a)).toBeNull();
  expect(s.find(b)).not.toBeNull();
  expect(s.revokeAll().sort()).toEqual([db, dc].sort());
  expect(s.size()).toBe(0);
  expect(createSessionStore({ dataDir: dir, now }).size()).toBe(0);
});

test('a revoked session stays revoked for a new store on the same directory', () => {
  const s = createSessionStore({ dataDir: dir, now });
  const a = s.create({ via: 'password' }); const b = s.create({ via: 'password' });
  s.revoke(a);
  const again = createSessionStore({ dataDir: dir, now });
  expect(again.find(a)).toBeNull();
  expect(again.find(b)).not.toBeNull();
});

test.each(['', 'x', 'a'.repeat(42), 'a'.repeat(44), `${'a'.repeat(42)}+`, `${'a'.repeat(42)}/`, 'a'.repeat(10_000), null, undefined, 42, {}])(
  'find(%j) is null and does not throw', (bad) => {
    const s = createSessionStore({ dataDir: dir, now });
    s.create({ via: 'password' });
    expect(s.find(bad)).toBeNull();
    expect(s.revoke(bad)).toEqual([]);
  });

test('a well-formed token the store never issued is null', () => {
  const s = createSessionStore({ dataDir: dir, now });
  s.create({ via: 'password' });
  expect(s.find(randomBytes(32).toString('base64url'))).toBeNull();
});

test('the 65th session evicts the oldest and reports its digest once', () => {
  const s = createSessionStore({ dataDir: dir, now });
  const first = s.create({ via: 'password' });
  const d = s.find(first).digest;
  for (let i = 0; i < 63; i++) { t += 1; s.create({ via: 'password' }); }
  expect(s.size()).toBe(MAX_SESSIONS);
  expect(s.takeEvicted()).toEqual([]);
  t += 1;
  s.create({ via: 'password' });
  expect(s.size()).toBe(64);
  expect(s.find(first)).toBeNull();
  expect(s.takeEvicted()).toEqual([d]);
  expect(s.takeEvicted()).toEqual([]);
  expect(JSON.parse(readFileSync(file(), 'utf8')).sessions).toHaveLength(64);
});

test('expired records are dropped at load and on create', () => {
  const s = createSessionStore({ dataDir: dir, now });
  s.create({ via: 'password' }); s.create({ via: 'password' });
  t += WEEK;
  expect(createSessionStore({ dataDir: dir, now }).size()).toBe(0);
  // The first store still holds them in its map until something looks: a create prunes.
  const fresh = s.create({ via: 'passkey' });
  expect(s.size()).toBe(1);
  expect(JSON.parse(readFileSync(file(), 'utf8')).sessions).toEqual([s.find(fresh)]);
  // An expired session is not an eviction: nothing to report.
  expect(s.takeEvicted()).toEqual([]);
});

test('two creates in the same millisecond give two live tokens, both on disk', () => {
  const s = createSessionStore({ dataDir: dir, now });
  const a = s.create({ via: 'password' }); const b = s.create({ via: 'password' });
  expect(a).not.toBe(b);
  const again = createSessionStore({ dataDir: dir, now });
  expect(again.find(a)).not.toBeNull();
  expect(again.find(b)).not.toBeNull();
});

test('a damaged file loads what is sound and drops the rest', () => {
  const good = { digest: 'a'.repeat(64), created: t, expires: t + 1000, via: 'password' };
  for (const sessions of [
    [good, { created: t, expires: t + 1000, via: 'password' }],
    [good, { ...good, digest: 'A'.repeat(64) }],
    [good, { ...good, digest: 'zz' }],
    [good, { ...good, digest: 'b'.repeat(64), expires: 'soon' }],
    [good, { ...good, digest: 'b'.repeat(64), created: null }],
    [good, { ...good, digest: 'c'.repeat(64), via: 'root' }],
    [good, null, 7, 'x', []],
    [good, good],
  ]) {
    writeFileSync(file(), JSON.stringify({ version: 1, sessions }));
    const s = createSessionStore({ dataDir: dir, now });
    expect(s.size()).toBe(1);
    expect(s.alive(good.digest)).toBe(true);
  }
  for (const body of ['{"version":1,"sessions":"no"}', '[]', 'not json', '"text"', 'null']) {
    writeFileSync(file(), body);
    const lines = [];
    expect(createSessionStore({ dataDir: dir, now, log: (m) => lines.push(m) }).size()).toBe(0);
    expect(lines).toHaveLength(1); // moved aside and said so, as jsonFile.js does
  }
  writeFileSync(file(), '{}');
  expect(createSessionStore({ dataDir: dir, now }).size()).toBe(0);
});

test('10,000 records on disk load as the newest 64', () => {
  const sessions = [];
  for (let i = 0; i < 10_000; i++) sessions.push({ digest: hex(i), created: t + i, expires: t + WEEK + i, via: 'password' });
  writeFileSync(file(), JSON.stringify({ version: 1, sessions }));
  t += 10_000;
  const s = createSessionStore({ dataDir: dir, now });
  expect(s.size()).toBe(64);
  expect(s.alive(hex(9_999))).toBe(true);
  expect(s.alive(hex(9_936))).toBe(true);
  expect(s.alive(hex(9_935))).toBe(false);
  expect(s.alive(hex(0))).toBe(false);
  // Dropped at load, before any socket could belong to them: not an eviction to report.
  expect(s.takeEvicted()).toEqual([]);
});

test('a write that fails keeps the session in memory and logs once', () => {
  writeFileSync(path.join(dir, 'blocker'), 'x'); // a FILE where the data dir's parent should be
  const lines = [];
  const s = createSessionStore({ dataDir: path.join(dir, 'blocker', 'sub'), now, log: (m) => lines.push(m) });
  const token = s.create({ via: 'password' });
  expect(s.find(token)).not.toBeNull();
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatch(/sessions\.json/);
});

test('with no dataDir nothing is written and sessions still work', () => {
  const before = readdirSync(process.cwd()).includes('sessions.json');
  const s = createSessionStore({ now });
  const token = s.create({ via: 'password' });
  expect(s.find(token)).not.toBeNull();
  expect(s.revoke(token)).toHaveLength(1);
  expect(readdirSync(process.cwd()).includes('sessions.json')).toBe(before);
});

test.each(['root', '', undefined, null, 'PASSWORD'])('create refuses via %j', (via) => {
  const s = createSessionStore({ now });
  expect(() => s.create({ via })).toThrow(TypeError);
  expect(s.size()).toBe(0);
});

// --- a sign-out that could not be saved (final review) ----------------------
// Memory is the authority while the server runs, but the file is what a restart
// reads: a sign-out the file never got would be undone by the next restart.

const readOnly = (fn) => { chmodSync(dir, 0o500); try { return fn(); } finally { chmodSync(dir, 0o700); } };

test('a sign-out that could not be saved says so, in its own words, once', () => {
  const lines = [];
  const s = createSessionStore({ dataDir: dir, now, log: (m) => lines.push(m) });
  const a = s.create({ via: 'password' }); const b = s.create({ via: 'oidc' });
  readOnly(() => {
    expect(s.revoke(a)).toHaveLength(1);
    expect(s.revokeAll()).toHaveLength(1);
  });
  expect(s.find(a)).toBeNull(); expect(s.find(b)).toBeNull(); // ended, for as long as this server runs
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatch(/sign-out/);
  expect(lines[0]).toMatch(/restart/);
  expect(lines[0]).not.toContain(a);
});

test('a sign-out that could not be saved is saved by a later lookup, no sooner than 5 s after the failure', () => {
  const lines = [];
  const s = createSessionStore({ dataDir: dir, now, log: (m) => lines.push(m) });
  const a = s.create({ via: 'password' }); const b = s.create({ via: 'oidc' });
  readOnly(() => { s.revoke(a); });
  const onDisk = () => JSON.parse(readFileSync(file(), 'utf8')).sessions.length;
  expect(onDisk()).toBe(2);
  t += 4999; s.find(b);
  expect(onDisk()).toBe(2); // not on every request
  t += 1; s.find(b);
  expect(onDisk()).toBe(1);
  // The restart the reviewer ran: the signed-out token stays out.
  const again = createSessionStore({ dataDir: dir, now });
  expect(again.find(a)).toBeNull();
  expect(again.find(b)).not.toBeNull();
  expect(lines).toHaveLength(2);
  expect(lines[1]).toMatch(/written again/);
});

test('a retry that fails again says nothing more, and flush tries at once', () => {
  const lines = [];
  const s = createSessionStore({ dataDir: dir, now, log: (m) => lines.push(m) });
  const a = s.create({ via: 'password' });
  readOnly(() => {
    s.revoke(a);
    t += 60_000; s.find(a); s.alive('x'.repeat(64)); s.flush();
  });
  expect(lines).toHaveLength(1);
  expect(JSON.parse(readFileSync(file(), 'utf8')).sessions).toHaveLength(1);
  s.flush(); // what the server calls as it shuts down
  expect(JSON.parse(readFileSync(file(), 'utf8')).sessions).toHaveLength(0);
  expect(createSessionStore({ dataDir: dir, now }).find(a)).toBeNull();
});

test('flush with nothing unsaved, or with no data dir, writes nothing and never throws', () => {
  const s = createSessionStore({ dataDir: dir, now });
  s.flush();
  expect(readdirSync(dir)).toEqual([]);
  expect(() => createSessionStore({ now }).flush()).not.toThrow();
});

test('a session file that cannot be read is an empty list and one line', () => {
  mkdirSync(file()); // a directory where the file should be: EISDIR
  const lines = [];
  const s = createSessionStore({ dataDir: dir, now, log: (m) => lines.push(m) });
  expect(s.size()).toBe(0);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatch(/cannot be read/);
});
