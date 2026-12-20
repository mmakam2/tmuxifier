import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// The HOST side of the e2e server's isolation. localBox.js isolates the box the
// suite talks to; this isolates the Tmuxifier server itself, which used to run
// with the runner's own environment and so acted as the runner:
//
//  - its Host Shell ran `tmux new-session -A -s local` on the runner's DEFAULT
//    tmux server: it attached to a live `local` session, or started a tmux
//    server that outlived the suite. One started from a "no new privileges"
//    context was later adopted by the sandboxed service as its Host Shell, and
//    `sudo` there was refused until that server was ended.
//  - its Host Shell sampler read the runner's real tmux and ~/.tmuxifier-agent,
//    so the operator's own agents showed up in the suite's counts.
//  - `knownHosts.forget` ran `ssh-keygen -R` against the runner's real
//    ~/.ssh/known_hosts.
//
// Two facts shape the fix, both measured:
//
//  1. With TMUX set, tmux ignores TMUX_TMPDIR. A suite run from inside tmux
//     (an agent in the Host Shell, say) hands the server a TMUX that names the
//     runner's live server, so TMUX and TMUX_PANE must go, and TMUX_TMPDIR must
//     name a directory that EXISTS: tmux 3.6 falls back to /tmp/tmux-<uid> when
//     it does not.
//  2. OpenSSH takes `~` from the passwd entry, not from $HOME. A private HOME
//     moves everything the server finds through os.homedir() and every shell
//     script it runs, but not ssh's known_hosts, keys or config, nor
//     ssh-keygen's default file. So ssh gets a `Host *` block in the suite's
//     config, and `ssh-keygen -R` gets a shim on the server's PATH that adds
//     `-f <fixture known_hosts>`.
//
// And one that shapes the guard's own read of the runner's tmux servers:
//
//  3. A tmux client that is not in UTF-8 mode (no UTF-8 in LC_ALL, LC_CTYPE or
//     LANG, as in a login shell from `runuser -l`) prints `_` for every tab and
//     every non-ASCII byte of a format's output: tmux 3.6 gives `$0_first` for
//     `#{session_id}\t#{session_name}`. The snapshot therefore passes `-u`, as
//     the OSC reporter and the OpenCode plugin do for the same reason.

// Every variable that can point a tmux, or a tmux config, at the runner's own server: the two
// tmux sets itself (fact 1), and the four oh-my-tmux exports into every shell under it. Its
// config sets TMUX_SOCKET only when that is empty and then runs `tmux -S "$TMUX_SOCKET"`, so a
// private server that inherited it re-applied the config to the runner's server (#64).
export const RUNNER_TMUX_ENV = ['TMUX', 'TMUX_PANE', 'TMUX_SOCKET', 'TMUX_CONF', 'TMUX_CONF_LOCAL', 'TMUX_PROGRAM'];

const DROPPED_ENV = [
  ...RUNNER_TMUX_ENV,
  'SSH_AUTH_SOCK',                // the runner's agent keys are not the suite's
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', // derived from HOME when unset
];

// Where the runner's own tmux servers listen: the one it is inside (TMUX), the
// one its TMUX_TMPDIR names, and the /tmp default. Read only, never targeted.
export function runnerTmuxSockets(env = process.env, uid = process.getuid()) {
  const out = [];
  const tmux = typeof env.TMUX === 'string' ? env.TMUX.split(',')[0] : '';
  if (tmux) out.push(tmux);
  if (env.TMUX_TMPDIR) out.push(path.join(env.TMUX_TMPDIR, `tmux-${uid}`, 'default'));
  out.push(path.join('/tmp', `tmux-${uid}`, 'default'));
  return [...new Set(out.map((p) => path.resolve(p)))];
}

// Refuses a TMUX_TMPDIR that is (or contains the socket directory of) one of the
// runner's own servers. Everything that kills a tmux server here asks first.
export function assertPrivateTmuxDir(dir, env = process.env, uid = process.getuid()) {
  if (typeof dir !== 'string' || !dir) throw new Error('no private tmux directory given');
  const socketDir = path.resolve(dir, `tmux-${uid}`);
  for (const sock of runnerTmuxSockets(env, uid)) {
    if (path.dirname(sock) === socketDir) {
      throw new Error(`refusing to treat ${dir} as private: the runner's tmux server ${sock} lives there`);
    }
  }
}

