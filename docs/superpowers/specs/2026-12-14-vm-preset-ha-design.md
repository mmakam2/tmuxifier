# VM preset: add the VM to Proxmox HA

Date: 2026-12-14. Size: a small change. One preset field, one PVE call, one job step, one form
checkbox, docs.

## Intent

A VM preset gains an **Add to HA** option. A VM provisioned from such a preset is registered as a
Proxmox HA resource, so the operator no longer adds it by hand in *Datacenter → HA* after every
provision.

Why: VMs exist in Tmuxifier because they can move between nodes. HA is what makes the cluster move
them without the operator:

- a node that **fails** is fenced and its HA guests are started again on another node (a fresh
  boot from the shared disk: nothing is live-migrated from a dead node);
- a node that is **shut down or rebooted on purpose** has its HA guests live-migrated away first,
  when the cluster's HA shutdown policy is `migrate`. That policy only covers HA-managed guests.

## What was read from a real cluster (2026-12-14, read-only)

A three-node PVE 9.3 cluster with shared storage, through the app's stored API token.

- The operator's existing HA-managed VMs are **plain resources**: `state: started`, no placement
  rule naming them, every other setting PVE's default (`max_restart: 1`, `max_relocate: 1`,
  `failback: 1`). One carries its hostname as the resource's comment, one has no comment.
- `GET /cluster/ha/groups` answers `500 cannot index groups: ha groups have been migrated to
  rules`. PVE 9 has no groups; placement is `/cluster/ha/rules`. A plain resource needs neither.
- Datacenter options: `ha: { shutdown_policy: 'migrate' }`,
  `crs: { ha: 'static', 'ha-rebalance-on-start': 1 }`. With rebalance-on-start, a guest HA
  **starts** may be placed on another node than the one it was created on.
- `GET /access/permissions?path=/` answers the calling token's own privileges as
  `{ "/": { "Sys.Console": 1, … } }`.
- `DELETE …/qemu/<vmid>` is already sent with `purge: true` (`destroyGuest`), which removes the
  guest from HA.

Documented by PVE, not measured here: `POST /cluster/ha/resources` requires `Sys.Console` on `/`
and takes `sid`, `state` and `comment`.

## Goals

- A VM preset can say "add to HA"; every VM provisioned from it becomes a plain HA resource like
  the ones the operator already has.
- A token that cannot add HA resources is found out before anything is built.
- A VM whose HA registration failed is still a working, linked box, and the operator is told.

## Non-goals

- HA for container presets.
- Placement: HA rules (PVE 9) or groups (PVE 8), restart and relocate limits, failback.
- Showing HA state in the Guests tab, or adding and removing HA for an existing guest.
- Changing the power, re-address or deprovision jobs.

## Anti-goals

- A provision job that fails, leaving a running VM with no box, because of HA alone.
- HA silently not added: a preset that says HA and a VM that is not in HA, with nothing said.
- The job's own node going stale mid-run because HA moved the VM while the job still talks to it.

## Approaches

1. **Add to HA last, after the VM is started and linked (chosen).** The existing phases run
   unchanged against a VM that is not yet HA-managed, so nothing in them can be moved or delayed
   by HA. Adding an already running VM with `state: started` is no start, so rebalance-on-start
   does not apply. A failure of the add leaves a complete, working box.
2. **Add to HA right after `configure` and let HA start the VM.** One fewer call, and the VM is
   under HA from its first boot. Rejected: with rebalance-on-start HA may start the clone on
   another node, and the job's `discover`, link and address check all name `job.node`; HA's start
   is also slower and asynchronous, inside the window the dhcp address read has to answer in.
3. **Placement options on the preset.** Rejected: the operator's HA VMs have no placement rule,
   and the mechanism differs between PVE 8 and 9.

The operator approved approach 1 on 2026-12-14.

## Design

### Preset

- A VM preset record gains `ha: boolean`. Absent reads as `false` (every VM preset saved before
  this).
- `assertPresetInput`: for a VM preset, `ha` is absent or a boolean, anything else refused. For a
  container preset, `ha: true` is refused (`a container preset cannot be added to HA`), never
  dropped; `false` or absent is tolerated and the store does not write it.
