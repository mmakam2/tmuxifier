import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';
import { createAgentMailListener } from '../../src/server/agentMailListener.js';
import { createMailHarness } from './agentMailHarness.js';

// The bench of the box-side `tmx` suites (test/agentMailTmx.test.js, test/agentMailTmxFiles.test.js):
// the real script (src/server/assets/tmuxifier-mail.sh) run by a real shell against the real
// listener and hub. The listener is box `o` (`orders`), so the script speaks as orders/main. On
// PATH: a fake `tmux` that answers only the exact session lookup the script must make (never the
// host's tmux server), and a `curl` shim that logs its argv (one line per call) and execs the real
// curl, so a test can count requests and prove a message body never reaches curl's argv.
//
// TMX_TEST_SHELL picks the shell (default /bin/sh), e.g. TMX_TEST_SHELL='bash --posix' or
// TMX_TEST_SHELL='busybox sh'.
//
// createTmxBench() is a suite's beforeEach: it returns the bench `t` (h, dir, bin, sock, curlLog,
// listener, extra, children, and env/start/run/curlCalls bound to them). `t.cleanup()` is its
// afterEach: it kills every child's process group, closes `t.listener` and every listener in
// `t.extra`, and removes the harness and the temp dir. A test that replaces the listener sets
// `t.listener` before cleanup.

export const SCRIPT = fileURLToPath(new URL('../../src/server/assets/tmuxifier-mail.sh', import.meta.url));
export const which = (tool) => execFileSync('/bin/sh', ['-c', 'command -v "$1"', 'sh', tool]).toString().trim();
// Resolved now: some tests run the script with a PATH that holds neither the shell nor curl.
export const SHELL = (process.env.TMX_TEST_SHELL || '/bin/sh').split(' ').map((a, i) => (i === 0 ? which(a) : a));
export const REAL_CURL = which('curl');

export function writeExe(file, text) {
  fs.writeFileSync(file, text, { mode: 0o755 });
}

export async function until(fn, ms = 4000) {
  const end = Date.now() + ms;
  while (!(await fn())) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 10));
  }
}
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A socket file nothing listens on, as the box-side file is after its ssh master went away: a
// process binds it and is killed before it can remove it.
export async function staleSocket(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const child = spawn(process.execPath, ['-e', 'require("node:net").createServer().listen(process.argv[1])', file], { stdio: 'ignore' });
  const gone = new Promise((resolve) => child.on('close', resolve));
  await until(() => fs.existsSync(file));
  child.kill('SIGKILL');
  await gone;
  expect(fs.lstatSync(file).isSocket()).toBe(true);
}

export async function createTmxBench() {
  const t = {};
  const h = await createMailHarness({ holdMs: 60_000 });
  // b may write to o as well, so a hook-wait on o/main can be sent mail.
  await h.setPolicy('o', { send: true, sendTo: ['b'], receive: true, receiveFrom: ['b'] });
  await h.setPolicy('b', { send: true, sendTo: ['o'], receive: true, receiveFrom: ['o'] });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmx-t-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const sock = path.join(dir, 's', 'sock');
  const curlLog = path.join(dir, 'curl.log');
  writeExe(path.join(bin, 'tmux'), [
    '#!/bin/sh',
    // Only the exact lookup the brief names; anything else fails, as tmux outside a pane would.
    "[ \"$#\" = 5 ] && [ \"$1\" = display-message ] && [ \"$2\" = -p ] && [ \"$3\" = -t ] && [ \"$4\" = '%3' ] && [ \"$5\" = '#{session_name}' ] || exit 1",
    "printf '%s\\n' main",
    '',
  ].join('\n'));
  writeExe(path.join(bin, 'curl'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${curlLog}'\nexec '${REAL_CURL}' "$@"\n`);
  const children = [];
  Object.assign(t, {
    h,
    dir,
    bin,
    sock,
    curlLog,
    listener: createAgentMailListener({ hub: h.hub, boxId: 'o', socketPath: sock }),
    extra: [],
    children,
  });

  t.env = (over = {}) => {
    const e = {
      HOME: dir,
      PATH: `${bin}:/usr/bin:/bin`,
      TMUX: '/tmp/tmux-0/default,1,0',
      TMUX_PANE: '%3',
      TMUXIFIER_MAIL_SOCK: sock,
      TMUXIFIER_MAIL_TEST_SLEEP: '0.05',
      ...over,
    };
    for (const k of Object.keys(e)) if (e[k] === undefined) delete e[k];
    return e;
  };

  // Starts the script; `done` resolves with { code, signal, stdout, stderr, ms }. Each child leads
  // its own process group, so a test (and cleanup) can kill it together with its curl.
  t.start = (args, { env: e = t.env(), stdin = '', cwd } = {}) => {
    const t0 = Date.now();
    const child = spawn(SHELL[0], [...SHELL.slice(1), SCRIPT, ...args], { env: e, detached: true, cwd });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.stdin.on('error', () => {}); // a path that never reads stdin
    child.stdin.end(stdin);
    child.done = new Promise((resolve) => {
      child.on('error', (err) => resolve({ code: null, signal: null, stdout, stderr: `spawn failed: ${err.message}`, ms: 0 }));
      child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr, ms: Date.now() - t0 }));
    });
    children.push(child);
    return child;
  };
  t.run = (args, opts) => t.start(args, opts).done;

  t.curlCalls = () => (fs.existsSync(curlLog) ? fs.readFileSync(curlLog, 'utf8').split('\n').filter(Boolean) : []);

  t.cleanup = async () => {
    for (const c of children) {
      if (c.exitCode === null && c.signalCode === null) {
        try { process.kill(-c.pid, 'SIGKILL'); } catch { /* gone */ }
      }
    }
    await Promise.all(children.map((c) => c.done));
    for (const l of [t.listener, ...t.extra]) await l.close();
    await h.cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return t;
}
