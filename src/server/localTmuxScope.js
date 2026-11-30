import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// The Host Shell's tmux server used to be auto-started by the attaching pty
// client, which left it inside tmuxifier.service's cgroup — daemonizing
// reparents to pid 1 but never leaves a cgroup, so systemd's default
// KillMode=control-group killed the server (and every pane in it) on every
// service restart, including the deploy recipe's own restart step. Ensuring
// the session exists *detached* under `systemd-run --scope` before the pty
// attaches puts the server in its own transient scope: the restart still
// kills the pty client, but the session survives and the next viewer
// reattaches — exactly the remote-box model, where ssh dies and the box's
// tmux lives on.
//
// Everything here is best-effort. A host without systemd-run (or a transient
// failure) falls back to the old auto-start path: the terminal always opens,
// only restart-survival is lost.
//
// Two forms, chosen by `mode` (config.hostRunner):
//   - `direct` (the default, and the root form): the scope above. A scope moves
//     only the cgroup; the process keeps the caller's mount namespace and
//     NoNewPrivs.
//   - `user-manager` (the sandboxed form): the server runs under a sandboxed
//     unit, where a scope is no way out (measured fact F4: the shell stays on
//     the read-only filesystem and `sudo` is refused). The session is created
//     by a transient SERVICE of the service user's own systemd manager, through
//     hostRunner.js (`Type=forking`: tmux's `new-session -d` daemonizes and the
//     client exits at once). The server's pty then only ATTACHES
//     (sessions.openLocal's `attachOnly`) and never creates: a session the
//     server created directly would be a confined shell that looks normal.
//     Nothing falls back (fact F5): a failure comes back as one line in
//     `error`, which /term shows the operator, and the next viewer tries
//     again. The tmux socket directory (`<TMUX_TMPDIR or /tmp>/tmux-<uid>`) is
//     checked first, because a session created outside can never be attached
//     when the directory is not bound into the sandbox.

export function buildHasSessionArgv(session) {
  // `=` pins the target to an exact name; a bare name prefix-matches.
  return ['tmux', ['has-session', '-t', `=${session}`]];
}

// The detached new-session, without any wrapper: what the host runner starts
// (user-manager) and what the scoped form wraps (direct). `-u` and the shell
// command mirror openLocal's `new-session -A` argv (sessions.js), so the
// session created here is byte-identical to the one the pty would have made.
export function buildNewSessionArgv(session, shell) {
  const args = ['-u', 'new-session', '-d', '-s', session];
  if (shell === 'omz') args.push('exec zsh');
  else if (shell === 'omb') args.push('exec bash');
  return ['tmux', args];
}

export function buildScopedNewSessionArgv(session, shell) {
  // --scope keeps the caller's environment and only moves the cgroup — the
  // move is the entire point. --collect reaps a failed or emptied scope.
  const args = [
    '--scope', '--collect', '--quiet',
    '--description=tmuxifier host-shell tmux server',
    '--',
    // -u and the shell command mirror openLocal's attach argv (sessions.js),
    // so the session ensure() creates is byte-identical to the one the pty
    // would have created via new-session -A.
    'tmux', '-u', 'new-session', '-d', '-s', session,
  ];
  if (shell === 'omz') args.push('exec zsh');
  else if (shell === 'omb') args.push('exec bash');
  return ['systemd-run', args];
}

// The tmux server socket's directory, as tmux itself names it. Under the
// sandbox it is visible only when the deployment bound it in (docs/DEPLOY.md).
const defaultSocketDirExists = (env) => () =>
  fs.existsSync(path.join(env.TMUX_TMPDIR || '/tmp', `tmux-${process.getuid()}`));

export const HOST_SHELL_SOCKET_DIR_MISSING =
  'the tmux socket directory is not visible to the service: create it (docs/DEPLOY.md, "Install the service") and restart the service';

const defaultExec = (cmd, args, opts) => new Promise((resolve, reject) => {
  execFile(cmd, args, opts, (err) => (err ? reject(err) : resolve()));
});

export function createLocalTmuxScope({
  session = 'local', exec = defaultExec, env = process.env, log = (msg) => console.error(msg),
  mode = 'direct', hostRunner = null, socketDirExists = defaultSocketDirExists(env),
} = {}) {
  const userManager = mode === 'user-manager';
  if (userManager && !hostRunner) throw new Error('user-manager mode needs a host runner');
  let disabled = false; // systemd-run proven absent — stop probing per viewer
  let inflight = null; // concurrent viewers share one ensure

  // Sandboxed form. Nothing here falls back and nothing is remembered, so the
  // operator's fix (lingering, the bound socket directory) takes effect on the
  // next viewer without a restart.
  async function runViaHostRunner(shell) {
    if (!socketDirExists()) return { created: false, error: HOST_SHELL_SOCKET_DIR_MISSING };
    const [hasCmd, hasArgs] = buildHasSessionArgv(session);
    try {
      await exec(hasCmd, hasArgs, { env });
      return { created: false };
    } catch {
      // No session (or no server yet) — start it outside the sandbox.
    }
    const [cmd, args] = buildNewSessionArgv(session, shell);
    try {
      await hostRunner.start([cmd, ...args], { forking: true });
      return { created: true };
    } catch (err) {
      return { created: false, error: err?.message || String(err) };
    }
  }

  async function run(shell) {
    if (userManager) return runViaHostRunner(shell);
    const [hasCmd, hasArgs] = buildHasSessionArgv(session);
    try {
      await exec(hasCmd, hasArgs, { env });
      return { created: false };
    } catch {
      // No session (or no server yet) — create it inside its own scope.
    }
    if (disabled) return { created: false };
    const [cmd, args] = buildScopedNewSessionArgv(session, shell);
    try {
      await exec(cmd, args, { env });
      return { created: true };
    } catch (err) {
      if (err?.code === 'ENOENT') disabled = true;
      log(`local tmux scope unavailable (${err?.message || err}); host-shell sessions will not survive restarts`);
      return { created: false };
    }
  }

  function ensure(shell) {
    if (!inflight) {
      inflight = run(shell).finally(() => { inflight = null; });
    }
    return inflight;
  }

  return { ensure };
}
