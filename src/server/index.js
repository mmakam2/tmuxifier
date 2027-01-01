import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fastifyStatic from '@fastify/static';
import { loadStartupConfig, reportConfig } from './config.js';
import { createStore } from './store.js';
import { createStatusChecker } from './status.js';
import { createStatusPoller } from './statusPoller.js';
import { createLocalAgentSampler, LOCAL_BOX_ID } from './localAgent.js';
import { createAgentWatch, createLocalMarkWatch, WATCH_REMOTE } from './agentWatch.js';
import { createLiveHub } from './liveHub.js';
import { createHostSudo } from './hostSudo.js';
import { createServicesStore } from './servicesStore.js';
import { createServiceChecker } from './serviceChecker.js';
import { createIconStore } from './iconStore.js';
import { createPiholeRegistry } from './piholeRegistry.js';
import { createTruenasRegistry } from './truenasRegistry.js';
import { createUnifiRegistry } from './unifiRegistry.js';
import { createImmichRegistry } from './immichRegistry.js';
import { createSessionManager } from './sessions.js';
import { createLocalTmuxScope } from './localTmuxScope.js';
import { createHostRunner, hostWiringFor } from './hostRunner.js';
import { sshRun, sshRunStdin, sshStream, sshPipe } from './sshRun.js';
import { createVoiceLinks } from './voiceLinks.js';
import { createBoxActions, buildEnsureSessionRemote } from './boxActions.js';
import { buildSetupArgv, buildProbeArgv } from './sshCommand.js';
import { createSetupStore } from './setupStore.js';
import { createSetupManager } from './setupManager.js';
import { createFleetStore } from './fleetStore.js';
import { createFleetManager } from './fleet.js';
import { createFleetScriptsStore } from './fleetScriptsStore.js';
import { createHealthEventsStore } from './healthEventsStore.js';
import { createHealthHistory } from './healthHistory.js';
import { createAgentSeenStore } from './agentSeenStore.js';
import { createLocalShellActions } from './localShellActions.js';
import { createBoxRemoval } from './boxRemoval.js';
import { createAgentMailPolicyStore } from './agentMailPolicyStore.js';
import { createAgentMailStore } from './agentMailStore.js';
import { createAgentMailFiles } from './agentMailFiles.js';
import { createAgentMailHub } from './agentMailHub.js';
import { createAgentMailForward } from './agentMailForward.js';
import { createAgentWorkerStore } from './agentWorkerStore.js';
import { createAgentWorkers } from './agentWorkers.js';
import { createLayoutStore } from './layoutStore.js';
import { createLayoutActions } from './layoutActions.js';
import { buildServer } from './server.js';
import { createSecretBox } from './secretBox.js';
import { createProxmoxStore } from './proxmoxStore.js';
import { createNetboxStore } from './netboxStore.js';
import { createGithubAccountStore } from './githubAccountStore.js';
import { createGithubApi } from './githubApi.js';
import { createGithubAccounts } from './githubAccounts.js';
import { createGithubBoxRepoStore } from './githubBoxRepoStore.js';
import { createControlPathResolver } from './sshControlPath.js';
import { createGithubKeeper } from './githubKeeper.js';
import { createPasskeyStore } from './passkeyStore.js';
import { createDeviceStore } from './deviceStore.js';
import { createSessionStore } from './sessionStore.js';
import { createFcmPush } from './fcmPush.js';
import { createProvisionStore } from './provisionStore.js';
import { createProvisionManager } from './proxmoxProvision.js';
import { createProxmoxClient, inspectEndpoint } from './proxmoxApi.js';
import { createProxmoxInventory, mergeProxmoxStatus } from './proxmoxInventory.js';
import { createProxmoxLifecycleStore } from './proxmoxLifecycleStore.js';
import { createProxmoxLifecycleManager } from './proxmoxLifecycle.js';
import { createKnownHosts } from './knownHosts.js';
import { seedKnownHosts } from './knownHostsSeed.js';
import { createAiAuthSeeder } from './aiAuthSeed.js';
import { createStatuslinePusher } from './claudeStatusline.js';
import { createAgentHooksPusher } from './claudeAgentHooks.js';
import { createAgentMailPusher } from './claudeAgentMail.js';
import { createVoiceLinkPusher } from './claudeVoiceLink.js';
import { createOpencodePluginPusher } from './opencodeAgentPlugin.js';
import { createOscReporterPusher } from './oscReporter.js';
import { readDefaultPublicKey, createDefaultKeyProvider } from './defaultKey.js';
import os from 'node:os';
import { registerShutdownFlush } from './shutdown.js';
import { createVoiceEngine } from './voiceEngine.js';
import { createVoiceStore } from './voiceStore.js';
import { createUiSettingsStore } from './uiSettingsStore.js';
import { createLocalShellStore, initialShell } from './localShellStore.js';
import { createVoiceInstallStore } from './voiceInstallStore.js';
import { createApkBuildStore } from './apkBuildStore.js';
import { createApkBuildManager } from './apkBuild.js';
import { createVoiceInstallManager } from './voiceInstall.js';
import { resolveVoicePaths } from './voicePaths.js';

// A config that refuses to load (an unknown TMUXIFIER_HOST_RUNNER) is one line, not a stack trace.
const config = loadStartupConfig();
if (!config) process.exit(1);
const cfgError = reportConfig(config);
if (cfgError) {
  console.error(cfgError);
  process.exit(1);
}

fs.mkdirSync(config.controlDir, { recursive: true, mode: 0o700 });

// The server's own known_hosts (user-manager only; `direct` has no file and this does nothing).
// Before anything below can run ssh: an install that pinned its boxes in ~/.ssh/known_hosts
// keeps every pin. A copy that fails stops the start (knownHostsSeed.js says why).
try {
  if (seedKnownHosts({ file: config.knownHostsFile, home: os.homedir() }) === 'copied') {
    console.error(`copied the known hosts in ${path.join(os.homedir(), '.ssh', 'known_hosts')} to ${config.knownHostsFile} (once; the server now keeps its own)`);
  }
} catch (e) {
  console.error(String((e && e.message) || e));
  process.exit(1);
}

