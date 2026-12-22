# Android app and MCP server

Module reference for Tmuxifier, one entry per module. Part of [docs/architecture](README.md);
the always-loaded map and the load-bearing rules are in `CLAUDE.md` / `AGENTS.md`. A living doc:
a change to a module updates its entry here in the same commit.

## Android app (`android/`)

Kotlin/Compose agent console — a **renderer of the server APIs**: it never speaks SSH or emulates
a terminal (design: `docs/superpowers/specs/2026-08-09-android-agent-console-design.md`).
`pane/Sgr.kt` parses `capture-pane -e` into spans rendered as inert native text; `agent/`
(`agentRows` is the browser's row naming counted over agent panes only: the app does not read
the sample's `panes`, so beside a pane that runs no agent its name can lack the `.<pane index>` or
session the browser shows; `ackNext`, `planJump`), `keys/` (`armReduce`,
`sendTextOf` mirror the web/server) and `session/` are pure and JVM-tested; `api/` is OkHttp + a
Keystore token store. The app acknowledges (`agent-seen`) the pane its session screen shows, only
while that screen is in front; only 401/403/404 settle an acknowledgement, anything else is
retried, a failed key spaced 5 s doubling to 60 s (`ackNext`/`ackFinished`, time passed in). A
foreground notification is posted in the background push's slot (`notificationSlotOf`: the
server's `<boxId>:<pane>` tag and id 0, as the Firebase SDK posts it), so a pane holds one. Push and intent extras (the main activity is exported) are read
only through `pushTargetOf`, which validates the box id and builds a `JumpTarget` only through
`jumpTargetOf`; a tap never repoints a box at a session the server does not list. What the app calls
repointing the box (`setSession`: the session sheet, and a jump's first step when the agent is in
another session) is, on the server, this device's own view of the box and never the box's default. Build with Gradle (`android/README.md`: toolchain, memory caps,
signing, the **keystore backup obligation**), separate from `npm test`; Compose UI is validated on
a real device only. Firebase is initialized at runtime from `GET /api/devices/fcm-config` — nothing
project-specific in the APK. Release signing needs the gitignored `keystore.properties`. Each app
version is attached to an `android-v<version>` GitHub release, which `npm run fetch-apk` pins.
When writing Kotlin with `\uXXXX` escapes, run `grep -naP '[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]'`
before building — generated escapes repeatedly land as raw bytes.

## MCP server (`src/mcp/`)

Dependency-free stdio MCP server, also a renderer of the server APIs — HTTP only, as an enrolled
device (design: `docs/superpowers/specs/2026-08-19-mcp-server-design.md`). `jsonrpc.js` (framing),
`mcpServer.js` (transport-agnostic lifecycle; handlers run concurrently), `apiClient.js` (its
`ROUTES` table **is** the blast-radius boundary — no deprovision, deletes, forget-hostkey, or
settings/credential CRUD; pinned by `test/mcpApiClient.test.js`), `tools.js` (19 tools;
`guest_power` excludes `deprovision`; `provision_guest` builds whichever kind the preset
describes, and `list_presets` lines name `CT`/`VM`, a VM's `clone-of=<vmid> <name>` and a trailing
` ha` for a VM preset that adds its VMs to Proxmox HA;
`read_pane` never sends `cols`/`rows` and reports the state of the pane it captured; `list_boxes`/`box_health` list each agent pane as `name[%N]=state`;
`wait_for_agent` waits on the focused agent pane of `session` (default the configured one), or
with `pane` on that pane in whatever session it is, a `session` also given having to be that
pane's own; `send_key` enum = `NAMED_KEYS`), `shape.js` (strips SGR; `agentNames(agents, panes)` is the row
naming rule, counting the sample's `panes` as the browser does, `agentEntryOf`/`agentOf` pick the entry a wait reads), `config.js` (URL: `TMUXIFIER_MCP_URL` → token file →
`loadConfig()` → default bind; token: `TMUXIFIER_MCP_TOKEN` → token file; trusts the repo's own TLS
cert additively whenever the resolved URL is this repo's endpoint), `tokenFile.js` (below), `index.js` (redirects
`console.log` to stderr first — stdout is the protocol). Tool descriptions mark box output as
untrusted data. `scripts/mcp-enroll.js` (`npm run mcp-enroll`) posts `/api/devices/enroll` and
writes the token file (`{ id, name, token, url, enrolledAt }`; `config.js` reads the `url` back),
after proving it can write there: a pairing code works once. Full-stack test:
`test/helpers/mcpStdio.js`'s `spawnMcp`, which runs a copy of the source with a home of its own (a preload answers
`os.userInfo()`),
because started from the checkout the entry point would move the operator's own token.

`tokenFile.js` owns the token's place, `~/.config/tmuxifier/<checkout name>-<8 hex of the SHA-256 of
its real path>/mcp-token.json` (`0600` in `0700` folders; the home is the passwd entry's, so neither `$HOME` nor
`XDG_CONFIG_HOME` moves it), and the move
there from `data/mcp-token.json`, where earlier releases kept it and the sandboxed server can read
it. `settleTokenFile` runs at every start and after an enrollment: the old file is deleted only once
the new one is in place; of two usable files the later `enrolledAt` stays (a tie or a missing date
keeps the new one, and so does a fresh enrollment); an unusable old file is left alone; one owned by
another account, or a home that is missing or cannot be written, means the old file is used where it
is, with a line on stderr at every start. It reads
the old file before the new one, so that servers starting together never miss both. Tests:
`test/mcpTokenFile.test.js`.
