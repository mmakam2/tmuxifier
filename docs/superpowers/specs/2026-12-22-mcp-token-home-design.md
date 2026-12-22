# The MCP token leaves the repo folder

Date: 2026-12-22. Status: approved by the operator on 2026-12-22. Second step of the
hardening project whose first step closed the `/proc/<pid>/root` route
(`2026-12-21-sandbox-private-users-facts.md`). Takes up what
`2026-12-15-server-side-sessions-design.md` deferred.

## Why

`data/mcp-token.json` holds a device token in plaintext, and the sandboxed server can read all of
the repo folder. Whoever gets the server to read that file can do what a device can (Fleet
commands on every box, typing into panes, provisioning, power actions) from anywhere the app
answers, until the device is revoked. The server itself never needs the file.

## Goal

Under the shipped unit, no path the server can open leads to the MCP token file. An enrolled
operator does nothing for the MCP server to keep working.

## Non-goals

- The fleet SSH key and what `.env` holds. The key is the next step; until then a read that can
  name any path still gets it.
- Code running in the server. With the host access block it can start a process outside the
  sandbox, which reads the home as the service user.
- A write into `data/`: a digest written into `devices.json` is still a device token.
- A token the operator puts in the repo's `.env` as `TMUXIFIER_MCP_TOKEN`. It works as before and
  stays readable; the docs say so.

## Approaches

- **A. The service user's home (picked by the operator, 2026-12-22).** The unit's
  `ProtectHome=tmpfs` already hides it and `PrivateUsers=true` closed the way around. No root step
  and no unit change. Costs a second exception to "everything lives in the repo folder", and
  moving to another host means enrolling again.
- **B. A folder in the repo that the unit hides (`InaccessiblePaths=`).** Keeps the rule, but every
  operator must install the unit again as root, and with an older unit the token is readable with
  no sign of it. Not measured: the user's systemd manager on this host does not apply mount
  settings, so the test needs root.
- **Dropped: sealing the file in place.** The server can read whatever key would open it.

## Design

**Place.** `~/.config/tmuxifier/<install>/mcp-token.json`. `<install>` is the checkout folder's
name plus the first 8 hex digits of the SHA-256 of its real path, so two checkouts never share a
token. Folders are created `0700`, the file `0600`. `XDG_CONFIG_HOME` is ignored: an MCP client
may start the process with another environment than the shell that enrolled, and the two must agree.

**Content.** Unchanged: `{ id, name, token, url, enrolledAt }`.

**Moving an existing file.** The MCP server at start, and `mcp-enroll` after a successful
enrollment, look for `data/mcp-token.json`:

| old file | new file | result |
| --- | --- | --- |
| usable | missing or unusable | written to the new place, then the old one is deleted |
| usable | usable | the later `enrolledAt` is kept (a tie or a missing date keeps the new file), the old one is deleted |
| unusable | any | left alone, one line on stderr |

The old file is deleted only after the new one is in place. If the new place cannot be written,
the MCP server uses the old file and says so on stderr: it never stops working because of the
move. Two processes starting together do the same atomic write; a file already gone is not an
error. The move happens even when `TMUXIFIER_MCP_TOKEN` is set, since the point is the file.

**Enrolling.** `mcp-enroll` creates the folder and proves it can write there before it contacts
the server, because a pairing code works once and a token is shown once. If the final write still
fails, the message names the device to revoke. Success prints the full path.

**Precedence.** Unchanged: environment, then the file.

**Added after the review.** The home is the account's own, from its passwd entry, not `$HOME`: a
client with a HOME of its own would have taken the only copy there. With no usable home nothing
moves. A file owned by another account is not moved either. Both are said on stderr at every start.

## What the operator does

Nothing is required. Recommended once: enroll again and revoke the old device in Settings →
Devices, because the old token was readable by the server for as long as it was in `data/`, and
backups of `data/` still hold it.

## Going back

An older version looks only in `data/`, so after a rollback the MCP server says there is no token:
enroll again. The server and the web app are not affected either way.

## Checks

- Unit: the place (a symlinked checkout gives the same name, two checkouts differ), every row of
  the table, file and folder modes, a new place that cannot be written.
- Enrolling: an unwritable home fails before any request is sent.
- Full process: `spawnMcp` with a home of its own moves a token and answers a tool call with it.
  Every test passes its own home, so none touches the runner's `~/.config`.
- On the host: the worktree's MCP server enrolled as a second device against the live app, then
  revoked. After the merge, the live checkout's old file is gone and its MCP server answers.

## Docs in the same change

`CLAUDE.md` and `AGENTS.md` (the self-contained principle gains this exception; the command
list), `docs/mcp.md`, `docs/DEPLOY.md`, `.env.example`, and in `docs/architecture/`:
`data-files.md`, `security.md`, `android-mcp.md`. Also the comment in `src/server/server.js` that
names the old place. No unit change, so no root step in the release notes.

## Left to the builder

Where the path and move helpers live under `src/mcp/`, and the exact words of the messages.
