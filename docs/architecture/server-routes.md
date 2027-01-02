# server.js: routes and WebSockets

Module reference for Tmuxifier, one entry per module. Part of [docs/architecture](README.md);
the always-loaded map and the load-bearing rules are in `CLAUDE.md` / `AGENTS.md`. A living doc:
a change to a module updates its entry here in the same commit.

### `server.js` — Fastify app

Login rate limiting, REST under `/api/*`, the `/term`, `/voice-link` and `/live` WebSockets. Notable routes
(gates per the load-bearing rules in `CLAUDE.md`):

- **Auth.** `requireAuth` is async: the session cookie first (signed, and its value a token
  `sessionStore.js` knows: a correctly signed value the store never issued is refused), then `Authorization: Bearer
  <device token>` (sets `req.deviceId` and enforces the default-deny `DEVICE_ALLOWED_ROUTES`
  allowlist: the Android and MCP routes, plus four reads neither calls today (`GET /api/me`,
  `GET /api/devices/apk`, `GET /api/devices/apk/info`, `GET /api/boxes/:id/setup`), with `PATCH /api/boxes/:id` restricted to `sessionName`,
  which for a device sets its own view of the box and never the box's default (400 for a name
  outside `SESSION_NAME_RE`, never rewritten; no PTY group is closed, only that device's sizing
  client), and `POST /api/proxmox/lifecycle-jobs` to power actions; `seedAiAuth` is refused on setup and
  provisioning, and `POST /api/boxes` goes through `deviceHostGuard`). Passkey routes mount in both
  auth modes.
  `POST /api/devices/enroll` bypasses `requireAuth` — it authenticates with the password (403
  under armed passkey-only, 501 in OIDC mode) or a pairing code, over the login rate-limit bucket.
  `POST /api/devices/pair` is browser-session only (a device must not mint invites).
  `GET /api/auth/info` bypasses `requireAuth` too: the login page draws from it, so it answers
  with what that page uses and nothing besides. `mode`; `providers` (`id`, `label`, `legacy`,
  `google`), empty while passkey-only is armed, when no provider can sign anyone in; and
  `passkey`: `enrolled` (a boolean, never the count), `rpId` and `only`.
- **Setup.** `POST /api/boxes/:id/setup`, `GET /api/setup[/:id]`, `GET /api/boxes/:id/setup`;
  `/term?mode=provision` is the interactive fallback for sudo/password boxes, reporting via
  `setupManager.markInteractiveResult`. The POST answers 409, and starts no job, when the box's
  linked guest reads `stopped` from its cluster at that moment (`proxmoxInventory.refreshBox`,
  given 5 s); any other state, a failed read or a late one runs setup, and a job already running
  is answered as it is. 409 has no other meaning on this route: the web client goes by the status
  alone (`openProvisionPanel`). Pinned by `test/setupRoutes.test.js` and
  `test/e2e/setupStoppedGuest.spec.ts`. `GET /api/ai-auth/status` feeds the readiness rows.
