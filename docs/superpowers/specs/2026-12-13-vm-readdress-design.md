# VM re-address: move a linked Proxmox VM to a new NetBox-managed VLAN/IP

**Date:** 2026-12-13
**Status:** design, awaiting approval
**Issue:** #23
**Builds on:** `2026-09-02-container-readdress-design.md` (the container job this extends),
`2026-11-28-proxmox-vm-provisioning-design.md` ("Leaving room for VM re-address"), and the
measurements in `2026-12-13-vm-readdress-facts.md` (cited below as F1–F9).

## Intent

Re-address moves a linked guest to another VLAN with a fresh NetBox address, repoints the box and
gives the old address back to NetBox. It exists for containers only. A provisioned VM gets its
address once and can only be moved by hand afterwards, which leaks the old NetBox record and
leaves the new one unregistered: the same problem the container feature solved. This design makes
the existing `readdress` lifecycle action work for a VM.

## What is different about a VM (measured)

- A VM's address lives in its cloud-init drive. Writing it changes nothing in a running guest
  (F1), a reboot from inside the guest does not apply it (F2), a reboot **through PVE** does (F3),
  and a stopped VM takes it at its next start (F4).
- Every move to a new address makes the guest a new cloud-init instance, which **regenerates its
  SSH host keys** (F5). Files, users, `authorized_keys` and the machine-id are kept.

So a VM re-address restarts a running VM. Unlike a container's, it ends every tmux session and
agent on the box, and the VM comes back with a new SSH identity.

## Goals

- `readdress` accepts a linked VM that has a cloud-init drive, running or stopped, however it was
  provisioned or linked.
- The safety argument of the container job holds unchanged: at every failure point at least one
  address stays registered to the guest, never zero, and the box points at an address the guest
  is at or will be at.
- The operator is told before they confirm that a running VM restarts and that its host keys
  change.
- The container path behaves exactly as it does today.

## Non-goals

- Keeping the VM's host keys across the move (F6 shows how; not built, see Approaches).
- Re-addressing a running VM without a restart.
- A VM without a cloud-init drive. It is refused with a plain reason.
- Changing the bridge. Only the VLAN tag, IPv4 address and gateway change.
- IPv6. `ip6=`/`gw6=` in `ipconfig0` are preserved verbatim, never rewritten.
- `static` or `dhcp` as a destination. As for containers, the destination is always an address
  allocated from the chosen VLAN's NetBox prefix. A `dhcp` VM can be the source: it becomes static.
- Re-address through MCP or a device token. It stays browser-session only.

## Anti-goals

- Releasing a NetBox address a guest is still using. (A stale record is a nuisance; a released
  address that is still live becomes an IP conflict when NetBox hands it out again.)
- Removing a `known_hosts` entry Tmuxifier cannot justify by the existing rule.
- A restart the operator did not see coming.

## Approaches

1. **Restart through PVE and let the host keys change. — chosen.** A running VM is shut down
   through PVE, the config is written once, the VM is started again; around that, the container
   job's own relink/release/verify. The key change
   needs no new `known_hosts` rule: the box moves to an address NetBox just handed out as free,
   whose entry the job already forgets at `allocate-ip`, so the first connection there is trusted
   exactly as a freshly provisioned box's is; the old address's entry is forgotten once the old
   record is released, as today. Cost: the operator's other SSH clients see a changed-key warning
   for that VM, and the dialog says so.
2. **Restart, but keep the host keys** by writing `ssh_deletekeys: false` into the guest over SSH
   before the restart (F6). Rejected: it would be the first lifecycle job to edit files inside a
   guest, it only works while the box is reachable, and a stopped VM would still get new keys, so
   the dialog would have to explain two behaviours.
3. **No restart: re-apply the network inside the guest.** Rejected: it would keep tmux sessions,
   but the new cloud-init instance (and its key regeneration) would then land at some later,
   unrelated reboot, when Tmuxifier holds a pin for the old key at the new address and must
   refuse the box as a possible impostor.

The operator picked 1.

## The job

Same route: `POST /api/proxmox/lifecycle-jobs` with `{ boxId, action: 'readdress', vlan }`, plus
one new field for this action, `expectState` (below). `vlan` stays the only client value that
reaches PVE or NetBox, integer-checked before any I/O.

### `createJob`

