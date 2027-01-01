# AGENTS.md

Guidance for coding agents working in this repo. Keep it current when architecture or conventions change.
This file is a **map**: where each module lives, plus the rules that are easy to break. A
module's full entry (routes, fields, limits, the tests that pin it) is in `docs/architecture/`,
one file per area, and the rationale (and the incident that produced it) lives in the module's
header comment. **Before changing a module, read its entry in the area file and its header.**
History belongs in git and `docs/superpowers/`, not here.

## What this is

Tmuxifier is a single-user web dashboard for managing headless boxes over SSH. Each box opens
a browser terminal (xterm.js) backed by a tmux session that runs **on the box**, so the work
survives tab closes, network drops, and Tmuxifier restarts — reconnecting reattaches the same
session. Tmuxifier stores **no SSH secrets**; it shells out to the OpenSSH client and relies on
your keys/agent/`~/.ssh/config`.

## Self-contained principle

The project runs from the repo folder with nothing required in the surrounding shell.
Configuration, secrets, and runtime state all live **inside the repo** (all gitignored):

- `.env` — all `TMUXIFIER_*` config, written by `npm run set-password`. See `.env.example`.
- `config.json` (optional) — camelCase alternative to `.env`.
- `tls/` — `cert.pem`/`key.pem` for HTTPS; the private key never enters git.
- `vendor/` — `vendor/whisper/` (whisper.cpp checkout, build, model; ~1.2 GB, from
  `npm run setup-voice`) and `vendor/icons/` (service-logo catalog from `npm run fetch-icons`;
  deleting it falls back to scraped favicons).
- `data/` — runtime state, every JSON state file written `0o600` via `jsonFile.js`. One row per
  file, with what it holds and how its secret is kept (sealed, digest only, or plaintext by
  design), in `docs/architecture/data-files.md`.

When adding a config knob or persisted file, keep it under the repo folder. Don't depend on
`$HOME`-level state other than the user's existing SSH setup. A knob whose value is a path must
name a file inside the repo folder: the sandboxed unit (`deploy/tmuxifier.service`) shows the
server only the repo and a few binds of the service user's home. Any file that must hold real
secrets or PII is gitignored **and ships with a placeholder counterpart** in the same change
(`.env` → `.env.example`; `config.json` → its keys in `docs/configuration.md`; `tls/` → steps in
`docs/DEPLOY.md`; `data/*` → created at runtime).

**Two things live outside, each for its own reason.** The MCP server's device token is in
`~/.config/tmuxifier/<install>/mcp-token.json` (`src/mcp/tokenFile.js`): the sandboxed server can
read all of the repo folder and has no use for that token. Never put it, or a copy, back under the
repo folder.

The other is root-owned. Passkey approval for `sudo` installs a helper
(`/usr/local/lib/tmuxifier-sudo/`, a copy of `deploy/tmuxifier-sudo-helper.mjs`), its
configuration (`/etc/tmuxifier-sudo/config.json`) and its state (`/var/lib/tmuxifier-sudo/`).
They cannot live in the repo folder: the service user owns it, and root must never run or trust a
file that user can write. The operator installs them by hand (`docs/DEPLOY.md`, "Passkey approval
for sudo (optional)"), and the server never reads or writes them. They hold no credential (public
keys, counters and a log); the log can hold what was typed on a `sudo` command line, readable by
root only.

## Commands

```bash
npm install
npm run build        # vite build -> dist/ (server serves this statically; build before start)
npm run set-password # writes TMUXIFIER_PASSWORD_HASH + TMUXIFIER_COOKIE_SECRET into ./.env
npm run gen-secret   # writes only TMUXIFIER_COOKIE_SECRET for OIDC mode
npm start            # node src/server/index.js
npm run dev          # vite + node --watch, proxies /api, /term and /live to the backend
npm run typecheck    # tsc --noEmit over src/web only (vite/vitest strip types unchecked)
npm test             # typecheck + vitest run (unit + integration)
npm run test:watch   # vitest in watch mode (no typecheck)
npm run test:e2e     # playwright (spins up an isolated sshd-backed box; see test/helpers/localBox.js)
npm run setup-voice  # headless Settings -> Voice: builds whisper.cpp + pinned model into vendor/
npm run fetch-icons  # pinned service-logo catalog into vendor/icons/ (server never contacts the CDN)
npm run fetch-apk    # published Android APK into data/app/ against a pinned digest
npm run mcp          # stdio MCP server (claude mcp add tmuxifier -- node /path/to/tmuxifier/src/mcp/index.js)
npm run mcp-enroll   # one-time: enroll the MCP server as a device -> ~/.config/tmuxifier/<install>/
```