const store = createStore({ dataDir: config.dataDir });
// The Host Shell's shell framework lives in data/local-shell.json (the repo folder,
// config.json included, can be read-only). A `localShell` still in config.json, or
// the default, is the fallback until the choice is saved once.
const localShellStore = createLocalShellStore({ dataDir: config.dataDir });
config.localShell = initialShell(localShellStore, config.localShell);
const sessions = createSessionManager({ hostKeyPolicy: config.hostKeyPolicy, graceSeconds: config.graceSeconds, sshConfigFile: config.sshConfigFile, knownHostsFile: config.knownHostsFile, controlDir: config.controlDir, controlPersist: config.controlPersist });
// Where the server's own local work runs, decided here once from config.hostRunner (server.js
// reads the same value for the Host Shell's attach-only form; nothing else decides it):
//   direct (the default): everything below is constructed exactly as it always was.
//     `hostWiring` is empty, so no construction site is handed a new argument.
//   user-manager: the server runs under a sandboxed unit, and what must leave the sandbox goes
//     through the host runner (hostRunner.js): the Host Shell's tmux session, the scripts that
//     write the service user's home, the OSC reporter's sweep and the Android build. Nothing
//     falls back to running confined: a failure is the runner's one line naming the manual step.
// The sweep is a constant script (hostRunner.js SWEEP_SCRIPT; no request value reaches it), and
// runs at most once per 30 s. hostWiringFor (hostRunner.js, tested there) builds the slices.
const hostRunner = config.hostRunner === 'user-manager' ? createHostRunner() : null;
const hostWiring = hostWiringFor({ mode: config.hostRunner, hostRunner });
// Host Shell restart-survival: the local tmux server is created detached in
// its own transient systemd scope, outside this service's cgroup (see
// localTmuxScope.js). Best-effort — without systemd-run the old auto-start
// path still opens terminals, they just die with the next service restart.
const localTmuxScope = createLocalTmuxScope(hostWiring.tmuxScope);
const boxActions = createBoxActions({
  run: (argv, opts) => sshRun(argv, opts),
  runStdin: (argv, input, opts) => sshRunStdin(argv, input, opts),
  pipe: (argv) => sshPipe(argv),
  hostKeyPolicy: config.hostKeyPolicy,
  sshConfigFile: config.sshConfigFile,
  knownHostsFile: config.knownHostsFile,
  controlDir: config.controlDir,
  controlPersist: config.controlPersist,
});
// Voice dictation state lives in data/voice.json, resolved per request so a
// Settings change applies without a restart (see voicePaths.js for the
// precedence rules and the .env escape hatches).
const repoRoot = process.cwd();
const voiceStore = createVoiceStore({ dataDir: config.dataDir });
// Cross-device UI preferences (theme, clawd animation), read per request like
// voiceStore so a Settings change applies without a restart.
const uiSettingsStore = createUiSettingsStore({ dataDir: config.dataDir });
// Held in a named binding rather than constructed inline: it is a debounced store
// like the six job stores, so the shutdown flush below has to be able to await
// its whenIdle(). Inline, it could not be — and a SIGTERM landing during a
// finished install's final write reloaded that install as `interrupted`.
const voiceInstallStore = createVoiceInstallStore({ dataDir: config.dataDir });
const voiceInstallManager = createVoiceInstallManager({
  repoRoot,
  store: voiceInstallStore,
  voiceStore,
});

// Server-side Android APK build (Settings → Devices "Build app"): the same
// persisted single-flight job pattern as the whisper install above.
const apkBuildStore = createApkBuildStore({ dataDir: config.dataDir });
const apkBuildManager = createApkBuildManager({
  repoRoot,
  dataDir: config.dataDir,
  store: apkBuildStore,
  ...hostWiring.apkBuild,
});
const resolveVoice = async () =>
  resolveVoicePaths({ repoRoot, config, settings: await voiceStore.read() });

