import nodePty from 'node-pty';
import { buildAttachArgv, buildProvisionArgv } from './sshCommand.js';

// The PTY key an interactive setup finish runs under. Shared rather than spelled
// out at each call site: the probe/Fleet guards have to recognise this key, and a
// second spelling of it is how they came to miss it (B8, 2026-07-29 review).
export const provisionKey = (boxId) => `provision:${boxId}`;

// Every viewer of a box gets its OWN key, and therefore its own ssh and its own
// `tmux attach`. Keying by box id alone made Tmuxifier a mirror rather than a
// multiplexer: one screen drawn at one size, fanned out to every browser, with
// whichever client resized last deciding that size. A viewer whose window was
// smaller than it then received cursor moves past its own last row and column,
// which is the smeared and duplicated text a multi-machine setup reports. (The
// other direction is harmless — a viewer wider than the stream shows margin.)
// With one attach per viewer, tmux itself does the sizing, per client.
const CLIENT_ID = /^[A-Za-z0-9_-]{1,64}$/;
// The id only ever becomes a Map key — it never reaches a shell — but it comes
// from the browser, so it is bounded and charset-checked all the same. Anything
// unusable collapses onto one shared id, which is exactly the old behaviour: a
// stale cached bundle that sends no id keeps working (sharing a PTY, as before)
// instead of minting a fresh ssh on every reconnect.
export const safeClientId = (raw) => (CLIENT_ID.test(String(raw ?? '')) ? String(raw) : 'shared');
export const terminalKey = (boxId, clientId) => `term:${boxId}:${safeClientId(clientId)}`;
export const localKey = (clientId) => `local:${safeClientId(clientId)}`;

// The close code a /term client sends when its viewer is leaving for good (the
// pane is being replaced, not reloaded): the handler then drops that viewer's PTY
// at once — if no other socket still watches it — instead of holding it for the
// grace window, during which tmux reports the session attached and its agent
// notifications stay suppressed. Every other close keeps the grace window.
// Mirrored by src/web/termClose.ts (pinned by test/termClose.test.js).
export const TERM_RELEASE_CODE = 4000;

// The WebSocket close code `/term` sends when the pane asked for a session the
// terminal may not create (sshCommand.js, terminalOwnsSession) and that session
// is not on the box. The browser then drops the pane's override and reopens on
// the box's own session. Mirrored by src/web/termClose.ts; test/termClose.test.js
// pins the two together.
export const TERM_NO_SESSION_CODE = 4005;

// The group a PTY belongs to: a box id for terminals and provisions, this
// constant for the host's own shell. Callers act on groups ("drop this box's
// terminals", "is any login live for this box?") because a single box now spans
// several keys.
export const LOCAL_GROUP = '__local__';

