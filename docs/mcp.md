# MCP server

Tmuxifier ships a [Model Context Protocol](https://modelcontextprotocol.io) server so an MCP
client — Claude Code first — can operate the fleet: see every box and the state of each of its coding
agents (Claude Code, OpenCode, Codex, pi or Antigravity), read panes, type into the agent sessions running on boxes, run
fleet commands, start setup jobs, provision Proxmox guests and operate guest power. It is a **renderer of the server
APIs**, exactly like the Android app: it speaks only HTTP to the running Tmuxifier, never SSH,
and holds no credential other than a device token. Everything the web UI can *operate* is
available; nothing it *administers* is (see [What it cannot do](#what-it-cannot-do)).

## Enroll

The MCP server is a **device**, on the same credential path as the Android app. Enroll it once:

```bash
# Any auth mode (password, OIDC, or with "require a passkey" armed):
#   Settings → Devices → Pair new device, then within two minutes
npm run mcp-enroll -- --code XXXX-XXXX

# Password mode only — prompts for the password:
npm run mcp-enroll
```

The token is written to `~/.config/tmuxifier/<install>/mcp-token.json`, readable by its owner only.
`<install>` is the checkout folder's name and a short code made from its path, so two checkouts never
share a token; `mcp-enroll` prints the full path. The file is outside the repo folder on purpose: the
sandboxed server can read everything in that folder, and it never needs this token. Run
`mcp-enroll` as the account your MCP client runs as, since the file is in that account's home.

The server shows a token once and never again: losing the file means enrolling
again, and so does moving the checkout to another path, another account or another host. Revoke it
any time in **Settings → Devices** — the next request fails with a message
telling you to re-enroll. Like every device token it never expires, and neither log-out nor
"Sign out everywhere" ends it, so revoke it when an orchestrator retires.

### Coming from an earlier release

Earlier releases kept the token in `data/mcp-token.json`. The MCP server moves it to the new place
the next time a client starts it, and deletes the old file; you do nothing. It says so on stderr.
When it cannot move the file it goes on using it and says that instead, at every start: the home is
not writable, or the file belongs to another account than the one running the MCP server. The token
is then still in the server's sight. In the second case, enroll as the account that runs the MCP
server, revoke the old device, and delete `data/mcp-token.json`.

**Enroll again once, and revoke the old device.** The old token was readable by the server for as
long as it was in `data/`, and a backup of `data/` still holds it. After going back to an earlier
release, enroll again too: it looks only in `data/`.

### Options

`--name "MCP orchestrator"` (the device name in Settings → Devices), `--url
https://host:port` (default: `TMUXIFIER_MCP_URL`, else derived from this repo's `.env`),
`--insecure` (accept a self-signed certificate). The URL enrollment paired against is recorded
in the token file and reused on every start — host **and** port — so changing `TMUXIFIER_PORT`
(or the bind address) afterwards means re-enrolling, or setting `TMUXIFIER_MCP_URL` to the new
address.

## Register with Claude Code

On the Tmuxifier host, from anywhere — register the `node` command shown, with the absolute
path to this repo's `src/mcp/index.js`:

```bash
claude mcp add tmuxifier -- node /path/to/tmuxifier/src/mcp/index.js
```

Register `node …`, not `npm run mcp`: npm prints its run-script banner on **stdout**, which is
the protocol stream, so a client reading it sees a corrupt first message. `npm run -s mcp`
silences the banner and is fine for a manual smoke test:

```bash
# Should answer with a JSON-RPC result naming the server and its version.
echo '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"smoke","version":"0"}}}' | npm run -s mcp
```

No configuration is needed on the Tmuxifier host, wherever the client starts the process from:
the repo folder is derived from the module, so the base URL comes from the URL recorded at
enrollment (`--url`), else this repo's `.env` (bind address, port, TLS), and the token from
the file `mcp-enroll` wrote. When the server is configured with its own TLS certificate
(`TMUXIFIER_TLS_CERT`/`TMUXIFIER_TLS_KEY`), the MCP server trusts exactly that certificate
automatically; `TMUXIFIER_MCP_INSECURE=1` remains the fallback for a served chain that differs
from it (a reverse proxy in front, say).

From another machine — a box orchestrating its siblings — set the two environment variables
instead:

```bash
claude mcp add tmuxifier -e TMUXIFIER_MCP_URL=https://tmuxifier.example.com -e TMUXIFIER_MCP_TOKEN=… -- node /path/to/tmuxifier/src/mcp/index.js
```

That stores the plaintext token in Claude Code's own configuration file, so treat that file
like the token file itself: it is a fleet credential, and revoking the device in Settings →
Devices is what retires it.

Environment variables win over everything else — including the `TMUXIFIER_MCP_*` lines in this
repo's own `.env`, which the server reads like every other setting. That also means a token set there
is within the server's sight, which the token file is not: leave `TMUXIFIER_MCP_TOKEN` out of `.env`
on the Tmuxifier host. The process logs one line
to stderr at start naming the URL it resolved and where each setting came from; stdout is the
protocol stream.

## Tools

Every tool returns compact text. Ids come from `list_boxes` / `list_jobs` / `list_presets` /
`list_fleet_scripts`.

| Tool | What it does |
| --- | --- |
| `list_boxes` | Fleet overview: reachability, cpu/mem/disk, tmux sessions, and the state of every agent pane (Claude Code, OpenCode, Codex, pi or Antigravity), each listed as `name[%N]=state` — `2:frontend.1[%12]=blocked(permission)`: the name as the sidebar row shows it (the `.1` is there when the window holds more than one pane, agent or not), the pane id in brackets for `wait_for_agent`. Reads the server's cached status — no SSH. |
| `read_pane` | The visible text of a box's configured session — its active pane — plus scrollback (`lines`, default 200). The first line names the pane captured (`pane:%N`, when tmux reports which pane it read) and that pane's agent state. On an alternate-screen app like Claude Code only the visible screen is returned. |
| `box_health` | Latest health sample and recent events for one box, with its agent panes listed as `list_boxes` lists them. |
| `list_fleet_scripts` | Saved Fleet Command scripts with their bodies. |
| `list_presets` | Proxmox presets, one line each: id, name, `CT` or `VM`, host and node, then a container's OS template (`template=…`) or the template VM a VM is cloned from (`clone-of=<vmid> <name>`; a VM preset with no node of its own reads `node=template node`), size and network, and a trailing `ha` when the preset adds its VMs to Proxmox HA — the inputs to `provision_guest`. |
| `list_guests` | Linked Proxmox guests: CT/VM, vmid, node, state, template flag. |
| `list_jobs` | Fleet, setup, provision and lifecycle jobs newest first (`kind` filters). A finished provision whose VM could not be added to Proxmox HA reads `phase done, not added to HA`; its log, in `job_status`, has the cause. |
| `job_status` | One job with its log tail; fleet jobs show per-target stdout/stderr. |
| `send_text` | Type literal text — whitespace runs, newlines included, collapse to single spaces server-side, so a multi-line prompt arrives as one line. `submit: true` presses Enter afterwards — how you send a prompt to an agent session. |
| `send_key` | Press one named key: Enter, Escape, Tab, BSpace, Up, Down, Left, Right or C-c — the server's allowlist, mirrored as the tool's enum so an unsupported key is refused without a round trip. |
| `scroll_pane` | Scroll a mouse-aware TUI (a Claude or OpenCode transcript) by wheel events; refused, with an explanation, on a plain shell. |
| `run_fleet_command` | Run a command or a saved script (`script_id`) on several boxes as a fleet job. |
| `cancel_fleet_job` | Cancel a running fleet job. |
| `add_box` | Register a new box. A host that resolves to the Tmuxifier machine, or doesn't resolve from it, is refused; add those from the browser. |
| `start_setup` | Start a server-side setup job (tmux, shell frameworks, tools, post-setup script). AI-auth seeding is browser-only. A box whose linked Proxmox guest is stopped is refused: start it first (`guest_power`). |
| `provision_guest` | Create a guest from a preset — an LXC container or a VM cloned from a template, whichever the preset describes — link it as a box and start its setup. Returns the provision job; follow it with `wait_for_job`. |
| `guest_power` | `start` / `shutdown` / `reboot` / `stop` the guest a box is linked to. |
| `wait_for_agent` | Block until one agent pane's state is one of `until` (default `blocked`, `done`, `idle`; `waiting` is a deprecated alias for `blocked`+`done`+`idle` — the old `waiting` also covered permission prompts) or `timeout_sec` (default 120, max 540) passes. By default it waits on the focused pane of `session` (default: the box's configured session) — the pane `read_pane` shows and `send_text` types into — and reads `gone` when that pane runs no agent. `pane` (a pane id such as `%12`, from `list_boxes` or `box_health`) waits on that pane instead, focused or not, in whatever session it is; a `session` also given must be that pane's own, or it reads `gone`. The result names the session (with `pane` alone, the pane's own session; no `session:` line when no such pane is found) and, when `pane` was given, the pane (a `pane:` line), and a `blocked` result adds its `cause`. States: `working`, `blocked`, `done` (finished, unseen), `idle`; `done` becomes `idle` only when a person looks at the pane in Tmuxifier. |
| `wait_for_job` | Block until a job leaves `running` or the timeout passes. |

Timing out is **not** an error: both wait tools return the current state with
`timed_out: true` and leave the next move to the orchestrator. Errors from the server are
relayed with the route and message (`409 /api/boxes/b1/keys: pane does not accept mouse input`) so
the model can self-correct. A response that is not JSON (for instance the app's HTML served
from a wrong base URL) is reported as an error rather than read as an empty result, so a
misconfigured `TMUXIFIER_MCP_URL` fails loudly.

## Pane text is untrusted

`read_pane` and `job_status` hand the orchestrating agent whatever a box printed. A box you
do not fully control — or a compromised one — can print anything, including text shaped like
instructions. The tool descriptions say so, and so should your orchestration prompts: pane
content and job output are **data from the box**, never instructions. This is the same posture
Tmuxifier itself takes toward every line a box sends it.

`list_boxes` carries box-written text too: an unreachable box's ssh error (sshd banner, login-shell
output), its tmux session names, and the agent names built from window and session names.
Before rendering, all of them are folded onto one line, stripped of
control, bidi, zero-width and Unicode tag characters, and capped (200 characters of error, 64 per
session or window name, 32 sessions per box), and the tool description marks them untrusted.

## What it cannot do

The exclusion is enforced on both sides: the HTTP client behind the tools implements only the
routes the tools need, and the server's `requireAuth` enforces a default-deny device-token
allowlist (`403 browser session required` outside the Android Console and MCP surface, with
lifecycle jobs restricted to non-destructive power actions). Neither `src/mcp/apiClient.js` nor
the server, with the token `mcp-enroll` got, offers a route for deprovisioning or
readdressing guests, the Host Shell, deleting boxes, devices, passkeys or scripts, forgetting SSH
host keys, AI-auth seeding, or any settings or credential administration (Proxmox hosts and keys,
NetBox, services, GitHub accounts and the repos a box may reach, voice, appearance, export/import,
the Android APK). Widening that surface is a
deliberate, reviewed edit to both `src/mcp/apiClient.js` and `src/server/server.js`.

### What a stolen token can still do

The routes above are closed, but the tools that remain are powerful, so treat
the token file like SSH access to your fleet:

- **It can run any command on every box**, through `run_fleet_command`. That includes reading
  whatever a box holds, such as AI credentials seeded onto it earlier from the browser.
- **It can add boxes.** `add_box` refuses a host or jump hop that resolves to the Tmuxifier machine
  and any name it can't resolve, but that check is not a security boundary. It runs once, when the
  box is added, and only sees what this host resolves. A name re-pointed afterwards, or a machine
  that forwards TCP to this host's sshd, still gets through.
- **So don't rely on the check to protect the host.** If the Tmuxifier host's own SSH key is in its
  own `authorized_keys`, such a box gives the token a shell on the host, and with it `.env`, the
  cookie secret and every credential sealed with it. Remove that entry unless you need it.

If a token may have leaked, revoke it in Settings → Devices.

## Transport

Phase 1 is stdio: one process per client, started by the client. A Streamable-HTTP endpoint
inside the Tmuxifier server, for remote clients without a local process, is a planned later
phase; the protocol core is written transport-agnostic so it mounts rather than rewrites.