// Nothing is spawned and no RAM is held until the first dictation: the engine
// itself is lazy, and this only constructs it once voice is actually usable.
// It is rebuilt when the effective model changes, so switching model in
// Settings takes effect on the next dictation rather than needing a restart.
let voiceEngine = null;
let voiceEngineModel = null;
async function getVoiceEngine() {
  const { bin, model, enabled } = await resolveVoice();
  if (!enabled) return null;
  if (voiceEngine && voiceEngineModel === model) return voiceEngine;
  if (voiceEngine) await voiceEngine.stop();
  voiceEngineModel = model;
  voiceEngine = createVoiceEngine({
    bin,
    model,
    idleMs: config.voiceIdleMs,
    threads: Math.min(4, os.cpus().length || 1),
  });
  return voiceEngine;
}
const aiAuthSeeder = createAiAuthSeeder({
  runStdin: (box, script, input) => boxActions.execScriptStdin(box, script, input),
  token: config.claudeOauthToken,
});
const statuslinePusher = createStatuslinePusher({
  runStdin: (box, script, input) => boxActions.execScriptStdin(box, script, input),
  readAsset: () => fs.promises.readFile(new URL('./assets/claude-statusline.sh', import.meta.url)),
});
const agentHooksPusher = createAgentHooksPusher({
  runStdin: (box, script, input) => boxActions.execScriptStdin(box, script, input),
  readAsset: () => fs.promises.readFile(new URL('./assets/tmuxifier-agent-hook.sh', import.meta.url)),
});
const agentMailPusher = createAgentMailPusher({
  runStdin: (box, script, input) => boxActions.execScriptStdin(box, script, input),
  readAssets: async () => ({
    script: await fs.promises.readFile(new URL('./assets/tmuxifier-mail.sh', import.meta.url)),
    skill: await fs.promises.readFile(new URL('./assets/tmuxifier-mail-skill.md', import.meta.url)),
  }),
});
const voiceLinkPusher = createVoiceLinkPusher({
  runStdin: (box, script, input) => boxActions.execScriptStdin(box, script, input),
});
const opencodePluginPusher = createOpencodePluginPusher({
  runStdin: (box, script, input) => boxActions.execScriptStdin(box, script, input),
  readAsset: () => fs.promises.readFile(new URL('./assets/tmuxifier-opencode-agent.js', import.meta.url)),
});
const oscReporterPusher = createOscReporterPusher({
  runStdin: (box, script, input) => boxActions.execScriptStdin(box, script, input),
  readAsset: () => fs.promises.readFile(new URL('./assets/tmuxifier-osc-reporter.py', import.meta.url)),
});
const setupStore = createSetupStore({ dataDir: config.dataDir });
const setupManager = createSetupManager({
  sshStream: (argv, opts) => sshStream(argv, opts),
  buildSetupArgv,
  probe: (box) => boxActions.execCommand(box, 'true', { timeoutMs: 6000 }).then((r) => r.code === 0).catch(() => false),
  load: () => setupStore.load(),
  save: (jobs) => setupStore.save(jobs),
  hostKeyPolicy: config.hostKeyPolicy,
  sshConfigFile: config.sshConfigFile,
  knownHostsFile: config.knownHostsFile,
  controlDir: config.controlDir,
  controlPersist: config.controlPersist,
  // Post-setup AI-auth seeding: the job seeds itself on reaching done, so a
  // closed browser tab can no longer skip it. getBox is only needed for the
  // interactive finish path, which knows a boxId and nothing else.
  seed: (box) => aiAuthSeeder.seed(box),
  getBox: (id) => store.getBox(id),
  // Runs after the seed so the session's first shell reads rc files that
  // already carry the seeded credentials.
  ensureSession: (box, options) => boxActions.execCommand(
    box,
    buildEnsureSessionRemote(box.sessionName, box.startupCommand, {
      installOhMyZsh: !!options.ohMyZsh,
      installOhMyBash: !!options.ohMyBash,
    }),
  ),
  pushStatusline: (box) => statuslinePusher.push(box),
  pushAgentHooks: (box) => agentHooksPusher.push(box),
  // TMUXIFIER_AGENT_MAIL=off is the hard disable: the phase is left unwired, so no box gets
  // the waiter hook or the permission rule while messaging is off.
  // A push that installed the tools tells the forward keeper at once, so the Edit Box line does
  // not keep saying "Tools not installed" until the next ensure or recheck. `agentMail` is
  // declared further down; this runs only when a setup job reaches the phase.
  pushAgentMail: config.agentMail
    ? async (box, want) => {
      const result = await agentMailPusher.push(box, want);
      if (result?.ok === true) agentMail?.forward.markInstalled(box.id);
      return result;
    }
    : null,
  pushVoiceLink: (box) => voiceLinkPusher.push(box),
  pushOpencodePlugin: (box) => opencodePluginPusher.push(box),
  pushOscReporter: (box) => oscReporterPusher.push(box),
  // Late-bound like getScript below: the keeper is constructed further down this file.
  wantsGithubAccess: (boxId) => githubKeeper.wants(boxId),
  pushGithubAccess: (box) => githubKeeper.pushForSetup(box),
  // Late-bound on purpose: fleetScriptsStore is constructed further down this
  // file, so this cannot be a direct reference. The arrow body only runs when a
  // job reaches the script phase, long after both exist — the same trick the
  // provisionManager's startSetup thunk already uses below.
  getScript: (id) => fleetScriptsStore.getScript(id),
});
const statusChecker = createStatusChecker({
  run: (argv) => sshRun(argv),
  hostKeyPolicy: config.hostKeyPolicy,
  sshConfigFile: config.sshConfigFile,
  knownHostsFile: config.knownHostsFile,
  controlDir: config.controlDir,
  controlPersist: config.controlPersist,
  // Let a status probe clean up a stale ControlMaster socket it detects, so a
  // box that lost multiplexing recovers without a manual remove/re-add.
  reapStaleMaster: (box) => boxActions.reapStaleMaster(box),
  // Don't probe a box that has a live interactive session — the probe would
  // collide with the login on the shared ControlMaster socket. Instead report
  // its real state from the ControlMaster: alive = connected, absent = needs auth.
  // Covers the interactive setup finish too, which runs under the provision key.
  hasLiveSession: (box) => sessions.hasLiveSessionForBox(box.id),
  masterAlive: (box) => boxActions.isMasterAlive(box),
  // A PTY that has printed nothing is still connecting: no evidence of a login
  // prompt, so a box whose last probe failed keeps that verdict meanwhile.
  sessionHasOutput: (box) => sessions.hasOutputForBox(box.id),
});
// A box's tmux sessions as the last status read saw them ({ name, paneCmd, ... }[]), or null when
// there is no entry or the box was not reachable: never an older listing. The worker starter
// reads it for which session names are taken. Late-bound on purpose: statusPoller is constructed
// further down this file, and this runs only when a request or a sweep reaches it, after listen.
const sessionsOf = (id) => {
  const e = statusPoller.getSnapshot()[id];
  return e?.reachable && Array.isArray(e.sessions) ? e.sessions : null;
};
// The box's pane rows ({ session, windowId, pane, index, active, zoomed, cmd }[]) from the same
// read, or null when the box was not reachable or the pane listing was not complete (the
// snapshot carries `panes` only then). Late-bound like sessionsOf; the starter reads it for its
// running count, the mail hub for which sessions can take mail and whether a worker is on claude.
const panesOf = (id) => {
  const e = statusPoller.getSnapshot()[id];
  return e?.reachable && Array.isArray(e.panes) ? e.panes : null;
};
// Agent workers (agentWorker*.js, design docs/superpowers/specs/2026-11-19-agent-workers-design.md):
// the per-box worker settings and the starter that runs an interactive agent on a box in its own
// tmux session. Built whether or not messaging is on: the operator's Start and the Edit Box
// section work either way, and the mail hub below gets the starter only when messaging is on. A
// failure to build them runs the server without workers (the routes answer 503), never not at all.
let agentWorkers = null;
try {
  const workerStore = createAgentWorkerStore({ dataDir: config.dataDir });
  const starter = createAgentWorkers({
    execCommand: (box, remote, opts) => boxActions.execCommand(box, remote, opts),
    workerStore,
    setupRunning: (boxId) => setupManager.currentForBox(boxId)?.status === 'running',
    sessionsOf,
    panesOf,
    // How many of the box's status reads have been applied: it tells the starter whether the
    // listing was read after a start it remembers. Late-bound like sessionsOf.
    listingSeq: (id) => statusPoller.listingSeq(id),
    // Worker names a live mail thread still names: a new worker must not inherit that thread's
    // mail. Late-bound: the hub is built below, and only when messaging is on.
    mailNames: (id) => (agentMail ? agentMail.hub.openWorkerNames(id) : []),
    // A worker name just handed out: the session under it is no side of the threads that named
    // its earlier holder. Late-bound like mailNames; with messaging off there is no hub to tell.
    onStarted: (id, session) => { agentMail?.hub.workerStarted(id, session); },
  });
  agentWorkers = { store: workerStore, starter };
} catch (err) {
  console.error(`[tmuxifier] agent workers could not start, running without them: ${err?.message || err}`);
  agentWorkers = null;
}
// Agent messaging (agentMail*.js, design docs/superpowers/specs/2026-11-14-agent-messaging-design.md):
// per-box policy, the mail store, the hub that answers the boxes' requests, and the forward that
// puts each box's listener onto the box. Built here, before anything that can remove a box, and
// awaited: the hub indexes undelivered mail when it is created, so the store must be loaded
// first, and the status poller's first sweep (which calls into it) runs only after listen.
// TMUXIFIER_AGENT_MAIL=off builds none of it and every hook below is a no-op. A failure to load
// or construct runs the server with messaging off rather than not at all.
// Attached files (design 5.3): the bytes rest under data/agent-mail/files/, the store's messages
// are their catalogue, and the same per-file limit goes to the files object, the hub and every
// listener the forward creates. After the store loads, a file on disk that no message names is
// deleted and an entry whose bytes are missing is marked.
const MAIL_PRUNE_MS = 24 * 60 * 60 * 1000;
async function createAgentMail() {
  const mailPolicyStore = createAgentMailPolicyStore({ dataDir: config.dataDir });
  // The files object and the store name each other: the files object mints no id the catalogue
  // holds, and the store deletes the bytes of a file whose message is gone. Each reads the other
  // when called (the store is declared just below), never while being built.
  const mailFiles = createAgentMailFiles({
    dataDir: config.dataDir,
    maxFileBytes: config.agentMailFileMaxBytes,
    idTaken: (id) => mailStore.findFile(id) !== null,
  });
  const mailStore = createAgentMailStore({ dataDir: config.dataDir, onFilesGone: (ids) => mailFiles.remove(ids) });
  await mailStore.load();
  const onDisk = await mailFiles.init();
  // An orphan that cannot be deleted (EACCES, EBUSY, EIO…) must not turn messaging off on every
  // boot: each is tried on its own, a failure is one logged line (the count and the error codes;
  // no path), and the next boot tries again. A failure to init or load above stays fatal.
  const { orphans } = mailStore.reconcileFiles(onDisk);
  const kept = [];
  for (const id of orphans) {
    try {
      await mailFiles.remove([id]);
    } catch (e) {
      kept.push(String(e?.code ?? 'unknown'));
    }
  }
  if (kept.length > 0) {
    console.error(`[tmuxifier] agent mail: ${kept.length} of ${orphans.length} attached file(s) no message names could not be deleted (${[...new Set(kept)].join(', ')}); messaging runs, and the next start tries again`);
  }
  // Assigned below: the forward is created after the hub, which it is given.
  let mailForward = null;
  const mailHub = createAgentMailHub({
    store: mailStore,
    policyStore: mailPolicyStore,
    listBoxes: () => store.listBoxes(),
    // Late-bound on purpose: statusPoller is constructed further down this file, and the hub
    // reads markers only when a request or a sweep reaches it, after listen. The per-pane marks:
    // `{}` for a reachable box with none, null for an unreachable one.
    paneMarksOf: (id) => { const e = statusPoller.getSnapshot()[id]; return e?.reachable ? (e.paneMarks ?? {}) : null; },
    // Which sessions can take mail, and whether a worker the hub started is on claude.
    panesOf,
    // Whether a worker session has a client attached, for its idle close.
    sessionsOf,
    // The box's listing clock: a held state is judged only on a newer read. Late-bound like
    // paneMarksOf.
    listingSeq: (id) => statusPoller.listingSeq(id),
    // After an idle worker was closed: re-probe the box, then refresh its agents, as the kill
    // route does, so the session leaves the UI at once. Each best-effort.
    onWorkerClosed: async (boxId) => {
      try { await statusPoller.probeOne(boxId); } catch (err) { console.error(`[tmuxifier] agent workers: re-probing a box after closing an idle worker failed: ${err?.message || err}`); }
      try { await statusPoller.refreshAgents(boxId); } catch (err) { console.error(`[tmuxifier] agent workers: refreshing a box's agents after closing an idle worker failed: ${err?.message || err}`); }
    },
    // Agent workers: a send to a box with no agent may start one (spec 5.3). Without a starter
    // the hub refuses such a send as before.
    workers: agentWorkers?.starter ?? null,
    workerStore: agentWorkers?.store ?? null,
    mailInstalled: (id) => mailForward?.status(id).installed === true,
    files: mailFiles,
    maxFileBytes: config.agentMailFileMaxBytes,
    maxTotalBytes: config.agentMailFilesMaxBytes,
  });
  mailForward = createAgentMailForward({
    run: (argv, opts) => sshRun(argv, opts),
    policyStore: mailPolicyStore,
    hub: mailHub,
    dataDir: config.dataDir,
    maxFileBytes: config.agentMailFileMaxBytes,
    sshOpts: {
      hostKeyPolicy: config.hostKeyPolicy,
      sshConfigFile: config.sshConfigFile,
      knownHostsFile: config.knownHostsFile,
      controlDir: config.controlDir,
      controlPersist: config.controlPersist,
    },
  });
  return {
    hub: mailHub,
    store: mailStore,
    policyStore: mailPolicyStore,
    forward: mailForward,
    // The files object and the total bound: the browser's file routes read them.
    files: mailFiles,
    maxTotalBytes: config.agentMailFilesMaxBytes,
    // Re-run the forward now (a switch was turned on in the browser) rather than at the next sweep.
    kick: async () => mailForward.sync(await store.listBoxes(), statusPoller.getSnapshot()),
  };
}
let agentMail = null;
if (config.agentMail) {
  try {
    agentMail = await createAgentMail();
  } catch (err) {
    console.error(`[tmuxifier] agent mail could not start, running with messaging off: ${err?.message || err}`);
    agentMail = null;
  }
}
if (agentMail) {
  // The hub pruned the store once when it was created (boot); this is the daily run. Through the
  // hub, so an open thread removed for storage is closed the way every thread is.
  const prune = setInterval(() => {
    try { agentMail.hub.prune(); } catch (err) { console.error(`[tmuxifier] agent mail prune failed: ${err?.message || err}`); }
  }, MAIL_PRUNE_MS);
  prune.unref();
}
const removeBox = createBoxRemoval({
  store, sessions, boxActions, statusChecker,
  // The box's worker settings go with it, messaging on or off. So do its messaging policy, and
  // its threads and waiters. Each in its own try: a policy write that fails (a full disk) must not
  // leave the box's threads open and its waiters held. The forward itself is cancelled by the next
  // sweep's sync, which no longer finds the box.
  onRemoved: async (box) => {
    // No device keeps a view of a box that is gone (deviceStore is built further down; this
    // runs only when a box is removed).
    try { await deviceStore.forgetBox(box.id); } catch (err) { console.error(`[tmuxifier] devices: dropping a removed box's views failed: ${err?.message || err}`); }
    if (agentWorkers) {
      try { await agentWorkers.store.removeBox(box.id); } catch (err) { console.error(`[tmuxifier] agent workers: dropping a removed box's settings failed: ${err?.message || err}`); }
    }
    // Its GitHub repos, then its tokens (both built further down, too). The keeper forgets the box
    // at once; the revokes that follow are GitHub's to answer, and the removal does not wait for it.
    try { await githubRepoStore.removeBox(box.id); } catch (err) { console.error(`[tmuxifier] github access: dropping a removed box's repos failed: ${err?.message || err}`); }
    const tokensLeft = (err) => console.error(`[tmuxifier] github access: revoking a removed box's tokens failed: ${err?.message || err}`);
    try { void githubKeeper.boxRemoved(box.id).catch(tokensLeft); } catch (err) { tokensLeft(err); }
    if (agentMail) {
      try { await agentMail.policyStore.removeBox(box.id); } catch (err) { console.error(`[tmuxifier] agent mail: dropping a removed box's policy failed: ${err?.message || err}`); }
      try { await agentMail.hub.boxRemoved(box.id); } catch (err) { console.error(`[tmuxifier] agent mail: closing a removed box's threads failed: ${err?.message || err}`); }
    }
  },
});
const localShellActions = createLocalShellActions(hostWiring.shellActions);
// Voice links: one box-side writer per linked box, fed by /voice-link. The
// host's own shell gets the same writer spawned locally.
const voiceLinks = createVoiceLinks({
  openSink: ({ boxId, box }) => (boxId === '__local__' ? localShellActions.openAudioSink() : boxActions.openAudioSink(box)),
});
const fleetStore = createFleetStore({ dataDir: config.dataDir });
const fleetManager = createFleetManager({
  store,
  execCommand: (box, command, opts) => boxActions.execCommand(box, command, opts),
  load: () => fleetStore.load(),
  save: (jobs) => fleetStore.save(jobs),
  concurrency: config.fleetConcurrency,
  timeoutMs: config.fleetTimeoutMs,
  maxJobs: config.fleetMaxJobs,
  maxOutputBytes: config.fleetMaxOutputBytes,
  // Same mid-login guard as the status checker: don't fire a BatchMode exec
  // over a box's shared ControlMaster while its interactive login is live.
  hasLiveSession: (box) => sessions.hasLiveSessionForBox(box.id),
  masterAlive: (box) => boxActions.isMasterAlive(box),
});
const fleetScriptsStore = createFleetScriptsStore({ dataDir: config.dataDir });
const secretBox = createSecretBox(config.cookieSecret);
const proxmoxStore = createProxmoxStore({ dataDir: config.dataDir, secretBox });
const netboxStore = createNetboxStore({ dataDir: config.dataDir, secretBox });
// Repo-scoped GitHub access: the connected accounts, each App's key sealed in
// data/github-accounts.json; which repos each box may reach, in data/github-box-repos.json; and
// the keeper of the boxes' tokens, which has no timer: it runs from the sweep (onCycle below), the
// routes and setup. The API client keeps its own base URL: none is read from config.
const githubApi = createGithubApi();
const githubAccounts = createGithubAccounts({
  store: createGithubAccountStore({ dataDir: config.dataDir, secretBox }),
  api: githubApi,
  // Late-bound: the keeper needs the accounts, so it is built after them. It revokes what it made
  // for an account while the account's key is still there.
  onDisconnected: (id) => githubKeeper.accountRemoved(id),
});
const githubRepoStore = createGithubBoxRepoStore({ dataDir: config.dataDir });
let githubAssets = null; // read once
const githubKeeper = createGithubKeeper({
  repoStore: githubRepoStore,
  accounts: githubAccounts,
  api: githubApi,
  listBoxes: () => store.listBoxes(),
  runStdin: (box, script, input, opts) => boxActions.execScriptStdin(box, script, input, opts),
  controlPathOf: createControlPathResolver({
    run: (argv, opts) => sshRun(argv, opts),
    sshOpts: {
      hostKeyPolicy: config.hostKeyPolicy,
      sshConfigFile: config.sshConfigFile,
      knownHostsFile: config.knownHostsFile,
      controlDir: config.controlDir,
      controlPersist: config.controlPersist,
    },
  }),
  setupRunning: (boxId) => setupManager.currentForBox(boxId)?.status === 'running',
  readAssets: async () => {
    githubAssets ??= {
      helper: await fs.promises.readFile(new URL('./assets/tmuxifier-git-credential.sh', import.meta.url), 'utf8'),
      wrapper: await fs.promises.readFile(new URL('./assets/tmuxifier-gh-wrapper.sh', import.meta.url), 'utf8'),
    };
    return githubAssets;
  },
});
const githubAccess = { accounts: githubAccounts, repoStore: githubRepoStore, keeper: githubKeeper };
const passkeyStore = createPasskeyStore({ dataDir: config.dataDir });
const deviceStore = createDeviceStore({ dataDir: config.dataDir });
const sessionStore = createSessionStore({ dataDir: config.dataDir });
const provisionStore = createProvisionStore({ dataDir: config.dataDir });
const makeProxmoxClient = (host) => createProxmoxClient({ host, timeoutMs: config.pveTimeoutMs });
// Cache the first successful read: deriving the key shells out to ssh-keygen
// and the host key doesn't change while the server runs. The provider caches
// the promise (concurrent first calls share one ssh-keygen) and drops a null
// result, so adding a key later still gets picked up without a restart.
const defaultPublicKey = createDefaultKeyProvider({
  read: () => readDefaultPublicKey({ configuredPath: config.pveDefaultPubKeyPath, home: os.homedir() }),
});
const knownHosts = createKnownHosts({ file: config.knownHostsFile });
const provisionManager = createProvisionManager({
  proxmoxStore,
  netboxStore,
  boxStore: store,
  makeClient: makeProxmoxClient,
  defaultPublicKey,
  knownHosts,
  startSetup: (box, options, opts) => setupManager.start(box, options, opts),
  load: () => provisionStore.load(),
  save: (jobs) => provisionStore.save(jobs),
  pollMs: config.pvePollMs,
  taskTimeoutMs: config.pveProvisionTimeoutMs,
  leaseTimeoutMs: config.pveLeaseTimeoutMs,
  maxJobs: config.pveMaxJobs,
});
// Inventory batches PVE guest lookups per host (one cluster/resources call
// covers every node) for both the status-poll enricher below and the
// manual-association browse routes, and best-effort auto-follows a container
// that migrated to a new node (guarded below once the lifecycle manager
// exists, so a drift write never races a job's own snapshot of the link).
// The lifecycle manager reuses the same removeBox instance wired above
// (Task 7) so a deprovision job's final unlink runs the exact same cleanup
// as a manual DELETE /api/boxes/:id — no second removal code path to keep
// in sync.
const proxmoxInventory = createProxmoxInventory({
  proxmoxStore, makeClient: makeProxmoxClient, boxStore: store,
  freshnessMs: config.statusPollMs * 2,
});
const lifecycleStore = createProxmoxLifecycleStore({ dataDir: config.dataDir });
const lifecycleManager = createProxmoxLifecycleManager({
  boxStore: store, proxmoxStore, inventory: proxmoxInventory,
  makeClient: makeProxmoxClient, removeLinkedBox: removeBox,
  netboxStore, knownHosts,
  load: () => lifecycleStore.load(), save: (jobs) => lifecycleStore.save(jobs),
  pollMs: config.pvePollMs,
  taskTimeoutMs: config.pveProvisionTimeoutMs,
  shutdownTimeoutMs: config.pveProvisionTimeoutMs,
  maxJobs: config.pveMaxJobs,
  // Late-bound on purpose: statusPoller is constructed below, and this only
  // ever runs once a lifecycle job has reached its verify phase.
  onContainerUp: (boxId) => statusPoller.refreshUntil(boxId),
  // readdress: refuse while a setup job streams over the SSH master the job
  // is about to sever — the same test the /term gate applies.
  setupRunning: (boxId) => setupManager.currentForBox(boxId)?.status === 'running',
  // readdress: once the box points at its new address, exit the old
  // ControlMaster (built from the OLD record — its socket is keyed by host),
  // drop every viewer's terminal so it reconnects at the new host (terminals
  // only, as PATCH /api/boxes does), and reset the status backoff. Each step
  // best-effort; the job has already succeeded.
  onReaddress: async ({ before }) => {
    try { await boxActions.exitMaster(before); } catch { /* best-effort */ }
    try { sessions.closeGroup(before.id, 'terminal'); } catch { /* best-effort */ }
    try { statusChecker.resetBackoff?.(before.id); } catch { /* best-effort */ }
  },
});
// A drift write (auto-follow) must not race a lifecycle job's own snapshot of
// the link it's operating on — the job would abort when resolveTarget sees a
// target it didn't expect. Guard is late-bound here since it needs the
// lifecycle manager instance constructed just above.
proxmoxInventory.setActiveJobGuard((boxId) => lifecycleManager.hasActiveJob(boxId));
// Health history rides on the status poll: each snapshot is projected into a
// rolling per-box series (in-memory) and an edge-triggered events log
// (persisted). Browser notifications are delivered client-side from that log
// (src/web/main.ts pollHealth) — onEvent is the server-push seam (FCM and the live nudge, below).
const healthEventsStore = createHealthEventsStore({ dataDir: config.dataDir });
const history = createHealthHistory({
  maxSamples: config.healthHistoryMax,
  maxEvents: config.healthEventsMax,
  thresholds: {
    cpu: config.healthCpuWarnPct,
    mem: config.healthMemWarnPct,
    disk: config.healthDiskWarnPct,
    hysteresis: config.healthThresholdHysteresisPct,
  },
  seenStore: createAgentSeenStore({ dataDir: config.dataDir }),
  load: () => healthEventsStore.load(),
  save: (events) => healthEventsStore.save(events),
});
// FCM push to enrolled Android devices: agent-blocked/agent-input/agent-done events become
// lock-screen notifications. Unset credentials = feature off; a send failure
// is logged inside notify() and can never disturb the poll loop.
if (config.fcmCredentials) {
  const fcmPush = createFcmPush({ credentialsPath: config.fcmCredentials, deviceStore });
  history.onEvent((e) => { fcmPush.notify(e).catch(() => {}); });
}
// Real-time nudges to open tabs (liveHub.js, the /live WebSocket): a health
// event, or any change to a box's agents, names that box, so a tab refreshes
// it at once instead of at its next 30 s poll.
const liveHub = createLiveHub();
// One nudge per box per turn of the event loop: a single record can report
// both "agents changed" and an event for the same box.
const nudged = new Set();
const nudge = (boxId) => {
  if (nudged.size === 0) queueMicrotask(() => { for (const id of nudged) liveHub.publish(id); nudged.clear(); });
  nudged.add(boxId);
};
history.onEvent((e) => nudge(e.boxId));
history.onChange(nudge);
// Passkey approval for the host's own `sudo` (hostSudo.js; the root-side half is in docs/DEPLOY.md).
// Built only when switched on AND passkeys can work here, which needs a domain name. The relay
// listens on data/host-sudo.sock (0600) and nudges the tabs through the Host Shell's box id. It
// gets the server's own rpId (set here, which the first branch guarantees) and drops a request
// for any other. One that cannot bind leaves the feature off and the server up: `sudo` then asks
// as it did before. With the knob off nothing is built, no socket appears and the three routes
// answer 404.
let hostSudo = null;
if (config.hostSudoApproval && !config.rpId) {
  console.error('host sudo approval is off: passkeys need a domain name (see TMUXIFIER_RP_ID)');
} else if (config.hostSudoApproval) {
  const relay = createHostSudo({
    socketPath: path.join(config.dataDir, 'host-sudo.sock'),
    rpId: config.rpId,
    liveClients: () => liveHub.size(),
    publish: () => liveHub.publish(LOCAL_BOX_ID),
  });
  try {
    await relay.listen();
    hostSudo = relay;
  } catch (err) {
    console.error(`host sudo approval is off: ${err?.message || err}`);
  }
}
// Real-time agent state from the boxes (agentWatch.js): one resident stream
// per reachable box that reports a marker change; the answer is one light
// probe of that box and a nudge to the tabs. The Host Shell's markers are this
// machine's own files, watched directly. TMUXIFIER_AGENT_WATCH=off removes
// both and leaves agent state on the sweep's cadence.
// The nudge to the tabs is history.onChange's: it fires only when the refresh
// actually changed what the box's agents look like.
const refreshAgents = (boxId) => statusPoller.refreshAgents(boxId);
const agentWatch = config.agentWatch
  ? createAgentWatch({
    spawnStream: (box, { onData }) => sshStream(
      buildProbeArgv(box, WATCH_REMOTE, {
        hostKeyPolicy: config.hostKeyPolicy,
        sshConfigFile: config.sshConfigFile,
        knownHostsFile: config.knownHostsFile,
        controlDir: config.controlDir,
        controlPersist: config.controlPersist,
      }),
      { timeout: 0, onData },
    ),
    onChange: refreshAgents,
  })
  : null;
