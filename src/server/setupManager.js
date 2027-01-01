import { randomUUID } from 'node:crypto';
import { buildEnsureTmuxRemote } from './boxActions.js';
import { newestFirst } from './jobOrder.js';

// Statuses that will not resume on their own. `needs-interactive` is stable
// across restarts (a paused, user-actionable state — no live process), so it is
// NOT reconciled. Only `running` (a live ssh child that died with the process)
// is converted to `interrupted` on load.
//
// Both sniffers below run on every stderr chunk, and stderr is written by the
// box. They are literal searches rather than the regexes they replaced
// (/a terminal is required to read the password|sudo:[^\n]*password is
// required|askpass/i and /Permission denied \([^)]*(?:password|
// keyboard-interactive)[^)]*\)/i), which backtracked per start position and
// went quadratic on a run of `sudo:` or an unclosed `Permission denied (`.
// Same matches for that wording, pinned against the old regexes by
// test/setupManager.test.js.
// ASCII-only folding keeps indices stable, like the regexes' non-unicode /i.
const asciiLower = (s) => s.replace(/[A-Z]+/g, (m) => m.toLowerCase());

// What a `sudo:` line says when sudo wants a password it cannot ask for.
// Classic sudo: `a password is required` (under -n; its no-terminal message is
// the unanchored phrase below). sudo-rs, the default sudo from Ubuntu 25.10,
// says neither: `A terminal is required to authenticate` with no terminal and
// `interactive authentication is required` under -n. Without those two a
// sudo-rs box that needs a password failed as `setup exited 1`, with no
// interactive finish offered.
const SUDO_LINE_PHRASES = ['password is required', 'a terminal is required to authenticate', 'interactive authentication is required'];

export function sudoPasswordPrompt(text) {
  const s = asciiLower(String(text));
  if (s.includes('a terminal is required to read the password') || s.includes('askpass')) return true;
  return s.split('\n').some((line) => {
    const at = line.indexOf('sudo:');
    return at >= 0 && SUDO_LINE_PHRASES.some((phrase) => line.indexOf(phrase, at + 5) >= 0);
  });
}

// ssh's own auth failure, for a box whose sshd actually offers an interactive
// method. The setup run is BatchMode (see buildSetupArgv), so ssh may not
// prompt and gives up the moment publickey fails — but the interactive finish
// (buildProvisionArgv: -tt, no BatchMode) CAN answer that prompt, so such a job
// is parked for the user rather than failed.
//
// The parenthesised list is the set of methods the SERVER offers, and matching
// on it is what keeps key-auth boxes on their existing path: a plain
// `Permission denied (publickey).` has no interactive method to fall back to,
// so it stays a hard error exactly as before. Anchored on the literal ssh
// wording rather than a bare /password/ so unrelated script output that happens
// to mention a password cannot park a job.
//
// A later `Permission denied (` before the same `)` sees a suffix of the
// earlier one's method list, so the scan resumes after each `)` and stops at
// the first opener with no `)` after it.
export function sshPasswordDenial(text) {
  const s = asciiLower(String(text));
  const open = 'permission denied (';
  for (let at = s.indexOf(open); at >= 0; at = s.indexOf(open, at)) {
    const close = s.indexOf(')', at + open.length);
    if (close < 0) return false;
    const methods = s.slice(at + open.length, close);
    if (methods.includes('password') || methods.includes('keyboard-interactive')) return true;
    at = close + 1;
  }
  return false;
}

// Statuses that will never change again on their own — used by prune() to
// decide what is safe to evict from the in-memory jobs map. 'superseded' is a
// stale needs-interactive job replaced by a newer run for the same box.
const TERMINAL = new Set(['done', 'error', 'interrupted', 'superseded']);