The `readdress is available for containers only` refusal goes. Every other guard stays and
applies to both kinds: template and `mismatch` refused, state must be `running` or `stopped`, no
other lifecycle job on the target, no `running` setup job on the box, NetBox configured (400, no
job record). `createJob` still reads no guest config: the cloud-init check is the job's first
phase and the dialog's route (below).

**`expectState`** closes the window between what the dialog showed and what the job finds (the
Guests tab reads state once per render; a VM listed as stopped may have been started since, and
would be restarted under a text that promised no restart):

- `'running'` or `'stopped'`; any other value is a 400, and it is a 400 on every other action
  (as `vlan` is).
- **Required for a VM** (400 without it): no client can restart a VM without having said it
  expects a running one. Optional for a container, checked when present.
- When it differs from the state `createJob` has just read: 409
  `guest is now <state> — reopen Re-address`. No job record.
- The job stores it, and the job's own first read (in `runReaddress`, before `inspect`) fails
  the job with nothing changed when the state no longer matches.

### Phases for a VM

`inspect → allocate-ip → shutdown → apply → relink → start → release → verify`. `shutdown` and
`start` are new and run only for a VM that was running; a stopped VM goes
`inspect → allocate-ip → apply → relink → release → verify`, the container's own list. The
container's phases and behaviour do not change. Each phase is persisted before it starts.

A running VM is **shut down before its config is written**, not written and then rebooted. The
config write then always lands on a stopped VM, which is the path that was measured end to end
(F4, F8, and every provision), so nothing depends on how PVE applies a `net0` change to a running
VM (not measured), and a VM that will not shut down is left exactly as it was.

1. **inspect** — `guestConfig('qemu', …)`. Fails, before anything changes, when `net0` is not a
   string or the config has no cloud-init drive (`qemuHasCloudInit`):
   `VM has no cloud-init drive — its address cannot be changed from Tmuxifier`. Records:
   - `oldIp`: the static IPv4 of `parseIpconfig0(config.ipconfig0)`, else null (dhcp, or no
     `ipconfig0`).
   - `oldVlan`: the `tag` of `net0`.
   - `hostname`: `config.name` (bounded to 255 as today); a VM's name plays the part of a
     container's `hostname` for the NetBox `description`/`dns_name` rule.
   - The address the old record is swept by and whose `known_hosts` entry goes is, as for a
     container: `oldIp`'s address when there is one, else the box's `host` when that is an IP
     literal, else null. The stored `ipconfig0` is the authority; the guest agent is **not**
     consulted for the old address (issue #23, question 3).
2. **allocate-ip** — unchanged: prefix by VLAN, allocate, validate, uniqueness conflict against
   other boxes, forget the new address's `known_hosts` entry.
3. **shutdown** (running VM only) — `shutdownGuest('qemu', …)` with **no** force-stop, poll the
   task, wait for `stopped` (the timeout the `shutdown` lifecycle action uses). A failure here
   means nothing was written: the fresh allocation is released and the message says the VM was
   not changed (it may still be running, or may have stopped late: the log says which state was
   last seen).
4. **apply** — one `setQemuConfig` call carrying both keys:
   - `net0`: `rewriteQemuNet0(pairs, { bridge: <the bridge net0 has now>, vlan })`.
   - `ipconfig0`: the current string with only its `ip` and `gw` replaced by the allocation, every
     other key (`ip6`, `gw6`) kept in place; a missing or `ip=dhcp` value becomes
     `ip=<cidr>,gw=<gateway>` with any IPv6 keys kept. This needs a new pure function in
     `proxmoxParams.js` beside `buildIpconfig0`/`parseIpconfig0` (`buildIpconfig0` alone would
     drop IPv6).
   - The call is synchronous on PVE (F1); if it ever returns a task id it is polled like any other.
   - A failure here releases the fresh allocation, as today. When this job shut the VM down, it
     then starts it again, best-effort and logged (it comes back at its old address as the same
     cloud-init instance, so with its old keys), and the message says whether that start worked.
   - The phase advances the instant PVE confirms the write, before the log line, as today.
5. **relink** — unchanged (`readdressBox`: host becomes the new address, `netboxIpId` the new id).
   The VM is stopped with the new config, so it can only come up at the new address. The failure
   message says `VM` where it says `container`; the job does not start the VM after a relink
   failure (the operator has to fix the box host first either way), and says so.
6. **start** (VM this job shut down only) — `startGuest('qemu', …)`, poll the task, wait for
   `running`. Then **confirm the move through the guest agent**: ask `qemuAgentInterfaces` for the
   address of the NIC with `net0`'s MAC (`agentIpv4ForMac`), bounded by a timeout (an injected
   option, like provisioning's `agentCheckMs`; the measured answer came 13–16 s after the start
   request, so a default around 90 s). Three outcomes:
   - **the new address** → go on.
   - **some other usable address** → fail: `VM started but answers at <seen>, not <new> — its
     image did not apply the new cloud-init network config`. The message says the VM is on VLAN
     `<vlan>` with that address and that the box points at `<new>`.
   - **no answer in time**, or the agent is not enabled in the VM's config → go on, with a log
     line saying the move could not be confirmed. (The container job never confirms either; a
     VM from the documented template recipe applies it, and provisioning treats the same check as
     informational.)
   - A failed start (refused, task failed, never `running`) fails the job: the VM is stopped with
     the new address written, the box points at it, start it from the Guests tab.
   - **Nothing is released when this phase fails**: the old record stays (its id and address in
     the log) because nothing confirmed the guest left it.
