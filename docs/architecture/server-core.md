# Server core, persistence and auth

Module reference for Tmuxifier, one entry per module. Part of [docs/architecture](README.md);
the always-loaded map and the load-bearing rules are in `CLAUDE.md` / `AGENTS.md`. A living doc:
a change to a module updates its entry here in the same commit.

## Architecture (`src/server/`)

Modules are factory functions (`createStore`, `createSessionManager`, …) with dependencies
injected as arguments — that is what makes them testable without mocks. Follow the pattern.

### Core & persistence

- `index.js` — entrypoint: loads config, fails fast on missing mode-specific auth config, wires
  everything, serves `dist/`, listens. `loadStartupConfig` turns a config that refuses to load
  into one line and exit 1. One block reads `config.hostRunner` and decides local execution: it
  builds the host runner only for `user-manager` and calls `hostWiringFor` (in `hostRunner.js`,
  tested there), whose slices it hands to `localTmuxScope`, `localShellActions`' home
  transports, the local sampler and the APK build; `direct` gets `{}`, so no construction site
  is handed anything new.
- `config.js` / `envFile.js` / `configFile.js` — config merge, `.env` parse/upsert (`0o600`),
  `config.json` parsing. `hostRunner` is `direct` (the default, and what every root install keeps)
  or `user-manager` (set by the shipped unit, not `.env`); any other value refuses to load rather
  than coercing, because a sandboxed unit that expects the second must never silently run as the
  first. The server never writes `config.json`. `knownHostsFile` follows from the mode and is
  not a knob: `<dataDir>/known_hosts` in `user-manager`, absent in `direct`; a data folder whose
  path ssh would split or expand (`isKnownHostsPath`) refuses to load in `user-manager`.
- `hostRunner.js` — the way out of the server's sandbox and the only builder of
  `systemd-run --user` (never `--scope`; see the rule above). `createHostRunner()` offers `start`
  (detached, `Type=forking`: the Host Shell's tmux), `run`/`runStdin` (a script), `exec` (a
  command) and `pipe` (a long-lived script), over fixed argv with the unit name and env names
  validated where used. Every script unit carries `LogLevelMax=notice`, `run`/`exec` give the
  script an empty stdin (a non-root `chsh` prompt then fails at once), and a timeout stops the
  unit, not only the client. `start` is bounded too (30 s: the unit is stopped, the client
  killed, and it rejects), so a hung user manager cannot hold the Host Shell's shared ensure.
  Two forms: the default dies with its main process, `leaveResident` stops with
  `kill --kill-whom=main`. An unreachable user manager is the one `HOST_RUNNER_DOWN` line, which
  ends with restarting the service (the unit binds the manager's sockets when it starts). Also
  `throttle`, `apkRunVia` (`APK_HOST_RUNNER_DOWN`), `SWEEP_SCRIPT` (the Host Shell's OSC sweep,
  exits 0 when no reporter is installed) and `hostWiringFor({ mode, hostRunner })`, the pure
  mode block `index.js` calls: `{}` for `direct` (a runner is ignored), the four slices
  `tmuxScope`, `shellActions`, `sampler` (sweep throttled to once per 30 s) and `apkBuild` for
  `user-manager`, which without a runner throws. Test: `test/hostRunner.test.js`.
- `jsonFile.js` — atomic JSON persistence (temp + rename), quarantines an unparseable file to
  `<file>.corrupt-<ts>` instead of reading it as empty, writes `0o600`.
- `debouncedJsonStore.js` — the debounced store behind the six job stores (`fleetStore`,
  `setupStore`, `provisionStore`, `proxmoxLifecycleStore`, `voiceInstallStore`, `apkBuildStore`,
  each a one-line wrapper). `whenIdle()` is the shutdown flush seam; every store must be wired
  into `shutdown.js`'s `registerShutdownFlush` (SIGTERM/SIGINT), or a just-finished job reloads as
  `interrupted`.
- `agentSeenStore.js` — `data/agent-seen.json`: `{ [boxId]: { [paneId]: markerTs } }`, the marker
  timestamp of the newest finished turn a client has seen in that pane. Debounced, `0o600`, flushed
  on shutdown. `healthHistory` drops keys that are not pane ids on load (no migration from the old
  per-session file), prunes a pane a complete listing no longer has, and holds the "`ts` ahead of
  the marker is refused" rule (`markSeen`).
- `concurrency.js` — `mapWithConcurrency`, bounded parallelism for status sweeps and Fleet.
- `singleFlight.js` — `createSingleFlight`: concurrent calls for one key share one promise, nothing cached.
  The browser preview's captures run through it per box, session, pane and line count (a browser abort
  doesn't stop the ssh run): `boxActions.paneSnapshot` only with `shared: true`, which the pane route's
  `pane` branch passes, and `localShellActions.paneSnapshot` always. A device read (app, MCP) runs
  its own capture, so it can never return a screen from before keys the caller just sent.
- `jobOrder.js` — `newestFirst` job comparator. `pveTask.js` — `pollPveTask`, the shared PVE task
  poller, and `isUpid`, which tells a task id (poll it) from a synchronous answer (done). Only
  the poller's "task failed: <exitstatus>" error carries `taskEnded: true` (the task was seen to
  stop); after a timeout or repeated status errors the task may still be running.
