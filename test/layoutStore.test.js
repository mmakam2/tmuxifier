import { test, expect, beforeEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createLayoutStore, normalizeStage, publicLayout, isStamp, MAX_LAYOUTS } from '../src/server/layoutStore.js';

const THREE = '21be,200x50,0,0{100x50,0,0,0,99x50,101,0[99x25,101,0,1,99x24,101,26,2]}';
const pane = (over = {}) => ({ box: 'b1', boxName: 'web01', session: 'api', window: { index: 2, name: 'logs' }, splits: { panes: 3, layout: THREE }, ...over });
const one = (name, over = {}) => ({ name, root: 'p1', focused: 'p1', panes: { p1: pane(over) } });
let dir, store;
beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tmuxifier-layouts-')); store = createLayoutStore({ dataDir: dir }); });

test('an absent file reads as an empty list', async () => { expect(await store.listLayouts()).toEqual([]); });

test('a layout round-trips through the file, which is written 0o600', async () => {
  const rec = await store.addLayout(one('Morning'));
  expect(rec.id).toMatch(/^ly-/);
  expect(rec.panes.p1).toEqual(pane());
  expect(await createLayoutStore({ dataDir: dir }).listLayouts()).toEqual([rec]);
  expect((await fs.stat(path.join(dir, 'layouts.json'))).mode & 0o777).toBe(0o600);
});

test('names are trimmed, capped at 48, free of control characters and unique with case ignored', async () => {
  await store.addLayout(one('  Morning '));
  expect((await store.listLayouts())[0].name).toBe('Morning');
  await expect(store.precheck({ name: 'morning', adding: true })).rejects.toMatchObject({ status: 409, message: 'a layout named "morning" already exists' });
  await expect(store.precheck({ name: ' MORNING  ', adding: true })).rejects.toMatchObject({ status: 409 });
  await expect(store.precheck({ name: '   ', adding: true })).rejects.toMatchObject({ status: 400, message: 'layout name is required' });
  await expect(store.precheck({ name: 'a'.repeat(49), adding: true })).rejects.toMatchObject({ status: 400, message: 'layout name must be at most 48 characters' });
  for (const bad of ['two\nlines', 'bell\u0007', 'flip\u202e']) {
    await expect(store.precheck({ name: bad, adding: true })).rejects.toMatchObject({ status: 400, message: 'layout name has characters that cannot be used' });
  }
});

test('a rename may keep its own name, and the cap is 50', async () => {
  const rec = await store.addLayout(one('Morning'));
  expect(await store.precheck({ name: 'MORNING', exceptId: rec.id })).toBe('MORNING');
  for (let i = 1; i < MAX_LAYOUTS; i++) await store.addLayout(one(`L${i}`));
  await expect(store.precheck({ name: 'one more', adding: true })).rejects.toMatchObject({ status: 409, message: 'at most 50 layouts' });
  await expect(store.addLayout(one('one more'))).rejects.toMatchObject({ status: 409 });
});

test('update renames, replaces the stage, or both; an unknown id is 404; remove is silent', async () => {
  const rec = await store.addLayout(one('Morning'));
  const renamed = await store.updateLayout(rec.id, { name: 'Evening' });
  expect(renamed.name).toBe('Evening');
  expect(renamed.panes).toEqual(rec.panes);
  const replaced = await store.updateLayout(rec.id, { stage: { root: 'p1', focused: 'p1', panes: { p1: pane({ session: 'web', window: null }) } } });
  expect(replaced.panes.p1).toMatchObject({ session: 'web', window: null, splits: null });
  await expect(store.updateLayout('ly-nope', { name: 'x' })).rejects.toMatchObject({ status: 404, message: 'layout not found' });
  await store.removeLayout('ly-nope');
  await store.removeLayout(rec.id);
  expect(await store.listLayouts()).toEqual([]);
});

// A create compares the stamp a browser holds with the record's, so a stamp is one exact string:
// what `toISOString` wrote, which reads back to itself. Anything else that Date.parse takes is not.
test('a stamp is an ISO string that reads back to itself, and a record whose stamp is not is left out', async () => {
  const now = new Date().toISOString();
  expect(isStamp(now)).toBe(true);
  expect(isStamp(new Date(0).toISOString())).toBe(true);
  for (const bad of ['2026-12-19', '2026-12-19T10:00:00Z', '2026-12-19T10:00:00.000+00:00', 'Sat, 19 Dec 2026 10:00:00 GMT', ` ${now}`, `${now}x`, '', 'not a date', 0, null, undefined, [now]]) {
    expect(isStamp(bad), String(bad)).toBe(false);
  }
  const rec = await store.addLayout(one('Morning'));
  const file = path.join(dir, 'layouts.json');
  const raw = JSON.parse(await fs.readFile(file, 'utf8'));
  raw.layouts.push({ ...raw.layouts[0], id: 'ly-day', name: 'Day', updatedAt: '2026-12-19' });
  raw.layouts.push({ ...raw.layouts[0], id: 'ly-made', name: 'Made', createdAt: 'Sat, 19 Dec 2026 10:00:00 GMT' });
  await fs.writeFile(file, JSON.stringify(raw));
  expect((await createLayoutStore({ dataDir: dir }).listLayouts()).map((l) => l.id)).toEqual([rec.id]);
});

