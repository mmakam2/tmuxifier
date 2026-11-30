# Server sandbox: a non-root, confined Tmuxifier service

Date: 2026-11-30. Status: design, awaiting approval. Size: a project.

## Intent

The Tmuxifier server is the most valuable process on its host: it holds the SSH key that
reaches every box, the key that opens every sealed secret, and it faces the network. Today it
runs as root with one hardening line (`NoNewPrivileges`), and `systemd-analyze security` rates
the unit **9.4 UNSAFE**. A bug in the server, in any dependency, or in a child it runs (a
compiler, Gradle, git) is root on the host.

This project makes the server an unprivileged, tightly confined service, ships that confinement
in the repo for every deployment, and moves the operator's own instance onto it. The operator
keeps a Host Shell; it becomes a non-root shell from which `sudo -i` reaches root when needed.

It is the first of three security layers the operator named (the server, agents on boxes,
credentials that reach in). The other two are separate projects.

## Goals

1. The service runs as a dedicated non-root user under a systemd sandbox whose exposure score is
   about 1.5 (measured, see Facts).
2. The sandbox ships in `deploy/tmuxifier.service` and `docs/DEPLOY.md`, not only on one host.
3. The Host Shell is that user's shell, running **outside** the sandbox, so `sudo` works in it
   and it survives service restarts as it does today.
4. Every feature that works today still works, or fails with one clear line that names the
   manual step. Nothing degrades silently.
5. A deployment that does not want the Host Shell can remove one marked block from the unit and
   get a server with no way to run anything outside the sandbox.
6. The operator's instance is migrated with a rollback that is one unit-file swap.

## Non-goals

- Confining agents on boxes, or changing what a messaged agent may do (layer 2).
- Device-token lifetime, the plaintext MCP token, device-readable routes (layer 3).
- Hiding the fleet SSH key from the server (an ssh-agent or a signing helper). Worth doing
  later; out of scope here.
- Network egress filtering. The server must reach arbitrary boxes and service tiles.
- Containers. systemd is already on the host and gives the same kernel features without a
  second runtime, an image to maintain, or a change to the self-contained principle.

## Anti-goals

- **A confined shell that looks normal.** If the Host Shell cannot be started outside the
  sandbox, the terminal must say so. It must never fall back to a shell inside the sandbox,
  where the filesystem is read-only and `sudo` fails with a message about a "container".
- **Root handed back by convenience.** No passwordless `sudo` beyond one exact command.
- **Breaking existing installs.** A deployment still running the old root unit must behave
  exactly as it does today after `git pull`.
- **Claims the design cannot keep.** The docs state what a compromised server can still do.

## What this protects against, stated plainly

The sandbox contains *partial* compromises well: an arbitrary file read or write, a path
traversal, an argument injected into a child process, a hostile build step or dependency
script. Those are stopped at `data/` and `~/.ssh`.

Against *full* code execution in the server it changes the result on the host, not on the fleet:

| A compromised server can… | Host access block present | Block removed |
|---|---|---|
| become root on the host | only by capturing the sudo password as the operator types it, or by typing into a pane that is already root | no |
| run code unconfined as the service user | yes, by typing into the Host Shell (by design) | no |
| change its own code or config | through the Host Shell, when the service user owns the checkout | no |
| read the rest of the service user's home (agent logins, shell history) | through the Host Shell | no |
| use the fleet SSH key, the sealed secrets, the Proxmox token | yes | yes |

The last row is why this is a first step and not the last one. Root on a box that hosts the
Tmuxifier machine (a hypervisor in the box list) is a way back to the host that no unit file
can close.

## Facts measured on 2026-11-30

A throwaway test on the operator's host (systemd 259, tmux 3.6, Node 26): a temporary user with
lingering enabled, a transient system unit running as that user under the property set below,
private tmux sockets only. Everything was removed afterwards.

