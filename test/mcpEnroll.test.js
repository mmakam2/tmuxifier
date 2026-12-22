import { test, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildServer } from '../src/server/server.js';
import { createStore } from '../src/server/store.js';
import { createDeviceStore } from '../src/server/deviceStore.js';
import { createPasskeyStore } from '../src/server/passkeyStore.js';
import { createPairingCodes } from '../src/server/pairingCodes.js';
import { hashPassword } from '../src/server/auth.js';
import { enroll, writeTokenFile, parseArgs, main } from '../scripts/mcp-enroll.js';
import { tokenFilePath } from '../src/mcp/tokenFile.js';

let app, dir, baseUrl;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tmuxifier-mcpenroll-'));
  const config = {
    bindAddress: '127.0.0.1', port: 0, hostKeyPolicy: 'accept-new', graceSeconds: 45,
    passwordHash: await hashPassword('pw'), cookieSecret: 'test-secret', dataDir: dir,
    localShell: 'none', configPath: path.join(dir, 'config.json'),
  };
  const sessions = { open() {}, attach() {}, write() {}, resize() {}, detach() {}, close() {}, onExit() {} };
  app = buildServer({
    config, store: createStore({ dataDir: dir }), sessions,
    statusChecker: { checkBox: async () => ({ reachable: true }) },
    passkeyStore: createPasskeyStore({ dataDir: dir }), deviceStore: createDeviceStore({ dataDir: dir }),
    pairingCodes: createPairingCodes(),
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  baseUrl = `http://127.0.0.1:${app.server.address().port}`;
});
afterEach(async () => { await app.close(); });

async function cookie() {
  const res = await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'pw' } });
  const c = res.cookies.find((x) => x.name === 'tmuxifier_session');
  return { cookie: `${c.name}=${c.value}` };
}

