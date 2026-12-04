import path from 'node:path';

// SSH connection multiplexing. When a control directory is configured, every
// probe and terminal for a given box shares one persistent master connection
// instead of opening a fresh TCP+auth handshake each time. ControlPath uses the
// %C token (a hash of user/host/port) so the probe and the live terminal land
// on the same socket, and the master is authenticated once — so repeated probes
// no longer count against the box's sshd MaxStartups limit.
function controlArgs(opts = {}) {
  if (!opts.controlDir) return [];
  const controlPath = path.join(opts.controlDir, '%C');
  const persist = opts.controlPersist != null ? String(opts.controlPersist) : '60';
  return [
    '-o', 'ControlMaster=auto',
    '-o', `ControlPath=${controlPath}`,
    '-o', `ControlPersist=${persist}`,
  ];
}

// The one authoritative statement of the session-name rule. sanitizeSession
// REWRITES to this charset (attach/store tolerance); routes that must reject
// rather than rename (an explicit create must not rename behind the user's
// back) validate against this instead. The web client mirrors it in
// paneHeader.ts, locked together by test/paneHeader.test.js.
export const SESSION_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

// tmux's own window identifier: `@` plus digits, unique per tmux server and
// stable across the renumbering that `move-window` and window kills cause —
// which is why the UI addresses a window by id and never by `session:index`.
// The one authoritative statement of the rule: status.js parses against it and
// the select-window route re-validates against it before the value reaches a
// tmux target.
export const WINDOW_ID_RE = /^@\d{1,9}$/;

// tmux's pane identifier: `%` plus digits, unique per tmux server and kept for
// the pane's life however it is moved between windows or sessions, which is why
// agent state is keyed by it and never by a session name or an index. Like
// WINDOW_ID_RE it is the one statement of the rule: the probe parses against it
// and every route that takes a pane id re-validates against it before the value
// reaches a tmux target.
export const PANE_ID_RE = /^%\d{1,9}$/;

// The exit status of an attach-only terminal whose session is not on the box
// (buildAttachArgv, `attachOnly`). `/term` turns it into TERM_NO_SESSION_CODE.
export const ATTACH_NO_SESSION_EXIT = 94;

// Which sessions the terminal may CREATE by attaching: the box's configured
// session, and the `<configured>-N` (N from 2) names a duplicate pane gets
// (duplicateSession.ts mints them, trimmed to 64 characters the same way;
// test/sshCommand.test.js pins the two together). Every other name belongs to
// whoever made it, a worker (`worker-<project>-<n>`, started only by
// agentWorkers.js) or the operator's own tmux, and is attached, never created:
// `new-session -A` on such a name after its session had ended left a plain
// shell under a worker's name, which is not a worker and never goes away.
export function terminalOwnsSession(configured, name) {
  const own = configured || 'web'; // store.js defaults an absent name to 'web'
  if (typeof name !== 'string' || !name) return false;
  if (name === own) return true;
  const m = /-(\d{1,4})$/.exec(name);
  if (!m) return false;
  const n = Number(m[1]);
  if (n < 2 || String(n) !== m[1]) return false;
  return name === own.slice(0, 64 - m[0].length) + m[0];
}

export function sanitizeSession(name) {
  const cleaned = String(name || '').replace(/[^A-Za-z0-9_-]/g, '-');
  return cleaned.length ? cleaned : 'web';
}

export function shSingleQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

function target(box) {
  return box.user ? `${box.user}@${box.host}` : box.host;
}

const SAFE_HOST = /^[A-Za-z0-9_.-]+$/;
const SAFE_USER = /^[A-Za-z0-9_.-]+$/;
const SAFE_JUMP = /^[A-Za-z0-9_.@:,-]+$/;

function assertSafe(label, value, re) {
  const s = String(value);
  if (!s || s[0] === '-' || !re.test(s)) {
    throw new Error(`unsafe ssh ${label}: ${JSON.stringify(value)}`);
  }
}

export function assertBoxSafe(box) {
  assertSafe('host', box.host, SAFE_HOST);
  if (box.user != null && box.user !== '') assertSafe('user', box.user, SAFE_USER);
  if (box.proxyJump != null && box.proxyJump !== '') assertSafe('proxyJump', box.proxyJump, SAFE_JUMP);
  if (box.port != null && box.port !== '') {
    const p = Number(box.port);
    if (!Number.isInteger(p) || p < 1 || p > 65535) {
      throw new Error(`unsafe ssh port: ${JSON.stringify(box.port)}`);
    }
  }
}

// The server's own known_hosts file (config.knownHostsFile: set only under the sandboxed unit,
// where ~/.ssh is a read-only bind; see docs/DEPLOY.md, "The server's known_hosts"). ssh reads
// this option's value as a LIST: it splits it on blanks, expands %-tokens, a leading ~ and
// ${VAR}, and refuses a lone % or an unbalanced quote (measured with `ssh -G`, OpenSSH 10.2).
// So the path is validated, never escaped: anything outside this rule is refused, here,
// immediately before it becomes an argv element.
export const KNOWN_HOSTS_PATH_RE = /^\/[A-Za-z0-9_.@+,/-]+$/;

