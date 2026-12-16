# Fleet Command, dashboard services, voice and UI settings

Module reference for Tmuxifier, one entry per module. Part of [docs/architecture](README.md);
the always-loaded map and the load-bearing rules are in `CLAUDE.md` / `AGENTS.md`. A living doc:
a change to a module updates its entry here in the same commit.

### Fleet Command

- `fleet.js` / `fleetStore.js` — one command across many boxes as a persisted job at
  `fleetConcurrency`; each box's run ends at `fleetTimeoutMs` (15 s), each stream is clipped at
  `fleetMaxOutputBytes` (64 KiB), a box mid interactive login is skipped, and a running job can be
  cancelled (`POST /api/fleet/jobs/:id/cancel`). Commands run under the box's **login shell**. `scriptName` is a frozen
  display label, never re-resolved (an invalid one is dropped, never fails the run).
- `fleetScriptsStore.js` — saved scripts CRUD (unique names case-insensitively; at most 200
  scripts, a name of 80 chars, a note of 200, and a 65536-char body cap matching the route). Deliberately unsealed. `getScript(id)` returns `null`, never throws.


### Dashboard services

- `servicesStore.js` / `serviceCheck.js` / `serviceChecker.js` — tile CRUD (`section`, `group`,
  check kind `http|tcp|pihole|truenas|unifi|immich|none`, `icon`), the HTTP/TCP liveness engine
  (TLS errors tolerated — no credentials sent), and the sweep (`TMUXIFIER_SERVICE_POLL_MS`, ≥5s; 8 tiles at a time; an HTTP/TCP check times out
  after 5 s, a Pi-hole call after 8 s, the other three kinds after 10 s)
  behind `GET /api/services/status`. Credentials are redacted to `hasPassword`;
  `getServiceSecret` is the only decrypting path. A rejected credential is `auth`, not `down`.
- `serviceClientRegistry.js` — one API client per service id, rebuilt when its options change,
  `retain`/`closeAll`. The four integrations below each wrap it: `piholeRegistry.js`,
  `truenasRegistry.js`, `unifiRegistry.js` and `immichRegistry.js` only say which tile fields and
  the sealed secret make that kind's client options, so a changed target, credential or TLS mode
  replaces the client. Built in `index.js`, handed to the sweep, closed at shutdown; the
  `/api/services/<kind>/test` routes build throwaway clients instead.
- `piholeApi.js` — Pi-hole **v6** REST; holds exactly one session (v6 caps them), reused until 80%
  of validity, revoked on shutdown. Read-only.
- `truenasApi.js` — JSON-RPC over one WebSocket to `wss://<host>/api/current` (REST is gone);
  `auth.login_ex` with `API_KEY_PLAIN`, never negotiated. **https only** (TrueNAS revokes keys
  sent over http). Read-only.
- `unifiApi.js` / `unifiMetrics.js` — Integration API v1, **GET only**, 30s snapshot TTL, three TLS
  modes, http refused. `classifyDevice` leads with the model prefix.
- `immichApi.js` / `immichMetrics.js` — **GET only**, 30s TTL. A `403` degrades only that reading
  (named in `metrics.denied`); `401` is `auth`; only transport failure is `down`. Never calls
  `/api/users`. Library size ≠ volume size.
- `iconResolve.js` / `iconCatalog.js` / `iconStore.js` — slug candidates (check kind → name →
  hostname, IPs dropped), the pinned slug/extension allowlist (no digests by design), and
  `vendor/icons/` → `data/icons/` lookup with a favicon scrape only on catalog miss. Slugs are
  re-checked and paths confined before every read. Served by dynamic routes
  (`GET /api/services/:id/icon`, `GET /api/icons/:slug`) because static assets register at boot.

### Voice dictation and UI settings

- `voiceStore.js` / `voiceInstall.js` / `voiceInstallStore.js` / `voiceDownload.js` /
  `voicePaths.js` — `data/voice.json` is authoritative and read per request. Single-flight install
  job; downloads hash incrementally to a temp path and rename only on a pinned SHA-256 match.
  `TMUXIFIER_WHISPER_BIN`/`MODEL` win when set and show as pinned in the UI. `voiceInstall.js`
  takes `isRoot`: a server that is not root never runs `apt-get`, and a missing `cmake` fails the
  job with `apt-get install -y cmake` for the operator. It runs confined (the sandboxed unit
  makes `vendor/whisper`, if it existed at start, writable for it); `npm run setup-voice` is the
  by-hand route.
- `voiceText.js` / `voiceCatalog.js` / `voiceEngine.js` — transcript normalization (newline
  collapse is load-bearing: a newline through `send-keys` is Enter), the pinned model allowlist,
  and the lazily spawned whisper.cpp server. `POST /api/voice` transcribes and injects via the
  upload guard (`?inject=off` returns text only). Audio never leaves the host.
- `uiSettingsStore.js` — `data/ui-settings.json` (`GET`/`PATCH /api/ui-settings`). Catalog-agnostic:
  validates slug shape only; the client normalizes unknown ids. `null` = never set. Fails open. The one
  boolean, `sidebarSpark` (sidebar sparkline, off by default), is never `null`: only a literal `true` reads on.
  `update` is serialised on one promise chain (overlapping PATCHes both land) and validates the whole
  patch before its one write, so a patch with any bad value stores nothing.
