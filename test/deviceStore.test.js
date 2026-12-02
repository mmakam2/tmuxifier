import { test, expect, beforeEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDeviceStore, NOTIFY_KINDS } from '../src/server/deviceStore.js';

let dir, store, clock;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tmuxifier-dev-'));
  clock = { t: 1_000_000 };
  store = createDeviceStore({ dataDir: dir, now: () => clock.t });
});

test('enroll returns the token once and never persists it', async () => {
  const { device, token } = await store.enroll({ name: 'Fold' });
  expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/); // 32 bytes base64url
  expect(device).toEqual({
    id: expect.stringMatching(/^[0-9a-f]{16}$/), name: 'Fold', created: 1_000_000,
    lastSeen: null, hasFcmToken: false, notify: { 'agent-blocked': true, 'agent-input': true, 'agent-done': true },
  });
  const raw = await fs.readFile(path.join(dir, 'devices.json'), 'utf8');
  expect(raw).not.toContain(token);
  const mode = (await fs.stat(path.join(dir, 'devices.json'))).mode & 0o777;
  expect(mode).toBe(0o600);
});

test('verify accepts the minted token and rejects everything else', async () => {
  const { device, token } = await store.enroll({ name: 'Fold' });
  expect((await store.verify(token))?.id).toBe(device.id);
  expect(await store.verify(token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A'))).toBe(null);
  expect(await store.verify('')).toBe(null);
  expect(await store.verify(null)).toBe(null);
});

test('remove revokes: verify fails afterwards', async () => {
  const { device, token } = await store.enroll({ name: 'Fold' });
  expect(await store.remove(device.id)).toEqual({ removed: true });
  expect(await store.remove(device.id)).toEqual({ removed: false });
  expect(await store.verify(token)).toBe(null);
});

test('touch updates lastSeen at most once a minute', async () => {
  const { device, token } = await store.enroll({ name: 'Fold' });
  clock.t += 5000;
  await store.touch(device.id);
  expect((await store.list())[0].lastSeen).toBe(1_005_000);
  clock.t += 30_000; // within throttle window
  await store.touch(device.id);
  expect((await store.list())[0].lastSeen).toBe(1_005_000);
  clock.t += 31_000; // past it
  await store.touch(device.id);
  expect((await store.list())[0].lastSeen).toBe(1_066_000);
  expect(await store.verify(token)).not.toBe(null); // touch never disturbs auth
});

test('updateSelf merges notify, clears fcmToken on null, ignores unknown ids', async () => {
  const { device } = await store.enroll({ name: 'Fold', fcmToken: 'fcm-abc' });
  expect((await store.list())[0].hasFcmToken).toBe(true);
  const upd = await store.updateSelf(device.id, { notify: { 'agent-done': false } });
  expect(upd.notify).toEqual({ 'agent-blocked': true, 'agent-input': true, 'agent-done': false });
  // PATCH-merge rule: an omitted key keeps its stored value; the CLEARING case
  // must work explicitly (see memory: patch-merge-omitted-key-keeps-stored-value).
  const cleared = await store.updateSelf(device.id, { fcmToken: null });
  expect(cleared.hasFcmToken).toBe(false);
  expect(await store.updateSelf('feedfeedfeedfeed', {})).toBe(null);
});

test('listNotifiable filters by fcm token and per-kind toggle', async () => {
  const a = await store.enroll({ name: 'A', fcmToken: 'fcm-a' });
  await store.enroll({ name: 'B' }); // no fcm token
  const c = await store.enroll({ name: 'C', fcmToken: 'fcm-c' });
  await store.updateSelf(c.device.id, { notify: { 'agent-input': false } });
  const targets = await store.listNotifiable('agent-input');
  expect(targets).toEqual([{ id: a.device.id, fcmToken: 'fcm-a' }]);
  expect(NOTIFY_KINDS).toEqual(['agent-blocked', 'agent-input', 'agent-done']);
});

test('clearFcmToken drops delivery without revoking auth', async () => {
  const { device, token } = await store.enroll({ name: 'A', fcmToken: 'fcm-a' });
  await store.clearFcmToken(device.id);
  expect(await store.listNotifiable('agent-input')).toEqual([]);
  expect(await store.verify(token)).not.toBe(null);
});

test('enroll validates the name', async () => {
  await expect(store.enroll({ name: '' })).rejects.toThrow(/name/);
  await expect(store.enroll({ name: 'x'.repeat(65) })).rejects.toThrow(/name/);
  await expect(store.enroll({ name: 'bad\u0007bell' })).rejects.toThrow(/name/);
});

test('corrupt store fails open to empty', async () => {
  await fs.writeFile(path.join(dir, 'devices.json'), '{nope', 'utf8');
  const logs = [];
  const s2 = createDeviceStore({ dataDir: dir, now: () => clock.t, log: (m) => logs.push(m) });
  expect(await s2.list()).toEqual([]);
  expect(logs.length).toBeGreaterThan(0);
});

test('a legitimate key-less file reads as valid-empty, not corrupt', async () => {
  // Regression for an operator-precedence bug: `(!'devices' in v)` evaluates
  // as `('false' in v)`, always false, so the shape check unconditionally
  // demanded Array.isArray(v.devices) and quarantined a file with no
  // `devices` key at all (e.g. `{"version":1}`) instead of reading it as
  // valid-empty, same as passkeyStore.js does for a key-less passkeys.json.
  await fs.writeFile(path.join(dir, 'devices.json'), JSON.stringify({ version: 1 }), 'utf8');
  const logs = [];
  const s2 = createDeviceStore({ dataDir: dir, now: () => clock.t, log: (m) => logs.push(m) });
  expect(await s2.list()).toEqual([]);
  expect(logs.length).toBe(0);
  const entries = await fs.readdir(dir);
  expect(entries.some((f) => f.startsWith('devices.json.corrupt-'))).toBe(false);
});

// A device's own view of a box: the session its screen shows there, when that is
// not the box's default. The phone's session switch lands here and nowhere else.
test('a view is kept per device and per box, and is not part of what a device list shows', async () => {
  const a = (await store.enroll({ name: 'Fold' })).device;
  const b = (await store.enroll({ name: 'Tab' })).device;
  expect(await store.views(a.id)).toEqual({});
  expect(await store.setView(a.id, 'box-1', 'worker-site-1')).toBe(true);
  expect(await store.setView(a.id, 'box-2', 'ops')).toBe(true);
  expect({ ...(await store.views(a.id)) }).toEqual({ 'box-1': 'worker-site-1', 'box-2': 'ops' });
  expect(await store.views(b.id)).toEqual({});
  // Survives a restart: a second store over the same file reads it back.
  const again = createDeviceStore({ dataDir: dir, now: () => clock.t });
  expect({ ...(await again.views(a.id)) }).toEqual({ 'box-1': 'worker-site-1', 'box-2': 'ops' });
  for (const d of await store.list()) expect(d).not.toHaveProperty('views');
  expect(await store.verify('nope')).toBe(null);
});

test('a view is cleared with null, and a device that does not exist has none', async () => {
  const a = (await store.enroll({ name: 'Fold' })).device;
  await store.setView(a.id, 'box-1', 'ops');
  expect(await store.setView(a.id, 'box-1', null)).toBe(true);
  expect(await store.views(a.id)).toEqual({});
  expect(await store.setView('0000000000000000', 'box-1', 'ops')).toBe(false);
  expect(await store.views('0000000000000000')).toEqual({});
});

test('a session name or box id that breaks the rules is refused, never rewritten', async () => {
  const a = (await store.enroll({ name: 'Fold' })).device;
  for (const bad of ['', 'two words', 'a;b', 'x'.repeat(65), 7, undefined]) {
    await expect(store.setView(a.id, 'box-1', bad)).rejects.toThrow(/session name/);
  }
  for (const bad of ['', '__proto__ x', 'a/b', 'x'.repeat(65), null]) {
    await expect(store.setView(a.id, bad, 'ops')).rejects.toThrow(/box id/);
  }
  expect(await store.views(a.id)).toEqual({});
  // Box ids are keys someone else chose: one named like an Object.prototype member is only a key.
  await store.setView(a.id, 'constructor', 'ops');
  expect({ ...(await store.views(a.id)) }).toEqual({ constructor: 'ops' });
  expect((await store.views(a.id)).toString).toBe(undefined);
});

test('a hand-edited file cannot put a bad name in a view', async () => {
  const a = (await store.enroll({ name: 'Fold' })).device;
  await store.setView(a.id, 'box-1', 'ops');
  const file = path.join(dir, 'devices.json');
  const data = JSON.parse(await fs.readFile(file, 'utf8'));
  data.devices[0].views = { 'box-1': 'ops', 'box-2': "x'; rm -rf ~", 'box-3': 9, 'bad id': 'ops' };
  await fs.writeFile(file, JSON.stringify(data));
  expect({ ...(await store.views(a.id)) }).toEqual({ 'box-1': 'ops' });
  data.devices[0].views = ['ops'];
  await fs.writeFile(file, JSON.stringify(data));
  expect(await store.views(a.id)).toEqual({});
});

test('a device keeps at most 64 views: the oldest goes first, and a changed one counts as new', async () => {
  const a = (await store.enroll({ name: 'Fold' })).device;
  for (let i = 0; i < 64; i += 1) await store.setView(a.id, `box-${i}`, 'ops');
  await store.setView(a.id, 'box-0', 'ops2'); // box-0 is now the newest
  await store.setView(a.id, 'box-64', 'ops');
  const views = await store.views(a.id);
  expect(Object.keys(views).length).toBe(64);
  expect(views['box-1']).toBe(undefined);
  expect(views['box-0']).toBe('ops2');
  expect(views['box-64']).toBe('ops');
});

test('a removed box is forgotten by every device', async () => {
  const a = (await store.enroll({ name: 'Fold' })).device;
  const b = (await store.enroll({ name: 'Tab' })).device;
  await store.setView(a.id, 'box-1', 'ops');
  await store.setView(a.id, 'box-2', 'ops');
  await store.setView(b.id, 'box-1', 'side');
  await store.forgetBox('box-1');
  expect({ ...(await store.views(a.id)) }).toEqual({ 'box-2': 'ops' });
  expect(await store.views(b.id)).toEqual({});
  await store.forgetBox('box-9'); // nothing to forget is not an error
});
