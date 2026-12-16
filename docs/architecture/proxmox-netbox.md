# Proxmox and NetBox

Module reference for Tmuxifier, one entry per module. Part of [docs/architecture](README.md);
the always-loaded map and the load-bearing rules are in `CLAUDE.md` / `AGENTS.md`. A living doc:
a change to a module updates its entry here in the same commit.

### Proxmox and NetBox

- `proxmoxValidate.js` — pure validators (incl. link `kind`: absent, `'lxc'`, or `'qemu'`).
  `assertPresetInput` validates per preset kind (absent = `'lxc'`, any other refused): a VM preset
  names `templateVmid` + `templateName` (`isGuestName`), `storage` null = the template's, and a
  non-empty `mounts`/`features` is refused, never dropped. A VM preset's `ha` (Add to HA) is
  absent or a boolean; on a container preset `ha: true` is refused
  (`a container preset cannot be added to HA`), never dropped.
- `proxmoxStore.js` — `data/proxmox.json`; seals on write, redacts on read
  (the decrypting paths are `getHost(id, { withSecret })` for the token, `listKeys({ withSecret })`
  for added SSH keys and `getRootPassword({ withSecret })`). A preset record holds only its
  kind's fields; a container record has no `kind` key (read as `'lxc'`), and an update that
  changes the kind is refused. A VM record always carries `ha` (`false` when not sent; a record
  written before the field has none and reads as off); a container record never does.
- `proxmoxApi.js` — PVE client with TLS pinning. Guest power/destroy/list/`guestConfig` take
  `kind` and re-validate it before it becomes a path segment. `createLxc`, `lxcInterfaces`,
  `setLxcConfig` are LXC-only. The four qemu methods, `cloneQemu` (on the template's node),
  `setQemuConfig`, `resizeQemuDisk` (absolute `<n>G` only) and `qemuAgentInterfaces`, re-check the
  vmid (and disk key and size) right before interpolation. `tokenPermissions(path)` reads the
  calling token's own privileges (`GET /access/permissions`). `addHaResource({ vmid, state,
  comment })` posts a plain HA resource to `/cluster/ha/resources`: the `sid` is `vm:` plus a
  re-checked vmid, `state` is `started` or `stopped` and nothing else, `comment` is absent or an
  `isGuestName`, and nothing else is sent. An answer with an HTTP status ≥ 400
  rejects with that status as `pveStatus` (a number; the message is unchanged); a throw from the
  request itself (a timeout, a socket error: no answer) carries none.
- `proxmoxParams.js` — preset → LXC create params; `parseNet0`/`describeNet0`/
  `buildNet0Readdress` (rewrites only `tag`/`ip`/`gw`), `macOfNet0`. VM readers of cluster and
  guest output (`qemuBootDisk`: by key through `boot: order=`, never by volume name;
  `qemuHasCloudInit`, `qemuCpuType`, `qemuAgentEnabled`, `agentIpv4ForMac`) allowlist and answer
  null; `agentIpv4sForMac` applies `agentIpv4ForMac`'s filtering but answers every usable IPv4 of
  that NIC, in order and at most 16 (`[]` for a malformed answer; its first is
  `agentIpv4ForMac`'s answer); builders `buildQemuCloneParams` (always a full clone),
  `buildQemuConfigParams` (`ciupgrade: 0` always), `rewriteQemuNet0` (only `bridge`/`tag`),
  `buildIpconfig0`/`parseIpconfig0`.
  `rewriteIpconfig0` rewrites only `ip`/`gw` of an `ipconfig0` (other keys keep their place,
  no key doubles; the gateway is required). `describeQemuNet` reads a VM's hostname, bridge,
  tag and static IPv4 from `net0` and `ipconfig0` (dhcp reads as null; no `net0` throws).
  `QEMU_NO_CLOUDINIT` is the one refusal line for a VM with no cloud-init drive.
  `tokenHasRootPrivilege(permissions, privilege)` reads one privilege on `/` out of a
  permissions answer by own key. The value is PVE's propagate flag, so `0` (granted without
  Propagate) counts as held like `1`; any other shape is `false`, never a throw.
- `defaultKey.js` — the host's SSH public key as the default management key
  (`TMUXIFIER_PVE_DEFAULT_PUBKEY` overrides).
- `proxmoxProvision.js` / `provisionStore.js` — create → poll → start → discover → link → auto
  setup (`waitForSsh: true`), with an `allocate-ip` NetBox phase for `auto-static`. Refuses a
  hostname/known IP colliding with an existing box **before** creating anything. The preset's
  `kind` (absent = `'lxc'`) picks the path. A VM's template is checked at request time
  (`resolveTemplate`: still a template with the saved name, a cloud-init drive, a readable `net0`
  and boot disk; then `createProvision` refuses a preset disk smaller than it), each refusal a 400
  ending "— nothing was provisioned".
  VM phases: `create` is the clone, `configure` the one config write plus disk growth; it lands on
  the preset's node, else the template's, never `host.defaultNode`; `dhcp` reads the guest agent
  for the clone's MAC; a started static/auto-static VM whose config enables the agent gets the
  address check after the link and setup start, before `done` (one `WARNING` log line, never a
  failure); setup gets `readyTimeoutMs: VM_READY_TIMEOUT_MS` (3 min). A discovered address's
  host key is forgotten only when `uniquenessConflict` says no box has it (`addBox` still refuses
  the link). A failed VM job, or one a restart interrupted in `create`…`link` before a box was
  linked, logs the vmid and node that may exist (`noteVmMayExist`) and destroys nothing.
  **Add to HA** (a VM preset whose `ha` is exactly `true`; a stored record is not trusted beyond
  that): at request time, after the template checks, `createProvision` reads the token's
  privileges and refuses (a 400 ending "— nothing was provisioned") a token without `Sys.Console`
  on `/`, or a read that fails. The job carries `ha`, `haAdded`, `haFailed` and gets one more
  phase, `ha`, after the link and the setup start and before the address check; it also runs for
  a VM that linked no box. `addToHa` sends `vm:<vmid>`, `started` (`stopped` for a preset that
  does not start its VM) and the hostname as comment, and never throws: a failed add sets
  `haFailed`, logs one bounded `WARNING` line with PVE's cause and the job still ends `done`
  (`summary().haFailed`). A job a restart interrupted before the add was recorded, in `ha` or
  earlier with a box linked, logs `# interrupted before the VM was confirmed in HA`; one
  interrupted in `ha` with no box is also named as a VM that may exist.
