import { test, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { setupLocalBox } from './helpers/localBox.js';
import {
  createE2eHost, runnerTmuxSockets, assertPrivateTmuxDir, snapshotHostState, hostStateChanges, stopControlMasters,
} from './helpers/e2eHost.js';

// The host side of the e2e server's isolation (test/e2e/global-setup.js). The box
// it talks to has always been isolated (localBox.js); the server itself ran with
// the runner's own environment, so the Host Shell opened the runner's real `local`
// tmux session and `ssh-keygen -R` edited the runner's real known_hosts.
//
// Every test that starts tmux is ordered so that a broken helper still lands in a
// temp directory: the runner's own tmux server (this suite usually runs INSIDE it)
// is never the target of anything but a read.

const uid = process.getuid();
const cleanups = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()(); });

function scratch() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2ehost-test-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function host(opts = {}) {
  const h = await createE2eHost({ identityFile: '/nonexistent/id_fixture', ...opts });
  cleanups.push(() => h.cleanup());
  return h;
}

// tmux with an explicit -S, and no TMUX in its env: only ever a private socket.
// And `-f /dev/null`: a server started here keeps the runner's HOME, so it used to
// load the runner's own tmux.conf. A config that starts background work beside the
// socket (a plugin manager's discovery server, say) then raced this file's cleanup:
// the scratch directory went while that server was up, nothing could reach it any
// more, and it and the shell pipeline waiting on it outlived every run that lost.
function tmuxAt(sock, ...args) {
  const env = { ...process.env };
  delete env.TMUX;
  delete env.TMUX_PANE;
  return execFileSync('tmux', ['-S', sock, '-f', '/dev/null', ...args], { env, encoding: 'utf8', timeout: 5000 });
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function waitGone(pid, ms = 5000) {
  const deadline = Date.now() + ms;
  while (alive(pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  return !alive(pid);
}

test('the server env puts its tmux on a private server even when the runner is inside tmux, and cleanup ends it', async () => {
  const dir = scratch();
  // Decoys for every way env() could go wrong: a TMUX left in place names a temp
  // socket, and a TMUX_TMPDIR left in place is an existing temp directory (tmux
  // falls back to /tmp/tmux-<uid> only when the directory is missing).
  const decoyTmpdir = path.join(dir, 'decoy-tmpdir');
  fs.mkdirSync(decoyTmpdir, { mode: 0o700 });
  const base = {
    PATH: process.env.PATH,
    SHELL: '/bin/sh',
    TMUX: `${path.join(dir, 'decoy.sock')},1,0`,
    TMUX_PANE: '%7',
    TMUX_TMPDIR: decoyTmpdir,
    SSH_AUTH_SOCK: path.join(dir, 'agent.sock'),
  };
  const h = await host();
  const env = h.env(base);

  expect(env.TMUX).toBeUndefined();
  expect(env.TMUX_PANE).toBeUndefined();
  expect(env.SSH_AUTH_SOCK).toBeUndefined();
  expect(env.HOME).toBe(h.home);
  expect(env.ZDOTDIR).toBe(h.home);
  expect(base.TMUX).toBeDefined(); // the caller's env is not mutated
  // Checked before any tmux runs: a missing directory is the /tmp fallback.
  expect(env.TMUX_TMPDIR.startsWith(`${h.dir}${path.sep}`)).toBe(true);
  expect(fs.statSync(env.TMUX_TMPDIR).isDirectory()).toBe(true);

  // What the server does for the Host Shell: plain `tmux`, no -S, with its env.
  execFileSync('tmux', ['new-session', '-d', '-s', 'e2ehost-probe'], { env, timeout: 5000 });

  const sock = path.join(env.TMUX_TMPDIR, `tmux-${uid}`, 'default');
  expect(tmuxAt(sock, 'list-sessions', '-F', '#{session_name}').trim()).toBe('e2ehost-probe');
  expect(fs.existsSync(path.join(dir, 'decoy.sock'))).toBe(false);
  expect(fs.existsSync(path.join(decoyTmpdir, `tmux-${uid}`))).toBe(false);

  const pid = Number(tmuxAt(sock, 'display', '-p', '#{pid}').trim());
  expect(pid).toBeGreaterThan(0);
  await h.cleanup();
  expect(await waitGone(pid)).toBe(true);
  expect(fs.existsSync(h.dir)).toBe(false);
});

test('a bare ssh-keygen -R under the server env edits the fixture known_hosts, never the runner\'s', async () => {
  const dir = scratch();
  const key = path.join(dir, 'key');
  execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-q', '-f', key]);
  const pub = fs.readFileSync(`${key}.pub`, 'utf8').trim().split(' ').slice(0, 2).join(' ');

  const realKnownHosts = path.join(os.userInfo().homedir, '.ssh', 'known_hosts');
  const stamp = () => { try { const s = fs.statSync(realKnownHosts); return `${s.size}:${s.mtimeMs}`; } catch { return 'absent'; } };

  const h = await host();
  fs.writeFileSync(h.knownHosts, `fakehost.invalid ${pub}\nkeep.invalid ${pub}\n`);
  const before = stamp();
  // knownHosts.js's exact call: ssh-keygen found on PATH, `-R <host>`, no -f.
  execFileSync('ssh-keygen', ['-R', 'fakehost.invalid'], { env: h.env(process.env), stdio: 'ignore' });

  const left = fs.readFileSync(h.knownHosts, 'utf8');
  expect(left).not.toContain('fakehost.invalid');
  expect(left).toContain('keep.invalid');
  expect(stamp()).toBe(before);

  // Every other use passes through unchanged (defaultKey.js derives a public key).
  const derived = execFileSync('ssh-keygen', ['-y', '-f', key], { env: h.env(process.env), encoding: 'utf8' });
  expect(derived.trim().split(' ').slice(0, 2).join(' ')).toBe(pub);
});

test('the ssh config block sends every other host to the fixture known_hosts and key, and leaves the fixture blocks alone', async () => {
  const dir = scratch();
  const h = await host({ identityFile: '/fixture/id_loop' });
  const cfg = path.join(dir, 'ssh_config');
  fs.writeFileSync(cfg,
    'Host tmuxifierlocal\n  HostName 127.0.0.1\n  IdentityFile /fixture/id_box\n  IdentitiesOnly yes\n  UserKnownHostsFile /dev/null\n'
    + h.sshConfigBlock());
  const resolved = (target) => {
    // stderr dropped: -G still prints ssh's "Pseudo-terminal will not be allocated".
    const out = execFileSync('ssh', ['-F', cfg, '-G', target], { env: h.env(process.env), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const lines = out.split('\n');
    const all = (k) => lines.filter((l) => l.startsWith(`${k} `)).map((l) => l.slice(k.length + 1));
    return { knownHosts: all('userknownhostsfile'), identities: all('identityfile'), agent: all('identityagent'), only: all('identitiesonly') };
  };

  const other = resolved('192.0.2.50');
  expect(other.knownHosts).toEqual([h.knownHosts]);
  expect(other.identities).toEqual(['/fixture/id_loop']);
  expect(other.agent).toEqual(['none']);
  expect(other.only).toEqual(['yes']);

  const fixture = resolved('tmuxifierlocal');
  expect(fixture.knownHosts).toEqual(['/dev/null']);
  expect(fixture.identities[0]).toBe('/fixture/id_box');
});

test('runnerTmuxSockets finds the server the runner is inside, its TMUX_TMPDIR server and the /tmp default', () => {
  expect(runnerTmuxSockets({ TMUX: '/run/x/default,123,0' }, 1001)).toEqual(['/run/x/default', '/tmp/tmux-1001/default']);
  expect(runnerTmuxSockets({ TMUX_TMPDIR: '/var/t' }, 1001)).toEqual(['/var/t/tmux-1001/default', '/tmp/tmux-1001/default']);
  expect(runnerTmuxSockets({ TMUX: '/tmp/tmux-1001/default,9,0' }, 1001)).toEqual(['/tmp/tmux-1001/default']);
  expect(runnerTmuxSockets({}, 1001)).toEqual(['/tmp/tmux-1001/default']);
});

test('assertPrivateTmuxDir refuses a directory holding one of the runner\'s own tmux sockets', () => {
  expect(() => assertPrivateTmuxDir('/tmp', {}, 1001)).toThrow();
  expect(() => assertPrivateTmuxDir('/tmp/', {}, 1001)).toThrow();
  expect(() => assertPrivateTmuxDir('/run/t', { TMUX: '/run/t/tmux-1001/default,1,0' }, 1001)).toThrow();
  expect(() => assertPrivateTmuxDir('/var/t', { TMUX_TMPDIR: '/var/t' }, 1001)).toThrow();
  expect(() => assertPrivateTmuxDir('', {}, 1001)).toThrow();
  expect(() => assertPrivateTmuxDir('/tmp/tmuxifier-e2e-host-abc/tmux', {}, 1001)).not.toThrow();
});

test('a tmux server started on a scratch socket loads no tmux.conf, whatever the runner keeps in its home', () => {
  const dir = scratch();
  // A home whose config marks every server that loads it, on each path tmux reads.
  const home = path.join(dir, 'home');
  fs.mkdirSync(path.join(home, '.config', 'tmux'), { recursive: true });
  fs.writeFileSync(path.join(home, '.tmux.conf'), 'set -g @e2ehost-conf loaded\n');
  fs.writeFileSync(path.join(home, '.config', 'tmux', 'tmux.conf'), 'set -g @e2ehost-conf loaded\n');
  vi.stubEnv('HOME', home);
  vi.stubEnv('XDG_CONFIG_HOME', path.join(home, '.config'));
  cleanups.push(() => vi.unstubAllEnvs());
  const sock = path.join(dir, 'probe.sock');
  cleanups.push(() => { try { tmuxAt(sock, 'kill-server'); } catch { /* not running */ } });

  tmuxAt(sock, 'new-session', '-d', '-s', 'conf');
  expect(tmuxAt(sock, 'list-sessions', '-F', '#{session_name}').trim()).toBe('conf');
  expect(tmuxAt(sock, 'show-options', '-gqv', '@e2ehost-conf').trim()).toBe('');
});

test('the guard names a session that appeared, a server that appeared, and a changed ~/.ssh file', async () => {
  const dir = scratch();
  const sock = path.join(dir, 'probe.sock');
  const sshDir = path.join(dir, 'ssh');
  fs.mkdirSync(sshDir);
  fs.writeFileSync(path.join(sshDir, 'known_hosts'), 'a\n');
  cleanups.push(() => { try { tmuxAt(sock, 'kill-server'); } catch { /* not running */ } });
  const opts = { sshDir, sockets: [sock] };

  const s0 = snapshotHostState(opts);
  expect(hostStateChanges(s0, snapshotHostState(opts))).toEqual([]);

  tmuxAt(sock, 'new-session', '-d', '-s', 'first');
  const s1 = snapshotHostState(opts);
  const appeared = hostStateChanges(s0, s1);
  expect(appeared).toHaveLength(1);
  expect(appeared[0]).toContain(sock);
  expect(appeared[0]).toContain('first');

  tmuxAt(sock, 'new-session', '-d', '-s', 'second');
  const s2 = snapshotHostState(opts);
  const gained = hostStateChanges(s1, s2);
  expect(gained).toHaveLength(1);
  expect(gained[0]).toContain('second');
  expect(gained[0]).not.toContain('first');

  // A session that ended is the operator's business, not a violation.
  tmuxAt(sock, 'kill-session', '-t', '=first');
  expect(hostStateChanges(s2, snapshotHostState(opts))).toEqual([]);

  // mtime alone can tie on a fast filesystem; a size change cannot.
  fs.appendFileSync(path.join(sshDir, 'known_hosts'), 'b\n');
  fs.writeFileSync(path.join(sshDir, 'config'), 'Host x\n');
  const files = hostStateChanges(s2, snapshotHostState(opts));
  expect(files).toHaveLength(2);
  expect(files.some((m) => m.includes('known_hosts'))).toBe(true);
  expect(files.some((m) => m.includes('config'))).toBe(true);
});

// Without UTF-8 mode, tmux 3.6 rewrites the tab of the snapshot's format (and
// every non-ASCII byte of a name) to `_`: under a C locale each line was
// `$0_first`, so the name read as '' and the "id" carried the name.
test('the guard reads the same ids and names when the runner has no UTF-8 locale', () => {
  const dir = scratch();
  const sock = path.join(dir, 'probe.sock');
  cleanups.push(() => { try { tmuxAt(sock, 'kill-server'); } catch { /* not running */ } });
  const env = { ...process.env, LC_ALL: 'C' }; // LC_ALL outranks LC_CTYPE and LANG
  const opts = { sshDir: path.join(dir, 'ssh'), sockets: [sock], env };

  const s0 = snapshotHostState(opts);
  tmuxAt(sock, 'new-session', '-d', '-s', 'first');
  const s1 = snapshotHostState(opts);
  expect(s1.tmux[sock]).toEqual([{ id: '$0', name: 'first' }]);
  expect(hostStateChanges(s0, s1)).toEqual([`a tmux server appeared at ${sock} with session(s) 'first'`]);

  // The id is the session, whatever it is called: a rename is not an arrival.
  tmuxAt(sock, 'rename-session', '-t', '=first', 'renamed');
  const s2 = snapshotHostState(opts);
  expect(s2.tmux[sock]).toEqual([{ id: '$0', name: 'renamed' }]);
  expect(hostStateChanges(s1, s2)).toEqual([]);
});

test('stopControlMasters ends every ssh master under a control directory', async () => {
  const lb = await setupLocalBox();
  cleanups.push(() => lb.cleanup());
  const cm = scratch();
  execFileSync('ssh', ['-F', lb.sshConfigFile, '-o', 'ControlMaster=auto', '-o', `ControlPath=${cm}/%C`, '-o', 'ControlPersist=60', lb.box.host, 'true'], { timeout: 15000 });
  const [name] = fs.readdirSync(cm);
  const sockPath = path.join(cm, name);
  const check = () => execFileSync('ssh', ['-F', '/dev/null', '-o', `ControlPath=${sockPath}`, '-O', 'check', 'x'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  // `-O check` reports on stderr, "Master running (pid=N)"; spawnSync keeps it.
  const running = spawnSync('ssh', ['-F', '/dev/null', '-o', `ControlPath=${sockPath}`, '-O', 'check', 'x'], { encoding: 'utf8' });
  expect(running.status).toBe(0);
  const pid = Number((running.stderr.match(/pid=(\d+)/) || [])[1]);
  expect(pid).toBeGreaterThan(0);

  stopControlMasters(cm);
  expect(await waitGone(pid)).toBe(true);
  expect(check).toThrow();
});
