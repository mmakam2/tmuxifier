import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn } from 'node:child_process';
import { setupLocalBox } from '../helpers/localBox.js';
import { createE2eHost, snapshotHostState, hostStateChanges, stopControlMasters } from '../helpers/e2eHost.js';
import { hashPassword } from '../../src/server/auth.js';
import { createStore } from '../../src/server/store.js';
import { createVoiceStore } from '../../src/server/voiceStore.js';

// Absolute (not cwd-relative) so the e2e server finds the fixture regardless
// of where `playwright test` happens to be invoked from.
const fixturesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

export default async function globalSetup() {
  // The runner's own ~/.ssh and tmux servers, compared again once the suite has
  // torn down: the server below must have reached neither.
  const hostBefore = snapshotHostState();
  const lb = await setupLocalBox();
  // The server's own private host (test/helpers/e2eHost.js): HOME, tmux socket
  // directory, and the known_hosts its ssh and ssh-keygen use.
  const host = await createE2eHost({ identityFile: lb.keyPath });
  // Fixture handles for specs that drive the box directly (agentStates.spec.ts
  // writes hook markers and fakes a claude pane). Playwright hands globalSetup's
  // process.env to the workers.
  process.env.E2E_SSH_CONFIG = lb.sshConfigFile;
  process.env.E2E_BOX_HOST = lb.box.host;
  process.env.E2E_BOX_HOME = lb.home;
  process.env.E2E_BOX_SESSION = lb.session;

  // The voice link's box-side layout (spec 2026-09-04), exactly as
  // buildVoiceLinkInstallScript() leaves it: the real FIFO is `mic.fifo`, and
  // `mic` — the path ~/.asoundrc names — is a symlink parked on an absent path
  // until a writer swaps it onto the FIFO. The e2e box is this host, so the
  // real Python writer runs against it; no ALSA config is needed for the link
  // to reach `ready`.
  const vdir = path.join(lb.home, '.tmuxifier-voice');
  fsSync.mkdirSync(vdir, { recursive: true, mode: 0o700 });
  execFileSync('mkfifo', ['-m', '600', path.join(vdir, 'mic.fifo')]);
  fsSync.writeFileSync(path.join(vdir, 'format'), 's16le\n');   // bytes out = bytes in, on any host
  fsSync.symlinkSync(path.join(vdir, 'mic.absent'), path.join(vdir, 'mic'));

  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tmuxifier-e2e-'));
  // hostSudo.spec.ts reads the server's passkey store and finds its relay socket here.
  process.env.E2E_DATA_DIR = dataDir;
  const sshConfigText = await fs.readFile(lb.sshConfigFile, 'utf8');
  const aliasOptions = sshConfigText
    .split('\n')
    .filter((line) => line.trim() && !line.startsWith('Host '))
    .join('\n');
  // tmuxifierlocal-setupjob: a fourth alias to the same fixture, deliberately
  // left unseeded below (no store.addBox call) — setup-server-side.spec.ts
  // adds its own box against it through the UI, and box hosts must be unique
  // (store.js rejects a duplicate host), so it needs a host string none of
  // the three seeded boxes below are already using.
  // The `Host *` block goes last: ssh keeps the first value it finds, so the
  // fixture aliases keep their own, and any other host (proxmoxVmPreset.spec.ts's
  // TEST-NET address) uses the fixture's known_hosts and key, not the runner's.
  await fs.appendFile(
    lb.sshConfigFile,
    `\nHost tmuxifierlocal-db\n${aliasOptions}\n\nHost tmuxifierlocal-worker\n${aliasOptions}\n\nHost tmuxifierlocal-setupjob\n${aliasOptions}\n`
      + host.sshConfigBlock(),
  );

  // Seed the box into a temp inventory so no UI prompt is needed
  const store = createStore({ dataDir });
  await store.addBox({ host: lb.box.host, label: 'localhost', sessionName: lb.session, tags: ['Prod'] });
  await store.addBox({ host: 'tmuxifierlocal-db', label: 'db-primary', sessionName: lb.session, tags: ['Prod'] });
  await store.addBox({ host: 'tmuxifierlocal-worker', label: 'untagged-worker', sessionName: lb.session });

  // Enable voice the way a real operator does — through data/voice.json, which
  // is what the running server reads per request. The WHISPER_BIN/MODEL env
  // pins below only satisfy the *engine* half of GET /api/ui-config's
  // `enabled && engine` check; without this the temp data dir has no
  // voice.json and voice reads as off. The mic button itself mounts either
  // way (wireVoice mounts unconditionally since Task 14 — a Claude pane
  // links with nothing on this host), but with dictation disabled a press on
  // a non-Claude pane only writes a notice rather than transcribing, so
  // voice.spec.ts's "hello from the fixture" assertions fail without this.
  await createVoiceStore({ dataDir }).update({ enabled: true });

  const hash = await hashPassword('e2e');
  const controlDir = path.join(dataDir, 'cm');

  const server = spawn('node', ['src/server/index.js'], {
    env: {
      // The runner's env without its tmux, agent or HOME: the Host Shell opens
      // on a private tmux server, never the runner's `local` session.
      ...host.env(process.env),
      // `direct`, whatever the runner's env says: `user-manager` would start the
      // Host Shell through the runner's own systemd manager, outside all of this.
      TMUXIFIER_HOST_RUNNER: 'direct',
      TMUXIFIER_CONTROL_DIR: controlDir,
      TMUXIFIER_PASSWORD_HASH: hash,
      TMUXIFIER_COOKIE_SECRET: 'e2e-secret',
      TMUXIFIER_AUTH_MODE: 'password',
      TMUXIFIER_BIND: '127.0.0.1',
      TMUXIFIER_PORT: '7438',
      TMUXIFIER_DATA_DIR: dataDir,
      TMUXIFIER_SSH_CONFIG: lb.sshConfigFile,
      // Fast server-side poll so health samples/events accrue within e2e
      // timeouts (the health spec needs two samples for a sparkline).
      TMUXIFIER_STATUS_POLL_MS: '2000',
      TMUXIFIER_TLS_CERT: '',
      TMUXIFIER_TLS_KEY: '',
      TMUXIFIER_BASE_EXTERNAL_URL: '',
      TMUXIFIER_PUBLIC_URL: '',
      // The relay for passkey-approved `sudo` on the Host Shell: it listens on
      // <dataDir>/host-sudo.sock, which hostSudo.spec.ts's helper connects to.
      TMUXIFIER_HOST_SUDO_APPROVAL: 'on',
      // Voice dictation, pointed at the fixture whisper-server (test/e2e/fixtures)
      // rather than a real model/binary, so the suite needs no compiler or GPU
      // and CI can run it. This is a real exported var on the spawned child's
      // env, which per config.js's precedence (.env file -> shell env) wins
      // over whatever TMUXIFIER_WHISPER_BIN/MODEL a contributor's own .env
      // happens to have set for real transcription.
      TMUXIFIER_WHISPER_BIN: path.join(fixturesDir, 'fake-whisper-server.mjs'),
      TMUXIFIER_WHISPER_MODEL: path.join(fixturesDir, 'fake-model.bin'),
    },
    stdio: 'inherit',
  });

  // Ends everything the suite started, in dependency order, then checks the
  // runner's own state. Also run when the server never becomes ready: a setup
  // that throws gets no teardown from Playwright, and a server left on :7438
  // makes the next run talk to it.
  async function teardown() {
    await stopServer(server);
    // A finished voice link leaves a resident feeder holding the fixture's
    // FIFO; stop it the way a shutdown would before the home is removed.
    try {
      const pid = Number(fsSync.readFileSync(path.join(vdir, 'writer.pid'), 'utf8').trim()) || 0;
      if (pid > 0) { process.kill(pid, 'SIGTERM'); await new Promise((r) => setTimeout(r, 500)); }
    } catch { /* no feeder */ }
    // The server's ssh masters persist past it (ControlPersist), each holding
    // a session on the fixture sshd.
    stopControlMasters(controlDir);
    await host.cleanup(); // the Host Shell's private tmux server
    await lb.cleanup(); // the box's tmux servers and its sshd
    await fs.rm(dataDir, { recursive: true, force: true });

    const changes = hostStateChanges(hostBefore, snapshotHostState());
    if (changes.length) {
      throw new Error([
        'The e2e run changed the runner\'s own SSH files or tmux servers:',
        ...changes.map((c) => `  - ${c}`),
        'If you (or the live service) did this during the run, ignore it. Otherwise a spec reached past the',
        'suite\'s isolation (test/helpers/e2eHost.js): find which, before running the suite again.',
      ].join('\n'));
    }
  }

  // Poll for server readiness instead of a fixed sleep (up to ~10s)
  const deadline = Date.now() + 10000;
  let ready = false;
  while (Date.now() < deadline) {
    try {
      const res = await fetch('http://127.0.0.1:7438/');
      if (res.status === 200 || res.status === 302 || res.status === 401) {
        ready = true;
        break;
      }
    } catch {
      // server not up yet
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  if (!ready) {
    try { await teardown(); } catch (e) { console.error(String(e?.message || e)); }
    throw new Error('Tmuxifier server did not become ready within 10 seconds');
  }

  return teardown;
}

// SIGTERM runs the server's own shutdown (store flushes); SIGKILL if it hangs.
async function stopServer(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGTERM');
  const timer = new Promise((resolve) => setTimeout(() => resolve('timeout'), 5000));
  if (await Promise.race([exited, timer]) === 'timeout') {
    child.kill('SIGKILL');
    await exited;
  }
}