- `proxmoxInventory.js` — linked-guest (LXC + QEMU) status authority, one
  `/cluster/resources?type=vm` per host; rows carry `template`. Follows in-cluster node migrations
  (CAS + active-job guards) and re-homes orphaned links on a re-added profile. A kind mismatch
  reports `mismatch` and writes nothing. **Cross-cluster follow**: links carry `fp: { name, mac }`
  stamped by the inventory; a `missing` link re-homes only on exactly one unlocked, non-template,
  unlinked same-kind guest with matching name and MAC, failing closed on 0/2+ matches, unreadable
  profiles, locks (`locked`), and fingerprint twins (`twins`, which stops alias profiles
  double-linking). `verifyIdentity` reports `mismatch` when a renamed guest's MAC changed.
  `refreshBox(box, { follow: false })` skips re-home and stamping; `findFollowCandidates` is the
  read-only search. `listClusterNodes` feeds the dashboard.
- `proxmoxLifecycle.js` / `proxmoxLifecycleStore.js` — power/deprovision/readdress jobs. `node`
  comes from the refreshed inventory, `kind` from the stored link; `mismatch` is refused at every
  stage. Deprovision uses PVE's `forceStop` + `timeout` (`deprovisionGraceSec`, 120s), releases
  NetBox records, and refuses a fingerprinted `missing` guest that might live elsewhere (checked in
  `createJob` and again in `runDeprovision`). **Readdress** (`createJob` takes a container or a
  VM): a container runs `inspect` → `allocate-ip` → `apply` → `relink` → `release` → `verify`;
  failures before `relink` release the new allocation, a `relink` failure releases nothing. A
  stopped VM runs the same phases, with no power call and no `onContainerUp`; its state is read
  once more right before the write, and anything but `stopped` fails the job, still at
  `allocate-ip` with the allocation released (`guest is now <state>, not stopped — nothing was
  changed`, plus the inventory's error for `unknown`). A VM running when
  the job starts runs `inspect` → `allocate-ip` → `shutdown` → `apply` → `relink` → `start` →
  `release` → `verify` and is never written while it runs. `shutdown` is a clean `shutdownGuest`
  (no force-stop), its task, and a wait for `stopped` (`shutdownTimeoutMs`). Any failure there
  reads the state once more, logs it (`# last seen state: <state>`) and words the error by it: seen
  `stopped`, `VM shut down but the job stopped there — nothing was written and the VM is now
  stopped: start it from the Guests tab (<cause>)`; anything else (running, unknown, or the read
  itself failed), `VM was not seen to shut down — nothing was written; it may still stop, check it
  in the Guests tab (<cause>)`. Either way it releases the allocation and never starts the VM. A
  VM's `apply` failure first decides whether the write may have landed (`run()`'s catch still
  decides, from facts `runReaddress` hands it, never a job field). It may, with no read-back,
  when the write was confirmed neither way (`writeUnconfirmed` on the error): `setQemuConfig`
  threw anything but a refusal, which is only an error with an integer `pveStatus` from 400 to
  589 (none is no answer; 590 and up are the pseudo-statuses pveproxy passes on when it could not
  complete the request to the node), or the write answered a task id and the poll gave up without
  seeing that task end (timed out, or repeated status errors: any poll error without
  `pollPveTask`'s `taskEnded` mark). No message text is matched. A refusal, or a task seen to end
  with a non-OK exit status, is a definite failure: the config is then read back, and only `net0`
  and `ipconfig0` both exactly as `inspect` read them (a missing `ipconfig0` on both sides counts
  as equal) prove the write did not land: the allocation is released, and a VM the job shut down
  is then started again best-effort, the error ending ` — the VM was started again at its old
  address` or ` — the VM is stopped: start it from the Guests tab`. An unconfirmed write or a
  changed or unreadable config keeps the allocation (`netboxIpId` stays) and starts nothing: the
  error and one log line say `the config write may have landed: NetBox ip <id> (<cidr>) was kept`,
  then ` and the VM is stopped; check its network in Proxmox before starting it` for a VM the job
  shut down, or `; check its network in Proxmox`. A container's `apply` failure releases as before.
  A `relink` failure leaves the VM stopped (` — the VM is stopped`). `start` is `startGuest`, its
  task and a wait for `running` (a failure: `the new address is written and the box points at <new>,
  but the VM did not start: start it from the Guests tab (<cause>)`), then the guest-agent check:
  `qemuAgentInterfaces` every `pollMs` until the list `agentIpv4sForMac` answers for `net0`'s MAC
  includes the new address, bounded by `agentConfirmMs` (90 s). Only other addresses still answering
  when time is up fail the job, naming the list's first (`VM started but answers at <seen>, not
  <new> — …`); no answer, a disabled agent (`qemuAgentEnabled`: `# guest agent is not enabled for
  this VM — releasing the old address without confirming the move`) or an unreadable MAC is logged
  and the job goes on. A failure at `start` releases nothing and logs the kept old record (`# kept
  NetBox ip <id> (<address>): the move was not confirmed`); the box points at the new address.
  `onReaddress` runs only at `verify`, never on a failed `start` (the box was re-pointed at `relink`
  and its old connections died with the shutdown). `onContainerUp` fires at `verify`. The boot
  reconcile releases a job interrupted at `allocate-ip` or `shutdown` (the latter logs `#
  interrupted at shutdown: the VM may have been shut down — nothing was written`), only logs one
  interrupted at `apply` or later as possibly in use by the `container` or `VM`, and never starts or
  stops a guest. A VM job (either state) interrupted at `apply` or `relink` also logs `# the box may
  still point at the old address: check the box host against the VM's network` (not at `start`:
  relinked by then; a container's lines are unchanged). A VM job with `expectState: 'running'`
  interrupted at `apply`, `relink` or `start` also logs `# the VM may be stopped: start it from the
  Guests tab once its network is checked`, and at `start` the kept old record, worded as a `start`
  failure words it (from the record's own `oldNetboxIpId`/`oldIp`). A VM's `inspect` reads `net0`'s
  bridge and tag and cloud-init's `ipconfig0` (`describeQemuNet`: `oldIp` from `ipconfig0`,
  `hostname` from `name`; the guest agent is never asked for the old address), logs `# before:
  <net0> | <ipconfig0>` with each value bounded to 256 characters (the write and the read-back use
  them whole; a container's line is unchanged), and fails with nothing allocated when `net0` is
  missing, has no bridge (`VM net0 has no bridge`) or the VM has no cloud-init drive (`VM has no
  cloud-init drive — its address cannot be changed from Tmuxifier`). Its `apply` is one
  `setQemuConfig` with both `net0` (`rewriteQemuNet0`: only bridge and tag) and `ipconfig0`
  (`rewriteIpconfig0`: only `ip`/`gw`, IPv6 keys kept); a task-id answer (`isUpid`) is polled before
  the phase advances, any other answer is a finished synchronous write. Its `relink` failure reads
  `VM is now set to <new> but the box still points at <old> — …`. `vlan` is the only client value
  reaching PVE/NetBox and is integer-checked before any I/O; refused while a setup job runs.
  `expectState` (`running`/`stopped`, the state the dialog chose its text from) is compared, never
  sent anywhere. It has four answers: any other value, or the key on another action, is a 400 before
  the box read; a VM without it is a 400 (`expectState is required to re-address a VM`; optional for
  a container); one that differs from the state `createJob` reads is a 409 `guest is now <state> —
  refresh the Guests tab, then reopen Re-address` with no job (the Guests row keeps the state it was
  drawn with until the tab is refreshed); and the job compares it again before `inspect`, failing
  with `… — nothing was changed`.
- `netboxValidate.js` / `netboxStore.js` / `netboxApi.js` — sealed settings, connection probe
  (ca/pin/insecure), `auto-static` allocation/release (stamping `dns_name`), `nextIp` preview
  (`GET /api/netbox/next-ip`), `listVlanPrefixes` (`GET /api/netbox/vlans`), and the 60s-cached
  utilization summary (`GET /api/netbox/summary`).