function withoutTmux(base = process.env) {
  const env = { ...base };
  for (const key of RUNNER_TMUX_ENV) delete env[key];
  return env;
}

// Ends every tmux server whose socket is in `<tmuxTmpdir>/tmux-<uid>/`, always
// by explicit -S. Removing a socket directory does not stop its server.
export function killPrivateTmuxServers(tmuxTmpdir) {
  assertPrivateTmuxDir(tmuxTmpdir);
  const socketDir = path.join(tmuxTmpdir, `tmux-${process.getuid()}`);
  let names = [];
  try { names = fs.readdirSync(socketDir); } catch { return; }
  for (const name of names) {
    const sock = path.join(socketDir, name);
    try {
      if (!fs.lstatSync(sock).isSocket()) continue;
      execFileSync('tmux', ['-S', sock, 'kill-server'], { env: withoutTmux(), stdio: 'ignore', timeout: 5000 });
    } catch { /* not running */ }
  }
}

// Ends every ssh ControlMaster whose socket is in `controlDir`. A master
// started with ControlPersist outlives the server that started it.
export function stopControlMasters(controlDir) {
  let names = [];
  try { names = fs.readdirSync(controlDir); } catch { return; }
  for (const name of names) {
    const sock = path.join(controlDir, name);
    try {
      if (!fs.lstatSync(sock).isSocket()) continue;
      // `%` is a ControlPath token; the literal path must not be expanded.
      execFileSync('ssh', ['-F', '/dev/null', '-o', `ControlPath=${sock.replace(/%/g, '%%')}`, '-O', 'exit', 'e2e'], { stdio: 'ignore', timeout: 5000 });
    } catch { /* already gone */ }
  }
}

function realSshKeygen() {
  const found = execFileSync('sh', ['-c', 'command -v ssh-keygen'], { encoding: 'utf8' }).trim();
  if (!path.isAbsolute(found)) throw new Error(`ssh-keygen not found on PATH (got ${JSON.stringify(found)})`);
  return found;
}

const shq = (s) => {
  if (s.includes("'")) throw new Error(`path with a quote: ${s}`);
  return `'${s}'`;
};

