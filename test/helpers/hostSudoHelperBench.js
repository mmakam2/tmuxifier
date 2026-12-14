// What the tests of the root-run sudo helper share: a fresh world per run (a
// short temp dir holding a config dir, a state dir, the socket path and a COPY
// of the helper), the helper spawned the way `pam_exec` spawns it, a real unix
// socket peer standing in for the Tmuxifier server, and a fixture
// authenticator that signs what the peer is asked.
//
// The copy is owned by this user and not writable by group or others because
// the helper refuses to run from a file that is (a checkout made under umask
// 002 gives the tracked file mode 664). The temp dir is short because unix
// socket paths stop near 100 bytes.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { expect } from 'vitest';
import { makeAssertion, makeAuthenticator } from './webauthnFixtures.js';

export const HELPER = path.resolve(import.meta.dirname, '../../deploy/tmuxifier-sudo-helper.mjs');
export const RP = 'localhost';
export const ORIGIN = 'http://localhost';
export const SERVICE_USER = os.userInfo().username;
export const authenticator = makeAuthenticator();

// Everything a test registers to be undone; the test file runs `runCleanups`
// after each test.
export const cleanups = [];
export async function runCleanups() {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
}

export const credentialOf = (auth, extra = {}) => ({
  id: auth.id, label: 'laptop', alg: -7, jwk: auth.publicKey.export({ format: 'jwk' }), ...extra,
});

// A fresh world for one run: its own temp dir with a 0700 config dir, a 0700
// state dir, the socket path and a copy of the helper at mode 0644. The once-
// per-`sudo` mark is keyed by the parent process, and every run's parent here
// is the test runner, so a shared state dir would make a second test's run
// look like a retry: nothing is shared.
export function makeWorld() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cfgDir = path.join(dir, 'cfg');
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(cfgDir, { mode: 0o700 });
  fs.mkdirSync(stateDir, { mode: 0o700 });
  const helper = path.join(dir, 'helper.mjs');
  fs.copyFileSync(HELPER, helper);
  fs.chmodSync(helper, 0o644);
  return {
    dir, cfgDir, stateDir, helper,
    socketPath: path.join(dir, 's'),
    configPath: path.join(cfgDir, 'config.json'),
  };
}

// What pam_exec hands the helper, and nothing else (M8).
export const pamEnv = (over = {}) => ({
  PAM_RUSER: SERVICE_USER, PAM_SERVICE: 'sudo', PAM_TTY: '/dev/pts/9', PAM_TYPE: 'auth', PAM_USER: SERVICE_USER, ...over,
});

// `{ code, signal, stdout, stderr, ms }`. The default deadline is short so a
// helper that hangs fails the test in seconds, not after the real 60 s.
export async function runHelper(world, { env = pamEnv(), args } = {}) {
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

// A listener on the world's socket path. `handler(req, reply, sock)` gets each
// request object; `reply` writes an object as one JSON line, or a string raw.
export async function peer(world, handler = () => {}) {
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
export function answerFor(req, { signCount = 1, auth = authenticator, ...over } = {}) {
  const a = makeAssertion({
    authenticator: auth, challenge: Buffer.from(req.nonce, 'base64url'), origin: ORIGIN, rpId: req.rpId, signCount, ...over,
  });
  const { clientDataJSON, authenticatorData, signature } = a.response;
  return { v: 1, status: 'answer', id: a.id, clientDataJSON, authenticatorData, signature };
}

export const approver = () => (req, reply) => reply(answerFor(req));
