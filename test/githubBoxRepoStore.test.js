import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGithubBoxRepoStore } from '../src/server/githubBoxRepoStore.js';

let dir, log, s;
const file = () => path.join(dir, 'github-box-repos.json');
const stored = () => JSON.parse(fs.readFileSync(file(), 'utf8'));
const fresh = () => createGithubBoxRepoStore({ dataDir: dir, log });
const repo = (extra = {}) => ({ repoId: 1, accountId: 'acc-1', level: 'read', fullName: 'you/billing-api', ...extra });
const absent = { repos: [], sshRewrite: true, cleanup: false };

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'github-repos-'));
  log = vi.fn();
  s = fresh();
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('githubBoxRepoStore', () => {
  test('a box with no entry reads as an empty list, and reading writes no file', async () => {
    expect(await s.get('a')).toEqual(absent);
    expect(await s.all()).toEqual({});
    expect(fs.existsSync(file())).toBe(false);
  });

  test('set round-trips the normalized list, and a new store reads it back', async () => {
    const want = {
      repos: [repo(), repo({ repoId: 2, level: 'write', fullName: 'your-org/shared-protos' })],
      sshRewrite: false,
      cleanup: false,
    };
    const out = await s.set('a', { repos: want.repos.map((r) => ({ ...r, junk: 1 })), sshRewrite: false, junk: 2 });
    expect(out).toEqual(want);
    expect(await s.get('a')).toEqual(want);
    expect((await s.all()).a).toEqual(want);
    expect(await fresh().get('a')).toEqual(want);
    expect(stored()).toEqual({ version: 1, boxes: { a: want } });
    expect(log).not.toHaveBeenCalled();
  });

  test('the file is written 0600', async () => {
    await s.set('a', { repos: [repo()] });
    expect(fs.statSync(file()).mode & 0o777).toBe(0o600);
  });

  test('returned records are copies', async () => {
    const out = await s.set('a', { repos: [repo()] });
    out.repos[0].level = 'write';
    out.repos.push(repo({ repoId: 9 }));
    const got = await s.get('a');
    got.repos[0].fullName = 'you/changed';
    got.cleanup = true;
    const all = await s.all();
    all.a.repos.length = 0;
    delete all.a;
    expect(await s.get('a')).toEqual({ repos: [repo()], sshRewrite: true, cleanup: false });
    (await s.get('nope')).repos.push(repo());
    expect(await s.get('nope')).toEqual(absent);
  });

  test('a refused list throws and leaves file and memory unchanged', async () => {
    await s.set('a', { repos: [repo()] });
    const before = fs.readFileSync(file(), 'utf8');
    await expect(s.set('a', { repos: [repo(), repo()] })).rejects.toThrow('repo listed twice');
    await expect(s.set('a', { repos: [repo({ level: 'admin' })] })).rejects.toThrow('level must be read or write');
    await expect(s.set('b', { repos: [], sshRewrite: 'yes' })).rejects.toThrow('sshRewrite must be true or false');
    await expect(s.set('b', null)).rejects.toThrow('repos must be a list');
    expect(fs.readFileSync(file(), 'utf8')).toBe(before);
    expect((await s.get('a')).repos).toEqual([repo()]);
    expect(await s.get('b')).toEqual(absent);
    await s.set('b', { repos: [repo()] }); // the chain is still usable
    expect((await s.get('b')).repos).toHaveLength(1);
  });

  test('a box id must be a non-empty string of at most 128 characters', async () => {
    for (const id of ['', 'x'.repeat(129), undefined, null, 7, {}]) {
      await expect(s.set(id, { repos: [repo()] })).rejects.toThrow('invalid box id');
    }
    expect(fs.existsSync(file())).toBe(false);
    expect(await s.all()).toEqual({});
    await s.set('x'.repeat(128), { repos: [repo()] });
    expect((await s.get('x'.repeat(128))).repos).toHaveLength(1);
  });

  test('emptying a list keeps the entry with cleanup, across a reload, until cleaned', async () => {
    const want = { repos: [], sshRewrite: false, cleanup: true };
    await s.set('a', { repos: [repo()] });
    expect(await s.set('a', { repos: [], sshRewrite: false })).toEqual(want);
    expect(await s.get('a')).toEqual(want);
    const s2 = fresh();
    expect(await s2.get('a')).toEqual(want);
    expect(await s2.all()).toEqual({ a: want });
    expect(await s2.set('a', { repos: [], sshRewrite: false })).toEqual(want); // emptied again
    expect(await s2.cleaned('a')).toBeUndefined();
    expect(await s2.get('a')).toEqual(absent);
    expect(stored().boxes).toEqual({});
    expect(await fresh().all()).toEqual({});
    expect(log).not.toHaveBeenCalled();
  });

  test('a list with repos clears cleanup', async () => {
    await s.set('a', { repos: [repo()] });
    await s.set('a', { repos: [] });
    expect((await s.set('a', { repos: [repo()] })).cleanup).toBe(false);
    expect(stored().boxes.a.cleanup).toBe(false);
  });

  test('an empty list on a box with no entry stores nothing', async () => {
    expect(await s.set('a', { repos: [], sshRewrite: false })).toEqual({ repos: [], sshRewrite: false, cleanup: false });
    expect(fs.existsSync(file())).toBe(false);
    expect(await s.all()).toEqual({});
    expect(await s.get('a')).toEqual(absent);
  });

  test('cleaned changes nothing on a box with repos or with no entry', async () => {
    await s.cleaned('a');
    expect(fs.existsSync(file())).toBe(false);
    await s.set('a', { repos: [repo()] });
    const before = fs.readFileSync(file(), 'utf8');
    await s.cleaned('a');
    await s.cleaned('b');
    expect(fs.readFileSync(file(), 'utf8')).toBe(before);
    expect((await s.get('a')).repos).toEqual([repo()]);
  });

  test('a cleanup key given to set is ignored', async () => {
    expect((await s.set('a', { repos: [repo()], cleanup: true })).cleanup).toBe(false);
    expect((await s.set('b', { repos: [], cleanup: true })).cleanup).toBe(false);
    expect(Object.keys(await s.all())).toEqual(['a']);
    expect((await s.set('a', { repos: [], cleanup: false })).cleanup).toBe(true);
  });

  test('removeBox drops the entry, from memory and from the file', async () => {
    await s.set('a', { repos: [repo()] });
    await s.set('b', { repos: [repo()] });
    await s.set('b', { repos: [] }); // a pending cleanup goes with the box too
    await s.removeBox('a');
    await s.removeBox('b');
    await s.removeBox('never-existed');
    expect(await s.all()).toEqual({});
    expect(stored().boxes).toEqual({});
  });

  test('a hand-edited bad entry reads as absent and is logged', async () => {
    const good = { repos: [repo()], sshRewrite: true, cleanup: false };
    fs.writeFileSync(file(), JSON.stringify({
      version: 1,
      boxes: {
        name: { repos: [repo({ fullName: 'you/..' })] },
        nul: null,
        emptyNoFlag: { repos: [], sshRewrite: true },
        emptyFalse: { repos: [], cleanup: false },
        textFlag: { repos: [], cleanup: 'true' },
        flagWithRepos: { repos: [repo()], cleanup: true },
        numberFlag: { repos: [repo()], cleanup: 0 },
        ['x'.repeat(129)]: good,
        good,
        pending: { repos: [], sshRewrite: true, cleanup: true },
        noFlag: { repos: [repo()] },
      },
    }));
    expect(await s.get('name')).toEqual(absent);
    expect(Object.keys(await s.all())).toEqual(['good', 'pending', 'noFlag']);
    expect(await s.get('emptyNoFlag')).toEqual(absent);
    expect(await s.get('noFlag')).toEqual(good);
    const prefix = '[tmuxifier] github repos: dropped the stored list of box';
    expect(log.mock.calls.map((c) => c.join(' '))).toEqual([
      `${prefix} "name": invalid repo name`,
      `${prefix} "nul": repos must be a list`,
      `${prefix} "emptyNoFlag": invalid cleanup flag`,
      `${prefix} "emptyFalse": invalid cleanup flag`,
      `${prefix} "textFlag": invalid cleanup flag`,
      `${prefix} "flagWithRepos": invalid cleanup flag`,
      `${prefix} "numberFlag": invalid cleanup flag`,
      `${prefix} "${'x'.repeat(129)}": invalid box id`,
    ]);
  });

  test('box ids __proto__ and constructor are ordinary keys', async () => {
    await s.set('__proto__', { repos: [repo()] });
    expect((await s.get('__proto__')).repos).toEqual([repo()]);
    expect(await s.get('constructor')).toEqual(absent);
    const s2 = fresh();
    expect((await s2.get('__proto__')).repos).toEqual([repo()]);
    expect(await s2.get('toString')).toEqual(absent);
    expect(Object.keys(await s2.all())).toEqual(['__proto__']);
    expect(Object.prototype.repos).toBeUndefined();
    await s2.removeBox('__proto__');
    expect(await s2.all()).toEqual({});
  });

  test('overlapping writes all land', async () => {
    const ids = Array.from({ length: 12 }, (_, i) => `b${i}`);
    await Promise.all(ids.map((id) => s.set(id, { repos: [repo()] })));
    expect(Object.keys(await fresh().all()).sort()).toEqual([...ids].sort());
  });

  test('a failed write rejects, is not adopted, and leaves the chain usable', async () => {
    await s.set('a', { repos: [repo()] });
    fs.rmSync(dir, { recursive: true, force: true });
    fs.writeFileSync(dir, 'a file where the data directory should be');
    try {
      await expect(s.set('a', { repos: [] })).rejects.toThrow();
      await expect(s.removeBox('a')).rejects.toThrow();
      expect(await s.get('a')).toEqual({ repos: [repo()], sshRewrite: true, cleanup: false });
    } finally {
      fs.rmSync(dir, { force: true });
      fs.mkdirSync(dir);
    }
    await s.set('b', { repos: [repo()] });
    expect(Object.keys(stored().boxes).sort()).toEqual(['a', 'b']);
  });

  test('a corrupt file is quarantined, reported through log, and reads as empty', async () => {
    fs.writeFileSync(file(), '{ not json');
    expect(await s.get('a')).toEqual(absent);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toContain('moved it aside');
    expect(fs.readdirSync(dir).some((f) => f.startsWith('github-box-repos.json.corrupt-'))).toBe(true);
  });
});