- **tmux.** Sessions, window, kill and `pane-kind` answer 409 `box setup is still running`
  while that box's setup job is `running`. `POST /api/boxes/:id/sessions` creates a detached session (via
  `buildEnsureSessionRemote` with the box's `startupCommand`). `POST /api/boxes/:id/window`
  `{ session, windowId, paneId? }` runs `select-window` — no reattach needed, every attached client
  follows — and with `paneId` also focuses that pane (`buildSelectPaneRemote`; 502 when the pane is
  no longer in that window), answering `{ ok, windowId, paneId? }`.
  `POST /api/boxes/:id/kill` `{ session, windowId? }` kills a session or one window; killing the
  pane's own session is allowed (the pane reconnects: to a fresh session of that name when the
  terminal owns it, else to the box's own, see **Term close**). A box's default session
  changes only through a browser session's `PATCH /api/boxes/:id` (the pane picker's
  star, which sends `{ sessionName }` alone; Edit Box's Save sends none), which closes the
  box's terminal PTY group; a device's `PATCH` is that device's view (**App/MCP reads**). Window/kill await a
  best-effort `statusPoller.probeOne` so the next `/api/status` is fresh, then a best-effort
  `refreshAgents`, so the health series follows (the select's `visible`/`focused` flags, a killed
  pane's row gone); neither after a failure.
  `POST /api/local-shell/window` `{ windowId, paneId? }` is the Host Shell's counterpart: browser
  session only, the `local` session only (never created), then a best-effort
  `refreshAgents('__local__')`.
  `POST /api/boxes/:id/probe` re-probes one box and returns its entry in `/api/status` shape
  (ungated — read-only; 502 on failure). Nothing about windows is persisted.
- **Layouts.** Saved stage layouts (`layoutStore.js` and `layoutActions.js`, in
  `boxes-ssh-tmux.md`). `GET /api/layouts` answers 200 with the layouts, ordered by name.
  `POST /api/layouts` `{ name, root, focused, panes }` answers 201 `{ layout, unread }`, its checks
  in this order: the name and the cap (`precheck` with `adding`: 400 `layout name is required`,
  `… at most 48 characters` or `… characters that cannot be used`; 409 `a layout named "<name>"
  already exists` or `at most 50 layouts`), the stage (`normalizeStage`: 400 `invalid layout`), the
  read of the boxes (`capture`: 400 `box not found` for a box not in Tmuxifier), then the write.
  `PATCH /api/layouts/:id` `{ name?, stage?: { root, focused, panes } }` answers 200 `{ layout,
  unread }`: 404 `layout not found` first, then the name (a layout's own name, in any case, is not
  taken), then for a `stage` the same stage check and read, then the write; a rename alone reads
  no box and answers `unread: []`. A PATCH that would change nothing (neither key, or the stored
  name and no `stage`) answers 200 with the record as it is: nothing is written and its
  `updatedAt` stays. `DELETE /api/layouts/:id` answers 200 `{ ok: true }`, also for an id that is
  already gone. `POST /api/layouts/:id/panes/:slot/create` `{ what, stamp }` answers with the
  status and body `layoutActions.create` resolves, as they are (the order of its refusals is its
  entry's): `stamp` is the layout's `updatedAt` as the browser last read it, required and exact
  (400 `invalid stamp` when it is missing or is not a string `toISOString` would write), and a
  stamp that is not the record's is 409 `layout changed`, with nothing run on the box. Every
  refusal that needs no box is made before any box is read. The body decides only
  the tree, the focused slot and each pane's box and session: the window and splits stored are
  what the read said, never what the body claims, and a pane the read could not place is saved
  without them and listed in `unread` by slot. The create request carries ids (the layout, the
  slot), `what` as a lookup key and the stamp, which is only compared: the session, the window
  number and the arrangement come from the stored record. Every layout in an answer is
  `publicLayout` of the store's record, so tmux's arrangement string is never in one. Any other
  error is its `status`, else 400, with its message. Browser session only: absent from
  `DEVICE_ALLOWED_ROUTES` (a device token is 403 `browser session required`) and from the MCP
  `ROUTES` table. Without `layoutStore` or `layoutActions` (`index.js` builds both) every route
  answers 503 `layouts unavailable`, after the login check. The store writes each change through
  `jsonFile.js` before the route answers; it is not one of the debounced job stores, so it has no
  shutdown flush. Test: `test/layoutRoutes.test.js`.
- **App/MCP reads.** A device with a view of a box (`deviceViewOf`: the session the phone
  switched to, kept in `deviceStore`) is answered on that session everywhere it reads the box:
  `GET /api/boxes` gives it as the box's `sessionName`, the pane route captures it, the keys
  route types into it. Everyone else gets the box's default. A view whose session has ended is
  dropped by the pane route alone: on a failed capture, when the status snapshot shows the box
  up, fully listed and without that session (`sessionEnded`, no ssh of its own), and that same
  read answers the default. The keys route never falls back, so nothing is typed into a screen
  the sender has not been shown. The sizing client of a view the terminal does not own is
  attach-only (`terminalOwnsSession`).
  `GET /api/boxes/:id/pane` — `capture-pane` snapshot of that session's active pane (the box's
  default for a browser session and for a device with no view), merged with the state of the pane the capture says it read (`agent`,
  `agentCause`, `agentTs` when it has a marker), plus `pane` and `sessionName`, so a client that
  only sees captures can acknowledge; on an alt-screen pane only the visible screen ships. Optional `cols`/`rows` keep an invisible
  sizing client attached (`sessions.ensureSizedViewer`, rolling ~30s TTL, only after a successful
  capture); such a sized capture also zooms a split pane and restores it when that client exits
  (`phoneZoom.js`), fired and never awaited, and its `windowState` is never answered. `POST /api/boxes/:id/keys` — exactly one of literal text (`sanitizeSendText`), a
  `NAMED_KEYS` key, or `wheel` (SGR wheel reports; `exit 93` → 409 unless the pane has SGR mouse
  tracking on). `POST /api/boxes/:id/pane-kind` is the mic button's link-vs-dictate verdict: the web client's
  alone (browser session only, absent from `DEVICE_ALLOWED_ROUTES`), and it takes `__local__` too.
  An optional `pane=%N` (`PANE_ID_RE`, 400 otherwise; 403 for a device token; 404 when the latest
  sample has no such agent pane; 400 when the sample's session name or window id for that pane
  cannot be an exact target, `SESSION_NAME_RE` / `WINDOW_ID_RE`, never rewritten) captures that pane by its exact target, its session and window
  taken from the server's own sample, ignores `cols`/`rows` and answers that pane's state. The
  removed `session` parameter is refused, not ignored: 400 naming `pane` for a browser session,
  403 for a device token (neither the app nor the MCP server sends it).
  `GET /api/local-shell/pane[?pane=%N]` is the Host Shell's counterpart by the same rule: browser
  session only, the `local` session only, never creates it, 502 on a failed capture.
- **Devices.** `GET /api/devices/apk[/info]` (absent = `available: false`),
  `GET /api/devices/fcm-config`, `POST/GET /api/devices/apk/build` (`apkBuild.js`: single-flight
  Gradle build, its jobs kept in `data/apk-build-jobs.json` by `apkBuildStore.js`, a debounced store like the other job stores so a reload mid-build finds the running job; browser-session only; overwrites `data/app/`, so on a server serving the
  Play-signed build it swaps the signature). In `user-manager` its `run` is `apkRunVia(hostRunner)`:
  Gradle runs outside the sandbox with the service user's own environment (`android/local.properties`,
  not `ANDROID_HOME` in the unit), and an unreachable manager ends the job with
  `APK_HOST_RUNNER_DOWN`, the `gradlew` line to run by hand.
