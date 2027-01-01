# Architecture reference

The per-module reference for Tmuxifier. `CLAUDE.md` / `AGENTS.md` at the repo root are the map:
what each module is, in a line, and the load-bearing rules that cut across modules. The files
here hold each module's full entry: its routes, fields, limits, failure modes and the tests that
pin it. The reason behind a rule, and the incident that produced it, is in the module's own
header comment.

| File | Covers |
|---|---|
| [server-core.md](server-core.md) | `index.js`, config, `hostRunner.js`, JSON persistence, sealing, TLS pinning, auth, passkeys, device tokens, push |
| [server-routes.md](server-routes.md) | `server.js`: every route group with its gates (saved layouts among them), the `/term`, `/voice-link` and `/live` WebSockets |
| [boxes-ssh-tmux.md](boxes-ssh-tmux.md) | the box store, ssh argv builders, box actions, PTY sessions, the Host Shell, uploads, known hosts, saved layouts and their tmux scripts |
| [setup-and-agent-stacks.md](setup-and-agent-stacks.md) | setup jobs, AI-auth seeding, the Claude hook, voice link, the OpenCode plugin, the OSC 7501 reporter |
| [status-and-health.md](status-and-health.md) | probes and parsers, the poller, the watch stream, `/live`, health history and events |
| [agent-mail-and-workers.md](agent-mail-and-workers.md) | agent messaging (policy, store, files, hub, listener, forward, `tmx`) and agent workers |
| [github-access.md](github-access.md) | repo-scoped GitHub access: the connected accounts, a box's repo list, the push and its two box-side scripts, the token keeper |
| [fleet-services-voice.md](fleet-services-voice.md) | Fleet Command, dashboard service tiles and integrations, icons, voice dictation, UI settings |
| [proxmox-netbox.md](proxmox-netbox.md) | Proxmox validation, store, API, provisioning, inventory, lifecycle; NetBox |
| [web-client.md](web-client.md) | every `src/web/` module, by feature |
| [android-mcp.md](android-mcp.md) | the Android app and the MCP server |
| [data-files.md](data-files.md) | each file under `data/` and how its secrets are kept |
| [security.md](security.md) | the security notes in full: login paths, credentials, SSH, the sandbox's limits, voice |

Where an entry says "Load-bearing rules", it means that section of `CLAUDE.md` / `AGENTS.md`.

These are living docs, unlike the dated records under `docs/superpowers/`: a change to a module
updates its entry here in the same commit.
