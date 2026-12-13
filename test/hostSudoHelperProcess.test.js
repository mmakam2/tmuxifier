// The helper run as a real process, the way PAM runs it. Under
// `auth sufficient pam_exec.so` an exit status of 0 IS an approval, so every
// run that has not recorded a verified approval must exit 1, however the file
// was reached: by its real path, through a symlinked directory or through a
// symlinked file. Node gives `import.meta.url` the resolved real path while
// `process.argv[1]` keeps the path as typed, so a guard that compares them
// without resolving both once exited 0 here and approved every sudo.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { makeAssertion, makeAuthenticator } from './helpers/webauthnFixtures.js';

const HELPER = path.resolve(import.meta.dirname, '../deploy/tmuxifier-sudo-helper.mjs');
const HELPER_URL = pathToFileURL(HELPER).href;

let tmp;
let linkedDir;
let linkedFile;
let wrapper;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tmuxifier-sudo-proc-'));
  linkedDir = path.join(tmp, 'linked-dir');
  fs.symlinkSync(path.dirname(HELPER), linkedDir, 'dir');
  linkedFile = path.join(tmp, 'linked-helper.mjs');
  fs.symlinkSync(HELPER, linkedFile, 'file');
  wrapper = path.join(tmp, 'wrapper.mjs');
  fs.writeFileSync(wrapper, `import ${JSON.stringify(HELPER_URL)};\n`);
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function run(file, args = []) {
  const r = spawnSync(process.execPath, [file, ...args], { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] });
  expect(r.error).toBeUndefined();
  return r;
}

describe('a run of the helper as a script fails closed', () => {
  test.each(['auth', 'enroll', 'bogus'])('by its real path with `%s` exits 1 and prints nothing', (arg) => {
    const r = run(HELPER, [arg]);
    expect(r.status).toBe(1);
    expect(r.stdout).toBe('');
    expect(r.stderr).toBe('');
  });

  test('by its real path with no arguments exits 1', () => {
    expect(run(HELPER).status).toBe(1);
  });

  test('through a symlinked directory with `auth` exits 1', () => {
    const r = run(path.join(linkedDir, path.basename(HELPER)), ['auth']);
    expect(r.status).toBe(1);
    expect(r.stdout).toBe('');
    expect(r.stderr).toBe('');
  });

  test('through a symlinked file with `auth` exits 1', () => {
    const r = run(linkedFile, ['auth']);
    expect(r.status).toBe(1);
    expect(r.stdout).toBe('');
    expect(r.stderr).toBe('');
  });

  // Through a symlink with NO argument the script path still resolves to the
  // helper, so it runs as the main script and exits 1 as well. That is not
  // what the fix relies on: PAM always passes `auth`, and the `auth` / `enroll`
  // argument alone makes the helper run whenever the path comparison cannot
  // (see the wrapper test). It is pinned here so a regression is visible.
  test('through a symlink with no argument also exits 1', () => {
    expect(run(linkedFile).status).toBe(1);
    expect(run(path.join(linkedDir, path.basename(HELPER))).status).toBe(1);
  });

  test.each(['auth', 'enroll'])('a wrapper that imports it and is run with `%s` still exits 1', (arg) => {
    expect(run(wrapper, [arg]).status).toBe(1);
  });
});

describe('importing the helper runs nothing', () => {
  test('a script that imports it exits 0 with exitCode untouched', () => {
    const r = run(wrapper);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    expect(r.stderr).toBe('');
  });

  test('imported in-process it leaves process.exitCode undefined', async () => {
    const before = process.exitCode;
    await import('../deploy/tmuxifier-sudo-helper.mjs');
    expect(before).toBeUndefined();
    expect(process.exitCode).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// The `auth` run: the real helper process, spawned the way `pam_exec` spawns
// it (an environment of exactly the five PAM_* variables, stdin a pipe whose
// write end is already closed), against a real unix socket peer and a real
// fixture authenticator. Every test gets its own temp dir (a short path: unix
// socket paths stop near 100 bytes) holding a 0700 config dir, a 0700 state
// dir, the socket path and a COPY of the helper owned by this user and not
// writable by group or others, because the helper refuses to run from a file
// that is (a checkout made under umask 002 gives the tracked file mode 664).
// The once-per-`sudo` mark is keyed by the parent process, and every run's
// parent here is the test runner, so a shared state dir would make a second
// test's run look like a retry: nothing is shared.
//
// A refusal exits 1, and so does the stub of a helper that does nothing, so a
// test that only checks `code === 1` proves little. Each refusal test therefore
// stands an APPROVING peer on the socket and asserts it was never connected
// to, and the approve test is the control showing the same fixture approves.
// ---------------------------------------------------------------------------

const RP = 'localhost';
const ORIGIN = 'http://localhost';
const SERVICE_USER = os.userInfo().username;
const WAITING = 'waiting for approval in Tmuxifier\n';
// Built from code points, not escapes or literals: a bidi override in a source
// file is itself a hazard, and this file should be readable as it is.
const chars = (...codes) => String.fromCodePoint(...codes);
const RLO = chars(0x202e);
// What the helper puts at the end of a command line or terminal name it cut.
const CUT = chars(0x2026);
const authenticator = makeAuthenticator();

const cleanups = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, ms = 5000) {
  const until = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > until) throw new Error('timed out waiting');
    await sleep(10);
  }
}

const credentialOf = (auth, extra = {}) => ({
  id: auth.id, label: 'laptop', alg: -7, jwk: auth.publicKey.export({ format: 'jwk' }), ...extra,
});

// A fresh world for one run. `over` replaces config fields.
function fresh(over = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cfgDir = path.join(dir, 'cfg');
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(cfgDir, { mode: 0o700 });
  fs.mkdirSync(stateDir, { mode: 0o700 });
  const helper = path.join(dir, 'helper.mjs');
  fs.copyFileSync(HELPER, helper);
  fs.chmodSync(helper, 0o644);
  const world = {
    dir, cfgDir, stateDir, helper,
    socketPath: path.join(dir, 's'),
    configPath: path.join(cfgDir, 'config.json'),
  };
  world.config = {
    version: 1, serviceUser: SERVICE_USER, socketPath: world.socketPath, rpId: RP, stateDir,
    credentials: [credentialOf(authenticator)], ...over,
  };
  writeConfig(world, world.config);
  return world;
}

function writeConfig(world, config) {
  fs.rmSync(world.configPath, { force: true });
  fs.writeFileSync(world.configPath, typeof config === 'string' ? config : JSON.stringify(config), { mode: 0o600 });
}

// What pam_exec hands the helper, and nothing else (M8).
const pamEnv = (over = {}) => ({
  PAM_RUSER: SERVICE_USER, PAM_SERVICE: 'sudo', PAM_TTY: '/dev/pts/9', PAM_TYPE: 'auth', PAM_USER: SERVICE_USER, ...over,
});

// `{ code, signal, stdout, stderr, ms }`. The default deadline is short so a
// helper that hangs fails the test in seconds, not after the real 60 s.
async function runHelper(world, { env = pamEnv(), args } = {}) {
  const argv = args ?? ['--config', world.configPath, '--deadline-ms', '20000'];
  const r = await new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(process.execPath, [world.helper, 'auth', ...argv], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.end(); // how pam_exec runs it: stdin is at end-of-file at once (M9)
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const guard = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('the helper did not exit')); }, 30000);
    child.on('error', reject);
    child.on('close', (code, signal) => {
      clearTimeout(guard);
      resolve({ code, signal, stdout, stderr, ms: Date.now() - started });
    });
  });
  expect(r.stderr, 'the helper writes nothing to stderr').toBe('');
  return r;
}