- The VM preset form gets one checkbox, **Add to HA**, off for a new preset, with a line under it
  saying what it means (restart on another node after a node failure; live migration off a node
  that is shut down, when the cluster's HA shutdown policy is migrate).
- A new blocking note in `vmPresetNotes`, when HA is ticked and the clone's disk is known to be on
  node-local storage (the same `shared === false` the existing local-storage note reads): HA
  cannot recover a VM whose disk is on the failed node. **Save refused.** This is a form check
  only; the server does not look storage up. *(My call.)*
- The preset's summary line and the MCP `list_presets` line name HA when it is on.

### Request time (`createProvision`)

For a VM preset with `ha`, after the template checks: read the token's privileges on `/`. No
`Sys.Console` is a 400, `this preset adds the VM to HA, which needs Sys.Console on / for the API
token — nothing was provisioned`. A read that fails is a 400 too (`could not read the API token's
permissions: <cause> — nothing was provisioned`), as an unreadable template is. *(My call: a
cluster that cannot answer this would not complete the clone either.)*

### The job

A VM job from a preset with `ha` gets one more phase, `ha`, after `discover`/`link` and before
`done`. It runs whether or not a box was linked (a VM with no discovered address still exists).

- One call: `POST /cluster/ha/resources` with `sid: 'vm:<vmid>'`, `state: 'started'` when the
  preset starts the VM, else `'stopped'`, and `comment: <hostname>` (already a DNS label). Nothing
  else is sent, so every other setting is the cluster's default.
- It runs before the static VM's address check (up to 30 s), so that wait cannot stand between a
  linked box and its HA registration.
- Success logs `# added to HA as vm:<vmid> (<state>)`.
- **A failure never fails the job.** It logs `# WARNING: the VM was not added to HA: <cause>. Add
  it in Proxmox (Datacenter → HA).`, sets `haFailed: true` on the job, and the job goes on to
  `done`. The job summary carries `haFailed`, and the Provision tab says so on the job's status
  line (the line that reads `DONE · done · vmid …`), which stays in view whether or not a box was
  linked. *(The status line is my call: a log line alone is easy to miss.)*
- A job a restart interrupts before the add was recorded, either in `ha` or earlier with a box
  already linked, logs `# interrupted before the VM was confirmed in HA: check it in Proxmox
  (Datacenter → HA)`. A job interrupted in `ha` with no box linked is also named as a VM that may
  exist, like the phases before it.

### PVE client

- `tokenPermissions(path)`: `GET /access/permissions?path=…`.
- `addHaResource({ vmid, state, comment })`: builds the `sid` itself from a vmid it re-checks
  (`vmidSeg`) and a state from a closed list (`started`, `stopped`), immediately before the call.
  VM only: the `vm:` prefix is a constant.

### What stays as it is

- **Deprovision**: `purge: true` already removes the HA resource.
- **Power and re-address**: they call the same PVE endpoints, which PVE routes through HA for a
  managed guest, and they already wait for the guest's state after each task.
- **Inventory**: it already follows a guest to another node.

## To measure during the build

On one throwaway VM, with the operator's permission for it, before the walk is called done. A
result that contradicts the design comes back to the operator.

1. What `POST /cluster/ha/resources` answers, and that a running VM added as `started` stays on
   its node.
2. Shutdown from Tmuxifier on an HA-managed VM: the task, the wait for `stopped`, and that HA
   leaves it stopped.
3. Start from Tmuxifier with rebalance-on-start: whether the VM lands on another node, and what
   the job and the inventory then show. Known risk: re-address reads the guest agent on the job's
   node after its start; on another node that read gets no answer, which the job already treats as
   "not confirmed" and logs.
4. Re-address of a running HA-managed VM, end to end.
5. Deprovision: the HA resource is gone afterwards.

## Constraints that carry over

- Closed allowlists are the chokepoints: the `sid` is built from a re-checked integer and a
  constant, the state from a two-value list.
- Box and cluster output is untrusted: the permissions answer is read by key
  (`Object.hasOwn`, value `1`), nothing else from it is used or logged.
- No real cluster, node or guest names in committed files.

## Testing

- Unit, with the injected client the provision tests already use: validation (both kinds), the
  store's record, the request-time refusals, the `ha` phase's call and its place in the order, a
  failed add ending `done` with `haFailed`, a preset without `ha` making no HA call, the
  interrupted-in-`ha` reconcile lines, the client methods' guards, the form's note and spec
  builder, the MCP line.
- Live: the walk above.

## Docs

- `docs/proxmox.md`: the option, the `Sys.Console` privilege (the lab roles the guide names do not
  include it), what HA does on a node failure versus a planned shutdown, and the shared-storage
  requirement.
- `docs/architecture/proxmox-netbox.md`: the preset field, the client methods, the phase.
- Release notes, *Upgrading*: a token built from the guide's roles needs `Sys.Console` on `/`
  before an HA preset will provision.

## Left to the builder

- Where the checkbox sits in the VM form and its exact wording, within `DESIGN.md`.
- Whether `haFailed` needs a `proxmox.ts` type change beyond `ProvisionSummary`.
- Test file placement, following the existing `test/proxmox*.test.js` files.
