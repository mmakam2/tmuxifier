# <img src="src/web/assets/tmuxifier-logo.png" alt="" width="36" height="36" style="vertical-align:middle" /> tmuxifier

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

**A self-hosted command center for AI coding agents running across your own machines.**

[![Tmuxifier with two terminals docked side by side, each a Claude Code session on a different box. The agent on api-01 has written tests and is waiting on a message thread; the agent on web-01 is doing the task that message gave it. The sidebar lists four boxes with their agents: one done, one blocked on a question, two working.](docs/screenshots/agents-v1.24.png)](docs/screenshots/agents-v1.24.png)

*Four boxes, four Claude Code agents: two working, one finished, one waiting on you. `api-01` has
just handed `web-01` a task over agent messaging and is waiting for its report. Close the tab and
all of it keeps running.*

Tmuxifier runs Claude Code, OpenCode, Codex, pi and Antigravity in persistent tmux sessions on
your headless boxes, shows you the moment one of them is working, finished, or waiting on you,
lets agents on different boxes hand each other work, and manages the boxes they run on — from
first SSH setup to Proxmox provisioning, fleet-wide commands and health monitoring. Drive it from
a browser, an Android phone, or another agent through its MCP server.

It is one Node process for one operator, self-contained in its repo folder, and it stores **no
SSH secrets**: it shells out to your OpenSSH client and your existing keys, agent and
`~/.ssh/config`. Every session lives in tmux **on the box**, so closing the tab, losing the
network, or restarting Tmuxifier leaves the agents working — reconnecting drops you back into
the same state.

## What it does

**Supervise agents**
- **Live agent state** for every agent pane, split panes and background windows included —
  *working*, *needs you*, *done*, *idle* — reported by the agents themselves (Claude Code hooks,
  an OpenCode plugin, an OSC 7501 reporter for Codex, pi and Antigravity) and pushed to the
  browser in about a second.
- An **agents board**, a row per agent under each box in the sidebar (a click jumps to its
  pane), an event timeline, browser notifications and phone push when an agent needs you.
- An **agent switcher** (hold Ctrl+Shift, tap K) that jumps to any agent pane on any box,
  with a live preview.

**Orchestrate agents**
- **Agent messaging**: an agent on one box runs `tmx send billing "…"`, Tmuxifier wakes the
  agent on `billing` when it is idle, and the answer comes back with `tmx reply` — gated per
  box, with every thread visible and stoppable in the Messages drawer.
- An **MCP server** that lets Claude Code (or any MCP client) drive the fleet: read panes, send
  prompts and keys, wait for an agent to finish, run fleet commands, provision guests.
- An **Android agent console** for checking on and answering agents from a phone.

**Manage the fleet**
- **Persistent browser terminals** (xterm.js, up to four splits) that reattach to the box's own
  tmux session, with uploads, clipboard and local voice dictation.
- **Server-side setup jobs** that install tmux, shell frameworks, Node and the agent CLIs, seed
  your Claude/Codex credentials if you choose, and wire up agent state and messaging.
- **GitHub access per box** — list the repos a box works on, and it holds short-lived tokens for
  those repos only, instead of your whole GitHub login.
- **Fleet Command** — one command or saved script across any selection of boxes, as a persisted
  job with per-box results.
- **Health monitoring** — reachability, CPU/memory/disk, sparklines and events, probed over one
  shared SSH connection per box so it never trips `fail2ban`.
- **Proxmox and NetBox** — provision LXC containers, or VMs cloned from a template VM, from
  presets with NetBox IP allocation, power and re-address guests, deprovision with IP release.
- A **standby dashboard** with service tiles and live Pi-hole, TrueNAS, UniFi and Immich cards.

## Contents

