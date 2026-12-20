import { test, expect, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isolateTmux } from './helpers/vitestTmux.js';
import { RUNNER_TMUX_ENV, createE2eHost } from './helpers/e2eHost.js';

// The suite's own promise: no test reaches the tmux server of whoever runs it (#64). The first
// two tests ask it of THIS worker, so they hold only while vitest.config.js names the global
// setup; the rest drive that setup on a made-up environment.

const uid = process.getuid();
const cleanups = [];
afterEach(() => { for (const fn of cleanups.splice(0).reverse()) fn(); });

// An environment such as a shell inside an oh-my-tmux session hands `npm test`. The sockets it
// names are in a temp directory and no server listens there.
function runnerEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmuxifier-runner-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sock = path.join(dir, `tmux-${uid}`, 'default');
  return {
    PATH: process.env.PATH, HOME: dir, TMUX_TMPDIR: dir,
    TMUX: `${sock},1,0`, TMUX_PANE: '%0', TMUX_SOCKET: sock,
    TMUX_CONF: `${dir}/.tmux.conf`, TMUX_CONF_LOCAL: `${dir}/.tmux.conf.local`, TMUX_PROGRAM: '/usr/bin/tmux',
  };
}

const start = (env) => execFileSync('tmux', ['-f', '/dev/null', 'new-session', '-d', '-s', 'stray', 'exec sleep 60'], { env });

test('a test worker carries none of the variables that name the runner\'s tmux', () => {
  expect(RUNNER_TMUX_ENV.filter((k) => k in process.env)).toEqual([]);
});

test('a bare tmux in a test worker lands in the suite\'s own socket directory', () => {
  const dir = process.env.TMUX_TMPDIR;
  expect(dir).toMatch(/\/tmuxifier-vitest-tmux-[^/]+$/);
  expect(fs.statSync(dir).isDirectory()).toBe(true); // tmux falls back to /tmp when it is missing
  start(process.env);
  try {
    const sock = execFileSync('tmux', ['display-message', '-p', '-t', '=stray:', '#{socket_path}'], { encoding: 'utf8' }).trim();
    expect(sock).toBe(path.join(fs.realpathSync(dir), `tmux-${uid}`, 'default'));
  } finally {
    execFileSync('tmux', ['kill-session', '-t', '=stray']);
  }
});

test('isolateTmux drops every runner variable, names an existing directory, and gives the environment back', () => {
  const env = runnerEnv();
  const before = { ...env };
  const iso = isolateTmux(env);
  expect(RUNNER_TMUX_ENV.filter((k) => k in env)).toEqual([]);
  expect(env.TMUX_TMPDIR).toBe(iso.dir);
  expect(iso.dir).not.toBe(before.TMUX_TMPDIR);
  expect(fs.statSync(iso.dir).mode & 0o777).toBe(0o700);
  expect(env.HOME).toBe(before.HOME);
  iso.finish();
  expect(env).toEqual(before);
  expect(fs.existsSync(iso.dir)).toBe(false);
});

test('a server a test left running is ended, and fails the run by name', () => {
  const env = runnerEnv();
  const iso = isolateTmux(env);
  start(env);
  const pid = Number(execFileSync('tmux', ['display-message', '-p', '-t', '=stray:', '#{pid}'], { env, encoding: 'utf8' }));
  expect(() => iso.finish()).toThrow(/left a tmux server running.*stray/s);
  expect(fs.existsSync(iso.dir)).toBe(false);
  return expect.poll(() => { try { process.kill(pid, 0); return 'alive'; } catch { return 'gone'; } }, { timeout: 5000 }).toBe('gone');
});

test('a temp directory too long for a socket path is refused, not left to tmux\'s fallback to /tmp', () => {
  const env = runnerEnv();
  const before = { ...env };
  const long = path.join(env.HOME, 'x'.repeat(90));
  fs.mkdirSync(long);
  expect(() => isolateTmux(env, { tmp: long })).toThrow(/too long/);
  expect(env).toEqual(before);
  expect(fs.readdirSync(long)).toEqual([]);
});

test('the e2e server\'s environment carries none of them either', async () => {
  const h = await createE2eHost({ identityFile: '/nonexistent/id' });
  try {
    const env = h.env(runnerEnv());
    expect(RUNNER_TMUX_ENV.filter((k) => k in env)).toEqual([]);
    expect(env.TMUX_TMPDIR).toBe(h.tmuxTmpdir);
  } finally { await h.cleanup(); }
});