- `secretBox.js` — AES-256-GCM seal/open, key HKDF-derived from `cookieSecret`.
- `tlsPin.js` — `tlsProbe`/`pinnedSocket`/`normFp`: pin mode verifies the fingerprint on each
  request's own connection instead of chain verification (used by Proxmox, NetBox, UniFi).

### Auth

- `auth.js` — scrypt hashing, signed-cookie options, session values embedding issue time
  (rejected after `SESSION_TTL_SECONDS`).
- `rateLimit.js` — per-IP login lockout, bounded map (overflow evicts oldest). Shared by
  password, passkey, and device enrollment.
- `oidcAuth.js` — dependency-free multi-provider OIDC: discovery (cached), code flow, PKCE, per-provider exact-email allowlist.
- `webauthn.js` — dependency-free WebAuthn: minimal CBOR reader (fed only registration
  attestation or previously validated stored keys), COSE→`KeyObject` (ES256/RS256/EdDSA),
  `verifyRegistration`/`verifyAssertion`. Attestation `none` only.
- `passkeyChallenges.js` — bounded single-use 120s challenges in a signed `SameSite=strict`
  `tmuxifier_pk` cookie; per-owner quota (3) so one flooding source evicts only its own entries.
- `passkeyStore.js` — `data/passkeys.json` CRUD, `passkeyOnly`, pinned RP id (pinned by first
  enrollment, cleared with the last credential, which also disarms `passkeyOnly`). A corrupt store
  fails **open** by design.
- `deviceHostGuard.js` — refuses a device-token `POST /api/boxes` whose host or jump hop resolves
  to this machine or can't be resolved. A speed bump, not a boundary (see its header).
- `deviceStore.js` — Android/MCP device tokens: SHA-256 digests of 32-byte tokens, `timingSafeEqual`,
  `touch` throttled to once a minute, corrupt fails open. Also each device's **views**
  (`views(id)`, `setView(id, boxId, session | null)`, `forgetBox(boxId)`): per box, the session
  that device shows when it is not the box's default. Names are validated on write and again on
  read (a hand-edited entry drops), the map is null-prototype, at most 64 per device (oldest
  first), never part of a device listing; `index.js` forgets a removed box's.
- `pairingCodes.js` — single-use 120s pairing codes (≤4 outstanding), minted only by a browser
  session; human-typed alphabet without 0/1/I/O.
- `fcmPush.js` — subscribes to `healthHistory.onEvent`; agent events → FCM HTTP v1
  pushes (RS256 JWT via `node:crypto`). The body names the pane (`in <session> › <window>[.<pane
  index>]`), the data carries `boxId`, `kind`, `session`, `pane`, `windowId`, and
  `android.notification.tag` is `<boxId>:<pane>`, so each agent pane keeps one notification.
  `TMUXIFIER_FCM_CREDENTIALS` unset = off. UNREGISTERED
  clears that device's FCM token, never its auth. `fcmAppConfig.js` extracts the Firebase
  *client* config from `TMUXIFIER_FCM_APP_CONFIG`.
