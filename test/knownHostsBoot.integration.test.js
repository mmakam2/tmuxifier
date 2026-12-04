import { test, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// The real entrypoint, for the one start that must not happen: the sandboxed server (user-manager)
// finds no data/known_hosts, and the service user's ~/.ssh/known_hosts cannot be copied. Going on
// would let ssh create the data file itself and trust every box again with nobody told, so the
// process prints one line and exits 1 before it builds anything. That is also why this test is
// safe to run anywhere: the server never gets as far as a tmux call, an ssh or a listener.
// (The start that does copy is knownHostsSeed.test.js; index.js's order is knownHostsWiring.)

// config.json and .env are read from the working directory: a temp one keeps the developer's
// own configuration out of this start (as test/bootExit.test.js does).
const entry = fileURLToPath(new URL('../src/server/index.js', import.meta.url));
const made = [];
afterEach(() => { for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

function start(env, cwd) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [entry], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 15_000);
    child.on('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal, out, err }); });
  });
}

test('a known_hosts that cannot be copied stops the start with one line, and nothing is left in data/', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kh-boot-'));
  made.push(root);
  const home = path.join(root, 'home');
  const src = path.join(home, '.ssh', 'known_hosts');
  fs.mkdirSync(src, { recursive: true }); // a directory where the file should be
  const dataDir = path.join(root, 'data');

  const res = await start({
    PATH: process.env.PATH,
    HOME: home,
    TMUX_TMPDIR: root,
    TMUXIFIER_HOST_RUNNER: 'user-manager',
    TMUXIFIER_DATA_DIR: dataDir,
    TMUXIFIER_PASSWORD_HASH: 'unused-the-start-stops-first',
    TMUXIFIER_COOKIE_SECRET: 'boot-test',
    TMUXIFIER_AUTH_MODE: 'password',
    TMUXIFIER_BIND: '127.0.0.1',
    TMUXIFIER_PORT: '0',
  }, root);

  expect(res.signal).toBeNull();
  expect(res.code).toBe(1);
  const lines = res.err.split('\n').filter(Boolean);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toBe(
    `could not copy ${src} to ${path.join(dataDir, 'known_hosts')}: EISDIR. Copy it by hand, or create an empty ${path.join(dataDir, 'known_hosts')} to start with no known hosts.`,
  );
  expect(res.out).toBe('');
  // Only the control-socket directory, made before the copy; no known_hosts, no temp file.
  expect(fs.readdirSync(dataDir)).toEqual(['cm']);
}, 30_000);