7. **release** — unchanged, with `keepId`. For a stopped VM this runs without any confirmation,
   exactly as for a stopped container.
8. **verify** — unchanged: forget the old address's `known_hosts` entry, `onReaddress`, and
   `onContainerUp` when the guest was running.

### Failure and interruption table (VM)

| Fails or is interrupted at | VM is left | Fresh allocation | Old record | Box points at |
|---|---|---|---|---|
| `inspect` | untouched | none yet | kept | old |
| `allocate-ip` | untouched | released (boot reconcile releases an interrupted one) | kept | old |
| `shutdown` | old config; running or stopped, logged | released (boot reconcile too: nothing was written) | kept | old |
| `apply` | old config; started again when the job stopped it (not after an interruption) | released on failure; left and logged as chaseable when interrupted | kept | old |
| `relink` | stopped, new config | kept | kept | old, with the "edit the box host by hand" message |
| `start` | stopped or running, new config | in use | **kept**, logged | new |
| `release` / `verify` | at the new address | in use | best-effort, logged | new |

`run()`'s catch today releases the fresh allocation for a failure at `allocate-ip` or `apply`;
`shutdown` joins that set. The boot reconcile today treats `allocate-ip` as orphaned and anything
later as chaseable; `shutdown` joins the orphaned side, and its log line adds that the VM may have
been shut down. A job interrupted at any phase never starts or stops anything at boot.

### Host keys and the first connection

The chosen approach rests on the first SSH connection to the new address seeing the **new** host
key (status probes connect with `accept-new`, so whatever key answers first is pinned). Measured
(F9): cloud-init regenerates the keys in its network stage, the image's units order the SSH
service and its listening socket after that stage, and on the measured boot the first moment a
client could connect came after the new key was written; the guest agent's "new address" answer,
which the job waits for, came later still. No wait is added to the job.

This is the image's unit ordering, not something Tmuxifier enforces. `docs/proxmox.md` says so:
an image that starts sshd before cloud-init has run could show its old key at the new address,
and Tmuxifier would then refuse the box on the changed key, which is the correct refusal; the
operator clears it with the existing "forget host key" consent.

## Route

`GET /api/boxes/:id/proxmox/net` answers for a VM too, same shape
`{ hostname, bridge, vlan, ip, gateway }`: `hostname` from `config.name`, `bridge`/`vlan` from
`net0`, `ip`/`gateway` from `parseIpconfig0` (null for dhcp). 409
`VM has no cloud-init drive — its address cannot be changed from Tmuxifier` when it has none, so
the dialog shows the reason and never enables Apply. Other status codes as today.

## Web client

- `proxmoxGuests.ts`: `actionsForGuest` offers `readdress` for a running or stopped guest of
  either kind (still never a template, `mismatch`, `missing` or `unknown`).