export function createSessionManager({ hostKeyPolicy = 'accept-new', graceSeconds = 45, spawnEnv = process.env, sshConfigFile, knownHostsFile, controlDir, controlPersist, localSession = 'local', maxViewersPerBox = 8, spawn = nodePty.spawn } = {}) {
  const entries = new Map(); // key -> entry

  // Bytes of recent PTY output kept per session so a reattaching client gets the
  // current screen (e.g. a password prompt) replayed instead of a blank terminal.
  const REPLAY_MAX = 64 * 1024;
  // Strip terminal *queries* — Device Attributes (CSI … c) and Device Status
  // Report (CSI … n) — from REPLAYED output only. The program that issued the
  // query is long gone, so replaying it just makes the client's emulator answer
  // (e.g. "\x1b[>0;276;0c") and that answer gets injected as keystrokes into the
  // shell. Live output keeps its queries so the asking program still gets a reply.
  const QUERY_RE = /\x1b\[[?>=]?[0-9;]*[cn]/g;
  // Prefixed to the replay so it rebuilds a BLANK screen. A reattaching client
  // is usually a dropped WebSocket coming back inside the grace window, and its
  // emulator was never cleared — it still holds the screen it drew. Writing the
  // buffer over that re-runs the window's scrolls and absolute cursor moves on
  // top of the cells they already produced, which is duplicated lines and
  // characters landing in the wrong columns. It also strands the client's own
  // "[disconnected…]"/"[connecting…]" notices in the pane, which tmux's redraw
  // does not reliably paint over (it only repaints cells tmux thinks changed).
  // The SGR reset leads and is load-bearing: CSI 2J fills with the CURRENT
  // background colour, so clearing while the client still carries a full-screen
  // program's background would flood the terminal instead of blanking it.
  const REPLAY_CLEAR = '\x1b[0m\x1b[H\x1b[2J';
  // Terminal MODES ride ahead of the replay. A reloaded page reattaches with a
  // fresh xterm (every mode off), and tmux announces mouse tracking, bracketed
  // paste, cursor-key mode and the alternate screen only at attach or when one
  // changes — after a busy session that announcement has long left the 64KB
  // buffer. The attach() size nudge does not recover it over ssh: the two
  // back-to-back resizes collapse into one unchanged size on the box, so tmux
  // never redraws. Without mouse tracking xterm turns each wheel tick into an
  // arrow key, and scrolling walks the prompt history instead of the pane; only
  // a hard refresh's webfont refit (a REAL resize) used to bring it back.
  // So each DEC private mode's last state is tracked from the live stream and
  // re-encoded by us — never the box's bytes — in the order the stream last set
  // them: in xterm any mouse-mode reset turns tracking off, so numeric order
  // (…1002h, 1003l) would replay tmux's "reset all, set some" as mouse OFF.
  // DECCKM, mouse tracking/encodings, focus events, alt screen, bracketed paste,
  // and tmux 3.6's subscription to light/dark changes (2031).
  const REPLAY_MODES = new Set(['1', '1000', '1002', '1003', '1004', '1005', '1006', '1015', '47', '1047', '1049', '2004', '2031']);
  const MODE_RE = /\x1b\[\?([0-9;]*)([hl])/g;
  // A mode sequence cut off at a chunk boundary, carried into the next chunk.
  const MODE_PARTIAL_RE = /\x1b(?:\[(?:\?[0-9;]*)?)?$/;
  function trackModes(entry, d) {
    const s = entry.modeTail + d;
    for (const m of s.matchAll(MODE_RE)) {
      for (const n of m[1].split(';')) {
        if (!REPLAY_MODES.has(n)) continue;
        entry.modes.delete(n); // re-insert so Map order = order of last set
        entry.modes.set(n, m[2]);
      }
    }
    const partial = s.slice(-32).match(MODE_PARTIAL_RE);
    entry.modeTail = partial ? partial[0] : '';
  }
  function replayModes(entry) {
    let out = '';
    for (const [n, v] of entry.modes) out += `\x1b[?${n}${v}`;
    return out;
  }
  function pipeOutput(entry) {
    entry.modes = new Map();
    entry.modeTail = '';
    entry.pty.onData((d) => {
      trackModes(entry, d);
      entry.buffer = (entry.buffer + d).slice(-REPLAY_MAX);
      for (const fn of entry.listeners) {
        try { fn(d); } catch { /* listener error must not break the fan-out */ }
      }
    });
  }

  // `attachOnly`: the session is not the terminal's to create (see
  // terminalOwnsSession in sshCommand.js). The client attaches by exact name
  // and, when the session is not on the box, exits ATTACH_NO_SESSION_EXIT
  // having created nothing; the entry keeps its exit code so the route can say
  // which exit it was.
  function open({ key, box, session, size, attachOnly = false }) {
    const existing = entries.get(key);
    if (existing && !existing.exited) {
      if (existing.session === session) {
        if (existing.graceTimer) { clearTimeout(existing.graceTimer); existing.graceTimer = null; }
        return existing;
      }
      // Same viewer key, a DIFFERENT session: the live/grace-window entry is
      // still attached to the session the caller is trying to leave (a pane-
      // local session switch closes the WS and reopens with the same client
      // id), so reusing it would silently reattach the OLD session instead of
      // the one just requested. close() kills this ATTACH client only — the
      // on-box tmux session itself keeps running — and we fall through to
      // spawn a fresh PTY targeting the new session.
      close(existing);
    }
    // `|| key` keeps a caller that has no box id (only tests) grouped under its
    // own key, so a missing id can never silently merge two boxes into one
    // group. Every real caller passes a stored box, which always has an id.
    const group = box?.id || key;
    // A viewer id is browser-supplied and each new one costs a real ssh process
    // and a real tmux client, so the count is bounded. Checked only past the
    // reuse branch above: a viewer already holding a PTY must always be able to
    // reconnect, even once the cap is reached.
    assertViewerRoom(group);
    const argv = buildAttachArgv(box, session, { hostKeyPolicy, sshConfigFile, knownHostsFile, controlDir, controlPersist, attachOnly: attachOnly === true });
    const pty = spawn('ssh', argv, {
      name: 'xterm-256color',
      cols: size.cols,
      rows: size.rows,
      cwd: process.cwd(),
      env: spawnEnv,
    });
    const entry = { key, group, kind: 'terminal', pty, listeners: new Set(), exitCbs: new Set(), graceTimer: null, exited: false, exitCode: null, buffer: '', session, attachOnly: attachOnly === true };
    pipeOutput(entry);
    pty.onExit((e) => {
      entry.exited = true;
      entry.exitCode = e?.exitCode ?? null;
      if (entry.graceTimer) { clearTimeout(entry.graceTimer); entry.graceTimer = null; }
      if (entries.get(key) === entry) entries.delete(key);
      for (const cb of entry.exitCbs) cb();
    });
    entries.set(key, entry);
    return entry;
  }

  // `attachOnly` (hostRunner = user-manager): the session was created outside
  // the sandbox by localTmuxScope, and this client must never create one — a
  // session made here would be a confined shell that looks normal. An absent
  // session then fails to attach and the pty exits.
  function openLocal({ key, shell, size, attachOnly = false }) {
    const existing = entries.get(key);
    if (existing && !existing.exited) {
      if (existing.graceTimer) { clearTimeout(existing.graceTimer); existing.graceTimer = null; }
      return existing;
    }
    // `-u` forces UTF-8 client output so glyphs survive a C/POSIX locale (see the
    // same flag and rationale in buildAttachArgv).
    // No `-D` — see buildAttachArgv. The host's own shell is viewable from
    // several machines too, and it has the same one-screen-per-viewer need.
    let args;
    if (attachOnly) {
      // `=` pins the target to the exact name; a bare name prefix-matches.
      args = ['-u', 'attach-session', '-t', `=${localSession}`];
    } else {
      args = ['-u', 'new-session', '-A', '-s', localSession];
      if (shell === 'omz') args.push('exec zsh');
      else if (shell === 'omb') args.push('exec bash');
    }
    const pty = spawn('tmux', args, {
      name: 'xterm-256color',
      cols: size.cols,
      rows: size.rows,
      cwd: process.cwd(),
      env: spawnEnv,
    });
    const entry = { key, group: LOCAL_GROUP, kind: 'local', pty, listeners: new Set(), exitCbs: new Set(), graceTimer: null, exited: false, buffer: '' };
    pipeOutput(entry);
    pty.onExit(() => {
      entry.exited = true;
      if (entry.graceTimer) { clearTimeout(entry.graceTimer); entry.graceTimer = null; }
      if (entries.get(key) === entry) entries.delete(key);
      for (const cb of entry.exitCbs) cb();
    });
    entries.set(key, entry);
    return entry;
  }

  function provision({ key, box, script }) {
    const existing = entries.get(key);
    if (existing && !existing.exited) {
      if (existing.graceTimer) { clearTimeout(existing.graceTimer); existing.graceTimer = null; }
      return existing;
    }
    const argv = buildProvisionArgv(box, script, { hostKeyPolicy, sshConfigFile, knownHostsFile, controlDir, controlPersist });
    const pty = spawn('ssh', argv, {
      name: 'xterm-256color',
      cols: 120,
      rows: 40,
      cwd: process.cwd(),
      env: spawnEnv,
    });
    const entry = { key, group: box?.id || key, kind: 'provision', pty, listeners: new Set(), exitCbs: new Set(), graceTimer: null, exited: false, exitCode: null, buffer: '' };
    pipeOutput(entry);
    pty.onExit(({ exitCode }) => {
      entry.exited = true;
      entry.exitCode = exitCode;
      if (entry.graceTimer) { clearTimeout(entry.graceTimer); entry.graceTimer = null; }
      if (entries.get(key) === entry) entries.delete(key);
      for (const cb of entry.exitCbs) cb();
    });
    entries.set(key, entry);
    return entry;
  }

  // The Android app's invisible tmux client. The app renders capture-pane
  // snapshots and never attaches a terminal — which meant it could never make
  // tmux reflow the window to phone geometry the way an attached browser does
  // (`window-size latest`). This gives its poll loop a REAL client of the
  // phone's cols×rows, keyed like any viewer (so group closes and the
  // per-box viewer cap apply), whose output nobody watches. Lifetime is a
  // rolling TTL refreshed by each poll rather than listener-count grace,
  // because there is never a listener: ~30s after the last poll the client
  // detaches, and the window keeps its last size until another client acts —
  // tmux's own rule, identical to closing one of two browsers.
  const SIZED_TTL_MS = 30_000;
  const SIZED_ID = /^[A-Za-z0-9_-]{1,60}$/;
  function ensureSizedViewer({ box, session, clientId, cols, rows, attachOnly = false }) {
    // Refused, not collapsed: safeClientId's 'shared' fallback would let a
    // malformed id resize a browser viewer's PTY out from under it.
    if (!SIZED_ID.test(String(clientId ?? ''))) return null;
    const key = terminalKey(box.id, `app-${clientId}`);
    // `attachOnly` as for a browser pane: a session that is not the terminal's
    // to create (a device's view of a worker's session) is attached, never made.
    const entry = open({ key, box, session, size: { cols, rows }, attachOnly });
    entry.headless = true;
    if (!entry.exited && (entry.pty.cols !== cols || entry.pty.rows !== rows)) {
      resize(entry, { cols, rows });
    }
    if (entry.sizedTimer) clearTimeout(entry.sizedTimer);
    entry.sizedTimer = setTimeout(() => {
      // A listener means a real terminal adopted this key; its lifecycle wins.
      if (entry.listeners.size === 0) close(entry);
    }, SIZED_TTL_MS);
    entry.sizedTimer.unref?.();
    return entry;
  }

  function attach(entry, onData) {
    if (entry.graceTimer) { clearTimeout(entry.graceTimer); entry.graceTimer = null; }
    // Replay recent output so a (re)attaching client sees the current screen —
    // e.g. a password prompt from a session opened before this client connected —
    // instead of a blank terminal until the next keystroke.
    if (entry.buffer) {
      const replay = entry.buffer.replace(QUERY_RE, '');
      if (replay) { try { onData(replayModes(entry) + REPLAY_CLEAR + replay); } catch { /* ignore */ } }
    }
    entry.listeners.add(onData);
    if (!entry.exited) {
      // node-pty's resize() mutates the size its getters report, so capture the
      // real width first — reading pty.cols again after the shrink would
      // "restore" to the shrunken value and ratchet the PTY narrower forever.
      try {
        const { cols, rows } = entry.pty;
        entry.pty.resize(cols === 1 ? 2 : cols - 1, rows);
        entry.pty.resize(cols, rows);
      } catch {}
    }
    return () => entry.listeners.delete(onData);
  }
  function onExit(entry, cb) { entry.exitCbs.add(cb); return () => entry.exitCbs.delete(cb); }
  function write(entry, data) { if (!entry.exited) entry.pty.write(data); }
  function resize(entry, { cols, rows }) {
    if (!entry.exited) { try { entry.pty.resize(Math.min(cols, 1000), Math.min(rows, 1000)); } catch {} }
  }
  // Deletions below check identity, not just the key: a grace timer (or a
  // straggling close()) can outlive its entry when the PTY exits on its own and
  // the client reopens the box — deleting blindly by key would evict the NEW
  // session, flip hasLiveSession() to false while an interactive login is live
  // (probe/terminal collision), and let the next open spawn a duplicate ssh.
  function detach(entry) {
    if (entry.exited || entry.graceTimer || entry.listeners.size > 0) return;
    entry.graceTimer = setTimeout(() => {
      try { entry.pty.kill(); } catch {}
      if (entries.get(entry.key) === entry) entries.delete(entry.key);
    }, graceSeconds * 1000);
  }
  function close(entry) {
    entry.exited = true;
    if (entry.graceTimer) { clearTimeout(entry.graceTimer); entry.graceTimer = null; }
    if (entry.sizedTimer) { clearTimeout(entry.sizedTimer); entry.sizedTimer = null; }
    try { entry.pty.kill(); } catch {}
    if (entries.get(entry.key) === entry) entries.delete(entry.key);
  }
  // Close the PTY only when no listener remains attached. Provision sockets use
  // this instead of close(): provision() hands the SAME entry to a second
  // socket with the same key, so a replaced socket's straggling close must not
  // abort the script its replacement is still watching (the nonzero exit would
  // roll the box back as if the user cancelled).
  function closeIfUnwatched(entry) {
    if (!entry.exited && entry.listeners.size > 0) return false;
    close(entry);
    return true;
  }
  function closeKey(key) {
    const entry = entries.get(key);
    if (entry) close(entry);
  }
  function liveInGroup(group, kind) {
    const out = [];
    for (const entry of entries.values()) {
      if (entry.exited || entry.group !== group) continue;
      if (kind && entry.kind !== kind) continue;
      out.push(entry);
    }
    return out;
  }
  function assertViewerRoom(group) {
    if (!(maxViewersPerBox > 0)) return;
    const live = liveInGroup(group, 'terminal');
    let room = live.length;
    if (room < maxViewersPerBox) return;
    // A PTY with no listener is a browser tab that has gone away; its ssh is
    // held only so a reconnect inside the grace window can reclaim it. That
    // reservation yields to a real viewer rather than refusing one — otherwise
    // a handful of opened-and-closed tabs would lock a box out of new viewers
    // for the whole grace window. Oldest first: Map preserves insertion order.
    for (const entry of live) {
      if (room < maxViewersPerBox) break;
      if (entry.listeners.size > 0) continue;
      close(entry);
      room -= 1;
    }
    if (room >= maxViewersPerBox) {
      throw new Error(`too many viewers for this box (max ${maxViewersPerBox})`);
    }
  }
  // Act on every PTY a box owns, since one box now spans a key per viewer.
  // Passing `kind` narrows it: editing a box's connection fields drops its
  // terminals so they reconnect with the new settings, and must NOT abort an
  // interactive setup finish on the same box — that PTY is someone part-way
  // through typing an ssh password.
  function closeGroup(group, kind) {
    for (const entry of liveInGroup(group, kind)) close(entry);
  }
  // True while a box's ssh/PTY is alive (connecting, attached, or in its grace
  // window). The status checker uses this to avoid probing a box that has an
  // active interactive session on the shared ControlMaster socket.
  function hasLiveSession(key) {
    const entry = entries.get(key);
    return !!(entry && !entry.exited);
  }

  // "Is any interactive login live for this box?" — the question the probe and
  // Fleet guards actually mean, so they never fire a BatchMode ssh into a live
  // password prompt. It used to test two literal keys (the box id and the
  // provision key); with a viewer id in a terminal's key that no longer finds
  // anything, so it asks the group instead and covers every viewer at once.
  function hasLiveSessionForBox(boxId) {
    return liveInGroup(boxId).length > 0;
  }

  // "Has any live PTY of this box printed anything?" ssh is silent while it
  // connects (measured against a real client in sessions.integration.test.js:
  // a peer that never sends its banner draws no output for the whole
  // ConnectTimeout), and what it prints first with no master behind it is the
  // password or passphrase prompt. So a live PTY with no output is still
  // connecting and says nothing about a login, which is what the status
  // checker needs to know before it calls a box "needs login". Keys typed into
  // a connecting PTY are echoed by the tty and count as output; that only
  // falls back to the old answer.
  function hasOutputForBox(boxId) {
    return liveInGroup(boxId).some((entry) => entry.buffer.length > 0);
  }

  return { open, openLocal, provision, ensureSizedViewer, attach, onExit, write, resize, detach, close, closeIfUnwatched, closeKey, closeGroup, hasLiveSession, hasLiveSessionForBox, hasOutputForBox, _count: () => entries.size };
}
