import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { buildEnsureTmuxRemote, buildSelectWindowRemote, buildSelectPaneRemote, buildReadLayoutRemote, buildNewWindowRemote, buildRestoreSplitsRemote } from './boxActions.js';
import { createAgentHooksPusher } from './claudeAgentHooks.js';
import { createOpencodePluginPusher } from './opencodeAgentPlugin.js';
import { createOscReporterPusher } from './oscReporter.js';
import { createVoiceLinkPusher } from './claudeVoiceLink.js';
import { createSingleFlight } from './singleFlight.js';
import { sanitizeSession, shSingleQuote } from './sshCommand.js';
import { sshPipe } from './sshRun.js';
import { buildPaneSnapshotRemote, parsePaneSnapshot } from './tmuxInject.js';
import { buildVoiceWriterRemote } from './voiceWriter.js';

const SETUP_TIMEOUT_MS = 120000;

export function buildEnsureLocalShellScript(shell, sessionName = 'local') {
  if (shell === 'none') return '';
  // Never create or respawn the Host Shell session here: creating it inside
  // the HTTP request lands the tmux server in tmuxifier.service's cgroup
  // (defeating localTmuxScope's systemd-run --scope), and respawning window 1
  // with -k SIGKILLs whatever the operator is running (e.g. a live Claude
  // session while enabling Claude hooks). If =local already exists, update its
  // session-level default-shell for newly opened windows; otherwise leave
  // creation to localTmuxScope.ensure / openLocal on next attach.
  const clean = sanitizeSession(sessionName);
  const exact = shSingleQuote(`=${clean}`);
  // set-option -t takes a target-pane, where a bare `=name` is parsed as a
  // window name; the trailing `:` pins `=name:` to the exact session.
  const exactTarget = shSingleQuote(`=${clean}:`);
  if (shell === 'omz') {
    const base = buildEnsureTmuxRemote(sessionName, undefined, { installOhMyZsh: true, createSession: false });
    return `${base}\n[ -n "\${ZSH_BIN-}" ] && "$TMUX_BIN" has-session -t ${exact} 2>/dev/null && "$TMUX_BIN" set-option -t ${exactTarget} default-shell "$ZSH_BIN" 2>/dev/null || true`;
  }
  if (shell === 'omb') {
    const base = buildEnsureTmuxRemote(sessionName, undefined, { installOhMyBash: true, createSession: false });
    return `${base}\n[ -n "\${BASH_BIN-}" ] && "$TMUX_BIN" has-session -t ${exact} 2>/dev/null && "$TMUX_BIN" set-option -t ${exactTarget} default-shell "$BASH_BIN" 2>/dev/null || true`;
  }
  throw new Error('invalid shell');
}

function runLocalShellScript(script, { cwd = os.homedir(), env = process.env, timeout = SETUP_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    execFile('/bin/sh', ['-c', script], { cwd, env, timeout, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ code: err && typeof err.code === 'number' ? err.code : err ? 1 : 0, stdout, stderr });
    });
  });
}

// Like runLocalShellScript, but the script reads bytes from stdin — the
// script + stdin contract createAgentHooksPusher expects, over a local
// transport instead of ssh. execFile can't feed stdin, hence spawn.
// Exported so the default transport — the only production I/O path here that
// dependency injection otherwise hides from the tests — can be exercised
// against a real /bin/sh.
export function runLocalScriptStdin(script, input, { cwd = os.homedir(), env = process.env, timeout = SETUP_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    const child = spawn('/bin/sh', ['-c', script], { cwd, env });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    };
    // Kill AND settle. Waiting for 'close' after the kill is not enough: that
    // event fires on stdio EOF, not on exit, so a grandchild holding the
    // inherited stdout (a shell that forked rather than exec'd) would leave
    // this promise — and the HTTP request awaiting it — pending forever.
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      finish(1);
    }, timeout);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', () => finish(1));
    child.on('close', (code) => finish(typeof code === 'number' ? code : 1));
    // The skipped-no-claude path drains stdin, but guard anyway: a script that
    // exits before reading must not turn into an unhandled EPIPE.
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