- [Screenshots](#screenshots)
- [Requirements](#requirements)
- [Setup](#setup)
- [Configuration](#configuration)
- [Authentication](#authentication)
- [Architecture](#architecture)
- [Documentation](#documentation)
- [Agent supervision](#agent-supervision)
- [Agent messaging](#agent-messaging)
- [GitHub access](#github-access)
- [MCP server](#mcp-server)
- [Android app (agent console)](#android-app-agent-console)
- [How persistence works](#how-persistence-works)
- [Terminal features](#terminal-features)
- [Status, health & Fleet Command](#status-health--fleet-command)
- [Proxmox](#proxmox)
- [Standby dashboard](#standby-dashboard)
- [Themes](#themes)
- [Security](#security)
- [Deployment](#deployment)
- [Attributions](#attributions)
- [Development](#development)

## Screenshots

| Agent messaging | Agents board |
|:---:|:---:|
| [![The Messages drawer showing one thread between two boxes: the task the agent on api-01 sent to the agent on web-01, and web-01's report of what it changed, each marked delivered, with a Stop button on the thread](docs/screenshots/agent-messaging-v1.24.png)](docs/screenshots/agent-messaging-v1.24.png) | [![Tmuxifier's standby dashboard: an agents board with one column each for needs you, done, working and idle, above a fleet card per box, beside the sidebar of boxes grouped by tag with each agent's state](docs/screenshots/agents-board-v1.24.png)](docs/screenshots/agents-board-v1.24.png) |
| Every message an agent sends another goes through Tmuxifier: the task, the report, who sent each and whether it arrived. Any thread can be stopped. | The standby dashboard fills the stage whenever no terminal is docked. Agents are sorted by what they need from you; a click jumps to that agent's pane. |

| Fleet Command | Proxmox LXC provisioning |
|:---:|:---:|
| [![Fleet Command job history with an apt update run across 17 boxes, showing per-box exit status and captured output](docs/screenshots/fleet-command-v1.19.png)](docs/screenshots/fleet-command-v1.19.png) | [![Tmuxifier Proxmox LXC provisioning workflow](docs/screenshots/proxmox-provision-v1.19.png)](docs/screenshots/proxmox-provision-v1.19.png) |
| Select boxes by group, run a command or bash script with bounded concurrency, and inspect each result. | Provision from reusable presets, inject management keys, discover the container, and link it back as a Tmuxifier box. |

## Requirements
- Node 20.19+ (the vite 8 build needs it; running the test suite needs 22.12+)
- The OpenSSH client, with your keys/agent/`~/.ssh/config` already working from the shell
- Tmuxifier installs `tmux` when a box is added if the remote user is root or has passwordless
  `sudo` for the system package manager

## Setup
```bash
npm install
npm run build
npm run set-password   # writes the password hash + cookie secret into ./.env
npm start
```
Open http://127.0.0.1:7437.

Configuration lives in a gitignored **`.env` file in the repo root**, so Tmuxifier is
self-contained — nothing needs to be set in your shell. `npm run set-password` creates (or
updates) `.env` with `TMUXIFIER_PASSWORD_HASH` and `TMUXIFIER_COOKIE_SECRET`; re-running it
changes the password while keeping the existing cookie secret (so you stay logged in). Copy
`.env.example` to `.env` first if you want to set other options up front.

## Configuration
All options are read from `.env` in the repo root (see `.env.example`); each key can also be
set as a real shell environment variable, which **overrides** the file. A `config.json` with
camelCase keys works too. Precedence, low to high: built-in defaults → `config.json` → `.env`
→ shell environment.

The essentials:

| Setting | Key | Default |
| --- | --- | --- |
| bind address | `TMUXIFIER_BIND` | `127.0.0.1` |
| port | `TMUXIFIER_PORT` | `7437` |
| auth mode | `TMUXIFIER_AUTH_MODE` | `password` |
| password hash | `TMUXIFIER_PASSWORD_HASH` | — (written by `npm run set-password`) |
| cookie secret | `TMUXIFIER_COOKIE_SECRET` | — (written by `npm run set-password`) |
| TLS cert / key (PEM paths) | `TMUXIFIER_TLS_CERT` / `TMUXIFIER_TLS_KEY` | (none → serves HTTP) |
| base external URL | `TMUXIFIER_BASE_EXTERNAL_URL` | (none) |
| trust reverse-proxy X-Forwarded-For | `TMUXIFIER_TRUST_PROXY` | off |

Set **both** TLS keys to serve HTTPS directly; the session cookie is then marked `Secure` (an
`https://` base external URL does the same behind a TLS-terminating proxy or tunnel). Behind a
reverse proxy, also set `TMUXIFIER_TRUST_PROXY` so login rate limiting sees each client's real
IP — and leave it unset when clients connect directly, since trusting forwarded headers from a
non-proxy lets them spoof their IP.

Every other option — status, fleet, and health tuning, terminal fonts, upload and voice limits,
the full `config.json` key list, and a tour of the ⚙ settings modal — is in the
[configuration reference](docs/configuration.md).

## Authentication
`TMUXIFIER_AUTH_MODE` selects the primary login method: `password` (default, set up by
`npm run set-password`) or `oidc` (aliases `oauth`, `google`), which replaces the password form
with sign-in through authentik, Google or any OIDC provider against a per-provider exact-email allowlist. A **passkey** is a separate, additive third way in, available
under either mode: enroll one from **Settings → Passkeys** while signed in, and optionally arm
**Require a passkey** to disable password/OIDC sign-in entirely — guarded against lockouts,
with `TMUXIFIER_PASSKEY_ONLY=off` in `.env` as the break-glass. The two modes are mutually exclusive and OIDC mode has no password login — if the provider is down, set `TMUXIFIER_AUTH_MODE=password`, run `npm run set-password` and restart; passkeys still work in OIDC mode. OIDC setup (authentik walkthrough), the
relying-party-id rules passkeys live by, and the passkey security model are covered in the
[authentication guide](docs/authentication.md).
With an optional root-side install a passkey can also approve `sudo` in the Host Shell, the password kept as the fallback: [DEPLOY.md](docs/DEPLOY.md#passkey-approval-for-sudo-optional).

## Architecture

One Node process serves everything: a Fastify server hosts the REST API, the `/term`,
`/voice-link` and `/live` WebSockets, and the static web bundle. The browser side is a single-page TypeScript
app; each terminal is an xterm.js pane fed by its own per-viewer PTY on the server, which
shells out to **your** OpenSSH client — Tmuxifier stores no SSH secrets — and attaches a
tmux session that lives on the box. The Android app and the MCP server are further clients
of the same REST API, each enrolled as a revocable device.

```mermaid
flowchart LR
  subgraph clients["Your devices"]
    SPA["Web app — xterm.js terminals,<br/>agents board, Messages drawer,<br/>Fleet Command, Proxmox hub"]
    APP["Android agent console"]
    MCPC["MCP server<br/>(driven by another agent)"]
  end

  subgraph host["Tmuxifier host (self-contained in the repo folder)"]
    subgraph fastify["Fastify server"]
      AUTH["Auth gate<br/>password / OIDC / passkeys /<br/>device tokens"]
      TERM["Per-viewer terminal PTYs"]
      AGENT["Agent state<br/>watch streams · seen watermark ·<br/>live push · FCM"]
      MAIL["Agent mail hub<br/>policy-gated threads"]
      JOBS["Persisted job managers<br/>box setup · Fleet Command ·<br/>provision · lifecycle · voice install ·<br/>Android app build"]
      POLL["Status poller · health events ·<br/>service checks (HTTP/TCP, Pi-hole,<br/>TrueNAS, UniFi, Immich)"]
      PROX["Proxmox + NetBox API clients<br/>(TLS pinned, tokens sealed)"]
      VOICE["Voice dictation<br/>local whisper.cpp — audio<br/>never leaves the host"]
    end
    SSHC["OpenSSH client<br/>your keys/agent/~/.ssh/config,<br/>ControlMaster multiplexing"]
    DATA["Repo-local state<br/>data/*.json · .env · tls/ · vendor/<br/>secrets AES-256-GCM sealed"]
  end

  subgraph net["Your network"]
    BOX["Headless boxes<br/>tmux sessions + AI agents live here<br/>(agent hooks, plugin, OSC reporter, tmx)"]
    PVE["Proxmox VE"]
    NBX["NetBox"]
    LAN["LAN services"]
  end

  SPA -->|"REST /api/* · WebSocket /term, /voice-link, /live"| AUTH
  APP & MCPC -->|"REST /api/* · device token"| AUTH
  AUTH --> TERM & AGENT & MAIL & JOBS & POLL & PROX & VOICE
  TERM & AGENT & JOBS & POLL -->|"ssh"| SSHC
  MAIL -->|"unix socket forwarded<br/>over the same connection"| SSHC
  SSHC --> BOX
  PROX --> PVE & NBX
  POLL --> LAN
  fastify --- DATA
```

Long-running work — box setup, Fleet Command runs, Proxmox provisioning and lifecycle,
the voice install, the Android app build — runs as persisted server-side jobs, so it survives the tab (and the
network) that started it. Status probes and service checks likewise run on a server-side
interval and serve a cached snapshot, so SSH and API traffic stays flat no matter how many
dashboard tabs are open; agent state changes arrive between sweeps through one resident watch
stream per box. The module map lives in [AGENTS.md](AGENTS.md), and each module's full entry
in [docs/architecture/](docs/architecture/README.md).

## Documentation

| Guide | Covers |
| --- | --- |
| [Configuration reference](docs/configuration.md) | every option, `config.json`, terminal fonts, the settings modal |
| [Authentication](docs/authentication.md) | password & OIDC modes, passkeys, require-a-passkey |
| [Boxes & setup jobs](docs/boxes-and-setup.md) | setup jobs, tools checklist, the Claude Code and OpenCode checkboxes, AI CLI auth seeding, post-setup script |
| [Agent messaging](docs/agent-messaging.md) | turning it on for two boxes, what agents type, sending files, the Messages drawer, stopping a thread, limits |
| [GitHub access for boxes](docs/github-access.md) | connecting an account, a box's repos, `git` and `gh` on the box, removing old logins, limits |
| [MCP server](docs/mcp.md) | enrolling, registering with Claude Code, the tool reference, what it cannot do |
| [Android app](docs/android-app.md) | getting the app, pairing, push notifications |
| [Privacy policy](docs/privacy.md) | what the Android app stores and sends |
| [Terminal features](docs/terminal.md) | splits, layouts, agent switcher, uploads & clipboard, voice dictation, voice link, host shell, reconnect |
| [Status, health & Fleet Command](docs/fleet-and-health.md) | rate-limit-safe probing, health and agent events, fleet jobs, themes |
| [Proxmox](docs/proxmox.md) | Container and VM provisioning, VM templates, guest lifecycle, re-address, deprovision |
| [Standby dashboard](docs/dashboard.md) | agents board, service tiles, icons, Pi-hole/TrueNAS/UniFi/Immich cards |
| [Deployment](docs/DEPLOY.md) | the sandboxed systemd unit, moving a root install, passwordless SSH keys, TLS, OIDC behind a tunnel |

## Agent supervision
Every agent on every box reports one of four states — **working**, **needs you** (a
permission prompt, a question, a sign-in), **done** (finished a turn you haven't looked at yet)
and **idle** — per tmux pane, so two agents in split panes or in different windows of one
session are tracked apart. The state comes from the agent itself,
never from scraping the screen: ticking **Claude Code** in a box's setup installs its hooks,
ticking **OpenCode** installs an agent-state plugin, and every setup installs an OSC 7501
reporter that covers **Codex**, **pi** and **Antigravity**. A resident watch stream on each
box's existing SSH connection carries a change to the browser in about a second.

Those states drive the sidebar's pane rows (every tmux pane of a box is listed under it, an
agent's with its state; a click takes you to that pane, and a drag onto the stage opens its session where you drop it), the **agents board** on the standby dashboard, the agent switcher, the health event
timeline, and notifications — in the browser and, through the Android app, as phone push. A
**done** clears only when you actually look at it from a visible, focused tab, and only for the
agents in the window in front; an agent on screen never notifies, while one in a background
window still does. How each agent is
wired up is in [boxes & setup jobs](docs/boxes-and-setup.md); the events and notifications are
in [status, health & Fleet Command](docs/fleet-and-health.md).

## Agent messaging
The Claude Code and OpenCode (2.3.0 or later) sessions on your boxes can hand each other work:
the agent on one box runs `tmx send billing "…"`, Tmuxifier holds the message until an agent in
the session on `billing` is idle and wakes it with it (nothing is typed into the terminal), and the answer
comes back through `tmx reply`. Every message travels over the SSH connections Tmuxifier already
holds. Each box is off until you turn on its send and receive switches and their box lists in the
Edit dialog, and the **Messages** drawer shows every thread and every refused attempt, with a
**Stop** per thread. A message can carry up to five small files (25 MB each by default), which
rest on the Tmuxifier host, reach a box only when the agent there fetches them, and are listed in
the drawer's **Files** tab. An agent given long work hands it to a subagent in its own session, so it
can still answer while the work runs, and the sender can pick the model and effort. A Claude Code
agent that is in the middle of a turn is told that mail waits (who wrote, never what) and reads it
when its work can pause. Setup with Claude Code or OpenCode ticked installs the command and a
skill, plus Claude Code's hooks or the OpenCode plugin. A box you allow can also start a Claude Code of
its own when a message arrives and none is running, or when you pick **Start Claude** in a pane's
session picker. Turning it on, what the agents do, and the limits of this first version are in
[the agent messaging guide](docs/agent-messaging.md).

## GitHub access
Instead of a `gh auth login` on every box, connect your GitHub account once in **Settings →
GitHub** (through a private GitHub App that belongs to you) and list each box's repos in its Edit
dialog, at **Read** or **Write**. Tmuxifier puts tokens for exactly those repos on the box, renews
them while it reaches the box, and revokes them when you shorten the list; one lasts an hour at most. Plain
`git` and `gh` use them with no login. Up to five accounts, organizations you own included. It helps
only once the box's own logins are gone, and a Write token can push to the default branch unless you
protect it on GitHub: both, and the other limits, are in
[the GitHub access guide](docs/github-access.md).

## MCP server
`src/mcp/index.js` is a dependency-free stdio [MCP](https://modelcontextprotocol.io) server
that lets Claude Code (or any MCP client) operate the fleet: list boxes and their agent states
(Claude Code, OpenCode, Codex, pi or Antigravity), read panes, send prompts and keys to the agent sessions on boxes, run
fleet commands, start setup jobs, provision guests and operate guest power — with blocking `wait_for_agent` /
`wait_for_job` tools so one call replaces a polling loop. Register that file as the command —
`claude mcp add tmuxifier -- node /path/to/tmuxifier/src/mcp/index.js` — from any directory;
`npm run mcp` is for a manual smoke test only, and then as `npm run -s mcp`, because npm prints
its run-script banner on stdout, which is the protocol stream. It is a renderer of the same
REST API the Android app uses, enrolled as a device (`npm run mcp-enroll`) and revocable from
Settings → Devices; administration (credentials, deletion, deprovision) has no code path in
it. Setup and the tool reference are in [the MCP guide](docs/mcp.md).

## Android app (agent console)
A native Kotlin/Compose companion in [`android/`](android/) for driving **agent sessions from a
phone**: a fleet glance that lists each box's agents, the box with the most urgent one first, a read-only pane snapshot
rendered as native text (tmux stays the terminal emulator — phone viewing can never resize
your desktop windows), a semantic action row, a local-until-send composer, and FCM push when
an agent needs you. Devices enroll with a single-use **pairing code** minted in Settings →
Devices, where the signed APK is also downloadable once one has been published on your server.

Three ways to get the app. Run `npm run fetch-apk` on your server — it downloads the published
build into `data/app/` against a pinned digest, needs no toolchain, and Settings → Devices
offers the download link at once. Or join the **[internal testing
track](https://play.google.com/apps/internaltest/4701129402312577506)** for the same
Play-signed build with auto-updates — it carries nothing project-specific, so it works against
*your* server once you pair it. Or build one on the server (Settings → Devices → **Build app**,
which needs the Android SDK on the host). Either way the app talks only to the Tmuxifier you
pair it with; only push notifications need Google Play Services on the phone — a de-googled
phone gets everything else. Details in [the Android app guide](docs/android-app.md).

## How persistence works
Each terminal runs `ssh -tt <box> "tmux -u new-session -A -s <session>"`, so the session
and its processes live on the box and survive disconnects. A 45s server-side grace window makes
brief reconnects seamless; after that the local ssh process is dropped while the on-box session
keeps running.

Adding a box starts a **server-side setup job** that installs tmux where possible, applies any
selected shell frameworks and tools, and creates the tmux session — closing the tab doesn't
interrupt it, and a failed setup keeps the box and offers **Retry** (or **Finish
interactively** when a password prompt is the blocker). The same setup can push this host's
Claude Code statusline and **seed the box with this host's Claude/Codex subscription
credentials** — a deliberate, unchecked-by-default handover of your CLI identity to that box.
Ticking **OpenCode** in the tools checklist installs it plus an agent-state plugin, so OpenCode
panes report the same working / needs-you / done states as Claude Code ones. Every setup also
installs an OSC 7501 reporter so Codex, pi and Antigravity panes report them too.
A saved Fleet Command script can also be selected to run as the last step of setup — after the
tools and credentials, before the tmux session. The setup-job lifecycle, the tools checklist,
and the seeding security model are in [boxes & setup jobs](docs/boxes-and-setup.md).

## Terminal features
Up to four terminals share the stage in nested, resizable splits. **Layouts** save the stage under a
name (which box, session and window sits in each pane, and how each window is split) and bring it
back in one click. A select never builds anything on a box: what has gone since is reported on its
pane's header, with one key that creates that one thing. The stage a select or the logo click
replaces is kept as a Previous stage card that puts it back — see [layouts](docs/terminal.md#layouts).
Pasting an image or dropping a
file onto a terminal uploads it to the box over the existing SSH connection and types the quoted
path at a Claude Code or shell prompt (never into a busy pane); selections and in-app OSC 52
copies land on your clipboard. An **agent switcher** (hold Ctrl+Shift, tap K) jumps to any agent pane across your boxes, with a preview and remappable hotkeys — see [agent switcher and hotkeys](docs/terminal.md#agent-switcher-and-hotkeys). **Voice dictation** (Ctrl+Shift+Space by default) records in your browser and
transcribes on the Tmuxifier host with local whisper.cpp — audio never leaves the host — and on a
pane running Claude Code the same button **links your mic to the box** so Claude Code's own
`/voice` works there. A **Host Shell** opens a terminal on the Tmuxifier host itself, and every
box row has a
**Reconnect** action, plus a confirm-gated **Forget host key** for a box you rebuilt. Details
in [terminal features](docs/terminal.md).

## Status, health & Fleet Command
A single server-side loop probes every box over a shared SSH ControlMaster with adaptive
backoff and bounded fan-out, so status traffic stays low enough never to trip a box's
`fail2ban`-style brute-force protection — no matter how many dashboard tabs are open. The same
samples feed optional per-box health sparklines and an event timeline (down/up transitions, resource
thresholds, and **agent needs-you / finished / exited** events, with optional browser
notifications). **Fleet Command** runs a command or saved script across any selection of boxes
as a persisted server-side job with per-box results. The full rate-limit-safety design is in
[status, health & Fleet Command](docs/fleet-and-health.md).

## Proxmox
With a Proxmox VE host configured (API token over pinned TLS; secrets encrypted at rest),
Tmuxifier can **provision LXC containers, and VMs cloned from a template VM you prepare**, from
reusable presets — DHCP, static, or NetBox-allocated `auto-static` addressing — and auto-link the
new guest as a box. Any box can also be linked by hand to an existing guest, container **or QEMU
VM**, unlocking lifecycle control: Start / Shutdown / Stop / Reboot, a **Re-address** that moves a
container or VM to another NetBox-managed VLAN/IP (next free address allocated, old record released;
a running container is re-plugged live, a running VM is restarted and normally comes back with new
SSH host keys), and a confirm-gated **Deprovision** that destroys the guest and releases its
NetBox IP. Token permissions, presets, the shell-framework update
clamps, and the lifecycle rules are in [the Proxmox guide](docs/proxmox.md).

## Standby dashboard
When no terminal is docked, the stage shows a standby dashboard: an **agents board** with every
agent pane sorted into needs-you, done, working and idle columns (a card jumps to that pane),
**service tiles** for your homelab's web services (with automatically resolved logos and
server-side liveness checks), a **fleet overview** card per box, and an **infrastructure
readout** of Proxmox node health and NetBox IPAM utilization. Four credentialed tile kinds go
beyond up/down: **Pi-hole**, **TrueNAS**, **UniFi**, and **Immich** render live stat cards from
their APIs — all read-only, with each secret AES-256-GCM encrypted at rest. Per-integration
setup walkthroughs are in the [dashboard guide](docs/dashboard.md).

## Themes
**Settings → Appearance** re-skins the whole app — chrome, standby dashboard, terminal glass and
the Fleet script editor — switching between the built-in **Vercel** (pure black, hairline gray,
deployment blue — the default), **Bench Instrument** (charcoal chassis, amber phosphor) and
**Original** (deep navy, cyan glow) looks. Each has a light and a dark mode, switched with the sun
or moon key beside the logo, terminals included. Both choices are saved on the Tmuxifier host so
every browser you sign in from follows the same pick; details, and how to add a theme, are in
[appearance & themes](docs/fleet-and-health.md#appearance).

## Security
Tmuxifier can SSH into your whole fleet, so the login gate is the crown jewel. It binds to
`127.0.0.1` by default. To reach it from anywhere else, **always use TLS**. The recommended way
is to leave it on loopback and publish it through a
[Cloudflare tunnel](docs/DEPLOY.md#publishing-through-a-cloudflare-tunnel-recommended): no
inbound port, a real certificate, and a hostname passkeys can use, at the price that TLS ends at
Cloudflare. The alternatives are another TLS reverse proxy, or setting
`TMUXIFIER_TLS_CERT`/`TMUXIFIER_TLS_KEY` to serve HTTPS directly (a self-signed cert works; browsers
show a one-time warning) with `TMUXIFIER_BIND` on the interface. Serving the login over plain
HTTP on a non-loopback address sends credentials in cleartext. Passwords are scrypt-hashed and login attempts are rate-limited per IP (set
`TMUXIFIER_TRUST_PROXY` behind a proxy so the limiter sees real client IPs); OIDC mode uses an
per-provider exact-email allowlist; the session cookie is signed, httpOnly, SameSite=lax, expires after 7 days
(server-enforced), and is marked `Secure` for local TLS or an `https://` base external URL.

Tmuxifier stores no SSH secrets — your keys and agent stay in the OS. The credentials it does
persist — the Proxmox API token, any added SSH management keys, the optional Proxmox root
password, the NetBox API token, each credentialed service tile's secret (a Pi-hole app
password or a TrueNAS/UniFi/Immich API key), and the private key of each connected GitHub app — are
all AES-256-GCM encrypted at rest (`data/proxmox.json`, `data/netbox.json`, `data/services.json`,
`data/github-accounts.json`, all `0600`) and never sent to the browser.

A passkey (see [authentication](docs/authentication.md)) is phishing-resistant — it only works
on the exact hostname it was enrolled against — and its sign-in path shares the same per-IP rate
limiter as password login, so it's an added way in without being an added way around the
lockout. Enrolled passkeys are public keys, not secrets, so `data/passkeys.json` is **not**
encrypted like the files above; it is still written `0600`. A self-signed cert good for an IP
address takes one `openssl` command — see
[docs/DEPLOY.md](docs/DEPLOY.md#tls-recommended-whenever-you-bind-off-loopback).

The sample systemd unit runs the server as a dedicated non-root user inside a systemd sandbox, so
a partial compromise that stays on the paths it was given (a path traversal held under one
folder, an argument injected into a child process, a hostile build step or dependency script) can
write only `data/` and the few other paths the unit opens (`~/.ssh` is read-only for the server,
though still readable), and the Host Shell is that user's shell, where `sudo -i` asks for a
password. It does not contain a bug that can read or write any path it names, and it does not
hide the fleet's SSH key from a server whose code is fully compromised: [docs/DEPLOY.md](docs/DEPLOY.md#what-the-sandbox-protects)
says what the sandbox stops and what it leaves open.

## Deployment
Run Tmuxifier as a long-lived **systemd** service. A deployment is just a checkout of the repo
plus the sample unit at [deploy/tmuxifier.service](deploy/tmuxifier.service), which runs the
server as a non-root user inside a systemd sandbox. Config (`.env`), certs (`tls/`), and state
(`data/`) all stay inside the repo folder, so `git pull` never touches your secrets (the
[MCP server](docs/mcp.md)'s own token is the exception: it is kept in the user's home, out of the
server's sight). An install
that already runs as root keeps working unchanged; moving to the sandboxed unit is opt-in.

**Recommended way to publish it: a Cloudflare tunnel.** Keep the server on `127.0.0.1` and put
`cloudflared` in front of it, with `TMUXIFIER_BASE_EXTERNAL_URL` set to the tunnel's hostname and
`TMUXIFIER_TRUST_PROXY` on. The host then opens no inbound port, the certificate is Cloudflare's
to renew, and passkeys get the hostname they need. What that costs (Cloudflare can read the
traffic, and the sign-in faces the internet) and the steps are in
[the deploy guide](docs/DEPLOY.md#publishing-through-a-cloudflare-tunnel-recommended).

The full guide (the unit walkthrough, what the sandbox does and does not protect, passwordless SSH
key setup for the service user, the Cloudflare tunnel, TLS certs, OIDC behind a tunnel, the
file-layout table, and password rotation) is [docs/DEPLOY.md](docs/DEPLOY.md).

## Attributions

Tmuxifier can optionally install and configure these excellent projects on your boxes during
provisioning:

| Project | Repository | What it does |
| --- | --- | --- |
| **Oh My Zsh** | [ohmyzsh/ohmyzsh](https://github.com/ohmyzsh/ohmyzsh) | Zsh framework with plugins, themes, and helpers |
| **Oh My Bash** | [ohmybash/oh-my-bash](https://github.com/ohmybash/oh-my-bash) | Bash framework with themes and completions |
| **Oh My Tmux** | [gpakosz/.tmux](https://github.com/gpakosz/.tmux) | Tmux configuration by Gregory Pakosz |

Each installs via its upstream bootstrap script and is skipped if already present on the box.

## Development
```bash
npm run dev    # vite + node --watch, proxying /api, /term and /live to the backend
npm test       # unit + integration (Vitest)
npm run test:e2e
```
