import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import websocket from '@fastify/websocket';
import { verifyPassword, COOKIE_NAME, cookieOptions } from './auth.js';
import { createSessionStore } from './sessionStore.js';
import { createSessionSockets } from './sessionSockets.js';
import { createLoginRateLimiter } from './rateLimit.js';
import { createOidcClient, OidcError, pkcePair, randomState } from './oidcAuth.js';
import { buildEnsureTmuxRemote, buildEnsureSessionRemote, buildSelectWindowRemote, buildSelectPaneRemote, buildKillSessionRemote, buildKillWindowRemote, resolveTools } from './boxActions.js';
import { LOCAL_BOX_ID } from './localAgent.js';
import { HOST_RUNNER_DOWN } from './hostRunner.js';
import { assertBoxSafe, SESSION_NAME_RE, WINDOW_ID_RE, PANE_ID_RE, ATTACH_NO_SESSION_EXIT, terminalOwnsSession } from './sshCommand.js';
import { createDeviceHostGuard } from './deviceHostGuard.js';
import { provisionKey, terminalKey, localKey, LOCAL_GROUP, TERM_RELEASE_CODE, TERM_NO_SESSION_CODE } from './sessions.js';
import { parseEndpoint, assertProxmoxLinkInput } from './proxmoxValidate.js';
import { parseNet0, describeNet0, describeQemuNet, QEMU_NO_CLOUDINIT, cleanGuestName, qemuBootDisk, qemuHasCloudInit, qemuCpuType, qemuAgentEnabled } from './proxmoxParams.js';
import { assertSettingsInput as assertNetboxSettings } from './netboxValidate.js';
import { testNetbox, createNetboxClient, netboxSummary } from './netboxApi.js';
import { GithubError } from './githubApi.js';
import { MAX_ACCOUNTS as MAX_GITHUB_ACCOUNTS, normalizeBoxRepos } from './githubRules.js';
import { createPiholeClient } from './piholeApi.js';
import { createTruenasClient } from './truenasApi.js';
import { createUnifiClient } from './unifiApi.js';
import { createImmichClient } from './immichApi.js';
import { validUploadName, storedUploadName, saveLocalUpload } from './uploads.js';
import { injectLocalUploadPath, injectLocalText as injectLocalTextDefault, paneKindLocal as paneKindLocalDefault, NAMED_KEYS, sanitizeSendText } from './tmuxInject.js';
import { createPhoneZoom } from './phoneZoom.js';
import { normalizeTranscript } from './voiceText.js';
import { MODEL_IDS, resolveModel } from './voiceCatalog.js';
import { vendorModelPath } from './voicePaths.js';
import { verifyAssertion, verifyRegistration, makeOriginCheck, SUPPORTED_ALGS } from './webauthn.js';
import { createPasskeyChallenges } from './passkeyChallenges.js';
import { createPairingCodes } from './pairingCodes.js';
import { extractFcmAppConfig } from './fcmAppConfig.js';
import { THREAD_ID_RE, FILE_ID_RE } from './agentMailStore.js';
import { isFileName } from './agentMailFiles.js';
import { mayStart } from './agentMailPolicy.js';
import { PROJECT_NAME_RE, normalizeWorkers } from './agentWorkerRules.js';
import { normalizeStage, publicLayout } from './layoutStore.js';

const SECURITY_HEADERS = {
  'content-security-policy': [
    "default-src 'self'",
    // voiceRecorder.ts's AudioWorklet loads voiceWorklet.js as a Vite-emitted,
    // content-hashed, same-origin static asset (`?url` import) rather than a
    // blob: URL, so it's already covered by 'self' — no widening needed here.
    // Keep it that way: 'blob:' in script-src would be a standing invitation
    // for any future feature that blobs semi-trusted text to become a silent
    // script-execution gadget, on an app with no unsafe-inline/unsafe-eval.
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self' ws: wss:",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    // github.com: Settings -> GitHub posts the App manifest there as a form (the browser
    // makes the App; the server only exchanges the code that comes back).
    "form-action 'self' https://github.com",
  ].join('; '),
  'cross-origin-opener-policy': 'same-origin',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
};

// The microphone token is always granted to this origin: the mic feeds the
// whisper dictation path AND the Claude Code voice link, and the latter needs
// nothing installed on this host. `self` still means the operator's own
// browser prompt gates every capture; it just stops depending on voice.json.
function permissionsPolicyHeader() {
  return 'camera=(), microphone=(self), geolocation=()';
}

function originOf(value) {
  try { return new URL(value).origin; } catch { return null; }
}

function firstHeaderValue(value) {
  return Array.isArray(value) ? value[0] : String(value || '').split(',')[0].trim();
}

function requestHostOrigins(req) {
  const host = firstHeaderValue(req.headers?.host);
  if (!host) return [];
  return [`http://${host}`, `https://${host}`];
}

const execFileAsync = promisify(execFile);

// Exact-match target: tmux's -t falls back to PREFIX matching when no session
// has the exact name, so a bare 'local' could kill an unrelated 'local-dev'
// session on this host. The '=' prefix forces an exact match.
export function killSessionArgs(sessionName) {
  return ['kill-session', '-t', `=${sessionName}`];
}

// Async on purpose: a synchronous child process here (up to its 5s timeout)
// would stall the event loop and freeze every open terminal's keystrokes.
async function killTmuxSession(sessionName) {
  await execFileAsync('tmux', killSessionArgs(sessionName), { timeout: 5000 });
}

// Defaulted rather than required: a caller without an icon store (older tests,
// embedders) gets a server whose icon routes honestly 404 instead of one that
// throws.
const NO_ICONS = {
  resolve: async () => null,
  listCatalog: async () => [],
  readCatalogIcon: async () => null,
  refreshFavicon: async () => ({ ok: false, reason: 'icons are not configured' }),
  forget: async () => {},
};

// Same reasoning for the saved-script store: a caller that wires no store gets
// routes that answer honestly rather than a server that throws on the first
// request.
const NO_FLEET_SCRIPTS = {
  listScripts: async () => [],
  getScript: async () => null,
  addScript: async () => { throw new Error('saved scripts are unavailable'); },
  updateScript: async () => { throw new Error('saved scripts are unavailable'); },
  removeScript: async () => {},
};

// The agent state reported beside a pane capture is that of the pane the
// capture read: the latest sample is keyed by pane id, and its map and entries
// are derived from box output, so a pane id is only ever looked up by own key.
function agentEntryOf(sample, pane) {
  const agents = sample?.agents;
  if (typeof pane !== 'string' || !agents || typeof agents !== 'object' || !Object.hasOwn(agents, pane)) return null;
  const e = agents[pane];
  return e && typeof e === 'object' ? e : null;
}

// The state fields every capture answer carries. `agentTs` (the marker's own
// timestamp) is what a client posts back to acknowledge the pane, and exists
// only when the entry has one; no entry reads as no state.
function agentFieldsOf(entry) {
  return {
    agent: entry?.state ?? null,
    agentCause: entry?.cause ?? null,
    ...(Number.isFinite(entry?.ts) ? { agentTs: entry.ts } : {}),
  };
}

// A capture route's browser-only `?pane=%N`, resolved. The id is validated, never
// rewritten; the pane's session and window come from the server's own latest
// sample (a client names a pane, never a tmux target) and pass the capture
// builder's validation again. `onlySession` is the one session a route may
// capture (the Host Shell's `local`): a pane the sample places elsewhere is no
// such pane for it. The sample holds every session the box lists, and the probe
// keeps names a route would refuse (spaces, up to 256 characters): such a pane
// cannot be addressed by an exact target, and a name is never rewritten into one
// that can. Answers `{ entry }` or `{ status, error }`.
function agentPaneOf(sample, wanted, onlySession = null) {
  if (typeof wanted !== 'string' || !PANE_ID_RE.test(wanted)) return { status: 400, error: 'pane id must look like %12' };
  const entry = agentEntryOf(sample, wanted);
  if (!entry || (onlySession !== null && entry.session !== onlySession)) return { status: 404, error: 'no such agent pane' };
  if (typeof entry.session !== 'string' || !SESSION_NAME_RE.test(entry.session)
    || typeof entry.windowId !== 'string' || !WINDOW_ID_RE.test(entry.windowId)) {
    return { status: 400, error: 'session name must be letters, digits, _ or -' };
  }
  return { entry };
}

// The template VMs of a cluster, as the preset form may offer them. The rule is
// the provision job's own (proxmoxProvision.js `resolveTemplate`), so the form
// never lists a template that provisioning then refuses: a qemu row with
// `template` exactly 1, a vmid PVE could have issued, a name that passes
// `cleanGuestName` and a node that could be a node name. Rows are cluster
// output: one failing any test is dropped, never repaired, and only the three
// allowlisted fields leave. Ascending by vmid.
const PVE_NODE_RE = /^[A-Za-z0-9_.-]+$/;
const VM_TEMPLATE_VMID_ROUTE_RE = /^\d{3,9}$/;
function vmTemplatesOf(rows) {
  const out = [];
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r || typeof r !== 'object' || r.type !== 'qemu' || r.template !== 1) continue;
    if (!Number.isInteger(r.vmid) || r.vmid < 100 || r.vmid > 999999999) continue;
    if (cleanGuestName(r.name) === null) continue;
    if (typeof r.node !== 'string' || !PVE_NODE_RE.test(r.node)) continue;
    out.push({ vmid: r.vmid, name: r.name, node: r.node });
  }
  return out.sort((a, b) => a.vmid - b.vmid);
}

// What a /term socket may send before its pty exists, in bytes; a frame counts as at least 16.
const EARLY_FRAMES_MAX = 64 * 1024;

// The browser sends its size once, the moment the socket opens, and ws drops a message nobody
// listens for. So the listener goes on before a handler's first await: frames that arrive before
// the pty exists are held, and the returned function hands them over in order and then every
// later one as it comes. Past the limit nothing more is held, so what is kept is always a
// prefix of what was sent, never a paste with a hole in it.
function holdEarlyFrames(socket) {
  let deliver = null;
  let held = [];
  let size = 0;
  socket.on('message', (raw) => {
    if (socket.readyState !== 1) return; // closing: its session ended (sessionSockets.js)
    if (deliver) { deliver(raw); return; }
    size += Math.max(raw.length, 16);
    if (size <= EARLY_FRAMES_MAX) held.push(raw);
  });
  return (fn) => {
    deliver = fn;
    const early = held;
    held = [];
    for (const raw of early) fn(raw);
  };
}

