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
  Another builds the host-sudo relay (`hostSudo.js`) and only then: `config.hostSudoApproval` on
  **and** `config.rpId` set (passkeys need a domain name; with the knob on and none, one line
  says so and nothing is built). It gets `config.rpId` (the first branch guarantees it is set;
  the factory also refuses to be built without one), listens on `data/host-sudo.sock`, counts
  `liveHub.size()` as its open tabs and publishes the Host Shell's box id to them. A `listen()`
  that fails (a missing folder, a regular file at the path) logs one line,
  `host sudo approval is off: …`, and leaves the relay out: the server starts either way, and
  `buildServer` gets `hostSudo: null` (the three routes then answer 404). Its `close()` is one of
  the shutdown flushers, so a clean stop answers a pending request `none` and removes the socket
  file; a rejection there (the socket file could not be checked or removed) is caught and logged
  as `host sudo: could not remove the socket file on shutdown`, so it cannot fail the flush of
  the job stores beside it. With the knob off nothing is built and no socket appears.
- `config.js` / `envFile.js` / `configFile.js` — config merge, `.env` parse/upsert (`0o600`),
  `config.json` parsing. `hostRunner` is `direct` (the default, and what every root install keeps)
  or `user-manager` (set by the shipped unit, not `.env`); any other value refuses to load rather
  than coercing, because a sandboxed unit that expects the second must never silently run as the
  first. `hostSudoApproval` (`TMUXIFIER_HOST_SUDO_APPROVAL`, `config.json` `hostSudoApproval`) is
  off by default and on only for `on`, `true`, `1` or `yes` (case-insensitive; a real boolean
  from `config.json` passes through), so a typo never turns a root-facing feature on; turning it on
  alone changes nothing about `sudo` (the root-side install is separate, `docs/DEPLOY.md`). The
  server never writes `config.json`. `knownHostsFile` follows from the mode and is not a knob:
  `<dataDir>/known_hosts` in `user-manager`, absent in `direct`; a data folder whose path ssh
  would split or expand (`isKnownHostsPath`) refuses to load in `user-manager`.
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
- `hostSudo.js` — the server's end of passkey-approved `sudo` on its own host: a relay between the
  root helper (`deploy/tmuxifier-sudo-helper.mjs`, run by PAM) and a browser tab.
  `createHostSudo({ socketPath, rpId, liveClients, publish, … })` → `{ listen, close, pending,
  claim, answer, deny }`; `rpId` is the server's own relying party id and the factory throws
  without a valid one; `now`, `setTimeoutFn`, `clearTimeoutFn` and `log` are injected, and the
  limits (`claimMs` 3 s, `deadlineMs` 60 s, `coolMs` 30 s, `longCoolMs` 5 min, `streak` 3,
  `quietMs` 10 min) are options. **It relays and never verifies**: no crypto, no look at
  `passkeyStore`, no check that an answer's credential id was one the request listed; the helper
  verifies the signature against keys it holds itself, and nothing here is part of the argument
  that the signature is a passkey's over the helper's nonce.
  - **What a prompt does not prove.** `command` and `tty` are what the asker says, not evidence of
    what an approval will run. The socket is `0600` and owned by the service user, and so is the
    folder it sits in: anything running as the service user can connect to it, and can also stand
    in front of it. It can put its own socket at the path, take a real helper's request for one
    command, and present that request's nonce here under another command and tty; the operator
    approves what they were shown, and the helper checks a signature that is valid. So an
    approval is root for whatever runs as the service user at that moment: the passkey proves the
    operator was present and tapped, not what they approved. The design
    (`docs/superpowers/specs/2026-12-13-host-sudo-passkey-design.md`) calls this text context,
    not a guarantee, since any process running as the service user can send a request with text
    of its choosing. It does not describe standing in front of the socket: this limit follows
    from the design's rule that the server is not trusted (it and the browser only carry
    messages). This module adds nothing to the limit and takes nothing away. The operator's statement of it is
    `docs/DEPLOY.md`, "Passkey approval for sudo (optional)". `cleanText` keeps the text from
    moving a cursor or reordering a prompt; it does not make the text true.
  - **Wire.** One JSON line each way over a unix socket (`data/host-sudo.sock`). In:
    `{v:1, nonce (base64url, 32 bytes), rpId (1-253 of [a-z0-9.-]), credentialIds (1-16
    base64url strings of 1-1024), command, tty}`; a missing `command`/`tty` is `''`. Out:
    `{"v":1,"status":"none"|"denied"|"version"}` or `{"v":1,"status":"answer","id":<credential
    id>,"clientDataJSON":…,"authenticatorData":…,"signature":…}`. A `v` other than 1 is answered
    `version` and logs one fixed line that names the fix (`host sudo: refused a request with an
    unsupported version: the installed helper and this server disagree; install the helper of
    this release again …`). Anything else malformed closes the socket with no answer and logs
    `host sudo: dropped a malformed request`; a request whose `rpId` is not the server's own is
    dropped the same way and logs `host sudo: dropped a request for another relying party id: …`
    (its cause: the helper was enrolled for another domain), so a peer on the socket cannot have
    a tab run a ceremony for another relying party. That check comes before the availability
    answers (`none`), so it is logged even with nobody connected. The request line is at most
    4096 bytes with its newline (the helper's own cap; a longer one, or an unfinished one that has
    buffered that much, is dropped at once and logged as malformed), a connection has 2 s to send
    it (one that sends nothing is closed without a log line), at most 32 are open, bytes after the
    first line are discarded, and nothing from a request reaches `log`. The relay is deliberately
    looser than the helper on an answer's sizes (4096 characters per field here; the helper takes
    at most 1024 bytes of authenticator data and of signature): the helper decides, and refuses.
    `command` is cut to 256 and `tty` to 64
    by `cleanText(text, max)` (exported): it drops C0/C1 controls, DEL, U+2028/2029, U+061C,
    U+200E/F and the bidi embeddings, overrides and isolates, then a result over the cap becomes
    `max - 1` units plus U+2026 without a trailing half of a surrogate pair. It is the helper's
    own rule (`cleanContext`, the same list of units), kept as a separate copy because the server
    must not trust that the text came through the helper.
  - **One request.** The state is idle or one pending request (id: 16 random bytes,
    base64url). A request that arrives while one is pending, while `liveClients()` is 0, or
    while cooling is answered `none` on its own connection before anything is published; it
    never touches the pending one. An accepted request calls `publish()` once, and ends exactly
    one way, clearing both its timers: `answer()` (the `answer` line), `deny()` (`denied`),
    nobody `claim`ed it within `claimMs` or `deadlineMs` passed since it arrived (`none`), the
    asker hung up (nothing written), or `close()` (`none`). Every answer line is followed by the
    connection ending. `pending()` is `null` or a fresh `{ id, challenge (= the nonce), rpId,
    credentialIds, command, tty, expiresInMs }` each call. `claim`/`answer`/`deny` take
    untrusted strings and answer `false` for anything but the pending id; `claim` is `true`
    again for a request already claimed; an `answer` or `deny` of an unclaimed request claims
    it. `answer` validates its four fields as base64url of 1-4096 characters and refuses an
    answer whose line would pass 16384 bytes with its newline (what the helper reads), leaving
    the request pending.
  - **The limiter** (`newLimiter`, `isCooling`, `limiterEnded`, `limiterAnswered`: pure values,
    unit-tested alone). Only a request that was **claimed** counts: a denial, the deadline or the
    asker hanging up starts 30 s of cooling and adds one to a streak, and the third in a row
    starts 5 min instead and the streak starts over (the hang-up counts, or a process could
    connect, flash a prompt and hang up forever without cooling). A relayed answer resets the
    streak and starts no cooling. Requests nobody claimed (no `/live` client, nobody claimed in
    3 s, a hang-up first) never cool and never touch the streak. 10 minutes with nothing that
    counts reset the streak, computed from `now()` at the next one that counts. It protects
    against one thing, a flood of prompts, and holds only while the server itself is intact. It
    is no defence against a single misleading prompt.
  - **The socket file.** `listen()` rejects before it binds anything: a socket path, or the
    temporary name's path, over 107 bytes (`sun_path` is 108 with the NUL; the temporary name is
    the folder plus `/.hs-` and 8 hex characters, 13 bytes, so a folder longer than 94 bytes is
    refused even for a short socket name), a missing parent folder (the caller creates `data/`), a
    second call, and anything at the path that is not a socket (a regular file, a directory or a
    symlink is somebody's). That last is a check made when `listen()` starts, not a guarantee:
    the service user owns the folder and can put a file or symlink at the path later, and the
    rename below replaces one put there after the check. The socket is `0600`. libuv unlinks
    the name a server was bound to when it closes, whatever file is there by then, so a server
    bound to the public name would delete a newer instance's socket as it closed. `listen()`
    therefore binds a name no other instance uses (`.hs-` + 8 random hex characters, fresh per
    call, in the same folder), sets `0600`, notes its `dev`/`ino` and renames it onto the public
    path: one atomic step that also replaces a stale socket, so the path is never missing.
    `close()` removes the public path only while it still has those `dev`/`ino`, so a newer
    instance's socket is not deleted (an older instance that was replaced keeps listening on a
    socket no path leads to, until it closes), and libuv's own unlink finds nothing at the
    temporary name. After `close()`, and after a `listen()` that failed, the folder holds no file
    of this instance; after a crash it holds the public socket, which the next `listen()`
    replaces, and a crash between the bind and the rename also leaves the temporary `.hs-<8 hex>`
    socket beside it. Nothing removes that one (each `listen()` picks a fresh name), and it is
    harmless: nothing connects to it. Test: `test/hostSudo.test.js` (a real socket, a manual
    clock).