- **Proxmox.** `PUT /api/boxes/:id/proxmox` writes `kind` from what the cluster reports.
  `GET /api/boxes/:id/proxmox` is Edit Box's read of one link: it runs the inventory's own refresh
  of that box (`refreshBox`, so a migrated guest is followed under the sweep's guards) and answers
  `{ link, guest }`, the stored link as it then stands and the cluster's reading of the guest. 404
  unknown box, 409 unlinked; a cluster that cannot be read is a 200 whose `guest` is `unknown` with
  the `error`, the link untouched. Pinned by `test/proxmoxRoutes.test.js`.
  `GET /api/boxes/:id/proxmox/net` is the Re-address dialog's read of a linked guest's live network,
  `{ hostname, bridge, vlan, ip, gateway }`. A container answers from its `net0`; a VM from `net0`
  (bridge, tag) and cloud-init's `ipconfig0` (`describeQemuNet`; `ip`/`gateway` are null for dhcp).
  409 for an unlinked box, a container without `net0`, a VM without `net0` (`VM has no net0
  interface`) and a VM without a cloud-init drive (`QEMU_NO_CLOUDINIT`: nothing would apply a
  rewritten `ipconfig0`, so the dialog shows the reason and never enables its submit button); 502
  for a PVE failure or a `net0` the parser refuses.
  `POST /api/proxmox/lifecycle-jobs` `{ boxId, action, confirmName?, vlan?, expectState? }`
  passes the body to `createJob` whole; `vlan` and `expectState` (`running`/`stopped`) belong to
  `readdress` only (400 on any other action). `expectState` is required for a VM link (400); a
  request whose state differs from the guest's is a 409 `guest is now <state> — refresh the
  Guests tab, then reopen Re-address`; `proxmox-netbox.md` has the full rule.
  `GET /api/proxmox/hosts/:id/nodes/:node/storage` answers `rootdir`/`vztmpl`/`images` groups
  (`images` rows carry PVE's `shared`). The preset form's two template reads,
  `GET /api/proxmox/hosts/:id/vm-templates` (`vmTemplatesOf`: the provision job's own rule, rows
  dropped, never repaired) and `…/vm-templates/:vmid` (digits checked before PVE is asked; 404 when
  not a template; `cpu`, `cloudInit`, `agent`, `bootDisk` with `shared`), are browser session only
  (absent from `DEVICE_ALLOWED_ROUTES`).
- **Host Shell.** `/term` for the local shell asks `localTmuxScope.ensure` first. In
  `user-manager` an `error` from it is sent as the one line and the socket closes
  `1008 'host shell unavailable'`; otherwise `sessions.openLocal` attaches only.
  `PATCH /api/local-shell` runs `ensureReady`, then saves the choice to `data/local-shell.json`.
  In `user-manager` a failed install gets "The Host Shell user is not root: install the missing
  package as root (zsh, git, curl), then retry." appended, except `HOST_RUNNER_DOWN`, which names
  its own step.
- **Early `/term` frames.** The browser sends its size once, the moment the socket opens, and a
  new pane's URL still says 80x24. `/term` listens before its first await (the box lookup, the Host
  Shell's scope check) and `holdEarlyFrames` hands what arrived in the meantime to the pty, in
  order, once it exists. At most 64 KiB is held; past that the rest is dropped until the pty is
  there. `/voice-link` needs none of this: its client sends nothing before `ready`.
- **Term close.** A `/term` close with code `4000` (`TERM_RELEASE_CODE`, `sessions.js`) drops the viewer's
  PTY at once via `closeIfUnwatched`; every other close keeps the grace window. The server closes
  `4005` (`TERM_NO_SESSION_CODE`, reason `no session`) when a `session` the terminal does not own
  (`terminalOwnsSession`: anything but the box's configured session and its `<configured>-N`
  duplicates) is not on the box: such a session is opened `attachOnly`, the client exits
  `ATTACH_NO_SESSION_EXIT` (94) having created nothing, and the browser drops the pane's override
  and reopens on the box's own session. Any other exit, a session that ended while attached
  included, is the ordinary `1000`; the reconnect after it is what finds the session gone.
- **Other closes the server sends.** All three sockets: `1008 'forbidden origin'`,
  `1008 'unauthorized'` (`admitSocket`), `1008 'logged out'` (Sessions, below). `/term`:
  `1008` with `unknown box`, `invalid tools`, `invalid session`, `setting up`,
  `provision not supported for local shell` or `host shell unavailable`, and a bare `1011` when
  the open or the provision throws. `/voice-link`: `1008 'unknown box'`, `1008 'setting up'`,
  `1011 'voice link unavailable'`, and its own `4001`-`4004`
  ([setup-and-agent-stacks.md](setup-and-agent-stacks.md)). `/live`: `1011 'live unavailable'`,
  `1013 'too many live clients'`, and `4000 'renew'` (`liveHub.js`): the same number as
  `TERM_RELEASE_CODE` with another meaning, on another socket and in the other direction.
- **Sessions.** Each sign-in (`POST /api/login`, the OIDC callback, the passkey login) starts a
  session through one function, `startSession`, and sets the cookie to its token. `POST
  /api/logout` needs no session and answers 200 with or without one (a foreign Origin is still
  403, as for every POST): it clears the caller's cookie and ends the
  one session that cookie names, nobody else's (an anonymous or forged call ends nothing).
  `POST /api/logout/all` ends every browser session and clears the caller's cookie: browser
  session only (401 without one, 403 `browser session required` for a device token, never in
  `DEVICE_ALLOWED_ROUTES`), behind the Origin hook like every other POST; device tokens are not
  sessions and are untouched. `/term`, `/voice-link` and `/live` authenticate and register with
  their session in one step (`admitSocket`, before the handler's first await) and close
  `1008 'logged out'` when that session logs out or is pushed out by a 65th sign-in, at once, and
  within a minute of its expiry (`sessionSockets.js`). Every `socket.on('message')` handler
  drops frames once its socket is not open, and the registry terminates the connection 2 s after
  the close, so a client that never answers the close frame cannot type through `ws`'s 30 s wait
  (`test/helpers/rawWsPeer.js` is that client; a test reads the source for the guard). Closing a
  `/term` socket this way is what a closed tab does, and the tmux session on the box is
  untouched (a `mode=provision` terminal ends with its socket, as it does for a closed tab). Tests: `test/sessionRoutes.test.js`,
  `test/sessionSocketRoutes.test.js`, `test/logout.test.js`, `test/e2e/signOutEverywhere.spec.ts`.
- **Live.** `/live` (WebSocket, browser session + trusted Origin only, one-way) registers the tab
  with `liveHub.js`; a stream closes with the session that opened it (Sessions, above). `GET /api/status?box=` and
  `GET /api/health/series?box=` return one box in `{ [id]: … }` shape, which is what a nudged tab
  fetches. `POST /api/boxes/:id/agent-seen` `{ pane, ts }` (`PANE_ID_RE`; allowed for device
  tokens; 400 when there is nothing to acknowledge) publishes its box so other tabs drop `done` at once.
- **Agent mail.** `GET /api/mail/threads`, `GET /api/mail/threads/:id`,
  `POST /api/mail/threads/:id/close` (the operator's Stop), `GET /api/mail/refusals`,
  `GET`/`PUT /api/boxes/:id/mail` (policy + pair results + forward status; the PUT carries
  `mirror: { sendTo?, receiveFrom? }` and kicks a forward sync, as does a `PATCH /api/boxes/:id`
  that changed `host`, `user`, `port` or `proxyJump`, which first calls `hub.boxReaddressed` so the
  hub forgets what it observed of the old machine). The thread list's `status` is
  `hub.threadStatus(t, 'operator')`, its `count` leaves Tmuxifier's notes out, and its `phase`
  (`active` / `finished`) and `reportedAt` are `hub.threadPhase(t)`, derived and never stored; the thread view
  carries notes as entries (`kind: 'note'`, `note`, empty `body`). Browser session only: absent from
  `DEVICE_ALLOWED_ROUTES` **and** 403 for a device id inside the handler; 404 when messaging is off.
  `GET /api/ui-config` carries `agentMail`. The boxes never reach these: their interface is the
  per-box listener (`agentMailListener.js`), never mounted on the web listener. Attached files:
  `GET /api/mail/threads/:id` carries each message's `files` and, on a first message that has one, its `ask`; `GET /api/mail/files` answers
  `{ used, limit, files }` (every catalogue entry, newest message first, with its sender and
  recipient, fetch count and newest fetch); `GET /api/mail/files/:id` sends the bytes only as
  `application/octet-stream` with `Content-Disposition: attachment` and `nosniff`, the name
  re-checked before it becomes a header, the file opened and its size matched before any header
  (404 for a bad, unknown, removed or missing id), and never records a fetch. Same gates as the
  other mail routes. Test: `test/agentMailRoutes.test.js`.
- **Agent workers.** `GET`/`PUT /api/boxes/:id/workers` (the record; `PUT` takes only
  `projects`, `mailStart`, `max`, `closeIdleMin` and replaces the record, a field it leaves out
  reading as the rules' default (an omitted `closeIdleMin` is off), a rule failure is 400 with the
  rule's message; `GET` also
  answers `mail`, whether messaging is on) and `POST /api/boxes/:id/workers/start` `{ project? }`
  (the starter, `mailStart` not applied; 409 setup-running/worker-cap/busy, 400 no-project, else 502,
  each `{ error, code }`; a success awaits a best-effort `probeOne`, then `refreshAgents`). Browser session only, as
  the mail routes; they work with messaging off, 503 only when the worker store or starter
  could not be built. Test: `test/agentWorkerRoutes.test.js`.
- **GitHub access** (`github-access.md`). Eight routes, all browser session only: absent from
  `DEVICE_ALLOWED_ROUTES` and the MCP `ROUTES`, and a device id is refused 403 `browser session
  required` inside each too. 503 `GitHub access is unavailable` when a part the route needs is not
  wired. No answer or log line carries a key or a token. What GitHub refuses is 502 with its own
  message (or `could not reach GitHub`, `unexpected answer from GitHub`), anything unforeseen 500
  `GitHub access failed` and one log line.
  `GET /api/github/accounts` → `{ accounts, max }`, each `{ id, ownerLogin, ownerType, appName, appSlug,
  installed, repoCount, ignoredInstallations, error }`: an account GitHub refuses, or whose read fails
  in any other way, is a row with its `error`, not a 502. `?refresh=1` drops the 60 s read first.
  `POST /api/github/accounts/manifest` `{ org? }` → `{ action, manifest, state }`; the redirect address
  is the request's own `Origin`, held to the allowed list (400 `origin required`); 400 `invalid
  organization name`, 409 `account limit`.
  `POST /api/github/accounts/convert` `{ code, state }` → 201 `{ account }`; 400 `invalid code`, 400
  `bad state` (unknown, used, over an hour old, or another session's), 400 `not a private key` (the one
  GitHub sent cannot sign), 409 `already connected` or `account limit`.
  `POST /api/github/accounts` `{ appId, privateKey }` (the paste) → 201 `{ account }`; 400 `invalid
  appId` or `not a private key` (over 16384 characters included), 409 as above.
  `DELETE /api/github/accounts/:id` → `{ ok: true }`, 404 `not found`; it answers once the account's
  tokens were asked to be revoked, which can wait for a push that is running to a box with repos or
  tokens of that account.
  `GET /api/github/repos` → `{ accounts: [{ accountId, ownerLogin, error, truncated, repos: [{ repoId,
  fullName, private }] }] }`, for the picker.
  `GET /api/boxes/:id/repos` → `{ repos, sshRewrite, status }` (`keeper.status`), 404 `box not found`;
  it never fails because GitHub does: a name GitHub does not give now is the stored one.
  `PUT /api/boxes/:id/repos` `{ repos: [{ repoId, accountId, level }], sshRewrite }` replaces the list
  and answers the same shape without waiting for the push. A name in the body is ignored: GitHub's is
  stored. 400 with the rule's words for a bad list (`at most 50 repos per box`, `repo listed twice`,
  `level must be read or write`, `sshRewrite must be true or false`, which a missing one is too, …), 400
  `account not connected`, `app not installed` or `repo not granted to the app` (with `: <stored name>`
  for an entry the box already had). An entry the box already has of an account that is disconnected,
  whose app is not installed, or whose read fails is kept under its stored name, its
  level free to change; a new one is refused (502 with the read's error when it failed).
  Tests: `test/githubRoutes.test.js`.
- **Host sudo approval.** `GET /api/host-sudo` answers `{ pending: null | { id, challenge, rpId,
  credentialIds, command, tty, expiresInMs } }` (`hostSudo.pending()`, fresh each call).
  `POST /api/host-sudo/claim` `{ id }` is `{ ok: true }`, 409 `{ error: 'gone' }` when `id` is not
  the pending request (ended, answered, or never existed), 400 `{ error: 'bad request' }` when `id`
  is not a string. `POST /api/host-sudo/answer` takes `{ id, deny: true }` (the boolean only) or
  `{ id, credentialId, response: { clientDataJSON, authenticatorData, signature } }`, every field
  a string: a body that is not that shape is 400 before the relay is asked; an `id` that is not the
  pending one is 409 `gone`; fields the relay refuses (not base64url of 1-4096 characters, an
  answer line over 16384 bytes) are 400 and the request **stays pending**, so the tab can still
  deny; success is `{ ok: true }` and the helper has its line. The three **relay and never
  verify**: no call into `webauthn.js` or `passkeyStore`, no check that `credentialId` is one the
  request listed; the helper verifies, as root, over keys it holds itself. Browser session only,
  deliberately: absent from `DEVICE_ALLOWED_ROUTES` and from the MCP `ROUTES` table, and a device
  id is refused 403 inside the handler too, so no device token (the phone app, an agent over MCP)
  can approve a `sudo`. Order of gates, as Fastify runs them: for the two POSTs, first the global
  Origin hook (`onRequest`: an `Origin` header that is not trusted is 403 `forbidden origin`; a
  request with none passes), then Fastify's own body parsing under the route's 32 KiB
  `bodyLimit` (413 past it; an empty JSON body is Fastify's own 400). Then, for all three,
  `requireAuth` (a `preHandler`, so it runs after the body is parsed: 401), device id (403),
  relay not built (404 `{ error: 'not found' }`: `hostSudo` is `null` unless
  `TMUXIFIER_HOST_SUDO_APPROVAL` is on and the relay bound its socket, so only a signed-in browser
  can tell). Then, for the POSTs only, the body's shape (400), an `id` that is not the pending
  one (409 `gone`), and, for an answer, the relay's own refusal of its fields (400; the request
  stays pending). The relay takes an answer line of at most 16384 bytes, so every answer body it
  can use is at most about 16 KiB, well inside the limit. A new request is announced to tabs only
  as a `/live` nudge for the Host Shell's box id (`__local__`); the tab then reads
  `GET /api/host-sudo`. Test: `test/hostSudoRoutes.test.js`.
- **Responses.** `/api/` sets `Cache-Control: no-store` unless a route already set its own (the
  icon routes do). The CSP's `form-action` is `'self' https://github.com`: Settings → GitHub posts the
  app manifest there as a form. Permissions-policy `microphone` is always `self`.