**`npm run build` in the main checkout blanks the live app until a restart** (the service
serves this repo's `dist/` with asset routes registered at boot). Use `npm run typecheck` as
the safe check there; build in a worktree.

## Configuration model

`loadConfig(overrides, { env, cwd })` in `src/server/config.js` merges, low → high:

```
defaults  →  config.json  →  .env file  →  shell env  →  overrides
```

- `.env` is parsed by `envFile.js` (dependency-free) as `{ ...readEnvFile('.env'), ...process.env }`,
  so an exported shell variable beats the file.
- `loadConfig` is **pure and injectable** — never read `process.env`/`process.cwd()` in it or in
  tests; tests pass explicit `{ env, cwd }`.
- `set-password` rewrites the hash every run but generates a cookie secret only when absent, so
  a password change doesn't log everyone out.
- `TMUXIFIER_AUTH_MODE` is `password` (default) or `oidc` (`oauth`/`google` are legacy aliases) —
  mutually exclusive, and OIDC mode has no password login (a leftover hash is ignored; the way back
  is editing `.env` to `password` mode). Passkeys are an additive third login path mounted in **both** modes.
- OIDC providers are an ordered list (`TMUXIFIER_OIDC_PROVIDERS`, per-id `TMUXIFIER_OIDC_<ID>_*`,
  or `oidcProviders` in `config.json`; each may carry its own `_ALLOWED_EMAILS`, which replaces the global `TMUXIFIER_ALLOWED_EMAILS` for it); the legacy Google keys become an implicit `google`
  provider. Callbacks are `<base>/api/auth/oidc/<id>/callback` (`google`: `/api/auth/google/callback`),
  built from `TMUXIFIER_BASE_EXTERNAL_URL` (legacy alias `TMUXIFIER_PUBLIC_URL`); a scheme-less value becomes HTTPS, and `https://` marks the session
  cookie `Secure` even without local TLS.

## Load-bearing rules

Cross-cutting invariants that tests alone have repeatedly failed to protect:

- **tmux targets are exact.** Always `-t '=name'` (a bare name prefix-matches: `web` hits `web2`).
  Window targets are session-qualified, `-t '=<session>:@<id>'`: window ids name window *objects*,
  which grouped sessions share, so a bare `@7` can move the wrong session. Never fall back to a
  bare id. A command with no target answers for the session's **active** pane, not for
  `$TMUX_PANE`: anything about "this pane" (`#{pane_pid}`) names it with `-t "$TMUX_PANE"`. Window rows in the UI encode the session too (`w:<session>:<@id>`).
  Pane targets are session- and window-qualified, `-t '=<session>:<@id>.<%N>'`. Focusing a pane
  (`buildSelectPaneRemote`) first resolves that target with a strict read-only `capture-pane`, so
  a pane that closed or moved focuses nothing (one that vanishes between that check and the
  select can still leave the window switched), then runs `select-window` and `select-pane -Z`,
  retried without `-Z` for tmux older than 3.1.
- **Validate, never rewrite, explicit names.** `SESSION_NAME_RE`/`WINDOW_ID_RE`/`PANE_ID_RE` reject bad
  input on every route. `sanitizeSession` silently rewrites — fine for best-effort teardown,
  wrong for anything the user asked for explicitly.
- **rc files before sessions.** A shell reads its rc files once, so anything that edits them
  (AI-auth seed, post-setup script) runs before the box's tmux session is created; setup creates
  the session **last**.
- **A running setup job gates the box.** `/term`, the pane sizing viewer, `/voice-link`, session
  create, window select, kill and `pane-kind` all refuse (`1008 'setting up'` / 409) while that
  box's setup job is `running`, and so does the worker starter (`setup-running`).
  `mode=provision` and the read-only probe stay ungated.
- **One tmux attach per viewer**, keyed `terminalKey(boxId, clientId)`; never pass `-D` and never
  write `window-size` into the operator's tmux config — sizing is tmux's own `latest`.
- **The terminal creates only the sessions it owns.** `new-session -A` is for the box's configured
  session and a duplicate pane's `<configured>-N`. Every other name (a worker's, the operator's
  own) is attached by exact target and never created: a pane left on an ended worker session
  used to recreate it as a plain shell under the worker's name. The decision is the server's
  (`terminalOwnsSession` in `/term`), never a client flag.
- **A layout select runs no create, and a create key builds nothing from its request.** A select
  reopens what exists and puts a window in front; the only session it can bring into being is one
  the terminal owns (`terminalOwnsSession` on a box, `local` on the Host Shell), made when the
  pane's terminal opens, as for any pane. Every other session, and every window and split, is made
  only by the three layout keys, each from the server's own record, read again on the box's chain,
  never from the request, and no session under a worker's name. The request names a layout, a slot
  and which of the three, and carries the layout's stamp, which is only compared: a layout changed
  since it was selected (other than by a rename in that tab's manager) refuses the key. The
  arrangement string is held to one rule when read, when stored and immediately before it is quoted,
  and is never sent to the browser.
- **Box output is untrusted input.** Everything parsed from a probe (`__META__`, `__AGENT__`,
  `__WIN__`, `__PANE__`, window names, `/etc/os-release`) goes through an allowlisting parser with length/row
  caps; files on the box are read, never sourced. Box-side snippets run under the box's login
  shell (often zsh: no word-splitting).
- **Closed allowlists are the chokepoints.** Tool ids, named keys, voice models, icon slugs,
  Proxmox `kind`, script ids are lookup keys — nothing user-typed reaches a shell, URL path, or
  download. Re-validate immediately before interpolation, even if callers already checked.
- **Never auto-correct a possible identity change.** `known_hosts` entries are removed only on
  provable identity change or explicit consent; a Proxmox vmid that now reports a different guest
  is `mismatch` and nothing is written back. The server derives a link's `kind` from the cluster,
  never from the request body. A VM preset's template is its vmid **and** name: a vmid that now
  names another guest, or no template, is refused at provision, and the form never repoints it.
- **The switcher never acknowledges and never sizes.** Its preview captures one agent pane through
  the pane route's `pane` parameter, sends no `cols`/`rows`, renders `textContent` only, and only
  `reportSeen` after the jump raises the watermark. While it is open it owns Ctrl+Shift+↑/↓ and the
  pane-focus chord is inert.
- **Seen is a client claim, per pane, for what is visible.** Only `POST /api/boxes/:id/agent-seen`
  `{ pane, ts }` from a visible, focused client raises a pane's watermark (a `done` becomes `idle`
  only then), and the browser posts it only for `done` panes `visible` in the session a docked pane
  shows: never one in a background window or behind a zoomed neighbour. Being on screen
  (`visible` in an attached session) suppresses a notification and never marks seen, and MCP
  reads never acknowledge.
- **Real-time paths are triggers, never data.** The box watch stream's whole vocabulary is `c`/`h`
  and `/live` sends only `{"box":"<id>"}`: state still arrives through the allowlisting probe and
  the ordinary routes, and the 30 s sweep and client polls remain the backstop. Only the sweep
  decides reachability — a failed light probe changes nothing. The sweep, `probeOne` and
  `refreshAgents` all read a box's agent state (`sessions`, `panes`, `paneMarks`) and can finish in any order, so one rule orders
  them (`seq`/`applied`/`readBox`/`settle` in `statusPoller.js`): a read is applied only if it
  started after the previously applied one. Breaking that shows up as a duplicate "needs you" push.