- `proxmoxReaddress.ts`: the dialog serves both kinds.
  - Title and loading text say `VM` or `container`.
  - The warning paragraph comes from a new pure, unit-tested function of kind and state:
    - VM, running: Proxmox **restarts this VM** to apply the new VLAN tag and address. Every tmux
      session and agent on it ends. It comes back with new SSH host keys, so other machines that
      connect to it will warn about a changed key. The old address is released to NetBox once the
      VM is at the new one.
    - VM, stopped: the new VLAN tag and address are written to the VM and take effect at its next
      start, when it also generates new SSH host keys. The old address is released to NetBox.
    - Container, running / stopped: today's two texts, unchanged.
  - The submit button reads **Restart and re-address** for a running VM, **Re-address** otherwise.
  - The request carries `expectState`: the state the dialog's texts were chosen from.
- The lifecycle job view prints the phase string as it is; `shutdown` and `start` need no new
  plumbing.

## Constraints that carry over

- Browser session only; `DEVICE_LIFECYCLE_ACTIONS` and the MCP `ROUTES` table are not widened.
- No new token privilege: the VM provisioning set (`VM.Config.Network`, `VM.Config.Cloudinit`)
  plus the power privilege the lifecycle actions already need.
- PVE-side strings (`name`, `net0`, `ipconfig0`) are box-side content: bounded before they enter
  the job record, and the name becomes a `dns_name` only when it is a DNS label.
- The address and gateway written to PVE come from NetBox, re-validated with `isCidr`/`isIp`.
- The agent's answer is guest-supplied and goes only through `agentIpv4ForMac`.

## Testing

Real code over fakes, as the repo does. No Playwright coverage (e2e has no Proxmox).

- `proxmoxParams`: the new `ipconfig0` rewriter (static → static, dhcp → static, missing →
  static, IPv6 keys kept in place, bad CIDR/gateway throws).
- `proxmoxLifecycle`, VM runs against recorded fake PVE and NetBox clients:
  - call order for a running VM (allocate, shutdown, one config write with both keys, relink,
    start, agent, release) and for a stopped VM (no shutdown, no start, no agent call);
  - no cloud-init drive fails at `inspect` with nothing allocated;
  - a `shutdown` failure writes nothing and releases the allocation;
  - an `apply` failure releases the allocation and starts the VM again when the job stopped it;
  - a `relink` failure releases nothing and does not start the VM;
  - each `start` failure (start throws, task fails, agent reports another address) keeps the old
    record with the box at the new address; agent silent or disabled goes on and logs it;
  - boot reconcile: interrupted at `shutdown` is released, at `apply` or later is chaseable, and
    nothing is started or stopped;
  - `expectState`: required for a VM, 409 on a mismatch at `createJob`, a job-time mismatch fails
    with nothing changed, 400 on other actions and on a bad value;
  - the `keepId` case (NetBox hands the VM the address it already has);
  - `createJob` accepts a VM and still refuses template, mismatch, bad state, running setup,
    missing NetBox;
  - the container tests pass untouched.
- `server`: the net route for a VM (shape, dhcp, the no-cloud-init 409).
- Web pure helpers: eligibility for both kinds, the four warning texts, the button label.
- **Live validation before merge**, on a throwaway VM from the template: a running VM moved
  between two VLANs, a stopped VM,
  the terminal reconnecting at the new address with no host-key prompt, the old NetBox record
  gone, and a container re-address still working.

## Docs

- `docs/proxmox.md`: the re-address section gains the VM behaviour (restart, sessions end, new
  host keys, cloud-init drive required, dhcp becomes static) and what each failure leaves.
- `README.md`: the lifecycle sentence no longer says containers only.
- `docs/architecture/proxmox-netbox.md` (the job's VM phases, the new pure function),
  `server-routes.md` (the net route, `expectState`), `web-client.md` (the dialog), `security.md` (the key
  change and why the existing `known_hosts` rule covers it).
- `CLAUDE.md`/`AGENTS.md`: no module is added and no load-bearing rule changes; nothing to edit
  unless the builder finds otherwise.
- Issue #23 closes with the release.

## Left to the builder

- The name and exact signature of the `ipconfig0` rewriter, and how `runReaddress` is split
  between the two kinds (one function with a kind branch, or a shared skeleton with two small
  inspect/apply halves), as long as the container path's behaviour and tests do not move.
- The agent-confirmation timeout's default and option name.
- Exact wording of log lines and of the dialog texts, within what is stated above.
- Whether the route and the job share one small "read a VM's current network" helper.
