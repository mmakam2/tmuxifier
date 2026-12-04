# Read-only `~/.ssh` for the sandboxed server: design

Date: 2026-12-04. Issue: #39. Size: a small change (one option threaded through the ssh
builders, one start-up step, one unit line, docs).

## Why

Under the sandboxed unit the server can write the service user's whole `~/.ssh`, because ssh
appends to `known_hosts` there and `ssh-keygen -R` rewrites it by rename. That same access lets a
compromised server write `authorized_keys`, replace or delete the fleet key, alter the operator's
`known_hosts`, and write `~/.ssh/config`, which runs outside the sandbox the next time anyone
runs ssh as the service user. `docs/DEPLOY.md` names read-only `~/.ssh` with `known_hosts` under
`data/` as "the proper fix … not in this release". This is that fix.

## Goals

- In `user-manager` mode the server reads and writes host keys only in `<dataDir>/known_hosts`.
- The shipped unit binds `~/.ssh` read-only.
- An install that moves to this version keeps every host key it had pinned.
- The host-key rules do not change: only the file's location moves.

## Non-goals

- `direct` mode (root installs, `npm start`, the test suites): nothing changes. They have no
  sandbox to gain from it, and an existing root install must keep working unchanged.
- Jump hops (`proxyJump`): unchanged, see Measured facts.
- No new config knob. The location follows from the mode and `dataDir`.

## Anti-goals

- Any claim that this protects the fleet, or that it closes the host for a server that has the
  host access block. With the block the server can still write `~/.ssh` through the Host Shell
  or the service user's systemd manager. The docs must say exactly that.
- A silent loss of pinned keys at the move (every box re-trusted on first contact).

## Measured facts (this host, OpenSSH 10.2p1, 2026-12-03)

- K1. With `-J`, ssh builds the hop's command as `ssh -l <user> -F <config> -v -W '[%h]:%p' <hop>`:
  of the caller's command line only `-l`, `-F`, `-v` (and the port and the next `-J`) reach it. A
  command-line `-o UserKnownHostsFile`, `-o StrictHostKeyChecking` and `-o BatchMode` do not.
- K2. So today a jump hop is checked under ssh's defaults against `~/.ssh/known_hosts`, and an
  unknown hop fails with `Host key verification failed.` The operator pins a hop by connecting
  to it once by hand (or through their own ssh config).
- K3. A config file given with `-F` does reach the hop.
- K4. Under `StrictHostKeyChecking=accept-new`, an unwritable known-hosts file prints `Failed to
  add the host to the list of known hosts` and the connection proceeds, unpinned.

- K5 (found while building, 2026-12-04). Giving ssh a known-hosts file turns its
  `UpdateHostKeys` default off: `ssh -G` prints `updatehostkeys true` with no file and `false`
  with `-o UserKnownHostsFile=…`. With it on, the second and later connections to a known host
  record the host's other keys (the first contact never does: "hostkey not known or explicitly
  trusted: disabling UpdateHostkeys"). A long-running install's `~/.ssh/known_hosts` holds
  ecdsa and rsa lines beside its ed25519 ones for that reason, so installs rely on it today.

## Approaches

- **A. A command-line option (chosen).** The three connecting builders add
  `-o UserKnownHostsFile=<file>`; the forget runs `ssh-keygen -R <target> -f <file>`. Small, and
  by K1/K2 a jump hop behaves exactly as it does today, now against a file the server can only
  read. Cost: for destinations it overrides a `UserKnownHostsFile` the operator set in their own
  ssh config, and an operator config that sets `accept-new` for a hop can no longer record that
  hop's key (K4).
- **B. A generated config passed with `-F`** that sets the file and includes the operator's
  config. It would move hops into the data file too (K3), but `-F` makes ssh skip the
  system-wide config, so the server would have to imitate ssh's own config lookup, and pinning a
  hop by hand would need a special command. More moving parts for a case no shipped default uses.
- **C. Documentation only.** Leaves the write access in place. Rejected.
- Rejected early: listing both files in `UserKnownHostsFile`. A stale entry in the read-only
  second file would report a changed key after a forget that could not reach it.

## Design