const localMarkWatch = config.agentWatch
  ? createLocalMarkWatch({
    dir: path.join(os.homedir(), '.tmuxifier-agent'),
    onChange: () => refreshAgents(LOCAL_BOX_ID),
  })
  : null;
// One server-side poll loop drives all status probing; the /api/status handler
// just serves its snapshot, so SSH volume no longer scales with open tab count.
const statusPoller = createStatusPoller({
  store,
  statusChecker,
  intervalMs: config.statusPollMs,
  concurrency: config.statusConcurrency,
  history,
  // The Host Shell has no SSH probe of its own, so the sampler reads this
  // host's tmux sessions and agent markers directly and rides the history
  // rails as a `__local__` pseudo-box — history only, never /api/status.
  localAgent: createLocalAgentSampler(hostWiring.sampler),
  // Streams start and stop here and nowhere else, so their connection rate is
  // the sweep's: a box the sweep found up gets a watch, any other loses it.
  onCycle: (boxes, snapshot) => {
    agentWatch?.sync(boxes, snapshot);
    localMarkWatch?.ensure();
    // Agent mail: keep the forwards in step with the sweep, then let each box's freshly read
    // markers release queued mail. Each call isolated: the sweep never breaks because of mail.
    if (agentMail) {
      try { void agentMail.forward.sync(boxes, snapshot).catch(() => {}); } catch { /* never breaks the sweep */ }
      for (const b of boxes) {
        try { agentMail.hub.boxChanged(b.id); } catch { /* never breaks the sweep */ }
      }
    }
    // GitHub tokens: whichever box is due gets new ones. The boxes as they are now, not `boxes`,
    // which the sweep read at its start: one removed or re-addressed since would be served as it was.
    try { void store.listBoxes().then((now) => githubKeeper.sync(now, snapshot)).catch(() => {}); } catch { /* never breaks the sweep */ }
  },
  // A real-time refresh re-read one box's markers: the same delivery check as after a sweep.
  onAgents: agentMail ? (id) => agentMail.hub.boxChanged(id) : null,
  // A box whose shared connection has no session slot left gets its watch
  // stream's slot back, and no more light probes for a while.
  onMuxRefused: (boxId) => agentWatch?.yield(boxId),
  // Runs the PVE inventory refresh alongside each SSH probe cycle so linked
  // boxes get grey "Stopped" status instead of a red connection failure. See
  // mergeProxmoxStatus in proxmoxInventory.js for the merge truth table.
  statusEnricher: {
    collect: (boxes) => proxmoxInventory.refreshLinked(boxes),
    merge: (snapshot, boxes, records) => mergeProxmoxStatus(snapshot, boxes, records),
  },
});

