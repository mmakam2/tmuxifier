import path from 'node:path';
import { readEnvFile } from './envFile.js';
import { readConfigFile } from './configFile.js';
import { isSecureUrl } from './oidcAuth.js';
import { isKnownHostsPath } from './sshCommand.js';

const DEFAULTS = {
  bindAddress: '127.0.0.1',
  port: 7437,
  graceSeconds: 45,
  hostKeyPolicy: 'accept-new',
  passwordHash: '',
  cookieSecret: '',
  localShell: 'none',
  // Where this server's own local execution (the Host Shell, local tmux, the status
  // probe's local half) runs: `direct` in this process, as today; `user-manager` through
  // the user's systemd manager, for a sandboxed non-root service. The shipped unit sets
  // `user-manager`; the default keeps every other deployment as it was.
  hostRunner: 'direct',
  // Terminal (xterm) font. termFont is undefined by default → the browser uses
  // the bundled font stack; a configured name is prepended to it client-side.
  // Validated/normalized below so an unsafe or out-of-range value falls back.
  termFont: undefined,
  termFontSize: 12,
  // claude setup-token output for seeding boxes — see docs/superpowers/specs/2026-07-18-ai-auth-seeding-design.md
  claudeOauthToken: null,
  // Probe at most this many boxes at once on /api/status. A small batch keeps
  // Tmuxifier from opening the whole fleet's SSH connections simultaneously,
  // which rate-limiters/IPS on the path read as a brute-force burst.
  statusConcurrency: 4,
  // How often (ms) the single server-side loop re-probes every box. Status is
  // polled here once per interval regardless of how many dashboard tabs are open,
  // so the SSH connection rate no longer scales with tab count. See statusPoller.js.
  statusPollMs: 30000,
  // Real-time agent state: one resident ssh stream per reachable box that
  // reports marker changes between two status sweeps (agentWatch.js). Off
  // leaves agent state on the statusPollMs cadence, as before.
  agentWatch: true,
  // Agent messaging (agentMail*.js): the per-box mail listeners, their forwards
  // onto the boxes, and the mail store. Off constructs none of it.
  agentMail: true,
  // Files attached to agent messages (agentMailFiles.js): the most one file may be, in MB, and the
  // most all attached files may hold on the server together, in GB.
  agentMailFileMaxMb: 25,
  agentMailFilesMaxGb: 5,
  // How often the server sweeps the dashboard's service tiles (HTTP/TCP
  // liveness). Same single-loop rationale as statusPollMs. See serviceChecker.js.
  servicePollMs: 30000,
  // ssh ControlPersist (seconds): how long a multiplexed master lingers after
  // its last use. Longer means cold-connect bursts (which trigger the blocks
  // above) happen far less often.
  controlPersist: 600,
  // Fleet Command: run one command across many boxes as a single pollable job.
  // Concurrency shares the status rationale — never open the whole fleet's SSH
  // connections at once.
  fleetConcurrency: 4,
  fleetTimeoutMs: 15000,       // per-box ssh exec timeout (ms)
  fleetMaxJobs: 50,            // retained job history; older jobs are pruned
  fleetMaxOutputBytes: 65536,  // per-stream capture cap per box (64 KiB)
  // Box health history + in-app events. The status poll already collects
  // CPU/mem/disk every statusPollMs; keep a rolling per-box series (maxSamples)
  // and an edge-triggered events log (maxEvents, persisted). Thresholds drive
  // the "metric crossed a limit" events with a hysteresis clear margin.
  healthHistoryMax: 120,   // samples retained per box (~1h at 30s)
  healthEventsMax: 200,    // events retained in data/health-events.json
  healthCpuWarnPct: 90,
  healthMemWarnPct: 90,
  healthDiskWarnPct: 90,
  healthThresholdHysteresisPct: 5,
  // Proxmox LXC provisioning (Phase 1). Poll cadence for PVE task progress, per-request
  // and overall-provision timeouts, DHCP-lease discovery window, and retained job history.
  pvePollMs: 1500,
  pveTimeoutMs: 15000,
  pveProvisionTimeoutMs: 600000,
  pveLeaseTimeoutMs: 60000,
  pveMaxJobs: 50,
  // Terminal file upload (paste/drag-drop): max accepted body size in MB.
  uploadMaxMb: 25,
  // Voice dictation. Off unless both a whisper binary and a model are
  // configured — stage 1 sets these from `npm run setup-voice`.
  whisperBin: undefined,
  whisperModel: undefined,
  voiceIdleMs: 600000,
  voiceMaxMb: 8,
  voiceMaxSeconds: 120,
  voiceOff: false,
  // WebAuthn passkeys. rpId is resolved below (see resolveRpId); the kill switch
  // is the .env break-glass that forces the stored passkey-only flag off.
  rpId: undefined,
  passkeyOnlyKillSwitch: undefined,
  // Passkey approval for the host's own `sudo` (hostSudo.js): the relay and its three browser
  // routes. Off unless switched on, and switching it on changes nothing about `sudo` by itself:
  // the root-side helper and PAM line (docs/DEPLOY.md) are separate steps.
  hostSudoApproval: false,
  // Android app push notifications: path to a Firebase service-account JSON.
  // Unset = feature off. See fcmPush.js.
  fcmCredentials: undefined,
  fcmAppConfig: undefined,
};