// An update that would change nothing answers the record as it is: no write, so no new `updatedAt`
// (a browser holding the stamp keeps a working key). The record the store refuses, below, stays in
// the file until a write, so the file's text shows whether one happened.
test('an update that changes nothing writes nothing and keeps the stamp; a change in case is a rename', async () => {
  const rec = await store.addLayout(one('Morning'));
  const file = path.join(dir, 'layouts.json');
  const raw = JSON.parse(await fs.readFile(file, 'utf8'));
  raw.layouts.push({ id: 'ly-bad', name: 'Bad', root: 'web01#1', focused: 'p1', panes: {} });
  await fs.writeFile(file, JSON.stringify(raw));
  const before = await fs.readFile(file, 'utf8');
  for (const patch of [{}, undefined, { name: 'Morning' }, { name: '  Morning ' }, { name: undefined, stage: undefined }]) {
    expect(await store.updateLayout(rec.id, patch), JSON.stringify(patch)).toEqual(rec);
    expect(await fs.readFile(file, 'utf8')).toBe(before);
  }
  await expect(store.updateLayout('ly-nope', {})).rejects.toMatchObject({ status: 404, message: 'layout not found' });
  const recased = await store.updateLayout(rec.id, { name: 'morning' });
  expect(recased).toMatchObject({ id: rec.id, name: 'morning', panes: rec.panes });
  // Written: the next write drops the record the store refuses from the file.
  expect(JSON.parse(await fs.readFile(file, 'utf8')).layouts.map((l) => l.id)).toEqual([rec.id]);
});

test('the list is in name order with case ignored', async () => {
  for (const n of ['deploy', 'Agents', 'morning']) await store.addLayout(one(n));
  expect((await store.listLayouts()).map((l) => l.name)).toEqual(['Agents', 'deploy', 'morning']);
});

test('a bad arrangement on disk reads as no splits; a record that is not a layout is left out', async () => {
  const rec = await store.addLayout(one('Morning'));
  const file = path.join(dir, 'layouts.json');
  const raw = JSON.parse(await fs.readFile(file, 'utf8'));
  raw.layouts[0].panes.p1.splits.layout = "x';touch /tmp/x;'";
  raw.layouts.push({ id: 'ly-bad', name: 'Bad', root: 'web01#1', focused: 'p1', panes: {} });
  await fs.writeFile(file, JSON.stringify(raw));
  const list = await createLayoutStore({ dataDir: dir }).listLayouts();
  expect(list.map((l) => l.id)).toEqual([rec.id]);
  expect(list[0].panes.p1.splits).toBeNull();
});

test('normalizeStage wants one pane entry per leaf, a safe session and a plain box id', () => {
  const ok = { root: { orientation: 'row', children: ['p1', 'p2'], ratios: [0.5, 0.5] }, focused: 'p9', panes: { p1: { box: 'b1', session: 'api' }, p2: { box: '__local__', session: 'local' } } };
  expect(normalizeStage(ok).focused).toBe('p1');
  for (const bad of [{ ...ok, panes: { p1: ok.panes.p1 } }, { ...ok, panes: { ...ok.panes, p3: ok.panes.p1 } },
    { ...ok, panes: { ...ok.panes, p1: { box: 'b1', session: 'my session' } } }, { ...ok, panes: { ...ok.panes, p1: { box: 'b/1', session: 'api' } } },
    { ...ok, root: 'web01#1' }, null]) {
    expect(() => normalizeStage(bad)).toThrow('invalid layout');
  }
});

test('publicLayout carries the parsed shape and never the string', async () => {
  const pub = publicLayout(await store.addLayout(one('Morning')));
  expect(pub.panes.p1.splits).toEqual({ panes: 3, shape: { dir: 'row', sizes: [0.5025, 0.4975], children: [true, { dir: 'column', sizes: [0.5102, 0.4898], children: [true, true] }] } });
  expect(JSON.stringify(pub)).not.toContain('200x50');
  expect(pub.panes.p1.splits).not.toHaveProperty('layout');
});