export function isKnownHostsPath(p) {
  return typeof p === 'string' && KNOWN_HOSTS_PATH_RE.test(p);
}

// The host-key options of a connecting ssh. Without knownHostsFile this is the one
// StrictHostKeyChecking option it always was. The file is given on the command line, which
// beats a UserKnownHostsFile in the operator's ssh config for the box itself, and which a
// ProxyJump hop never sees: ssh starts the hop with only -l, -F, -v and the port of the
// caller's command line, so a hop is still checked under ssh's defaults against
// ~/.ssh/known_hosts (measured facts K1-K2 in
// docs/superpowers/specs/2026-12-04-readonly-ssh-dir-design.md).
function hostKeyArgs(opts) {
  const args = ['-o', `StrictHostKeyChecking=${opts.hostKeyPolicy || 'accept-new'}`];
  const file = opts.knownHostsFile;
  if (file !== undefined && file !== null && file !== '') {
    if (!isKnownHostsPath(file)) throw new Error(`unsafe known_hosts path: ${JSON.stringify(file)}`);
    // UpdateHostKeys: ssh turns its default OFF as soon as it is given a known-hosts file
    // (it is on only for the default one; `ssh -G` shows the flip), and with it off a box's
    // other host keys are never recorded. Asked for by name, so a box is pinned on every key
    // it proves, exactly as it is under ~/.ssh/known_hosts. Pinned against a real sshd with
    // two host keys in test/knownHostsFile.integration.test.js.
    args.push('-o', `UserKnownHostsFile=${file}`, '-o', 'UpdateHostKeys=yes');
  }
  return args;
}

export function buildAttachArgv(box, session, opts = {}) {
  assertBoxSafe(box);
  const argv = [
    '-tt',
    ...hostKeyArgs(opts),
    // Fail fast when the box is unreachable instead of hanging on the OS default
    // TCP connect (~2min) behind a silent terminal. Only affects establishing a
    // new connection — an attach over a live ControlMaster is local and unaffected.
    '-o', 'ConnectTimeout=10',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    ...controlArgs(opts),
  ];
  if (box.proxyJump) argv.push('-J', box.proxyJump);
  if (box.port) argv.push('-p', String(box.port));
  argv.push(target(box));
  const sess = sanitizeSession(session);
  // `-u` forces the tmux client to UTF-8 output. Without it, on a box whose login
  // locale is C/POSIX (SSH does not forward locale), tmux down-converts every
  // non-ASCII glyph to `_` when writing to this client — so Claude Code's spinner
  // and todo checkboxes arrive in the browser as underscores no matter what font
  // the terminal uses. tmux stores the pane as UTF-8 either way, so `-u` on attach
  // fixes already-running sessions on the next reconnect (no box-side cleanup).
  // No `-D`. It was right while Tmuxifier mirrored ONE `tmux attach` to every
  // browser — only one client ever existed, and the flag evicted a stale one.
  // Each viewer now gets its own attach so tmux can size each client's screen
  // independently, and `-D` would make every browser you open kick off the
  // machine you just walked away from. Cross-client sizing is tmux's own
  // `window-size`, whose default (`latest`, tmux 3.1+) already means "the most
  // recently used client wins"; older tmux sizes to the smallest client, which
  // is equally safe here. Neither is set from Tmuxifier — that would mean
  // writing to the operator's tmux config on every attach.
  let remote = `tmux -u new-session -A -s ${sess}`;
  if (box.startupCommand) remote += ` ${shSingleQuote(box.startupCommand)}`;
  if (opts.attachOnly) {
    // A session the terminal does not own (terminalOwnsSession): attach to it
    // by its exact name, and when it is not on the box say so with an exit
    // status of its own instead of creating it. An explicit name, so it is
    // validated here and never rewritten. Under `sh -c` because the remote
    // command runs under the box's login shell, whatever that is; the name is
    // inside SESSION_NAME_RE, so it needs no quoting of its own. `=` pins the
    // target to the exact name (a bare one prefix-matches). No startup
    // command: that belongs to a session being created.
    if (typeof session !== 'string' || !SESSION_NAME_RE.test(session)) throw new Error('invalid session name');
    remote = `exec sh -c "tmux -u has-session -t '=${session}' 2>/dev/null || exit ${ATTACH_NO_SESSION_EXIT}; exec tmux -u attach-session -t '=${session}'"`;
  }
  argv.push(remote);
  if (opts.sshConfigFile) argv.unshift('-F', opts.sshConfigFile);
  return argv;
}

export function buildProbeArgv(box, remoteCmd, opts = {}) {
  assertBoxSafe(box);
  const argv = [
    '-o', 'BatchMode=yes',
    ...hostKeyArgs(opts),
    '-o', 'ConnectTimeout=6',
    // Keepalive so a master *established by a probe* (key-auth boxes can do this
    // since BatchMode needs no password) detects a dead peer and exits instead
    // of wedging forever on a network blackhole, which would leave a stale
    // socket that disables multiplexing on every later connect.
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    ...controlArgs(opts),
  ];
  if (box.proxyJump) argv.push('-J', box.proxyJump);
  if (box.port) argv.push('-p', String(box.port));
  argv.push(target(box), remoteCmd);
  if (opts.sshConfigFile) argv.unshift('-F', opts.sshConfigFile);
  return argv;
}