### Auth

- `auth.js` — scrypt hashing, the session cookie's options and `SESSION_TTL_SECONDS` (7 days,
  shared by the cookie's `maxAge` and the store's expiry). It makes and judges no session value:
  that is `sessionStore.js`.
- `sessionStore.js` — the browser sessions. `createSessionStore({ dataDir, now, ttlMs, log })`:
  `create({ via })` returns a 32-byte random token (base64url, 43 characters) and keeps only its
  SHA-256 digest with `created`, `expires` and `via` (`password`, `oidc` or `passkey`; anything
  else throws); `find(token)` is synchronous (the WebSocket upgrades need that), checks the
  token's shape before hashing and answers `null` for an unknown or expired one; `alive(digest)`;
  `revoke(token)` and `revokeAll()` return the digests they ended; `takeEvicted()` hands over the
  digests pushed out by the cap. Memory is the authority: `data/sessions.json` is read once, at
  construction (expired entries dropped, a missing, damaged or unreadable file is an empty list,
  so everybody signs in again and the server still starts), and written after every change. A
  write that fails is one log line and the session still works until the next restart; the
  write is tried again by a later lookup (at most every 5 s), by the next change and by
  `flush()`, which `index.js` calls at shutdown, because a sign-out the file never got would be
  undone by a restart (its log line says so: `a sign-out could not be saved`). At most
  `MAX_SESSIONS` (64): a 65th sign-in ends the oldest. A session lasts 7 days from sign-in and is
  never extended. Without `dataDir` it keeps everything in memory and writes nothing. Tests:
  `test/sessionStore.test.js`, `test/sessionRoutes.test.js`.