- **F1.** The property set scores **1.5 OK** in `systemd-analyze security`. The live unit scores 9.4.
- **F2.** Inside the sandbox: `sudo` refuses (no-new-privileges); `/usr`, `/etc`, the repo, the
  user's own home and `~/.bashrc` are read-only; `/root` is unreadable; the home directory shows
  only what was bound in. The data directory and `~/.ssh` are writable. A pty can be opened
  (`PrivateDevices=yes` keeps `/dev/ptmx` and `/dev/pts`).
- **F3.** The system service manager refuses the non-root unit's `systemd-run` ("interactive
  authentication required"). A non-root server cannot ask PID 1 for a unit.
- **F4.** `systemd-run --user --scope -- tmux … new-session -d`, the user-level form of what
  `localTmuxScope.js` does today, starts a shell that is **still in the sandbox**: same mount
  namespace, `NoNewPrivs: 1`, `sudo` refused, home read-only. A scope only moves the cgroup.
- **F5.** `systemd-run --user -p Type=forking -- tmux … new-session -d` (a transient *service*
  of the user's own manager) starts a shell that is **outside**: the host's mount namespace,
  `NoNewPrivs: 0`, `sudo` works, home writable. It outlives the sandboxed unit.
- **F6.** Reaching the user's manager from inside the sandbox needs
  `/run/user/<uid>/systemd/private` bound in. Binding `/run/user/<uid>/bus` alone failed
  ("Failed to connect to user scope bus via local transport"). Both were bound in the passing
  run; whether `systemd/private` alone is enough was not isolated.
- **F7.** With neither bound, `systemd-run --user` fails. That is the "block removed" column.
- **F8.** node-pty inside the sandbox attached to the outside tmux server, typed a command and
  read its output. The socket directory `/tmp/tmux-<uid>` was bound in under `PrivateTmp=yes`.
- **F9.** `MemoryDenyWriteExecute=yes` kills Node at start. It cannot be used.
- **F10.** The outside shell gets the user manager's environment, not the server's (`PATH`
  differed between F4 and F5).

Property set tested (uid 1001 in the test):

```
User=…  UMask=0077  NoNewPrivileges=yes
ProtectSystem=strict        ReadWritePaths=<data>
ProtectHome=tmpfs           BindPaths=<home>/.ssh
PrivateTmp=yes              BindPaths=/tmp/tmux-<uid>
PrivateDevices=yes
ProtectKernelTunables=yes  ProtectKernelModules=yes  ProtectKernelLogs=yes
ProtectControlGroups=yes   ProtectClock=yes          ProtectHostname=yes
RestrictSUIDSGID=yes  LockPersonality=yes  RestrictRealtime=yes  RestrictNamespaces=yes
CapabilityBoundingSet=      AmbientCapabilities=
SystemCallFilter=@system-service  SystemCallErrorNumber=EPERM  SystemCallArchitectures=native
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
ProtectProc=invisible
BindReadOnlyPaths=/run/user/<uid>/bus /run/user/<uid>/systemd/private
```

Not measured, and the plan must prove each before building on it:

- **U1.** `systemd-run --user --pipe --wait` from inside the sandbox carrying a script's stdin,
  stdout, stderr and exit status (the installers' transport).
- **U2.** The real server under this property set: ssh ControlMasters, the `-O forward -R` mail
  forward, the whisper server, the `/term` and `/live` WebSockets, `fs.watch` on a bound
  directory seeing a change made from outside.
- **U3.** The socket directory after a reboot: `/tmp/tmux-<uid>` does not exist until tmux
  first runs, and a bind of a missing path either fails the unit or is skipped.
- **U4.** The test suites (`npm test`, e2e, `test/helpers/localBox.js`'s own sshd) running as a
  non-root user. They have only ever run as root on this host.
- **U5.** A process a host-runner script leaves behind on purpose (the voice link's feeder)
  still running after the unit that started it has ended (see "Rules for the host runner").
- **U6.** The cost of one transient unit per local sample: the OSC reporter sweep runs on every
  sample of the Host Shell (`localAgent.js`). If it is too slow or too noisy in the user
  journal, the sweep is rate-limited; it is never moved back inside the sandbox.

Found by reading the code, to be confirmed under U2: `deviceHostGuard.js` calls
`os.networkInterfaces()`, which needs a netlink socket. With `RestrictAddressFamilies=AF_UNIX
AF_INET AF_INET6` the guard would fail closed and refuse every device-token `POST /api/boxes`
(the MCP `add_box` tool, the phone app) with a misleading reason. The shipped set adds
`AF_NETLINK` if the test confirms it, and `add_box` is in the walk.

## Approaches

**A. Keep root, add the sandbox.** Smallest change. Rejected: a root process that can reach the
service manager can ask it for a unit that runs anything as root, and the Host Shell needs
exactly that reach. The sandbox would have a door by construction.

**B. A dedicated non-root user, the sandbox, and the Host Shell started through that user's own
service manager.** Picked. The user manager can only start things as the same user, so the
most a compromised server gains through it is "unconfined as the service user"; root needs the
password. F3 to F5 show it works. Chosen by the operator on 2026-11-30, who asked for "a non
root shell that I can sudo -i into root if needed".

**C. As B, but the Host Shell is a separate user reached over ssh to localhost, like any box.**
Rejected: the server would hold the key to that user, so the separation is in name only, and it
throws away the Host Shell's own code paths (local marker watch, local sampler, device guard).

## Design

### 1. Two ways to run things on the host

Today every local action is a direct child of the server (`/bin/sh -c`, `tmux`, `systemd-run
--scope`). Under the sandbox a direct child is confined, which is right for some actions and
wrong for others. The server gets a second way, the **host runner**: a transient service of the
service user's own manager (`systemd-run --user`, F5), which runs outside the sandbox.

One setting chooses the behaviour, set by the unit file, default unchanged:

- `TMUXIFIER_HOST_RUNNER=direct` (default, and what every existing install keeps): everything
  as today, byte for byte, including `systemd-run --scope` as root.
- `TMUXIFIER_HOST_RUNNER=user-manager` (set by the new sample unit): the split below.

This is my call. It is explicit rather than detected (uid, a socket's presence) because a wrong
guess produces the anti-goal: a confined shell that looks normal.

In `user-manager` mode:

| Action | Runs | Why |
|---|---|---|
| Attach to the Host Shell (`sessions.openLocal`) | direct | needs only the tmux socket (F8) |
| tmux reads and selects: local sampler's listings, pane capture, window/pane select, upload path injection, phone zoom | direct | tmux socket only |
| Create the Host Shell's tmux session | host runner, `Type=forking` | the whole point (F4 vs F5) |
| Scripts that write the service user's home: shell framework install (`ensureReady`), the hook, OpenCode plugin, OSC reporter and voice-link installers | host runner | home is read-only inside |
| The OSC reporter sweep, the voice link's audio writer | host runner | they start or are long-lived processes that hold files in home |
| The APK build (Gradle) | host runner | needs `~/.gradle`, the SDK, and write access to `android/`, which must stay read-only to the server |
| Voice install (git, cmake, the build, the model download) | direct, confined | a compiler and a download are exactly what should be confined; `vendor/whisper` is made writable for it |
| ssh, ssh-keygen, the whisper server | direct, confined | as today |

Rules for the host runner:

- **It is the only place `systemd-run --user` is built**, and it runs fixed argv: a script the
  server already builds today, or a constant. Nothing new reaches a command line.
- **Fail closed.** If it cannot run, the action fails with one line that says what is missing
  (lingering not enabled, the manager's socket not visible). `openLocal` in this mode attaches
  only and never creates: `new-session -A` from the pty would create the confined shell.
- **A timeout stops the unit**, not only the `systemd-run` client; killing the client leaves the
  unit running.
- **Two forms, chosen per call site.** The default runs a script to completion and takes
  everything it started with it when it ends (a transient service kills its cgroup when the
  main process exits). The second form lets the script leave a process behind
  (`KillMode=process`), and exactly two call sites use it: the voice-link installer, whose
  `ensure.sh` starts the resident silence feeder, and the audio writer, which forks its
  successor on handover. Without it the feeder dies with the unit and leaves a FIFO with no
  writer, which hangs `snd_pcm_open`. The box-side assets stay shared and unchanged. This is my
  call; the price is that a timeout on those two sites stops only the main process (U5).
- **The environment is passed explicitly** where the script needs one (F10).
- The existing rules still hold: exact tmux targets, the `local` session only, never created
  from an HTTP request.

### 2. What the sandbox lets through

Writable: `<repo>/data`, `<repo>/vendor/whisper`, `~/.ssh` (ssh appends to `known_hosts`;
`ssh-keygen -R` rewrites it by rename, so the directory, not the file, must be writable),
`~/.tmuxifier-uploads` (Host Shell paste and drag-drop).

Read-only binds from the hidden home: `~/.tmuxifier-agent` (the Host Shell's agent markers,
read and watched by the server), `~/.codex/auth.json` when present (AI-auth seeding).

Everything else in home is invisible. The repo, `.env`, `config.json`, `tls/`, `dist/` and
`node_modules/` are read-only: the server cannot rewrite its code or its configuration.

Two things follow from that:

- **The server stops writing `config.json`.** One route does today: `PATCH /api/local-shell`
  saves the Host Shell's shell choice (`none`/`omz`/`omb`) there with `upsertConfigFile`, and
  under the sandbox it would install the framework and then answer 500. The choice moves to a
  small store under `data/`, in both runner modes; a `localShell` already in `config.json` is
  read as the default when the store has none, so an existing install keeps its choice with no
  migration step. This is my call: the alternatives were a writable repo root, which gives back
  the ability to rewrite auth mode and the runner setting, or a switch that only works on root
  installs.
- **A config value that names a file must name one the sandbox can see.** The FCM credential
  and app-config knobs are paths; a path under a home directory is hidden. The rule, which the
  self-contained principle already states, goes into `docs/DEPLOY.md`: such files live inside
  the repo folder (gitignored).

Host access block (one marked group of lines in the unit, removable as a whole): the user
manager's socket (F6) and the tmux socket directory (F8).

Two consequences the builder must handle:

- A bound directory must exist when the service starts, including after a reboot (U3). The
  deployment steps create the home directories once; the tmux socket directory needs a
  mechanism that survives `/tmp` being emptied (a tmpfiles.d entry or an `ExecStartPre=+`
  line are the candidates; pick by testing a start with the directory removed).
- A bound directory that is deleted and recreated outside is a different directory; the server
  keeps seeing the old one until restart. `createLocalMarkWatch` already notices a replaced
  directory through its held fd; in this mode it logs that a restart is needed.

Not used: `MemoryDenyWriteExecute` (F9). `PrivateNetwork`, `IPAddressDeny` and `PrivateUsers`
(the server is a network client of arbitrary hosts and must see its own user).

### 3. Features that change

- **Voice install** never runs `apt-get` unless the server is root. When `cmake` is missing it
  fails the job with the command to run as root. Everything else in the job is unchanged.
- **APK build** with the host access block removed refuses with the `gradlew` command to run by
  hand. With the block present it works as today.
- **Shell framework install** for the Host Shell: the box installer uses the package manager
  when zsh is missing. As a non-root user that step fails; the error names the package to
  install as root.
- **Host Shell with the block removed**: opening it says the Host Shell is disabled by the
  service unit. The Settings switch cannot turn it back on, because the unit, not the stored
  setting, decides.

Residual, accepted and documented: the server can write `vendor/whisper`, so an operator who
later runs `npm run setup-voice` by hand runs a tree the server could have altered; and it can
write `~/.ssh/authorized_keys`, which would let it log in to the host as itself, outside the
sandbox. The deployment steps close the second with an sshd rule that refuses logins as the
service user (my call: one line of sshd config instead of relocating `known_hosts` and making
`~/.ssh` read-only, which touches every ssh argv builder and the jump-host path).

### 4. Repo deliverables

- `deploy/tmuxifier.service`: the sandboxed unit, with placeholders for the user, its uid and
  the paths, and the host access block clearly marked. A comment for each directive that is
  load-bearing or deliberately absent.
- `docs/DEPLOY.md`: a fresh install (create the user, enable lingering, sudo, the sshd rule,
  the directories, substitutions); migrating a root install; the table from "What this
  protects against"; how to verify (the process's `NoNewPrivs`, `CapBnd`, `Seccomp` and uid,
  and the `systemd-analyze security` score). No new verification tool.
- Code: the host runner and its use at the sites in section 1; `openLocal`'s attach-only mode;
  the voice-install and APK-build changes; the Host Shell choice's store under `data/` (wired
  into the shutdown flush if it is debounced, and listed in `CLAUDE.md`'s data table); the
  config knob in `config.js`, `.env.example` and `docs/configuration.md`.
- `CLAUDE.md`, `AGENTS.md`, `README.md`, `docs/terminal.md` (Host Shell): updated.
- Tests, real code as the repo requires: the host runner's argv builders; each call site in
  both modes through the existing injected transports; a test that reads the shipped unit file
  and pins the directives that matter (non-root user, `ProtectSystem=strict`, the write list,
  no `MemoryDenyWriteExecute`, the block markers). The acceptance test is the live walk below:
  unit tests cannot observe a namespace.

### 5. Moving the operator's instance

Order matters; nothing is moved, only copied, until the walk passes.

1. Prove U1 to U4 with throwaway units and a throwaway user. U4 decides how much test-suite
   work rides along.
2. Create the service user with a password the operator sets, in the `sudo` group, lingering
   enabled, the sshd rule in place. One sudoers line: passwordless for exactly
   `systemctl restart tmuxifier`, so a deploy from a Claude session still works. A compromised
   server gains nothing by restarting itself.
3. Copy the SSH key, `known_hosts` and ssh config to the new home. The key is the same, so no
   box changes. Copy what Claude sessions and the Host Shell use from root's home (agent
   config, memory, skills, plugins and MCP config, shell rc files, git and `gh` credentials,
   the Gradle cache), then fix any absolute `/root` paths inside it. The plan lists these by
   inventory, not from memory. Files that `.env` names by a path under root's home (push
   credential files, for example) move into the repo folder, and `.env` follows.
4. Give the checkout to the service user. Run the test suites as that user.
5. With no job running: keep the old unit beside the new one, install the new unit, restart.
6. Walk it live: sign in (password or OIDC, passkey); open a box terminal; open the Host Shell
   and check it is the service user, that `sudo -i` asks for the password and works, and that
   it survives a restart; run a setup job on the test box; a fleet command; paste an upload
   into a box and into the Host Shell; dictate; agent state and a mail thread; a Proxmox
   status read; the MCP server from Claude Code, including `add_box`; the phone app and a push
   notification; changing the Host Shell's shell in Settings. Then the verify commands.
7. Rollback at any point: put the old unit back and restart. Root can read everything the
   service user owns, and root's own SSH files were never removed.
8. After a week without rollback: remove root's copies of the key and the agent logins.

The operator's current sessions live in root's tmux server. The cutover does not kill them, but
the browser's Host Shell will show the new user's tmux from then on; the old sessions are
reachable only from a root shell until they are closed.

## Left to the builder

- Module and function names, and whether the host runner is one module or part of
  `localTmuxScope.js`.
- The mechanism that makes the tmux socket directory exist at start (U3).
- Whether `systemd/private` alone is enough for the block (F6); bind the minimum that works.
- Whether `NoExecPaths` on the writable directories is worth adding once the whisper build's
  needs are known.
- The exact wording of the failure lines, within "one line, names the manual step".