export function buildServer({ config, store, sessions, statusChecker, statusPoller, history, servicesStore = null, serviceChecker = null, iconStore = NO_ICONS, boxActions, localShellActions, fleetManager, fleetScriptsStore = NO_FLEET_SCRIPTS, proxmoxStore, provisionManager, makeProxmoxClient, inspectEndpoint, netboxStore, netboxTest = testNetbox, makeNetboxClient = createNetboxClient, netboxSummaryFn = netboxSummary, makePiholeClient = createPiholeClient, makeTruenasClient = createTruenasClient, makeUnifiClient = createUnifiClient, makeImmichClient = createImmichClient, defaultPublicKey = () => null, oidcClients = null, localSession = 'local', localTmuxScope = null, killLocalSession = killTmuxSession, removeBox = null, proxmoxInventory, lifecycleManager, saveUploadLocally = saveLocalUpload, injectLocalUpload = injectLocalUploadPath, injectLocalText = injectLocalTextDefault, paneKindLocal = paneKindLocalDefault, knownHosts, setupManager, aiAuthSeeder, passkeyStore = null, passkeyChallenges = null, voiceEngine = null, voiceStore = null, voiceInstallManager = null, resolveVoice = null, getVoiceEngine = null, modelInstalled = null, uiSettingsStore = null, localShellStore = null, deviceStore = null, deviceHostGuard = createDeviceHostGuard(), pairingCodes = null, apkBuildManager = null, voiceLinks = null, liveHub = null, agentMail = null, agentWorkers = null, hostSudo = null, githubAccess = null, layoutStore = null, layoutActions = null, setupPowerCheckMs = 5000, log = (msg) => console.error(msg), sessionStore = createSessionStore({ dataDir: config.dataDir, log }), sessionSockets = createSessionSockets({ alive: (digest) => sessionStore.alive(digest) }) }) {
  const httpsOpts =
    config.tlsCert && config.tlsKey
      ? { https: { key: fs.readFileSync(config.tlsKey), cert: fs.readFileSync(config.tlsCert) } }
      : {};
  // trustProxy makes req.ip the X-Forwarded-For client behind the reverse
  // proxy/tunnel deployment the docs recommend. Without it every client shares
  // the proxy's address, so per-IP login rate limiting buckets everyone
  // together — any remote client could lock the real user out. Off by default:
  // trusting forwarded headers from a non-proxy would let clients spoof their ip.
  const app = Fastify({
    logger: false,
    ...(config.trustProxy !== undefined ? { trustProxy: config.trustProxy } : {}),
    ...httpsOpts,
  });
  app.register(cookie, { secret: config.cookieSecret });
  app.register(websocket);

  // Terminal uploads POST their raw bytes; keep them as a Buffer. Scoped to
  // this content type only — JSON handling everywhere else is untouched.
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (req, body, done) => done(null, body));
  const uploadMaxBytes = Number(config.uploadMaxBytes) || 25 * 1024 * 1024;
  const voiceMaxBytes = Number(config.voiceMaxBytes) || 8 * 1024 * 1024;

  // data/voice.json is authoritative for whether voice is on and which model
  // is selected, and it is read per request so a Settings change applies
  // without a restart.
  async function voiceState() {
    if (!resolveVoice) {
      // No store wired (older callers, and most unit tests): fall back to the
      // boot-time config so stage 1's behaviour is unchanged.
      return { bin: null, model: null, enabled: Boolean(config.voiceEnabled), pinned: { bin: null, model: null } };
    }
    return resolveVoice();
  }
  // Whether a given model FILE is present on disk. Injectable so route tests
  // stay filesystem-free; defaults to the vendored models directory.
  const modelInstalledFn = modelInstalled
    || ((file) => fs.existsSync(vendorModelPath(process.cwd(), file)));

  // The engine is rebuilt when the selected model changes, so callers must ask
  // for the current one rather than closing over a value that goes stale.
  async function currentEngine() {
    return getVoiceEngine ? getVoiceEngine() : voiceEngine;
  }

  // One state cookie per sign-in flow, named after a prefix of its `state`, so
  // two tabs that start a sign-in together (a restored session auto-redirecting
  // each of them) don't overwrite each other's state/nonce/verifier. The
  // callback finds its cookie from the `state` query parameter; abandoned
  // flows expire on their own (maxAge 300).
  const OAUTH_COOKIE_PREFIX = 'tmuxifier_oauth_';
  const STATE_RE = /^[A-Za-z0-9_-]{22}$/; // randomState(): 16 bytes, base64url
  const oauthCookieName = (state) => `${OAUTH_COOKIE_PREFIX}${state.slice(0, 16)}`;
  const providers = config.authMode === 'oidc' ? (config.oidcProviders ?? []) : [];
  const clients = oidcClients ?? new Map();
  if (!oidcClients) {
    const base = String(config.publicUrl).replace(/\/+$/, '');
    for (const p of providers) {
      const cbPath = p.id === 'google' ? '/api/auth/google/callback' : `/api/auth/oidc/${p.id}/callback`;
      clients.set(p.id, createOidcClient({ provider: p, redirectUri: `${base}${cbPath}`, allowedEmails: p.allowedEmails }));
    }
  }

  const passwordLoginEnabled = (config.authMode ?? 'password') === 'password';
  const loginLimiter = createLoginRateLimiter(); // per-ip lockout for POST /api/login

  // --- passkeys (WebAuthn) ---
  // A third login path alongside password/OIDC. It starts the same kind of
  // session (startSession), so its lifetime, logout and WebSocket auth all
  // apply unchanged.
  const PK_COOKIE = 'tmuxifier_pk';
  const PK_TTL_SECONDS = 120;
  const LABEL_RE = /^[A-Za-z0-9 ._-]{1,32}$/;
  const pkChallenges = passkeyChallenges ?? createPasskeyChallenges({ ttlMs: PK_TTL_SECONDS * 1000 });
  const rpId = config.rpId || null;
  const passkeyOriginOk = rpId ? makeOriginCheck(rpId) : () => false;

  // Separate bounded stores per ceremony by default. login/begin is
  // unauthenticated, so a flood of anonymous challenges must not be able to
  // evict the enrollment challenge of an authenticated operator mid-ceremony.
  // A caller that injects its own passkeyChallenges (e.g. a test wanting a
  // deterministic clock) gets it applied to BOTH ceremonies — an injected
  // store silently controlling only enrollment would be a seam a caller
  // could easily miss.
  const pkLoginChallenges = passkeyChallenges ?? createPasskeyChallenges({ ttlMs: PK_TTL_SECONDS * 1000 });
  const devicePairing = pairingCodes ?? createPairingCodes();
  const challengeStoreFor = (kind) => (kind === 'auth' ? pkLoginChallenges : pkChallenges);

  // Whether the configured rpId could ever complete a passkey login right
  // now: a real domain name is set, AND (nothing is pinned yet OR the pin
  // matches it). pkReady() below layers store-existence and per-route status
  // codes/messages on top of this same test for the login/enroll routes; the
  // arming guard in POST /api/passkeys/only reuses it unchanged so both
  // places agree on what "usable" means — arming while this is false would
  // strand the operator with zero working logins.
  function rpIdCurrentlyUsable(pinnedRpId) {
    return !!rpId && (!pinnedRpId || pinnedRpId === rpId);
  }

  // Replies with the reason and returns false when passkeys cannot be used.
  // exposeStoredRpId gates the specific 409 message naming the previously
  // pinned hostname: fine on the authenticated enroll routes (operationally
  // useful, and the caller already runs the dashboard), but the two
  // unauthenticated login routes must not hand an anonymous caller a
  // hostname it isn't currently talking to.
  async function pkReady(reply, { exposeStoredRpId = true } = {}) {
    if (!passkeyStore) {
      reply.code(503).send({ error: 'passkeys are not configured' });
      return false;
    }
    if (!rpId) {
      reply.code(503).send({ error: 'passkeys need a domain name — set TMUXIFIER_RP_ID, or point TMUXIFIER_BASE_EXTERNAL_URL at a hostname (an IP address cannot be a WebAuthn relying party)' });
      return false;
    }
    const pinned = await passkeyStore.getRpId();
    if (!rpIdCurrentlyUsable(pinned)) {
      reply.code(409).send(
        exposeStoredRpId
          ? { error: `these passkeys were enrolled for ${pinned}, but this server is configured for ${rpId}` }
          : { error: 'passkeys are not available for this server configuration' },
      );
      return false;
    }
    return true;
  }

  // owner is the requester's IP: an outstanding-challenge quota keyed to it
  // is what stops an anonymous flood from evicting a different caller's
  // in-flight challenge (see passkeyChallenges.js).
  function issueChallenge(req, reply, kind) {
    const { token, challenge } = challengeStoreFor(kind).issue(kind, { owner: req.ip });
    reply.setCookie(PK_COOKIE, token, {
      httpOnly: true, sameSite: 'strict', secure: !!config.secureCookie,
      path: '/', signed: true, maxAge: PK_TTL_SECONDS,
    });
    return challenge;
  }

  function takeChallenge(req, kind) {
    const raw = req.cookies?.[PK_COOKIE];
    if (!raw) return null;
    const unsigned = app.unsignCookie(raw);
    if (!unsigned.valid || !unsigned.value) return null;
    return challengeStoreFor(kind).take(unsigned.value, kind);
  }

  // Combines the persisted flag with the kill switch, given an already-
  // fetched store snapshot rather than reading the store itself — the
  // snapshot is still fetched fresh per request by the caller (never
  // captured at boot), so toggling either the kill switch or the stored flag
  // still takes effect at once. Sharing the snapshot lets a caller that also
  // needs other passkeyStore fields (GET /api/auth/info below) do one
  // readAll() instead of one per field.
  function passkeyOnlyArmed(pk) {
    return !!pk && !config.passkeyOnlyKillSwitch && pk.passkeyOnly === true;
  }

  // The fresh-per-request snapshot fetch that feeds passkeyOnlyArmed() above,
  // factored out once so the login gate, both Google routes below, and
  // GET /api/auth/info share one fail-open implementation instead of four
  // separately hand-written try/catch copies — a lockout-adjacent gate is
  // exactly the wrong place for four chances to typo the failure behavior.
  // A store read error degrades to "not armed" / "no credentials" (fail
  // open), never to a 500 or an unhandled rejection.
  async function passkeySnapshot() {
    if (!passkeyStore) return null;
    try { return await passkeyStore.snapshot(); } catch { return null; }
  }

  app.get('/api/passkeys', { preHandler: requireAuth }, async () => ({
    credentials: passkeyStore ? await passkeyStore.list() : [],
    rpId,
    storedRpId: passkeyStore ? await passkeyStore.getRpId() : null,
    passkeyOnly: passkeyStore ? await passkeyStore.getPasskeyOnly() : false,
    killSwitch: !!config.passkeyOnlyKillSwitch,
  }));

  // Passkey management (enroll, remove, arm/disarm) is browser-session only,
  // like /api/devices/pair: a passkey a device enrolled would outlive that
  // device's revocation and mint browser sessions of its own.
  app.post('/api/passkeys/register/begin', { preHandler: requireAuth }, async (req, reply) => {
    if (req.deviceId) return reply.code(403).send({ error: 'browser session required' });
    if (!(await pkReady(reply))) return reply;
    const challenge = issueChallenge(req, reply, 'reg');
    const enrolled = await passkeyStore.listRaw();
    return {
      challenge: challenge.toString('base64url'),
      rp: { id: rpId, name: 'Tmuxifier' },
      user: { id: await passkeyStore.getUserHandle(), name: `tmuxifier@${rpId}`, displayName: 'Tmuxifier' },
      pubKeyCredParams: SUPPORTED_ALGS.map((alg) => ({ type: 'public-key', alg })),
      // Discoverable so login needs no username; user verification so the
      // passkey is a real second factor on the device itself.
      authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
      attestation: 'none',
      timeout: PK_TTL_SECONDS * 1000,
      excludeCredentials: enrolled.map((c) => ({ type: 'public-key', id: c.id, transports: c.transports ?? [] })),
    };
  });

  app.post('/api/passkeys/register/finish', { preHandler: requireAuth }, async (req, reply) => {
    if (req.deviceId) return reply.code(403).send({ error: 'browser session required' });
    if (!(await pkReady(reply))) return reply;
    const label = String(req.body?.label ?? '').trim() || 'passkey';
    if (!LABEL_RE.test(label)) {
      return reply.code(400).send({ error: 'label must be 1-32 characters of letters, digits, space, dot, underscore or hyphen' });
    }
    const challenge = takeChallenge(req, 'reg');
    reply.clearCookie(PK_COOKIE, { path: '/' });
    if (!challenge) return reply.code(400).send({ error: 'challenge expired — start again' });
    let reg;
    try {
      reg = verifyRegistration({ response: req.body?.response ?? {}, expectedChallenge: challenge, rpId, originOk: passkeyOriginOk });
    } catch (e) {
      // This endpoint is authenticated, so a specific reason is safe and useful.
      return reply.code(400).send({ error: `passkey registration failed: ${String(e.message).slice(0, 160)}` });
    }
    const transports = Array.isArray(req.body?.response?.transports)
      ? [...new Set(req.body.response.transports.filter((t) => typeof t === 'string' && /^[a-z-]{1,16}$/.test(t)))].slice(0, 8)
      : [];
    const credential = await passkeyStore.add({
      id: reg.credentialId.toString('base64url'),
      publicKey: reg.publicKey.toString('base64url'),
      alg: reg.alg, signCount: reg.signCount, label, transports,
    }, { rpId });
    return { credential };
  });

  app.delete('/api/passkeys/:id', { preHandler: requireAuth }, async (req, reply) => {
    if (req.deviceId) return reply.code(403).send({ error: 'browser session required' });
    if (!passkeyStore) return reply.code(503).send({ error: 'passkeys are not configured' });
    const result = await passkeyStore.remove(req.params.id);
    if (!result.removed) return reply.code(404).send({ error: 'passkey not found' });
    return { ok: true, disarmed: result.disarmed };
  });

  // Arming passkey-only requires proof that a credential works NOW, in the
  // arming browser — not merely that one is enrolled (it may live on a
  // since-lost device). This begins that ceremony; the assertion is verified
  // by POST /api/passkeys/only itself. Kind 'arm' lands in the authenticated
  // challenge store (see challengeStoreFor), so anonymous login floods cannot
  // evict it, and take()'s kind check keeps login challenges unusable here.
  app.post('/api/passkeys/only/begin', { preHandler: requireAuth }, async (req, reply) => {
    if (req.deviceId) return reply.code(403).send({ error: 'browser session required' });
    if (config.passkeyOnlyKillSwitch) {
      return reply.code(409).send({ error: 'TMUXIFIER_PASSKEY_ONLY=off is set in .env — remove it and restart before arming this' });
    }
    if (!(await pkReady(reply))) return reply;
    if ((await passkeyStore.listRaw()).length === 0) {
      return reply.code(409).send({ error: 'enroll a passkey first' });
    }
    const challenge = issueChallenge(req, reply, 'arm');
    return {
      challenge: challenge.toString('base64url'),
      rpId,
      timeout: PK_TTL_SECONDS * 1000,
      userVerification: 'required',
      allowCredentials: [],
    };
  });

  app.post('/api/passkeys/only', { preHandler: requireAuth }, async (req, reply) => {
    if (req.deviceId) return reply.code(403).send({ error: 'browser session required' });
    if (!passkeyStore) return reply.code(503).send({ error: 'passkeys are not configured' });
    if (config.passkeyOnlyKillSwitch) {
      return reply.code(409).send({ error: 'TMUXIFIER_PASSKEY_ONLY=off is set in .env — remove it and restart before arming this' });
    }
    // Require an explicit boolean: a missing/malformed body must not be
    // silently interpreted as `enabled: false` and disarm a security control
    // that forgot its payload.
    const enabled = req.body?.enabled;
    if (enabled !== true && enabled !== false) {
      return reply.code(400).send({ error: 'enabled must be true or false' });
    }
    // Arming only — disarming is the recovery path and must stay
    // unconditional, so this guard is skipped entirely when enabled is false.
    // A credential *count* is not the same as a *usable* login: reuse the
    // same rpId conditions pkReady() already checks for the login/enroll
    // routes, so arming refuses (409) instead of succeeding into a state
    // where every enrolled passkey is unverifiable (rpId changed since
    // enrollment, or never configured at all).
    if (enabled) {
      const pinned = await passkeyStore.getRpId();
      if (!rpIdCurrentlyUsable(pinned)) {
        return reply.code(409).send({
          error: !rpId
            ? 'passkeys need a domain name — set TMUXIFIER_RP_ID (or TMUXIFIER_BASE_EXTERNAL_URL) before requiring passkey sign-in'
            : `these passkeys were enrolled for ${pinned}, but this server is configured for ${rpId} — fix the configuration before requiring passkey sign-in`,
        });
      }
      const enrolled = await passkeyStore.listRaw();
      if (enrolled.length === 0) {
        return reply.code(409).send({ error: 'enroll a passkey first' });
      }
      // Enrolled months ago is not usable today: arming demands a fresh
      // assertion, verified exactly like login/finish — same crypto, same
      // sign-count semantics, same cloned-authenticator audit line. The
      // failure responses stay specific (register/finish's disclosure
      // policy): this route is authenticated, unlike login/finish.
      const challenge = takeChallenge(req, 'arm');
      reply.clearCookie(PK_COOKIE, { path: '/' });
      if (!challenge) {
        return reply.code(400).send({ error: 'arming requires a fresh passkey assertion — start again' });
      }
      const credential = enrolled.find((c) => c.id === req.body?.id);
      let verified;
      try {
        if (!credential) throw new Error('unknown credential');
        verified = verifyAssertion({
          response: req.body?.response ?? {},
          expectedChallenge: challenge, rpId, originOk: passkeyOriginOk,
          // NOT `credential.signCount ?? 0` — same reason as login/finish:
          // `??` would launder a corrupt stored count past verifyAssertion's
          // own guard, silently disabling the cloned-authenticator check.
          publicKey: credential.publicKey, storedSignCount: credential.signCount,
        });
      } catch (e) {
        // Same stall-specific match as login/finish — 'did not increase',
        // NOT /sign count/, so a corrupt-store rejection is never mislabelled
        // as a cloned authenticator.
        if (credential && /did not increase/.test(e.message)) {
          log(`[tmuxifier] passkey "${credential.label}" sign count did not increase — possible cloned authenticator`);
        }
        return reply.code(400).send({ error: `arming failed: ${String(e.message).slice(0, 160)}` });
      }
      await passkeyStore.touch(credential.id, { signCount: verified.signCount });
    }
    try {
      const result = await passkeyStore.setPasskeyOnly(enabled);
      // The fleet's most consequential auth setting just flipped — worth an
      // audit line. No attacker-controlled text: this is a fixed string.
      log(`[tmuxifier] passkey-only mode ${result ? 'armed' : 'disarmed'}`);
      return { passkeyOnly: result };
    } catch (e) {
      return reply.code(409).send({ error: e.message });
    }
  });

  app.post('/api/auth/passkey/login/begin', async (req, reply) => {
    if (loginLimiter.limited(req.ip)) return reply.code(429).send({ error: 'too many attempts' });
    if (!(await pkReady(reply, { exposeStoredRpId: false }))) return reply;
    if ((await passkeyStore.listRaw()).length === 0) return reply.code(503).send({ error: 'no passkey enrolled' });
    const challenge = issueChallenge(req, reply, 'auth');
    return {
      challenge: challenge.toString('base64url'),
      rpId,
      timeout: PK_TTL_SECONDS * 1000,
      userVerification: 'required',
      // Discoverable credentials identify the user themselves; an empty list
      // also avoids handing out credential ids before authentication.
      allowCredentials: [],
    };
  });

  app.post('/api/auth/passkey/login/finish', async (req, reply) => {
    const ip = req.ip;
    if (loginLimiter.limited(ip)) return reply.code(429).send({ error: 'too many attempts' });
    if (!(await pkReady(reply, { exposeStoredRpId: false }))) return reply;
    const challenge = takeChallenge(req, 'auth');
    reply.clearCookie(PK_COOKIE, { path: '/' });
    if (!challenge) return reply.code(400).send({ error: 'challenge expired — start again' });
    const credential = (await passkeyStore.listRaw()).find((c) => c.id === req.body?.id);
    let result;
    try {
      if (!credential) throw new Error('unknown credential');
      result = verifyAssertion({
        response: req.body?.response ?? {},
        expectedChallenge: challenge, rpId, originOk: passkeyOriginOk,
        // NOT `credential.signCount ?? 0`: verifyAssertion rejects a non-numeric
        // stored count on purpose, and `??` would launder a null straight past
        // that guard, silently disabling the cloned-authenticator check.
        // passkeyStore.listRaw() guarantees a number — see Task 7.
        publicKey: credential.publicKey, storedSignCount: credential.signCount,
      });
    } catch (e) {
      loginLimiter.fail(ip);
      // A stalled counter is the one failure worth naming in the log; the
      // response stays generic so a caller cannot enumerate credential ids.
      // Match the stall message specifically, NOT /sign count/ — that would also
      // match 'invalid stored sign count', logging a corrupt-store lockout as a
      // cloned authenticator, the exact mislabel this log line exists to avoid.
      if (credential && /did not increase/.test(e.message)) {
        log(`[tmuxifier] passkey "${credential.label}" sign count did not increase — possible cloned authenticator`);
      }
      return reply.code(401).send({ error: 'passkey verification failed' });
    }
    loginLimiter.succeed(ip);
    await passkeyStore.touch(credential.id, { signCount: result.signCount });
    startSession(reply, 'passkey');
    return { ok: true };
  });

  // --- host sudo approval (hostSudo.js) ---
  // The tab's end of the host's passkey-approved `sudo`: show the request a root helper is
  // waiting on, claim it, then answer it with a passkey assertion or deny it. These routes
  // RELAY AND NEVER VERIFY. There is no call into webauthn.js or passkeyStore here, no check that
  // the credential id is one the request listed and no look inside the assertion: the helper,
  // running as root over public keys it holds itself, verifies the signature over its own nonce,
  // and an answer that is wrong is refused there, not here. They are browser-session only by
  // design: absent from DEVICE_ALLOWED_ROUTES AND they refuse a device id here, and absent from
  // the MCP server's ROUTES, so a device token (the phone app, a coding agent over MCP) can never
  // approve a `sudo`. `hostSudo` is null unless TMUXIFIER_HOST_SUDO_APPROVAL is on and the relay
  // bound its socket; then all three answer 404, after the login and device checks, so the
  // feature's presence is shown only to a signed-in browser. The state-changing POSTs are under
  // the global Origin hook (requireTrustedOrigin) like every other POST.
  const HOST_SUDO_BODY_MAX = 32 * 1024; // the relay takes an answer line of at most 16384 bytes, so a body it can use is about 16 KiB
  const HOST_SUDO_BAD = { error: 'bad request' };
  const HOST_SUDO_GONE = { error: 'gone' };
  const hostSudoRefused = (req, reply) => {
    if (req.deviceId) { reply.code(403).send({ error: 'browser session required' }); return true; }
    if (!hostSudo) { reply.code(404).send({ error: 'not found' }); return true; }
    return false;
  };
  // The parsed body when it is a plain object, else an empty one: every field is then checked by type below.
  const hostSudoBody = (req) => (req.body !== null && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});

  app.get('/api/host-sudo', { preHandler: requireAuth }, async (req, reply) => {
    if (hostSudoRefused(req, reply)) return reply;
    return { pending: hostSudo.pending() };
  });

  app.post('/api/host-sudo/claim', { preHandler: requireAuth, bodyLimit: HOST_SUDO_BODY_MAX }, async (req, reply) => {
    if (hostSudoRefused(req, reply)) return reply;
    const { id } = hostSudoBody(req);
    if (typeof id !== 'string') return reply.code(400).send(HOST_SUDO_BAD);
    if (!hostSudo.claim(id)) return reply.code(409).send(HOST_SUDO_GONE);
    return { ok: true };
  });

  // `{ id, deny: true }` denies; anything else is an answer, `{ id, credentialId, response }`.
  // The shapes are checked here before the relay is asked. An answer the relay refuses for
  // its fields leaves the request pending (400), so the tab can still deny it.
  app.post('/api/host-sudo/answer', { preHandler: requireAuth, bodyLimit: HOST_SUDO_BODY_MAX }, async (req, reply) => {
    if (hostSudoRefused(req, reply)) return reply;
    const { id, deny, credentialId, response } = hostSudoBody(req);
    if (typeof id !== 'string') return reply.code(400).send(HOST_SUDO_BAD);
    if (deny === true) {
      if (!hostSudo.deny(id)) return reply.code(409).send(HOST_SUDO_GONE);
      return { ok: true };
    }
    const fields = response !== null && typeof response === 'object' && !Array.isArray(response) ? response : null;
    if (typeof credentialId !== 'string' || !fields
      || typeof fields.clientDataJSON !== 'string' || typeof fields.authenticatorData !== 'string' || typeof fields.signature !== 'string') {
      return reply.code(400).send(HOST_SUDO_BAD);
    }
    // No await between this check and answer(), so a request that is the pending one here is
    // still it there: a false from answer() then means its fields were unusable, not that it ended.
    if (hostSudo.pending()?.id !== id) return reply.code(409).send(HOST_SUDO_GONE);
    if (!hostSudo.answer(id, {
      credentialId, clientDataJSON: fields.clientDataJSON, authenticatorData: fields.authenticatorData, signature: fields.signature,
    })) return reply.code(400).send(HOST_SUDO_BAD);
    return { ok: true };
  });

  function allowedOrigins(req) {
    const origins = new Set(requestHostOrigins(req));
    const publicOrigin = originOf(config.publicUrl);
    if (publicOrigin) origins.add(publicOrigin);
    return origins;
  }

  function hasTrustedOrigin(req) {
    const origin = firstHeaderValue(req.headers?.origin);
    if (!origin) return true;
    const normalized = originOf(origin);
    return !!normalized && allowedOrigins(req).has(normalized);
  }

  function requireTrustedOrigin(req, reply, done) {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method) || hasTrustedOrigin(req)) {
      done();
      return;
    }
    reply.code(403).send({ error: 'forbidden origin' });
  }

  app.addHook('onRequest', requireTrustedOrigin);
  app.addHook('onSend', async (req, reply, payload) => {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      if (!reply.hasHeader(name)) reply.header(name, value);
    }
    if (!reply.hasHeader('permissions-policy')) {
      reply.header('permissions-policy', permissionsPolicyHeader());
    }
    // Same predicate as the Secure cookie flag: local TLS counts, not only an
    // https external URL — the self-hosted TLS mode the docs recommend was the
    // one deployment NOT getting HSTS.
    if (config.secureCookie || String(config.publicUrl || '').toLowerCase().startsWith('https://')) {
      reply.header('strict-transport-security', 'max-age=31536000; includeSubDomains');
    }
    // API responses are uncacheable by default. The `hasHeader` guard is the
    // same "the route already decided" rule the headers above use, and exists
    // for one caller: the icon routes, which serve static image bytes rather
    // than account data and set `private, no-cache` so a browser can revalidate
    // with an ETag instead of re-downloading every logo on each dashboard
    // mount. `private` still bars shared caches, and the routes stay auth-gated.
    if (req.raw.url?.startsWith('/api/') && !reply.hasHeader('cache-control')) {
      reply.header('cache-control', 'no-store');
    }
    return payload;
  });

  // A browser session is a random token the browser holds and sessionStore.js
  // knows by its digest. The cookie is still signed, which drops junk before a
  // lookup and lets a changed secret sign everyone out, but the signature is not
  // what makes a session: a correctly signed value the store never issued opens
  // nothing, so reading TMUXIFIER_COOKIE_SECRET out of .env is not a login.
  //
  // The raw cookie value, signed, or null. Primary: req.cookies when the cookie
  // plugin decorated the request (the normal case). Fallback: parse the header
  // by hand. Under @fastify/websocket v10 this WAS the WebSocket-upgrade path
  // (req.cookies stayed empty there); v11 populates req.cookies for upgrades
  // too, so it is now a defensive backstop for any request the plugin missed.
  // When the header carries the cookie twice the first one decides.
  function rawSessionCookie(req) {
    const raw = req.cookies?.[COOKIE_NAME];
    if (raw) return raw;
    const cookieHeader = req.headers?.cookie;
    if (!cookieHeader) return null;
    for (const part of cookieHeader.split(';')) {
      const trimmed = part.trim();
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx === -1) continue;
      if (trimmed.slice(0, eqIdx).trim() !== COOKIE_NAME) continue;
      // Malformed percent-encoding (e.g. %zz) makes decodeURIComponent throw
      // URIError — this pre-auth path must fail closed with a clean
      // unauthorized, not crash the upgrade into a connection reset.
      try { return decodeURIComponent(trimmed.slice(eqIdx + 1).trim()); } catch { return null; }
    }
    return null;
  }
  // The token a request presents, once its signature checks out; null otherwise.
  function sessionToken(req) {
    const raw = rawSessionCookie(req);
    if (!raw) return null;
    const r = app.unsignCookie(raw);
    return r.valid ? r.value : null;
  }
  // The digest of the live session a request belongs to, or null. Synchronous:
  // the store answers from memory, and the WebSocket upgrades rely on that.
  function sessionOf(req) {
    const token = sessionToken(req);
    return token === null ? null : (sessionStore.find(token)?.digest ?? null);
  }
  function isAuthed(req) { return sessionOf(req) !== null; }
  // Every sign-in ends here, whichever of the three ways made it.
  function startSession(reply, via) {
    reply.setCookie(COOKIE_NAME, sessionStore.create({ via }), cookieOptions(config.secureCookie));
    onSessionsEnded(sessionStore.takeEvicted());
  }
  // Called with the digests of sessions that just ended (a logout, or the
  // oldest going when a 65th signs in): the sockets opened under them go too
  // (sessionSockets.js). A session that simply expires is caught by that
  // registry's own sweep.
  function onSessionsEnded(digests) {
    if (digests.length) sessionSockets.end(digests);
  }
  // A socket's whole auth step: the session it belongs to, registered so the
  // socket ends with it. False means the socket was closed here. It runs before
  // the handler's first await, so no logout can slip between the check and the
  // registration; `add` still refuses a session that ended in between.
  function admitSocket(socket, req) {
    const digest = sessionOf(req);
    if (!digest) { socket.close(1008, 'unauthorized'); return false; }
    const forget = sessionSockets.add(digest, socket);
    if (!forget) return false;
    socket.once('close', forget);
    return true;
  }
  app.addHook('onClose', async () => { sessionSockets.stop(); });
  async function deviceAuthed(req) {
    if (!deviceStore) return false;
    const h = String(req.headers?.authorization || '');
    if (!h.startsWith('Bearer ')) return false;
    const device = await deviceStore.verify(h.slice(7).trim());
    if (!device) return false;
    req.deviceId = device.id;
    // lastSeen is cosmetic; a write failure must not fail the request.
    deviceStore.touch(device.id).catch(() => {});
    return true;
  }
  // Default-deny route allowlist for Bearer device tokens (Android Console and
  // the MCP server, whose token is a plaintext file in its user's home). Every
  // host-shell, credential/settings, upload/voice, export/import, and deletion
  // route requires an interactive browser session.
  const DEVICE_LIFECYCLE_ACTIONS = new Set(['start', 'shutdown', 'reboot', 'stop']);
  const DEVICE_ALLOWED_ROUTES = Object.freeze(new Set([
    'GET /api/me',
    'GET /api/devices/apk/info',
    'GET /api/devices/apk',
    'GET /api/devices/fcm-config',
    'PATCH /api/devices/self',
    'GET /api/boxes',
    'POST /api/boxes',
    'PATCH /api/boxes/:id',
    'POST /api/boxes/:id/sessions',
    'POST /api/boxes/:id/window',
    'POST /api/boxes/:id/kill',
    'POST /api/boxes/:id/probe',
    'POST /api/boxes/:id/agent-seen',
    'GET /api/boxes/:id/pane',
    'POST /api/boxes/:id/keys',
    'POST /api/boxes/:id/setup',
    'GET /api/boxes/:id/setup',
    'GET /api/setup',
    'GET /api/setup/:id',
    'GET /api/status',
    'GET /api/health/series',
    'GET /api/health/events',
    'GET /api/fleet/scripts',
    'POST /api/fleet/jobs',
    'GET /api/fleet/jobs',
    'GET /api/fleet/jobs/:id',
    'POST /api/fleet/jobs/:id/cancel',
    'GET /api/proxmox/hosts',
    'GET /api/proxmox/presets',
    'GET /api/proxmox/guests',
    'POST /api/proxmox/provisions',
    'GET /api/proxmox/provisions',
    'GET /api/proxmox/provisions/:id',
    'POST /api/proxmox/lifecycle-jobs',
    'GET /api/proxmox/lifecycle-jobs',
    'GET /api/proxmox/lifecycle-jobs/:id',
  ]));

  // Async on purpose (Fastify dispatches on arity): cookie first — the common
  // browser case stays synchronous — then the device-token branch.
  async function requireAuth(req, reply) {
    if (isAuthed(req)) return;
    if (await deviceAuthed(req)) {
      if (DEVICE_ALLOWED_ROUTES.has(`${req.method} ${req.routeOptions?.url || ''}`)) return;
      return reply.code(403).send({ error: 'browser session required' });
    }
    return reply.code(401).send({ error: 'unauthorized' });
  }

  // A device's own view of a box (deviceStore.js): the session that device's
  // screen shows there when it is not the box's default. The phone app can only
  // show "the box's session", so its session switch (and the one it makes by
  // itself when an agent in another session is opened from a row or a
  // notification) is kept with the device instead of rewriting the box's default
  // for every browser pane. Null for a browser session, for a device with no
  // view of this box, and for a view that names the default.
  async function deviceViewOf(req, box) {
    if (!req.deviceId || !deviceStore?.views) return null;
    const view = (await deviceStore.views(req.deviceId))[box.id];
    return view && view !== box.sessionName ? view : null;
  }
  // "Has that session ended?", answered only from a status read that reached the
  // box and listed its sessions in full: a box that is down, mid-login, never
  // read or holding more sessions than the listing carries says nothing. No ssh
  // of its own, so a phone polling a dead box costs nothing more.
  function sessionEnded(boxId, name) {
    const snapshot = statusPoller?.getSnapshot?.();
    if (!snapshot || !Object.hasOwn(snapshot, boxId)) return false;
    const entry = snapshot[boxId];
    if (!entry || entry.reachable !== true || entry.needsAuth) return false;
    if (!Array.isArray(entry.sessions) || entry.sessions.length >= 200) return false;
    return !entry.sessions.some((s) => s?.name === name);
  }

  app.get('/api/auth/info', async () => {
    // Same fetch-and-fail-open logic as the login gate and OIDC routes
    // below, via the shared passkeySnapshot() helper (see its comment) — one
    // disk read + JSON parse instead of a hand-rolled second copy. A read
    // failure degrades to "no passkeys" rather than 500ing the login page.
    const pk = await passkeySnapshot();
    const only = passkeyOnlyArmed(pk);
    // Unauthenticated on purpose, so it answers with what the login screen
    // draws from and nothing besides. Anyone who can load the page can read it.
    return {
      mode: config.authMode === 'oidc' ? 'oidc' : 'password',
      // Display fields only: never the issuer or any secret. And none at all
      // while passkey-only is armed: both provider routes refuse then, the
      // screen draws no provider button, and a stranger is not told which
      // identity provider stands behind a door that is shut.
      providers: only ? [] : providers.map((p) => ({ id: p.id, label: p.label, legacy: !!p.legacyGoogle, google: String(p.issuer || '').replace(/\/+$/, '') === 'https://accounts.google.com' })),
      passkey: {
        // Whether to draw the passkey button: a yes or a no. The count is the
        // operator's to see (GET /api/passkeys, behind a session).
        enrolled: !!pk && pk.credentials.length > 0,
        // The hostname passkeys are bound to, which the screen compares with
        // the one it was opened at.
        rpId,
        only,
      },
    };
  });

  // OIDC mode has no password login; a leftover hash is ignored.
  if (passwordLoginEnabled) {
    app.post('/api/login', async (req, reply) => {
      if (passkeyOnlyArmed(await passkeySnapshot())) return reply.code(403).send({ error: 'passkey required' });
      const ip = req.ip;
      // Charged before the scrypt await, so in-flight guesses count (rateLimit.js).
      if (!loginLimiter.attempt(ip)) return reply.code(429).send({ error: 'too many attempts' });
      const ok = await verifyPassword(req.body?.password || '', config.passwordHash);
      if (!ok) return reply.code(401).send({ error: 'invalid' });
      loginLimiter.succeed(ip);
      startSession(reply, 'password');
      return { ok: true };
    });
  }

  if (config.authMode === 'oidc') {
    async function oidcLogin(id, req, reply) {
      const client = clients.get(id);
      if (!client) return reply.code(404).send({ error: 'unknown provider' });
      if (passkeyOnlyArmed(await passkeySnapshot())) return reply.redirect('/?error=passkey-only');
      const state = randomState();
      const nonce = randomState();
      const { verifier, challenge } = pkcePair();
      let url;
      try {
        url = await client.authorizationUrl({ state, nonce, codeChallenge: challenge });
      } catch {
        return reply.redirect('/?error=provider');
      }
      // SameSite=lax lets this short-lived state cookie survive the provider's top-level redirect back.
      reply.setCookie(oauthCookieName(state), `${id}.${state}.${nonce}.${verifier}`, {
        httpOnly: true, sameSite: 'lax', secure: config.secureCookie, path: '/', signed: true, maxAge: 300,
      });
      return reply.redirect(url);
    }

    async function oidcCallback(id, req, reply) {
      const client = clients.get(id);
      if (!client) return reply.code(404).send({ error: 'unknown provider' });
      if (passkeyOnlyArmed(await passkeySnapshot())) return reply.redirect('/?error=passkey-only');
      const { code, state, error } = req.query ?? {};
      // `state` names the cookie, so it is shape-checked before it is used as a key.
      const cookieName = typeof state === 'string' && STATE_RE.test(state) ? oauthCookieName(state) : null;
      if (cookieName) reply.clearCookie(cookieName, { path: '/' });
      // The provider refused (consent cancelled, user not assigned to the
      // application): report that, not an expired login. The value is mapped
      // to a fixed code and never echoed.
      if (error !== undefined) return reply.redirect(error === 'access_denied' ? '/?error=forbidden' : '/?error=provider');
      const raw = cookieName ? req.cookies?.[cookieName] : null;
      if (!raw) return reply.redirect('/?error=state');
      const unsigned = app.unsignCookie(raw);
      if (!unsigned.valid || !unsigned.value) return reply.redirect('/?error=state');
      const [savedId, savedState, nonce, verifier] = unsigned.value.split('.');
      if (savedId !== id || typeof code !== 'string' || !code || state !== savedState || !nonce || !verifier) return reply.redirect('/?error=state');
      let result;
      try {
        result = await client.exchangeCode({ code, codeVerifier: verifier, nonce });
      } catch (e) {
        return reply.redirect(e instanceof OidcError && e.code === 'forbidden' ? '/?error=forbidden' : '/?error=provider');
      }
      if (!client.isAllowed(result.email)) return reply.redirect('/?error=forbidden');
      startSession(reply, 'oidc');
      return reply.redirect('/');
    }

    app.get('/api/auth/oidc/:id/login', (req, reply) => oidcLogin(req.params.id, req, reply));
    app.get('/api/auth/oidc/:id/callback', (req, reply) => oidcCallback(req.params.id, req, reply));
    // Pre-OIDC Google URLs stay registered as redirect-URI-compatible aliases.
    app.get('/api/auth/google/login', (req, reply) => oidcLogin('google', req, reply));
    app.get('/api/auth/google/callback', (req, reply) => oidcCallback('google', req, reply));
  }

  app.post('/api/logout', async (req, reply) => {
    // Clearing the caller's OWN cookie needs no proof — it harms nobody, and a
    // browser holding an expired or malformed cookie should still be able to tidy
    // up. So this route stays reachable without auth, and always answers 200.
    reply.clearCookie(COOKIE_NAME, { path: '/' });
    // And it ends exactly one session: the one whose token the caller presents.
    // It can end nobody else's, so it is no lockout lever for an anonymous
    // client (the old logout advanced a watermark that revoked every session,
    // and had to be gated for that reason). Ending them all is /api/logout/all.
    const token = sessionToken(req);
    // Its sockets end with it (a terminal, a voice link, the /live stream).
    if (token !== null) onSessionsEnded(sessionStore.revoke(token));
    return { ok: true };
  });

  // "Sign out everywhere": every browser session, the caller's included.
  // Device tokens are not sessions and are untouched (Settings → Devices
  // revokes those). Browser sessions only, so it is not in
  // DEVICE_ALLOWED_ROUTES, and it passes the global Origin hook like every
  // other POST.
  app.post('/api/logout/all', { preHandler: requireAuth }, async (req, reply) => {
    if (req.deviceId) return reply.code(403).send({ error: 'browser session required' });
    reply.clearCookie(COOKIE_NAME, { path: '/' });
    onSessionsEnded(sessionStore.revokeAll());
    return { ok: true };
  });

  app.get('/api/me', { preHandler: requireAuth }, async () => ({ ok: true }));

  // Device enrollment authenticates with the password directly (not a
  // cookie), or with a single-use pairing code minted by an authenticated
  // browser session (Settings → Devices) — the OAuth-mode/passkey-only path.
  // The Android app enrolls once and holds a revocable token thereafter. Same
  // rate-limit bucket as /api/login — this is a password oracle otherwise,
  // and a code-guessing oracle without it.
  app.post('/api/devices/enroll', async (req, reply) => {
    if (!deviceStore) return reply.code(501).send({ error: 'devices not supported' });
    const body = req.body || {};
    const ip = req.ip;
    if (loginLimiter.limited(ip)) return reply.code(429).send({ error: 'too many attempts' });
    if (typeof body.code === 'string' && body.code.length > 0) {
      // Pairing branch: mode-independent, and deliberately NOT gated on
      // passkey-only — the code was minted by an authenticated session, which
      // under an armed passkey-only flag was itself passkey-authenticated.
      if (!devicePairing.take(body.code)) { loginLimiter.fail(ip); return reply.code(401).send({ error: 'invalid or expired code' }); }
    } else {
      // Password branch: password mode only, gated exactly like /api/login
      // (any mode that is not exactly 'password' fails closed).
      if (!passwordLoginEnabled) return reply.code(501).send({ error: 'device enrollment by password is off in OIDC mode; use a pairing code' });
      if (passkeyOnlyArmed(await passkeySnapshot())) return reply.code(403).send({ error: 'passkey required' });
      // Charged before the scrypt await, so in-flight guesses count (rateLimit.js).
      if (!loginLimiter.attempt(ip)) return reply.code(429).send({ error: 'too many attempts' });
      const ok = await verifyPassword(body.password || '', config.passwordHash);
      if (!ok) return reply.code(401).send({ error: 'invalid' });
    }
    loginLimiter.succeed(ip);
    try {
      const { device, token } = await deviceStore.enroll({ name: body.name, fcmToken: body.fcmToken });
      return { ...device, token };
    } catch (e) {
      return reply.code(400).send({ error: e?.message || 'invalid device' });
    }
  });

  // Mint a pairing code for the app. Browser-session only: a device must not
  // be able to mint invites for further devices (revoking it would not revoke
  // what it invited). Inverse of /api/devices/self's Bearer-only gate.
  app.post('/api/devices/pair', { preHandler: requireAuth }, async (req, reply) => {
    if (!deviceStore) return reply.code(501).send({ error: 'devices not supported' });
    if (req.deviceId) return reply.code(403).send({ error: 'browser session required' });
    return devicePairing.mint();
  });

  // The Android app itself, downloadable from Settings → Devices. The release
  // checklist publishes the signed APK to data/app/tmuxifier-console.apk (a
  // build artifact — gitignored with the rest of data/, never committed);
  // until it exists the info route says so and the tab renders no link.
  // Authenticated like every other route — the operator downloads it from a
  // signed-in phone browser, then pairs. Bearer allowed on purpose: a future
  // in-app update check is the same read.
  const apkFile = path.join(config.dataDir ?? 'data', 'app', 'tmuxifier-console.apk');
  app.get('/api/devices/apk/info', { preHandler: requireAuth }, async () => {
    try {
      const st = await fs.promises.stat(apkFile);
      return { available: true, size: st.size, mtime: Math.round(st.mtimeMs) };
    } catch {
      return { available: false };
    }
  });
  // The Firebase CLIENT config for the app's runtime init — per-instance push
  // with no project baked into the APK. The operator points
  // TMUXIFIER_FCM_APP_CONFIG at the google-services.json downloaded from
  // THEIR Firebase project; the app fetches these values after enrolling and
  // registers against that project. Read per request (voiceStore.js
  // precedent: applies without a restart); absent or unparsable reads as
  // {available:false}, never an error. The values are public client
  // identifiers (every Firebase APK ships them openly) — served auth-gated
  // anyway, like everything else.
  app.get('/api/devices/fcm-config', { preHandler: requireAuth }, async () => {
    if (!config.fcmAppConfig) return { available: false };
    try {
      const raw = JSON.parse(await fs.promises.readFile(config.fcmAppConfig, 'utf8'));
      const cfg = extractFcmAppConfig(raw);
      return cfg ? { available: true, ...cfg } : { available: false };
    } catch {
      return { available: false };
    }
  });

  // Server-side APK build (Settings → Devices "Build app"): browser-session
  // only — a device must not be able to spend the host's CPU — and
  // single-flight in the manager (a second start answers 409). GET is the
  // poll the tab watches; both are harmless reads of the same job view.
  app.post('/api/devices/apk/build', { preHandler: requireAuth }, async (req, reply) => {
    if (!apkBuildManager) return reply.code(503).send({ error: 'build unavailable' });
    if (req.deviceId) return reply.code(403).send({ error: 'browser session required' });
    try {
      return { job: await apkBuildManager.start() };
    } catch (e) {
      return reply.code(409).send({ error: e?.message || 'a build is already running' });
    }
  });
  app.get('/api/devices/apk/build', { preHandler: requireAuth }, async () => {
    return { job: apkBuildManager ? apkBuildManager.current() : null };
  });

  app.get('/api/devices/apk', { preHandler: requireAuth }, async (req, reply) => {
    try {
      await fs.promises.access(apkFile);
    } catch {
      return reply.code(404).send({ error: 'no app published' });
    }
    reply.header('content-disposition', 'attachment; filename="tmuxifier-console.apk"');
    reply.type('application/vnd.android.package-archive');
    return reply.send(fs.createReadStream(apkFile));
  });

  app.get('/api/devices', { preHandler: requireAuth }, async (req, reply) => {
    if (!deviceStore) return reply.code(501).send({ error: 'devices not supported' });
    return { devices: await deviceStore.list() };
  });

  // Browser-session only: a (possibly leaked) device token must not be able
  // to revoke the operator's other devices.
  app.delete('/api/devices/:id', { preHandler: requireAuth }, async (req, reply) => {
    if (!deviceStore) return reply.code(501).send({ error: 'devices not supported' });
    if (req.deviceId) return reply.code(403).send({ error: 'browser session required' });
    return deviceStore.remove(String(req.params.id));
  });

  // The device updates its own record (FCM token rotation, notify toggles).
  // Bearer-only: a browser session has no deviceId and gets a 403.
  app.patch('/api/devices/self', { preHandler: requireAuth }, async (req, reply) => {
    if (!deviceStore) return reply.code(501).send({ error: 'devices not supported' });
    if (!req.deviceId) return reply.code(403).send({ error: 'device token required' });
    const body = req.body || {};
    const updated = await deviceStore.updateSelf(req.deviceId, { fcmToken: body.fcmToken, notify: body.notify });
    if (!updated) return reply.code(404).send({ error: 'not found' });
    return updated;
  });

  app.get('/api/boxes', { preHandler: requireAuth }, async (req) => {
    const boxes = await store.listBoxes();
    if (!req.deviceId || !deviceStore?.views) return boxes;
    // A device reads each box on the session it is viewing there.
    const views = await deviceStore.views(req.deviceId);
    return boxes.map((box) => (views[box.id] ? { ...box, sessionName: views[box.id] } : box));
  });
  app.post('/api/boxes', { preHandler: requireAuth }, async (req, reply) => {
    try {
      if (req.deviceId) {
        const { host, proxyJump } = req.body || {};
        // assertBoxSafe stringifies, so ['localhost'] would pass its regex; and
        // only allowlisted text may reach the resolver.
        if (typeof host !== 'string' || (proxyJump != null && typeof proxyJump !== 'string')) {
          return reply.code(400).send({ error: 'host and proxyJump must be strings' });
        }
        assertBoxSafe({ host, proxyJump });
        const refusal = await deviceHostGuard.refusal({ host, proxyJump });
        if (refusal) return reply.code(403).send({ error: refusal });
      }
      const box = await store.addBox(req.body || {});
      return reply.code(201).send(box);
    } catch (e) {
      return reply.code(400).send({ error: e.message });
    }
  });
  app.patch('/api/boxes/:id', { preHandler: requireAuth }, async (req, reply) => {
    try {
      const patch = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      if (req.deviceId) {
        // Android Console uses PATCH /api/boxes/:id solely to repoint
        // sessionName; rewriting SSH host/user/port/proxyJump/startupCommand
        // requires a browser session.
        const keys = Object.keys(patch);
        if (keys.length === 0 || keys.some((k) => k !== 'sessionName')) {
          return reply.code(403).send({ error: 'browser session required' });
        }
        // And that switch is the device's own view, never the box's default:
        // nothing is written to the box, and no browser terminal is dropped.
        // The name is validated, never rewritten. Naming the default clears
        // the view. Only the device's own sizing client is closed, so it does
        // not keep the session it left at phone size until its TTL.
        const box = await store.getBox(req.params.id);
        if (!box) return reply.code(400).send({ error: 'box not found' });
        const name = patch.sessionName;
        if (typeof name !== 'string' || !SESSION_NAME_RE.test(name)) {
          return reply.code(400).send({ error: 'session name must be 1-64 letters, digits, _ or -' });
        }
        if (!deviceStore?.setView) return reply.code(501).send({ error: 'devices not supported' });
        await deviceStore.setView(req.deviceId, box.id, name === box.sessionName ? null : name);
        try { sessions?.closeKey?.(terminalKey(box.id, `app-${req.deviceId}`)); } catch { /* its TTL ends it */ }
        return { ...box, sessionName: name };
      }
      if ('source' in patch || 'proxmox' in patch) {
        return reply.code(400).send({ error: 'proxmox linkage must use the dedicated link route' });
      }
      const before = await store.getBox(req.params.id);
      const updated = await store.updateBox(req.params.id, patch);
      // If anything the ssh argv is built from changed — the target tmux session
      // or any connection field — drop the live PTY (if any) so the browser
      // terminal reconnects with the NEW values instead of silently staying on
      // the ones it opened with (terminal on the old host, dot probing the new).
      // For a session-only change the ControlMaster (keyed by host/user/port) is
      // left alone, so the reattach multiplexes over it with no re-auth; a
      // connection-field change makes the old master irrelevant anyway.
      const connectionFields = ['sessionName', 'host', 'user', 'port', 'proxyJump'];
      // Terminals only: an interactive setup finish on this box is someone
      // part-way through typing an ssh password, and dropping it would abort
      // the run. Every viewer's terminal goes, since they all connect with the
      // fields that just changed.
      if (before && sessions?.closeGroup && connectionFields.some((f) => updated[f] !== before[f])) {
        sessions.closeGroup(req.params.id, 'terminal');
      }
      // A changed address is another machine for agent mail: the hub forgets what it observed of
      // the old one (quiet times, close memories, holds, a close under way), then the forward
      // keeper drops the box's listener (and every connection made through the old machine) on
      // its next sync, so run one now instead of at the next sweep. Not awaited; a failure is the
      // next sweep's to redo.
      if (agentMail && before && ['host', 'user', 'port', 'proxyJump'].some((f) => updated[f] !== before[f])) {
        try { agentMail.hub?.boxReaddressed?.(req.params.id); } catch (e) { log(`[tmuxifier] agent mail: forgetting the old address of a box failed: ${e?.message || e}`); }
        Promise.resolve().then(() => agentMail.kick()).catch((e) => log(`[tmuxifier] agent mail kick failed: ${e?.message || e}`));
      }
      return updated;
    }
    catch (e) { return reply.code(400).send({ error: e.message }); }
  });
  app.delete('/api/boxes/:id', { preHandler: requireAuth }, async (req, reply) => {
    if (lifecycleManager?.hasActiveJob(req.params.id)) {
      return reply.code(409).send({ error: 'box has an active lifecycle job' });
    }
    try { setupManager?.cancelForBox(req.params.id); } catch {}
    if (removeBox) return removeBox(req.params.id);
    await store.removeBox(req.params.id);
    return { ok: true };
  });
  // Create a tmux session on the box, detached, without switching the box to
  // it. Runs the same ensure-session remote the setup job and (via -A) the
  // attach path use, carrying the box's startupCommand — so a session created
  // here is indistinguishable from one an attach would have created. The name
  // is validated against sanitizeSession's own charset rather than silently
  // rewritten: an explicit create must not rename behind the user's back.
  app.post('/api/boxes/:id/sessions', { preHandler: requireAuth }, async (req, reply) => {
    const box = await store.getBox(req.params.id);
    if (!box) return reply.code(404).send({ error: 'box not found' });
    // Same gate as /term and the pane sizing viewer: a session created while
    // the setup job runs holds an environment predating the seeded credentials
    // and installed tools — and one matching the configured name would turn
    // setup's own ensureSession-last phase into a has-session no-op, leaving
    // the box's primary session pre-seed forever.
    if (setupManager?.currentForBox(box.id)?.status === 'running') {
      return reply.code(409).send({ error: 'box setup is still running' });
    }
    const name = (req.body || {}).name;
    if (typeof name !== 'string' || !SESSION_NAME_RE.test(name)) {
      return reply.code(400).send({ error: 'session name must be 1-64 letters, digits, _ or -' });
    }
    if (!boxActions?.execCommand) return reply.code(503).send({ error: 'session creation unavailable' });
    const res = await boxActions.execCommand(box, buildEnsureSessionRemote(name, box.startupCommand), { timeoutMs: 20000 });
    if (!res || res.code !== 0) {
      return reply.code(502).send({ error: String(res?.stderr || '').trim() || 'failed to create session' });
    }
    return { ok: true, name };
  });
  // Switch the box's ACTIVE WINDOW inside its tmux session. Unlike a session
  // switch — PATCH sessionName, which drops every viewer's PTY so they reattach
  // — this needs no reattach at all: in tmux the current window is *session*
  // state, so every client attached to that session follows the moment
  // select-window returns. Nothing is persisted; boxes.json still stores only
  // the session name, deliberately, because a stored window would fight
  // prefix-n on the next reconnect.
  //
  // An optional `paneId` also focuses that pane of the window (buildSelectPaneRemote):
  // how a click on an agent in the switcher or the dashboard takes the operator to the
  // pane itself, not just to its window. Without it this is the window-only select.
  app.post('/api/boxes/:id/window', { preHandler: requireAuth }, async (req, reply) => {
    const box = await store.getBox(req.params.id);
    if (!box) return reply.code(404).send({ error: 'box not found' });
    // Same gate as /term, the sizing viewer and the session-create route: a box
    // mid-setup has no environment worth steering into.
    if (setupManager?.currentForBox(box.id)?.status === 'running') {
      return reply.code(409).send({ error: 'box setup is still running' });
    }
    const { session, windowId, paneId } = req.body || {};
    // Every id is re-validated here before it reaches a tmux target —
    // the chokepoint discipline iconCatalog.js and voiceCatalog.js apply to
    // their own allowlists — even though the client read them straight out of a
    // status snapshot.
    if (typeof windowId !== 'string' || !WINDOW_ID_RE.test(windowId)) {
      return reply.code(400).send({ error: 'window id must look like @7' });
    }
    // Required, with no bare-id fallback. A window id is unique per window
    // OBJECT, not per session: a grouped session (`new-session -t web -s
    // webclone`) shares those objects, so `select-window -t '@7'` picks whichever
    // of the sharing sessions tmux resolves first and exits 0 either way. Acting
    // on a target we cannot pin is exactly what this codebase refuses to do
    // elsewhere, so an absent session is a 400 rather than a guess.
    if (typeof session !== 'string' || !SESSION_NAME_RE.test(session)) {
      return reply.code(400).send({ error: 'session name is required and must be letters, digits, _ or -' });
    }
    // Absent is the window-only select; anything else must be a pane id. A present
    // but invalid value (null, a number, '12') is a 400, never read as absent.
    if (paneId !== undefined && (typeof paneId !== 'string' || !PANE_ID_RE.test(paneId))) {
      return reply.code(400).send({ error: 'pane id must look like %12' });
    }
    if (!boxActions?.execCommand) return reply.code(503).send({ error: 'window switching unavailable' });
    const remote = paneId === undefined
      ? buildSelectWindowRemote(session, windowId)
      : buildSelectPaneRemote(session, windowId, paneId);
    const res = await boxActions.execCommand(box, remote, { timeoutMs: 15000 });
    // A window that vanished between the poll and the click lands here, as does
    // a session/window pair that does not go together (verified on tmux 3.5a:
    // `-t '=web:@3'` where @3 belongs to another session exits 1 with "can't
    // find window"), and with a paneId a pane that closed or moved to another
    // window (exit 1, "can't find pane"; nothing was focused, the pane script
    // resolves the whole target first). The next status poll rebuilds the
    // dropdown without it.
    if (!res || res.code !== 0) {
      return reply.code(502).send({
        error: String(res?.stderr || '').trim() || (paneId === undefined ? 'failed to select window' : 'failed to select pane'),
      });
    }
    // Two refreshes, because two things read what a select changed.
    //
    // probeOne re-probes this one box so the client's next /api/status is
    // authoritative about which window is now active. /api/status serves
    // statusPoller's cached snapshot, which only moves on the poll interval (30s by
    // default), so without it the client repaints from a snapshot whose `active`
    // flag still names the PREVIOUS window and the dropdown visibly snaps back for
    // up to a full interval. But probeOne moves the snapshot only.
    //
    // refreshAgents is the light probe that also records the box's agents into the
    // health history (history.recordAgents), and that series is where the browser
    // reads per-pane agent state, `visible` and `focused` included. Without it the
    // series keeps naming the window just left until the box watch stream nudges a
    // light probe or the next sweep (always the sweep with the watch off), and the
    // pane jumped to is not acknowledged for that long. It runs after probeOne,
    // never beside it: a read is applied only if it started after the previously
    // applied one (statusPoller.js, the ordering rule), and one that starts after
    // probeOne has settled qualifies against probeOne's read, asking again if a
    // sweep lands while it is out. This route does not publish to liveHub:
    // the history's own change listener nudges the open tabs when the agents map
    // changes.
    //
    // Best-effort in every direction: a deployment with no poller wired (tests), a
    // poller without refreshAgents, a refresh that resolves false or throws must
    // never turn a switch that already succeeded on the box into an error
    // response. Neither runs after a failed select.
    try { await statusPoller?.probeOne?.(box.id); } catch { /* the next sweep will catch up */ }
    try { await statusPoller?.refreshAgents?.(box.id); } catch { /* the next sweep will catch up */ }
    return paneId === undefined ? { ok: true, windowId } : { ok: true, windowId, paneId };
  });
  // The mic button's press-time verdict (spec 2026-09-04): 'claude' links the
  // browser mic to the box, anything else dictates. Same classifier as
  // dictation's own injection, same 409 gate as /term. __local__ classifies
  // the host's own session.
  app.post('/api/boxes/:id/pane-kind', { preHandler: requireAuth }, async (req, reply) => {
    const id = String(req.params.id);
    const box = id === '__local__' ? null : await store.getBox(id);
    if (id !== '__local__' && !box) return reply.code(404).send({ error: 'box not found' });
    if (box && setupManager?.currentForBox(box.id)?.status === 'running') {
      return reply.code(409).send({ error: 'box setup is still running' });
    }
    const requested = (req.body || {}).session;
    const session = requested === undefined ? (box ? box.sessionName : localSession) : requested;
    if (typeof session !== 'string' || !SESSION_NAME_RE.test(session)) {
      return reply.code(400).send({ error: 'session name must be letters, digits, _ or -' });
    }
    const res = box
      ? (boxActions?.paneKind ? await boxActions.paneKind(box, session) : { ok: false, error: 'pane kind unavailable' })
      : await paneKindLocal(session);
    if (!res.ok) return reply.code(502).send({ error: res.error });
    return { kind: res.kind };
  });
  // Kill a tmux SESSION, or one WINDOW inside it, on the box. One route rather
  // than two so the "always session-qualified" rule lives at a single
  // chokepoint: `session` is required in both forms, because a window id is
  // unique per window OBJECT and a grouped session shares those objects, so a
  // bare '@7' names two windows and tmux resolves whichever it finds first.
  //
  // Killing the session the pane is attached to is allowed, deliberately and
  // under one uniform rule: the PTY drops and the pane reconnects. A session
  // the terminal owns (the box's own, or a duplicate pane's `<configured>-N`)
  // is then recreated empty by the attach path's `new-session -A`, the same
  // outcome as the header's Reconnect cap. Any other session (a worker's, the
  // operator's own) stays gone: that reconnect is attach-only, ends with
  // TERM_NO_SESSION_CODE, and the pane goes back to the box's own session.
  app.post('/api/boxes/:id/kill', { preHandler: requireAuth }, async (req, reply) => {
    const box = await store.getBox(req.params.id);
    if (!box) return reply.code(404).send({ error: 'box not found' });
    // Same gate as /term, the sizing viewer, and the session-create and
    // window-select routes: a box mid-setup has no environment worth steering,
    // and killing the session setup's own ensureSession-last phase is about to
    // create leaves the box in a state nothing recovers.
    if (setupManager?.currentForBox(box.id)?.status === 'running') {
      return reply.code(409).send({ error: 'box setup is still running' });
    }
    const { session, windowId } = req.body || {};
    if (typeof session !== 'string' || !SESSION_NAME_RE.test(session)) {
      return reply.code(400).send({ error: 'session name is required and must be letters, digits, _ or -' });
    }
    const killWindow = windowId !== undefined && windowId !== null;
    if (killWindow && (typeof windowId !== 'string' || !WINDOW_ID_RE.test(windowId))) {
      return reply.code(400).send({ error: 'window id must look like @7' });
    }
    if (!boxActions?.execCommand) return reply.code(503).send({ error: 'kill unavailable' });
    const remote = killWindow ? buildKillWindowRemote(session, windowId) : buildKillSessionRemote(session);
    const res = await boxActions.execCommand(box, remote, { timeoutMs: 15000 });
    // A session or window that vanished between the poll and the click lands
    // here, as does a session/window pair that does not go together.
    if (!res || res.code !== 0) {
      return reply.code(502).send({ error: String(res?.stderr || '').trim() || 'failed to kill' });
    }
    // Re-probe so the client's next /api/status no longer lists what was just
    // killed, then refresh the agent history so the agent rows (read from the
    // health series) drop the killed panes now rather than at the next sweep: a
    // lingering row is a click that answers 502. Both best-effort in every
    // direction, in this order, and never after a failed kill — see the window
    // route above.
    try { await statusPoller?.probeOne?.(box.id); } catch { /* the next sweep will catch up */ }
    try { await statusPoller?.refreshAgents?.(box.id); } catch { /* the next sweep will catch up */ }
    return { ok: true };
  });
  // Re-probe ONE box now and hand back its fresh status entry. GET /api/status
  // serves statusPoller's cached snapshot, which only moves on the poll
  // interval (30s), and the tab re-reads that snapshot on its own 30s interval
  // — so a window created on the box with `prefix-c` could take a full minute
  // to appear in the pane header's dropdown, which is exactly the moment the
  // operator is looking at it. The client calls this as the dropdown is being
  // reached for, so the list it opens with is current.
  //
  // Deliberately NOT gated by a running setup job, unlike /term, the sizing
  // viewer, the session-create route and the window-select route: those all
  // steer or hatch something on the box, while this only reads what the poller
  // is already reading on every sweep. Nor is it a fan-out risk — status.js
  // coalesces concurrent probes of the same box, so a user worrying a dropdown
  // open and shut collapses into one SSH round trip at a time.
  app.post('/api/boxes/:id/probe', { preHandler: requireAuth }, async (req, reply) => {
    const box = await store.getBox(req.params.id);
    if (!box) return reply.code(404).send({ error: 'box not found' });
    if (!statusPoller?.probeOne) return reply.code(503).send({ error: 'status polling unavailable' });
    // A failed probe is a stale dropdown, never a broken one: the client keeps
    // the snapshot it already has. Say so plainly rather than answering with an
    // empty entry, which the client would paint over a perfectly good one.
    let entry = null;
    try { entry = await statusPoller.probeOne(box.id); } catch { entry = null; }
    if (!entry) return reply.code(502).send({ error: 'probe failed' });
    // Keyed by box id, the shape GET /api/status already answers in, so the
    // client merges this into its snapshot with one spread.
    return { [box.id]: entry };
  });
  app.post('/api/boxes/:id/reconnect', { preHandler: requireAuth }, async (req, reply) => {
    const box = await store.getBox(req.params.id);
    if (!box) return reply.code(404).send({ error: 'box not found' });
    // Shut the SSH ControlMaster down first (while it's still alive, `-O exit`
    // can remove its socket). Killing the PTY first would SIGKILL the master and
    // leave a stale socket, which disables multiplexing on the next connect — so
    // a password box would re-login fine in the terminal yet stay red forever.
    if (boxActions?.exitMaster) {
      try { await boxActions.exitMaster(box); } catch {}
    }
    // Every viewer's terminal plus any provision PTY — one call, because a box
    // no longer has a fixed set of session keys to enumerate.
    if (sessions?.closeGroup) sessions.closeGroup(box.id);
    if (boxActions?.killSession) {
      try { void Promise.resolve(boxActions.killSession(box)).catch(() => {}); } catch {}
    }
    if (statusChecker?.resetBackoff) statusChecker.resetBackoff(box.id);
    return { ok: true };
  });
  // Explicit user consent replaces lifecycle proof: this is the only path that
  // removes a known_hosts entry for a machine Tmuxifier didn't create or
  // destroy. See docs/superpowers/specs/2026-07-18-stale-hostkey-handling-design.md.
  app.post('/api/boxes/:id/forget-hostkey', { preHandler: requireAuth }, async (req, reply) => {
    const box = await store.getBox(req.params.id);
    if (!box) return reply.code(404).send({ error: 'box not found' });
    if (knownHosts?.forget) {
      try { await knownHosts.forget(box.host, box.port); } catch {}
    }
    // Drop the ControlMaster so the next connect performs a fresh key exchange,
    // and clear probe backoff so the dot recovers promptly.
    if (boxActions?.exitMaster) {
      try { await boxActions.exitMaster(box); } catch {}
    }
    if (statusChecker?.resetBackoff) statusChecker.resetBackoff(box.id);
    return { ok: true };
  });
  // Seeds subscription credentials for the AI CLIs onto the box (opt-in
  // checkbox in the provision flows). Response is redacted to target/ok/skip —
  // secret material never appears in any API body.
  app.post('/api/boxes/:id/seed-ai-auth', { preHandler: requireAuth }, async (req, reply) => {
    const box = await store.getBox(req.params.id);
    if (!box) return reply.code(404).send({ error: 'box not found' });
    if (!aiAuthSeeder?.seed) return reply.code(503).send({ error: 'seeding unavailable' });
    let results;
    try {
      results = await aiAuthSeeder.seed(box);
    } catch {
      // Last line of defense for this API surface: a rejection must never
      // echo its message (it could carry secret-adjacent material) into the
      // response body.
      return reply.code(500).send({ error: 'seeding failed' });
    }
    return { results };
  });

  // The phone's split-pane zoom (phoneZoom.js): which sized viewers zoomed what,
  // and the sized-viewer entries whose exit already carries the restore.
  const phoneZoom = createPhoneZoom({
    zoom: async (box, session, windowId, pane) => (await boxActions.zoomPane?.(box, session, windowId, pane))?.ok === true,
    unzoom: async (box, session, windowId) => (await boxActions.unzoomWindow?.(box, session, windowId))?.ok === true,
  });
  const zoomWatched = new WeakSet();

  // App-facing pane snapshot: read-only, bounded scrollback, agent state from
  // the health series so the client needs no second request. Every answer says
  // which pane it captured (`pane`) and that pane's marker timestamp
  // (`agentTs`), so a client that only ever sees a capture can show and
  // acknowledge that pane's state.
  app.get('/api/boxes/:id/pane', { preHandler: requireAuth }, async (req, reply) => {
    const box = await store.getBox(req.params.id);
    if (!box) return reply.code(404).send({ error: 'not found' });
    // `session` was the browser preview's parameter before previews named a
    // pane. A stale tab or an old script still sending it must fail loudly, not
    // silently read the configured session's screen. A device token gets the
    // 403 it always got for it, before anything is validated. (Neither the app,
    // released or current, nor the MCP server sends it.)
    if (req.query?.session !== undefined) {
      if (req.deviceId) return reply.code(403).send({ error: 'browser session required' });
      return reply.code(400).send({ error: 'the session parameter is gone: name a pane with pane=%N' });
    }
    const lines = req.query?.lines != null ? Number(req.query.lines) : 200;
    // Read once, before the capture, on both branches: the answer's `agentTs` is
    // what a client posts to say "seen", and a marker newer than the screen it
    // arrives with must never be acknowledged along with it.
    const latest = history ? (history.getSeries(box.id).at(-1) || null) : null;
    // Browser-only `pane`: the agent switcher previews any agent pane's screen.
    // The pane id is validated, never rewritten; its session and window come from
    // the server's own latest sample (a client names a pane, never a tmux target)
    // and pass the capture builder's validation again. A device token (app, MCP)
    // keeps today's box.sessionName-only contract. Read-only, so ungated by setup
    // jobs, and it never sizes a viewer (the preview must not resize anyone's tmux).
    const wanted = req.query?.pane;
    if (wanted !== undefined) {
      if (req.deviceId) return reply.code(403).send({ error: 'browser session required' });
      const found = agentPaneOf(latest, wanted);
      if (!found.entry) return reply.code(found.status).send({ error: found.error });
      const { entry } = found;
      // Previews share an in-flight capture; the device read below never does.
      const picked = await boxActions.paneSnapshot(box, entry.session, {
        lines, shared: true, windowId: entry.windowId, paneId: wanted,
      });
      if (!picked.ok) return reply.code(502).send({ error: picked.error });
      // The target named its pane exactly, so the answer does too.
      return { ...picked, ...agentFieldsOf(entry), pane: wanted, sessionName: entry.session };
    }
    // Viewer geometry: the app asks for a phone-shaped window by keeping an
    // invisible tmux client attached at cols×rows (sessions.ensureSizedViewer)
    // — the same mechanism that lets a narrowed browser reflow the session.
    // Strictly best-effort AFTER a good capture: a working snapshot proves the
    // ControlMaster is up, so the attach can't fall into interactive auth (the
    // one window where a spawned ssh would garble a live login). Gated like
    // /term while a setup job runs, so no client can hatch the session early.
    const cols = Number(req.query?.cols), rows = Number(req.query?.rows);
    const viewerId = req.deviceId || req.query?.client;
    const sized = Number.isInteger(cols) && cols >= 20 && cols <= 400
      && Number.isInteger(rows) && rows >= 5 && rows <= 300
      && !!viewerId && setupManager?.currentForBox(box.id)?.status !== 'running';
    // A sized capture also reads its window's zoom state (one more line from the
    // same ssh run), and the mark is taken before it starts: phoneZoom.js orders
    // what a capture saw against the zoom it may itself have asked for.
    let zoomMark = sized ? phoneZoom.mark() : 0;
    // A device reads the session it is viewing (its own view, else the default).
    const view = await deviceViewOf(req, box);
    let session = view || box.sessionName;
    const captureOpts = sized ? { lines, windowState: true } : { lines };
    let snap = await boxActions.paneSnapshot(box, session, captureOpts);
    // The session a device was viewing has ended (a worker finished): the view
    // goes and this same read answers with the box's default, as a browser pane
    // goes back to it. Only on a failed capture AND a status read that saw the
    // box up without that session, so a hiccup never moves anyone.
    if (!snap.ok && view && sessionEnded(box.id, view)) {
      try { await deviceStore.setView(req.deviceId, box.id, null); } catch { /* cleared on the next read */ }
      session = box.sessionName;
      zoomMark = sized ? phoneZoom.mark() : 0;
      snap = await boxActions.paneSnapshot(box, session, captureOpts);
    }
    if (!snap.ok) return reply.code(502).send({ error: snap.error });
    const { windowState, ...shown } = snap;
    if (sized) {
      let viewer = null;
      try {
        viewer = sessions.ensureSizedViewer({
          box, session, clientId: viewerId, cols, rows, attachOnly: !terminalOwnsSession(box.sessionName, session),
        });
      } catch {}
      // A split pane gets only its share of a phone-sized window, so while this
      // viewer looks the pane in front is zoomed, and the zoom is undone when the
      // viewer's client exits (its TTL, a session switch, the box closing). Only
      // behind a viewer that really exists, so there is always an exit to hang
      // the restore on. Fired, never awaited: the capture must not wait on it.
      if (viewer && typeof viewer === 'object') {
        const zoomKey = `${box.id}\n${viewerId}`;
        if (!zoomWatched.has(viewer)) {
          zoomWatched.add(viewer);
          try { sessions.onExit(viewer, () => { void phoneZoom.gone(zoomKey); }); } catch {}
        }
        void phoneZoom.note(zoomKey, box, session,
          windowState && shown.pane ? { ...windowState, pane: shown.pane } : null, zoomMark);
      }
    }
    // The session's active pane moves, so the state is that of the pane the
    // capture says it read; a tmux too old to say reads as no state.
    return { ...shown, ...agentFieldsOf(agentEntryOf(latest, shown.pane)), sessionName: session };
  });

  app.post('/api/boxes/:id/keys', { preHandler: requireAuth }, async (req, reply) => {
    const box = await store.getBox(req.params.id);
    if (!box) return reply.code(404).send({ error: 'not found' });
    const { text, key, wheel } = req.body || {};
    const hasText = typeof text === 'string' && text.length > 0;
    const hasKey = typeof key === 'string' && key.length > 0;
    const hasWheel = typeof wheel === 'string' && wheel.length > 0;
    if ((hasText ? 1 : 0) + (hasKey ? 1 : 0) + (hasWheel ? 1 : 0) !== 1) {
      return reply.code(400).send({ error: 'exactly one of text, key or wheel' });
    }
    // Keys go where the sender is looking: a device's own view, else the box's
    // default. A view whose session has ended fails here; only the pane read
    // moves a device back to the default, so nothing is typed into a screen
    // the sender has not been shown.
    const session = (await deviceViewOf(req, box)) || box.sessionName;
    if (hasWheel) {
      // Wheel = scroll a mouse-aware TUI's own viewport (a Claude transcript);
      // the box-side script refuses panes without mouse tracking → 409.
      if (wheel !== 'up' && wheel !== 'down') return reply.code(400).send({ error: 'unknown wheel direction' });
      const steps = req.body.steps == null ? 3 : req.body.steps;
      if (!Number.isInteger(steps) || steps < 1 || steps > 25) return reply.code(400).send({ error: 'steps out of range' });
      const res = await boxActions.sendWheel(box, session, wheel, { steps });
      if (!res.ok) return reply.code(res.noMouse ? 409 : 502).send({ error: res.error });
      return { ok: true };
    }
    if (hasText && text.length > 65536) return reply.code(400).send({ error: 'text too long' });
    if (hasKey && !NAMED_KEYS.has(key)) return reply.code(400).send({ error: 'unknown key' });
    const payload = hasKey ? { key } : { text: sanitizeSendText(text) };
    if (payload.text === '') return { ok: true, skipped: 'empty' }; // sanitizer ate it all
    const res = await boxActions.sendKeys(box, session, payload);
    if (!res.ok) return reply.code(502).send({ error: res.error });
    return { ok: true };
  });

  // Host-side AI-auth readiness for the provision forms: is there anything to
  // seed? Reasons are the seeder's fixed skip strings — never secret material,
  // and a rejection must never echo its message into the body.
  app.get('/api/ai-auth/status', { preHandler: requireAuth }, async (req, reply) => {
    if (!aiAuthSeeder?.status) return reply.code(503).send({ error: 'seeding unavailable' });
    try {
      return await aiAuthSeeder.status();
    } catch {
      return reply.code(500).send({ error: 'status failed' });
    }
  });

  app.get('/api/export', { preHandler: requireAuth }, async (req, reply) => {
    const payload = await store.exportBoxes();
    const stamp = payload.exportedAt.slice(0, 10);
    reply.header('content-disposition', `attachment; filename="tmuxifier-boxes-${stamp}.json"`);
    reply.type('application/json');
    return JSON.stringify(payload, null, 2);
  });
  app.post('/api/import', { preHandler: requireAuth }, async (req, reply) => {
    try {
      return await store.importBoxes(req.body);
    } catch (e) {
      return reply.code(400).send({ error: e.message });
    }
  });

  // --- Standby dashboard services (tiles + cached liveness snapshot) ---

  // One sender for all three icon reads. Cache-Control is `no-cache`, which is
  // revalidate-every-load rather than don't-cache: the URL is stable while its
  // content is not — an icon changes under it when a favicon is refreshed or
  // the catalog is fetched — so a max-age would strand a stale logo for its
  // duration. Paired with the ETag, revalidation costs a 304.
  function sendIcon(req, reply, hit) {
    if (!hit) { reply.code(404); return { error: 'no icon' }; }
    reply.header('Cache-Control', 'private, no-cache');
    reply.header('ETag', hit.etag);
    if (req.headers['if-none-match'] === hit.etag) { reply.code(304); return null; }
    reply.type(hit.contentType);
    return hit.bytes;
  }

  // Scrape only when the catalog misses. A UniFi service already has a real
  // logo, and scraping the controller for a favicon nothing will render is
  // pure waste. Fire-and-forget with a swallowed rejection: the save has
  // already succeeded and an icon is not worth failing it over.
  function maybeScrapeIcon(svc) {
    void (async () => {
      if (await iconStore.resolve(svc)) return;
      await iconStore.refreshFavicon(svc);
    })().catch(() => {});
  }

  app.get('/api/icons', { preHandler: requireAuth }, async () => ({ slugs: await iconStore.listCatalog() }));
  app.get('/api/icons/:slug', { preHandler: requireAuth }, async (req, reply) =>
    sendIcon(req, reply, await iconStore.readCatalogIcon(req.params.slug)));

  app.get('/api/services', { preHandler: requireAuth }, async () => servicesStore.listServices());
  app.post('/api/services', { preHandler: requireAuth }, async (req, reply) => {
    try {
      const svc = await servicesStore.addService(req.body || {});
      maybeScrapeIcon(svc);
      return svc;
    } catch (e) { reply.code(400); return { error: e.message }; }
  });
  app.patch('/api/services/:id', { preHandler: requireAuth }, async (req, reply) => {
    try {
      const svc = await servicesStore.updateService(req.params.id, req.body || {});
      maybeScrapeIcon(svc);
      return svc;
    } catch (e) { reply.code(/not found/.test(e.message) ? 404 : 400); return { error: e.message }; }
  });
  app.delete('/api/services/:id', { preHandler: requireAuth }, async (req) => {
    await servicesStore.removeService(req.params.id);
    await iconStore.forget(req.params.id);
    return { ok: true };
  });
  app.get('/api/services/:id/icon', { preHandler: requireAuth }, async (req, reply) => {
    const svc = await servicesStore.getService(req.params.id);
    if (!svc) { reply.code(404); return { error: 'not found' }; }
    return sendIcon(req, reply, await iconStore.resolve(svc));
  });
  app.post('/api/services/:id/icon/refresh', { preHandler: requireAuth }, async (req, reply) => {
    const svc = await servicesStore.getService(req.params.id);
    if (!svc) { reply.code(404); return { error: 'not found' }; }
    return iconStore.refreshFavicon(svc);
  });
  // Served purely from the sweep cache — a dashboard poll never triggers checks.
  app.get('/api/services/status', { preHandler: requireAuth }, async () => serviceChecker.getSnapshot());

  // Save-and-pray is a poor way to discover that Pi-hole v6 wants an *app*
  // password rather than the web login password, so the form can probe first.
  // The probe revokes its own session — v6 caps concurrent sessions.
  app.post('/api/services/pihole/test', { preHandler: requireAuth }, async (req) => {
    const { url, password, insecure, id } = req.body || {};
    const base = typeof url === 'string' ? url.trim() : '';
    try {
      const u = new URL(base);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('must be http(s)');
    } catch {
      return { ok: false, error: 'enter a valid http(s) URL for the Pi-hole' };
    }
    // A blank password on an existing service means "use the one already stored",
    // so Test works while editing without retyping the secret.
    let secret = typeof password === 'string' ? password : '';
    if (!secret && id) secret = (await servicesStore.getServiceSecret(id)) || '';
    const client = makePiholeClient({ baseUrl: base, password: secret, insecure: insecure === true });
    try {
      const res = await client.fetchVersion();
      return res.ok ? { ok: true, version: res.version } : { ok: false, error: res.error };
    } finally {
      await client.close();
    }
  });

  // Same rationale as the Pi-hole probe: save-and-pray is a poor way to discover
  // that the key belongs to a different account or lacks READONLY_ADMIN. The
  // probe logs out, so it never leaves a session behind.
  app.post('/api/services/truenas/test', { preHandler: requireAuth }, async (req) => {
    const { url, username, apiKey, insecure, id } = req.body || {};
    const base = typeof url === 'string' ? url.trim() : '';
    let u;
    try { u = new URL(base); } catch { return { ok: false, error: 'enter a valid https URL for the TrueNAS' }; }
    // Refused, not merely discouraged: TrueNAS permanently revokes any API key
    // presented over plain HTTP, so probing over http would destroy the key.
    if (u.protocol === 'http:') {
      return { ok: false, error: 'TrueNAS must be reached over https — it permanently revokes any API key sent over plain HTTP' };
    }
    if (u.protocol !== 'https:') return { ok: false, error: 'enter a valid https URL for the TrueNAS' };
    const user = typeof username === 'string' ? username.trim() : '';
    if (!user) return { ok: false, error: 'enter the username the API key belongs to' };
    // A blank key on an existing service means "use the one already stored", so
    // Test works while editing without retyping the secret.
    let key = typeof apiKey === 'string' ? apiKey : '';
    if (!key && id) key = (await servicesStore.getServiceSecret(id)) || '';
    const client = makeTruenasClient({ baseUrl: base, username: user, apiKey: key, insecure: insecure === true });
    try {
      const res = await client.fetchVersion();
      return res.ok ? { ok: true, version: res.version, hostname: res.hostname } : { ok: false, error: res.error };
    } finally {
      await client.close();
    }
  });

  // Same rationale as the Pi-hole and TrueNAS probes: save-and-pray is a poor
  // way to discover the key is wrong. This one also hands back the site list and
  // the served certificate fingerprint, which is how pin mode gets armed.
  app.post('/api/services/unifi/test', { preHandler: requireAuth }, async (req) => {
    const { url, apiKey, site, tls, fingerprint, id } = req.body || {};
    const value = typeof url === 'string' ? url.trim() : '';
    let u;
    try { u = new URL(value); } catch { return { ok: false, error: 'enter a valid https URL for the controller' }; }
    // The API key inherits its admin account's role, so it is never sent over a
    // cleartext connection — refused here as well as in the store's validation.
    if (u.protocol !== 'https:') {
      return { ok: false, error: 'the controller must be reached over https — a UniFi API key can write to your network' };
    }
    // A blank key on an existing service means "use the one already stored", so
    // Test works while editing without retyping the secret.
    let key = typeof apiKey === 'string' ? apiKey : '';
    if (!key && id) key = (await servicesStore.getServiceSecret(id)) || '';
    const client = makeUnifiClient({
      baseUrl: value,
      apiKey: key,
      site: typeof site === 'string' ? site.trim() : '',
      tls: tls === 'pin' || tls === 'insecure' ? tls : 'verify',
      fingerprint: typeof fingerprint === 'string' ? fingerprint : '',
    });
    const res = await client.probe();
    return res.ok
      ? { ok: true, sites: res.sites, fingerprint256: res.fingerprint256 ?? null }
      : { ok: false, error: res.error, ...(res.fingerprint256 ? { fingerprint256: res.fingerprint256 } : {}) };
  });

  // Same rationale as the other probes: save-and-pray is a poor way to discover
  // the key is wrong. This one also reports which permissions the key is
  // missing, so a deliberately least-privilege key can be fixed before saving
  // rather than producing a card full of dashes afterwards.
  app.post('/api/services/immich/test', { preHandler: requireAuth }, async (req) => {
    const { url, apiKey, insecure, id } = req.body || {};
    const value = typeof url === 'string' ? url.trim() : '';
    try {
      const u = new URL(value);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('must be http(s)');
    } catch {
      return { ok: false, error: 'enter a valid http(s) URL for the Immich server' };
    }
    // A blank key on an existing service means "use the one already stored", so
    // Test works while editing without retyping the secret.
    let key = typeof apiKey === 'string' ? apiKey : '';
    if (!key && id) key = (await servicesStore.getServiceSecret(id)) || '';
    const client = makeImmichClient({ baseUrl: value, apiKey: key, insecure: insecure === true });
    const res = await client.probe();
    return res.ok ? { ok: true, version: res.version, denied: res.denied } : { ok: false, error: res.error };
  });

  app.post('/api/fleet/jobs', { preHandler: requireAuth }, async (req, reply) => {
    const { boxIds, command, scriptName } = req.body || {};
    if (typeof command !== 'string' || !command.trim()) return reply.code(400).send({ error: 'command is required' });
    if (command.length > 65536) return reply.code(400).send({ error: 'command too long' });
    if (!Array.isArray(boxIds) || boxIds.length === 0) return reply.code(400).send({ error: 'select at least one box' });
    try {
      const job = await fleetManager.createJob({ boxIds, command, scriptName });
      return reply.code(201).send(job);
    } catch (e) {
      return reply.code(400).send({ error: e.message });
    }
  });
  app.get('/api/fleet/jobs', { preHandler: requireAuth }, async () => fleetManager.listJobs());
  app.get('/api/fleet/jobs/:id', { preHandler: requireAuth }, async (req, reply) => {
    const job = fleetManager.getJob(req.params.id);
    if (!job) return reply.code(404).send({ error: 'job not found' });
    return job;
  });
  app.post('/api/fleet/jobs/:id/cancel', { preHandler: requireAuth }, async (req, reply) => {
    const job = fleetManager.cancelJob(req.params.id);
    if (!job) return reply.code(404).send({ error: 'job not found' });
    return job;
  });

  // --- Fleet Command saved scripts ---
  app.get('/api/fleet/scripts', { preHandler: requireAuth }, async () => fleetScriptsStore.listScripts());
  app.post('/api/fleet/scripts', { preHandler: requireAuth }, async (req, reply) => {
    try {
      return reply.code(201).send(await fleetScriptsStore.addScript(req.body || {}));
    } catch (e) {
      return reply.code(400).send({ error: e.message });
    }
  });
  app.patch('/api/fleet/scripts/:id', { preHandler: requireAuth }, async (req, reply) => {
    try {
      return await fleetScriptsStore.updateScript(req.params.id, req.body || {});
    } catch (e) {
      // The store is the validation authority; only "gone" becomes a 404.
      return reply.code(e.message === 'script not found' ? 404 : 400).send({ error: e.message });
    }
  });
  app.delete('/api/fleet/scripts/:id', { preHandler: requireAuth }, async (req) => {
    await fleetScriptsStore.removeScript(req.params.id);
    return { ok: true };
  });

  // --- Saved stage layouts (layoutStore.js, layoutActions.js) ---
  // A named snapshot of the browser's stage, and the one-click create that brings back a missing
  // session, window or set of splits of one pane. Browser session only: absent from
  // DEVICE_ALLOWED_ROUTES and from the MCP server's ROUTES. A save or a new stage takes the tree
  // and each pane's box and session from the body (normalizeStage); the window and the splits come
  // only from the read `capture` makes, never from the body. Every refusal that needs no box (the
  // name, the cap, the tree) comes before that read. The stored record and what `capture` returns
  // both hold tmux's arrangement string, so neither is ever sent: every layout in an answer is
  // `publicLayout` of what the store returned, and `unread` is the only part of a capture that
  // goes out. A create request carries ids (the layout, the slot), `what` (a lookup key) and
  // `stamp` (the layout's `updatedAt` as the browser read it, only compared with the record);
  // `layoutActions.create` decides its status and body. Both dependencies or neither: without them
  // every route answers 503, after the login check. Pinned by test/layoutRoutes.test.js.
  const layoutsOff = (reply) => reply.code(503).send({ error: 'layouts unavailable' });
  const layoutFailed = (reply, e) => reply.code(e.status || 400).send({ error: e.message });

  app.get('/api/layouts', { preHandler: requireAuth }, async (req, reply) => {
    if (!layoutStore || !layoutActions) return layoutsOff(reply);
    try {
      return (await layoutStore.listLayouts()).map((record) => publicLayout(record));
    } catch (e) {
      return layoutFailed(reply, e);
    }
  });
  app.post('/api/layouts', { preHandler: requireAuth }, async (req, reply) => {
    if (!layoutStore || !layoutActions) return layoutsOff(reply);
    const body = req.body || {};
    try {
      const name = await layoutStore.precheck({ name: body.name, adding: true });
      const stage = normalizeStage(body);
      const { panes, unread } = await layoutActions.capture(stage.panes);
      const record = await layoutStore.addLayout({ name, root: stage.root, focused: stage.focused, panes });
      return reply.code(201).send({ layout: publicLayout(record), unread });
    } catch (e) {
      return layoutFailed(reply, e);
    }
  });
  app.patch('/api/layouts/:id', { preHandler: requireAuth }, async (req, reply) => {
    if (!layoutStore || !layoutActions) return layoutsOff(reply);
    const body = req.body || {};
    const { id } = req.params;
    try {
      if (!(await layoutStore.getLayout(id))) return reply.code(404).send({ error: 'layout not found' });
      await layoutStore.precheck({ name: body.name, exceptId: id });
      let stage;
      let unread = [];
      if (body.stage !== undefined) {
        const next = normalizeStage(body.stage);
        const read = await layoutActions.capture(next.panes);
        stage = { root: next.root, focused: next.focused, panes: read.panes };
        unread = read.unread;
      }
      const record = await layoutStore.updateLayout(id, { name: body.name, stage });
      return { layout: publicLayout(record), unread };
    } catch (e) {
      return layoutFailed(reply, e);
    }
  });
  app.delete('/api/layouts/:id', { preHandler: requireAuth }, async (req, reply) => {
    if (!layoutStore || !layoutActions) return layoutsOff(reply);
    try {
      await layoutStore.removeLayout(req.params.id);
      return { ok: true };
    } catch (e) {
      return layoutFailed(reply, e);
    }
  });
  app.post('/api/layouts/:id/panes/:slot/create', { preHandler: requireAuth }, async (req, reply) => {
    if (!layoutStore || !layoutActions) return layoutsOff(reply);
    const { what, stamp } = req.body || {};
    try {
      const answer = await layoutActions.create(req.params.id, req.params.slot, what, stamp);
      return reply.code(answer.status).send(answer.body);
    } catch (e) {
      return layoutFailed(reply, e);
    }
  });

  // --- Proxmox provisioning (containers and VMs) ---
  async function callHost(reply, id, fn) {
    let host;
    try {
      host = await proxmoxStore.getHost(id, { withSecret: true });
    } catch {
      return reply.code(502).send({ error: 'could not decrypt host token — re-add the host (was TMUXIFIER_COOKIE_SECRET rotated?)' });
    }
    if (!host) return reply.code(404).send({ error: 'host not found' });
    try { return await fn(makeProxmoxClient(host)); }
    catch (e) { return reply.code(502).send({ error: e.message }); }
  }

  app.post('/api/proxmox/inspect', { preHandler: requireAuth }, async (req, reply) => {
    try {
      const { host, port } = parseEndpoint((req.body || {}).endpoint);
      return await inspectEndpoint(`${host}:${port}`, { timeoutMs: config.pveTimeoutMs });
    } catch (e) { return reply.code(400).send({ error: e.message }); }
  });

  app.get('/api/proxmox/hosts', { preHandler: requireAuth }, async () => proxmoxStore.listHosts());
  app.post('/api/proxmox/hosts', { preHandler: requireAuth }, async (req, reply) => {
    const spec = req.body || {};
    try {
      // Verify the token reaches Proxmox before persisting an unusable profile.
      const { host, port } = parseEndpoint(spec.endpoint);
      const transient = { endpoint: `${host}:${port}`, tokenId: spec.tokenId, tokenSecret: spec.tokenSecret, verifyMode: spec.verifyMode || 'pin', fingerprint256: spec.fingerprint256 };
      await makeProxmoxClient(transient).version();
    } catch (e) { return reply.code(400).send({ error: `could not reach Proxmox: ${e.message}` }); }
    try { return reply.code(201).send(await proxmoxStore.addHost(spec)); }
    catch (e) { return reply.code(400).send({ error: e.message }); }
  });
  app.delete('/api/proxmox/hosts/:id', { preHandler: requireAuth }, async (req) => { await proxmoxStore.removeHost(req.params.id); return { ok: true }; });
  app.post('/api/proxmox/hosts/:id/test', { preHandler: requireAuth }, async (req, reply) =>
    callHost(reply, req.params.id, async (c) => ({ ok: true, version: await c.version() })));
  app.get('/api/proxmox/hosts/:id/nodes', { preHandler: requireAuth }, async (req, reply) =>
    callHost(reply, req.params.id, (c) => c.nodes()));
  app.get('/api/proxmox/hosts/:id/nodes/:node/storage', { preHandler: requireAuth }, async (req, reply) =>
    callHost(reply, req.params.id, async (c) => {
      const list = await c.storages(req.params.node);
      const group = (kind) => list.filter((s) => String(s.content || '').split(',').includes(kind));
      return { rootdir: group('rootdir'), vztmpl: group('vztmpl'), images: group('images') };
    }));
  // The preset form's VM template picker. Browser session only: both routes are
  // deliberately absent from DEVICE_ALLOWED_ROUTES (the device token's 403).
  app.get('/api/proxmox/hosts/:id/vm-templates', { preHandler: requireAuth }, async (req, reply) =>
    callHost(reply, req.params.id, async (c) => vmTemplatesOf(await c.clusterResources())));
  app.get('/api/proxmox/hosts/:id/vm-templates/:vmid', { preHandler: requireAuth }, async (req, reply) => {
    // The vmid becomes a URL path segment in the client: check it before PVE is
    // asked anything, then hand the client the number it requires.
    const raw = req.params.vmid;
    const vmid = VM_TEMPLATE_VMID_ROUTE_RE.test(raw) ? Number(raw) : NaN;
    if (!Number.isInteger(vmid) || vmid < 100 || vmid > 999999999) {
      return reply.code(400).send({ error: 'vmid must be a number between 100 and 999999999' });
    }
    return callHost(reply, req.params.id, async (c) => {
      const template = vmTemplatesOf(await c.clusterResources()).find((t) => t.vmid === vmid);
      if (!template) return reply.code(404).send({ error: 'no such template VM' });
      const guestConfig = await c.guestConfig('qemu', template.node, vmid);
      const disk = qemuBootDisk(guestConfig);
      let bootDisk = null;
      if (disk) {
        const rows = await c.storages(template.node);
        const row = (Array.isArray(rows) ? rows : []).find((s) => s && typeof s === 'object' && s.storage === disk.storage);
        bootDisk = { ...disk, shared: !!row?.shared };
      }
      return {
        ...template,
        cpu: qemuCpuType(guestConfig),
        cloudInit: qemuHasCloudInit(guestConfig),
        agent: qemuAgentEnabled(guestConfig),
        bootDisk,
      };
    });
  });
  app.get('/api/proxmox/hosts/:id/nodes/:node/templates', { preHandler: requireAuth }, async (req, reply) => {
    // Without this, a missing param builds /storage/undefined/content upstream
    // and surfaces as a confusing PVE 502 instead of a clear client error.
    if (!req.query.storage) return reply.code(400).send({ error: 'storage query parameter is required' });
    return callHost(reply, req.params.id, (c) => c.templates(req.params.node, req.query.storage));
  });
  app.get('/api/proxmox/hosts/:id/nodes/:node/bridges', { preHandler: requireAuth }, async (req, reply) =>
    callHost(reply, req.params.id, (c) => c.bridges(req.params.node)));

  app.get('/api/proxmox/keys', { preHandler: requireAuth }, async () => proxmoxStore.listKeys());
  app.post('/api/proxmox/keys', { preHandler: requireAuth }, async (req, reply) => {
    try { return reply.code(201).send(await proxmoxStore.addKey(req.body || {})); }
    catch (e) { return reply.code(400).send({ error: e.message }); }
  });
  app.delete('/api/proxmox/keys/:id', { preHandler: requireAuth }, async (req) => { await proxmoxStore.removeKey(req.params.id); return { ok: true }; });

  app.get('/api/proxmox/default-key', { preHandler: requireAuth }, async () => ({ publicKey: await defaultPublicKey() }));
  app.get('/api/proxmox/root-password', { preHandler: requireAuth }, async () => ({ set: await proxmoxStore.hasRootPassword() }));
  app.put('/api/proxmox/root-password', { preHandler: requireAuth }, async (req, reply) => {
    try { await proxmoxStore.setRootPassword((req.body || {}).password); return { set: true }; }
    catch (e) { return reply.code(400).send({ error: e.message }); }
  });
  app.delete('/api/proxmox/root-password', { preHandler: requireAuth }, async () => { await proxmoxStore.clearRootPassword(); return { set: false }; });

  app.get('/api/proxmox/presets', { preHandler: requireAuth }, async () => proxmoxStore.listPresets());
  app.post('/api/proxmox/presets', { preHandler: requireAuth }, async (req, reply) => {
    try { return reply.code(201).send(await proxmoxStore.addPreset(req.body || {})); }
    catch (e) { return reply.code(400).send({ error: e.message }); }
  });
  app.put('/api/proxmox/presets/:id', { preHandler: requireAuth }, async (req, reply) => {
    try {
      const preset = await proxmoxStore.updatePreset(req.params.id, req.body || {});
      if (!preset) return reply.code(404).send({ error: 'preset not found' });
      return preset;
    } catch (e) {
      return reply.code(400).send({ error: e.message });
    }
  });
  app.delete('/api/proxmox/presets/:id', { preHandler: requireAuth }, async (req) => { await proxmoxStore.removePreset(req.params.id); return { ok: true }; });

  app.post('/api/proxmox/provisions', { preHandler: requireAuth }, async (req, reply) => {
    // Seeding is browser-only: these options reach the same setup job, on a guest
    // the token could then read the credentials back from with a Fleet Command.
    if (req.deviceId && req.body?.setupOptions?.seedAiAuth) {
      return reply.code(403).send({ error: 'browser session required' });
    }
    try { return reply.code(201).send(await provisionManager.createProvision(req.body || {})); }
    catch (e) { return reply.code(400).send({ error: e.message }); }
  });
  app.get('/api/proxmox/provisions', { preHandler: requireAuth }, async () => provisionManager.listProvisions());
  app.get('/api/proxmox/provisions/:id', { preHandler: requireAuth }, async (req, reply) => {
    const job = provisionManager.getProvision(req.params.id);
    if (!job) return reply.code(404).send({ error: 'provision not found' });
    return job;
  });

  // --- Box setup jobs (server-side, resumable) ---
  // Whether the box's linked guest is confirmed powered off, read from its cluster now: the last
  // sweep may still say `stopped` just after the guest was started. Anything else, a cluster that
  // fails or does not answer within `setupPowerCheckMs` included, is "not confirmed" and setup
  // runs, so a running box that cannot be reached is still reported as the failure it is.
  async function guestConfirmedStopped(box) {
    if (!box.proxmox || !proxmoxInventory) return false;
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(resolve, setupPowerCheckMs, null); });
    try { return (await Promise.race([proxmoxInventory.refreshBox(box), late]))?.state === 'stopped'; }
    catch { return false; }
    finally { clearTimeout(timer); }
  }

  app.post('/api/boxes/:id/setup', { preHandler: requireAuth }, async (req, reply) => {
    let box = await store.getBox(req.params.id);
    if (!box) return reply.code(404).send({ error: 'unknown box' });
    const b = req.body || {};
    // Seeding copies the host's AI credentials to the box: browser-only, refused
    // rather than dropped so the caller knows the box was not seeded.
    if (req.deviceId && b.seedAiAuth) return reply.code(403).send({ error: 'browser session required' });
    let tools;
    try { tools = resolveTools(Array.isArray(b.tools) ? b.tools.join(',') : (typeof b.tools === 'string' ? b.tools : '')); }
    catch { return reply.code(400).send({ error: 'invalid tools' }); }
    // Hand-written field list: anything not named here is silently dropped, and
    // that is exactly how the statusline checkbox once ran jobs that pushed
    // nothing. scriptId/scriptName are passed through raw — setupManager's
    // normalizeOptions is the validation authority for both, and scriptId is
    // only ever a lookup key against the saved-scripts store.
    const options = {
      ohMyTmux: !!b.ohMyTmux, ohMyZsh: !!b.ohMyZsh, ohMyBash: !!b.ohMyBash, tools,
      seedAiAuth: !!b.seedAiAuth, claudeStatusline: !!b.claudeStatusline,
      scriptId: b.scriptId, scriptName: b.scriptName,
    };
    // A guest that is shut down cannot be set up: refused before any job exists, so nothing is
    // recorded as failed (#63). 409 is this route's answer for that and nothing else; the web
    // client reads the status alone. A job already running is answered as it is, by start().
    if (box.proxmox && setupManager.currentForBox(box.id)?.status !== 'running') {
      if (await guestConfirmedStopped(box)) {
        return reply.code(409).send({ error: 'the box is stopped, so setup did not run: start it, then run setup again' });
      }
      // That read can take seconds, and a box removed meanwhile must not get a job.
      box = await store.getBox(req.params.id);
      if (!box) return reply.code(404).send({ error: 'unknown box' });
    }
    return reply.code(201).send(setupManager.start(box, options));
  });
  app.get('/api/setup', { preHandler: requireAuth }, async () => setupManager.listJobs());
  app.get('/api/setup/:id', { preHandler: requireAuth }, async (req, reply) => {
    const job = setupManager.getJob(req.params.id);
    if (!job) return reply.code(404).send({ error: 'setup job not found' });
    return job;
  });
  app.get('/api/boxes/:id/setup', { preHandler: requireAuth }, async (req, reply) => {
    const job = setupManager.currentForBox(req.params.id);
    if (!job) return reply.code(204).send();
    return job;
  });

  // --- Proxmox linked-guest inventory and lifecycle jobs ---
  const serviceFailure = (reply, error, fallback = 400) => reply
    .code(Number.isInteger(error?.statusCode) ? error.statusCode : fallback)
    .send({ error: error?.message || 'request failed' });

  app.get('/api/proxmox/guests', { preHandler: requireAuth }, async (_req, reply) => {
    try {
      const records = await proxmoxInventory.getLinkedGuests(await store.listBoxes());
      const active = new Map(lifecycleManager.listJobs()
        .filter((job) => job.status === 'running')
        .map((job) => [job.boxId, job]));
      return records.map((record) => ({ ...record, activeJob: active.get(record.boxId) || null }));
    } catch (error) { return serviceFailure(reply, error, 502); }
  });

  // Physical-node health for the dashboard's Proxmox readout. Per-host
  // failures are degraded records inside the payload, not route errors.
  app.get('/api/proxmox/nodes', { preHandler: requireAuth }, async (_req, reply) => {
    try { return await proxmoxInventory.listClusterNodes(); }
    catch (error) { return serviceFailure(reply, error, 502); }
  });

  app.get('/api/proxmox/hosts/:id/nodes/:node/guests', { preHandler: requireAuth }, async (req, reply) => {
    const host = await proxmoxStore.getHost(req.params.id);
    if (!host) return reply.code(404).send({ error: 'proxmox host not found' });
    try {
      assertProxmoxLinkInput(
        { hostId: host.id, node: req.params.node, vmid: 100 },
        { hostIds: [host.id] },
      );
    } catch (error) { return serviceFailure(reply, error, 400); }
    try { return await proxmoxInventory.listNodeGuests(req.params.id, req.params.node, await store.listBoxes()); }
    catch (error) { return serviceFailure(reply, error, 502); }
  });

  app.put('/api/boxes/:id/proxmox', { preHandler: requireAuth }, async (req, reply) => {
    const box = await store.getBox(req.params.id);
    if (!box) return reply.code(404).send({ error: 'box not found' });
    if (box.proxmox && lifecycleManager.hasActiveTarget(box.proxmox)) return reply.code(409).send({ error: 'guest has an active lifecycle job' });
    if (!req.body || typeof req.body.hostId !== 'string' || !req.body.hostId.trim()) {
      return reply.code(400).send({ error: 'proxmox host is required' });
    }
    const host = await proxmoxStore.getHost(req.body.hostId, { withSecret: true });
    if (!host) return reply.code(404).send({ error: 'proxmox host not found' });
    try { assertProxmoxLinkInput(req.body, { hostIds: [host.id] }); }
    catch (error) { return serviceFailure(reply, error, 400); }
    let containers;
    try { containers = await proxmoxInventory.listNodeGuests(host.id, req.body.node, await store.listBoxes()); }
    catch (error) { return serviceFailure(reply, error, 502); }
    const target = containers.find((item) => item.vmid === Number(req.body.vmid));
    if (!target) return reply.code(404).send({ error: 'proxmox guest not found' });
    if (target.linkedBoxId && target.linkedBoxId !== box.id) return reply.code(409).send({ error: 'proxmox guest is already linked' });
    if (target.template) return reply.code(409).send({ error: 'proxmox guest is a template' });
    try {
      // The kind comes from the guest the inventory actually found, never from
      // req.body: the client cannot be trusted to say what type a vmid is, and
      // the route has already proven this vmid exists on this node.
      return await store.setProxmoxLink(box.id, { hostId: host.id, node: req.body.node, vmid: Number(req.body.vmid), kind: target.kind, endpoint: host.endpoint });
    } catch (error) {
      return serviceFailure(reply, error, /already linked/i.test(error?.message || '') ? 409 : 400);
    }
  });

  app.delete('/api/boxes/:id/proxmox', { preHandler: requireAuth }, async (req, reply) => {
    try {
      const box = await store.getBox(req.params.id);
      if (!box) return reply.code(404).send({ error: 'box not found' });
      if (box.proxmox && lifecycleManager.hasActiveTarget(box.proxmox)) return reply.code(409).send({ error: 'guest has an active lifecycle job' });
      return await store.clearProxmoxLink(box.id);
    } catch (error) { return serviceFailure(reply, error); }
  });

  // The Edit Box modal's read of one box's link (issue #25). The box list
  // carries the link as stored, and the store learns that a guest moved only
  // when the inventory next looks, so a modal built from the list alone named
  // the node a migrated guest had left. This asks the cluster now, through the
  // same refresh the sweep runs (it follows the guest under the same guards),
  // and answers the link as it stands afterwards with the cluster's reading of
  // the guest. A cluster that cannot be read is a 200 whose guest says why:
  // the stored link is still the answer.
  app.get('/api/boxes/:id/proxmox', { preHandler: requireAuth }, async (req, reply) => {
    const box = await store.getBox(req.params.id);
    if (!box) return reply.code(404).send({ error: 'box not found' });
    if (!box.proxmox) return reply.code(409).send({ error: 'box is not linked to Proxmox' });
    let guest;
    try { guest = await proxmoxInventory.refreshBox(box); }
    catch (error) { return serviceFailure(reply, error, 502); }
    const fresh = await store.getBox(box.id);
    return { link: fresh?.proxmox ?? null, guest };
  });

  // Read-only view of a linked guest's live interface for the re-address
  // dialog. The parsed config is the only truth about which VLAN/address the
  // guest is on — boxes.json stores neither. A container's address is in its
  // `net0`; a VM's `net0` carries none, so a VM answers from `net0` plus
  // cloud-init's `ipconfig0` (describeQemuNet). A VM without a cloud-init drive
  // is a 409 that names why: nothing would apply a rewritten `ipconfig0`, and
  // the dialog shows the reason and never enables its submit button.
  app.get('/api/boxes/:id/proxmox/net', { preHandler: requireAuth }, async (req, reply) => {
    const box = await store.getBox(req.params.id);
    if (!box) return reply.code(404).send({ error: 'box not found' });
    if (!box.proxmox) return reply.code(409).send({ error: 'box is not linked to Proxmox' });
    const vm = box.proxmox.kind === 'qemu';
    const host = await proxmoxStore.getHost(box.proxmox.hostId, { withSecret: true });
    if (!host) return reply.code(404).send({ error: 'proxmox host not found' });
    let config;
    try { config = await makeProxmoxClient(host).guestConfig(vm ? 'qemu' : 'lxc', box.proxmox.node, box.proxmox.vmid); }
    catch (error) { return serviceFailure(reply, error, 502); }
    if (vm) {
      if (!config || typeof config.net0 !== 'string') return reply.code(409).send({ error: 'VM has no net0 interface' });
      if (!qemuHasCloudInit(config)) return reply.code(409).send({ error: QEMU_NO_CLOUDINIT });
      try { return describeQemuNet(config); } catch (error) { return serviceFailure(reply, error, 502); }
    }
    if (!config || typeof config.net0 !== 'string') return reply.code(409).send({ error: 'container has no net0 interface' });
    try {
      // PVE-side content, bounded like proxmoxLifecycle.js's own job.hostname.
      return { hostname: typeof config.hostname === 'string' ? config.hostname.slice(0, 255) : null, ...describeNet0(parseNet0(config.net0)) };
    } catch (error) { return serviceFailure(reply, error, 502); }
  });

  app.post('/api/proxmox/lifecycle-jobs', { preHandler: requireAuth }, async (req, reply) => {
    if (req.deviceId && !DEVICE_LIFECYCLE_ACTIONS.has(req.body?.action)) {
      return reply.code(403).send({ error: 'browser session required' });
    }
    if (['hostId', 'node', 'vmid'].some((key) => key in (req.body || {}))) {
      return reply.code(400).send({ error: 'lifecycle targets are resolved from the box link' });
    }
    try { return reply.code(201).send(await lifecycleManager.createJob(req.body || {})); }
    catch (error) { return serviceFailure(reply, error); }
  });
  app.get('/api/proxmox/lifecycle-jobs', { preHandler: requireAuth }, async () => lifecycleManager.listJobs());
  app.get('/api/proxmox/lifecycle-jobs/:id', { preHandler: requireAuth }, async (req, reply) => {
    const job = lifecycleManager.getJob(req.params.id);
    return job || reply.code(404).send({ error: 'lifecycle job not found' });
  });

  // --- NetBox integration settings ---
  app.get('/api/netbox/settings', { preHandler: requireAuth }, async () => ({ settings: await netboxStore.getSettings() }));
  app.put('/api/netbox/settings', { preHandler: requireAuth }, async (req, reply) => {
    try { return { settings: await netboxStore.setSettings(req.body || {}) }; }
    catch (e) { return reply.code(400).send({ error: e.message }); }
  });
  app.delete('/api/netbox/settings', { preHandler: requireAuth }, async () => { await netboxStore.clearSettings(); return { ok: true }; });
  // Test may carry unsaved form values; a blank token falls back to the stored one
  // so "test before saving" works without ever echoing the token to the browser.
  app.post('/api/netbox/test', { preHandler: requireAuth }, async (req, reply) => {
    const body = req.body || {};
    const bodyToken = typeof body.token === 'string' && body.token.trim() ? body.token.trim() : null;
    let stored = null;
    try { stored = await netboxStore.getSettings({ withSecret: !bodyToken }); }
    catch { return reply.code(502).send({ error: 'could not decrypt the stored NetBox token — re-enter it (was TMUXIFIER_COOKIE_SECRET rotated?)' }); }
    const token = bodyToken || (stored && stored.token) || null;
    if (!token) return reply.code(400).send({ error: 'an API token is required — enter one or save settings first' });
    let candidate;
    try {
      candidate = {
        ...assertNetboxSettings({
          url: body.url ?? (stored && stored.url),
          token,
          tlsMode: body.tlsMode ?? (stored && stored.tlsMode) ?? undefined,
          fingerprint256: body.fingerprint256 ?? (stored && stored.fingerprint256),
        }, { requirePinFingerprint: false }),
        token,
      };
    } catch (e) { return reply.code(400).send({ error: e.message }); }
    return netboxTest(candidate);
  });
  // The result-shaped NetBox routes (next-ip, vlans) share one settings read:
  // a decrypt failure and "not configured" are both ok:false payloads the
  // caller returns as-is, never a 500. Resolves { settings } or { error }.
  async function netboxSettingsOrError() {
    let settings = null;
    try { settings = await netboxStore.getSettings({ withSecret: true }); }
    catch { return { error: { ok: false, error: 'could not decrypt the stored NetBox token — re-enter it (was TMUXIFIER_COOKIE_SECRET rotated?)' } }; }
    if (!settings) return { error: { ok: false, error: 'NetBox is not configured — set it up in Settings (⚙)' } };
    return { settings };
  }
  // Next-IP preview for auto-static provisioning. Read-only and result-shaped
  // (the testNetbox pattern): expected states — unconfigured, unreachable,
  // prefix full — are ok:false payloads, never 500s, so the provision form can
  // render them inline. Non-binding: allocation happens at job time.
  app.get('/api/netbox/next-ip', { preHandler: requireAuth }, async (req, reply) => {
    const vlan = String((req.query && req.query.vlan) ?? '');
    if (!/^\d{1,4}$/.test(vlan)) return reply.code(400).send({ ok: false, error: 'vlan must be a VLAN id (1..4094)' });
    const { settings, error } = await netboxSettingsOrError();
    if (error) return error;
    try {
      const { address, prefix } = await makeNetboxClient(settings).nextIp(Number(vlan));
      return { ok: true, address, prefix };
    } catch (e) { return { ok: false, error: e.message }; }
  });
  // The re-address dialog's VLAN picker. Result-shaped like next-ip: an
  // unconfigured, undecryptable or unreachable NetBox renders inline in the
  // dialog, never as a 500.
  app.get('/api/netbox/vlans', { preHandler: requireAuth }, async () => {
    const { settings, error } = await netboxSettingsOrError();
    if (error) return error;
    try { return { ok: true, vlans: await makeNetboxClient(settings).listVlanPrefixes() }; }
    catch (e) { return { ok: false, error: e.message }; }
  });
  // Dashboard readout. Cached in-process: the dashboard polls this once a
  // minute per tab, and the summary itself costs NetBox API calls.
  let netboxSummaryCache = { at: 0, value: null };
  app.get('/api/netbox/summary', { preHandler: requireAuth }, async () => {
    if (netboxSummaryCache.value && Date.now() - netboxSummaryCache.at < 60000) return netboxSummaryCache.value;
    let settings = null;
    try { settings = await netboxStore.getSettings({ withSecret: true }); } catch { /* corrupt store reads as absent */ }
    if (!settings) return { configured: false };
    const value = await netboxSummaryFn(settings);
    netboxSummaryCache = { at: Date.now(), value };
    return value;
  });

  // --- Repo-scoped GitHub access: the connected accounts, and what each box may reach ---
  // Browser session only, all of them (absent from DEVICE_ALLOWED_ROUTES and the MCP server's
  // ROUTES, and a device id is refused here too): they decide which GitHub repos a box can be
  // given. A private key comes in on two of them and no answer or log line carries one.
  // `githubAccess` is null when the feature is not wired; then every route answers 503. `parts`
  // names what of it a route needs.
  const githubRefused = (req, reply, parts = ['accounts']) => {
    if (req.deviceId) { reply.code(403).send({ error: 'browser session required' }); return true; }
    if (!parts.every((part) => githubAccess?.[part])) { reply.code(503).send({ error: 'GitHub access is unavailable' }); return true; }
    return false;
  };
  const githubBody = (req) => (req.body !== null && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});
  // The accounts service's refusals and the box routes' own, by their exact message.
  const GITHUB_REFUSALS = new Map([
    ['not a private key', 400], ['invalid appId', 400], ['invalid organization name', 400], ['bad state', 400],
    ['account not connected', 400], ['app not installed', 400], ['repo not granted to the app', 400],
    ['already connected', 409], ['account limit', 409],
  ]);
  // `connecting`: the route stores what GitHub answered, so the store's `invalid <field>`
  // means that answer was unusable.
  function githubFailure(reply, e, { connecting = false } = {}) {
    if (e instanceof GithubError) return reply.code(502).send({ error: e.message });
    const status = e?.refusal ?? GITHUB_REFUSALS.get(e?.message);
    if (status) return reply.code(status).send({ error: e.message });
    if (connecting && /^invalid [A-Za-z]+$/.test(e?.message)) return reply.code(502).send({ error: 'unexpected answer from GitHub' });
    log(`[tmuxifier] github access: ${String(e?.message || e).replace(/\s+/g, ' ')}`);
    return reply.code(500).send({ error: 'GitHub access failed' });
  }

  app.get('/api/github/accounts', { preHandler: requireAuth }, async (req, reply) => {
    if (githubRefused(req, reply)) return reply;
    try {
      // The Settings tab's Refresh: the operator has just changed something in GitHub.
      if (req.query?.refresh === '1') githubAccess.accounts.invalidate();
      return { accounts: await githubAccess.accounts.list(), max: MAX_GITHUB_ACCOUNTS };
    }
    catch (e) { return githubFailure(reply, e); }
  });

  // The App's manifest names this Tmuxifier as the place GitHub sends the browser back to, so
  // it is the origin the browser says it is on, held to the allowed list; never the config or
  // the Host header alone.
  app.post('/api/github/accounts/manifest', { preHandler: requireAuth }, async (req, reply) => {
    if (githubRefused(req, reply)) return reply;
    const { org } = githubBody(req);
    if (org !== undefined && org !== null && typeof org !== 'string') return reply.code(400).send({ error: 'invalid organization name' });
    const origin = originOf(firstHeaderValue(req.headers?.origin));
    if (!origin || !allowedOrigins(req).has(origin)) return reply.code(400).send({ error: 'origin required' });
    const session = sessionOf(req);
    if (!session) return reply.code(401).send({ error: 'unauthorized' });
    try { return await githubAccess.accounts.beginManifest({ org: org ?? undefined, origin, session }); }
    catch (e) { return githubFailure(reply, e); }
  });

  app.post('/api/github/accounts/convert', { preHandler: requireAuth }, async (req, reply) => {
    if (githubRefused(req, reply)) return reply;
    const { code, state } = githubBody(req);
    if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(code)) return reply.code(400).send({ error: 'invalid code' });
    if (typeof state !== 'string' || !state || state.length > 100) return reply.code(400).send({ error: 'bad state' });
    const session = sessionOf(req);
    if (!session) return reply.code(401).send({ error: 'unauthorized' });
    try { return reply.code(201).send({ account: await githubAccess.accounts.finishManifest({ code, state, session }) }); }
    catch (e) { return githubFailure(reply, e, { connecting: true }); }
  });

  app.post('/api/github/accounts', { preHandler: requireAuth }, async (req, reply) => {
    if (githubRefused(req, reply)) return reply;
    const { appId, privateKey } = githubBody(req);
    if (typeof appId !== 'string' || !/^[0-9]{1,20}$/.test(appId)) return reply.code(400).send({ error: 'invalid appId' });
    if (typeof privateKey !== 'string' || privateKey.length > 16384) return reply.code(400).send({ error: 'not a private key' });
    try { return reply.code(201).send({ account: await githubAccess.accounts.connectPasted({ appId, privateKey }) }); }
    catch (e) { return githubFailure(reply, e, { connecting: true }); }
  });

  app.delete('/api/github/accounts/:id', { preHandler: requireAuth }, async (req, reply) => {
    if (githubRefused(req, reply)) return reply;
    try {
      if (!await githubAccess.accounts.disconnect(req.params.id)) return reply.code(404).send({ error: 'not found' });
      return { ok: true };
    } catch (e) { return githubFailure(reply, e); }
  });

  app.get('/api/github/repos', { preHandler: requireAuth }, async (req, reply) => {
    if (githubRefused(req, reply)) return reply;
    try { return await githubAccess.accounts.repos(); }
    catch (e) { return githubFailure(reply, e); }
  });

  const GITHUB_BOX_PARTS = ['accounts', 'repoStore', 'keeper'];
  // What GitHub says each account of a list can see: account id -> { names } or { error }.
  const githubVisible = async (repos) => new Map(await Promise.all([...new Set(repos.map((r) => r.accountId))]
    .map(async (id) => [id, await githubAccess.accounts.visible(id).then((names) => ({ names }), (error) => ({ error }))])));
  // The name an entry is stored under: GitHub's own. Throws the refusal when there is none. While
  // GitHub gives no answer, or the account is disconnected or its App not installed (suspended, too),
  // an entry the box already has (that repo of that account) keeps its stored name: its level can
  // still be lowered, and one such account does not block the list's others. No access comes of
  // it, for the keeper mints nothing for such an account.
  function githubRepoName({ repoId, accountId }, { names, error }, stored) {
    if (names?.has(repoId)) return names.get(repoId);
    const kept = stored.find((r) => r.repoId === repoId && r.accountId === accountId);
    // An entry the box already has is named, by its stored name, so the operator can remove it.
    if (names && kept) throw Object.assign(new Error(`repo not granted to the app: ${kept.fullName}`), { refusal: 400 });
    if (names) throw new Error('repo not granted to the app');
    if (kept && (error instanceof GithubError || ['account not connected', 'app not installed'].includes(error.message))) return kept.fullName;
    throw error;
  }

  // Never fails because GitHub does: a repo whose name it does not tell now shows the stored one.
  app.get('/api/boxes/:id/repos', { preHandler: requireAuth }, async (req, reply) => {
    if (githubRefused(req, reply, GITHUB_BOX_PARTS)) return reply;
    try {
      const box = await store.getBox(req.params.id);
      if (!box) return reply.code(404).send({ error: 'box not found' });
      const { repos, sshRewrite } = await githubAccess.repoStore.get(box.id);
      const visible = await githubVisible(repos);
      return {
        repos: repos.map((r) => ({ ...r, fullName: visible.get(r.accountId).names?.get(r.repoId) ?? r.fullName })),
        sshRewrite,
        status: githubAccess.keeper.status(box.id),
      };
    } catch (e) { return githubFailure(reply, e); }
  });

  // The whole list, `{ repos: [{ repoId, accountId, level }], sshRewrite }`; an empty one takes the
  // access away. Every other field is ignored, a name above all.
  app.put('/api/boxes/:id/repos', { preHandler: requireAuth }, async (req, reply) => {
    if (githubRefused(req, reply, GITHUB_BOX_PARTS)) return reply;
    const { repoStore, keeper } = githubAccess;
    try {
      const { id } = req.params;
      if (!await store.getBox(id)) return reply.code(404).send({ error: 'box not found' });
      const body = githubBody(req);
      let wanted;
      try {
        // The rules ask for a name, which only GitHub can give and only for a list that passes
        // them: `x/x` holds its place until then. `null` is no boolean, unlike a missing value.
        const repos = Array.isArray(body.repos) ? body.repos.map((r) => ({ ...r, fullName: 'x/x' })) : body.repos;
        wanted = normalizeBoxRepos({ repos, sshRewrite: body.sshRewrite ?? null });
      } catch (e) { return reply.code(400).send({ error: e.message }); }
      const { repos: stored } = await repoStore.get(id);
      const visible = await githubVisible(wanted.repos);
      const named = wanted.repos.map((r) => ({ ...r, fullName: githubRepoName(r, visible.get(r.accountId), stored) }));
      const { repos, sshRewrite } = await repoStore.set(id, { repos: named, sshRewrite: wanted.sshRewrite });
      // Read again: GitHub took its time. A box removed meanwhile keeps no list and gets no token.
      const box = await store.getBox(id);
      if (!box) {
        await repoStore.removeBox(id);
        return reply.code(404).send({ error: 'box not found' });
      }
      void keeper.kick(box).catch(() => {}); // it renews on its own time, and logs its own failures
      return { repos, sshRewrite, status: keeper.status(id) };
    } catch (e) { return githubFailure(reply, e); }
  });

  app.get('/api/status', { preHandler: requireAuth }, async (req, reply) => {
    // Serve the shared, server-side poll snapshot: every open tab reads the
    // same cache instead of driving its own SSH probe cycle, so connection
    // volume is independent of how many tabs are watching. See
    // src/server/statusPoller.js. index.js always wires a poller; tests stub
    // one — there is no on-demand probing fallback anymore.
    if (!statusPoller) return reply.code(503).send({ error: 'status poller unavailable' });
    const snapshot = statusPoller.getSnapshot();
    // `?box=` narrows to one entry, in the same `{ [id]: entry }` shape as the
    // health series route — what a tab fetches when /live names a box, so a
    // nudge costs one small response instead of the whole fleet's.
    const box = req.query?.box;
    if (typeof box === 'string' && box) {
      return Object.hasOwn(snapshot, box) ? { [box]: snapshot[box] } : {};
    }
    return snapshot;
  });

  // Rolling per-box health series (for row sparklines) and the in-app events
  // timeline. Served from the in-memory history the poller feeds — no new SSH,
  // no change to /api/status. `?box=` narrows the series to one box.
  app.get('/api/health/series', { preHandler: requireAuth }, async (req) => {
    const box = req.query?.box;
    return box ? { [box]: history.getSeries(box) } : history.getSeries();
  });
  // Acknowledge one pane's finished turn so its `done` state drops to idle.
  // The history owns the watermark; it refuses a ts ahead of the pane's latest
  // marker, and a pane with no marker.
  app.post('/api/boxes/:id/agent-seen', { preHandler: requireAuth }, async (req, reply) => {
    const { pane, ts } = req.body || {};
    if (typeof pane !== 'string' || !PANE_ID_RE.test(pane) || !Number.isSafeInteger(ts) || ts <= 0) {
      return reply.code(400).send({ error: 'invalid pane or ts' });
    }
    if (req.params.id !== LOCAL_BOX_ID && !(await store.getBox(req.params.id))) {
      return reply.code(404).send({ error: 'box not found' });
    }
    if (!history?.markSeen(req.params.id, pane, ts)) {
      return reply.code(400).send({ error: 'nothing to acknowledge' });
    }
    // markSeen already turned the latest sample idle; tell the other tabs so
    // looking at a finished turn in one place clears it everywhere at once.
    liveHub?.publish(req.params.id);
    return { ok: true };
  });

  app.get('/api/health/events', { preHandler: requireAuth }, async (req) => {
    const since = Number(req.query?.since) || 0;
    return history.getEvents({ since });
  });

  // ---- Agent messaging: browser routes (design 6.12) ----
  // Browser session only. These are the sole way a box's messaging policy changes, so they are
  // absent from DEVICE_ALLOWED_ROUTES (requireAuth answers a device token 403) AND refuse a
  // device id here, in case the allowlist ever grows. agentMail is null when messaging is off.
  const mailRefused = (req, reply) => {
    if (req.deviceId) { reply.code(403).send({ error: 'browser session required' }); return true; }
    if (!agentMail) { reply.code(404).send({ error: 'agent messaging is off' }); return true; }
    return false;
  };
  // `count` is the agents' messages: Tmuxifier's own status notes (agentMailStore.js) are not mail.
  const mailThreadView = (t, status, { phase, reportedAt }) => ({
    id: t.id, starter: t.starter, peer: t.peer, state: t.state, reason: t.reason ?? null,
    createdAt: t.createdAt, activeAt: t.activeAt, count: t.messages.filter((m) => m.kind !== 'note').length, dropped: t.dropped, status, phase, reportedAt,
  });
  async function mailBoxView(boxId) {
    const policies = await agentMail.policyStore.all();
    const policy = await agentMail.policyStore.get(boxId);
    const others = [...new Set([...policy.sendTo, ...policy.receiveFrom])];
    const pairs = others.map((other) => ({
      boxId: other,
      send: policy.sendTo.includes(other) ? mayStart(policies, boxId, other) : null,
      receive: policy.receiveFrom.includes(other) ? mayStart(policies, other, boxId) : null,
    }));
    return { policy, pairs, status: agentMail.forward.status(boxId) };
  }
  app.get('/api/mail/threads', { preHandler: requireAuth }, async (req, reply) => {
    if (mailRefused(req, reply)) return;
    const boxes = await store.listBoxes();
    return { threads: agentMail.store.threads().map((t) => mailThreadView(t, agentMail.hub.threadStatus(t, 'operator', boxes), agentMail.hub.threadPhase(t))) };
  });
  app.get('/api/mail/threads/:id', { preHandler: requireAuth }, async (req, reply) => {
    if (mailRefused(req, reply)) return;
    const t = THREAD_ID_RE.test(String(req.params.id)) ? agentMail.store.thread(req.params.id) : null;
    if (!t) return reply.code(404).send({ error: 'unknown thread' });
    return { thread: t };
  });
  app.post('/api/mail/threads/:id/close', { preHandler: requireAuth }, async (req, reply) => {
    if (mailRefused(req, reply)) return;
    if (!THREAD_ID_RE.test(String(req.params.id)) || !(await agentMail.hub.closeThread(req.params.id, 'operator'))) {
      return reply.code(404).send({ error: 'no open thread with that id' });
    }
    return { ok: true };
  });
  app.get('/api/mail/refusals', { preHandler: requireAuth }, async (req, reply) => {
    if (mailRefused(req, reply)) return;
    return { refusals: agentMail.store.refusals() };
  });
  // Attached files (attachments design 5.7). The files came from agents on other machines: the
  // host stores them and never runs, parses or renders one, so a download is bytes with an opaque
  // type and an attachment disposition, whatever the file is called or holds. The operator's own
  // download is not an agent fetch and is never recorded in the file's fetch log.
  app.get('/api/mail/files', { preHandler: requireAuth }, async (req, reply) => {
    if (mailRefused(req, reply)) return;
    // `from` is the side that sent the message the file is attached to, `to` the other side. The
    // fetch log itself stays in the thread view; the list carries its count and newest time.
    const files = agentMail.store.fileRows().map((r) => ({
      id: r.file.id, name: r.file.name, size: r.file.size, type: r.file.type, sha256: r.file.sha256,
      removed: r.file.removed ?? null, fetchCount: r.file.fetchCount, lastFetchAt: r.file.fetches.at(-1)?.at ?? null,
      threadId: r.threadId, messageId: r.messageId, at: r.at,
      from: r.from === 'starter' ? r.starter : r.peer, to: r.from === 'starter' ? r.peer : r.starter,
      state: r.state,
    }));
    return { used: agentMail.store.attachedBytes(), limit: agentMail.maxTotalBytes, files };
  });
  app.get('/api/mail/files/:id', { preHandler: requireAuth }, async (req, reply) => {
    if (mailRefused(req, reply)) return;
    const unknown = () => reply.code(404).send({ error: 'unknown file' });
    const id = String(req.params.id);
    if (!FILE_ID_RE.test(id)) return unknown();
    const file = agentMail.store.findFile(id)?.file;
    if (!file || file.removed !== undefined) return unknown();
    // The name is checked again right before it becomes a header value, as every name is before
    // it becomes anything: whatever the catalogue holds, nothing unchecked is written into a header.
    if (!isFileName(file.name)) return unknown();
    // Open before any header, so bytes that are gone are a clean 404 and not a broken response.
    let fh;
    try {
      fh = await fs.promises.open(agentMail.files.pathOf(id), 'r');
    } catch (e) {
      if (e.code === 'ENOENT') return unknown();
      throw e;
    }
    const st = await fh.stat().catch(async (e) => { await fh.close(); throw e; });
    if (!st.isFile() || st.size !== file.size) {
      await fh.close();
      log(`[tmuxifier] agent mail: the bytes of ${id} are not the ${file.size} its catalogue entry names`);
      return unknown();
    }
    reply.type('application/octet-stream');
    reply.header('content-disposition', `attachment; filename="${file.name}"`);
    reply.header('x-content-type-options', 'nosniff');
    reply.header('content-length', file.size);
    return reply.send(fh.createReadStream()); // closes the file when it ends or is destroyed
  });
  app.get('/api/boxes/:id/mail', { preHandler: requireAuth }, async (req, reply) => {
    if (mailRefused(req, reply)) return;
    if (!(await store.getBox(req.params.id))) return reply.code(404).send({ error: 'unknown box' });
    return mailBoxView(req.params.id);
  });
  app.put('/api/boxes/:id/mail', { preHandler: requireAuth }, async (req, reply) => {
    if (mailRefused(req, reply)) return;
    const id = req.params.id;
    if (!(await store.getBox(id))) return reply.code(404).send({ error: 'unknown box' });
    const body = req.body;
    if (body === null || typeof body !== 'object' || Array.isArray(body)) return reply.code(400).send({ error: 'policy must be an object' });
    // `mirror` is per list: { sendTo?: string[], receiveFrom?: string[] }, the ids whose
    // counterpart entry to write for that list (agentMailPolicyStore.set). Anything else is 400.
    const mirror = body.mirror === undefined ? {} : body.mirror;
    const idList = (v) => v === undefined || (Array.isArray(v) && v.every((x) => typeof x === 'string'));
    if (mirror === null || typeof mirror !== 'object' || Array.isArray(mirror)
      || !Object.keys(mirror).every((k) => k === 'sendTo' || k === 'receiveFrom')
      || !idList(mirror.sendTo) || !idList(mirror.receiveFrom)) {
      return reply.code(400).send({ error: 'mirror must be { sendTo?: [box ids], receiveFrom?: [box ids] }' });
    }
    const knownIds = new Set((await store.listBoxes()).map((b) => b.id));
    try {
      await agentMail.policyStore.set(id, { send: body.send, sendTo: body.sendTo, receive: body.receive, receiveFrom: body.receiveFrom }, { knownIds, mirror: { sendTo: mirror.sendTo ?? [], receiveFrom: mirror.receiveFrom ?? [] } });
    } catch (e) {
      return reply.code(400).send({ error: e?.message || 'invalid policy' });
    }
    await agentMail.hub.policyChanged();
    void agentMail.kick();
    return mailBoxView(id);
  });

  // ---- Agent workers: browser routes (agent workers design 5.1, 5.4) ----
  // Browser session only, like the mail routes: a box's record holds directories that reach a
  // shell on the box, so these are absent from DEVICE_ALLOWED_ROUTES AND refuse a device id here.
  // `agentWorkers` ({ store, starter }) is built whether or not messaging is on; it is null only
  // when it could not be built (503). The operator's start goes through the same starter as a
  // mail start, with its cap, setup gate and checks, but `mailStart` does not apply to it.
  const WORKER_START_FAILURES = Object.freeze(Object.assign(Object.create(null), {
    'setup-running': [409, 'box setup is still running'],
    'worker-cap': [409, 'this box already runs as many started agents as its limit allows'],
    // The starter began no script: the box's queue of starts and closes was too slow to answer in time.
    busy: [409, 'the box is busy starting or closing another agent; nothing was started, try again shortly'],
    'no-project': [400, 'no such project'],
    'no-dir': [502, 'the project directory does not exist on the box'],
    'no-agent-binary': [502, 'Claude Code is not installed on the box'],
    'no-tmux': [502, 'tmux is not installed on the box'],
    unreachable: [502, 'box is unreachable'],
    'start-failed': [502, 'starting the agent failed'],
  }));
  const isPlainBody = (b) => b !== null && typeof b === 'object' && !Array.isArray(b);
  async function workersBox(req, reply) {
    if (req.deviceId) { reply.code(403).send({ error: 'browser session required' }); return null; }
    if (!agentWorkers) { reply.code(503).send({ error: 'agent workers are unavailable' }); return null; }
    const box = await store.getBox(req.params.id);
    if (!box) { reply.code(404).send({ error: 'box not found' }); return null; }
    return box;
  }
  app.get('/api/boxes/:id/workers', { preHandler: requireAuth }, async (req, reply) => {
    const box = await workersBox(req, reply);
    if (!box) return;
    return { workers: await agentWorkers.store.get(box.id), mail: Boolean(agentMail) };
  });
  app.put('/api/boxes/:id/workers', { preHandler: requireAuth }, async (req, reply) => {
    const box = await workersBox(req, reply);
    if (!box) return;
    const body = req.body;
    if (!isPlainBody(body)) return reply.code(400).send({ error: 'workers must be an object' });
    // Only the record's four fields; anything else in the body is ignored. A field the body
    // leaves out is the rules' default (an omitted `closeIdleMin` is off), not the stored value.
    // The rules run here too so a refused record is a 400 with the rule's message, and a write
    // failure is not.
    const raw = { projects: body.projects, mailStart: body.mailStart, max: body.max, closeIdleMin: body.closeIdleMin };
    try { normalizeWorkers(raw); } catch (e) { return reply.code(400).send({ error: e?.message || 'invalid workers' }); }
    return { workers: await agentWorkers.store.set(box.id, raw) };
  });
  app.post('/api/boxes/:id/workers/start', { preHandler: requireAuth }, async (req, reply) => {
    const box = await workersBox(req, reply);
    if (!box) return;
    const body = req.body ?? {};
    if (!isPlainBody(body)) return reply.code(400).send({ error: 'body must be an object' });
    const { project } = body;
    if (project !== undefined && (typeof project !== 'string' || !PROJECT_NAME_RE.test(project))) {
      return reply.code(400).send({ error: 'project must be a project name' });
    }
    const r = await agentWorkers.starter.start(box, project === undefined ? {} : { project });
    if (r?.ok === true) {
      // Best-effort, as the window and kill routes: the next /api/status lists the new
      // session, and the agent history (the agent rows' source) has the new worker's pane.
      try { await statusPoller?.probeOne?.(box.id); } catch { /* the next sweep will catch up */ }
      try { await statusPoller?.refreshAgents?.(box.id); } catch { /* the next sweep will catch up */ }
      return { ok: true, session: r.session };
    }
    const code = typeof r?.code === 'string' ? r.code : 'start-failed';
    // `bad-mode` cannot arise from here (no mode is passed); it and any code without wording
    // read as a failed start.
    const [status, error] = WORKER_START_FAILURES[code] ?? WORKER_START_FAILURES['start-failed'];
    return reply.code(status).send({ error, code });
  });

  // Client UI settings the browser needs at boot: terminal font/size
  // (validated/normalized server-side in config.js; the name is not secret),
  // the upload size limit, and voice dictation readiness.
  app.get('/api/ui-config', { preHandler: requireAuth }, async () => {
    return {
      termFont: config.termFont ?? null,
      termFontSize: config.termFontSize ?? 12,
      uploadMaxBytes,
      // The mic button mounts whether or not whisper is usable — a Claude Code
      // pane links with nothing installed on this host. This flag only gates
      // whether a press on any OTHER pane can dictate, versus explaining
      // itself (see voiceUi.ts's wireVoice/finishDictation).
      voice: (await voiceState()).enabled && Boolean(await currentEngine()),
      voiceMaxSeconds: config.voiceMaxSeconds ?? 120,
      agentMail: Boolean(agentMail),
    };
  });

  // Cross-device UI preferences (theme, clawd animation, sidebar sparkline).
  // Server is catalog-agnostic: shape-validated slugs only (plus one boolean);
  // the client normalizes unknown ids (see uiSettingsStore.js).
  if (uiSettingsStore) {
    app.get('/api/ui-settings', { preHandler: requireAuth }, async () => uiSettingsStore.read());
    app.patch('/api/ui-settings', { preHandler: requireAuth }, async (req, reply) => {
      try {
        return await uiSettingsStore.update(req.body && typeof req.body === 'object' ? req.body : {});
      } catch (err) {
        reply.code(400);
        return { error: String(err?.message || err) };
      }
    });
  }

  // Land a pasted/dropped file on a box (or the Tmuxifier host for the local
  // shell), then type the absolute path into the tmux pane server-side when
  // the pane is a Claude/shell prompt (see tmuxInject.js) — the client no
  // longer types it. Fastify enforces uploadMaxBytes via bodyLimit (413);
  // filenames are allowlist-validated here and re-validated/quoted in
  // uploads.js. Auth runs at onRequest (before Fastify buffers the body) so
  // an unauthenticated client can't make the server buffer up to
  // uploadMaxBytes before the 401.
  app.post('/api/upload', { onRequest: requireAuth, bodyLimit: uploadMaxBytes }, async (req, reply) => {
    const name = String(req.query?.name || '');
    if (!validUploadName(name)) return reply.code(400).send({ error: 'invalid filename' });
    const body = Buffer.isBuffer(req.body) ? req.body : null;
    if (!body || body.length === 0) return reply.code(400).send({ error: 'missing file body' });
    // The pane's own session (duplicate panes attach per-pane sessions), so
    // the path lands in the pane that was pasted into. Validated, never
    // rewritten, and checked before anything is written to the box.
    const requested = req.query?.session;
    if (requested !== undefined && (typeof requested !== 'string' || !SESSION_NAME_RE.test(requested))) {
      return reply.code(400).send({ error: 'session name must be letters, digits, _ or -' });
    }
    const boxId = String(req.query?.box || '');
    if (boxId === '__local__') {
      try {
        const p = await saveUploadLocally(storedUploadName(name), body);
        const inj = await injectLocalUpload(requested ?? localSession, p).catch(() => ({ injected: false, mode: 'error' }));
        return { path: p, ...inj };
      } catch (e) {
        return reply.code(500).send({ error: e?.message || 'could not save upload' });
      }
    }
    const box = await store.getBox(boxId);
    if (!box) return reply.code(400).send({ error: 'unknown box' });
    if (!boxActions?.uploadFile) return reply.code(500).send({ error: 'upload not supported' });
    let res;
    try {
      res = await boxActions.uploadFile(box, name, body);
    } catch (e) {
      return reply.code(502).send({ error: `upload failed: ${e?.message || 'error'}` });
    }
    if (!res.ok) return reply.code(502).send({ error: `upload failed: ${res.error}` });
    const inj = typeof boxActions.injectUploadPath === 'function'
      ? await boxActions.injectUploadPath(box, requested ?? box.sessionName, res.path).catch(() => ({ injected: false, mode: 'error' }))
      : { injected: false, mode: 'error' };
    return { path: res.path, ...inj };
  });

  // --- Voice management (Settings -> Voice) ---------------------------------
  // All authenticated. Model ids are validated against the catalog allowlist
  // before reaching the install job, which shells out to apt/git/cmake.

  app.get('/api/voice/status', { preHandler: requireAuth }, async () => {
    const state = await voiceState();
    const settings = voiceStore ? await voiceStore.read() : { enabled: false, model: null };
    // Each model's own on-disk presence — NOT "is this the selected one".
    // Conflating the two would make an already-downloaded model read as
    // "will download" and re-trigger an install the operator did not need.
    const models = MODEL_IDS.map((id) => {
      const m = resolveModel(id);
      return { id, file: m.file, bytes: m.bytes, installed: modelInstalledFn(m.file) };
    });
    return {
      installed: Boolean(state.bin && state.model),
      enabled: state.enabled,
      model: settings.model,
      pinned: state.pinned,
      engine: (await currentEngine())?.state?.() ?? 'stopped',
      models,
      job: voiceInstallManager ? voiceInstallManager.current() : null,
    };
  });

  app.post('/api/voice/install', { preHandler: requireAuth }, async (req, reply) => {
    if (!voiceInstallManager) return reply.code(503).send({ error: 'install manager unavailable' });
    const model = String(req.body?.model || '');
    if (!resolveModel(model)) return reply.code(400).send({ error: 'unknown model' });
    try {
      return await voiceInstallManager.start(model);
    } catch (e) {
      // Single-flight: a concurrent install is a conflict, not a server error.
      const msg = e?.message || 'install failed';
      return reply.code(/already/i.test(msg) ? 409 : 500).send({ error: msg });
    }
  });

  app.get('/api/voice/install/:id', { preHandler: requireAuth }, async (req, reply) => {
    if (!voiceInstallManager) return reply.code(503).send({ error: 'install manager unavailable' });
    const job = voiceInstallManager.getJob(String(req.params.id));
    if (!job) return reply.code(404).send({ error: 'unknown job' });
    return job;
  });

  app.patch('/api/voice/settings', { preHandler: requireAuth }, async (req, reply) => {
    if (!voiceStore) return reply.code(503).send({ error: 'voice settings unavailable' });
    const patch = {};
    if (req.body?.enabled !== undefined) patch.enabled = req.body.enabled === true;
    if (req.body?.model !== undefined) {
      if (!resolveModel(String(req.body.model))) return reply.code(400).send({ error: 'unknown model' });
      patch.model = String(req.body.model);
    }
    try {
      const next = await voiceStore.update(patch);
      return next;
    } catch (e) {
      return reply.code(400).send({ error: e?.message || 'could not save voice settings' });
    }
  });

  // Transcribe a browser-recorded WAV with the local whisper engine and type
  // the result into the box's tmux pane, using the same pane-aware guard as
  // uploads (tmuxInject.js). Audio never leaves this host.
  //
  // The transcript is returned even when injection is refused — the client
  // puts it on the clipboard, so a busy pane never costs the user what they
  // just said. Fastify enforces voiceMaxBytes via bodyLimit (413).
  app.post('/api/voice', { onRequest: requireAuth, bodyLimit: voiceMaxBytes }, async (req, reply) => {
    const engine = await currentEngine();
    if (!(await voiceState()).enabled || !engine) {
      return reply.code(503).send({ error: 'voice dictation is not enabled' });
    }
    const body = Buffer.isBuffer(req.body) ? req.body : null;
    if (!body || body.length === 0) return reply.code(400).send({ error: 'missing audio body' });

    const boxId = String(req.query?.box || '');
    const box = boxId === '__local__' ? null : await store.getBox(boxId);
    if (boxId !== '__local__' && !box) return reply.code(400).send({ error: 'unknown box' });
    // Same per-pane targeting as /api/upload; refused before transcribing.
    const requested = req.query?.session;
    if (requested !== undefined && (typeof requested !== 'string' || !SESSION_NAME_RE.test(requested))) {
      return reply.code(400).send({ error: 'session name must be letters, digits, _ or -' });
    }

    let raw;
    try {
      raw = await engine.transcribe(body);
    } catch (e) {
      // Only pass through a genuine 4xx/5xx integer from the engine — an
      // out-of-range or non-numeric status (e.g. a hypothetical e.status =
      // 200) must not turn an engine failure into a non-error response.
      const rawStatus = Number(e?.status);
      const status = Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599 ? rawStatus : 502;
      return reply.code(status).send({ error: `transcription failed: ${e?.message || 'error'}` });
    }

    const text = normalizeTranscript(raw);
    if (!text) return { text: '', injected: false, mode: 'empty' };

    // Composer dictation (`inject=off`): the browser edits the transcript in
    // a native field and sends it itself — nothing may touch the pane here.
    if (String(req.query?.inject || '') === 'off') {
      return { text, injected: false, mode: 'off' };
    }

    const session = requested ?? (box ? box.sessionName : localSession);
    let inj = { injected: false, mode: 'error' };
    if (boxId === '__local__') {
      inj = typeof injectLocalText === 'function'
        ? await injectLocalText(session, text).catch(() => ({ injected: false, mode: 'error' }))
        : { injected: false, mode: 'error' };
    } else if (typeof boxActions?.injectText === 'function') {
      inj = await boxActions.injectText(box, session, text).catch(() => ({ injected: false, mode: 'error' }));
    }
    return { text, ...inj };
  });

  app.get('/api/local-shell', { preHandler: requireAuth }, async () => {
    return { shell: config.localShell || 'none' };
  });

  // Browser-only (deliberately absent from DEVICE_ALLOWED_ROUTES): the agent
  // switcher's Host Shell preview. Read-only; always the local session, any
  // `session` query is ignored; never creates the session. It follows the box
  // route's rule (GET /api/boxes/:id/pane): `?pane=%N` captures that agent pane
  // of the `__local__` series by its exact target, and without it the answer is
  // the state of the pane the capture itself names. Either way the answer
  // carries `pane` and, when the marker has one, `agentTs`.
  app.get('/api/local-shell/pane', { preHandler: requireAuth }, async (req, reply) => {
    if (typeof localShellActions?.paneSnapshot !== 'function') return reply.code(503).send({ error: 'capture unavailable' });
    const lines = req.query?.lines != null ? Number(req.query.lines) : 200;
    // Read once, before the capture: `agentTs` is what a client posts to say
    // "seen", and a marker newer than the screen it arrives with must never be
    // acknowledged along with it.
    const latest = history ? (history.getSeries(LOCAL_BOX_ID).at(-1) || null) : null;
    const wanted = req.query?.pane;
    if (wanted !== undefined) {
      const found = agentPaneOf(latest, wanted, localSession);
      if (!found.entry) return reply.code(found.status).send({ error: found.error });
      const { entry } = found;
      const snap = await localShellActions.paneSnapshot({ lines, windowId: entry.windowId, paneId: wanted });
      if (!snap.ok) return reply.code(502).send({ error: snap.error });
      return { ...snap, ...agentFieldsOf(entry), pane: wanted, sessionName: localSession };
    }
    const snap = await localShellActions.paneSnapshot({ lines });
    if (!snap.ok) return reply.code(502).send({ error: snap.error });
    return { ...snap, ...agentFieldsOf(agentEntryOf(latest, snap.pane)), sessionName: localSession };
  });

  // The Host Shell's counterpart of POST /api/boxes/:id/window: the jump behind a
  // Host Shell agent row. Browser-only, deliberately absent from
  // DEVICE_ALLOWED_ROUTES like the capture above. Only the local session is ever
  // targeted (a `session` in the body is not read), both ids are validated here
  // and again in the builders, and it never creates the session. No setup gate:
  // the Host Shell has no setup job.
  //
  // A successful select ends with a best-effort refresh of the Host Shell's agent
  // state, as the box route ends with a best-effort probeOne. Nothing watches the
  // Host Shell for window switches, so without it the entries' `visible`/`focused`
  // flags stay as they were until the next sweep and the pane just jumped to is not
  // acknowledged. The history's own change listener nudges the open tabs when the
  // agents map changes, so nothing is published here. The jump already happened: a
  // refresh that resolves false, throws or has no poller behind it never turns it
  // into an error.
  app.post('/api/local-shell/window', { preHandler: requireAuth }, async (req, reply) => {
    const { windowId, paneId } = req.body || {};
    if (typeof windowId !== 'string' || !WINDOW_ID_RE.test(windowId)) {
      return reply.code(400).send({ error: 'window id must look like @7' });
    }
    // Absent is the window-only select; anything else must be a pane id.
    if (paneId !== undefined && (typeof paneId !== 'string' || !PANE_ID_RE.test(paneId))) {
      return reply.code(400).send({ error: 'pane id must look like %12' });
    }
    if (typeof localShellActions?.selectWindow !== 'function') return reply.code(503).send({ error: 'window switching unavailable' });
    const res = await localShellActions.selectWindow({ windowId, paneId });
    if (!res.ok) return reply.code(502).send({ error: res.error });
    try { await statusPoller?.refreshAgents?.(LOCAL_BOX_ID); } catch { /* the next sweep will catch up */ }
    return paneId === undefined ? { ok: true, windowId } : { ok: true, windowId, paneId };
  });

  app.patch('/api/local-shell', { preHandler: requireAuth }, async (req, reply) => {
    const { shell, claudeHooks, opencodePlugin } = req.body || {};
    if (!shell || !['none', 'omz', 'omb'].includes(shell)) {
      return reply.code(400).send({ error: 'invalid shell' });
    }
    try {
      if (localShellActions?.ensureReady) await localShellActions.ensureReady(shell);
    } catch (e) {
      const msg = e?.message || 'could not install local shell framework';
      // Under the user manager the install runs as the service user, who is
      // not root: retrying cannot install a missing package, so say who must.
      // Not for the host runner's own failure, which already names its manual step.
      const notRoot = config.hostRunner === 'user-manager' && msg !== HOST_RUNNER_DOWN;
      return reply.code(400).send({ error: notRoot ? `${msg}. The Host Shell user is not root: install the missing package as root (zsh, git, curl), then retry.` : msg });
    }
    try {
      // data/local-shell.json, never config.json: under the server sandbox the repo
      // folder is read-only, and the choice must survive a restart in every mode.
      localShellStore?.write(shell);
      config.localShell = shell;
    } catch (e) {
      // Under the sandbox data/ is the only writable place: an EACCES or ENOSPC
      // there must reach the journal. The client keeps the generic line.
      log(`[tmuxifier] could not save the Host Shell choice: ${String(e?.message || e).replace(/\s+/g, ' ')}`);
      return reply.code(500).send({ error: 'could not save config' });
    }
    // Opt-in Claude Code hook install on the host itself (spec 2026-08-02).
    // Strictly === true: absent/false touches nothing. A failed install is
    // reported, never promoted — the shell change above already persisted.
    const result = { ok: true };
    if (claudeHooks === true && localShellActions?.installAgentHooks) {
      result.agentHooks = await localShellActions.installAgentHooks();
      // The voice link rides the same knob on the host as on a box.
      result.voiceLink = localShellActions.installVoiceLink ? await localShellActions.installVoiceLink() : null;
      // So does the OSC 7501 pane reporter (Codex / Pi state).
      result.oscReporter = localShellActions.installOscReporter ? await localShellActions.installOscReporter() : null;
    }
    // Independent opt-in for the OpenCode reporter; same strict === true.
    if (opencodePlugin === true && localShellActions?.installOpencodePlugin) {
      result.opencodePlugin = await localShellActions.installOpencodePlugin();
    }
    return result;
  });

  app.post('/api/local-shell/reconnect', { preHandler: requireAuth }, async () => {
    if (sessions?.closeGroup) sessions.closeGroup(LOCAL_GROUP);
    // Kill the underlying tmux session so the next openLocal() creates a fresh
    // session with the current shell framework, not reattach to the old one.
    try { await killLocalSession(localSession); } catch {}
    return { ok: true };
  });

  app.register(async (scope) => {
    scope.get('/term', { websocket: true }, async (socket, req) => {
      if (!hasTrustedOrigin(req)) { socket.close(1008, 'forbidden origin'); return; }
      if (!admitSocket(socket, req)) return;
      // Track close/error synchronously before the first await: a client that
      // disconnects while localTmuxScope.ensure or store.getBox is in flight
      // fires 'close' before we reach open/attach, which would otherwise leak
      // the listener forever.
      let socketClosed = socket.readyState !== 1;
      let onSocketClose = null;
      // 'close' passes the close code; 'error' passes an Error, and the early
      // direct calls pass nothing — only the exact release code releases.
      const markClosed = (code) => {
        socketClosed = true;
        if (onSocketClose) {
          const fn = onSocketClose;
          onSocketClose = null;
          fn(code === TERM_RELEASE_CODE);
        }
      };
      socket.once('close', markClosed);
      socket.once('error', markClosed);
      const onFrame = holdEarlyFrames(socket);
      const { box: boxId, cols, rows, mode } = req.query;

      // --- Local shell ---
      if (boxId === '__local__') {
        if (mode === 'provision') {
          socket.close(1008, 'provision not supported for local shell');
          return;
        }
        const size = { cols: Number(cols) || 80, rows: Number(rows) || 24 };

        // Ensure the tmux server lives in its own transient scope before the
        // pty attaches: if the pty's new-session -A auto-starts the server, it
        // lands in this service's cgroup and dies with the next restart.
        // ensure() never rejects — a host without systemd-run just falls back.
        const ensured = localTmuxScope ? await localTmuxScope.ensure(config.localShell) : null;
        if (socketClosed || socket.readyState !== 1) return;

        // user-manager: the session is created outside the sandbox and this
        // pty only attaches. A failed creation is one line naming the manual
        // step, never a shell created here (it would be confined).
        const attachOnly = config.hostRunner === 'user-manager';
        if (attachOnly && ensured?.error) {
          try { socket.send(ensured.error); } catch {}
          socket.close(1008, 'host shell unavailable');
          return;
        }

        let entry;
        try {
          entry = sessions.openLocal({
            key: localKey(req.query.client), shell: config.localShell, size,
            ...(attachOnly ? { attachOnly: true } : {}),
          });
        } catch (err) {
          const msg = err?.message || 'session error';
          try { socket.send(msg); } catch {}
          socket.close(1011);
          return;
        }

        const off = sessions.attach(entry, (d) => {
          try { if (socket.readyState === 1) socket.send(d); } catch {}
        });
        const offExit = sessions.onExit(entry, () => { try { socket.close(1000); } catch {} });
        onSocketClose = (release) => {
          if (typeof off === 'function') off();
          if (typeof offExit === 'function') offExit();
          // After off(): closeIfUnwatched counts the remaining listeners.
          if (release && sessions.closeIfUnwatched) sessions.closeIfUnwatched(entry);
          else sessions.detach(entry);
        };
        if (socketClosed || socket.readyState !== 1) { markClosed(); return; }
        onFrame((raw) => {
          if (socket.readyState !== 1) return; // closing: its session ended (sessionSockets.js)
          let msg; try { msg = JSON.parse(raw.toString()); } catch { return; }
          // Drop malformed frames: pty.write throws on non-strings, and that
          // throw would escape to the process-level handler (L9). Same for
          // non-numeric resize values.
          if (msg.t === 'i' && typeof msg.d === 'string') sessions.write(entry, msg.d);
          else if (msg.t === 'r' && Number.isFinite(msg.c) && Number.isFinite(msg.r)) sessions.resize(entry, { cols: msg.c, rows: msg.r });
        });
        return;
      }

      const box = await store.getBox(boxId);
      if (socketClosed || socket.readyState !== 1) return;
      if (!box) { socket.close(1008, 'unknown box'); return; }

      // --- Provision mode ---
      if (mode === 'provision') {
        const { ohMyTmux, ohMyZsh, ohMyBash, tools } = req.query;
        // Reject unknown ids outright — catalog ids are the only strings that
        // may reach the generated script (see resolveTools in boxActions.js).
        // A repeated `tools=` parses to an array: fail closed (like an unknown
        // id) rather than silently coercing it to '' and provisioning no tools.
        if (tools !== undefined && typeof tools !== 'string') {
          socket.close(1008, 'invalid tools');
          return;
        }
        let toolIds;
        try {
          toolIds = resolveTools(tools ?? '');
        } catch {
          socket.close(1008, 'invalid tools');
          return;
        }
        const script = buildEnsureTmuxRemote(box.sessionName, box.startupCommand, {
          installOhMyTmux: ohMyTmux === '1',
          installOhMyZsh: ohMyZsh === '1',
          installOhMyBash: ohMyBash === '1',
          tools: toolIds,
          // Same ordering rule as the non-interactive run: the session is
          // created by setupManager's ensureSession step once this finish has
          // been reported and any seeding has happened.
          createSession: false,
        });

        if (!sessions?.provision) {
          try { socket.send(JSON.stringify({ t: 'x', code: 1 })); } catch {}
          socket.close(1011);
          return;
        }

        let entry;
        try {
          entry = sessions.provision({ key: provisionKey(boxId), box, script });
        } catch (err) {
          const msg = err?.message || 'provision error';
          try { socket.send(msg); } catch {}
          socket.close(1011);
          return;
        }

        const off = sessions.attach(entry, (d) => {
          try { if (socket.readyState === 1) socket.send(d); } catch {}
        });
        const offExit = sessions.onExit(entry, () => {
          const code = entry.exitCode != null ? entry.exitCode : 1;
          try {
            if (socket.readyState === 1) socket.send(JSON.stringify({ t: 'x', code }));
          } catch {}
          // The interactive PTY is the setup job's manual-finish path. Report the
          // outcome to the manager (0 -> done; non-zero leaves needs-interactive).
          // No auto-rollback: a failed setup keeps the box (Retry / Remove in the UI).
          try { setupManager?.markInteractiveResult(boxId, code); } catch {}
          try { socket.close(1000); } catch {}
        });
        onSocketClose = () => {
          if (typeof off === 'function') off();
          if (typeof offExit === 'function') offExit();
          // Kill the PTY only if this was the last socket watching the entry —
          // a replacement socket (same provision:<boxId> key) may be attached.
          if (sessions.closeIfUnwatched) sessions.closeIfUnwatched(entry);
          else sessions.close(entry);
        };
        if (socketClosed || socket.readyState !== 1) { markClosed(); return; }
        onFrame((raw) => {
          if (socket.readyState !== 1) return; // closing: its session ended (sessionSockets.js)
          let msg; try { msg = JSON.parse(raw.toString()); } catch { return; }
          if (msg.t === 'i' && typeof msg.d === 'string') sessions.write(entry, msg.d);
        });
        return;
      }

      // --- Interactive mode (existing) ---
      // A shell reads its rc files once, at startup: a terminal opened while
      // setup is still running gets an environment predating the seeded
      // credentials and the installed tools. Only 'running' gates — parked and
      // failed jobs must stay reachable — and provision mode above is
      // deliberately ungated so the interactive finish still works.
      if (setupManager?.currentForBox(boxId)?.status === 'running') {
        socket.close(1008, 'setting up');
        return;
      }

      // Per-pane session override (duplicate panes): strict-validated and
      // REJECTED on mismatch — the create/kill routes' posture, never
      // sanitizeSession's silent rewrite. Absent = the stored name, so every
      // existing client is byte-for-byte unaffected.
      const requestedSession = req.query.session;
      if (requestedSession !== undefined
        && (typeof requestedSession !== 'string' || !SESSION_NAME_RE.test(requestedSession))) {
        socket.close(1008, 'invalid session');
        return;
      }
      const size = { cols: Number(cols) || 80, rows: Number(rows) || 24 };

      let entry;
      try {
        // Keyed per viewer, not per box: each browser gets its own ssh and its
        // own `tmux attach`, so tmux sizes each client's screen itself instead
        // of Tmuxifier mirroring one screen at one size to all of them. The
        // client id is stable across that browser's reconnects, so the grace
        // window still hands the same PTY back.
        // The terminal creates only the box's own session and its duplicates
        // (terminalOwnsSession). A pane pointed anywhere else, at a worker's
        // session or one the operator made, attaches and never creates: when
        // that session has ended the pane is told so below, instead of a plain
        // shell appearing on the box under the old name.
        // No override is the box's own session by definition, whatever the
        // record holds, so only an explicit name can be attach-only.
        const session = requestedSession || box.sessionName;
        const attachOnly = requestedSession !== undefined && !terminalOwnsSession(box.sessionName, requestedSession);
        entry = sessions.open({ key: terminalKey(boxId, req.query.client), box, session, size, attachOnly });
      } catch (err) {
        const msg = err?.message || 'session error';
        try { socket.send(msg); } catch {}
        socket.close(1011);
        return;
      }

      // Opening a box is explicit engagement — clear any probe backoff so the
      // dot re-checks promptly instead of waiting out the 5m floor. The last
      // verdict stays: opening a pane has taught us nothing about the box, and
      // a pane that keeps retrying a dead one reaches this line every attempt.
      if (statusChecker?.resetBackoff) statusChecker.resetBackoff(boxId, { keepVerdict: true });

      const off = sessions.attach(entry, (d) => {
        try { if (socket.readyState === 1) socket.send(d); } catch { /* socket closing */ }
      });
      // An attach-only client that found no such session says so with its own
      // close code: the browser puts the pane back on the box's own session
      // and does not retry. Every other exit is the ordinary close (a session
      // that ended while attached exits 0; the reconnect that follows is what
      // finds it gone).
      const offExit = sessions.onExit(entry, () => {
        try {
          if (entry.attachOnly && entry.exitCode === ATTACH_NO_SESSION_EXIT) socket.close(TERM_NO_SESSION_CODE, 'no session');
          else socket.close(1000);
        } catch {}
      });
      onSocketClose = (release) => {
        if (typeof off === 'function') off();
        if (typeof offExit === 'function') offExit();
        // A release close (the pane is being replaced) drops the PTY now unless
        // another socket on the same viewer key still watches it; any other
        // close keeps it for the grace window a reload reattaches within.
        // After off(): closeIfUnwatched counts the remaining listeners.
        if (release && sessions.closeIfUnwatched) sessions.closeIfUnwatched(entry);
        else sessions.detach(entry);
      };
      if (socketClosed || socket.readyState !== 1) { markClosed(); return; }
      onFrame((raw) => {
        if (socket.readyState !== 1) return; // closing: its session ended (sessionSockets.js)
        let msg; try { msg = JSON.parse(raw.toString()); } catch { return; }
        if (msg.t === 'i' && typeof msg.d === 'string') sessions.write(entry, msg.d);
        else if (msg.t === 'r' && Number.isFinite(msg.c) && Number.isFinite(msg.r)) sessions.resize(entry, { cols: msg.c, rows: msg.r });
      });
    });

    // Voice link (spec 2026-09-04): the browser mic, as 16 kHz S16 mono
    // frames, into the box's default capture device via voiceLinks.js. Same
    // auth and setup gate as /term; __local__ is the host's own writer.
    // Binary frames only — a text frame from the client is ignored.
    scope.get('/voice-link', { websocket: true }, async (socket, req) => {
      if (!hasTrustedOrigin(req)) { socket.close(1008, 'forbidden origin'); return; }
      if (!admitSocket(socket, req)) return;
      if (!voiceLinks) { socket.close(1011, 'voice link unavailable'); return; }
      let socketClosed = socket.readyState !== 1;
      let onSocketClose = null;
      const markClosed = () => {
        socketClosed = true;
        if (onSocketClose) {
          const fn = onSocketClose;
          onSocketClose = null;
          fn();
        }
      };
      socket.once('close', markClosed);
      socket.once('error', markClosed);
      const boxId = String(req.query.box || '');
      const box = boxId === '__local__' ? null : await store.getBox(boxId);
      if (socketClosed || socket.readyState !== 1) return;
      if (boxId !== '__local__' && !box) { socket.close(1008, 'unknown box'); return; }
      if (box && setupManager?.currentForBox(boxId)?.status === 'running') {
        socket.close(1008, 'setting up');
        return;
      }
      const link = voiceLinks.open(boxId, box, {
        onReady: () => { try { if (socket.readyState === 1) socket.send('ready'); } catch {} },
        onClose: (code, reason) => { try { socket.close(code, reason); } catch {} },
      });
      onSocketClose = () => link.close(1000, 'closed');
      if (socketClosed || socket.readyState !== 1) { markClosed(); return; }
      socket.on('message', (raw, isBinary) => {
        if (socket.readyState !== 1) return; // closing: its session ended (sessionSockets.js)
        if (isBinary) link.write(raw);
      });
    });

    // Real-time nudges (liveHub.js): "box X changed", nothing more. The tab
    // answers by fetching that box through the ordinary routes. Browser
    // sessions only — admitSocket is the cookie check, so a device token cannot
    // open it — with the same Origin gate as /term. One-way: no message
    // listener is attached, so whatever a tab sends is dropped unread.
    scope.get('/live', { websocket: true }, (socket, req) => {
      if (!hasTrustedOrigin(req)) { socket.close(1008, 'forbidden origin'); return; }
      if (!admitSocket(socket, req)) return;
      if (!liveHub) { socket.close(1011, 'live unavailable'); return; }
      const client = {
        send: (text) => { if (socket.readyState === 1) socket.send(text); },
        ping: () => { if (socket.readyState === 1) socket.ping(); },
        close: (code, reason) => socket.close(code, reason),
        terminate: () => socket.terminate(),
      };
      const remove = liveHub.add(client);
      if (!remove) { socket.close(1013, 'too many live clients'); return; }
      socket.on('pong', () => liveHub.alive(client));
      socket.once('close', remove);
      socket.once('error', remove);
    });
  });

  return app;
}