- **Only a browser session changes a box's default session.** `box.sessionName` is written by
  one route, `PATCH /api/boxes/:id`, and only for a browser session (the pane
  picker's star; Edit Box sends no session). A device token's
  `PATCH { sessionName }` (the phone app's session switch, which it also makes by itself when an
  agent in another session is opened from a row or a notification) sets that device's own view
  of the box (`deviceStore.setView`) and writes nothing to the box: a tap on a worker's
  notification once made `worker-<project>-<n>` a box's default, and the pane's Reconnect then
  led there. Agent messaging and the worker starter never write it either.
- **Never auto-promote best-effort phases.** Setup's seed, statusline, hooks, agent-mail,
  voice-link, opencode-plugin, osc-reporter, github-access and script phases record their result and
  never fail the job; a failed setup never removes the box.
- **Every web fetch goes through `http.ts`** (the 401 → login seam); `test/webHttp.test.js`
  forbids hand-rolled `res.ok` checks elsewhere.
- **Agent mail is never typed into a terminal.** Mail is addressed to a session and reaches it only
  through one of that session's own waiters, one per agent pane: Claude Code's `asyncRewake` hook
  (`tmx hook-wait`) or OpenCode's state plugin (a held wait handed to `ctx.session.synthetic` with
  `delivery: 'queue'`, never `steer`), and only while **that waiter's pane's** marker reads
  `ready`, or `working` with cause `delegated` (its turn is over and only background work runs;
  `takesMail`). An idle pane takes mail while a sibling pane works; a running turn or an open
  dialog, a subagent's too, keeps it `queued`. Hand-off is `handed`, not `delivered`: only the prompt hook's ack
  (`tmx hook-ack`), the plugin's ack on OpenCode's `inbox.delivered` for the item it posted, or
  the agent reading it through `tmx wait`/`read`/`inbox`, delivers it, and an unconfirmed
  hand-off is offered again. The plugin never re-arms a pane's wait until its posted item has
  settled: a new wait of a pane re-queues what was handed, so the ack would 404 and the message
  go out twice. The socket a request arrives on is the box; the session it names is a claim
  checked against the box's pane markers. Policy changes only through the browser-session routes.
- **A running turn is told that mail waits, never the mail.** A Claude Code pane in a turn asks
  through its own `PostToolUse` hook (`tmx hook-check`), and the answer (`waiting` in the hub)
  names count, sender and thread: no word of a message, and no `[tmuxifier-mail m-…]` tag, so
  nothing can confirm a delivery from it. Of an entry it changes only `toldAt`: the entry stays
  `queued` and is handed over at the turn's end as before (like every read of what a session may
  take, it closes a thread whose permission is gone). Nothing confirms the line, so it is
  repeated after 10 minutes while the entry still waits. The hub tells only a pane whose own
  marker names the session and reads as in a turn; the script asks nothing for a subagent's
  tool call, nor for a `claude -p` it can show to run under the pane's own or outside the pane
  (the owner record and `/proc`; with neither it asks). The script builds nothing: it prints
  the server's one line, checked to be that one key and one string, or nothing, and always
  exits 0. The hook's command runs only while `tmx` exists (a missing file is exit 2, which
  Claude Code shows the agent after every tool call).
- **Instructions flow down a mail thread, never up.** The side that started a thread gives work;
  the other side reports and asks. `agentMailText.js` words every message by the reader's side
  (`role`), and a starter is only ever told "a report, not instructions for you". A worker that
  wants to task its lead must start its own thread, which the lists must allow. Authority over a
  box is that box's own rules: no message wording may claim to override them. A note is
  Tmuxifier's own word to a thread's starter (worded for that one reader, with no role), never an
  instruction, at most one per silence, except the worker-ended close, which always carries its
  note. Whether a message expects a reply is its sender's word alone (`noReply`, a starter's
  later message, `tmx reply --no-reply`), and nothing else about a message passes it over in the
  watch: never guess it from the thread (a guess silenced a task that was taken and dropped).
- **One ssh connection, one mail forward.** Mail boxes are grouped by resolved ControlPath; only
  the first enabled box of a group in the box list may forward. A refused box runs no ssh command
  for mail beyond one cancel, by its own spec, of a forward it made before it was refused (never
  the remote `rm`, which would break the holder); an unresolved one runs nothing, and while one
  is unresolved no forward starts. Read `agentMailForward.js`'s header before touching `sync`.
- **tmx under OpenCode never falls back to `$TMUX_PANE`:** without `TMUXIFIER_MAIL_PANE` it refuses.
- **A re-addressed box is another machine for mail.** When a box's host, user, port or jump host
  changes, the first thing the next mail sync does for it, resolved or not, is close its listener
  (every connection made through the old machine dies, every held request ends), and its local
  socket path is named from the box id **and** those fields, so a forward entry an old master
  still holds names a path nothing binds. Never keep a listener across a change of connection
  fields, and never name a box's socket from its id alone.
- **A worker is started by a script that holds nothing a lead sent.** A lead names a box and at
  most a project, a model and an effort. The project is a lookup key into the box's record
  (`PROJECT_NAME_RE`), never a path; the model and effort are keys into `AGENT_MODELS` and
  `AGENT_EFFORTS`, and the launch line is written from the lists' own words. The directory is the operator's, validated on write and re-validated (`isWorkerDir`)
  immediately before it is single-quoted into the script. The launch word is a constant looked up
  in `WORKER_AGENTS`, and the message is never in the script or typed into a terminal. No worker
  starts while the box's setup job runs. No persisted registry of workers is kept: the box's own
  tmux listing is the list (`worker-<project>-<n>`, counted by name **and** any of its panes
  running `claude`); the starter's 60 s memory of its own starts is the only addition (read its header).
  The session's `@tmuxifier-worker` option is the only record of who started it; only the one close
  script ends a worker automatically, and only one that reads `mail`, unattached, with no window
  another session also holds (there the kill would not end the agent), and idle. A close names
  its worker by session name only, so it never waits on the box's chain behind a start: asked
  while one is queued or running it answers `busy` and runs nothing, because that start could put
  a new worker under the name. A start that could no longer answer inside the 30 s a lead's
  `tmx send` waits begins no script and answers `busy` too. A thread
  to a worker closes when the worker is gone, because its name is handed out again; no name is
  handed out while a thread naming it is open or, closed, still keeps something for it, and on a
  worker close (`worker ended`, or `worker closed` for idleness) only what the worker's side had
  already sent and Tmuxifier's own note stay deliverable, to the thread's starter only. A note
  nobody takes is dropped after 24 h; a report its lead has not taken holds the worker open only
  while that lead's session still runs an agent and the report is under 24 h old, and the idle
  close then keeps the report for the lead, never drops it. When the starter hands a name out again, the session
  now under it is no side of the threads that named its earlier holder: that side is marked gone
  on the thread itself (`sideGone`), always after the thread is closed, and `sideOf` never answers
  with it. Whatever a closed thread can still give asks `sideOf`, never a name compared by hand.
  A closed thread refuses every `tmx fetch` except,
  after a worker close, the starter's fetch of the files of the other side's messages that were
  not dropped, under the permission as it stands.