function clean(obj) {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));
}

function parseEmails(value) {
  const arr = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
  return arr.map((s) => String(s).trim().toLowerCase()).filter(Boolean);
}

function normalizePublicUrl(value) {
  const s = String(value || '').trim().replace(/\/+$/, '');
  if (!s) return undefined;
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`;
}

// A WebAuthn Relying Party id must be a domain name — never an IP literal. Each
// label is 1-63 chars of letters/digits/hyphen and cannot start or end with a
// hyphen; the whole name is at most 253 chars.
const RP_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

function isValidRpId(host) {
  if (!host || host.length > 253) return false;
  if (!RP_ID_RE.test(host)) return false;
  // An all-numeric label chain is an IPv4 literal. IPv6 arrives from
  // URL.hostname wrapped in brackets and already fails RP_ID_RE.
  if (/^\d+(\.\d+)*$/.test(host)) return false;
  return true;
}

// The hostname passkeys are bound to. A passkey enrolled under one RP id is
// unusable under another, so this is derived from the URL the browser already
// uses rather than invented. An explicit value that cannot work is a hard
// error; a derived one that cannot work just disables the feature.
export function resolveRpId({ explicit, publicUrl }) {
  const stated = String(explicit ?? '').trim().toLowerCase();
  if (stated) {
    return isValidRpId(stated)
      ? { rpId: stated, error: null }
      : { rpId: null, error: `TMUXIFIER_RP_ID must be a domain name, not an IP address or URL: ${stated}` };
  }
  let host = '';
  try { host = publicUrl ? new URL(publicUrl).hostname.toLowerCase() : ''; } catch { host = ''; }
  if (!host) return { rpId: 'localhost', error: null };
  return { rpId: isValidRpId(host) ? host : null, error: null };
}

const OIDC_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const TRUTHY_RE = /^(on|true|1|yes)$/i;

const str = (v) => (v === undefined || v === null ? '' : String(v).trim());

// Builds the normalized OIDC provider list. An env id list, when set, defines
// the providers and their order; otherwise the config.json array does. Each
// field comes from the config.json entry of that id, overridden per field by
// TMUXIFIER_OIDC_<ID>_*. Values are not validated here (requiredConfigError does).
export function parseOidcProviders({ env = {}, fileProviders, googleClientId, googleClientSecret, allowedEmails = [] } = {}) {
  const warnings = [];
  const globalEmails = parseEmails(allowedEmails);
  const fileList = Array.isArray(fileProviders)
    ? fileProviders.filter((p) => p && typeof p === 'object')
    : [];
  const fileById = new Map(fileList.map((p) => [str(p.id), p]));
  const envIds = str(env.TMUXIFIER_OIDC_PROVIDERS).split(',').map((x) => x.trim()).filter(Boolean);
  const ids = envIds.length ? envIds : fileList.map((p) => str(p.id));
  if (envIds.length) {
    for (const id of fileById.keys()) {
      if (!envIds.includes(id)) {
        warnings.push(`config.json oidcProviders entry "${id}" ignored: not listed in TMUXIFIER_OIDC_PROVIDERS`);
      }
    }
  }
  const providers = ids.map((id) => {
    const f = fileById.get(id) ?? {};
    const k = `TMUXIFIER_OIDC_${id.toUpperCase().replace(/-/g, '_')}_`;
    const pick = (suffix, fileVal) => {
      const v = env[k + suffix];
      return v !== undefined && v !== '' ? str(v) : str(fileVal);
    };
    const unverifiedEnv = env[k + 'ALLOW_UNVERIFIED_EMAIL'];
    const allowUnverifiedEmail = unverifiedEnv !== undefined && unverifiedEnv !== ''
      ? TRUTHY_RE.test(str(unverifiedEnv))
      : typeof f.allowUnverifiedEmail === 'boolean'
        ? f.allowUnverifiedEmail
        : TRUTHY_RE.test(str(f.allowUnverifiedEmail));
    const envEmails = parseEmails(env[k + 'ALLOWED_EMAILS']);
    const ownEmails = envEmails.length ? envEmails : parseEmails(f.allowedEmails);
    return {
      id,
      label: pick('LABEL', f.label) || id,
      issuer: pick('ISSUER', f.issuer),
      clientId: pick('CLIENT_ID', f.clientId),
      clientSecret: pick('CLIENT_SECRET', f.clientSecret),
      allowUnverifiedEmail,
      legacyGoogle: false,
      allowedEmails: ownEmails.length ? ownEmails : globalEmails,
    };
  });
  if (str(googleClientId) || str(googleClientSecret)) {
    if (providers.some((p) => p.id === 'google')) {
      warnings.push('legacy Google keys (TMUXIFIER_OAUTH_CLIENT_ID/_SECRET, TMUXIFIER_GOOGLE_CLIENT_ID/_SECRET, googleClientId/googleClientSecret) ignored: an explicit "google" provider is configured');
    } else {
      providers.push({
        id: 'google',
        label: 'Google',
        issuer: 'https://accounts.google.com',
        clientId: str(googleClientId),
        clientSecret: str(googleClientSecret),
        allowUnverifiedEmail: false,
        legacyGoogle: true,
        allowedEmails: globalEmails,
      });
    }
  }
  return { providers, warnings };
}

export function loadConfig(overrides = {}, { env = process.env, cwd = process.cwd() } = {}) {
  const fileCfg = readConfigFile(path.join(cwd, 'config.json'));
  // Keep Tmuxifier self-contained: a repo-local .env supplies TMUXIFIER_* values
  // so nothing needs to live in the shell. Real shell env still wins, so an
  // explicitly exported variable overrides the file (12-factor friendly).
  const e = { ...readEnvFile(path.join(cwd, '.env')), ...env };
  const envCfg = clean({
    bindAddress: e.TMUXIFIER_BIND,
    port: e.TMUXIFIER_PORT ? Number(e.TMUXIFIER_PORT) : undefined,
    graceSeconds: e.TMUXIFIER_GRACE ? Number(e.TMUXIFIER_GRACE) : undefined,
    statusConcurrency: e.TMUXIFIER_STATUS_CONCURRENCY ? Number(e.TMUXIFIER_STATUS_CONCURRENCY) : undefined,
    statusPollMs: e.TMUXIFIER_STATUS_POLL_MS ? Number(e.TMUXIFIER_STATUS_POLL_MS) : undefined,
    agentWatch: e.TMUXIFIER_AGENT_WATCH,
    agentMail: e.TMUXIFIER_AGENT_MAIL,
    agentMailFileMaxMb: e.TMUXIFIER_AGENT_MAIL_FILE_MAX_MB ? Number(e.TMUXIFIER_AGENT_MAIL_FILE_MAX_MB) : undefined,
    agentMailFilesMaxGb: e.TMUXIFIER_AGENT_MAIL_FILES_MAX_GB ? Number(e.TMUXIFIER_AGENT_MAIL_FILES_MAX_GB) : undefined,
    hostRunner: e.TMUXIFIER_HOST_RUNNER,
    servicePollMs: e.TMUXIFIER_SERVICE_POLL_MS ? Number(e.TMUXIFIER_SERVICE_POLL_MS) : undefined,
    controlPersist: e.TMUXIFIER_CONTROL_PERSIST ? Number(e.TMUXIFIER_CONTROL_PERSIST) : undefined,
    fleetConcurrency: e.TMUXIFIER_FLEET_CONCURRENCY ? Number(e.TMUXIFIER_FLEET_CONCURRENCY) : undefined,
    fleetTimeoutMs: e.TMUXIFIER_FLEET_TIMEOUT_MS ? Number(e.TMUXIFIER_FLEET_TIMEOUT_MS) : undefined,
    fleetMaxJobs: e.TMUXIFIER_FLEET_MAX_JOBS ? Number(e.TMUXIFIER_FLEET_MAX_JOBS) : undefined,
    fleetMaxOutputBytes: e.TMUXIFIER_FLEET_MAX_OUTPUT_BYTES ? Number(e.TMUXIFIER_FLEET_MAX_OUTPUT_BYTES) : undefined,
    healthHistoryMax: e.TMUXIFIER_HEALTH_HISTORY_MAX ? Number(e.TMUXIFIER_HEALTH_HISTORY_MAX) : undefined,
    healthEventsMax: e.TMUXIFIER_HEALTH_EVENTS_MAX ? Number(e.TMUXIFIER_HEALTH_EVENTS_MAX) : undefined,
    healthCpuWarnPct: e.TMUXIFIER_HEALTH_CPU_WARN_PCT ? Number(e.TMUXIFIER_HEALTH_CPU_WARN_PCT) : undefined,
    healthMemWarnPct: e.TMUXIFIER_HEALTH_MEM_WARN_PCT ? Number(e.TMUXIFIER_HEALTH_MEM_WARN_PCT) : undefined,
    healthDiskWarnPct: e.TMUXIFIER_HEALTH_DISK_WARN_PCT ? Number(e.TMUXIFIER_HEALTH_DISK_WARN_PCT) : undefined,
    healthThresholdHysteresisPct: e.TMUXIFIER_HEALTH_HYSTERESIS_PCT ? Number(e.TMUXIFIER_HEALTH_HYSTERESIS_PCT) : undefined,
    pvePollMs: e.TMUXIFIER_PVE_POLL_MS ? Number(e.TMUXIFIER_PVE_POLL_MS) : undefined,
    pveTimeoutMs: e.TMUXIFIER_PVE_TIMEOUT_MS ? Number(e.TMUXIFIER_PVE_TIMEOUT_MS) : undefined,
    pveProvisionTimeoutMs: e.TMUXIFIER_PVE_PROVISION_TIMEOUT_MS ? Number(e.TMUXIFIER_PVE_PROVISION_TIMEOUT_MS) : undefined,
    pveLeaseTimeoutMs: e.TMUXIFIER_PVE_LEASE_TIMEOUT_MS ? Number(e.TMUXIFIER_PVE_LEASE_TIMEOUT_MS) : undefined,
    pveMaxJobs: e.TMUXIFIER_PVE_MAX_JOBS ? Number(e.TMUXIFIER_PVE_MAX_JOBS) : undefined,
    pveDefaultPubKeyPath: e.TMUXIFIER_PVE_DEFAULT_PUBKEY, // undefined → auto-detect ~/.ssh/*.pub
    hostKeyPolicy: e.TMUXIFIER_HOSTKEY_POLICY,
    trustProxy: e.TMUXIFIER_TRUST_PROXY,
    authMode: e.TMUXIFIER_AUTH_MODE,
    rpId: e.TMUXIFIER_RP_ID,
    passkeyOnlyKillSwitch: e.TMUXIFIER_PASSKEY_ONLY,
    hostSudoApproval: e.TMUXIFIER_HOST_SUDO_APPROVAL,
    publicUrl: e.TMUXIFIER_BASE_EXTERNAL_URL ?? e.TMUXIFIER_PUBLIC_URL,
    googleClientId: e.TMUXIFIER_OAUTH_CLIENT_ID ?? e.TMUXIFIER_GOOGLE_CLIENT_ID,
    googleClientSecret: e.TMUXIFIER_OAUTH_CLIENT_SECRET ?? e.TMUXIFIER_GOOGLE_CLIENT_SECRET,
    allowedEmails: e.TMUXIFIER_ALLOWED_EMAILS,
    passwordHash: e.TMUXIFIER_PASSWORD_HASH,
    cookieSecret: e.TMUXIFIER_COOKIE_SECRET,
    dataDir: e.TMUXIFIER_DATA_DIR,
    controlDir: e.TMUXIFIER_CONTROL_DIR,
    sshConfigFile: e.TMUXIFIER_SSH_CONFIG,
    tlsCert: e.TMUXIFIER_TLS_CERT,
    tlsKey: e.TMUXIFIER_TLS_KEY,
    termFont: e.TMUXIFIER_TERM_FONT,
    fcmCredentials: e.TMUXIFIER_FCM_CREDENTIALS,
    fcmAppConfig: e.TMUXIFIER_FCM_APP_CONFIG,
    termFontSize: e.TMUXIFIER_TERM_FONT_SIZE ? Number(e.TMUXIFIER_TERM_FONT_SIZE) : undefined,
    claudeOauthToken: e.TMUXIFIER_CLAUDE_OAUTH_TOKEN && e.TMUXIFIER_CLAUDE_OAUTH_TOKEN.trim() ? e.TMUXIFIER_CLAUDE_OAUTH_TOKEN.trim() : undefined,
    uploadMaxMb: e.TMUXIFIER_UPLOAD_MAX_MB ? Number(e.TMUXIFIER_UPLOAD_MAX_MB) : undefined,
    whisperBin: e.TMUXIFIER_WHISPER_BIN,
    whisperModel: e.TMUXIFIER_WHISPER_MODEL,
    voiceIdleMs: e.TMUXIFIER_VOICE_IDLE_MS ? Number(e.TMUXIFIER_VOICE_IDLE_MS) : undefined,
    voiceMaxMb: e.TMUXIFIER_VOICE_MAX_MB ? Number(e.TMUXIFIER_VOICE_MAX_MB) : undefined,
    voiceMaxSeconds: e.TMUXIFIER_VOICE_MAX_SECONDS ? Number(e.TMUXIFIER_VOICE_MAX_SECONDS) : undefined,
    // Break-glass: an operator can make voice impossible regardless of what is
    // installed, mirroring TMUXIFIER_PASSKEY_ONLY=off. Trimming and boolean
    // handling are done post-merge below, like passkeyOnlyKillSwitch.
    voiceOff: e.TMUXIFIER_VOICE,
  });
  const merged = { ...DEFAULTS, ...clean(fileCfg), ...envCfg, ...clean(overrides) };
  // Every numeric knob is clamped to a sane range; a non-numeric or
  // out-of-range value falls back to the default rather than passing through
  // (TMUXIFIER_PORT=7437x would listen on NaN; TMUXIFIER_STATUS_POLL_MS=0
  // would hot-loop SSH probes against the whole fleet). Ranges are generous —
  // the goal is catching typos and pathological zeros, not policing tuning.
  const clampInt = (v, lo, hi, dflt) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= lo && n <= hi ? Math.round(n) : dflt;
  };
  merged.port = clampInt(merged.port, 1, 65535, DEFAULTS.port);
  merged.graceSeconds = clampInt(merged.graceSeconds, 0, 86400, DEFAULTS.graceSeconds);
  merged.statusConcurrency = clampInt(merged.statusConcurrency, 1, 100, DEFAULTS.statusConcurrency);
  merged.statusPollMs = clampInt(merged.statusPollMs, 1000, 86400000, DEFAULTS.statusPollMs);
  // On unless switched off. A real boolean (config.json, overrides) passes
  // through; a string is off only for the usual negative words, so a typo
  // never silently disables it.
  merged.agentWatch = typeof merged.agentWatch === 'boolean'
    ? merged.agentWatch
    : !/^(off|false|0|no)$/i.test(String(merged.agentWatch ?? '').trim());
  // Same parsing as agentWatch.
  merged.agentMail = typeof merged.agentMail === 'boolean'
    ? merged.agentMail
    : !/^(off|false|0|no)$/i.test(String(merged.agentMail ?? '').trim());
  // The mail hub and its listeners refuse to start on anything but positive whole numbers of
  // bytes, so both limits are clamped (out of range or non-numeric: the default) before they are derived.
  merged.agentMailFileMaxMb = clampInt(merged.agentMailFileMaxMb, 1, 100, DEFAULTS.agentMailFileMaxMb);
  merged.agentMailFileMaxBytes = merged.agentMailFileMaxMb * 1024 * 1024;
  merged.agentMailFilesMaxGb = clampInt(merged.agentMailFilesMaxGb, 1, 100, DEFAULTS.agentMailFilesMaxGb);
  merged.agentMailFilesMaxBytes = merged.agentMailFilesMaxGb * 1024 * 1024 * 1024;
  merged.servicePollMs = clampInt(merged.servicePollMs, 5000, 86400000, DEFAULTS.servicePollMs);
  merged.controlPersist = clampInt(merged.controlPersist, 0, 604800, DEFAULTS.controlPersist); // 0 = ssh "keep forever"
  merged.fleetConcurrency = clampInt(merged.fleetConcurrency, 1, 100, DEFAULTS.fleetConcurrency);
  merged.fleetTimeoutMs = clampInt(merged.fleetTimeoutMs, 100, 86400000, DEFAULTS.fleetTimeoutMs);
  merged.fleetMaxJobs = clampInt(merged.fleetMaxJobs, 1, 10000, DEFAULTS.fleetMaxJobs);
  merged.fleetMaxOutputBytes = clampInt(merged.fleetMaxOutputBytes, 256, 134217728, DEFAULTS.fleetMaxOutputBytes);
  merged.pvePollMs = clampInt(merged.pvePollMs, 100, 600000, DEFAULTS.pvePollMs);
  merged.pveTimeoutMs = clampInt(merged.pveTimeoutMs, 500, 600000, DEFAULTS.pveTimeoutMs);
  merged.pveProvisionTimeoutMs = clampInt(merged.pveProvisionTimeoutMs, 1000, 86400000, DEFAULTS.pveProvisionTimeoutMs);
  merged.pveLeaseTimeoutMs = clampInt(merged.pveLeaseTimeoutMs, 0, 3600000, DEFAULTS.pveLeaseTimeoutMs); // 0 = don't wait for DHCP
  merged.pveMaxJobs = clampInt(merged.pveMaxJobs, 1, 10000, DEFAULTS.pveMaxJobs);
  merged.uploadMaxMb = clampInt(merged.uploadMaxMb, 1, 1024, DEFAULTS.uploadMaxMb);
  merged.uploadMaxBytes = merged.uploadMaxMb * 1024 * 1024;
  merged.voiceMaxMb = clampInt(merged.voiceMaxMb, 1, 64, DEFAULTS.voiceMaxMb);
  merged.voiceMaxBytes = merged.voiceMaxMb * 1024 * 1024;
  merged.voiceMaxSeconds = clampInt(merged.voiceMaxSeconds, 5, 600, DEFAULTS.voiceMaxSeconds);
  merged.voiceIdleMs = clampInt(merged.voiceIdleMs, 30000, 3600000, DEFAULTS.voiceIdleMs);
  // whisperBin/whisperModel can arrive via config.json/overrides as well as
  // env, so trim and treat a whitespace-only value as unset here rather than
  // only in envCfg (mirrors claudeOauthToken's trim-and-treat-empty-as-unset
  // above) — otherwise "   " is truthy and voiceEnabled reports an unusable path.
  merged.whisperBin = String(merged.whisperBin ?? '').trim() || undefined;
  merged.whisperModel = String(merged.whisperModel ?? '').trim() || undefined;
  // voiceOff is the TMUXIFIER_VOICE=off hard kill switch. config.json (a
  // documented camelCase alternative to .env) and the overrides argument pass
  // values through raw, so this can already be a real boolean rather than a
  // string — the envCfg mapping above only normalizes the .env/shell-env string
  // form, so a string like "off" arriving via config.json/overrides bypassed
  // that regex entirely and `merged.voiceOff !== true` below saw "off" !== true
  // and never engaged. Same shape as passkeyOnlyKillSwitch's boolean-vs-string
  // handling: a real boolean is passed through unchanged; only a non-boolean
  // goes through the string-form parse.
  merged.voiceOff = typeof merged.voiceOff === 'boolean'
    ? merged.voiceOff
    : /^(off|0|false|no)$/i.test(String(merged.voiceOff ?? '').trim());
  // Requires both halves: a binary with no model (or the reverse) cannot
  // transcribe, and advertising voice to the client would only produce 503s.
  merged.voiceEnabled = Boolean(merged.whisperBin && merged.whisperModel) && merged.voiceOff !== true;
  merged.dataDir = merged.dataDir ?? path.join(cwd, 'data');
  // Directory for SSH ControlMaster sockets. Multiplexing every probe and
  // terminal for a box over one persistent connection keeps Tmuxifier from
  // hammering each box's sshd (and tripping MaxStartups / ban tools).
  merged.controlDir = merged.controlDir ?? path.join(merged.dataDir, 'cm');
  // Reverse-proxy support (Fastify trustProxy). Behind the TLS proxy/tunnel the
  // docs recommend, req.ip is the proxy's address for EVERY client unless the
  // X-Forwarded-For chain is trusted — per-IP login rate limiting would bucket
  // everyone together and any remote client could lock the real user out.
  // Accepts true, a hop count, or a comma-separated address/CIDR list; off by
  // default because trusting forwarded headers without a proxy lets clients
  // spoof their ip. undefined = disabled (Fastify default).
  merged.trustProxy = (() => {
    const v = merged.trustProxy;
    if (v === undefined || v === null || v === false) return undefined;
    if (v === true || typeof v === 'number') return v;
    const s = String(v).trim();
    if (!s || /^(false|no|off)$/i.test(s)) return undefined;
    if (/^(true|yes|on)$/i.test(s)) return true;
    if (/^\d+$/.test(s)) return Number(s);
    return s; // address/CIDR list, passed through to Fastify
  })();
  // Auth mode: password (default) or oidc. "oauth" and "google" are accepted aliases.
  merged.authMode = ['oidc', 'oauth', 'google'].includes(merged.authMode) ? 'oidc' : 'password';
  merged.publicUrl = normalizePublicUrl(merged.publicUrl);
  // rpId === null means passkeys are unavailable at this deployment (an
  // IP-addressed one). rpIdError is set only for an explicit unusable value.
  const rp = resolveRpId({ explicit: merged.rpId, publicUrl: merged.publicUrl });
  merged.rpId = rp.rpId;
  merged.rpIdError = rp.error;
  // config.json (a documented camelCase alternative to .env) passes values through raw, so
  // this can already be a real boolean rather than a string — String(true)/String(false) would
  // otherwise be tested against the off/0/no/false regex below and invert both directions
  // (true -> doesn't match -> false; false -> matches "false" -> true). A real boolean is
  // therefore passed through unchanged; only a non-boolean (.env is always a string) goes
  // through the string-form parse, which additionally accepts 0/no/false alongside "off".
  merged.passkeyOnlyKillSwitch = typeof merged.passkeyOnlyKillSwitch === 'boolean'
    ? merged.passkeyOnlyKillSwitch
    : /^(off|0|no|false)$/i.test(String(merged.passkeyOnlyKillSwitch ?? '').trim());
  // Off unless on: a real boolean (config.json, overrides) passes through, and a string is on
  // only for on/true/1/yes, so a typo never turns a root-facing feature on.
  merged.hostSudoApproval = typeof merged.hostSudoApproval === 'boolean'
    ? merged.hostSudoApproval
    : TRUTHY_RE.test(str(merged.hostSudoApproval));
  merged.allowedEmails = parseEmails(merged.allowedEmails);
  if (merged.authMode === 'oidc') {
    const parsed = parseOidcProviders({
      env: e,
      fileProviders: merged.oidcProviders,
      googleClientId: merged.googleClientId,
      googleClientSecret: merged.googleClientSecret,
      allowedEmails: merged.allowedEmails,
    });
    merged.oidcProviders = parsed.providers;
    merged.oidcConfigWarnings = parsed.warnings;
  } else {
    merged.oidcProviders = [];
    merged.oidcConfigWarnings = [];
  }
  // Mark the session cookie Secure when we serve HTTPS locally OR sit behind an
  // HTTPS public URL, for example a TLS-terminating Cloudflare tunnel.
  merged.secureCookie = !!(merged.tlsCert && merged.tlsKey) || /^https:/i.test(String(merged.publicUrl || ''));
  // Normalize localShell so invalid env/file values are coerced to 'none'
  // rather than being passed through unvalidated to the WebSocket handler.
  merged.localShell = ['none', 'omz', 'omb'].includes(merged.localShell) ? merged.localShell : 'none';
  // hostRunner is the opposite of localShell: an unknown value refuses to load rather than
  // coercing. A typo must not silently run in a mode the operator did not choose (a sandboxed
  // unit expecting `user-manager` would otherwise fall back to `direct`). Empty means unset.
  {
    const v = String(merged.hostRunner ?? '').trim().toLowerCase() || DEFAULTS.hostRunner;
    if (v !== 'direct' && v !== 'user-manager') {
      throw new Error('TMUXIFIER_HOST_RUNNER must be "direct" or "user-manager"');
    }
    merged.hostRunner = v;
  }
  // The server's own known_hosts. Under the sandboxed unit ~/.ssh is a read-only bind, so every
  // connecting ssh and the host-key forget are given this file instead (sshCommand.js
  // hostKeyArgs, knownHosts.js). It follows from the mode and the data directory and is not a
  // knob: `direct` (every root install) has none and keeps ~/.ssh/known_hosts, unchanged. ssh
  // would split or expand a path outside isKnownHostsPath, so such a folder refuses to load
  // rather than run with host keys recorded nowhere.
  delete merged.knownHostsFile;
  if (merged.hostRunner === 'user-manager') {
    const file = path.resolve(cwd, merged.dataDir, 'known_hosts');
    if (!isKnownHostsPath(file)) {
      throw new Error(`the server keeps its known_hosts at ${file}, which ssh cannot be given: the folder's path may hold only ASCII letters, digits and _ . @ + , - (no blank, % or $)`);
    }
    merged.knownHostsFile = file;
  }
  // Terminal font: a single family name on a CSS-injection-safe allowlist (no
  // quotes/commas/semicolons/braces). Anything else → undefined so the browser
  // keeps the bundled font. Size is clamped to a sane px range, default 12.
  const fontName = String(merged.termFont ?? '').trim();
  merged.termFont = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,63}$/.test(fontName) ? fontName : undefined;
  const fontSize = Number(merged.termFontSize);
  merged.termFontSize = Number.isFinite(fontSize) && fontSize >= 6 && fontSize <= 32 ? fontSize : 12;
  // Android push: a path or nothing — same trim-or-undefined treatment as
  // whisperBin/whisperModel above, so a config.json/overrides value gets the
  // same normalization as one arriving through .env.
  { const p = String(merged.fcmCredentials ?? '').trim(); merged.fcmCredentials = p || undefined; }
  { const p = String(merged.fcmAppConfig ?? '').trim(); merged.fcmAppConfig = p || undefined; }
  // Health knobs share the clampInt fallback-to-default behavior above.
  merged.healthHistoryMax = clampInt(merged.healthHistoryMax, 10, 5000, DEFAULTS.healthHistoryMax);
  merged.healthEventsMax = clampInt(merged.healthEventsMax, 10, 5000, DEFAULTS.healthEventsMax);
  merged.healthCpuWarnPct = clampInt(merged.healthCpuWarnPct, 1, 100, DEFAULTS.healthCpuWarnPct);
  merged.healthMemWarnPct = clampInt(merged.healthMemWarnPct, 1, 100, DEFAULTS.healthMemWarnPct);
  merged.healthDiskWarnPct = clampInt(merged.healthDiskWarnPct, 1, 100, DEFAULTS.healthDiskWarnPct);
  merged.healthThresholdHysteresisPct = clampInt(merged.healthThresholdHysteresisPct, 0, 50, DEFAULTS.healthThresholdHysteresisPct);
  return merged;
}

