# Proxmox VM provisioning (clone a template VM) — design

**Date:** 2026-11-28
**Status:** draft, awaiting approval

## Why

The operator wants new workloads on VMs instead of containers, because a VM can be
**live-migrated** off a PVE node before that node is taken down for maintenance and a
container cannot. Today the Proxmox hub's Presets → Provision flow builds containers only.
Linking, power, deprovision, inventory and cross-cluster follow already handle VMs
(`kind: 'qemu'`, spec `2026-08-01-proxmox-vm-lifecycle-design.md`); the only way to get a
VM into Tmuxifier is to build it by hand in PVE and link it afterwards.

Success is: pick a VM preset, type a hostname, and end up with the same thing a container
provision gives — a linked box with its address from NetBox, tmux and the ticked tools
installed, a terminal one click away — on a VM that live-migrates cleanly.

## Goals

- A preset can describe a VM. Provisioning from it clones a **template VM the operator
  prepared**, configures the clone through cloud-init, starts it, links it as a box with
  `kind: 'qemu'` and starts the usual setup job.
- All three IP modes work: `dhcp`, `static`, `auto-static` (NetBox). `auto-static` is the
  one the operator uses and is the acceptance path.
- The preset form tells the operator, before they save, when the result will not migrate
  cleanly (see *Migration notes*).
- The MCP `provision_guest` tool provisions from a VM preset with no new tool.
- Container provisioning behaves exactly as today.

## Non-goals

- **Building a VM from a cloud image or an ISO.** Considered (see *Approaches*); may be
  added later as a second source for a VM preset.
- **Re-address for VMs.** A later enhancement. This design must not make it harder — see
  *Leaving room for VM re-address*.
- **Migrating guests from Tmuxifier.** Migration stays in PVE / PDM. Tmuxifier already
  follows a guest that changed node.
- Additional disks on a VM preset, custom cloud-init files (`cicustom`), Windows guests,
  linked clones, creating or editing template VMs.
- Any change to the Android app (it has no provisioning surface).

## Anti-goals

- A provision that leaves a running VM nobody can reach. Every check that can be made
  before PVE creates anything is made before the job exists, and answers 400 with
  "… — nothing was provisioned", as the hostname-collision check does today.
- Cloning the wrong guest. A stored template vmid that now names a different guest, or a
  guest that is no longer a template, is refused, never followed or corrected.
- A hidden change to what a container preset means. A stored preset with no `kind` is a
  container preset.

## Constraints

- **A VM cannot be created the way a container is.** A container takes hostname, address,
  keys and password in one create call from a tarball. A VM gets them only through
  cloud-init, which needs a template that was built from a cloud-init image and carries a
  cloud-init drive.
- **No template VMs exist yet** on the operator's clusters. One must be made per cluster
  before this can be validated live; the guide gets the recipe.
- The clusters run PVE 9. PVE 9 dropped `VM.Monitor`; guest-agent reads need the
  `VM.GuestAgent.*` privileges.
- The project's load-bearing rules apply unchanged: closed allowlists re-checked at the
  point of interpolation (`kind`, vmid as an integer), cluster output is untrusted input,
  never auto-correct a possible identity change, secrets never returned to the browser.
- The repo is public: tests, docs and examples use placeholder names and RFC1918
  addresses, never the operator's cluster, node or storage names.

## Approaches

**A. Build from a cloud image.** The preset picks a disk image from a storage, as a
container preset picks a tarball; provision creates an empty VM and imports the image as
its disk. No hand-built template. Needs proof that an API token (not root) may import a
disk image on PVE 9, and spends an import on every provision.

**B. Clone a template VM the operator prepares — chosen.** The preset picks a template VM;
provision clones it. This is the standard PVE route, fast on shared storage, and the
template can carry anything (guest agent, packages). The cost is that the operator builds
and maintains one template per cluster by hand, and a template on node-local storage can
only be cloned onto its own node.

**C. Both sources.** Two create paths to build and to prove against real PVE.