// The standby dashboard's service tiles: one sweep loop, same rationale as the
// status poller — check volume is independent of open tab count.
// The store takes secretBox because a pihole tile carries a sealed app password.
const servicesStore = createServicesStore({ dataDir: config.dataDir, secretBox });
const piholeRegistry = createPiholeRegistry({ store: servicesStore });
const truenasRegistry = createTruenasRegistry({ store: servicesStore });
const unifiRegistry = createUnifiRegistry({ store: servicesStore });
const immichRegistry = createImmichRegistry({ store: servicesStore });
const serviceChecker = createServiceChecker({ store: servicesStore, piholeRegistry, truenasRegistry, unifiRegistry, immichRegistry, intervalMs: config.servicePollMs });

// vendor/icons/ is written once by `npm run fetch-icons`; data/icons/ is the
// per-service favicon cache the server fills itself. Separate directories so a
// catalog re-fetch and a favicon scrape can never disturb each other. repoRoot
// is the same process.cwd() the voice vendor paths resolve from, so both
// vendor/ lookups answer to one convention.
const iconStore = createIconStore({
  catalogDir: path.join(repoRoot, 'vendor', 'icons'),
  cacheDir: path.join(config.dataDir, 'icons'),
});

// Saved stage layouts: data/layouts.json (written through jsonFile.js on every change, not
// debounced, so it has no shutdown flush) and the one module that reads boxes and creates on them
// for a layout. Built after the status poller, which a create refreshes.
const layoutStore = createLayoutStore({ dataDir: config.dataDir });
const layoutActions = createLayoutActions({ boxStore: store, layoutStore, boxActions, localShellActions, setupManager, statusPoller, localBoxId: LOCAL_BOX_ID, localSession: 'local' });