// Non-interactive box setup: identical connection profile to a probe
// (BatchMode, no PTY, ControlMaster multiplexing) with the generated setup
// script as the remote command. Kept as its own named export so the setup
// manager's command-injection surface is explicit and independently testable.
export function buildSetupArgv(box, script, opts = {}) {
  return buildProbeArgv(box, script, opts);
}

// Send a control command (`exit`, `check`, …) to a box's persistent
// ControlMaster. This talks to the local control socket only — no network auth,
// no PTY — so it is safe to run regardless of the box's auth method.
function buildControlCmdArgv(box, cmd, opts = {}, extra = []) {
  assertBoxSafe(box);
  if (!opts.controlDir) return null;
  const argv = ['-o', `ControlPath=${path.join(opts.controlDir, '%C')}`];
  if (box.proxyJump) argv.push('-J', box.proxyJump);
  if (box.port) argv.push('-p', String(box.port));
  argv.push('-O', cmd, ...extra, target(box));
  if (opts.sshConfigFile) argv.unshift('-F', opts.sshConfigFile);
  return argv;
}

// Cleanly shut down the persistent ControlMaster for a box: tells the master to
// exit, which also removes its socket file. Doing this on reconnect is what lets
// a password-auth box re-establish a fresh master on the next interactive login.
// NOTE: `-O exit` only works on a *live, responsive* master. A master that died
// uncleanly leaves an orphan socket that `-O exit` cannot remove — callers must
// also force-remove the resolved socket path (see buildControlPathArgv).
export function buildControlExitArgv(box, opts = {}) {
  return buildControlCmdArgv(box, 'exit', opts);
}

// Ask whether a live master is listening on the box's control socket. Exits 0
// ("Master running") when one exists; non-zero when the socket is absent or
// orphaned. Lets the reaper distinguish a healthy master from a stale socket
// file so it never tears down a working connection.
export function buildControlCheckArgv(box, opts = {}) {
  return buildControlCmdArgv(box, 'check', opts);
}

// Agent mail (agentMailForward.js): add or remove the master's remote unix-socket forward
// `-R <remotePath>:<localPath>`, which puts the backend's per-box listener on the box. Both ends
// are checked here, immediately before they become one argv element: the remote path is built
// from a $HOME the box reported, so it must be an absolute path of safe characters (no space,
// no colon: ssh splits the spec at the colon) with no `..`, at most 101 characters, and the
// local path must be absolute with no colon. Like every control command this talks to the local
// control socket only.
const FORWARD_REMOTE_RE = /^\/[A-Za-z0-9_./-]{1,100}$/;

function forwardSpec(remotePath, localPath) {
  const remote = typeof remotePath === 'string' ? remotePath : '';
  const local = typeof localPath === 'string' ? localPath : '';
  if (!FORWARD_REMOTE_RE.test(remote) || remote.includes('..')) throw new Error('unsafe forward path');
  if (!path.isAbsolute(local) || local.includes(':')) throw new Error('unsafe forward path');
  return `${remote}:${local}`;
}

export function buildControlForwardArgv(box, remotePath, localPath, opts = {}) {
  assertBoxSafe(box);
  const spec = forwardSpec(remotePath, localPath);
  return buildControlCmdArgv(box, 'forward', opts, ['-R', spec]);
}

export function buildControlCancelArgv(box, remotePath, localPath, opts = {}) {
  assertBoxSafe(box);
  const spec = forwardSpec(remotePath, localPath);
  return buildControlCmdArgv(box, 'cancel', opts, ['-R', spec]);
}

// Resolve the concrete ControlPath for a box by letting ssh expand the %C token
// itself (`ssh -G` prints the effective config without connecting). The %C hash
// covers user/host/port/jump, so we pass those to get the exact socket path —
// which we then unlink to clear an orphaned master that `-O exit` can't reach.
export function buildControlPathArgv(box, opts = {}) {
  assertBoxSafe(box);
  if (!opts.controlDir) return null;
  const argv = ['-G', ...controlArgs(opts)];
  if (box.proxyJump) argv.push('-J', box.proxyJump);
  if (box.port) argv.push('-p', String(box.port));
  argv.push(target(box));
  if (opts.sshConfigFile) argv.unshift('-F', opts.sshConfigFile);
  return argv;
}

export function buildProvisionArgv(box, script, opts = {}) {
  assertBoxSafe(box);
  const argv = [
    '-tt',
    ...hostKeyArgs(opts),
    '-o', 'ConnectTimeout=6',
    ...controlArgs(opts),
  ];
  if (box.proxyJump) argv.push('-J', box.proxyJump);
  if (box.port) argv.push('-p', String(box.port));
  argv.push(target(box), script);
  if (opts.sshConfigFile) argv.unshift('-F', opts.sshConfigFile);
  return argv;
}
