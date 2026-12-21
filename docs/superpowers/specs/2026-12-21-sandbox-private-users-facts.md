# Closing the `/proc/<pid>/root` route: measured facts and the decision

Date: 2026-12-21. Follows `2026-12-16-sandbox-proc-route-facts.md`, which measured the route and
left open which change to the unit closes it. Host: Ubuntu 26.04, systemd 259, kernel 7.0, a
virtual machine, the unit as `deploy/tmuxifier.service` shipped it in v1.24.149 with the host
access block.

## Decision

`PrivateUsers=true` in `[Service]`, outside the host access block. Considered:

- **`PrivateUsers=true` (chosen).** Closes the route; every need of the server that was tried works.
- **`PrivatePIDs=true`.** Closes the route too, but `systemctl --user` fails under it (the way
  `hostRunner.js` stops a unit), Node is PID 1 and left four zombies in one short run, and it is a
  recent systemd setting.
- **Both.** Adds the second one's costs and closes nothing more that was measured.

## Method

Three copies of the installed unit, run once each by root as oneshot units from
`/run/systemd/system`: unchanged, with `PrivateUsers=true`, with `PrivatePIDs=true`. Each ran one
probe as the service user, inside the full sandbox (seccomp filter and binds included, which the
2026-12-16 run did not cover). The victim was the Host Shell's tmux server.

## U1. The route, from inside the real unit

| | unchanged | `PrivateUsers=true` | `PrivatePIDs=true` |
| --- | --- | --- | --- |
| list the real home through `/proc/<pid>/root` | open | ENOENT | ENOENT |
| create a file there | open | ENOENT | ENOENT |
| read the victim's `environ` | open | ENOENT | ENOENT |
| processes of the user outside whose root opens | every ordinary one | 0 | 0 |

ENOENT and not EACCES: under `ProtectProc=invisible` a process the caller may not inspect does
not exist.

## U2. The needs of the server, same runs

Same answer in all three: `ssh -G`; a fresh `ssh` and its ControlMaster; `-O check` against the
live service's masters (same count); `ssh -tt` through node-pty; `has-session` on the Host Shell's
tmux server; `systemd-run --user --pipe --wait`, whose unit ran outside (host user namespace,
`NoNewPrivs: 0`); `os.networkInterfaces()`; `os.userInfo()`; writes in `data/` and
`~/.tmuxifier-uploads`, owned by the service user; the whisper binary starting.

Different: `systemctl --user is-system-running` exits 1 under `PrivatePIDs=true` only, and that
run ended with four zombies against none in the other two.

## U3. What the namespace maps

`uid_map` of the unit: `0 0 1` and `1001 1001 1`. Root keeps its name, which `ssh` needs: in a unit
of the user's own manager, which can map only its own uid, `/etc/ssh/ssh_config.d/*` shows as
`nobody` and `ssh` refuses to run (`Bad owner or permissions`). So `systemd-run --user` cannot
stand in for the real unit when testing `ssh` under this setting.

## U4. Other paths, measured in a user unit with `PrivateUsers=self`

Refused for every process outside: `cwd`, `exe`, `environ`, `maps`, `mem`, and opening a file
through `/proc/<pid>/fd/<n>`. The list of descriptor numbers could still be read there (no
`ProtectProc` in that unit). `kill -0` on a process outside succeeded: signals are not refused.

## U5. Score

`systemd-analyze security --offline=true`: 1.6 before, 1.4 after.

## U6. The service itself under the new unit

Installed on the same host the same day and checked for the first minutes: active, no restart,
`uid_map` as in U3; every box whose guest was running reachable, each with a ControlMaster, the
same number as before; every agent mail forward answering from its box; no zombies; the Host
Shell's session untouched by the restart. From outside, a process of the service user can no
longer open `/proc/<server pid>/root` either.

## U7. An empty unit file is a masked service

The first install put an empty file in place of the unit (the staged copy was empty; why was not
seen). systemd reported the unit as masked, refused the restart and left the old process running:
nothing broke, and the service would not have come back after a reboot. The deploy guide's update
steps now refuse to install an empty staged file.

## Not measured

- The service under the new unit over days.
- A provision, a voice install and an APK build under it.
- Other distributions and older systemd, and a host that is itself a container.