// A private host for the e2e server: HOME (with fixture rc files and an empty
// ~/.ssh), a tmux socket directory, and the ssh-keygen shim. `identityFile` is
// the key the `Host *` block offers (the fixture box's own).
export async function createE2eHost({ identityFile }) {
  if (!identityFile) throw new Error('createE2eHost needs the fixture identityFile');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmuxifier-e2e-host-'));
  const home = path.join(dir, 'home');
  const sshDir = path.join(home, '.ssh');
  fs.mkdirSync(sshDir, { recursive: true, mode: 0o700 });
  const knownHosts = path.join(sshDir, 'known_hosts');
  fs.writeFileSync(knownHosts, '', { mode: 0o600 });
  // A deterministic Host Shell, as localBox.js gives the box: no framework, no
  // updater prompt, nothing of the runner's rc files.
  fs.writeFileSync(path.join(home, '.zshrc'), "PROMPT='e2e-host %# '\n");
  fs.writeFileSync(path.join(home, '.bashrc'), "PS1='e2e-host \\$ '\n");
  fs.writeFileSync(path.join(home, '.profile'), '');

  const tmuxTmpdir = path.join(dir, 'tmux');
  fs.mkdirSync(tmuxTmpdir, { mode: 0o700 }); // must exist: fact 1
  assertPrivateTmuxDir(tmuxTmpdir);

  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(binDir);
  fs.writeFileSync(path.join(binDir, 'ssh-keygen'), [
    '#!/bin/sh',
    '# e2e: ssh-keygen reads the passwd home, not $HOME, so the server\'s bare',
    '# `ssh-keygen -R <host>` (knownHosts.js) is pointed at the fixture file.',
    `if [ "\${1-}" = -R ]; then exec ${shq(realSshKeygen())} -f ${shq(knownHosts)} "$@"; fi`,
    `exec ${shq(realSshKeygen())} "$@"`,
    '',
  ].join('\n'), { mode: 0o755 });

  return {
    dir,
    home,
    tmuxTmpdir,
    knownHosts,
    // The server's environment: `base` (never mutated) minus the runner's tmux
    // and agent, with the private HOME, socket directory and shim.
    env(base = process.env) {
      const env = { ...base };
      for (const key of DROPPED_ENV) delete env[key];
      env.HOME = home;
      env.ZDOTDIR = home;
      env.TMUX_TMPDIR = tmuxTmpdir;
      env.PATH = base.PATH ? `${binDir}${path.delimiter}${base.PATH}` : binDir;
      return env;
    },
    // Appended LAST to the suite's ssh config: ssh keeps the first value it
    // obtains, so the fixture's own Host blocks above keep theirs, and every
    // other host gets these instead of the passwd home's files (fact 2).
    sshConfigBlock() {
      return [
        '',
        '# e2e: every host the blocks above do not name (fact 2 in test/helpers/e2eHost.js).',
        'Host *',
        `  UserKnownHostsFile ${knownHosts}`,
        `  IdentityFile ${identityFile}`,
        '  IdentitiesOnly yes',
        '  IdentityAgent none',
        '',
      ].join('\n');
    },
    async cleanup() {
      killPrivateTmuxServers(tmuxTmpdir);
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

// What the guard compares: the runner's ~/.ssh (by the passwd home, as ssh
// finds it; size and mtime, so no key is ever read) and the sessions of each of
// its tmux servers (null where none runs). Read only.
export function snapshotHostState({
  sshDir = path.join(os.userInfo().homedir, '.ssh'),
  sockets = runnerTmuxSockets(),
  env = process.env,
} = {}) {
  const ssh = {};
  let names = [];
  try { names = fs.readdirSync(sshDir); } catch { /* no ~/.ssh */ }
  for (const name of names) {
    try {
      const st = fs.lstatSync(path.join(sshDir, name));
      ssh[name] = st.isFile() ? `${st.size}:${st.mtimeMs}` : st.isDirectory() ? 'dir' : `mode:${st.mode}`;
    } catch { /* raced away */ }
  }
  const tmux = {};
  for (const sock of sockets) {
    try {
      // `-u`: fact 3. The runner's locale must not decide what a line holds.
      const out = execFileSync('tmux', ['-u', '-S', sock, 'list-sessions', '-F', '#{session_id}\t#{session_name}'],
        { env: withoutTmux(env), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 });
      tmux[sock] = out.split('\n').filter(Boolean).map((line) => {
        const [id, ...rest] = line.split('\t');
        return { id, name: rest.join('\t') };
      });
    } catch {
      tmux[sock] = null; // no server there
    }
  }
  return { sshDir, ssh, tmux };
}

// What changed between two snapshots that the suite could have caused: a file
// in ~/.ssh that appeared, changed or went, a tmux server that appeared, a
// session that appeared. A session that ended is not counted.
export function hostStateChanges(before, after) {
  const out = [];
  const files = new Set([...Object.keys(before.ssh), ...Object.keys(after.ssh)]);
  for (const name of [...files].sort()) {
    const b = before.ssh[name];
    const a = after.ssh[name];
    if (b === a) continue;
    const what = b === undefined ? 'appeared' : a === undefined ? 'was removed' : 'changed';
    out.push(`${path.join(after.sshDir, name)} ${what}`);
  }
  for (const [sock, a] of Object.entries(after.tmux)) {
    if (!a) continue;
    const b = before.tmux[sock];
    const names = (list) => list.map((s) => `'${s.name}'`).join(', ');
    if (!b) {
      out.push(`a tmux server appeared at ${sock} with session(s) ${names(a)}`);
      continue;
    }
    const added = a.filter((s) => !b.some((x) => x.id === s.id));
    if (added.length) out.push(`the tmux server at ${sock} gained session(s) ${names(added)}`);
  }
  return out;
}