export function requiredConfigError(config) {
  if (!config.cookieSecret) {
    return 'Missing TMUXIFIER_COOKIE_SECRET. Run: npm run set-password (password mode) or npm run gen-secret (oauth mode).';
  }
  if (config.rpIdError) return config.rpIdError;
  if (config.authMode === 'oidc') {
    const providers = config.oidcProviders ?? [];
    if (providers.length === 0) {
      return 'OIDC auth mode requires: at least one provider (TMUXIFIER_OIDC_PROVIDERS with TMUXIFIER_OIDC_<ID>_ISSUER/_CLIENT_ID/_CLIENT_SECRET, or TMUXIFIER_OAUTH_CLIENT_ID/_SECRET for Google)';
    }
    const seen = new Set();
    for (const p of providers) {
      if (!OIDC_ID_RE.test(p.id)) return `OIDC provider id "${p.id}" is invalid: use lowercase letters, digits and hyphens (max 32, starting with a letter or digit)`;
      if (seen.has(p.id)) return `OIDC provider id "${p.id}" is listed more than once`;
      seen.add(p.id);
      if (!isSecureUrl(p.issuer)) return `OIDC provider "${p.id}" needs an absolute https:// issuer URL`;
      if (!p.clientId) return `OIDC provider "${p.id}" requires a client id`;
      if (!p.clientSecret) return `OIDC provider "${p.id}" requires a client secret`;
      if (!p.allowedEmails || p.allowedEmails.length === 0) {
        return `OIDC provider "${p.id}" has no allowed emails: set TMUXIFIER_OIDC_${p.id.toUpperCase().replace(/-/g, '_')}_ALLOWED_EMAILS or TMUXIFIER_ALLOWED_EMAILS`;
      }
    }
    const missing = [];
    if (!config.publicUrl) missing.push('TMUXIFIER_BASE_EXTERNAL_URL');
    return missing.length ? `OIDC auth mode requires: ${missing.join(', ')}` : null;
  }
  if (!config.passwordHash) return 'Tmuxifier is not configured. Run: npm run set-password';
  return null;
}

// The entrypoint's load. A config that refuses to load (an unknown TMUXIFIER_HOST_RUNNER, a
// config.json that is not JSON) is the operator's to fix, so it ends in one line with the
// message and no stack trace; the caller exits. Returns the config, or null after printing.
export function loadStartupConfig({ load = loadConfig, log = console.error } = {}) {
  try {
    return load();
  } catch (err) {
    log(err instanceof Error ? err.message : String(err));
    return null;
  }
}

// Startup check: OIDC warnings are logged first so they explain a fatal error.
export function reportConfig(config, log = console.error) {
  for (const w of config.oidcConfigWarnings ?? []) log(`OIDC config: ${w}`);
  return requiredConfigError(config);
}