The operator chose **B**, to start. A can be added later as a second source; the preset
shape below (`templateVmid`/`templateName` as the VM's source fields) leaves room for a
different source without touching the rest of a VM preset.

Dropped earlier: installing from an ISO (not hands-off) and custom cloud-init files (the
API cannot upload them).

## Design

### Preset model

A preset gains `kind: 'lxc' | 'qemu'` (`GUEST_KINDS`). Absent reads as `'lxc'`, the rule
the box link already uses. The kind is fixed at creation: an update that changes it is 400.

A **VM preset** stores:

```
{ id, name, kind: 'qemu', hostId,
  node,            // target node, or null = wherever the template is
  templateVmid,    // integer 100..999999999
  templateName,    // the template's name when the preset was saved: its identity check
  storage,         // target storage for the clone's disks, or null = same as the template
  diskGiB, cores, memoryMiB,
  net: { bridge, vlan, ipMode, cidr, gateway },   // same rules as a container preset
  dns: { nameserver, searchdomain },
  onboot, startAfterCreate,
  boxDefaults: { user, sessionName, tags },
  createdAt }
```

It has no `template` (volid), `swapMiB`, `unprivileged`, `features` or `mounts`. The stored
record holds only its kind's fields. `assertPresetInput` validates per kind; a VM spec
carrying a non-empty `mounts` or `features` is refused (400) rather than silently dropped,
because a caller that sent them expected them to do something. `templateName` must pass
the same guest-name rule the cross-cluster fingerprint uses (`cleanGuestName`).

Container presets keep their shape and validation; their stored records gain nothing.

### What a VM provision does

Request-time checks (`createProvision`, before a job exists; any failure is a 400 ending
"— nothing was provisioned"):

1. Everything checked today: input shape, preset exists, label/host collision, NetBox
   configured for `auto-static`, host profile readable.
2. **Template identity.** One `clusterResources()` read. The row for `templateVmid` must be
   `type: 'qemu'`, `template: 1`, and its name must equal `templateName`. Its `node` is the
   template's current node (a template can be moved; the node is never stored).
3. **Template fitness.** One `guestConfig('qemu', templateNode, templateVmid)` read:
   - it has a cloud-init drive (a disk line whose volume is a `cloudinit` volume);
   - its boot disk is found (first disk in `boot: order=…`, else legacy `bootdisk`) and its
     size parsed;
   - `diskGiB` is not smaller than the boot disk.

Job phases (web `ProvisionPhase` gains `configure`):

| Phase | VM behaviour |
|---|---|
| `allocate` | `nextId()` unless a vmid was given |
| `allocate-ip` | unchanged: NetBox reservation for `auto-static` |
| `create` | `POST /nodes/{templateNode}/qemu/{templateVmid}/clone` with `newid`, `name` = hostname, `full: 1`, `target` = preset node when set and different from the template's, `storage` when the preset names one. Poll the task. |
| `configure` | On the **target** node. Read the clone's config. One config write: `cores`, `memory`, `onboot`, `net0`, `ipconfig0`, `ciuser`, `sshkeys`, `ciupgrade: 0`, `cipassword` (only when a root password is stored), `nameserver`/`searchdomain` (only when the preset has them). Then grow the boot disk when `diskGiB` is larger than it is. |
| `start` | unchanged (`startGuest('qemu', …)`), when `startAfterCreate` |
| `discover` | known address for `static`/`auto-static`; guest agent for `dhcp` (below) |
| `link` | unchanged, with `kind: 'qemu'` on the link |

Details that are decided:

- **Always a full clone.** The VM must not depend on its template (the operator replaces
  templates), and a linked clone is not available on every storage.
- **`net0` is rewritten, not rebuilt.** Take the clone's own `net0`, keep every pair in
  place (the leading `model=MAC` pair carries the MAC PVE generated for the clone), set
  `bridge`, and set or remove `tag`. Same discipline as `buildNet0Readdress`.
- **`ipconfig0`** is `ip=<cidr>,gw=<gateway>` for `static`/`auto-static` and `ip=dhcp` for
  `dhcp`. Address and gateway are the already-validated values the container path uses.
- **`ciuser`** is the preset's `boxDefaults.user` (default `root`, as containers). The keys
  are the same list containers get: the host default key plus every stored key.
- **First boot does not upgrade packages** (`ciupgrade: 0`, whatever the template says).
  PVE's default makes cloud-init run a full package upgrade on first boot, which holds the
  apt lock for minutes while the setup job's own `apt-get` (no lock wait) is starting. It
  also matches the project's rule that only the `upgrade` setup tool upgrades a box.
- **CPU type, machine type, guest-agent flag and every other hardware setting are the
  template's.** The preset does not override them; the form reports them.
- **The hostname** is the clone's `name`; cloud-init takes its hostname from it.
- **DHCP discovery** polls the guest agent's interface list for up to the existing lease
  timeout, takes the interface whose hardware address equals the clone's `net0` MAC, and
  uses its first IPv4 address. The value is cluster output: it must pass `isIp` before it
  is used. No answer in time means `needsHost: true`, exactly as a container with no lease.
- **A static address is checked against what the VM actually took** (added 2026-11-28 after the
  live check, with the operator's agreement; see the facts document). For a `static` or
  `auto-static` VM that was started and whose own config has the guest agent enabled, the job
  asks the agent, for at most 30 seconds, for the IPv4 address of the NIC with the clone's MAC.
  If it answers with a different address, the job log gets one line saying so and pointing at the
  template. It only informs: the job never fails on it, the box is still linked at the assigned
  address, and no answer in time is not an error. Without the agent the check is skipped.
- **Failure handling is the container rule.** A failed job releases its NetBox reservation
  and reports the error; a half-built VM may remain, and the job log names its vmid and
  node. Tmuxifier does not destroy what it could not finish building.

### After the link: waiting for a VM's first boot

A container accepts SSH seconds after start. A cloud-init VM takes longer, and sshd can
answer before cloud-init has written the key. The setup job's `waiting-ssh` phase tries
10 times, 3 s apart, then proceeds regardless.

For a VM provision the wait is longer: `setupManager.start` takes an optional wait budget,
and VM provisioning passes about 3 minutes. The probe it waits on must be an
*authenticated* SSH command, so one wait covers both "sshd is up" and "the key is in".
Containers keep today's budget.

### API client

New methods on `createProxmoxClient`, each re-validating what becomes a path segment:

- `cloneQemu(node, vmid, params)`
- `setQemuConfig(node, vmid, params)` — the synchronous `PUT …/config`
- `resizeQemuDisk(node, vmid, { disk, size })`
- `qemuAgentInterfaces(node, vmid)`

`createLxc`, `lxcInterfaces` and `setLxcConfig` stay as they are.

### Pure parameter helpers

Beside the LXC builders in `proxmoxParams.js`, with no I/O and unit tests:

- `buildQemuCloneParams(preset, { vmid, hostname, templateNode })`
- `buildQemuConfigParams(preset, { net0, ip, gateway, publicKeys, password })`
- `rewriteQemuNet0(pairs, { bridge, vlan })`
- `buildIpconfig0({ ipMode, ip, gateway })` and `parseIpconfig0(str)`
- `qemuBootDisk(config)` → `{ key, storage, sizeGiB }`, `qemuHasCloudInit(config)`
- `agentIpv4ForMac(interfaces, mac)`

### Routes

Browser-session and device rules unchanged; the new reads are **not** added to
`DEVICE_ALLOWED_ROUTES` (the MCP server needs only the existing preset and provision
routes).

- `GET /api/proxmox/hosts/:id/nodes/:node/storage` additionally answers an `images` group
  (storages whose content includes `images`), each row carrying PVE's `shared` flag.
- `GET /api/proxmox/hosts/:id/vm-templates` → `[{ vmid, name, node }]`, the cluster's
  template VMs from one `clusterResources()` read.
- `GET /api/proxmox/hosts/:id/vm-templates/:vmid` → the facts the form reports about one
  template: `{ vmid, name, node, cpu, cloudInit, agent, bootDisk: { key, storage, sizeGiB,
  shared } }`. `:vmid` is integer-checked before it reaches a path; a vmid that is not a
  template is 404.
- `POST`/`PUT /api/proxmox/presets` accept either kind. `POST /api/proxmox/provisions`
  is unchanged in shape: the preset decides the kind.

### Web

**Presets tab.** The master list tags each row `CT` or `VM`. "+ New preset" opens the form
with a type choice at the top; editing shows the type but cannot change it.

```
 Create a preset                        Type  (•) Container  ( ) VM

 Identity   Preset name [ubuntu-vm-vlan3 ]  Host [cluster-a ▾]
            Target node [same as template ▾]
 Template   Template VM [9000 ubuntu-2604-cloud  (pve-a) ▾]
            · CPU type host: live migration only between identical CPUs
            · Boot disk on node-local storage: a live migration copies the disk
 Disk       Storage [same as template ▾]   Disk GiB [20]   (template: 4 GiB)
 Resources  Cores [2]   Memory MiB [2048]
 Network    Bridge [vmbr0 ▾]  IP mode [auto-static (NetBox) ▾]  VLAN [3]
                                                          [Delete]  [Save]
```

The VM form has no Template storage, Additional disks or Swap. Network is the same group
and the same code as today.

**Migration notes** under the Template field, from the template's facts and the chosen
storage. They inform; three of them, the first, the fifth and the last, also block saving:

| Condition | Line |
|---|---|
| no cloud-init drive | *This template has no cloud-init drive. A VM cloned from it cannot be given an address or a key.* (Save refused) |
| CPU type `host` | *CPU type host: live migration only between identical CPUs.* |
| the clone's disk storage is not shared | *Disk on node-local storage: a live migration copies the disk.* |
| template on node-local storage and a different target node chosen | *This template can only be cloned onto <node>.* |
| a different target node chosen, with a storage that is not shared | *A clone onto another node needs shared storage; the chosen storage is local to one node.* (Save refused) |
| guest agent off, IP mode `dhcp` | *No guest agent: a dhcp address cannot be discovered.* |
| disk smaller than the template's | *The template's disk is N GiB; the preset cannot be smaller.* (Save refused) |

The pure half (which lines apply, the summary text, the per-kind spec the form sends) goes
in a view module with unit tests, as `settingsProxmoxView.ts` does; the DOM half stays in
`proxmoxPresets.ts`.

**Provision tab.** The heading no longer says "container". The one-line summary under the
preset select reads, for a VM preset:
`VM · clone of ubuntu-2604-cloud · 2c / 2 GiB · disk 20 GiB · vlan 3 · IP auto (NetBox)`.
The next-IP preview, hostname collision warning, IP override for `static`, tag and setup
options are unchanged. The job view shows the new `configure` phase.

`PvePreset` becomes a discriminated union on `kind`; everything that reads
`preset.template` (`presetSummary.ts`, the form) switches on it.

### MCP

`list_presets` lines name the kind and, for a VM preset, the template. `provision_guest`'s
description says it creates a container or a VM according to the preset. No new tool, no
new entry in `apiClient.js`'s `ROUTES`.

### Docs

- `docs/proxmox.md`: VM presets and what a provision does; a **template recipe**
  (cloud image → VM with a cloud-init drive, guest agent, CPU type `x86-64-v2-AES`, disk on
  shared storage → convert to template); the token privileges a clone needs beyond today's
  (`VM.Clone`, `VM.Config.Cloudinit`, `VM.Config.Network`, `VM.Config.Disk`,
  `VM.Config.CPU`, `VM.Config.Memory`, `VM.Config.Options`, `VM.GuestAgent.Audit` for dhcp
  discovery); why VMs (live migration) and what makes one migrate cleanly.
- `docs/mcp.md`, `README.md`, `CLAUDE.md` and `AGENTS.md` where they say provisioning is
  container-only.

## Leaving room for VM re-address

Re-address for VMs is not built here. What this design does so that it can be added
without reworking provisioning:

- **The network write is one isolated, pure-built step.** `rewriteQemuNet0`,
  `buildIpconfig0` and `parseIpconfig0` are exactly what a VM re-address needs to read a
  VM's current VLAN/address and write a new one; `setQemuConfig` is the write.
- **Nothing new is persisted to mark a VM as "re-addressable".** Whether a VM is
  cloud-init managed is read from its config when asked (`qemuHasCloudInit`), so VMs
  provisioned by this work and suitable VMs linked by hand are treated alike.
- **The link already carries what the job needs**: `kind` and `netboxIpId`.
- The two places that refuse a VM today (`createJob` in `proxmoxLifecycle.js` and
  `GET /api/boxes/:id/proxmox/net`) are left as they are.

Known open questions for that later work, recorded so nobody rediscovers them: a VM's new
address takes effect only on a reboot, and cloud-init may treat a changed network config
as a new instance and regenerate SSH host keys.

## Facts to confirm on a real PVE 9 before building on them

From memory of the PVE API, not yet checked against the clusters. Each is checked (step 3
of *Order of work*) before code is built on it; a fact that turns out different is a
local adjustment unless marked otherwise:

1. `clone` accepts `target` only when the template's disks are on shared storage, and with
   `storage` set a full clone puts the cloud-init drive on that storage too.
2. `sshkeys` must itself be URL-encoded inside the form body (so encoded twice on the
   wire), with spaces as `%20`.
3. `PUT …/config` is synchronous for a stopped VM; `PUT …/resize` returns a task id on
   PVE 9 that must be polled.
4. With `ciuser=root`, PVE's generated user-data allows root key login on an Ubuntu cloud
   image. **If this one fails, stop and take it back to the operator**: a non-root cloud
   user changes the box's user, makes setup depend on passwordless sudo and changes what
   `cipassword` sets. Do not build that path on your own.
5. The shape of `agent/network-get-interfaces` (`result[].hardware-address`,
   `ip-addresses[].ip-address` / `ip-address-type`).
6. Which token privileges the clone and the config write actually demand on PVE 9, and
   what PVE's refusal reads like.
7. Whether, with `ciupgrade: 0`, the setup install still trips over first-boot package
   work (a held apt lock). If it does, the VM wait also waits, bounded and best-effort, for
   `cloud-init status --wait` on boxes that have the command.

## Testing

- **Unit, real code:** the pure helpers; `assertPresetInput` per kind; the store's
  normalization and the kind-change refusal; the provision manager through its injected
  `makeClient` (each request-time refusal, the phase order, `target`/`storage` choices,
  dhcp discovery by MAC, an unusable discovered address, failure releasing the NetBox
  reservation); the routes; the web view module and `presetSummary`; the MCP lines.
- **e2e:** `test/helpers/fakePve.js` learns template VMs, clone, config and resize; a spec
  creates a VM preset (notes shown, save refused without a cloud-init drive) and provisions
  from it.
- **Live, before merge** (the project's validate-on-live rule): on a cluster with shared
  storage, with a real template — provision an `auto-static` VM and confirm the box links,
  setup completes and the terminal opens; live-migrate it in PVE and confirm Tmuxifier
  follows the node; deprovision it and confirm the NetBox record is released. Then one
  `dhcp` provision from a template with the guest agent.

## Order of work and who does what (decided with the operator, 2026-11-28)

1. **The template recipe is written first**, as its own deliverable, before any feature
   code. It is the same text that later goes into `docs/proxmox.md`.
2. **The operator runs the recipe** on the cluster that has shared storage (it needs the
   PVE UI or a shell on a node, which the builder does not have) and reports the
   template's vmid. The build waits on this.
3. **The builder then runs the "facts to confirm" checks itself**, against that cluster,
   with the app's stored API token. The operator has agreed to exactly this: reads, plus
   cloning that template into **one** throwaway VM, configuring it, booting it, logging in
   over SSH and destroying it. Only the VM the builder created is ever deleted, by the
   vmid the builder was handed back for it, and its name marks it as a probe. Any address
   it takes from NetBox is released.
4. Then the feature is built, and validated live as described under *Testing*.

A second cluster needs its own template before VM presets can be used there; that is the
operator's, from the same recipe, and does not block this work.

## Left to the builder

- File and function boundaries beyond the ones named, CSS, exact wording of log lines.
- Whether the template list and template facts are one route or two.
- How the longer VM wait is passed into `setupManager` (a number of attempts, a deadline).
- Order of the config write and the resize within `configure`.
