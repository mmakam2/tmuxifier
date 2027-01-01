# Configuration reference

Every option Tmuxifier reads, in one place. Part of the [Tmuxifier docs](../README.md) —
the [README's Configuration section](../README.md#configuration) covers the essentials.

All options are read from `.env` in the repo root (see `.env.example`). Each key can also be
set as a real shell environment variable, which **overrides** the file. Precedence, low to
high: built-in defaults → `config.json` → `.env` → shell environment.

## Full option table

| Key | Env / `.env` key | Default |
| --- | --- | --- |
| bind address | `TMUXIFIER_BIND` | `127.0.0.1` |
| port | `TMUXIFIER_PORT` | `7437` |
| grace seconds | `TMUXIFIER_GRACE` | `45` |
| host-key policy | `TMUXIFIER_HOSTKEY_POLICY` | `accept-new` |
| status probe concurrency | `TMUXIFIER_STATUS_CONCURRENCY` | `4` |
| status poll interval (ms) | `TMUXIFIER_STATUS_POLL_MS` | `30000` |
| real-time agent state (`on`/`off`) | `TMUXIFIER_AGENT_WATCH` | `on` |
| agent messaging (`off`, `false`, `0` or `no` removes it entirely; see [Agent messaging](agent-messaging.md)) | `TMUXIFIER_AGENT_MAIL` | `on` |
| largest file an agent may attach to a message (MB, 1 to 100; see [Sending files](agent-messaging.md#sending-files)) | `TMUXIFIER_AGENT_MAIL_FILE_MAX_MB` | `25` |
| most all attached files may hold on the host together (GB, 1 to 100; above it the oldest files' bytes are removed first, never one sent within the last hour) | `TMUXIFIER_AGENT_MAIL_FILES_MAX_GB` | `5` |
| where local execution runs (`direct`: in the server process, as before; `user-manager`: through the service user's systemd manager, for the sandboxed unit; any other value refuses to start; the shipped systemd unit sets `user-manager`, so set it there, not in `.env`) | `TMUXIFIER_HOST_RUNNER` | `direct` |
| service check sweep interval (ms, min 5000) | `TMUXIFIER_SERVICE_POLL_MS` | `30000` |
| SSH ControlPersist seconds | `TMUXIFIER_CONTROL_PERSIST` | `600` |
| terminal font family | `TMUXIFIER_TERM_FONT` | (bundled font) |
| terminal font size (px) | `TMUXIFIER_TERM_FONT_SIZE` | `12` |
| fleet command concurrency | `TMUXIFIER_FLEET_CONCURRENCY` | `4` |
| fleet per-box timeout (ms) | `TMUXIFIER_FLEET_TIMEOUT_MS` | `15000` |
| fleet job history kept | `TMUXIFIER_FLEET_MAX_JOBS` | `50` |
| fleet per-box output cap (bytes) | `TMUXIFIER_FLEET_MAX_OUTPUT_BYTES` | `65536` |
| health history samples/box | `TMUXIFIER_HEALTH_HISTORY_MAX` | `120` |
| health events retained | `TMUXIFIER_HEALTH_EVENTS_MAX` | `200` |
| health cpu/mem/disk warn % | `TMUXIFIER_HEALTH_{CPU,MEM,DISK}_WARN_PCT` | `90` |
| health threshold hysteresis % | `TMUXIFIER_HEALTH_HYSTERESIS_PCT` | `5` |
| Proxmox task poll interval (ms) | `TMUXIFIER_PVE_POLL_MS` | `1500` |
| Proxmox per-request timeout (ms) | `TMUXIFIER_PVE_TIMEOUT_MS` | `15000` |
| Proxmox provision timeout (ms) | `TMUXIFIER_PVE_PROVISION_TIMEOUT_MS` | `600000` |
| Proxmox DHCP-lease wait (ms) | `TMUXIFIER_PVE_LEASE_TIMEOUT_MS` | `60000` |
| Proxmox provision job history kept | `TMUXIFIER_PVE_MAX_JOBS` | `50` |
| Proxmox default management pubkey | `TMUXIFIER_PVE_DEFAULT_PUBKEY` | auto-detect `~/.ssh/id_{ed25519,rsa,ecdsa}` (the `.pub`, or derived from the private key) |
| trust reverse-proxy X-Forwarded-For | `TMUXIFIER_TRUST_PROXY` | off |
| auth mode (`password` or `oidc`; `oauth`/`google` are aliases) | `TMUXIFIER_AUTH_MODE` | `password` |
| password hash (password mode only; ignored in OIDC mode) | `TMUXIFIER_PASSWORD_HASH` | — (required in password mode) |
| cookie secret | `TMUXIFIER_COOKIE_SECRET` | — (required) |
| base external URL | `TMUXIFIER_BASE_EXTERNAL_URL` (legacy alias `TMUXIFIER_PUBLIC_URL`) | (none) |
| OIDC provider ids (ordered) | `TMUXIFIER_OIDC_PROVIDERS` | (none) |
| OIDC provider settings | `TMUXIFIER_OIDC_<ID>_{ISSUER,CLIENT_ID,CLIENT_SECRET,LABEL,ALLOW_UNVERIFIED_EMAIL,ALLOWED_EMAILS}` | (none) |
| legacy Google client id/secret | `TMUXIFIER_OAUTH_CLIENT_ID` / `_SECRET` (or `TMUXIFIER_GOOGLE_CLIENT_ID` / `_SECRET`) | (none) |
| allowed sign-in emails (fallback for providers without their own list) | `TMUXIFIER_ALLOWED_EMAILS` | (none) |
| passkey relying party id | `TMUXIFIER_RP_ID` | derived from base external URL, else `localhost` |
| passkey-only break-glass | `TMUXIFIER_PASSKEY_ONLY` | (unset) |
| passkey approval for `sudo` on the Tmuxifier host (`on`, `true`, `1` or `yes` turns it on; anything else leaves it off). It needs passkeys (a domain name, see `TMUXIFIER_RP_ID`) **and** the root-side install in [DEPLOY.md](DEPLOY.md#passkey-approval-for-sudo-optional); on its own it changes nothing about `sudo` | `TMUXIFIER_HOST_SUDO_APPROVAL` | `off` |
| data dir | `TMUXIFIER_DATA_DIR` | `<repo>/data` |
| control-socket dir | `TMUXIFIER_CONTROL_DIR` | `<dataDir>/cm` |
| ssh config for Tmuxifier SSH calls | `TMUXIFIER_SSH_CONFIG` | (none) |
| path to TLS cert (PEM file) | `TMUXIFIER_TLS_CERT` | (none → serves HTTP) |
| path to TLS key (PEM file) | `TMUXIFIER_TLS_KEY` | (none → serves HTTP) |
| terminal upload size limit (MB) | `TMUXIFIER_UPLOAD_MAX_MB` | `25` |
| whisper.cpp server binary path (escape hatch; pins the control in Settings → Voice) | `TMUXIFIER_WHISPER_BIN` | (none → use the vendored build) |
| whisper speech model path (escape hatch; pins the model picker in Settings → Voice) | `TMUXIFIER_WHISPER_MODEL` | (none → use the model chosen in Settings) |
| voice dictation kill switch | `TMUXIFIER_VOICE` | (unset) |
| whisper idle shutdown (ms) | `TMUXIFIER_VOICE_IDLE_MS` | `600000` |
| voice upload size limit (MB) | `TMUXIFIER_VOICE_MAX_MB` | `8` |
| voice dictation max length (s) | `TMUXIFIER_VOICE_MAX_SECONDS` | `120` |
| Claude Code OAuth token that AI auth seeding hands to boxes (a full-account credential) | `TMUXIFIER_CLAUDE_OAUTH_TOKEN` | (none) |
| Firebase service-account file for Android push (a path) | `TMUXIFIER_FCM_CREDENTIALS` | (none → no push) |
| Firebase client config served to enrolled devices (a path) | `TMUXIFIER_FCM_APP_CONFIG` | (none) |

The MCP server reads three settings of its own (`TMUXIFIER_MCP_URL`, `TMUXIFIER_MCP_TOKEN`,
`TMUXIFIER_MCP_INSECURE`), which the Tmuxifier server ignores: see [MCP server](mcp.md).

## Settings that name a file

Under the sandboxed systemd unit ([DEPLOY.md](DEPLOY.md#install-the-service)) the server sees the
repo folder and only a few parts of the service user's home (`~/.ssh` among them). A setting whose
value is a path must therefore name a file the sandbox can see: one **inside the repo folder**, or
under the service user's `~/.ssh` (the unit binds that directory); a path elsewhere under a home
directory is hidden from the server. These settings take a path:

- `TMUXIFIER_TLS_CERT` and `TMUXIFIER_TLS_KEY` (`tls/` is the usual place);
- `TMUXIFIER_FCM_CREDENTIALS` and `TMUXIFIER_FCM_APP_CONFIG` (for example under `data/`);
- `TMUXIFIER_WHISPER_BIN` and `TMUXIFIER_WHISPER_MODEL` (a pinned build or model);
- `TMUXIFIER_SSH_CONFIG` and `TMUXIFIER_PVE_DEFAULT_PUBKEY`.

Leave `TMUXIFIER_DATA_DIR` and `TMUXIFIER_CONTROL_DIR` at their defaults: the unit makes only
`<repo>/data` writable. An install that runs as root without the sandbox is not limited by any of
this. Inside the repo folder is also what the self-contained principle asks for: configuration,
secrets and state live there.

## TLS and reverse proxies

Set **both** `TMUXIFIER_TLS_CERT` and `TMUXIFIER_TLS_KEY` to serve HTTPS directly; when TLS is active
the session cookie is automatically marked `Secure`. An `https://` `TMUXIFIER_BASE_EXTERNAL_URL`
also marks it `Secure` for deployments behind a TLS-terminating proxy or tunnel.

When Tmuxifier sits behind a reverse proxy or tunnel, also set `TMUXIFIER_TRUST_PROXY` (`true`, a
hop count, or a comma-separated address/CIDR list) so login rate limiting sees each client's real
IP from `X-Forwarded-For` instead of bucketing everyone under the proxy's address. Leave it unset
when clients connect directly — trusting forwarded headers from a non-proxy lets them spoof
their IP.

## config.json

As an alternative to `.env`, a `config.json` in the repo root works too, using camelCase keys
(`passwordHash`, `cookieSecret`, `bindAddress`, `port`, `graceSeconds`, `hostKeyPolicy`, `trustProxy`,
`statusConcurrency`, `statusPollMs`, `agentWatch`, `agentMail`, `agentMailFileMaxMb`, `agentMailFilesMaxGb`, `servicePollMs`, `controlPersist`, `termFont`, `termFontSize`, `fleetConcurrency`, `fleetTimeoutMs`,
`fleetMaxJobs`, `fleetMaxOutputBytes`, `healthHistoryMax`, `healthEventsMax`, `healthCpuWarnPct`,
`healthMemWarnPct`, `healthDiskWarnPct`, `healthThresholdHysteresisPct`, `pvePollMs`, `pveTimeoutMs`, `pveProvisionTimeoutMs`,
`pveLeaseTimeoutMs`, `pveMaxJobs`, `pveDefaultPubKeyPath`, `authMode`, `publicUrl`, `rpId`,
`passkeyOnlyKillSwitch`, `hostSudoApproval`, `oidcProviders` (array of `{ id, label, issuer, clientId, clientSecret, allowUnverifiedEmail, allowedEmails }`; `issuer` is `https://`, or `http://` only for `127.0.0.1`/`localhost`/`[::1]`), `googleClientId`, `googleClientSecret`, `allowedEmails`, `dataDir`,
`controlDir`, `sshConfigFile`, `tlsCert`, `tlsKey`, `uploadMaxMb`, `claudeOauthToken`, `hostRunner`, `fcmCredentials`, `fcmAppConfig`,
`whisperBin`, `whisperModel`, `voiceIdleMs`, `voiceMaxMb`, `voiceMaxSeconds`, `voiceOff`).
`config.json` is merged wholesale rather than filtered through an allowlist, so any documented
setting works there under its camelCase name. The UI saves the Host Shell's `localShell` choice in
`data/local-shell.json`; a `localShell` already in `config.json` (or the `none` default) applies
until the first save, and it does not have an env key.
`TMUXIFIER_SSH_CONFIG`/`sshConfigFile` is passed to `ssh` as `-F`, so it is an alternate config
file for Tmuxifier's SSH commands, not an extra file merged with `~/.ssh/config`.
Under the sandboxed unit the server keeps its host keys in `data/known_hosts`, not
`~/.ssh/known_hosts`, and a `UserKnownHostsFile` in either ssh config does not apply to boxes
([DEPLOY.md](DEPLOY.md#the-servers-known_hosts)). There is no setting for it.
Unlike the `.env` string form (`TMUXIFIER_PASSKEY_ONLY`, which additionally accepts `0`, `no` or
`false` alongside `off`), the `config.json` key `passkeyOnlyKillSwitch` is a plain boolean —
`true` engages the break-glass kill switch, `false` or an absent key does not.
`hostSudoApproval` accepts a plain boolean in `config.json` too, or the same words as the `.env`
form (`on`, `true`, `1`, `yes`).

## Terminal font

`TMUXIFIER_TERM_FONT` sets the font for the browser **terminal sessions** (not the dashboard
chrome). It is a single family name, prepended to the bundled font stack, so it must be installed
on the device viewing the dashboard — otherwise that device transparently falls back to the bundled
**MesloLGMDZ Nerd Font** (Line Gap Medium, dotted zero, the default terminal font). An unsafe or
empty value is ignored. The bundled fonts (MesloLGMDZ, then MesloLGSDZ and JuliaMono) always remain
as the fallback, so symbol glyphs (e.g. Claude Code's UI) keep rendering regardless of the choice.

## The settings modal

**Settings → Boxes** has **export** and **import** buttons that download and upload the full box
list as a JSON file — a portable backup you can move between Tmuxifier instances. The tab previews
what the export contains before you download it: the file's name and true size, plus a stat grid
(box count, manual vs Proxmox-linked, and how many boxes use tags, a proxy jump, a startup
command, or a custom port/user). Import adds boxes from the file, re-minting each id and skipping
any whose host/label already exists (so re-importing is safe); **Proxmox links are not restored** —
re-link from the box's Edit dialog afterwards. The tab also lists what the backup does *not*
cover: Proxmox host profiles & presets, service tiles, fleet scripts & job history, NetBox
settings, connected GitHub accounts & the boxes' repo lists, passkeys, and voice configuration all
live only in `data/` on the Tmuxifier host. The export carries no SSH secrets; boxes still rely on
your keys/agent/`~/.ssh/config` at connect time.
The top of the sidebar is the nameplate row (the home key, the light/dark key, then collapse,
Settings and Log out) and under it a list, one row per destination: **Fleet Command**, **Fleet
Jobs** (with the number of running jobs), **Events** (with the unseen count), **Messages** (when
agent messaging is on), **Proxmox** (once a Proxmox host is set up) and **Layouts** (not on a
phone). Under the list are the search field and, at its right, the **+** key that opens Add box.

The sidebar itself and each tag group can be collapsed (the arrow in the nameplate row, which points
right while the sidebar is collapsed; click a group header); both states persist across reloads. The
collapsed sidebar keeps the nameplate row's keys and every row of the list as its icon, with the two
counts on their icons; search, the **+** key and the boxes are in the open sidebar only. Pressing
Fleet Command while the sidebar is collapsed opens it, because what Fleet Command turns on (the
command bar and the checkboxes) is in the open sidebar.

A **settings** modal (the gear key at the top of the sidebar) has eleven tabs: **Boxes** (box-list export/import,
above), **Services** (the standby dashboard's service tiles — name, URL, icon, group, and the
liveness check, including the credentialed Pi-hole/TrueNAS/UniFi/Immich kinds), **NetBox** (an http/https selector +
host and token — the TLS options, including fingerprint pinning for self-signed certs, appear
only for https — plus a connection test; also powers `auto-static` IP allocation during
provisioning), **GitHub** (the GitHub accounts whose repos boxes can be given), **Proxmox** (host profiles and the keys and password new guests get), **Passkeys** (enroll, remove, and the
optional "require a passkey" sign-in policy), **Devices** (pair, list and revoke the Android app and the MCP server; get or build the app), **Voice** (whisper.cpp install, model choice, and a
mic test), **Notifications** (browser
notification permission and per-event-kind toggles), **Appearance** (the theme, the
working-agent animation and the sidebar usage graph, all saved on the Tmuxifier host so every browser follows) and **Hotkeys** (the agent switcher and voice shortcuts); see
[Proxmox](proxmox.md) for NetBox and Proxmox details,
[GitHub access](github-access.md) for the GitHub tab,
[Authentication](authentication.md#passkeys) for the sign-in policy,
[Terminal features](terminal.md#voice-dictation) for the voice install flow, and
[Fleet & health](fleet-and-health.md#appearance) for themes and the animation picker.