const readOpencodeAssetDefault = () => fs.promises.readFile(new URL('./assets/tmuxifier-opencode-agent.js', import.meta.url));
const readOscAssetDefault = () => fs.promises.readFile(new URL('./assets/tmuxifier-osc-reporter.py', import.meta.url));
const readHookAssetDefault = () => fs.promises.readFile(new URL('./assets/tmuxifier-agent-hook.sh', import.meta.url));

// What a failed script said, for the layout actions' `error`: its stderr (stdout when stderr is
// empty), trimmed and cut at 300 characters, or the action's own fallback.
function scriptError(res, fallback) {
  const msg = String((res && (res.stderr || res.stdout)) || '').trim().slice(0, 300);
  return msg || fallback;
}

// Two kinds of local action. The ones that only talk to the tmux socket
// (paneSnapshot, selectWindow, readLayout, newWindow, restoreSplits) are direct
// children of the server and use `run`. The ones that write the service user's
// home (installing a shell framework, the agent hook, the OpenCode plugin, the
// OSC reporter, the voice link and its audio writer) take their own transport,
// `homeRun`, `homeRunStdin` and `homePipe`: a sandboxed server passes the host
// runner's there, so they run outside the sandbox. Each defaults to today's behaviour
// (`run`, `runStdin`, `pipe` under /bin/sh), so nothing changes without them.
// `leaveResident: true` marks the two call sites whose script must be allowed
// to leave a process running after it exits: the voice link's installer (its
// silence feeder) and its audio writer (which forks its successor).
//
// localSession must match the session name the session manager attaches
// (sessions.openLocal) — threading it here keeps the two from silently
// diverging if the knob is ever set to a non-default value.
export function createLocalShellActions({ run = runLocalShellScript, runStdin = runLocalScriptStdin, homeRun = run, homeRunStdin = runStdin, homePipe = (script) => pipe(['-c', script], { cmd: '/bin/sh', env }), readHookAsset = readHookAssetDefault, readOpencodeAsset = readOpencodeAssetDefault, readOscAsset = readOscAssetDefault, pipe = sshPipe, cwd = os.homedir(), env = process.env, localSession = 'local' } = {}) {
  // The SSH pusher's transport signature is (box, script, bytes); the host has
  // no box, so the local transport drops that argument. Everything else —
  // installer script, result parsing, skip/error mapping — is the pusher's,
  // so the two install paths cannot drift.
  const hooksPusher = createAgentHooksPusher({
    runStdin: (_box, script, bytes) => homeRunStdin(script, bytes, { cwd, env }),
    readAsset: readHookAsset,
  });
  const voiceLinkPusher = createVoiceLinkPusher({
    runStdin: (_box, script, bytes) => homeRunStdin(script, bytes, { cwd, env, leaveResident: true }),
  });
  const opencodePluginPusher = createOpencodePluginPusher({
    runStdin: (_box, script, bytes) => homeRunStdin(script, bytes, { cwd, env }),
    readAsset: readOpencodeAsset,
  });
  const oscReporterPusher = createOscReporterPusher({
    runStdin: (_box, script, bytes) => homeRunStdin(script, bytes, { cwd, env }),
    readAsset: readOscAsset,
  });
  const paneFlight = createSingleFlight();
  return {
    // Read-only capture of the Host Shell session. Always the configured
    // localSession, never created here (creation is localTmuxScope's job).
    // Without a window and pane it is the session's active pane; with both it
    // is that one pane by the exact, session-qualified target the box capture
    // uses (buildPaneSnapshotRemote validates it and throws, never rewrites),
    // and the answer's `pane` says which pane was read. Concurrent captures of
    // one window, pane and depth share one run.
    paneSnapshot({ lines = 200, timeoutMs = 8000, windowId, paneId } = {}) {
      return paneFlight(`${windowId ?? ''}\n${paneId ?? ''}\n${lines}`, async () => {
        const res = await run(buildPaneSnapshotRemote(localSession, { lines, windowId, paneId }), { cwd, env, timeout: timeoutMs });
        if (!res || res.code !== 0) {
          const msg = String((res && (res.stderr || res.stdout)) || '').trim().slice(0, 300);
          return { ok: false, error: msg || 'capture failed' };
        }
        const snap = parsePaneSnapshot(res.stdout);
        if (!snap) return { ok: false, error: 'unparseable snapshot' };
        return { ok: true, ...snap };
      });
    },
    // Switch the Host Shell's active window and, with a `paneId`, focus that pane
    // of it: the jump behind a Host Shell agent row, the local counterpart of
    // POST /api/boxes/:id/window. The scripts are the boxes' own
    // (buildSelectWindowRemote / buildSelectPaneRemote, which read the target
    // rules and the stale-pane behaviour) run over the local /bin/sh against the
    // configured localSession only. Like the capture it never creates the
    // session, and it never touches another one. An id the builders refuse
    // rejects before anything runs; a failed command is `{ ok: false, error }`
    // with tmux's own words.
    async selectWindow({ windowId, paneId } = {}) {
      const script = paneId === undefined
        ? buildSelectWindowRemote(localSession, windowId)
        : buildSelectPaneRemote(localSession, windowId, paneId);
      const res = await run(script, { cwd, env, timeout: 15000 }); // the box route's own bound
      if (!res || res.code !== 0) {
        const msg = String((res && (res.stderr || res.stdout)) || '').trim().slice(0, 300);
        return { ok: false, error: msg || (paneId === undefined ? 'failed to select window' : 'failed to select pane') };
      }
      return { ok: true };
    },
    // The layout actions: read the window in front of the Host Shell's session, create a window at
    // a number, restore a window's splits. The scripts are the boxes' own (buildReadLayoutRemote,
    // buildNewWindowRemote, buildRestoreSplitsRemote: read them for the target rules, what a read
    // swallows and why a restore ends at its first failing command) run over the local /bin/sh.
    // The session is always the configured localSession and no method takes one, so none of them
    // can name another or create this one. An argument the builders refuse rejects before anything
    // runs; a failed script is `{ ok: false, error }` with its own words, or the action's
    // fallback when it printed none (a restore whose pane count came out wrong ends that way).
    // tmux echoes an arrangement it refuses (`invalid layout: <string>`), so restoreSplits'
    // `error` can carry part of the string, and the caller that sends it to a browser
    // (layoutActions.js) replaces it.
    async readLayout() {
      const res = await run(buildReadLayoutRemote([localSession]), { cwd, env, timeout: 8000 });
      if (!res || res.code !== 0) return { ok: false, error: scriptError(res, 'failed to read layout') };
      return { ok: true, stdout: String(res.stdout ?? '') };
    },
    async newWindow({ index } = {}) {
      const res = await run(buildNewWindowRemote(localSession, index), { cwd, env, timeout: 15000 });
      if (!res || res.code !== 0) return { ok: false, error: scriptError(res, 'failed to create window') };
      return { ok: true };
    },
    async restoreSplits({ windowId, add, panes, layout } = {}) {
      const res = await run(buildRestoreSplitsRemote(localSession, windowId, { add, panes, layout }), { cwd, env, timeout: 15000 });
      if (!res || res.code !== 0) return { ok: false, error: scriptError(res, 'failed to restore splits') };
      return { ok: true };
    },
    async ensureReady(shell) {
      const script = buildEnsureLocalShellScript(shell, localSession);
      if (!script) return { ok: true };
      const res = await homeRun(script, { cwd, env, timeout: SETUP_TIMEOUT_MS });
      if (res.code !== 0) {
        const msg = String(res.stderr || res.stdout || '').trim() || 'could not install local shell framework';
        throw new Error(msg);
      }
      return { ok: true };
    },
    async installAgentHooks() {
      return hooksPusher.push(null);
    },
    async installOpencodePlugin() {
      return opencodePluginPusher.push(null);
    },
    async installOscReporter() {
      return oscReporterPusher.push(null);
    },
    async installVoiceLink() {
      return voiceLinkPusher.push(null);
    },
    // Host Shell's voice link: the same writer a box runs, spawned locally
    // under /bin/sh (sshPipe's test-only `cmd` injection is exactly the seam
    // a local transport needs). HOME comes from `env`, so the FIFO is this
    // host's own ~/.tmuxifier-voice/mic. The writer forks its successor on a
    // handover, hence leaveResident.
    openAudioSink() {
      return homePipe(buildVoiceWriterRemote(), { leaveResident: true });
    },
  };
}