test('enrolls with the password over real HTTP and the token authenticates', async () => {
  const r = await enroll({ baseUrl, password: 'pw' });
  expect(r.name).toBe('MCP orchestrator');
  expect(r.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  const authed = await app.inject({ method: 'GET', url: '/api/boxes', headers: { authorization: `Bearer ${r.token}` } });
  expect(authed.statusCode).toBe(200);
});

test('enrolls with a pairing code minted by a browser session; the code is single-use', async () => {
  const { code } = (await app.inject({ method: 'POST', url: '/api/devices/pair', headers: await cookie() })).json();
  const r = await enroll({ baseUrl, code, name: 'orchestrator-2' });
  expect(r.name).toBe('orchestrator-2');
  await expect(enroll({ baseUrl, code })).rejects.toThrow(/enrollment refused: invalid or expired code/);
});

test('a wrong password is a readable refusal', async () => {
  await expect(enroll({ baseUrl, password: 'nope' })).rejects.toThrow(/enrollment refused: invalid/);
});

test('writeTokenFile lands an 0600 JSON file atomically', async () => {
  const file = path.join(dir, 'data', 'mcp-token.json');
  writeTokenFile(file, { id: 'd1', name: 'MCP orchestrator', token: 't', url: baseUrl });
  const stat = await fs.stat(file);
  expect(stat.mode & 0o777).toBe(0o600);
  const rec = JSON.parse(await fs.readFile(file, 'utf8'));
  expect(rec).toMatchObject({ id: 'd1', token: 't', url: baseUrl });
  expect(typeof rec.enrolledAt).toBe('string');
  expect(await fs.readdir(path.dirname(file))).toEqual(['mcp-token.json']);
});

test('writeTokenFile cleans up its tmp file when the rename fails', async () => {
  const target = path.join(dir, 'data', 'mcp-token.json');
  await fs.mkdir(target, { recursive: true }); // a directory sits at the final path, so rename(tmp, target) fails
  expect(() => writeTokenFile(target, { id: 'd1', name: 'MCP orchestrator', token: 't', url: baseUrl })).toThrow();
  expect(await fs.readdir(path.dirname(target))).toEqual(['mcp-token.json']);
});

test('parseArgs reads code/name/url/insecure in both spellings', () => {
  expect(parseArgs(['--code', 'ABCD-EFGH', '--name=orch', '--url', 'https://t.example.com', '--insecure']))
    .toEqual({ code: 'ABCD-EFGH', name: 'orch', url: 'https://t.example.com', insecure: true, help: false });
  expect(parseArgs([])).toEqual({ insecure: false, help: false });
  expect(parseArgs(['-h']).help).toBe(true);
});

test('parseArgs rejects a flag with no value', () => {
  expect(() => parseArgs(['--code'])).toThrow(/--code needs a value/);
  expect(() => parseArgs(['--name', '--insecure'])).toThrow(/--name needs a value/);
});

// The enroll CLI writes the token file and reads .env from the SAME repo root
// rule as src/mcp/index.js — a direct `node /path/to/tmuxifier/scripts/
// mcp-enroll.js` from elsewhere must not read a stranger's .env or leave the
// plaintext token in their directory. Read out of a process started elsewhere,
// since this runner's own cwd is the repo and would satisfy process.cwd().
test('the enroll CLI resolves the repo from the module, not from the caller\'s cwd', async () => {
  const repo = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
  const script = new URL('../scripts/mcp-enroll.js', import.meta.url).href;
  const elsewhere = await fs.mkdtemp(path.join(os.tmpdir(), 'tmuxifier-enroll-cwd-'));
  const out = await new Promise((resolve, reject) => {
    execFile(process.execPath, ['-e', `import(${JSON.stringify(script)}).then((m) => process.stdout.write(m.REPO_ROOT))`], { cwd: elsewhere },
      (err, stdout, stderr) => (err ? reject(new Error(`${err.message}\n${stderr}`)) : resolve(stdout)));
  });
  expect(path.resolve(out.trim())).toBe(repo);
  expect(path.resolve(out.trim())).not.toBe(path.resolve(elsewhere));
});

// The CLI itself, against the suite's real server. cwd and home are always the
// test's own: main() writes to one and deletes from the other.
async function enrollSetup() {
  const cwd = path.join(dir, 'checkout'); const home = path.join(dir, 'home');
  await fs.mkdir(path.join(cwd, 'data'), { recursive: true }); await fs.mkdir(home);
  const { code } = (await app.inject({ method: 'POST', url: '/api/devices/pair', headers: await cookie() })).json();
  const logs = [];
  const run = (extra = {}) => main({ cwd, home, argv: ['--code', code, '--url', baseUrl], log: (m) => logs.push(m), ...extra });
  const devices = async () => (await createDeviceStore({ dataDir: dir }).list());
  return { cwd, home, code, logs, run, devices, file: tokenFilePath({ root: cwd, home }) };
}

test('enrolling writes the token to the home and drops an old file', async () => {
  const t = await enrollSetup();
  const old = path.join(t.cwd, 'data/mcp-token.json');
  await fs.writeFile(old, JSON.stringify({ token: 'old', enrolledAt: '2099-01-01T00:00:00.000Z' }));
  expect(await t.run()).toBe(0);
  const rec = JSON.parse(await fs.readFile(t.file, 'utf8'));
  const authed = await app.inject({ method: 'GET', url: '/api/boxes', headers: { authorization: `Bearer ${rec.token}` } });
  expect(authed.statusCode).toBe(200);
  await expect(fs.access(old)).rejects.toThrow(/ENOENT/);
  expect(t.logs.join('\n')).toContain(t.file);
  expect(t.logs.join('\n')).not.toContain(rec.token);
});

test('a home that cannot be written is refused before the code is spent', async () => {
  const t = await enrollSetup();
  const notAFolder = path.join(dir, 'file'); await fs.writeFile(notAFolder, '');
  await expect(t.run({ home: notAFolder })).rejects.toThrow(/cannot write/);
  expect(await t.devices()).toEqual([]);
  expect(await t.run()).toBe(0);
  expect(await t.devices()).toHaveLength(1);
});

test('a write that fails after enrolling names the device to revoke', async () => {
  const t = await enrollSetup();
  await fs.mkdir(t.file, { recursive: true }); // a folder where the file goes: the probe passes, the rename does not
  const err = await t.run().then(() => null, (e) => e);
  const [device] = await t.devices();
  expect(err.message).toContain(device.name);
  expect(err.message).toContain(device.id);
  expect(err.message).toContain('Settings → Devices');
  expect(err.message).not.toMatch(/[A-Za-z0-9_-]{43}/);
});
