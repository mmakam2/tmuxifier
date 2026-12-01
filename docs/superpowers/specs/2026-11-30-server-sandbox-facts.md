# Server sandbox: measured facts

Date: 2026-11-30. Companion to `2026-11-30-server-sandbox-design.md` (its U1–U6) and the plan's
Task 1. Measured on one host: systemd 259, tmux 3.6, Node 26, OpenSSH from the distro.

Method: a temporary user with lingering enabled; every proof is a transient system unit running
as that user under the design's property set (`systemd-run --wait --pipe … -- <command>`), with
private tmux sockets only. The user, its home, its data directory and its units were removed
after each run and the removal was checked.

## U1. A script's stdin, stdout, stderr and exit status through the user manager

```
printf payload | systemd-run --user --pipe --wait --collect --quiet -- \
  /bin/sh -c 'cat > "$HOME/u1.out"; echo out; echo err >&2; exit 7'
```

From inside the sandbox: stdout `out`, stderr `err`, exit status 7, and outside the sandbox
`~/u1.out` holds `payload`. **Pass.**

**The manager's two sockets serve different call forms, and both are needed:**

| Bound into the sandbox | start, no `--wait` | `systemctl --user stop/kill/is-active` | `--pipe --wait` |
|---|---|---|---|
| `/run/user/<uid>/systemd/private` only | works | works | fails |
| `/run/user/<uid>/bus` only | fails | fails | works |
| both | works | works | works |

Every failure prints `Failed to connect to user scope bus via local transport: No such file or
directory`, which is the line the host runner maps to its "not reachable" message.

Stopping from inside works: `systemctl --user stop <unit>` ends a running unit, and
`systemctl --user kill --kill-whom=main <unit>` kills only its main process.

**Consequence:** the unit's host access block binds both sockets.

## U5. A process left behind on purpose

The script `setsid sleep N </dev/null >/dev/null 2>&1 & echo started`, run as a transient
service of the user manager:

- default: the sleep is killed when the script exits (the unit's cgroup goes with it);
- with `-p KillMode=process`: the sleep is still running after the unit is gone.

After `kill --kill-whom=main` on a `KillMode=process` unit, the resident it started survives.
**Pass.** This is the form the voice-link installer and the audio writer use.

## U3. The tmux socket directory missing at start

With `/tmp/tmux-<uid>` removed first:

| Unit has | Result |
|---|---|
| `BindPaths=/tmp/tmux-<uid>` | the unit fails to start: `status=226/NAMESPACE`, "Failed to set up mount namespacing" |
| `BindPaths=-/tmp/tmux-<uid>` | starts; no socket directory inside, so a tmux server started outside is unreachable |
| `ExecStartPre=+/usr/bin/install -d …` ahead of the plain bind | fails the same way: the bind is applied to the `ExecStartPre` command too, `+` or not |
| a tmpfiles.d entry `d /tmp/tmux-<uid> 0700 <user> <user> -`, applied with `systemd-tmpfiles --create` | the directory exists; the plain bind works and the outside tmux server is reachable |

**Consequence:** the deployment steps install a tmpfiles.d entry (it also runs at every boot,
before services, and its `-` age keeps the periodic `/tmp` cleaner out of that directory). The
unit binds with the `-` prefix so that a missing directory costs the Host Shell and not the
whole service, and the server checks that it can see the session it asked for, so the operator
reads the reason instead of a tmux connection error (see "End to end" for why that check comes
after the start, not before).

## U2. The real server inside the sandbox

A copy of the checkout (no `.env`, no `data/`) run as the temporary user under the full property
set, on a spare loopback port, against one isolated box from `test/helpers/localBox.js` whose
sshd also ran as that user. The server was the pre-change code, so this is `direct` mode.

| Check | Result |
|---|---|
| process | non-root uid, `NoNewPrivs: 1`, `Seccomp: 2` |
| password login, the static app (`GET /` 200) | pass |
| add a box; `POST /api/boxes/:id/probe` | reachable, metrics read, over an ssh ControlMaster living in the unit (`data/cm/…`) |
| `/term` WebSocket to the box | attaches and renders the box's tmux and shell prompt |
| `/live` WebSocket | connects and stays open |
| agent mail: enable send and receive, then read the status | forward state `up` (the `-O forward -R` round trip with its nonce check) |
| files the server wrote | all under the data directory, mode 0600 |
| journal | no permission, read-only-filesystem or seccomp errors |

Not tested here: the whisper server (no vendored build in the copy), Proxmox, NetBox and the
service-tile clients (no such systems on the test network), OIDC and passkey sign-in. They are in
the live walk.

### Address families

`os.networkInterfaces()` under `RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6` throws
(`uv_interface_addresses returned Unknown system error 97`). With `AF_NETLINK` added it answers.
`deviceHostGuard.js` calls it on every device-token `POST /api/boxes` and fails closed.
**Consequence:** the shipped set includes `AF_NETLINK`.

### Watching a bound directory

`fs.watch` inside the sandbox on the read-only bind of `~/.tmuxifier-agent` reports a file
created from outside. **Pass.**

When the directory is removed and recreated outside while the sandbox runs, the sandbox keeps
the old directory: it lists as empty, a file written into the new directory never appears, and
no event marks the replacement. **Consequence:** the server cannot detect this from inside. The
limit is documented (restart the service after deleting that directory); the hook never deletes
it, only `mkdir -p`s it.

## U6. The cost of a transient unit

Twenty runs of `systemd-run --user --pipe --wait --collect --quiet -- /bin/sh -c '…'` from
inside the sandbox: mean 13 ms, worst 17 ms. Each call adds two or three lines to the user's
journal; with `-p LogLevelMax=notice` on the transient unit it adds none.

**Consequence:** the OSC reporter sweep goes through the host runner, throttled to once per
30 s (the box probe's own cadence), and host-runner script units carry `LogLevelMax=notice`.

## U4. The suites as a non-root user

`tsc --noEmit` and `vitest run` in a copy of the checkout owned by the temporary user (login
shell bash): 4954 of 4956 pass, one skipped, **one failure**:

- `test/localShellActions.test.js > ensureReady against an isolated tmux socket …` times out at
  20 s. It runs the real shell-framework script, whose last resort is
  `chsh -s <shell> "$(whoami)"`. For root that just succeeds. For anyone else `chsh` asks for
  the account password, and it waits for as long as stdin stays open.

Measured separately, as the temporary user:

| stdin | `chsh -s /bin/sh $(whoami)` |
|---|---|
| an open pipe | prints `Password:` and blocks until killed |
| `/dev/null` | `PAM: Authentication failure`, exit 1, at once |
| `/dev/null`, through `systemd-run --user --pipe --wait` from inside the sandbox | the same, at once; `sudo -n` also refuses at once |

**Consequences:** the host runner gives a script an empty stdin unless the caller supplies one
(otherwise changing the Host Shell's framework would hang for the route's two-minute timeout),
and that one test gets inert `chsh`/`sudo` stubs on its `PATH`, the guard
`test/helpers/localBox.js` already carries.

Also observed: the isolated box's fixture prompt (`e2e`) comes from its `.zshrc`; with a bash
login shell the box shows the distro prompt, because bash login shells skip `.bashrc`. No test
failed on it.

Not run here: the Playwright suite as a non-root user (it needs a build and a browser profile
for the temporary user). It runs in the plan's Task 12 as the real service user, before the
unit is swapped.

## End to end: the finished code under the shipped unit

Run after the code tasks, with `deploy/tmuxifier.service` and `deploy/tmuxifier.tmpfiles.conf`
as committed, their placeholders substituted for the temporary user, installed as an ordinary
system unit and started with `systemctl start`. One sudoers line allowed that user
`sudo -n /usr/bin/id` for the test.

**Normal start (lingering on).** The unit is `active`. The server process has a non-root uid,
an empty capability bounding set, `NoNewPrivs: 1`, `Seccomp: 2`. `systemd-analyze security`
rates the unit **1.6 OK**. Opening the Host Shell in a browser-equivalent client created the
session through the host runner; inside it the user is the service user, `NoNewPrivs` is 0,
`sudo -n /usr/bin/id -u` prints 0, and a file it wrote in its home appeared outside. The tmux
server sits in `user@<uid>.service/app.slice/tmuxifier-host-<hex>.service`. Stopping the server
unit left the session running. Saving the Host Shell's shell choice wrote `data/local-shell.json`
and no `config.json`; choosing a framework ran its install script through the host runner.
Across two sweep windows the user's journal gained no failed-unit line.

**Fail closed.** Three ways of removing host access, each tried on the same server:

| The unit lacks | Opening the Host Shell |
|---|---|
| the whole host access block | one line (the host runner is not reachable), close code 1008, no tmux server created |
| the manager's sockets, tmux directory still bound | the same line and close, no session created |
| only the tmux directory bind (the tmpfiles step forgotten) | first open: the "tmux socket directory is not visible" line; later opens: the "could not be started, or exists but is not visible" line; both close 1008, and the server's journal keeps the `systemd-run` detail |

The third row is why the server judges the socket directory **after** asking for the session.
A check before it can never fire: the server's own tmux calls create `/tmp/tmux-<uid>` inside
the unit's private `/tmp`, so the directory always exists inside, bound or not. An earlier
build with the check first showed a raw `no sessions` and then `systemd-run exited with code 1`.

## Boot ordering against the user manager

The Host Shell needs the service user's own systemd manager, whose sockets the unit binds.

| State when the service starts | Unit has | Result |
|---|---|---|
| manager not running | plain binds of the two sockets, no ordering | `226/NAMESPACE`, restart loop: the dashboard is down |
| manager not running, lingering **on** | `After=`/`Wants=user@<uid>.service` | the `Wants` starts the manager, the sockets are bound, the Host Shell works |
| manager not running, lingering **off** | `After=`/`Wants=`, `-` on the two binds | the manager fails to start; the service starts anyway; the Host Shell refuses with the "enable lingering" line |
| manager cannot be started at all | `-` on the two binds, no ordering | the service starts; the Host Shell refuses with the same line |

**Consequence:** the shipped unit carries both: the ordering lines, so a boot with lingering on
needs no luck, and the `-` prefix, so a manager that is not there costs the Host Shell and
never the dashboard.

## The final property set

```
User=<service user>   UMask=0077   NoNewPrivileges=true
ProtectSystem=strict  ReadWritePaths=<repo>/data  ReadWritePaths=-<repo>/vendor/whisper
ProtectHome=tmpfs
BindPaths=<home>/.ssh   BindPaths=-<home>/.tmuxifier-uploads
BindReadOnlyPaths=-<home>/.tmuxifier-agent   BindReadOnlyPaths=-<home>/.codex/auth.json
PrivateTmp=true   PrivateDevices=true
ProtectKernelTunables=true  ProtectKernelModules=true  ProtectKernelLogs=true
ProtectControlGroups=true   ProtectClock=true          ProtectHostname=true
RestrictSUIDSGID=true  LockPersonality=true  RestrictRealtime=true  RestrictNamespaces=true
CapabilityBoundingSet=   AmbientCapabilities=
SystemCallFilter=@system-service  SystemCallErrorNumber=EPERM  SystemCallArchitectures=native
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK
ProtectProc=invisible

# host access block
Environment=XDG_RUNTIME_DIR=/run/user/<uid>
BindReadOnlyPaths=-/run/user/<uid>/bus
BindReadOnlyPaths=-/run/user/<uid>/systemd/private
BindPaths=-/tmp/tmux-<uid>          (plus the tmpfiles.d entry)

# [Unit], belonging to the block
After=user@<uid>.service
Wants=user@<uid>.service
```

`MemoryDenyWriteExecute` stays out: it kills Node at start (design fact F9).

## Moving an instance: what the first real move showed (2026-12-01)

The plan's Task 12 was carried out on one real root install, following the guide's "Moving a
root install". What is recorded here is what the move taught about the product and the guide.
Details of that host (accounts, names, sizes) are left out on purpose.

### The home copy

What a root install's home holds for the Host Shell and the agent sessions, by category: the
SSH identity and `known_hosts`; agent settings, logins and plugins; shell rc files and
frameworks; tools installed under the home. Caches were not copied. The `.tmuxifier-*`
directories and the voice link's `.asoundrc` were not copied either: `~/.tmuxifier-agent` and
`~/.tmuxifier-uploads` are created empty and the rest is reinstalled from the Host Shell's
settings. Every `.env` value naming a file outside the repo folder was copied into `data/` and
repointed with a relative path.

Absolute paths that had to change after the copy: symlinks in `~/.local/bin`, lines in the rc
files, agent settings (a plugin registry, a permission list, MCP server paths), and the
launchers of tools installed under the home.

**Found by the copy, not predicted:** a `uv` tool is not relocatable by a plain copy. Each of
its launchers starts with an absolute path into the tool's own environment, so every launcher
has to be rewritten, or the tool reinstalled. The guide's step 5 now says so.

### The fleet key check

The guide's step 9 check is worth its place: on this install it named `authorized_keys` files
that trusted the fleet key, and before the lines were removed the key did open those accounts
from the host itself (`ssh ... true` succeeded). After the removal it is refused. The check also
prints renamed backup copies that sshd does not read, because it globs `authorized_keys*`; that
is harmless. An account whose home is outside `/home` is outside the check's glob and has to be
looked at by hand, as the guide says.

### Before the cutover

| Step | Result |
|---|---|
| user, sudo group, lingering | user manager `running`, both sockets present |
| sudoers line, staged form | parsed OK, installed 0440 |
| sshd `DenyUsers`, `sshd -t`, reload | `sshd -T` prints the rule |
| tmpfiles entry | the tmux socket directory exists, 0700, owned by the user |
| the generated unit | byte-identical to `deploy/tmuxifier.service` when every default is kept |
| tools as the user | the copied agents and tools all run |
| `npm test` as the user, branch head | 282 files, **5125 of 5125** pass |
| `npm run test:e2e` as the user, branch head | 181 of 184 pass; 3 fail (below) |
| fleet reach as the user (`BatchMode`, no shared connection) | every box tried |

The three browser-suite failures, each rerun alone:

- the phone touch-drag test: passes alone (the load-dependent failure already known on main);
- `boxModalPicker.spec.ts` "killing a session from the modal picker..." and `fontRefit.spec.ts`
  "the size tmux ends up with...": fail every time, **and fail the same way on the branch base**
  (a throwaway worktree of main, same user, same build). The branch changes no web source, so
  they are not its doing. Their cause is not established: the two candidates (a freshly
  installed Chromium and its fonts, or the non-root account) were not separated. Open, outside
  this change.

`sudo` itself could not be tried from the migrating session (it ran with `NoNewPrivs`); it is
part of the live walk, from the new Host Shell.

Not anticipated by the guide: between an early `chown` and the cutover the old root service
keeps writing `data/` files as root (atomic rename makes each a new root-owned file), so the
`chown` has to be repeated after the old service stops. The guide's cutover already has that
order (stop, then step 5); doing the `chown` early, to run the suites, is what makes the second
one necessary.

### The cutover

One script, in the guide's order: refuse if a job is running or the fleet key still opens an
account; stop; save the old unit; `chown` again; delete the stale control and mail sockets under
`data/`; install the unit; start; health gate.

| Check | Result |
|---|---|
| `GET /`, one hashed asset, `/api/me` | 200, `application/javascript`, 401 |
| the process | not root, `CapBnd` all zeros, `NoNewPrivs` 1, `Seccomp` 2 |
| `systemd-analyze security` | 1.6 OK |
| restarts, service log | 0, no error line |
| ssh connections to the fleet, as the service user | re-established for every reachable box |
| status of every box, Proxmox power states, agent states | all present: the sealed secrets open under the new user |

### Live walk

| Item | Result |
|---|---|
| Host Shell is the service user's shell | pass |
| `sudo` in the Host Shell | **failed on the first Host Shell, pass after the fix below** |
| `sudo -i` with the service user's password, root shell | pass |
| hooks, OSC reporter and voice link reinstalled from the Host Shell's settings | pass: the voice writer and the reporter loop run as host-runner units, `NoNewPrivs` 0 |
| the rest of the app (box terminals and day-to-day use) | reported working by the operator; not itemised |
| `sudo systemctl restart tmuxifier` with the Host Shell surviving | exercised by the release's own restart |

Not walked: a real reboot, the in-app voice install confined, an APK build, a provision,
`rm -r ~/.tmuxifier-agent`.

**The one fault.** The first Host Shell refused `sudo` with "the no new privileges flag is
set". Measured cause: the browser suite had been run as the service user from the migrating
session, which itself carried `NoNewPrivs`. The suite's server opens its own Host Shell, in
`direct` mode, on the default tmux server of whoever runs it, so it left a tmux server with a
`local` session, `NoNewPrivs` 1, in a login-session scope. After the cutover the real service
found `=local` visible, reported `{ created: false }` and attached. Nothing in the product path
was wrong: every host-runner unit measured `NoNewPrivs` 0, and once the leftover server was
ended the next open created the session through the host runner (`tmuxifier-host-*.service`,
server and pane both `NoNewPrivs` 0).

Two things follow, and only the first is in this change:

- the guide now states the limit (an existing `local` session is adopted as found) and the fix,
  and says the service user's password is the one `sudo` asks for;
- the browser suite's server does not isolate its tmux (`test/e2e/global-setup.js` sets no
  `TMUX_TMPDIR`), so on any host it opens, or attaches, the runner's real `local` session. That
  predates this branch and breaks the repo's own isolation rule. Open.
