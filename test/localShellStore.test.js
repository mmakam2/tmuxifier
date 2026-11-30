import { test, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLocalShellStore, initialShell } from '../src/server/localShellStore.js';

let dir, file, store;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmuxifier-lshell-'));
  file = path.join(dir, 'local-shell.json');
  store = createLocalShellStore({ dataDir: dir });
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('an absent file reads null', () => {
  expect(store.read()).toBeNull();
});

test('write then read round-trips, and the file is 0o600 {"shell": ...}', () => {
  store.write('omz');
  expect(store.read()).toBe('omz');
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ shell: 'omz' });
});

test('each of the three values is accepted, a later write replaces an earlier one', () => {
  for (const s of ['none', 'omz', 'omb']) {
    store.write(s);
    expect(store.read()).toBe(s);
  }
});

test('a value outside the three is refused on write and nothing is stored', () => {
  expect(() => store.write('fish')).toThrow('invalid shell');
  expect(() => store.write(undefined)).toThrow('invalid shell');
  expect(() => store.write('')).toThrow('invalid shell');
  expect(fs.existsSync(file)).toBe(false);
  store.write('omb');
  expect(() => store.write('fish')).toThrow('invalid shell');
  expect(store.read()).toBe('omb');
});

test('a stored value outside the three is ignored on read, never rewritten', () => {
  const text = JSON.stringify({ shell: 'fish' });
  fs.writeFileSync(file, text);
  expect(store.read()).toBeNull();
  expect(fs.readFileSync(file, 'utf8')).toBe(text);
});

test('a file of the wrong shape reads null', () => {
  fs.writeFileSync(file, JSON.stringify({ other: 'omz' }));
  expect(store.read()).toBeNull();
});

test('a corrupt file reads null and is quarantined, not read as a choice', () => {
  const err = vi.spyOn(console, 'error').mockImplementation(() => {});
  fs.writeFileSync(file, '{nope');
  expect(store.read()).toBeNull();
  expect(fs.existsSync(file)).toBe(false);
  expect(fs.readdirSync(dir).some((f) => f.startsWith('local-shell.json.corrupt-'))).toBe(true);
  expect(err).toHaveBeenCalledTimes(1);
  expect(String(err.mock.calls[0][0])).toContain('local-shell.json');
});

test('initialShell: an upgraded install keeps the choice still in config.json', () => {
  expect(initialShell(store, 'omz')).toBe('omz');
});

test('initialShell: the store wins over config.json once a choice was written', () => {
  store.write('omb');
  expect(initialShell(store, 'omz')).toBe('omb');
});

test('initialShell: a stored "none" is a choice and beats a configured framework', () => {
  store.write('none');
  expect(initialShell(store, 'omz')).toBe('none');
});

test('initialShell: with nothing stored and the default configured, it is the default', () => {
  expect(initialShell(store, 'none')).toBe('none');
});