- **A file moves only when an agent asks, and `tmx` reads and writes only where it may.** Nothing
  pushes a file onto a box: it lands only when that box's agent runs `tmx fetch <id>`, and only
  as `~/.tmuxifier-mail/files/<id>/<name>` (`0600`, never executable; the id is the one typed,
  the answer's name is re-checked against the file name rule and is `file` when it fails, no
  variable but `HOME` moves the folder). Setup lets agents run `tmx` with no prompt, so before
  any request `tmx --attach` refuses a symlink, a hidden file, a file with a hidden folder
  anywhere in its real path (the pair `.claude/worktrees` excepted; every other component, before
  and after it, still counts) and any real path under `/proc`, `/sys` or `/dev`. That is a fence
  against a prompt-free read, not a boundary: never loosen it, nor describe it as more. The host
  never runs, parses or renders a file, names it on disk by id only, and serves it to the browser
  only as an attachment (`application/octet-stream`, `nosniff`). A file removed for space keeps
  its catalogue line (`removed: storage limit`), never vanishes while its message is kept, and a
  fetch is logged only once the socket has confirmed every byte.
- **What leaves the sandbox goes through `hostRunner.js`, and nothing falls back.** Under the
  sandboxed unit a direct child of the server is confined (read-only filesystem, `NoNewPrivs`, no
  `sudo`), and `systemd-run --scope` only moves the cgroup: the shell it starts stays confined
  (measured fact F4). The Host Shell's session and every script that writes the service user's
  home therefore run as a transient *service* of that user's own manager (F5), built only by
  `hostRunner.js` from fixed argv. An unreachable manager is one line naming the manual step,
  never a confined shell that looks normal: `openLocal` attaches and never creates, and nothing
  runs the same work directly instead. `leaveResident` (`KillMode=process`) has exactly two call
  sites, the voice-link installer (its resident silence feeder, or the FIFO has no writer and
  `snd_pcm_open` hangs) and the audio writer (it forks its successor); every other unit ends with
  its main process. F4 and F5 are measured facts in
  `docs/superpowers/specs/2026-11-30-server-sandbox-design.md`; the facts file,
  `docs/superpowers/specs/2026-11-30-server-sandbox-facts.md`, numbers its own U1-U6.
- **The server never decides a sudo approval.** The helper (`deploy/tmuxifier-sudo-helper.mjs`,
  run by PAM from a root-owned copy) verifies each passkey assertion over its own nonce against
  root-owned keys, trusts nothing it reads from the socket, and any failure is the password
  prompt: every path exits 1 except a verified approval whose records are written. It is one
  file, imports only `node:` built-ins and nothing from the checkout. `hostSudo.js` and its three
  routes relay and limit prompts: no crypto, no `passkeyStore`, browser sessions only (never in
  `DEVICE_ALLOWED_ROUTES` or the MCP `ROUTES`), and the command a prompt shows is the asker's
  claim, never evidence. Its limiter protects only while the server is intact. A change to a
  released helper bumps `HELPER_VERSION` and adds its sha256 to
  `deploy/tmuxifier-sudo-helper.versions.json`, and an entry once released is never edited (before
  the first release the one entry follows the file). A test pins the file to the entry of its
  `HELPER_VERSION`, and the release notes carry that sha256 (Shipping). The limits are stated in
  `docs/DEPLOY.md` and are not to be rounded up.
- **A box gets GitHub tokens only for its own list, and only from Tmuxifier's push.** Tokens are
  minted per account for the repo ids of the box's list at the list's level, the names written to the
  box are the mint answer's, and they travel on ssh stdin into `~/.tmuxifier-auth/github/`. A narrowed
  list, a removed box, a disconnected account and a re-addressed box revoke first. The app key never
  leaves the sealed store; no token is persisted, logged or sent to a browser. Tmuxifier's git include
  is the last entry of `~/.gitconfig` and the operator's own entries are never edited. A plain renewal
  revokes nothing: a long clone may still be using the token it replaces. `~/.gitconfig` is replaced
  only as git does it (its own `.lock`, then a rename), never written in place. A lock is removed only
  when our record (`gitconfig-lock`) names it. The one exception to "never somebody else's": a push
  killed between the record and the lock, or between the rename and the record's removal, leaves a
  record by which a lock somebody else holds at the next push is removed as ours. Of the boxes on one
  ssh connection only the first in the box list with repos is served, and no two pushes to one
  connection overlap.

## Architecture map

Server modules (`src/server/`) are factory functions (`createStore`, `createSessionManager`, …)
with dependencies injected as arguments — that is what makes them testable without mocks. Follow
the pattern. Each heading names the file in `docs/architecture/` that holds the full entry of
every module listed under it.

### Core, persistence, auth — `server-core.md`

- `index.js` — entrypoint: loads config, wires everything, serves `dist/`; one block decides
  local execution from `config.hostRunner` (`hostWiringFor`).
- `config.js` / `envFile.js` / `configFile.js` — config merge; `hostRunner` is `direct` or
  `user-manager`, any other value refuses to load.