- `sessionSockets.js` — which sockets were opened under which session.
  `createSessionSockets({ alive, sweepMs })`: `add(digest, socket)` returns the function that
  forgets the socket, or closes it and returns `null` when the session is already over;
  `end(digests)` closes every socket of those sessions `1008 'logged out'` and terminates each
  `terminateMs` (2 s) later, answered or not; `sweep()` ends the
  sessions `alive` no longer knows (expiry is not an event, so a timer runs it once a minute,
  only while a socket is registered, and never holds the process open); `stop()`. Test:
  `test/sessionSockets.test.js`.
- `rateLimit.js` — per-IP login lockout, bounded map (overflow evicts oldest). Shared by
  password, passkey, and device enrollment.
- `oidcAuth.js` — dependency-free multi-provider OIDC: discovery (cached), code flow, PKCE, per-provider exact-email allowlist.
- `webauthn.js` — dependency-free WebAuthn: minimal CBOR reader (fed only registration
  attestation or previously validated stored keys), COSE→`KeyObject` (ES256/RS256/EdDSA),
  `verifyRegistration`/`verifyAssertion`. Attestation `none` only. An RS256 key is a modulus of
  2048 to 8192 bits with no leading zero byte and an odd exponent of at least 3, in at most 8
  bytes: with an exponent of 1 the padded hash is its own signature, and the credential id in
  `data/passkeys.json` would be all a sign-in takes. Enrollment and every sign-in read the key
  through that one check, so a stored key that fails it no longer verifies. The rule is the sudo
  helper's (`coseToJwk`), which shares no code with the checkout;
  `test/passkeyKeyShapeParity.test.js` feeds one list of keys to both.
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
