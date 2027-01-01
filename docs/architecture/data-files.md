# Runtime state: the `data/` files

What each file under `data/` holds and how its secrets are handled. Part of
[docs/architecture](README.md); the rule that state stays inside the repo folder is the
self-contained principle in `CLAUDE.md` / `AGENTS.md`. A living doc: a new persisted file gets a
row here in the same commit.

- `data/` — runtime state, every JSON state file the server writes going `0o600` through `jsonFile.js`:

  | File | Holds | Secret handling |
  |---|---|---|
  | `boxes.json` | the box list | — |
  | `proxmox.json` | PVE host profiles, presets | API token, SSH mgmt keys, root password **AES-256-GCM sealed** |
  | `netbox.json` | NetBox settings | API token **sealed** |
  | `services.json` | dashboard service tiles | a tile's credential **sealed**; switching credential kind drops it |
  | `passkeys.json` | WebAuthn credentials, pinned RP id, passkey-only flag | public keys only, nothing sealed |
  | `devices.json` | Android device tokens, FCM tokens, notify toggles, each device's per-box session view | SHA-256 digests only |
  | `sessions.json` | browser sessions: for each, when it was made, when it expires and which sign-in made it (`password`, `oidc`, `passkey`) | SHA-256 digests only; the token is in the browser's cookie and nowhere on the host |
  | `auth-state.json` | the old logout record (one timestamp) | — ; no longer read or written, left in place so the previous release still finds it after a rollback |
  | `fleet-scripts.json` | Fleet Command saved scripts | plaintext by design |
  | `layouts.json` | Saved stage layouts: split, box ids and the names they had, session and window names, tmux arrangement strings | plaintext by design |
  | `fleet-jobs.json`, `setup-jobs.json`, `provision-jobs.json`, `proxmox-lifecycle-jobs.json`, `voice-jobs.json`, `apk-build-jobs.json` | job histories | — |
  | `health-events.json` | health event log | — |
  | `agent-seen.json` | per box, per tmux pane id (`%N`): marker ts of the newest finished turn the operator has seen | — |
  | `agent-mail-policy.json` | per box: agent-messaging send/receive switches and their box lists | — |
  | `agent-workers.json` | per box: worker projects (name, directory, trust tick), the "messages may start an agent" switch, the cap and `closeIdleMin` (close a mail-started worker after that many idle minutes, 5-1440; `null` is off, and is what a record without the key reads as) | nothing sealed |
  | `github-accounts.json` | the connected GitHub accounts, one private app each: app id, slug and name, the owner's login, numeric id and type, the installation id | the app's private key **sealed**; an entry whose key no longer opens (a changed cookie secret) is left out, and gone from the file at the next write |
  | `github-box-repos.json` | per box: its repos (GitHub's repo id, the account's id, the level, the full name as last saved), the `git@github.com` rewrite tick, and `cleanup` (the list was emptied and the box has not confirmed the removal yet) | plaintext by design: names of repos, private ones too, and no secret |
  | `agent-mail/` | agent messaging: one `t-*.json` per thread, plus `refusals.json`; a thread's entries are the agents' messages and Tmuxifier's notes (`kind: 'note'`, `note` = `turn-ended` or `agent-gone`, `from: 'peer'`, empty body: the kind is stored, never prose), and its close `reason` may be `worker closed` (an idle close) or `worker ended` (a gone worker); a first message may carry `ask` (`model`, `effort`, `via`: what its sender wanted the work to run on; one this build does not know is dropped on load), a reply of the peer may carry `progress: true` (its report is still to come), and a later message of the starter `noReply: true` (it expects no reply; anything else on load is dropped); an entry may carry `toldAt` (when a pane in the middle of a turn was told that it waits; it is told once); a side (`starter`, `peer`) is a box id and a session name, with `gone: true` once that worker name has been handed out again; `files/` holds the bytes of attached files, one per file id (folder `0o700`), catalogued in their messages | message bodies and attached files **plaintext** by design |
  | `mail/` | the per-box agent-mail listener sockets, `<12 hex>.sock` (directory `0o700`, sockets `0o600`) | — |
  | `host-sudo.sock` | the host-sudo approval relay's unix socket (`0600`, no file contents): the helper connects, asks, waits. Created at runtime (bound under a temporary name, `.hs-` and 8 hex characters, then renamed into place) and removed on shutdown; after a crash the next start replaces it. A crash between the bind and the rename also leaves a `.hs-<8 hex>` socket beside it, which nothing removes and nothing connects to (harmless). A regular file, directory or symlink at the path makes the start refuse and leaves the feature off: a check made at start, not a guarantee against a later swap by the service user | no secret; reachable by anything running as the service user |
  | `ui-settings.json` | theme + light/dark mode + working-agent animation + sidebar graph flag | — |
  | `local-shell.json` | the Host Shell's shell framework choice (`none`/`omz`/`omb`) | — |
  | `voice.json` | voice enable flag + model choice | — |
  | `known_hosts` (+ `.old`) | the server's own SSH known hosts, in `user-manager` mode only: copied once from `~/.ssh/known_hosts`, then written by ssh and `ssh-keygen -R`, not by `jsonFile.js` (`0600` through the unit's `UMask`) | — |
  | `fcm-service-account.json`, `google-services.json` | not the server's: the usual places for the two Firebase files an operator sets up for Android push, named by `TMUXIFIER_FCM_CREDENTIALS` and `TMUXIFIER_FCM_APP_CONFIG` (any path the server can see works). The server only reads them: the service account on the first push, then kept in memory until a restart (`fcmPush.js`); the client config on each `GET /api/devices/fcm-config` | the service account holds a **plaintext private key** (keep it `0600`); the client config is public identifiers |
  | `icons/`, `app/`, `cm/` | scraped favicons; the published APK (served by `GET /api/devices/apk`, never committed); SSH ControlMaster sockets | — |

  Not here on purpose: the GitHub tokens Tmuxifier makes for boxes, which are in memory only and in
  files on the box they are for (`githubKeeper.js`). And the MCP server's device token
  (`npm run mcp-enroll`), **plaintext** in
  `~/.config/tmuxifier/<install>/mcp-token.json`, because the sandboxed server can read all of
  `data/`. A `mcp-token.json` in `data/` is from an earlier release, and the MCP server moves it at its
  next start (`src/mcp/tokenFile.js`).