// A listener on the config's socket path. `handler(req, reply, sock)` gets each
// request object; `reply` writes an object as one JSON line, or a string raw.
async function peer(world, handler = () => {}) {
  const p = { requests: [], connections: 0, closedAt: [] };
  const sockets = new Set();
  const server = net.createServer((sock) => {
    p.connections += 1;
    sockets.add(sock);
    sock.on('error', () => {});
    sock.on('close', () => { sockets.delete(sock); p.closedAt.push(Date.now()); });
    sock.setEncoding('utf8');
    let buf = '';
    sock.on('data', (d) => {
      buf += d;
      const i = buf.indexOf('\n');
      if (i < 0) return;
      const req = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      p.requests.push(req);
      handler(req, (msg) => sock.write(typeof msg === 'string' ? msg : `${JSON.stringify(msg)}\n`), sock);
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(world.socketPath, resolve); });
  cleanups.push(() => new Promise((resolve) => {
    for (const s of sockets) s.destroy();
    server.close(() => resolve());
  }));
  return p;
}

// What the browser would send back: the request's nonce signed for its rpId.
function answerFor(req, { signCount = 1, auth = authenticator, ...over } = {}) {
  const a = makeAssertion({
    authenticator: auth, challenge: Buffer.from(req.nonce, 'base64url'), origin: ORIGIN, rpId: req.rpId, signCount, ...over,
  });
  const { clientDataJSON, authenticatorData, signature } = a.response;
  return { v: 1, status: 'answer', id: a.id, clientDataJSON, authenticatorData, signature };
}

const approver = () => (req, reply) => reply(answerFor(req));

// Runs the helper under a stand-in for `sudo` whose command line is
// `<node> <script> <argument>`, so a test chooses what the helper reads from
// /proc/<ppid>/cmdline. The stand-in starts the helper the way pam_exec does
// and exits when it does. The peer answers `none`. Resolves once the stand-in
// has gone: `{ p, script }`.
async function runUnderParent(world, argument) {
  const p = await peer(world, (req, reply) => reply({ v: 1, status: 'none' }));
  const script = path.join(world.dir, 'p.mjs');
  fs.writeFileSync(script, [
    "import { spawn } from 'node:child_process';",
    'const a = JSON.parse(process.env.SPEC);',
    "const c = spawn(process.execPath, a.argv, { env: a.env, stdio: ['pipe', 'ignore', 'ignore'] });",
    'c.stdin.end();',
    "c.on('close', () => process.exit(0));",
  ].join('\n'));
  const spec = { argv: [world.helper, 'auth', '--config', world.configPath, '--deadline-ms', '20000'], env: pamEnv() };
  await new Promise((resolve, reject) => {
    const parent = spawn(process.execPath, [script, argument], { env: { SPEC: JSON.stringify(spec) }, stdio: 'ignore' });
    const guard = setTimeout(() => { parent.kill('SIGKILL'); reject(new Error('the stand-in did not exit')); }, 30000);
    parent.on('error', reject);
    parent.on('exit', () => { clearTimeout(guard); resolve(); });
  });
  return { p, script };
}

// A refusal test: an approving peer is up, the run must still exit 1 with
// nothing on stdout, never connect, and write nothing to the state dir.
async function expectRefusedBeforeConnecting(world, runOpts) {
  const p = await peer(world, approver());
  const r = await runHelper(world, runOpts);
  expect(r.code).toBe(1);
  expect(r.stdout).toBe('');
  expect(p.connections).toBe(0);
  expect(fs.readdirSync(world.stateDir)).toEqual([]);
}

describe('the `auth` run', { timeout: 30000 }, () => {
  test('approves: exit 0, one request, the approval logged', async () => {
    const world = fresh();
    const p = await peer(world, (req, reply) => reply(answerFor(req, { signCount: 7 })));
    const r = await runHelper(world);
    expect(r.code).toBe(0);
    expect(p.requests).toHaveLength(1);
    expect(p.requests[0]).toMatchObject({ v: 1, rpId: 'localhost', credentialIds: [authenticator.id], tty: '/dev/pts/9' });
    expect(Object.keys(p.requests[0]).sort()).toEqual(['command', 'credentialIds', 'nonce', 'rpId', 'tty', 'v']);
    expect(Buffer.from(p.requests[0].nonce, 'base64url')).toHaveLength(32);
    // The command is the parent's command line (here, the test runner), cleaned.
    const parent = fs.readFileSync(`/proc/${process.pid}/cmdline`, 'utf8').replaceAll('\0', ' ').trim();
    expect(p.requests[0].command).toBe(parent.length > 256 ? `${parent.slice(0, 255)}${CUT}` : parent);
    const log = fs.readFileSync(path.join(world.stateDir, 'approvals.log'), 'utf8');
    expect(log).toContain('laptop');
    expect(log).toContain('/dev/pts/9');
    expect(log).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z /);
    expect(log.trimEnd().split('\n')).toHaveLength(1);
    expect(JSON.parse(fs.readFileSync(path.join(world.stateDir, 'counters.json'), 'utf8'))).toEqual({ [authenticator.id]: 7 });
    for (const f of ['approvals.log', 'counters.json']) {
      expect(fs.statSync(path.join(world.stateDir, f)).mode & 0o777, f).toBe(0o600);
    }
    // No temp file is left behind, and the approved run keeps no mark.
    expect(fs.readdirSync(world.stateDir).sort()).toEqual(['approvals.log', 'asked', 'counters.json']);
    expect(fs.readdirSync(path.join(world.stateDir, 'asked'))).toEqual([]);
    expect(r.stdout).toBe('');
  });

  test.each([['none'], ['denied'], ['version']])('status %s is exit 1', async (status) => {
    const world = fresh();
    const p = await peer(world, (req, reply) => reply({ v: 1, status }));
    const r = await runHelper(world);
    expect(p.requests).toHaveLength(1);
    expect(r.code).toBe(1);
    expect(r.stdout).toBe('');
  });

  test('a bad signature is exit 1 and moves no counter', async () => {
    const world = fresh();
    const p = await peer(world, (req, reply) => reply(answerFor(req, { tamper: 'signature' })));
    expect((await runHelper(world)).code).toBe(1);
    expect(p.requests).toHaveLength(1);
    expect(fs.existsSync(path.join(world.stateDir, 'counters.json'))).toBe(false);
    expect(fs.existsSync(path.join(world.stateDir, 'approvals.log'))).toBe(false);
  });

  test.each([
    ['an answer to another nonce', (req) => answerFor({ ...req, nonce: randomBytes(32).toString('base64url') })],
    ['an answer for another relying party', (req) => answerFor(req, { rpId: 'evil.example.com' })],
    ['an answer from another origin', (req) => answerFor(req, { origin: 'https://evil.example.com' })],
    ['an answer from a key that is not enrolled', (req) => answerFor(req, { auth: makeAuthenticator({ credentialId: Buffer.from('cred-0002') }) })],
    ['an answer of another protocol version', (req) => ({ ...answerFor(req), v: 2 })],
    ['an answer with no protocol version', (req) => { const a = answerFor(req); delete a.v; return a; }],
    ['an answer missing a field', (req) => { const a = answerFor(req); delete a.signature; return a; }],
  ])('%s is exit 1', async (_name, make) => {
    const world = fresh();
    const p = await peer(world, (req, reply) => reply(make(req)));
    const r = await runHelper(world);
    expect(p.requests).toHaveLength(1);
    expect(r.code).toBe(1);
    expect(fs.existsSync(path.join(world.stateDir, 'approvals.log'))).toBe(false);
  });

  test('nothing the peer sends reaches stdout or stderr', async () => {
    const world = fresh();
    const p = await peer(world, (req, reply) => reply({
      v: 1, status: 'LEAK-status', id: 'LEAK-id', clientDataJSON: 'LEAK-cd', authenticatorData: 'LEAK-ad', signature: 'LEAK-sig',
    }));
    const r = await runHelper(world);
    expect(p.requests).toHaveLength(1);
    expect(r.code).toBe(1);
    expect(r.stdout + r.stderr).not.toContain('LEAK');
  });

  describe('the sign counter', () => {
    const countersFile = (world) => path.join(world.stateDir, 'counters.json');

    test('a count that rises is stored; the other credentials keep theirs', async () => {
      const world = fresh();
      fs.writeFileSync(countersFile(world), JSON.stringify({ [authenticator.id]: 10, other: 3 }), { mode: 0o600 });
      await peer(world, (req, reply) => reply(answerFor(req, { signCount: 11 })));
      expect((await runHelper(world)).code).toBe(0);
      expect(JSON.parse(fs.readFileSync(countersFile(world), 'utf8'))).toEqual({ [authenticator.id]: 11, other: 3 });
    });

    test.each([[10], [4]])('a count of %i against a stored 10 is exit 1 and changes nothing', async (reported) => {
      const world = fresh();
      const before = JSON.stringify({ [authenticator.id]: 10 });
      fs.writeFileSync(countersFile(world), before, { mode: 0o600 });
      const p = await peer(world, (req, reply) => reply(answerFor(req, { signCount: reported })));
      expect((await runHelper(world)).code).toBe(1);
      expect(p.requests).toHaveLength(1);
      expect(fs.readFileSync(countersFile(world), 'utf8')).toBe(before);
      expect(fs.existsSync(path.join(world.stateDir, 'approvals.log'))).toBe(false);
    });

    test('a synced passkey that reports 0 forever passes, twice', async () => {
      const world = fresh();
      await peer(world, (req, reply) => reply(answerFor(req, { signCount: 0 })));
      expect((await runHelper(world)).code).toBe(0);
      // Same parent again: an approved run leaves no mark, so this one asks.
      expect((await runHelper(world)).code).toBe(0);
      expect(JSON.parse(fs.readFileSync(countersFile(world), 'utf8'))).toEqual({ [authenticator.id]: 0 });
    });

    test.each([
      ['not JSON', '{nope'],
      ['an array', '[]'],
      ['a negative count', '{"a":-1}'],
      ['a count beyond 32 bits', '{"a":4294967296}'],
      ['a count that is not a number', '{"a":"5"}'],
    ])('a counters file that is %s fails closed (not read as zero)', async (_name, text) => {
      const world = fresh();
      fs.writeFileSync(countersFile(world), text, { mode: 0o600 });
      const p = await peer(world, approver());
      expect((await runHelper(world)).code).toBe(1);
      expect(p.requests).toHaveLength(1);
      expect(fs.readFileSync(countersFile(world), 'utf8')).toBe(text);
      expect(fs.existsSync(path.join(world.stateDir, 'approvals.log'))).toBe(false);
    });

    test('an approval whose counter cannot be written is exit 1', async () => {
      const world = fresh();
      // The mark directory exists and is writable, the state dir is not: the
      // run gets as far as a verified answer and then cannot record it.
      fs.mkdirSync(path.join(world.stateDir, 'asked'), { mode: 0o700 });
      fs.chmodSync(world.stateDir, 0o500);
      cleanups.push(() => fs.chmodSync(world.stateDir, 0o700));
      const p = await peer(world, approver());
      const r = await runHelper(world);
      expect(p.requests).toHaveLength(1);
      expect(r.code).toBe(1);
      expect(fs.readdirSync(world.stateDir)).toEqual(['asked']);
    });

    test('an approval that cannot be logged is exit 1', async () => {
      const world = fresh();
      fs.mkdirSync(path.join(world.stateDir, 'approvals.log'), { mode: 0o700 });
      const p = await peer(world, approver());
      const r = await runHelper(world);
      expect(p.requests).toHaveLength(1);
      expect(r.code).toBe(1);
    });
  });

  describe('who may ask', () => {
    test.each([
      ['PAM_USER right but PAM_RUSER wrong', { PAM_RUSER: 'someone-else' }],
      ['PAM_RUSER right but PAM_USER wrong', { PAM_USER: 'someone-else' }],
      ['PAM_RUSER missing', { PAM_RUSER: undefined }],
      ['PAM_USER missing', { PAM_USER: undefined }],
      ['PAM_TYPE account', { PAM_TYPE: 'account' }],
      ['PAM_TYPE missing', { PAM_TYPE: undefined }],
    ])('%s: exit 1, no connection, no state written', async (_name, over) => {
      await expectRefusedBeforeConnecting(fresh(), { env: pamEnv(over) });
    });

    test('a service user that is not the caller: exit 1 and no connection', async () => {
      await expectRefusedBeforeConnecting(fresh({ serviceUser: `not-${SERVICE_USER}` }));
    });
  });

  describe('once per sudo', () => {
    test('asks once per parent: the second run under the same parent connects to nothing', async () => {
      const world = fresh();
      let n = 0;
      // The first answer is a denial; the second request, if one were made,
      // would be approved.
      const p = await peer(world, (req, reply) => reply(n++ === 0 ? { v: 1, status: 'denied' } : answerFor(req)));
      expect((await runHelper(world)).code).toBe(1);
      const second = await runHelper(world);
      expect(second.code).toBe(1);
      expect(second.stdout).toBe('');
      expect(p.connections).toBe(1);
      const marks = fs.readdirSync(path.join(world.stateDir, 'asked'));
      expect(marks).toHaveLength(1);
      expect(marks[0]).toMatch(new RegExp(`^${process.pid}-\\d+$`));
    });

    test('a run that ends without an answer leaves its mark too', async () => {
      const world = fresh();
      const p = await peer(world, (req, reply, sock) => sock.end());
      expect((await runHelper(world)).code).toBe(1);
      expect((await runHelper(world)).code).toBe(1);
      expect(p.connections).toBe(1);
    });

    test('marks older than 10 minutes are removed at the start of a run, newer ones are kept', async () => {
      const world = fresh();
      const asked = path.join(world.stateDir, 'asked');
      fs.mkdirSync(asked, { mode: 0o700 });
      const old = path.join(asked, '111-222');
      const recent = path.join(asked, '333-444');
      const foreign = path.join(asked, 'notes.txt');
      for (const f of [old, recent, foreign]) fs.writeFileSync(f, '', { mode: 0o600 });
      const longAgo = new Date(Date.now() - 11 * 60 * 1000);
      fs.utimesSync(old, longAgo, longAgo);
      fs.utimesSync(foreign, longAgo, longAgo);
      await peer(world, (req, reply) => reply({ v: 1, status: 'none' }));
      expect((await runHelper(world)).code).toBe(1);
      const left = fs.readdirSync(asked);
      expect(left).toHaveLength(3);
      expect(left).toContain('333-444');
      expect(left).toContain('notes.txt'); // not a mark: left alone however old
      expect(left).not.toContain('111-222');
      expect(left.filter((n) => new RegExp(`^${process.pid}-\\d+$`).test(n))).toHaveLength(1);
    });

    test.each([[0o770], [0o707]])('a state dir of mode %o is refused before anything is written or connected', async (mode) => {
      const world = fresh();
      fs.chmodSync(world.stateDir, mode);
      await expectRefusedBeforeConnecting(world);
    });

    test('a state dir that does not exist is refused', async () => {
      const world = fresh();
      fs.rmdirSync(world.stateDir);
      const p = await peer(world, approver());
      expect((await runHelper(world)).code).toBe(1);
      expect(p.connections).toBe(0);
    });

    test('a mark directory that is a symlink is refused and followed nowhere', async () => {
      const world = fresh();
      const elsewhere = path.join(world.dir, 'elsewhere');
      fs.mkdirSync(elsewhere, { mode: 0o700 });
      fs.symlinkSync(elsewhere, path.join(world.stateDir, 'asked'));
      const p = await peer(world, approver());
      expect((await runHelper(world)).code).toBe(1);
      expect(p.connections).toBe(0);
      expect(fs.readdirSync(elsewhere)).toEqual([]);
    });
  });

  describe('the connection', () => {
    test('peer closes without an answer: exit 1 within 1 s', async () => {
      const world = fresh();
      const p = await peer(world, (req, reply, sock) => sock.end());
      const r = await runHelper(world);
      expect(p.requests).toHaveLength(1);
      expect(r.code).toBe(1);
      expect(r.ms).toBeLessThan(1000);
    });

    test('a half answer (no newline) and a close is exit 1', async () => {
      const world = fresh();
      const p = await peer(world, (req, reply, sock) => { sock.end('{"v":1,"status":"none"}'); });
      const r = await runHelper(world);
      expect(p.requests).toHaveLength(1);
      expect(r.code).toBe(1);
      expect(r.ms).toBeLessThan(1000);
    });

    test('nothing listens on the socket (a stale socket file): exit 1 within 3 s', async () => {
      const world = fresh();
      const r0 = spawnSync(process.execPath, ['-e', "require('node:net').createServer().listen(process.argv[1], () => process.kill(process.pid, 'SIGKILL'))", world.socketPath]);
      expect(r0.signal).toBe('SIGKILL');
      expect(fs.statSync(world.socketPath).isSocket()).toBe(true);
      const r = await runHelper(world);
      expect(r.code).toBe(1);
      expect(r.ms).toBeLessThan(3000);
      expect(r.stdout).toBe('');
    });

    test('nothing listens on the socket (no file): exit 1 within 3 s', async () => {
      const world = fresh();
      const r = await runHelper(world);
      expect(r.code).toBe(1);
      expect(r.ms).toBeLessThan(3000);
      expect(r.stdout).toBe('');
    });

    test('a silent peer: exit 1 at the deadline, and the socket is closed', async () => {
      const world = fresh();
      const p = await peer(world);
      const r = await runHelper(world, { args: ['--config', world.configPath, '--deadline-ms', '1500'] });
      expect(p.requests).toHaveLength(1);
      expect(r.code).toBe(1);
      expect(r.ms).toBeGreaterThanOrEqual(1400);
      expect(r.ms).toBeLessThan(6000);
      await waitFor(() => p.closedAt.length === 1);
    });

    test.each([
      ['garbage', 'this is not json\n'],
      ['JSON that is not an object', '[1,2,3]\n'],
      ['JSON null', 'null\n'],
      ['an object with no status', '{"v":1}\n'],
      ['more than 16384 bytes with no newline', 'a'.repeat(20000)],
      ['a line longer than 16384 bytes', `${'a'.repeat(17000)}\n`],
    ])('a peer that sends %s: exit 1 without waiting for the deadline', async (_name, payload) => {
      const world = fresh();
      // The peer stays connected: only the helper's own cap can end this run.
      const p = await peer(world, (req, reply) => reply(payload));
      const r = await runHelper(world);
      expect(p.requests).toHaveLength(1);
      expect(r.code).toBe(1);
      expect(r.ms).toBeLessThan(3000);
    });

    test('a first line is the answer; whatever follows it is ignored', async () => {
      const world = fresh();
      const p = await peer(world, (req, reply) => reply(`${JSON.stringify({ v: 1, status: 'denied' })}\n${JSON.stringify(answerFor(req))}\n`));
      const r = await runHelper(world);
      expect(p.requests).toHaveLength(1);
      expect(r.code).toBe(1);
    });

    test('an answer that arrives in pieces is read whole', async () => {
      const world = fresh();
      const p = await peer(world, (req, reply) => {
        const line = `${JSON.stringify(answerFor(req))}\n`;
        const cut = Math.floor(line.length / 3);
        reply(line.slice(0, cut));
        setTimeout(() => reply(line.slice(cut, 2 * cut)), 150);
        setTimeout(() => reply(line.slice(2 * cut)), 300);
      });
      expect((await runHelper(world)).code).toBe(0);
      expect(p.requests).toHaveLength(1);
    });

    test('an answer followed at once by a close is still an answer', async () => {
      const world = fresh();
      await peer(world, (req, reply, sock) => sock.end(`${JSON.stringify(answerFor(req))}\n`));
      expect((await runHelper(world)).code).toBe(0);
    });

    test('stdin at EOF from the start does not end the run', async () => {
      const world = fresh();
      const p = await peer(world, (req, reply) => { setTimeout(() => reply(answerFor(req)), 1500); });
      const r = await runHelper(world);
      expect(p.requests).toHaveLength(1);
      expect(r.code).toBe(0);
      expect(r.ms).toBeGreaterThanOrEqual(1400);
    });

    test('exits when its parent goes away (its sudo died)', async () => {
      const world = fresh();
      const p = await peer(world);
      // An intermediate process stands in for `sudo`: it starts the helper the
      // way pam_exec does, prints the helper's pid, and exits when told to.
      const script = [
        "const { spawn } = require('node:child_process');",
        'const a = JSON.parse(process.argv[1]);',
        "const c = spawn(process.execPath, a.argv, { env: a.env, stdio: ['pipe', 'ignore', 'ignore'] });",
        'c.stdin.end();',
        'process.stdout.write(String(c.pid) + "\\n");',
        "process.stdin.on('end', () => process.exit(0));",
        'process.stdin.resume();',
      ].join('\n');
      const spec = { argv: [world.helper, 'auth', '--config', world.configPath, '--deadline-ms', '20000'], env: pamEnv() };
      const sudo = spawn(process.execPath, ['-e', script, JSON.stringify(spec)], { stdio: ['pipe', 'pipe', 'ignore'] });
      let out = '';
      sudo.stdout.on('data', (d) => { out += d; });
      const exited = new Promise((resolve) => sudo.on('exit', () => resolve(Date.now())));
      let helperPid = 0;
      cleanups.push(async () => {
        sudo.kill('SIGKILL');
        await exited;
        if (helperPid) { try { process.kill(helperPid, 'SIGKILL'); } catch { /* already gone */ } }
      });
      await waitFor(() => out.includes('\n'));
      helperPid = Number(out.trim());
      await waitFor(() => p.requests.length === 1); // the helper has recorded its parent by now
      sudo.stdin.end();
      const parentGoneAt = await exited;
      await waitFor(() => p.closedAt.length === 1, 3000);
      expect(p.closedAt[0] - parentGoneAt).toBeLessThan(1500);
      await waitFor(() => { try { process.kill(helperPid, 0); return false; } catch { return true; } }, 2000);
    });
  });

  describe('what it prints', () => {
    test('an immediate none prints nothing; a reply after 1 s prints the waiting line', async () => {
      const quick = fresh();
      await peer(quick, (req, reply) => reply({ v: 1, status: 'none' }));
      const r1 = await runHelper(quick);
      expect(r1.code).toBe(1);
      expect(r1.stdout).toBe('');

      const slow = fresh();
      await peer(slow, (req, reply) => { setTimeout(() => reply({ v: 1, status: 'denied' }), 1000); });
      const r2 = await runHelper(slow);
      expect(r2.code).toBe(1);
      expect(r2.stdout).toBe(WAITING);
    });

    test('the waiting line is the only thing on stdout', async () => {
      const world = fresh();
      await peer(world, (req, reply) => { setTimeout(() => reply(answerFor(req)), 1000); });
      const r = await runHelper(world);
      expect(r.code).toBe(0);
      expect(r.stdout).toBe(WAITING);
    });
  });

  describe('the request', () => {
    test('the terminal and command are cleaned and capped; nothing else is added', async () => {
      const world = fresh();
      const p = await peer(world, (req, reply) => reply({ v: 1, status: 'none' }));
      await runHelper(world, { env: pamEnv({ PAM_TTY: `/dev/pts/\x1b[2J${'x'.repeat(200)}` }) });
      expect(p.requests[0].tty).toHaveLength(64);
      expect(p.requests[0].tty).toBe(`/dev/pts/[2J${'x'.repeat(63 - '/dev/pts/[2J'.length)}${CUT}`);
      expect(p.requests[0].command.length).toBeLessThanOrEqual(256);
      expect(p.requests[0].command).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    });

    // The operator approves what the prompt shows, so a command line the
    // helper cut says so. The parent here is a stand-in for `sudo` with a
    // command line the test chooses.
    test('a command line longer than 256 characters reaches the browser as 255 characters and a mark', async () => {
      const world = fresh();
      const argument = 'a'.repeat(400);
      const { p, script } = await runUnderParent(world, argument);
      expect(p.requests).toHaveLength(1);
      const full = `${process.execPath} ${script} ${argument}`;
      expect(p.requests[0].command).toHaveLength(256);
      expect(p.requests[0].command).toBe(`${full.slice(0, 255)}${CUT}`);
    });

    test('a command line the helper stopped reading is marked even when what it read was mostly controls', async () => {
      const world = fresh();
      // 5000 control characters: the first 4096 bytes of the command line are
      // a short command and controls, which clean down to well under 256.
      const { p, script } = await runUnderParent(world, chars(1).repeat(5000));
      expect(p.requests).toHaveLength(1);
      expect(p.requests[0].command).toBe(`${process.execPath} ${script}${CUT}`);
    });

    test('a command line within 256 characters is not marked', async () => {
      const world = fresh();
      const { p, script } = await runUnderParent(world, `-i${chars(1).repeat(40)}`);
      expect(p.requests[0].command).toBe(`${process.execPath} ${script} -i`);
    });

    test('the 4096-byte limit counts bytes: a cut command of three-byte characters can push a request over it', async () => {
      const ids = (n) => Array.from({ length: 3 }, (_, i) => credentialOf(authenticator, { id: `${'A'.repeat(n)}${i}` }));
      // Control: a request of about 3.7 KB with an ordinary command is sent.
      const fits = fresh({ credentials: ids(1100) });
      const sent = await runUnderParent(fits, 'x');
      expect(sent.p.requests).toHaveLength(1);
      expect(Buffer.byteLength(JSON.stringify(sent.p.requests[0]))).toBeLessThan(4096);
      // The same config under a parent whose command line is 300 snowmen: the
      // command is 255 characters and a mark, 768 bytes, and the line is over.
      const over = fresh({ credentials: ids(1100) });
      const refused = await runUnderParent(over, chars(0x2603).repeat(300));
      expect(refused.p.connections).toBe(0);
    });

    test('a request that would exceed 4096 bytes is not sent: exit 1', async () => {
      const credentials = Array.from({ length: 16 }, (_, i) => credentialOf(authenticator, { id: `${'A'.repeat(1300)}${i.toString(16)}` }));
      const world = fresh({ credentials });
      const p = await peer(world, approver());
      const r = await runHelper(world);
      expect(r.code).toBe(1);
      expect(r.stdout).toBe('');
      expect(p.connections).toBe(0);
    });

    test('a request of many credentials that still fits is sent whole', async () => {
      const credentials = Array.from({ length: 8 }, (_, i) => credentialOf(authenticator, { id: `${'A'.repeat(300)}${i}` }));
      credentials.push(credentialOf(authenticator));
      const world = fresh({ credentials });
      const p = await peer(world, (req, reply) => reply(answerFor(req)));
      const r = await runHelper(world);
      expect(p.requests[0].credentialIds).toEqual(credentials.map((c) => c.id));
      expect(r.code).toBe(0);
    });
  });

  describe('the configuration', () => {
    test('a config writable by group: exit 1 and no connection', async () => {
      const world = fresh();
      fs.chmodSync(world.configPath, 0o660);
      await expectRefusedBeforeConnecting(world);
    });

    test('a config writable by others: exit 1 and no connection', async () => {
      const world = fresh();
      fs.chmodSync(world.configPath, 0o602);
      await expectRefusedBeforeConnecting(world);
    });

    test('a config dir writable by group or others: exit 1 and no connection', async () => {
      for (const mode of [0o770, 0o707]) {
        const world = fresh();
        fs.chmodSync(world.cfgDir, mode);
        await expectRefusedBeforeConnecting(world);
      }
    });

    test('a helper file writable by group or others: exit 1 and no connection', async () => {
      for (const mode of [0o664, 0o646]) {
        const world = fresh();
        fs.chmodSync(world.helper, mode);
        await expectRefusedBeforeConnecting(world);
      }
    });

    test('a config that is a symlink: exit 1 and no connection', async () => {
      const world = fresh();
      const real = path.join(world.cfgDir, 'real.json');
      fs.renameSync(world.configPath, real);
      fs.symlinkSync(real, world.configPath);
      await expectRefusedBeforeConnecting(world);
    });

    test('no --config, a relative --config, an unknown argument, a bad deadline: exit 1 and no connection', async () => {
      for (const argsOf of [
        () => [],
        () => ['--config', 'config.json'],
        (w) => ['--config', w.configPath, '--surprise', '1'],
        (w) => ['--config', w.configPath, '--deadline-ms', 'soon'],
        (w) => ['--config', w.configPath, '--deadline-ms', '60001'],
        (w) => ['--config', w.configPath, '--deadline-ms', '0'],
        (w) => ['--config', w.configPath, '--config', w.configPath],
        () => ['--config'],
      ]) {
        const world = fresh();
        const p = await peer(world, approver());
        const args = argsOf(world);
        const r = await runHelper(world, { args });
        expect(r.code, JSON.stringify(args)).toBe(1);
        expect(p.connections).toBe(0);
        expect(fs.readdirSync(world.stateDir)).toEqual([]);
      }
    });

    test.each([
      ['corrupt JSON', '{"version":1,'],
      ['an empty file', ''],
      ['JSON that is not an object', '[]'],
    ])('%s: exit 1 and no connection', async (_name, text) => {
      const world = fresh();
      writeConfig(world, text);
      await expectRefusedBeforeConnecting(world);
    });

    const good = () => credentialOf(authenticator);
    test.each([
      ['another version', { version: 2 }],
      ['no version', { version: undefined }],
      ['a service user that is not a string', { serviceUser: 7 }],
      ['an empty service user', { serviceUser: '' }],
      ['a relative socket path', { socketPath: 'host-sudo.sock' }],
      ['a socket path that is not a string', { socketPath: ['/x'] }],
      ['no relying party', { rpId: '' }],
      ['a relative state dir', { stateDir: 'state' }],
      ['credentials that are not a list', { credentials: {} }],
      ['no credentials at all', { credentials: [] }],
      ['a credential that is not an object', { credentials: [null] }],
      ['a credential with no id', { credentials: [{ ...good(), id: undefined }] }],
      ['a credential id that is not base64url', { credentials: [{ ...good(), id: 'not base64url!' }] }],
      ['a credential with no label', { credentials: [{ ...good(), label: undefined }] }],
      ['an unsupported algorithm', { credentials: [{ ...good(), alg: -35 }] }],
      ['an algorithm given as a string', { credentials: [{ ...good(), alg: '-7' }] }],
      ['an algorithm the key type disagrees with (EC key, EdDSA)', { credentials: [{ ...good(), alg: -8 }] }],
      ['an algorithm the key type disagrees with (EC key, RS256)', { credentials: [{ ...good(), alg: -257 }] }],
      ['a curve the algorithm does not allow', { credentials: [{ ...good(), jwk: { ...good().jwk, crv: 'P-384' } }] }],
      ['a jwk that will not import', { credentials: [{ ...good(), jwk: { kty: 'EC', crv: 'P-256', x: 'AAAA', y: 'AAAA' } }] }],
      ['a jwk that is not an object', { credentials: [{ ...good(), jwk: 'AAAA' }] }],
      ['one good credential and one bad one', { credentials: [good(), { ...good(), id: 'second', alg: -35 }] }],
    ])('%s: exit 1 and no connection', async (_name, over) => {
      const world = fresh();
      writeConfig(world, { ...world.config, ...over });
      await expectRefusedBeforeConnecting(world);
    });
  });
});

describe('cleanContext', () => {
  let cleanContext;
  beforeAll(async () => { ({ cleanContext } = await import('../deploy/tmuxifier-sudo-helper.mjs')); });

  test('drops controls, DEL, bidi and line separators, and truncates', () => {
    expect(cleanContext(`sudo\n -i\x1b[2J${RLO}`, 256)).toBe('sudo -i[2J');
    expect(cleanContext('x'.repeat(100000), 256)).toHaveLength(256);
    expect(cleanContext('x'.repeat(100000), 256).endsWith(CUT)).toBe(true);
    expect(cleanContext('x'.repeat(256), 256)).toBe('x'.repeat(256));
    expect(cleanContext(`a${chars(0)}b${chars(7)}c${chars(0x7f)}d${chars(0x80)}e${chars(0x9f)}f`, 64)).toBe('abcdef');
    const separators = [0x2028, 0x2029, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069];
    expect(cleanContext(`a${chars(...separators)}b`, 64)).toBe('ab');
    for (const code of separators) expect(cleanContext(`x${chars(code)}y`, 64), code.toString(16)).toBe('xy');
    expect(cleanContext('tab\there\r\n', 64)).toBe('tabhere');
  });

  test('keeps ordinary text, including characters just outside the dropped ranges', () => {
    const kept = `plain text, kept: caf${chars(0xe9)} ${chars(0x2603)} ${chars(0xa0)} ${chars(0x2027, 0x202f, 0x2065, 0x206a)}`;
    expect(cleanContext(kept, 64)).toBe(kept);
    expect(cleanContext('', 8)).toBe('');
  });

  // The operator approves what is shown, and only the helper knows a cut
  // happened: a result longer than max is cut to max - 1 and ends in the mark;
  // one of exactly max or fewer comes back unchanged.
  test('a result longer than max is cut to max - 1 characters and marked', () => {
    expect(cleanContext('abcdef', 3)).toBe(`ab${CUT}`);
    expect(cleanContext('x'.repeat(257), 256)).toBe(`${'x'.repeat(255)}${CUT}`);
    expect(cleanContext('x'.repeat(100000), 256)).toBe(`${'x'.repeat(255)}${CUT}`);
    expect(cleanContext('x'.repeat(100000), 64)).toHaveLength(64);
  });

  test('a result of exactly max characters or fewer is returned unchanged', () => {
    expect(cleanContext('abc', 3)).toBe('abc');
    expect(cleanContext('ab', 3)).toBe('ab');
    expect(cleanContext('x'.repeat(255), 256)).toBe('x'.repeat(255));
    expect(cleanContext(`ab${CUT}`, 3)).toBe(`ab${CUT}`);
  });

  test('dropping control characters alone never adds the mark', () => {
    const noise = chars(1).repeat(500);
    expect(cleanContext(`${noise}abc${noise}`, 8)).toBe('abc');
    expect(cleanContext(`${'x'.repeat(8)}${noise}`, 8)).toBe('x'.repeat(8));
    // ... and what was dropped does not count against the limit: 9 kept
    // characters among controls are still 9 characters, one too many.
    expect(cleanContext(`${noise}${'x'.repeat(9)}${noise}`, 8)).toBe(`${'x'.repeat(7)}${CUT}`);
  });

  test('truncation never leaves half of a surrogate pair', () => {
    const smile = chars(0x1f600);
    expect(cleanContext(`ab${smile}cd`, 3)).toBe(`ab${CUT}`);
    expect(cleanContext(`ab${smile}cd`, 4)).toBe(`ab${CUT}`); // 3 units would end on half of the pair
    expect(cleanContext(`ab${smile}cd`, 5)).toBe(`ab${smile}${CUT}`);
    expect(cleanContext(`ab${smile}`, 4)).toBe(`ab${smile}`);
  });

  test('anything that is not a string is the empty string', () => {
    for (const v of [undefined, null, 7, {}, ['a']]) expect(cleanContext(v, 8)).toBe('');
  });
});

describe('loadConfig', () => {
  // Imported from a per-test copy: the helper checks its own file's owner and
  // mode, and the tracked file's mode depends on the umask of the checkout.
  const load = async (world, { configPath = world.configPath, ...opts } = {}) => {
    const mod = await import(pathToFileURL(world.helper).href);
    return mod.loadConfig(configPath, { euid: process.geteuid(), ...opts });
  };

  test('returns the validated configuration', async () => {
    const world = fresh();
    expect(await load(world)).toEqual(world.config);
  });

  test('refuses when the owner is not the uid it was told to require', async () => {
    // The file, its directory and the helper are all this user's: asking for
    // another uid must refuse all three (root-owned under PAM, mine here).
    await expect(load(fresh(), { euid: process.geteuid() + 1 })).rejects.toThrow();
  });

  test('refuses a relative path, a missing file, a directory and a bad euid', async () => {
    const world = fresh();
    await expect(load(world, { configPath: 'config.json' })).rejects.toThrow();
    await expect(load(world, { configPath: path.join(world.cfgDir, 'missing.json') })).rejects.toThrow();
    await expect(load(world, { configPath: world.cfgDir })).rejects.toThrow();
    await expect(load(world, { euid: 'root' })).rejects.toThrow();
  });
});

describe('the helper source keeps one way to approve', () => {
  const src = fs.readFileSync(HELPER, 'utf8');
  test('exit code 0 is assigned in exactly one place and process.exit is never called', () => {
    expect(src.match(/exitCode\s*=\s*0\b/g)).toHaveLength(1);
    expect(src).not.toMatch(/process\.exit\s*\(/);
  });

  test.each([[HELPER], [import.meta.filename]])('%s holds no raw control, bidi or separator character', (file) => {
    const hazards = [];
    for (const ch of fs.readFileSync(file, 'utf8')) {
      const c = ch.codePointAt(0);
      if ((c < 0x20 && c !== 0x0a) || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029
        || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069)) hazards.push(c.toString(16));
    }
    expect(hazards).toEqual([]);
  });

  test('the helper source is ASCII only: the cut mark is written by number', () => {
    expect(src).toMatch(/^[\x00-\x7f]*$/);
    expect(src).toMatch(/String\.fromCharCode\(0x2026\)/);
  });

  // The privileged branch (euid 0) cannot run in an unprivileged test, so its
  // shape is pinned here instead; a rehearsal as root measures it. The socket
  // path lives in a directory the service user owns, so the kernel must check
  // the socket's permissions as that user: a symlink put there to a root-only
  // socket then fails with EACCES instead of making root write to it.
  test('the one connect call sits inside the function that drops to the service user and restores', () => {
    expect(src.match(/\bnet\.connect\(/g)).toHaveLength(1);
    const start = src.indexOf('function connectAsServiceUser(');
    expect(start).toBeGreaterThan(-1);
    const body = src.slice(start, src.indexOf('\n}\n', start));
    const steps = [
      'process.setgroups(callerIds.groups)',
      'process.setegid(callerIds.gid)',
      'process.seteuid(serviceUser)',
      'net.connect(',
      'finally',
      'process.seteuid(0)',
      'process.setegid(0)',
      'process.setgroups([0])',
    ];
    const at = steps.map((s) => body.indexOf(s));
    expect(at.map((i, n) => (i < 0 ? `missing: ${steps[n]}` : 'ok'))).toEqual(steps.map(() => 'ok'));
    for (const s of steps) expect(body.split(s).length - 1, s).toBe(1);
    expect(at).toEqual([...at].sort((a, b) => a - b));
  });

  test('the caller\'s gid and groups are taken before the run sets its own', () => {
    const own = src.indexOf('process.setgid(0)');
    expect(own).toBeGreaterThan(-1);
    expect(src.indexOf('process.getgid()')).toBeGreaterThan(-1);
    expect(src.indexOf('process.getgid()')).toBeLessThan(own);
    expect(src.indexOf('process.getgroups()')).toBeGreaterThan(-1);
    expect(src.indexOf('process.getgroups()')).toBeLessThan(own);
  });

  test('the guard sets the exit code to 1 first', () => {
    const guard = src.slice(src.indexOf('if (isMainScript()'));
    const firstStatement = guard.slice(guard.indexOf('{') + 1).split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('//'));
    expect(firstStatement).toBe('process.exitCode = 1;');
  });
});