export function createSetupManager({
  sshStream,
  buildSetupArgv,
  buildScript = (box, options) => buildEnsureTmuxRemote(box.sessionName, box.startupCommand, {
    installOhMyTmux: !!options.ohMyTmux,
    installOhMyZsh: !!options.ohMyZsh,
    installOhMyBash: !!options.ohMyBash,
    tools: options.tools || [],
    // The session is created by the ensureSession step instead, after seeding.
    createSession: false,
  }),
  probe = async () => true,
  // Post-setup AI-auth seeding. Both default to null: an unwired manager skips
  // the step entirely, which is also what every existing test constructs.
  seed = null,
  getBox = null,
  // Pre-creates the box's tmux session, as the last step of a successful job.
  // It must run after `seed`: a session's shell reads its rc files once, at
  // creation, so one created earlier holds an environment with no seeded token
  // in it.
  ensureSession = null,
  // Post-setup Claude statusline push. Default null: an unwired manager skips
  // the step, which is what existing tests construct.
  pushStatusline = null,
  // Post-setup agent-state hooks push (claudeAgentHooks.js). Default null:
  // an unwired manager skips the step, which is what existing tests
  // construct. Gated like the statusline by the one `claude` tools selection
  // (wantsClaudeStack); the box then decides via its own command -v claude check.
  pushAgentHooks = null,
  // Post-setup agent mail push (claudeAgentMail.js): tmx, its skill, the mail hooks and the
  // permission rule. Default null: an unwired manager skips the step. Called as
  // pushAgentMail(box, { claude, opencode }) with the ticked selection when either the Claude
  // stack or `opencode` is ticked; the box decides which of the ticked agents it has.
  pushAgentMail = null,
  // Post-setup voice-link push (claudeVoiceLink.js). Default null: an
  // unwired manager skips the step. Same one-knob gate as the statusline and
  // the hooks; the box decides via its own command -v claude check.
  pushVoiceLink = null,
  // Post-setup OpenCode agent-state plugin push (opencodeAgentPlugin.js).
  // Default null: an unwired manager skips the step. Its own one knob, the
  // `opencode` tool selection; the box decides via its own command -v check.
  pushOpencodePlugin = null,
  pushOscReporter = null,
  // Repo-scoped GitHub access (githubKeeper.js): the tokens and their two scripts, for a box that
  // has repos of a connected account (`wantsGithubAccess(boxId)`). Both default null: an unwired
  // manager skips the step.
  wantsGithubAccess = null,
  pushGithubAccess = null,
  // Post-setup saved Fleet Command script (fleetScriptsStore.getScript). Default
  // null: an unwired manager skips the phase entirely, which is what every
  // existing test constructs — same pattern as seed/pushStatusline/pushAgentHooks.
  getScript = null,
  load, save,
  hostKeyPolicy = 'accept-new', sshConfigFile, knownHostsFile, controlDir, controlPersist,
  now = () => new Date().toISOString(),
  nowMs = () => Date.now(),
  makeId = randomUUID,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  maxJobs = 50, maxLogBytes = 65536, taskTimeoutMs = 600000,
  readyAttempts = 10, readyDelayMs = 3000,
  logPersistMs = 250, logPersistBytes = 8192,
}) {
  const jobs = new Map();
  const runningHandles = new Map(); // jobId -> ssh handle
  const settles = new Map();        // jobId -> run promise (test seam)

  for (const j of load() || []) {
    // One bad history row must never keep the server from booting (the store
    // only validates "is an array") — same guard as the fleet manager's load.
    if (!j || typeof j !== 'object' || typeof j.id !== 'string') continue;
    if (j.status === 'running') { j.status = 'interrupted'; j.phase = null; j.finishedAt = j.finishedAt || now(); }
    jobs.set(j.id, j);
  }
  persist();

  function ordered() { return [...jobs.values()].sort(newestFirst); }
  // Retention policy shared by prune() and persist() so the in-memory map and the
  // persisted file never diverge: every non-terminal job (running or
  // needs-interactive — still in flight or awaiting the user) is always kept, and
  // the newest maxJobs TERMINAL jobs are kept as history. maxJobs caps history
  // only; active jobs are never dropped (losing a running job would make its
  // outcome unobservable and its ssh child uncancellable).
  function retainedIds() {
    const all = ordered();
    const keep = new Set();
    for (const j of all) if (!TERMINAL.has(j.status)) keep.add(j.id);
    let terminalKept = 0;
    for (const j of all) {
      if (TERMINAL.has(j.status) && terminalKept < maxJobs) { keep.add(j.id); terminalKept += 1; }
    }
    return keep;
  }
  function prune() {
    const keep = retainedIds();
    for (const id of [...jobs.keys()]) if (!keep.has(id)) jobs.delete(id);
  }
  function persist() { prune(); save(ordered()); }
  function summary(j) {
    return { id: j.id, boxId: j.boxId, boxLabel: j.boxLabel, status: j.status, phase: j.phase, options: j.options, error: j.error, needs: j.needs ?? null, seed: j.seed ?? null, statusline: j.statusline ?? null, agentHooks: j.agentHooks ?? null, agentMail: j.agentMail ?? null, voiceLink: j.voiceLink ?? null, opencodePlugin: j.opencodePlugin ?? null, oscReporter: j.oscReporter ?? null, githubAccess: j.githubAccess ?? null, postScript: j.postScript ?? null, createdAt: j.createdAt, finishedAt: j.finishedAt };
  }
  function appendLog(j, text) { if (text) j.log = (j.log + text).slice(-maxLogBytes); }
  function normalizeOptions(o = {}) {
    // A saved Fleet Command script to run as the last step of setup. `scriptId`
    // is only ever a LOOKUP KEY against fleetScriptsStore — nothing user-typed
    // reaches a shell through it, the same chokepoint discipline
    // iconCatalog.js/voiceCatalog.js apply to their allowlists. The 128-char cap
    // is defensive only (an id is `fs-<uuid>`, 39 chars).
    const scriptId = typeof o.scriptId === 'string' && o.scriptId.trim()
      ? o.scriptId.trim().slice(0, 128)
      : null;
    // A frozen display label, fleet.js's own rule: dropped when blank or
    // oversized, and NEVER resolved back against the store, so renaming or
    // deleting a script cannot rewrite what a past job says it ran. An orphan
    // name (no id) is a label for nothing, so it goes too.
    const rawName = typeof o.scriptName === 'string' ? o.scriptName.trim() : '';
    return {
      ohMyTmux: !!o.ohMyTmux, ohMyZsh: !!o.ohMyZsh, ohMyBash: !!o.ohMyBash,
      tools: Array.isArray(o.tools) ? o.tools : [],
      seedAiAuth: !!o.seedAiAuth,
      claudeStatusline: !!o.claudeStatusline,
      scriptId,
      scriptName: scriptId && rawName && rawName.length <= 80 ? rawName : null,
    };
  }
  function currentForBox(boxId) { return ordered().find((j) => j.boxId === boxId) || null; }

  function finish(j, status) {
    j.status = status;
    j.phase = null;
    if (status !== 'needs-interactive') j.finishedAt = now();
    persist();
    settles.delete(j.id);
  }

  // The one place a job becomes 'done'. Seeding runs here rather than in the
  // browser so closing the tab can't silently skip it (the whole point of this
  // step), and it runs BEFORE the status flip because setupPoller stops polling
  // the moment it reads a terminal status.
  //
  // A seed failure is recorded, never promoted: setup itself succeeded, and a
  // missing host credential must not turn a good box red. j.cancelled means the
  // box is on its way out (usually removal), so seeding it is pointless.
  // The post-setup saved-script phase. Never throws and never fails the job:
  // setup itself succeeded, the box is usable, and marking it broken over the
  // operator's own script would be wrong (the rule seed/statusline/agent-hooks
  // already follow). The script's OUTPUT goes into the shared job log via
  // streamRemote — there is deliberately no second copy of it on the result.
  async function runSavedScript(j, box) {
    const label = j.options.scriptName || 'script';
    let rec;
    try { rec = await getScript(j.options.scriptId); }
    catch { return { target: label, ok: false, error: 'saved script could not be read' }; }
    // Resolved by id at run time rather than snapshotted, so a script deleted
    // in the minutes between clicking Provision and this phase is a skip.
    if (!rec || !rec.script) return { target: label, ok: false, skipped: 'saved script no longer exists' };
    const target = rec.name || label;
    let code;
    try { code = await streamRemote(j, box, rec.script); }
    catch (e) { return { target, ok: false, error: e?.message || 'script failed' }; }
    if (code === 0) return { target, ok: true };
    // 124 is the transport's timeout code, the same reading run() gives it.
    if (code === 124) return { target, ok: false, error: 'script timed out' };
    return { target, ok: false, error: `exited ${code}` };
  }

  async function completeDone(j, box) {
    if (seed && j.options.seedAiAuth && box && !j.cancelled) {
      j.phase = 'seeding';
      persist();
      try {
        j.seed = await seed(box);
      } catch {
        // Never echo the rejection: it could carry secret-adjacent material,
        // and 'all' means the step died before per-target results existed.
        j.seed = [{ target: 'all', ok: false, error: 'seed failed' }];
      }
    }
    // The Claude stack (statusline + agent-state hooks) is ONE knob: the
    // `claude` tool selection. Strict consolidation — an unchecked box means
    // touch nothing claude-related, even on a box that already has Claude
    // (this deliberately replaced v1.24.10's always-on hooks push). The
    // legacy `claudeStatusline` flag from a stale browser bundle still counts
    // as asking for the stack, so old clients gain the hooks rather than
    // falling into a compat hole. The box itself still decides via a
    // command -v claude check, so a claude-less box records a skip — and the
    // CLI install step ran earlier in this same job, so a freshly ticked box
    // has its claude by the time these run. Skips/failures are recorded,
    // never promoted: setup succeeded, and a box without Claude Code must
    // not turn red.
    const wantsClaudeStack = (j.options.tools || []).includes('claude') || !!j.options.claudeStatusline;
    if (pushStatusline && wantsClaudeStack && box && !j.cancelled) {
      j.phase = 'statusline';
      persist();
      try { j.statusline = await pushStatusline(box); }
      catch { j.statusline = { target: 'statusline', ok: false, error: 'statusline push failed' }; }
    }
    if (pushAgentHooks && wantsClaudeStack && box && !j.cancelled) {
      j.phase = 'agent-hooks';
      persist();
      try { j.agentHooks = await pushAgentHooks(box); }
      catch { j.agentHooks = { target: 'agent-hooks', ok: false, error: 'agent hooks push failed' }; }
    }
    // Agent mail serves both agents: it also runs for the `opencode` selection alone. It acts
    // on the ticked selection, handed to it as { claude, opencode } (the same strict rule:
    // an unticked agent's half is never touched, even on a box that has that agent); the box
    // then decides which of the ticked agents it has. Every other Claude phase above and
    // below stays behind `wantsClaudeStack`.
    const wantsOpencode = (j.options.tools || []).includes('opencode');
    if (pushAgentMail && (wantsClaudeStack || wantsOpencode) && box && !j.cancelled) {
      j.phase = 'agent-mail';
      persist();
      try { j.agentMail = await pushAgentMail(box, { claude: wantsClaudeStack, opencode: wantsOpencode }); }
      catch { j.agentMail = { target: 'agent-mail', ok: false, error: 'agent mail push failed' }; }
    }
    if (pushVoiceLink && wantsClaudeStack && box && !j.cancelled) {
      j.phase = 'voice-link';
      persist();
      try { j.voiceLink = await pushVoiceLink(box); }
      catch { j.voiceLink = { target: 'voice-link', ok: false, error: 'voice link push failed' }; }
    }
    // The OpenCode agent-state plugin: the `opencode` tool selection is its one
    // knob, the same strict rule as the Claude stack (unchecked touches nothing
    // opencode-related). The catalog install ran earlier in this job, and the
    // box decides via its own presence check, so an opencode-less box records a
    // skip. Recorded, never promoted. A running OpenCode server hot-loads the
    // file, so there is no restart to arrange.
    if (pushOpencodePlugin && (j.options.tools || []).includes('opencode') && box && !j.cancelled) {
      j.phase = 'opencode-plugin';
      persist();
      try { j.opencodePlugin = await pushOpencodePlugin(box); }
      catch { j.opencodePlugin = { target: 'opencode-plugin', ok: false, error: 'opencode plugin push failed' }; }
    }
    // OSC 7501 pane reporter: the box decides (python3 + tmux presence), so no
    // option gate. Recorded, never promoted; runs before the saved script and
    // ensureSession like every other asset push.
    if (pushOscReporter && box && !j.cancelled) {
      j.phase = 'osc-reporter';
      persist();
      try { j.oscReporter = await pushOscReporter(box); }
      catch { j.oscReporter = { target: 'osc-reporter', ok: false, error: 'osc reporter push failed' }; }
    }
    // Repo-scoped GitHub access: the box's list of repos is its knob, not a tool selection, and
    // whether it has one is the keeper's to say. An answer that fails skips the phase. The saved
    // script after it can already clone. Recorded, never promoted.
    if (wantsGithubAccess && pushGithubAccess && box && !j.cancelled) {
      let wanted = false;
      try { wanted = await wantsGithubAccess(box.id); } catch { /* skipped */ }
      if (wanted && !j.cancelled) { // asking may take a while
        j.phase = 'github-access';
        persist();
        try { j.githubAccess = await pushGithubAccess(box); }
        catch { j.githubAccess = { target: 'github-access', ok: false, error: 'github access push failed' }; }
      }
    }
    // The operator's own bootstrap: last of the installs, and strictly BEFORE
    // ensureSession. A shell reads its rc files once at startup, so a script
    // that edits .zshrc/.bashrc/.tmux.conf has to land before the box's tmux
    // session is created — the same ordering rule the seed already imposes.
    // Recorded, never promoted; see runSavedScript.
    if (getScript && j.options.scriptId && box && !j.cancelled) {
      j.phase = 'script';
      persist();
      try { j.postScript = await runSavedScript(j, box); }
      catch { j.postScript = { target: j.options.scriptName || 'script', ok: false, error: 'script failed' }; }
    }
    // Strictly after the seed, so the session's first shell reads rc files that
    // already carry the token. Failure is swallowed: attaching creates the
    // session anyway (`new-session -A`), so this costs a convenience, not the
    // box.
    if (ensureSession && box && !j.cancelled) {
      try { await ensureSession(box, j.options); } catch { /* attach will create it */ }
    }
    finish(j, 'done');
  }

  // Spawn one remote script over the setup transport and stream it into the
  // job log. Shared by the setup run and the post-setup saved-script phase:
  // both need the same spawn / append / coalesced-persist / handle-register /
  // exit-code sequence, and only the setup run cares about stderr (it sniffs
  // for password prompts). Registering the handle under the job id is what
  // makes cancelForBox able to kill whichever of the two is in flight.
  async function streamRemote(j, box, script, { onStderr = null, timeoutMs = taskTimeoutMs } = {}) {
    const argv = buildSetupArgv(box, script, { hostKeyPolicy, sshConfigFile, knownHostsFile, controlDir, controlPersist });
    // Coalesced log persistence: a chatty install emits thousands of chunks,
    // and a full-history save per chunk is a multi-MB stringify each time.
    // Status/phase transitions still persist immediately; finish() flushes
    // the tail.
    let lastLogPersist = nowMs();
    let pendingLogBytes = 0;
    const handle = sshStream(argv, {
      timeout: timeoutMs,
      onData: (chunk, stream) => {
        appendLog(j, chunk);
        if (stream === 'stderr' && onStderr) onStderr(chunk);
        pendingLogBytes += chunk.length;
        const t = nowMs();
        if (t - lastLogPersist >= logPersistMs || pendingLogBytes >= logPersistBytes) {
          lastLogPersist = t;
          pendingLogBytes = 0;
          persist();
        }
      },
    });
    runningHandles.set(j.id, handle);
    try {
      const { code } = await handle.done;
      return code;
    } finally {
      runningHandles.delete(j.id);
    }
  }

  async function run(j, box, { waitForSsh, readyTimeoutMs = null }) {
    try {
      if (waitForSsh) {
        j.phase = 'waiting-ssh'; persist();
        // A box that boots slowly (a provisioned VM) is given a deadline on the
        // injected clock instead of the attempt count: probe every readyDelayMs
        // until the probe succeeds, the job is cancelled, or the clock passes
        // start + readyTimeoutMs (a probe made exactly at the deadline still
        // counts). Anything but a positive finite number keeps the attempts rule.
        const deadline = Number.isFinite(readyTimeoutMs) && readyTimeoutMs > 0 ? nowMs() + readyTimeoutMs : null;
        const more = (i) => (deadline === null ? i < readyAttempts : nowMs() <= deadline);
        let ready = false;
        for (let i = 0; more(i) && !ready && !j.cancelled; i++) {
          try { ready = await probe(box); } catch { ready = false; }
          if (!ready && !j.cancelled) await sleep(readyDelayMs);
        }
        // Proceed regardless — the script run is the definitive attempt.
      }
      // A cancel that arrived during the wait (e.g. the box was deleted) must
      // stop here — before this phase the ssh handle doesn't exist yet, so the
      // kill in cancelForBox had nothing to reach.
      if (j.cancelled) { j.error = 'setup cancelled'; finish(j, 'error'); return; }
      j.phase = 'running'; persist();

      const script = buildScript(box, j.options);
      let sawSudoPw = false;
      let sawSshPw = false;
      let stderrTail = '';
      const code = await streamRemote(j, box, script, {
        onStderr: (chunk) => {
          // Bounded stderr-only accumulator so a phrase split across chunks is
          // still detected, without matching sudo text that appeared on stdout.
          stderrTail = (stderrTail + chunk).slice(-4096);
          if (!sawSudoPw && sudoPasswordPrompt(stderrTail)) sawSudoPw = true;
          if (!sawSshPw && sshPasswordDenial(stderrTail)) sawSshPw = true;
        },
      });

      if (code === 0) await completeDone(j, box);
      // sudo wins when both are somehow set: sudo text can only appear once the
      // script is already running, which means ssh auth had succeeded.
      else if (sawSudoPw || sawSshPw) {
        j.needs = sawSudoPw ? 'sudo' : 'ssh';
        finish(j, 'needs-interactive');
      }
      else if (code === 124) { j.error = 'setup timed out'; finish(j, 'error'); }
      else { j.error = `setup exited ${code}`; finish(j, 'error'); }
    } catch (e) {
      // No runningHandles cleanup here: streamRemote's own finally covers the
      // window in which a handle exists, and a throw before that (a rejecting
      // buildSetupArgv) never registered one.
      j.error = e?.message || 'setup error';
      finish(j, 'error');
    }
  }

  function start(box, options, { waitForSsh = false, readyTimeoutMs = null } = {}) {
    const existing = currentForBox(box.id);
    if (existing && existing.status === 'running') return summary(existing);
    // A stale parked job (needs-interactive) is replaced by this run: flip it
    // to terminal 'superseded' so it stops accumulating — retention keeps
    // every non-terminal job forever, and markInteractiveResult only ever
    // resolves the newest job per box, so a parked one would otherwise be
    // unresolvable and retained unboundedly (64KB log each).
    for (const old of jobs.values()) {
      if (old.boxId === box.id && old.status !== 'running' && !TERMINAL.has(old.status)) {
        old.status = 'superseded';
        old.finishedAt = old.finishedAt || now();
      }
    }
    const j = {
      id: makeId(), boxId: box.id, boxLabel: box.label,
      status: 'running', phase: waitForSsh ? 'waiting-ssh' : 'running',
      options: normalizeOptions(options), log: '', error: null,
      // Which credential a `needs-interactive` job is waiting on: 'sudo' (the
      // script reached sudo) or 'ssh' (ssh itself could not authenticate).
      // Null in every other status.
      needs: null,
      createdAt: now(), finishedAt: null,
    };
    jobs.set(j.id, j);
    persist();
    const p = run(j, box, { waitForSsh, readyTimeoutMs });
    settles.set(j.id, p);
    return summary(j);
  }

  function markInteractiveResult(boxId, code) {
    const j = currentForBox(boxId);
    if (!j || j.status !== 'needs-interactive') return;
    // non-zero: cancelled or still-failing — stays needs-interactive (retryable).
    if (code !== 0) return;
    // Flip SYNCHRONOUSLY, before the first await below. The guard above is the
    // only thing stopping a second PTY exit event from re-entering, and without
    // this the status would stay 'needs-interactive' for the whole seed round
    // trip — long enough to seed the same box twice.
    j.status = 'running';
    j.phase = 'running';
    persist();
    const p = (async () => {
      let box = null;
      // A deleted box (or a store that errors) must not strand the job: seeding
      // is skipped, the job still reaches done.
      try { box = getBox ? await getBox(boxId) : null; } catch { box = null; }
      await completeDone(j, box);
    })();
    settles.set(j.id, p);
  }

  function cancelForBox(boxId) {
    const j = currentForBox(boxId);
    if (!j) return;
    // The flag covers the waiting-ssh window, where no ssh handle exists yet
    // for the kill below to reach; run() checks it before spawning.
    j.cancelled = true;
    if (runningHandles.has(j.id)) { try { runningHandles.get(j.id).kill(); } catch {} }
  }

  return {
    start, markInteractiveResult, cancelForBox, currentForBox,
    getJob(id) { return jobs.get(id); },
    listJobs() { return ordered().map(summary); },
    _settled(id) { return settles.get(id) || Promise.resolve(); },
  };
}