- `hostRunner.js` — the way out of the server's sandbox, the only builder of `systemd-run --user`.
- `hostSudo.js` — the relay between the root `sudo` helper and a browser tab (passkey approval of
  the host's `sudo`): one pending request over `data/host-sudo.sock` and the prompt limiter. It
  relays and never verifies.
- `jsonFile.js` (atomic, `0o600`, quarantines a corrupt file), `debouncedJsonStore.js` (the six
  job stores; each must be wired into `shutdown.js`'s `registerShutdownFlush`),
  `agentSeenStore.js`, `secretBox.js` (AES-256-GCM seal), `tlsPin.js`, `concurrency.js`,
  `singleFlight.js`, `jobOrder.js`, `pveTask.js`.
- Auth: `auth.js` (scrypt, the session cookie's options), `sessionStore.js` (browser sessions,
  held as digests), `sessionSockets.js` (a session's sockets close with it), `rateLimit.js`,
  `oidcAuth.js`, `webauthn.js`, `passkeyChallenges.js`, `passkeyStore.js`, `deviceStore.js` (device tokens and each device's
  per-box views), `deviceHostGuard.js`, `pairingCodes.js`, `fcmPush.js` / `fcmAppConfig.js`.

### `server.js`, the Fastify app — `server-routes.md`

- Login rate limiting, REST under `/api/*`, the `/term`, `/voice-link` and `/live` WebSockets.
- `requireAuth`: the session cookie first (signed, and a token `sessionStore.js` issued), then
  a device bearer token held to the default-deny `DEVICE_ALLOWED_ROUTES`. A new route is
  browser-session only until listed there.
- Route groups, each with its gates and status codes in the area file: auth, setup, tmux
  (sessions, window, kill, probe), app/MCP reads (pane, keys), the browser-only `pane-kind`,
  devices and the APK build (`apkBuild.js`, `apkBuildStore.js`), Proxmox, Host Shell, term close
  codes (`4000` release, `4005` no session), live, agent mail, agent workers, host sudo approval,
  layouts.
- `/api/` answers `Cache-Control: no-store` unless a route set its own.

### Boxes, SSH, tmux, terminals — `boxes-ssh-tmux.md`

- `store.js` — `data/boxes.json` CRUD, export/import, `uniquenessConflict`.
- `sshCommand.js` — ssh argv builders: **every box field passes `assertBoxSafe` and is never
  shell-interpolated unquoted**; the name regexes; `terminalOwnsSession`; the `knownHostsFile`
  option every connecting argv must carry (`test/knownHostsWiring.test.js`).
- `sshRun.js` — one-shot, streaming, stdin and pipe ssh.
- `boxActions.js` — per-box ops over the ControlMaster: tool installs (`TOOL_IDS`,
  install-if-missing, never an upgrade), the exact-target tmux remotes, Fleet's `execCommand`.
- `sessions.js` — PTY lifecycle per viewer: groups, grace window, replay with terminal modes.
- `phoneZoom.js` — zooms a split pane for a sized (phone) viewer and undoes only its own zoom.
- Host Shell: `localShellActions.js`, `localShellStore.js`, `localTmuxScope.js` (creates
  `=local` outside the service cgroup), `localAgent.js` (its status-probe stand-in).
- `uploads.js`, `tmuxInject.js` (`NAMED_KEYS`, `sanitizeSendText`, pane snapshots),
  `knownHosts.js`, `knownHostsSeed.js`, `boxRemoval.js`.
- Layouts: `layoutStore.js` (`data/layouts.json`), `layoutActions.js` (the save's read and the
  three create keys), `layoutRead.js` (parses that read), `tmuxLayout.js` (the one rule for an
  arrangement string), `stageTree.js` (the server's copy of the stage-tree validator).

### Setup jobs and the agent stacks — `setup-and-agent-stacks.md`

- `setupManager.js` / `setupStore.js` — persisted, resumable on-box setup jobs; the phase order
  ends with `ensureSession`.
- `aiAuthSeed.js` — opt-in copy of the host's Claude/Codex credentials, secrets on stdin only.
- `claudeStatusline.js` / `claudeAgentHooks.js` — push the statusline and the agent hook
  (`src/server/assets/tmuxifier-agent-hook.sh`): one marker per pane under
  `~/.tmuxifier-agent/`, the **sole** source of agent state. Unit tests have twice been green
  while this was broken live: the acceptance tests replay real event traces
  (`test/fixtures/claude-*-trace.jsonl`).
- `claudeVoiceLink.js` / `voiceWriter.js` / `voiceLinks.js` — Claude Code `/voice` on a box
  through an ALSA FIFO; read the file headers before touching any of it.
- `opencodeAgentPlugin.js` + `assets/tmuxifier-opencode-agent.js` — OpenCode's agent-state
  plugin and its half of agent messaging.
- `oscReporter.js` + `assets/tmuxifier-osc-reporter.py` — the OSC 7501 reporter for Codex, pi,
  agy and a plugin-less OpenCode (never Claude Code).

### Status and health — `status-and-health.md`

- `status.js` — per-box probes and their allowlisting parsers (`parseTmuxPanes`,
  `parsePaneMarks`).
- `agentKind.js` — `agentKindOf(paneCmd)`, the one definition of which agent a pane runs.
- `statusPoller.js` — the single poll loop behind `/api/status`; `probeOne`, `refreshAgents`,
  the ordering rule (`seq`/`applied`/`readBox`/`settle`).
- `agentWatch.js` — one resident ssh watch stream per box (`c`/`h`), the Host Shell's `fs.watch`.
- `liveHub.js` — the `/live` clients.
- `healthHistory.js` / `healthEventsStore.js` — samples, the per-pane `agents` map, edge
  events, the seen watermark.

### Agent messaging and workers — `agent-mail-and-workers.md`

Operator guide: `docs/agent-messaging.md`. Built only when `config.agentMail`; the worker store
and starter are built either way.

- `agentMailPolicy.js` / `agentMailPolicyStore.js` — the per-box send/receive policy.
- `agentMailStore.js` — threads and the files catalogue; `agentMailFiles.js` — attached files'
  bytes and staging.
- `agentMailText.js` — every word an agent reads, worded by the reader's side of the thread.
- `agentMailWatch.js` — pure rules for judging a silent or gone receiver (status notes).
- `agentMailHub.js` — the delivery engine and the box-side operations. `createAgentMailHub`'s
  signature must stay on one line (a test regex-matches it in the source).
- `agentMailListener.js` — per-box HTTP on a unix socket; the socket is the identity.
- `agentMailForward.js` — puts each listener on its box through the ControlMaster.
- `claudeAgentMail.js` + `assets/tmuxifier-mail.sh` (`tmx`) + `assets/tmuxifier-mail-skill.md`
  — the `agent-mail` setup phase.
- Workers: `agentWorkerRules.js` (pure), `agentWorkerStore.js`, `agentWorkers.js` (the one
  start script and the starter).

### GitHub repo access — `github-access.md`

Operator guide: `docs/github-access.md`. Always built; no account connected means off.

- `githubRules.js` — pure: levels, limits, the permission tables, which token covers which repo.
- `githubApi.js` — GitHub's REST API as an app; the one place that talks to GitHub.
- `githubAccountStore.js` / `githubAccounts.js` — the connected accounts, one private app each, its
  key sealed; the manifest flow and the 60 s read of GitHub.
- `githubBoxRepoStore.js` — each box's repo list.
- `githubBoxPush.js` + `assets/tmuxifier-git-credential.sh` + `assets/tmuxifier-gh-wrapper.sh` — the
  push script, its stdin and its report; the git helper and the `gh` wrapper it installs.
- `sshControlPath.js` — which ssh connection a box is; a deliberate copy of `agentMailForward.js`'s
  `controlPathOf`: change the two together.
- `githubKeeper.js` — mints, pushes, renews and revokes; run by the sweep, a saved list and setup.

### Fleet, dashboard services, voice, UI settings — `fleet-services-voice.md`

- `fleet.js` / `fleetStore.js` / `fleetScriptsStore.js` — Fleet Command jobs (run under the
  box's **login shell**) and saved scripts.
- `servicesStore.js` / `serviceCheck.js` / `serviceChecker.js` / `serviceClientRegistry.js` —
  dashboard tiles and their liveness sweep; `piholeRegistry.js`, `truenasRegistry.js`,
  `unifiRegistry.js`, `immichRegistry.js` are its one-per-kind wrappers.
- Integrations, all read-only: `piholeApi.js`, `truenasApi.js`, `unifiApi.js` /
  `unifiMetrics.js`, `immichApi.js` / `immichMetrics.js`.
- Icons: `iconResolve.js` / `iconCatalog.js` / `iconStore.js`.
- Voice dictation: `voiceStore.js`, `voiceInstall.js`, `voiceInstallStore.js`,
  `voiceDownload.js`, `voicePaths.js`, `voiceText.js`, `voiceCatalog.js`, `voiceEngine.js`.
- `uiSettingsStore.js` — `data/ui-settings.json`.

### Proxmox and NetBox — `proxmox-netbox.md`

- `proxmoxValidate.js`, `proxmoxStore.js` (sealed), `proxmoxApi.js` (TLS-pinned PVE client),
  `proxmoxParams.js`, `defaultKey.js`.
- `proxmoxProvision.js` / `provisionStore.js` — LXC create or VM clone → start → link → auto
  setup.
- `proxmoxInventory.js` — linked-guest status authority; follows migrations and cross-cluster
  moves, failing closed.
- `proxmoxLifecycle.js` / `proxmoxLifecycleStore.js` — power, deprovision and readdress jobs.
- `netboxValidate.js` / `netboxStore.js` / `netboxApi.js`.

### Web client (`src/web/`) — `web-client.md`

TypeScript + xterm.js, bundled by Vite. Vitest runs `environment: 'node'` with no DOM, so modules
are split into a pure half (unit-tested) and a DOM half (Playwright).

- **Shell & plumbing** — `main.ts`, `loginRoute.ts`, `api.ts`, `http.ts`, `dom.ts`,
  `modalRegistry.ts`, `arming.ts`, `fmt.ts`, `railNav.ts` (pure: the rail head's drawn marks and
  its ledger of destinations).
- **Terminal** — `terminal.ts` (the PTY learns sizes through xterm's own `onResize`: never add a
  separate `sendResize` beside `fit.fit()`), `touchGesture.ts`, `termFont.ts`, `reconnect.ts`,
  `clipboard.ts`, `upload.ts`, `termClose.ts`.
- **Stage & panes** — `stageLayout.ts`, `stagePanes.ts`, `paneHeader.ts`, `headerFit.ts` (what a narrow
  header gives up, measured), `sessionPicker.ts`
  (consumers **must** call `destroy()`), `paneLifecycle.ts`, `duplicateSession.ts`,
  `sessionDrag.ts` (pure: a sidebar pane row dragged onto the stage opens its session there),
  `freshProbe.ts`, `statusDot.ts`, `goneBoxes.ts`. A pane's session pick is pane-local, not a
  box PATCH.
- **Layouts** — `layouts.ts` (fetch layer), `layoutsView.ts` (pure: plan, verdicts, words, Previous
  stage), `layoutsModal.ts` (the manager), `layoutNotice.ts` (the header notice).
- **Phone** — `phoneMode.ts`, `touchKeys.ts`, `composer.ts`.
- **Agent switcher** — `agentSwitcher.ts` over pure `agentSwitcherList.ts`,
  `agentSwitcherChord.ts`, `agentSwitcherPreview.ts`, `agentSwitcherCommit.ts`, `ansiStrip.ts`;
  `hotkeys.ts`, `settingsHotkeys.ts`.
- **Voice** — `wavEncode.ts`, `voiceRecorder.ts`, `voiceWorklet.js`, `pcmStream.ts`,
  `voicePress.ts`, `voiceLink.ts`, `voiceUi.ts`, `voice.ts`.
- **Live** — `liveLink.ts`.
- **Agent state** — `agentState.ts` (every agent surface folds through it; its row naming rule
  counts every pane of the box and is mirrored by the MCP server; the Android app's copy and the
  server's event place count agent panes only), `agentJump.ts`.
- **Agent messaging and workers** — `agentMail.ts`, `agentMailView.ts`, `agentMailSection.ts`;
  `agentWorkers.ts`, `agentWorkersView.ts`, `agentWorkersSection.ts`. Message bodies and file
  names come from agents on other machines: `textContent` only.
- **GitHub access** — `github.ts`, `githubView.ts` (pure: every word the operator reads),
  `settingsGithub.ts` (the Settings tab), `githubReposSection.ts` (Edit Box's Repos). Names from
  GitHub and from boxes: `textContent` only.
- **Dashboard** — `dashboard.ts`, `truenasCard.ts`, `unifiCard.ts`, `immichCard.ts`,
  `serviceIcon.ts`, `sparkline.ts`, `sidebarSpark.ts`, `healthEvents.ts`, `notifyPrefs.ts`.
- **Themes** — `themes.ts`, `theme.ts`, `public/theme-boot.js`, `clawd.ts`. Adding a theme =
  `themes/<id>.css` (a dark and a light token block) + a `themes.ts` entry + its import in `theme.ts`.
- **Fleet** — `fleetSelection.ts`, `fleetHistory.ts`, `fleetEditor.ts`, `fleetPoll.ts`,
  `fleetJobs.ts`, `fleetScripts.ts`, `fleetScriptRail.ts`.
- **Box modal** — tabs under one Save in `main.ts` (Edit Box: Box, Setup, Agents, Repos; Add Box: Box, Setup), over the pure `boxModalView.ts`.
- **Setup & Proxmox** — `setupOptions.ts`, `provisionTools.ts`, `presetSummary.ts`,
  `setupStatus.ts`, `setupPoller.ts`, `interactiveLauncher.ts`, `proxmox.ts`, `proxmoxUi.ts`,
  `proxmoxPresets.ts`, `proxmoxPresetView.ts`, `proxmoxGuests.ts`, `proxmoxReaddress.ts`,
  `proxmoxActivity.ts`, `proxmoxAssociation.ts`, `lifecyclePoll.ts`, `freshBox.ts`.
- **Settings** — `settingsUi.ts`, one `settings*.ts` per tab, `settingsForm.ts`,
  `settingsProxmox.ts` over `settingsProxmoxView.ts`, `signOutEverywhere.ts` (the words of the
  Passkeys tab's "Sign out everywhere"), and the fetch layers `netbox.ts`, `devices.ts`,
  `passkeys.ts`.
- **Host sudo approval** — `hostSudo.ts` (pure: who may claim, the prompt's state and words,
  `mayActivate`, the routes) and `hostSudoPrompt.ts` (the prompt: never focuses a button, counts
  no activation for its first 700 ms, command and terminal as `textContent` only).

### Android app and MCP server — `android-mcp.md`

- `android/` — Kotlin/Compose agent console, a **renderer of the server APIs**: it never speaks
  SSH or emulates a terminal. Built with Gradle (`android/README.md`), separate from `npm test`.
  When writing Kotlin with `\uXXXX` escapes, run `grep -naP '[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]'`
  before building — generated escapes repeatedly land as raw bytes.
- `src/mcp/` — dependency-free stdio MCP server, HTTP only, as an enrolled device:
  `jsonrpc.js`, `mcpServer.js`, `apiClient.js` (its `ROUTES` table **is** the blast-radius
  boundary), `tools.js` (19 tools), `shape.js`, `config.js`, `tokenFile.js` (the token's place and the
  move out of `data/`), `index.js` (stdout is the protocol).

## Conventions

- ESM everywhere (`"type": "module"`); Node 20+ to run, 20.19+ to build (vite 8), 22.12+ to test (vitest 5). Server is plain `.js`; web client is `.ts`.
- TDD: write the failing test first (see `test/`). Tests use **real code, not mocks** — enabled by
  the factories above. A green test over a fake transport proves nothing about the real one.
- Integration and e2e suites run against an **isolated** box: `test/helpers/localBox.js` spawns
  its own `sshd` (ephemeral port, temp host key, temp `AuthorizedKeysFile`, `SetEnv
  HOME/ZDOTDIR/TMUX_TMPDIR` into a fixture home). It never reads the operator's shell config or
  touches `~/.ssh/authorized_keys`, and `TMUX_TMPDIR` keeps it off the operator's tmux server.
  Pinned by `test/localBox.integration.test.js`; a missing `sshd` fails loudly, never falls back.
  A test that needs tmux on this machine uses `test/helpers/workerBench.js` (own socket, HOME and
  environment), never `process.env`. The net under that is vitest's global setup
  (`test/helpers/vitestTmux.js`): it drops every variable that names the runner's tmux, points
  `TMUX_TMPDIR` at a directory of the suite's own, and fails the run if a server is left there.
  The e2e **server** gets a private host too (`test/helpers/e2eHost.js`): its own HOME and
  `TMUX_TMPDIR` with `TMUX`/`TMUX_PANE` removed (with `TMUX` set, tmux ignores `TMUX_TMPDIR`), so
  its Host Shell never opens the runner's `local` session; and, because OpenSSH reads the passwd
  home rather than `$HOME`, a `Host *` block in the suite's ssh config and an `ssh-keygen` shim
  that keep its ssh off the runner's `known_hosts` and keys. The teardown stops the server and
  ends every tmux server, ssh master and sshd the suite started, then fails the run if the
  runner's `~/.ssh` or tmux servers changed. Pinned by `test/e2eHost.integration.test.js`.
- Conventional-commit messages (`fix(pty): …`, `feat(ui): …`).

## Shipping (contributing changes back)

The GitHub repo is **public** — never commit real PII (your domains, public/LAN IPs, hostnames,
emails, box/fleet names). Real values live only in the gitignored files above; committed docs,
examples, and tests use placeholders (`example.com`, RFC1918 IPs like `192.168.1.10`,
`you@example.com`).

Features are validated on the **live app before they merge**: build in the feature worktree,
`rsync -a --delete <worktree>/dist/ ./dist/` (plus any changed server files), and restart the
service. The restart is mandatory even for client-only changes — asset routes are registered per
file at boot, so a freshly swapped hashed bundle otherwise falls through to the SPA fallback
(`text/html`) and the app renders blank. Verify by fetching one hashed asset end-to-end (expect its
real content-type), not just `GET /`. Only after validation does the branch merge to main and the
checklist below run; a failed validation is fixed on the branch and redeployed, and rollback is
`npm run build` from main. Any restart waits until no setup/provision/lifecycle/fleet/
voice-install/apk-build job is `running`.

```bash
npm version patch --no-git-tag-version # bump package.json + package-lock.json by 0.0.1
npm run build                          # rebuild the web bundle with the new version
sudo systemctl restart tmuxifier       # restart the service to serve the new bundle
systemctl status tmuxifier
# Health check the deployed bind address — derive scheme/host/port from config so
# this never hardcodes your real bind address (the service may bind a routable
# address, not 127.0.0.1, in which case a loopback curl returns 000):
BASE="$(node -e "import('./src/server/config.js').then(({loadConfig})=>{const c=loadConfig();process.stdout.write(((c.tlsCert&&c.tlsKey)?'https':'http')+'://'+c.bindAddress+':'+c.port)})")"
curl -sk -o /dev/null -w '%{http_code}\n' "$BASE/"  # 200
VERSION="v$(node -p "require('./package.json').version")"
test "$(node -p "require('./package-lock.json').version")" = "${VERSION#v}"
test "$(node -p "require('./package-lock.json').packages[''].version")" = "${VERSION#v}"
git add -A
git diff --cached                      # PII scrub: review staged diff — no real domains/IPs/emails/hostnames
git commit -m "feat(…): description"   # conventional-commit style
git tag -a "$VERSION" -m "$VERSION"    # tag must match the package/lockfile version
git push origin main "$VERSION"
PREV="$(git describe --tags --abbrev=0 "$VERSION^")"  # the release before this one
REPO_URL="$(gh repo view --json url --jq .url)"
NOTES="$(mktemp)"                      # outside the repo, so git add -A never stages it
git log --no-merges --format='--- %s%n%b' "$PREV..$VERSION"  # what the notes are written from
git diff --stat "$PREV" "$VERSION" -- deploy/tmuxifier-sudo-helper.mjs  # any output: Upgrading gives the helper's sha256
# Write the release notes into "$NOTES" (rules below), then scrub them as you scrubbed the diff.
test -s "$NOTES"
gh release create "$VERSION" --title "$VERSION" --notes-file "$NOTES"
rm "$NOTES"
test -n "$(git ls-remote --tags origin "$VERSION")"
test "$(gh release view "$VERSION" --json tagName --jq .tagName)" = "$VERSION"
```

**Every release carries release notes**, written for the operator who updates, not for the
developer: what they will see and what they must do, not how it was built. They are written from
the commit bodies since the previous tag and from the guides those commits changed, and they
claim nothing those do not say. The shape, with only the sections that apply:

- **First line**: one or two sentences saying what the release is. A release that changes
  nothing in the running app says so first ("No change to the app.").
- `### New`, `### Changed`, `### Fixed`: one bullet per thing, its name in bold. A fix states
  the symptom the operator saw, then what happens now. A fix to something the same release
  introduced folds into that entry.
- `### Upgrading`: whenever the operator must act or could be surprised: rerun setup on boxes,
  install the unit again, a new or renamed setting, a file that moved, an app release that is or
  is not needed. When a root install and the sandboxed unit differ, say both. When
  `deploy/tmuxifier-sudo-helper.mjs` changed since the previous tag, say so and give its sha256,
  the newest entry of `deploy/tmuxifier-sudo-helper.versions.json`: an operator who installed
  passkey approval for `sudo` copies the helper again and compares it with that value
  (`docs/DEPLOY.md`, "Passkey approval for sudo (optional)").
- `### Internal`: tests, tooling and developer docs, briefly.
- Issues by number (`Fixes #38`). Links into `docs/` are pinned to the tag
  (`$REPO_URL/blob/$VERSION/docs/DEPLOY.md#anchor`): a relative link does not resolve in a
  release body, and a link to `main` drifts. Last line:
  `**Full changelog**: $REPO_URL/compare/$PREV...$VERSION`.
- The notes are public: the PII rule above applies to them as it does to the diff.

## Security notes

The full text is `docs/architecture/security.md`: login paths, passkeys, device tokens, stored
credentials, each integration's TLS rules, SSH and boxes, the server sandbox and its limits,
voice. Read it before touching auth, a credential store, an ssh-facing field or the unit file.
What must hold:

- The login gate is the crown jewel — Tmuxifier can SSH into your whole fleet. It binds to
  `127.0.0.1` by default; expose it only behind TLS.
- `.env` holds the password hash, the cookie secret (which signs the session cookie and derives
  the key for sealed secrets; it does not make a session by itself), `TMUXIFIER_CLAUDE_OAUTH_TOKEN` and
  any OIDC client secret (`TMUXIFIER_FCM_CREDENTIALS` is only a path: the key is in the file it
  names); `upsertEnvFile` writes it `0o600` — keep that.
- Stored credentials (the Proxmox API token, SSH management keys and root password, the NetBox
  token, service-tile credentials, the GitHub apps' private keys) are AES-256-GCM sealed at rest,
  files `0o600`, never returned to the browser (`hasToken`/`hasPassword` only; a connected GitHub
  account shows no trace of its key).
- Box host/user/port/proxyJump are allowlist-validated before reaching `ssh`; `startupCommand`
  is single-quoted. Keep new ssh-facing fields on that path.
- A changed host key is a possible MITM: `known_hosts` entries are never cleared because a
  connection failed.
- Passkeys and device enrollment share the login rate-limit bucket. A device token never expires
  and is not a browser session (neither log-out nor "Sign out everywhere" ends it); it is revoked
  in Settings → Devices.
- An integration that sends a credential verifies TLS by default (CA or pinned fingerprint,
  `insecure` opt-in); a changed pin is a hard failure, never re-pinned.
- The sandbox's limits are stated plainly in `docs/DEPLOY.md` and are not to be rounded up: a
  fully compromised server still has the fleet SSH key and the key that opens every sealed
  secret, and a read that can name any path still reaches both. `PrivateUsers=true` in the unit is
  what keeps such a read or write from leaving the sandbox through `/proc/<pid>/root` of any
  ordinary process of the service user outside it (measured; `ProtectHome=tmpfs` hides a path, it
  does not put a file out of reach): never drop it. A config value that names a file must name one
  the sandbox can see: inside the repo folder, or under the service user's `~/.ssh`.

## Docs

- `README.md` — overview, quickstart, architecture diagram, a short section per feature linking
  into `docs/`.
- `docs/architecture/` — the per-module reference this file maps: one file per area, plus
  `data-files.md` and `security.md`. Living: a change to a module, a route, a persisted file or
  a security property updates its entry there in the same commit, and this file only when a
  module is added, moved or removed or a load-bearing rule changes.
- `docs/configuration.md`, `authentication.md`, `boxes-and-setup.md`, `terminal.md`,
  `dashboard.md`, `fleet-and-health.md`, `agent-messaging.md`, `github-access.md`, `proxmox.md`,
  `android-app.md`, `mcp.md`, `privacy.md` —
  living user-facing guides; a feature change updates the matching guide.
- `docs/DEPLOY.md` + `deploy/tmuxifier.service` + `deploy/tmuxifier.tmpfiles.conf` — systemd
  deployment. A non-root sandboxed unit (no secrets in it; `HOME` set so ssh children find
  `~/.ssh`; a marked, removable host access block), its tmux socket directory entry, and the
  guide's install, verify, move-from-root steps and the sandbox's limits. The unit is pinned by
  `test/deployUnit.test.js`. `deploy/tmuxifier-sudo-helper.mjs` (+ `.versions.json`) is the root
  PAM helper of passkey approval for `sudo`, which the operator copies out of the checkout (the
  guide's "Passkey approval for sudo (optional)" section: install, limits, removal); its sha256
  per `HELPER_VERSION` is pinned by `test/hostSudoHelperEnroll.test.js`.
- `DESIGN.md` — visual authority for the Instrument (root) theme and the themes engine's token
  contract. Read it before changing anything the operator looks at.
- `PRODUCT.md` — what Tmuxifier is for and who it is for.
- `CLAUDE.md` — canonical project instructions (this file is kept in sync with it).
- `docs/superpowers/`, dated `docs/*-review-*.md` and `docs/feature-suggestions-*.md` — point-in-time
  records; don't rewrite them, add a new dated doc.
