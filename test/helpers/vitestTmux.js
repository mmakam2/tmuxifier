import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { RUNNER_TMUX_ENV, assertPrivateTmuxDir, killPrivateTmuxServers } from './e2eHost.js';

// vitest's global setup (vitest.config.js): no test reaches the runner's tmux server (#64).
//
// `npm test` is often run from a shell inside tmux, and every test worker inherits that shell's
// environment. Two ways out of it were live before this:
//  - a tmux call with no environment of its own went to the runner's DEFAULT server. That
//    includes a Host Shell PTY opened with `process.env`: node-pty drops TMUX and TMUX_PANE
//    itself, so it lands on the default server even from inside another one.
//  - a private server that inherited TMUX_SOCKET and read the runner's ~/.tmux.conf had that
//    config (oh-my-tmux) re-apply itself to the runner's server.
//
// So, before any worker starts, the variables go and TMUX_TMPDIR names a directory of the
// suite's own. It must exist, and its socket path must fit: tmux falls back to /tmp/tmux-<uid>,
// the runner's server, when it cannot use it.
//
// This is the net, not the isolation. HOME is still the runner's, so a tmux started here reads
// the runner's config. A test that needs a tmux server makes its own, with its own HOME
// (test/helpers/workerBench.js, or localBox.js for one behind ssh), and a server left running
// in the suite's directory fails the run.

const SOCKET_PATH_MAX = 107; // sun_path, less its NUL

export function isolateTmux(env = process.env, { tmp = os.tmpdir() } = {}) {
  const socketDir = `tmux-${process.getuid()}`;
  const dir = fs.mkdtempSync(path.join(tmp, 'tmuxifier-vitest-tmux-'));
  try {
    const sock = path.join(fs.realpathSync(dir), socketDir, 'default');
    if (Buffer.byteLength(sock) > SOCKET_PATH_MAX) {
      throw new Error(`${sock} is too long for a tmux socket, and tmux would fall back to /tmp; run the suite with a shorter TMPDIR`);
    }
    assertPrivateTmuxDir(dir, env);
  } catch (e) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  }

  const saved = {};
  for (const key of [...RUNNER_TMUX_ENV, 'TMUX_TMPDIR']) {
    if (key in env) saved[key] = env[key];
    delete env[key];
  }
  env.TMUX_TMPDIR = dir;

  // The sessions of every server still listening in `dir`, by explicit socket.
  function leftRunning() {
    let names = [];
    try { names = fs.readdirSync(path.join(dir, socketDir)); } catch { return []; }
    return names.flatMap((name) => {
      try {
        const out = execFileSync('tmux', ['-S', path.join(dir, socketDir, name), 'list-sessions', '-F', '#{session_name}'],
          { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 });
        return [`${name} (${out.split('\n').filter(Boolean).join(', ')})`];
      } catch { return []; } // a socket with no server behind it
    });
  }

  return {
    dir,
    finish() {
      const left = leftRunning();
      // The environment first: killPrivateTmuxServers refuses a directory the runner's own
      // environment names, and until it is given back that is this one.
      delete env.TMUX_TMPDIR;
      Object.assign(env, saved);
      killPrivateTmuxServers(dir);
      fs.rmSync(dir, { recursive: true, force: true });
      if (left.length) {
        throw new Error(`a test left a tmux server running, without an environment of its own: ${left.join('; ')}. Give it one (test/helpers/workerBench.js).`);
      }
    },
  };
}

export default function setup() {
  const iso = isolateTmux();
  return () => iso.finish();
}