test('getLayout answers a record by id and null for anything else', async () => {
  const rec = await store.addLayout(one('Morning'));
  expect(await store.getLayout(rec.id)).toEqual(rec);
  expect(await store.getLayout('ly-nope')).toBeNull();
  expect(await store.getLayout(undefined)).toBeNull();
});

test('precheck needs a name to add, and lets an update leave the name out', async () => {
  await expect(store.precheck({ adding: true })).rejects.toMatchObject({ status: 400, message: 'layout name is required' });
  await expect(store.precheck({ name: 42, adding: true })).rejects.toMatchObject({ status: 400, message: 'layout name is required' });
  expect(await store.precheck({})).toBeUndefined();
});

test('a rename onto another layout\'s name is refused, and a bad stage leaves the record as it was', async () => {
  await store.addLayout(one('Morning'));
  const other = await store.addLayout(one('Evening'));
  await expect(store.updateLayout(other.id, { name: 'morning' })).rejects.toMatchObject({ status: 409 });
  await expect(store.updateLayout(other.id, { stage: { root: 'p1', focused: 'p1', panes: { p1: pane({ session: 'my session' }) } } })).rejects.toMatchObject({ status: 400, message: 'invalid layout' });
  await expect(store.updateLayout(other.id, { stage: null })).rejects.toMatchObject({ status: 400, message: 'invalid layout' });
  expect(await store.getLayout(other.id)).toEqual(other);
});

test('addLayout refuses a stage that is not a layout, and writes nothing', async () => {
  const bad = [
    one('A', { session: 'my session' }),
    one('A', { box: 'b/1' }),
    one('A', { boxName: undefined }),
    one('A', { window: { index: 1000000, name: 'x' } }),
    one('A', { window: { index: 1.5, name: 'x' } }),
    one('A', { window: 'logs' }),
    { ...one('A'), root: 'web01#1' },
    { ...one('A'), panes: {} },
  ];
  for (const spec of bad) await expect(store.addLayout(spec)).rejects.toMatchObject({ status: 400, message: 'invalid layout' });
  await expect(store.addLayout(undefined)).rejects.toMatchObject({ status: 400 });
  expect(await store.listLayouts()).toEqual([]);
});

test('box and window names lose control characters and are cut to 80 and 64', async () => {
  const rec = await store.addLayout(one('Morning', { boxName: `web\n01\u202e${'x'.repeat(100)}`, window: { index: 0, name: `a\u0007b${'y'.repeat(100)}` } }));
  expect(rec.panes.p1.boxName).toBe(`web01${'x'.repeat(75)}`);
  expect(rec.panes.p1.window).toEqual({ index: 0, name: `ab${'y'.repeat(62)}` });
});

test('only the known keys of a pane are kept, and a pane with no window keeps no splits', async () => {
  const rec = await store.addLayout(one('Morning', { extra: 'x', window: null }));
  expect(Object.keys(rec.panes.p1).sort()).toEqual(['box', 'boxName', 'session', 'splits', 'window']);
  expect(rec.panes.p1.splits).toBeNull();
});

test('a record on disk with a session or box id that fails its rule is left out, not repaired', async () => {
  const rec = await store.addLayout(one('Morning'));
  const file = path.join(dir, 'layouts.json');
  const raw = JSON.parse(await fs.readFile(file, 'utf8'));
  const withPane = (id, name, over) => ({ ...raw.layouts[0], id, name, panes: { p1: { ...raw.layouts[0].panes.p1, ...over } } });
  raw.layouts.push(withPane('ly-s', 'S', { session: 'my session' }), withPane('ly-b', 'B', { box: 'b/1' }), withPane('ly-w', 'W', { window: { index: -1, name: 'x' } }));
  await fs.writeFile(file, JSON.stringify(raw));
  expect((await createLayoutStore({ dataDir: dir }).listLayouts()).map((l) => l.id)).toEqual([rec.id]);
});

test('concurrent adds are serialized, so no write is lost', async () => {
  await Promise.all(['one', 'two', 'three'].map((n) => store.addLayout(one(n))));
  expect(await store.listLayouts()).toHaveLength(3);
});

test('a file that is not a layout list is quarantined and read as empty', async () => {
  await fs.writeFile(path.join(dir, 'layouts.json'), '{ not json');
  expect(await store.listLayouts()).toEqual([]);
  expect((await fs.readdir(dir)).some((f) => f.startsWith('layouts.json.corrupt-'))).toBe(true);
});
