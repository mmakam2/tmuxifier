# The sandbox and `/proc/<pid>/root`: measured facts

Date: 2026-12-16. A record of one measurement on a live install (Ubuntu 26.04, systemd 259,
the unit as `deploy/tmuxifier.service` ships it, host access block present). It corrects what
`docs/DEPLOY.md` said the sandbox contains; it changes no code and not the unit.

## How it came up

The design work for server-side sessions first moved the
MCP token into the service user's home, on the reading that `ProtectHome=tmpfs` puts the home out
of the server's reach. The design's review asked whether a read inside the unit could reach it
anyway through `/proc`.

## P1. The server shares everything but its mount namespace (measured from outside, no root)

Compared `/proc/<server pid>/ns/*` with a shell of the service user outside the unit:

- user namespace: the same; PID namespace: the same; mount namespace: different.
- Both: the service user's uid, `CapPrm` and `CapEff` all zero. The server: `NoNewPrivs: 1`,
  `Seccomp: 2`.
- `systemctl show`: `PrivateUsers=no`, `ProtectProc=invisible`, `ProcSubset=all`. The unit's
  `/proc` is mounted `hidepid=invisible`, which hides processes the caller may not inspect:
  other users', not the service user's own.
- AppArmor: `unconfined`. `kernel.yama.ptrace_scope` is 1, which limits attaching and not this.

## P2. From outside, a process's root opens for the same user (measured, no root)

`ls -a /proc/<server pid>/root/home/<user>` from outside lists the server's own view of the home:
`.codex`, `.ssh`, `.tmuxifier-agent`, `.tmuxifier-uploads` and nothing else. The route crosses
mount namespaces.

## P3. From inside, the real home is listed (measured as root by the operator)

```bash
P=$(systemctl show tmuxifier -p MainPID --value)
T=$(pgrep -o -u tmuxifier -x 'tmux: server')
nsenter -t "$P" -m setpriv --reuid tmuxifier --regid tmuxifier --clear-groups --inh-caps=-all --no-new-privs \
  ls -a /proc/$T/root/home/tmuxifier | wc -l
```

Answer: `39`, the count the same listing gives from outside the sandbox. `nsenter -m` puts the
process in the unit's file system view, where the home is the tmpfs with four binds; the listing
came through the tmux server's root instead.

## P4. From inside, a file is created in the real home (measured as root by the operator)

```bash
nsenter -t "$P" -m setpriv --reuid tmuxifier --regid tmuxifier --clear-groups --inh-caps=-all --no-new-privs \
  sh -c "touch /proc/$T/root/home/tmuxifier/.sandbox-probe && echo WRITABLE || echo refused"
```

Answer: `WRITABLE` (the probe file was removed afterwards). `ProtectSystem=strict` makes the
file system read-only in the unit's own view; the same files reached through another process's
root are as writable as that process has them.

## P5. The user manager is not a way in (measured, both sides)

The first run of P3 named the service user's systemd manager and answered `No such file or
directory`. From outside the sandbox the same path fails for a shell of that user too: the
manager holds `CapPrm: 0000000800000000` (`CAP_WAKE_ALARM`), a capability the caller lacks, and
the kernel refuses to let a process inspect one that holds more than it does. Under
`hidepid=invisible` a refused process does not exist. Every other process of that user that was
tried from outside opened: shells, the tmux server, `ssh`, `node`, the MCP servers.

## What follows

- A read or write inside the unit that can name any path reaches whatever the service user can
  read or write, through any ordinary process of that user outside the unit. With the host access
  block that process always exists (the Host Shell's tmux server). Without the block it exists
  whenever that user has a shell, an agent or a job running.
- A bug held to the paths it was given (a traversal under one folder, a child's argument) is
  still stopped where the guide said.
- A server whose code is fully compromised gains nothing from this with the block present: it
  already runs anything through the user manager. With the block removed it is a second way out,
  beside an account on the host that trusts the fleet key.

## Not measured

- The unit's seccomp filter and cgroup were not part of P3 and P4 (`nsenter -m` enters the mount
  namespace only). `SystemCallFilter=@system-service` does not filter opening a path.
- Which change to the unit closes the route, and what it costs the server: `PrivateUsers=` (the
  kernel's check fails across user namespaces) and `PrivatePIDs=` (the unit sees only its own
  processes) are the candidates. Neither was tried.
- Other distributions and kernels.