**Config.** `loadConfig` sets `knownHostsFile` to `path.join(dataDir, 'known_hosts')` when
`hostRunner` is `user-manager`, and leaves it `undefined` for `direct`. Not read from `.env` or
`config.json`.

**ssh argv.** `buildAttachArgv`, `buildProbeArgv` (and so `buildSetupArgv`) and
`buildProvisionArgv` take `opts.knownHostsFile`; when set, one `-o UserKnownHostsFile=…` element
follows `StrictHostKeyChecking`, and `-o UpdateHostKeys=yes` follows it (K5: without it a box
would be pinned on one key where it is pinned on all of them today). Unset, the argv is byte
for byte what it is today. The control
commands (`-O …`) and `-G` make no connection and get nothing. The value must reach ssh as one
literal file name: ssh splits this option on blanks and expands `%` tokens, `~` and `${VAR}`, so
the builder escapes or refuses what would change its meaning (settled against `ssh -G` in the
plan). The option is threaded like `sshConfigFile` through `sessions.js`, `status.js`,
`boxActions.js`, `setupManager.js`, the mail forward's `sshOpts` and the agent watch stream.

**Forget.** `createKnownHosts({ run, file })`: with `file`, `['-R', target, '-f', file]`; without,
as today. Its seven call sites and the rules for when a key may be forgotten are untouched.
`ssh-keygen` leaves `known_hosts.old` beside the file, now in `data/`.

**The one-time copy.** At start, in `user-manager` mode only, before anything can run ssh: if
`<dataDir>/known_hosts` does not exist and `~/.ssh/known_hosts` does, copy it (temp file +
rename, `0600`). Neither file existing is fine (a new install; ssh creates the file). A copy that
fails stops the start with one line naming the two paths: continuing would let ssh create the
file itself, and every box would be re-trusted with nobody told (my call; the failure needs an
unreadable source or an unwritable `data/`). The source is never modified or removed.

**Unit.** `BindPaths=/home/tmuxifier/.ssh` becomes `BindReadOnlyPaths=/home/tmuxifier/.ssh`; the
comment above it changes with it. `test/deployUnit.test.js` pins the new bind set.

**Order for an existing sandboxed install.** New code, then the unit. Old code under a read-only
`~/.ssh` would fail every forget silently and stop recording keys (K4). The update steps in
`docs/DEPLOY.md` already reinstall the unit after the checkout is updated; they gain a line that
says this release changes it.

## What the operator sees

- Nothing in daily use.
- ssh run by hand as the service user (the Host Shell) keeps its own `~/.ssh/known_hosts`. Boxes
  known before the move are in both files; a box added later asks once by hand. The guide gives
  the one line for `~/.ssh/config` that makes by-hand ssh read the server's file as well.
- The ⚷ forget clears the server's file only.

## Docs

- `docs/DEPLOY.md`: the paths table (`~/.ssh` read-only; what it holds), step 4's reason for
  `DenyUsers` (kept, as defence in depth: with the host access block the server can still write
  `authorized_keys` through the Host Shell), "What the unit lets through", "What it protects
  against" and its two conditions, the two limits in "Limits to know", "Settings that name a
  file", "Running without host access" (what remains is one item, not two), and the
  move-from-root step. Every claim is stated per column: with the block, without it.
- `docs/configuration.md`, `docs/boxes-and-setup.md`, `docs/terminal.md`, `docs/proxmox.md`,
  `.env.example`: where they name `known_hosts`.
- `CLAUDE.md` and `AGENTS.md`: the `data/` table row, `knownHosts.js`, `sshCommand.js`,
  `config.js`, the sandbox paragraph in Security notes.

## Tests

Real code, no mocks: `test/sshCommand.test.js` (each builder with and without the option, and
the literal-path rule checked against a real `ssh -G`), `test/knownHosts.test.js`,
`test/config.test.js`, a test of the copy step against a temp directory, `test/deployUnit.test.js`,
and one integration test through `test/helpers/localBox.js`: a real connection with the option
records the key in the given file and leaves the default file untouched, and the forget removes
it from that file.

## Left to the builder

Where the copy step lives (its own small module, called from `index.js`), the exact escape rule
for the path, and test names.