const app = buildServer({ config, store, sessions, localTmuxScope, statusChecker, statusPoller, history, servicesStore, serviceChecker, iconStore, boxActions, localShellActions, fleetManager, fleetScriptsStore, proxmoxStore, provisionManager, makeProxmoxClient, inspectEndpoint, netboxStore, defaultPublicKey, removeBox, proxmoxInventory, lifecycleManager, knownHosts, setupManager, aiAuthSeeder, passkeyStore, voiceStore, voiceInstallManager, resolveVoice, getVoiceEngine, uiSettingsStore, localShellStore, deviceStore, apkBuildManager, voiceLinks, liveHub, agentMail, agentWorkers, layoutStore, layoutActions, sessionStore, githubAccess, hostSudo });

const dist = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../dist');
app.register(fastifyStatic, { root: dist, wildcard: false });
app.setNotFoundHandler((req, reply) => {
  if (req.raw.url?.startsWith('/api') || req.raw.url?.startsWith('/term') || req.raw.url?.startsWith('/voice-link') || req.raw.url?.startsWith('/live')) return reply.code(404).send({ error: 'not found' });
  return reply.sendFile('index.html');
});

const scheme = config.tlsCert && config.tlsKey ? 'https' : 'http';
app.listen({ host: config.bindAddress, port: config.port })
  .then(() => {
    // Only once the server is up do unexpected errors switch from fail-fast to
    // log-and-continue: during boot a throw must exit nonzero (the systemd unit
    // uses Restart=on-failure, which treats exit 0 as a deliberate stop), while
    // at runtime a stray exception must not kill every live terminal.
    process.on('unhandledRejection', (err) => { console.error('unhandledRejection:', err); });
    process.on('uncaughtException', (err) => { console.error('uncaughtException:', err); });
    // Flush pending debounced job-store writes on SIGTERM/SIGINT so a deploy
    // restart cannot lose a just-finished job's final save (which would make it
    // reload as 'interrupted').
    registerShutdownFlush({
      flush: [
        ...[fleetStore, setupStore, provisionStore, lifecycleStore, voiceInstallStore, apkBuildStore].map((s) => () => s.whenIdle()),
        () => history.whenIdle(),
        // A sign-out the session file never got would be undone by this very
        // restart: one more try at it (sessionStore.js).
        async () => sessionStore.flush(),
        // Revoke Pi-hole and TrueNAS sessions rather than leak one per configured
        // service across every restart — Pi-hole v6 caps how many can be live at
        // once, and a TrueNAS socket left open is a session left authenticated.
        () => piholeRegistry.closeAll(),
        () => truenasRegistry.closeAll(),
        // The UniFi client holds no server-side session, but retiring it here
        // keeps every registry on one shutdown path rather than two rules.
        () => unifiRegistry.closeAll(),
        // Like UniFi, the Immich client holds no server-side session; retiring
        // it here keeps every registry on one shutdown path rather than two rules.
        () => immichRegistry.closeAll(),
        // Drop every voice link so no box-side writer outlives the server.
        () => { voiceLinks.closeAll(); return Promise.resolve(); },
        // End the agent watch streams (each box-side loop then exits at its
        // next beat) and tell the tabs to reconnect rather than time out.
        () => { agentWatch?.stopAll(); localMarkWatch?.close(); liveHub.closeAll(1001, 'restarting'); return Promise.resolve(); },
        // The approval relay: a request still pending is answered `none` and the socket file is
        // removed, so a clean stop leaves nothing at data/host-sudo.sock. Its close() rejects when
        // the socket file cannot be checked or removed; caught here, so that cannot fail the flush
        // of the job stores beside it (the flushers run under one Promise.all).
        ...(hostSudo ? [async () => {
          try { await hostSudo.close(); } catch { console.error('host sudo: could not remove the socket file on shutdown'); }
        }] : []),
        // Agent mail, in order (the flushers above run in parallel): stop the forward first, which
        // closes the listeners and ends their held requests, so nothing can add a message after
        // the mail store's final flush.
        ...(agentMail ? [async () => {
          try { await agentMail.forward.stopAll(); } catch { /* flush the store regardless */ }
          await agentMail.store.whenIdle();
        }] : []),
      ],
      voiceEngine: { stop: async () => { if (voiceEngine) await voiceEngine.stop(); } },
    });
    statusPoller.start().catch((err) => console.error('status poll failed to start:', err));
    serviceChecker.start().catch((err) => console.error('service check sweep failed to start:', err));
    console.log(`Tmuxifier listening on ${scheme}://${config.bindAddress}:${config.port}`);
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
