# Proxmox

Provisioning LXC containers and VMs over the PVE API and managing the power state and retirement
of linked guests — containers and VMs. Part of the [Tmuxifier docs](../README.md).

## Proxmox provisioning

Tmuxifier can provision a guest on a Proxmox VE host over the PVE HTTP API and auto-add a box
pointed at it, so a freshly created guest opens straight into a browser terminal. A guest is
either a "canned" LXC container built from an OS template, or a VM cloned from a template VM you
prepared (see [Preparing a VM template](#preparing-a-vm-template)).

**Why a VM.** PVE can live-migrate a running VM to another node, so a node can be emptied before
maintenance without stopping its work; a container cannot be live-migrated. A VM migrates cleanly
when its disk is on storage every node reaches (on node-local storage the migration copies the
disk) and its CPU type is not `host` (a `host` VM migrates only between identical CPUs). Both are
properties of the template. Tmuxifier follows a guest that changed node on its next status poll.

**1. Create an API token in Proxmox.** *Datacenter → Permissions → API Tokens → Add*. Pick a
user/realm (e.g. `user@pam`), a token id (e.g. `tmuxifier`), and copy the secret (shown once).
**Grant the token its own permissions** — tokens default to "Privilege Separation", so the token has
no rights even when the user does. In a lab, add the token (*Datacenter → Permissions → Add → API
Token Permission*, path `/`, propagate) the built-in **`PVEVMAdmin`** role (container create/start
plus `Datastore.AllocateSpace`/`Datastore.Audit`) **and `PVEAuditor`** (the `Sys.Audit` that lets
the node/storage/bridge dropdowns populate). Together these two roles also cover guest
**lifecycle** for both containers and VMs: PVE's `VM.Audit`/`VM.PowerMgmt`/`VM.Allocate`/`Sys.Audit`
permissions are path-based on `/vms/<vmid>` and don't distinguish container from VM, so the same
grant that lets you manage a linked container already covers a linked VM too — `VM.Audit`/`Sys.Audit`
for the linked-guest inventory and state, `VM.PowerMgmt` for Start/Shutdown/Stop/Reboot, and
`VM.Allocate` for guest deletion (deprovision) — all already included in `PVEVMAdmin` + `PVEAuditor`,
alongside the provisioning datastore privileges above. **Provisioning a VM needs no change**: a
token set up this way was enough on PVE 9 for the clone, the config write, the disk resize, the
start and the guest-agent address read. For a production token, define a **custom role** granting
only those privileges on only the paths it needs rather than the broad lab roles. For VM
provisioning the documented requirement adds `VM.Clone`, `VM.Config.Cloudinit`,
`VM.Config.Network`, `VM.Config.Disk`, `VM.Config.CPU`, `VM.Config.Memory`, `VM.Config.Options`,
and `VM.GuestAgent.Audit` for reading a VM's address from its guest agent; these were not each
verified on their own. Use a privilege-separated token, not full `Administrator`.

**A VM preset with Add to HA needs one more privilege.** Adding a guest to Proxmox HA asks, in
PVE's documentation and source, for `Sys.Console` on `/`, which neither `PVEVMAdmin` nor
`PVEAuditor` includes. `Sys.Console` is PVE's node-console privilege, so grant it narrowly: a
custom role holding only `Sys.Console`, given to the token on path `/`. The HA call checks `/`
alone, so by that reading Propagate can stay off, which keeps the privilege away from the nodes.
A privilege-separated token never has more than its user, so the user needs the same grant. This
minimal grant is read from PVE's documentation and has not been measured on a cluster. Tmuxifier
reads the token's own privileges when you press Provision and refuses, before anything is built,
a token without it (see [VMs in Proxmox HA](#vms-in-proxmox-ha)). Presets without Add to HA need
nothing new.

**2. Add the host.** **Settings (⚙) → Proxmox**. With no hosts yet the add form is already open;
otherwise press **+ Add host**. Enter the endpoint (`host:8006`) and click **Inspect** (or press
Enter in the field): it reads the host's TLS certificate and decides how the host is verified. A
CA-valid certificate verifies normally; a self-signed one — Proxmox's default — has its fingerprint
**pinned**, trust-on-first-use like `ssh accept-new`, and the fingerprint is shown so you can compare
it. Editing the endpoint afterwards discards the inspection, because a fingerprint belongs to one
address. Then give the host a name, the token id (`user@pam!tmuxifier`) and the secret, and press
**Add host** (Enter also submits). Tmuxifier verifies the token before storing it.

Each host in the list shows a lamp, how it is verified (**CA verified**, **pinned**, or the amber
**not verified**) and the result of a connection test, which runs for every host whenever the tab
opens: green with the Proxmox version, or red with the error Proxmox or the network returned.
**Test** runs it again. **Remove** asks twice (the second press reads *Really remove?*; it disarms
after a few seconds). Removing a host profile and re-adding it later (any name) with the **same
endpoint** re-homes any boxes still linked through the old profile automatically on the next status
poll.

**3. Review the access new guests get.** Same tab, under **Access for new guests**.
Tmuxifier's own host key is auto-detected and shown as the **default key** (with a **Copy** button)
— injected into every container and VM so Tmuxifier can SSH in (set `TMUXIFIER_PVE_DEFAULT_PUBKEY` if your
key isn't at `~/.ssh/id_*`; a red lamp means none was found). Optionally add more **public keys**
(e.g. your laptop's) with **+ Add key**, and/or an **optional root password** with **Set password**.
Added keys and the password are encrypted at rest and never shown again — a key reads **sealed**, the
password reads **Set** — and the private half of any key stays in your own SSH setup; Tmuxifier never
stores private keys. Only one form is open at a time: opening another closes the first. A VM gets
the same keys through cloud-init, and the password as its login user's password.

**4. Define a preset and provision.** Back in the dashboard's **Proxmox** hub (the sidebar
button appears once at least one host is configured in Settings): **Presets → + New preset**,
pick its **Type**, **Container** or **VM**, and fill in the blueprint. A preset's type is fixed
once it is saved; the preset list tags each one **CT** or **VM**. A container preset names an OS
template, CPU/mem/disk, storage, additional disks and network; a VM preset is described under
[VM presets](#vm-presets) below. Network IP mode, for both, is `dhcp`, `static` (a
fixed CIDR + gateway), or `auto-static` — pick just a VLAN on the preset and Tmuxifier
reserves the next free address from the NetBox prefix for that VLAN at provision time (the
gateway is inferred as the prefix's first usable IP and is never handed out), stamps it into the
guest, and releases it if provisioning fails or when the guest is deprovisioned
(requires the NetBox integration in Settings (⚙) — the `auto-static` option appears once
NetBox is configured (and stays visible on a preset already set to it), and provisioning an
existing `auto-static` preset without NetBox is rejected immediately instead of starting a job). Deprovisioning also deletes any NetBox
IP record matching the box's current IP — including records created by hand — so manually
linked containers don't leave stale IPAM entries behind. An optional **DNS suffix** (e.g.
`lan.example.com`) is appended to the hostname and written to the allocated record's
`dns_name`; the provision form also previews the next available IP for auto-static presets
(non-binding). Then **Provision → pick a preset** (each is listed with `CT` or `VM` in front of its
name) **→ enter a hostname** (optionally a tag, oh-my-tmux/zsh/bash, and the same Tools checklist as the
Add/Edit Box modal — see [Boxes & setup jobs](boxes-and-setup.md)). Watch the live task log; once
the guest is up Tmuxifier installs tmux
(and any selected frameworks/tools) over SSH, then an **Open terminal** button drops you into it.

The hostname becomes the new box's label, and box labels are unique — so a hostname already
taken by a box is refused when you press Provision, before anything is created in Proxmox
(the form also warns as you type). The same check covers the IP for a static preset. This used
to surface only at the very end, when the finished guest was linked, leaving a real guest
behind a failed job for you to clean up by hand.

The Provision tab's setup options include a **post-setup script** picker: one of
Fleet Command's saved scripts, run on the guest after every other install and
before its tmux session is created. See
[Post-setup script](boxes-and-setup.md#post-setup-script).

### VM presets

A VM preset clones a template VM; [Preparing a VM template](#preparing-a-vm-template) is how to
make one. The form asks for:

- **Host** and **Target node**: the node the VM lands on, or **same as template**, which puts it
  on whichever node holds the template when you provision (never the host's default node).
- **Template VM**: the cluster's template VMs, listed as `<vmid> <name> (<node>)`.
- **Storage** for the clone's disks, or **same as template**, which keeps each disk on the
  storage the template's is on. The list is the storages of the target node (or the template's
  node) that hold VM disks.
- **Disk GiB**, at least the template's (shown beside the field as `(template: N GiB)`),
  **Cores** and **Memory MiB**.
- **Add to HA**: off by default. A VM provisioned from the preset is added to Proxmox HA once it
  is linked; see [VMs in Proxmox HA](#vms-in-proxmox-ha).
- **Network**: the same group as a container's.

It has no swap, no additional disks and no container features. Everything else about the VM's
hardware — CPU type, firmware, machine type, the guest-agent flag — comes from the template.

Under the Template VM field the form shows notes about the chosen template. Four of them refuse
Save:

| Note | What it means |
|---|---|
| *This template has no cloud-init drive. A VM cloned from it cannot be given an address or a key.* | The template lacks the `--ide2 <storage>:cloudinit` drive. **Save refused.** |
| *CPU type host: live migration only between identical CPUs.* | The template's CPU type is `host`. |
| *Disk on node-local storage: a live migration copies the disk.* | The storage chosen for the clone (or the template's own, for **same as template**) is not shared. |
| *HA cannot recover a VM whose disk is on node-local storage. Choose shared storage or untick Add to HA.* | **Add to HA** is ticked and the storage chosen for the clone (or the template's own) is not shared. **Save refused.** |
| *This template can only be cloned onto pve-a.* | The template's disk is on node-local storage and a different target node is chosen. The note names the template's node. |
| *A clone onto another node needs shared storage; the chosen storage is local to one node.* | A target node other than the template's is chosen, with a storage that is not shared. PVE refuses such a clone at once. **Save refused.** |
| *No guest agent: a dhcp address cannot be discovered.* | The template does not enable the guest agent and the IP mode is `dhcp`. |
| *The template's disk is 4 GiB; the preset cannot be smaller.* | The preset's disk is smaller than the template's, whose size the note names (rounded up). **Save refused.** |

Save also waits until a template is chosen and its details have been read from the cluster; while
they load, or when they could not be read, Save stays disabled.

**What a VM provision does**, in order:

1. **When you press Provision**, before anything exists in Proxmox, the template is checked: its
   vmid must still be a template VM on the cluster, with the name the preset saved, a cloud-init
   drive, a network device and a readable boot disk, and the preset's disk must not be smaller
   than the template's. A refusal is shown in the form and ends "— nothing was provisioned"; no
   job is created.
2. **Clone** (`create`): a full clone, so the VM does not depend on its template, named after the
   hostname.
3. **Cloud-init configuration** (`configure`): one config write with the preset's cores and
   memory, the network (the bridge and VLAN set on the clone's own NIC, which keeps its model and
   the new MAC PVE gave it), the address (`ip=dhcp`, or the static or NetBox address and
   gateway), the box's user (`root` unless the preset's box defaults say otherwise), the SSH keys
   and the root password from Settings (as that user's password), the preset's DNS if it has any,
   and whether the VM starts on boot (the preset's `onboot`). First boot does not
   upgrade packages, whatever the template says: an upgrade would hold the package lock while
   setup installs. Packages are upgraded only when you tick the **System update & upgrade** tool.
4. **Disk growth**, when the preset's disk is larger than the template's.
5. **Start**.
6. **Address**: a `static` or `auto-static` VM is reached at the address it was given. A `dhcp`
   VM's address is read from its guest agent, for the network card with the clone's MAC, so a
   `dhcp` preset needs a template with the guest agent: without an answer the job finishes with
   the VM running and no box linked, and the job view says *VM 131 is up but no IP was discovered
   — add a box manually.* Add the box by hand.
7. **Link**: the box is added and linked to the VM.
8. **Setup**: the same server-side setup job a container gets, except that it waits up to
   3 minutes for the new VM's SSH to accept Tmuxifier's key (a cloud-init first boot is slower
   than a container start), then runs.

**The address check.** When the template has the guest agent, a started `static` or `auto-static`
VM is asked which address it actually came up on, for up to 30 seconds, once its box is linked and
its setup started (so the wait holds up neither); the job is done after that. If the address is
not the one it was given, the job log gets one line:

```
# WARNING: the VM came up on 192.168.1.29, not the assigned 192.168.1.50. Its template did not apply the cloud-init network config; see "Preparing a VM template" in the Proxmox guide.
```

It only informs: the job does not fail, and the box is still linked at the assigned address. The
usual cause is the early-boot networking described under the `dracut` line of the template recipe.

**Limits.**

- **A VM preset has no additional disks.**
- **A failed VM job may leave a VM behind**, and so may one a Tmuxifier restart interrupted after
  the clone was asked for and before its box was linked. The job releases its NetBox reservation and its log names the vmid and
  node (`# VM vmid 123 may exist on node pve-a`). Tmuxifier never deletes a guest it could not
  finish building; remove it in Proxmox, after checking that the VM is this job's: its name is
  the hostname you typed.
- **Verified on PVE 9.** VM provisioning was verified on PVE 9. It sends cloud-init's
  `ciupgrade` option, which PVE releases before 8 are not expected to accept.
- **A template is identified by its vmid and its name.** A vmid that now carries another name, or
  is no longer a template, is refused at Provision, never followed. The form does not repoint a
  preset either: a saved template the cluster no longer lists under its vmid and name stays
  selected as `<vmid> <name> (saved)`, and when its vmid now names another template the form
  says *VM 9000 is now ubuntu-old, not ubuntu-2604-cloud. Pick a template.*

### VMs in Proxmox HA

A VM preset with **Add to HA** ticked registers every VM provisioned from it as a Proxmox HA
resource, so you no longer add it by hand under *Datacenter → HA*.

**What is added.** One plain HA resource, `vm:<vmid>`, in the state `started` (`stopped` for a
preset that does not start its VM), with the hostname as its comment. Nothing else is sent: the
restart and relocate limits and the failback setting are your cluster's defaults, and no HA rule
or group names the VM. Placement rules stay yours to add in Proxmox.

**What HA then does** is Proxmox's, not Tmuxifier's:

- When the VM's node **fails**, Proxmox fences the node and starts the VM again on another one.
  That is a fresh boot from the VM's disk, not a live migration: whatever ran in the VM, its tmux
  sessions and agents included, starts over. Tmuxifier follows the VM to its new node on the next
  status poll.
- When the node is **shut down or rebooted on purpose**, Proxmox live-migrates the VM away first,
  if the datacenter's HA shutdown policy is `migrate` (*Datacenter → Options → HA Settings*).
  That policy covers only HA-managed guests, and the work in the VM carries on.

**It needs storage every node reaches.** HA restarts a VM from its disk; a disk only the failed
node holds cannot be reached. The form refuses to save an HA preset whose disk is known to be on
node-local storage. The server does not check storage: a preset saved through the API, or a
storage that changed later, is not caught.

**It needs `Sys.Console` on `/` for the API token** (step 1 above). When you press Provision,
after the template checks, Tmuxifier reads the token's privileges. A token without it is refused
with *this preset adds the VM to HA, which needs Sys.Console on / for the API token — nothing was
provisioned*, and so is a cluster that cannot answer the question (*could not read the API
token's permissions: … — nothing was provisioned*). No job is created.

**When it is added.** Last: after the VM is started and its box linked and its setup started, in
a job phase named `ha`. A started VM is already running by then, so the add asks HA for the state
the VM is in, not for a start. A VM whose address was not discovered (no box linked) is added
too. The job log says:

```
# added to HA as vm:131 (started)
```

**When the add fails**, the VM is still a working, linked box and the job still finishes as
done. The job's status line ends *not added to HA: add it in Proxmox (Datacenter → HA)*, and the
log has Proxmox's reason:

```
# WARNING: the VM was not added to HA: Proxmox API error 500: resource ID 'vm:131' already defined. Add it in Proxmox (Datacenter → HA).
```

If Tmuxifier restarts while the add is out, or after the box was linked and before the add was
recorded, the job is marked interrupted and its log says *interrupted before the VM was confirmed
in HA: check it in Proxmox (Datacenter → HA)*. A job interrupted earlier, with no box linked,
names the VM it may have left instead, and that VM was not added to HA. Neither was the VM of a
job that failed.

**Shutdown, Start and Re-address go through HA.** For a VM in HA, Proxmox answers a shutdown or a
start with a request to HA (the job log reads *Requesting HA stop for VM …* or *Requesting HA
start for VM …*), and HA carries it out some ten seconds later. A Shutdown sets the HA resource
to `stopped`, so HA leaves the VM off until you start it; a Start sets it back to `started`. The
job waits for the VM itself to stop or to run, not for the request. Re-address of a running VM
stops and starts it the same way and leaves it `started` in HA. Measured on PVE 9.3; Reboot and
Stop were not.

**Afterwards.** Deprovision deletes the VM with PVE's `purge` option, which removes the guest
from HA as well. Unticking **Add to HA**
on a preset changes only VMs provisioned later: Tmuxifier neither adds an existing guest to HA nor
removes one from it, and the Guests tab does not show HA state. Container presets have no such
option.

### Shell-framework update clamps

Shell-framework auto-updaters are disabled on every box setup — not only when Tmuxifier
installs the framework, so a hand-installed one is covered too. Unattended boxes shouldn't
self-update at a random shell start: that puts a network round trip in front of your session,
bumps versions nobody asked for, and oh-my-zsh's reminder mode blocks the shell outright waiting
for a `Y/n`. Each clamp is applied only where the framework is actually present, so an rc file
that doesn't use one is left alone:

| Framework | What is set | Where |
|---|---|---|
| Oh My Zsh | `zstyle ':omz:update' mode disabled` | `~/.zshrc`, immediately before the `oh-my-zsh.sh` source line |
| Oh My Bash | `DISABLE_AUTO_UPDATE="true"` | `~/.bashrc`, before the `oh-my-bash.sh` source line |
| Oh My Tmux | `tmux_conf_update_plugins_on_launch=false` and `..._on_reload=false` | `~/.tmux.conf.local` |

That last one matters more than it looks: oh-my-tmux ships both flags as `true`, so an unclamped
box runs `git fetch` for tpm and every plugin on **each** tmux server launch and **each** config
reload.

The same clamps are applied to the Tmuxifier host's own shell whenever its local-shell
framework is provisioned (the ✎ host-shell choice, persisted as `localShell` in
`config.json`) — so the host stops prompting too.

**Update deliberately, when you choose to.** Both shell-framework updaters are shell *functions*,
so a non-interactive Fleet Command run has to call the underlying scripts:

```sh
sh ~/.oh-my-zsh/tools/upgrade.sh     # Oh My Zsh  (interactively: omz update)
bash ~/.oh-my-bash/tools/upgrade.sh  # Oh My Bash (interactively: upgrade_oh_my_bash)
git -C ~/.tmux pull                  # Oh My Tmux (plugins: tpm's prefix + U)
```

**Boxes added before this shipped** need one sweep, since the clamps are applied at setup time.
Select every box in Fleet Command and run:

```sh
[ -f ~/.zshrc ] && ! grep -q "^zstyle ':omz:update' mode disabled" ~/.zshrc \
  && sed -i "/oh-my-zsh\.sh/i zstyle ':omz:update' mode disabled" ~/.zshrc
[ -f ~/.bashrc ] && ! grep -q '^DISABLE_AUTO_UPDATE=' ~/.bashrc \
  && sed -i '/oh-my-bash\.sh/i DISABLE_AUTO_UPDATE="true"' ~/.bashrc
[ -f ~/.tmux.conf.local ] \
  && sed -i 's/^tmux_conf_update_plugins_on_launch=true/tmux_conf_update_plugins_on_launch=false/' ~/.tmux.conf.local \
  && sed -i 's/^tmux_conf_update_plugins_on_reload=true/tmux_conf_update_plugins_on_reload=false/' ~/.tmux.conf.local
true
```

The trailing `true` keeps the exit status zero on a box that simply has no oh-my-tmux, so Fleet
Command doesn't report a failure. Re-running is harmless.

**Security.** The API token, any added SSH keys, and the optional root password are **encrypted at
rest** (AES-256-GCM; key derived from your cookie secret) in the gitignored `data/proxmox.json`
(`0600`), and are never sent to the browser. TLS is pinned for self-signed certs and CA-verified
when the host presents a valid certificate. If you rotate `TMUXIFIER_COOKIE_SECRET`, previously-saved
secrets become undecryptable — re-add each Proxmox host (and re-enter keys/password) afterward.

### Preparing a VM template

A VM preset does not build a VM from scratch: it **clones a template VM** you prepared, then gives
the clone its hostname, address and SSH keys through cloud-init. So the template has to be made
from a cloud image and carry a cloud-init drive. You make it once per cluster; a template in one
cluster cannot be cloned into another.

Run this on one PVE node, as root. `<storage>` is where the template's disk lives: pick a storage
**every node can reach** (Ceph, NFS) if you have one. Then the template can be cloned onto any
node, and the VMs made from it live-migrate without copying their disk. On node-local storage it
still works, but the template can only be cloned onto its own node and a live migration copies the
disk.

```sh
# Check the image URL for the release you want.
wget https://cloud-images.ubuntu.com/releases/26.04/release/ubuntu-26.04-server-cloudimg-amd64.img

# Prepare the image (apt install libguestfs-tools first). Three things, in this order:
#  - the guest agent (optional, see below);
#  - no networking in the early-boot image (needed on Ubuntu 26.04, see below);
#  - an empty machine-id, last: clones that share one are handed the same DHCP lease.
virt-customize -a ubuntu-26.04-server-cloudimg-amd64.img \
  --install qemu-guest-agent \
  --run-command 'apt-get clean && rm -rf /var/lib/apt/lists/*' \
  --run-command 'cp /usr/lib/dracut/dracut.conf.d/no-network/10-no-network.conf /etc/dracut.conf.d/ && dracut --force --regenerate-all --tmpdir /boot' \
  --truncate /etc/machine-id

qm create 9000 --name ubuntu-2604-cloud --ostype l26 --memory 2048 --cores 2 \
  --cpu x86-64-v3 --scsihw virtio-scsi-single --net0 virtio,bridge=vmbr0 \
  --agent enabled=1 --serial0 socket --vga serial0
qm set 9000 --scsi0 <storage>:0,import-from=$PWD/ubuntu-26.04-server-cloudimg-amd64.img,discard=on
qm set 9000 --ide2 <storage>:cloudinit --boot order=scsi0

# Optional: UEFI firmware with Secure Boot, and a virtual TPM.
qm set 9000 --bios ovmf --machine q35 --efidisk0 <storage>:1,efitype=4m,pre-enrolled-keys=1
qm set 9000 --tpmstate0 <storage>:1,version=v2.0

qm template 9000
```

What the choices are for:

- **The `dracut` line** matters for static addresses. The Ubuntu 26.04 cloud image brings every
  network card up with DHCP in its early-boot image, before cloud-init runs; cloud-init then
  cannot apply the address Proxmox hands it, and the VM sits on a DHCP lease instead of the
  address its preset (or NetBox) gave it. The line switches that early networking off, using a
  config the image itself ships. `--tmpdir /boot` and the `apt-get clean` line before it are
  there because the image's root filesystem has almost no free space to rebuild in. One
  `Module 'dyn-netconf' depends on module 'systemd-networkd'` line in the output is expected.
  An image that does not use dracut (Ubuntu 24.04 and earlier) has no such file; leave the
  line out there. The symptom to recognize: a freshly provisioned VM that never answers on its
  address although Proxmox shows it running.
- **`--cpu x86-64-v3`**, not `host`: a VM with CPU type `host` live-migrates only between nodes
  with identical CPUs, and even then a migration can be refused in the middle of a rolling
  upgrade, when the nodes briefly expose different CPU flags. `x86-64-v3` runs on any CPU from
  about 2013 on (it includes AVX2); use `x86-64-v2-AES` if a node is older than that.
- **`--ide2 <storage>:cloudinit`** is the cloud-init drive. Without it a clone cannot be given an
  address or a key, and Tmuxifier refuses the template.
- **The guest agent** lets PVE ask the running VM for its address, which is how a `dhcp` preset
  finds it. If you leave `--install qemu-guest-agent` out, also leave `--agent enabled=1` off the
  `qm create` line (PVE would otherwise wait on an agent that never answers at every shutdown);
  `static` and `auto-static` presets work without it.
- **UEFI and the TPM** are for later use, typically disk encryption inside the VM whose key the
  TPM releases only to the boot chain it measured. Every clone gets its own EFI variables and
  its own fresh TPM on first start, and both travel with the VM when it migrates. Firmware is
  awkward to change on a VM that already exists, so decide here. The Ubuntu cloud image boots
  under either firmware.
- **To change a template later** without downloading the image again, clone it, change the
  clone and make that the template: `qm clone 9000 9001 --name <name> --full 1`, the `qm set`
  lines you want, `qm template 9001`, `qm destroy 9000`. The template never boots, so the image
  stays as you prepared it. Then re-pick the template in each preset that used it.
- **The vmid and name** (`9000`, `ubuntu-2604-cloud`) are yours to choose. A preset remembers
  both and refuses to clone if that vmid later carries a different name or is no longer a
  template, so rename or replace a template deliberately and then re-pick it in the preset.

The memory, cores and disk size here are only the template's own; each preset sets its own, and a
preset's disk can be larger than the template's but not smaller.

## Proxmox guest lifecycle

Once a box is **linked** to a Proxmox guest — an LXC container or a QEMU VM — Tmuxifier can manage
that guest's power state and retire it. Lifecycle control applies **only to verified linked
guests** — a box with no confirmed Proxmox link stays an ordinary SSH box and exposes none of these
actions.

**Linking is explicit.** A provisioned guest, container or VM, is linked automatically (see
[Proxmox provisioning](#proxmox-provisioning) above); any other box — container or VM — is linked
by hand in **Edit box → Box → Proxmox association** (pick host → node → guest, listed
with a CT/VM label and sorted by VMID; already-linked targets and templates are disabled). Unlinking there never
stops or destroys the guest — it only drops Tmuxifier's record. **Importing boxes never restores
lifecycle authority:** an imported box starts unlinked and must be re-linked deliberately before any
power or deprovision action is offered.

**State comes from a live PVE confirmation.** A guest PVE reports stopped shows a grey **Stopped**
state with its node/VMID instead of a dead terminal; clicking it opens the Proxmox **Guests** tab
focused on that box. A PVE lookup failure never hides an SSH outage — reachability still comes from
SSH, so a genuinely down box still shows red. Guests migrated between nodes are followed
automatically — Tmuxifier updates the stored node on its next status poll — and the same `PVEAuditor`
grant also powers this cluster-wide inventory lookup. **Edit box** does not wait for that poll: its
Proxmox association asks the cluster when the modal opens and every 10 seconds while it stays
open, so it names the node the guest is on now.

**Guests moved to another cluster follow their box.** When Proxmox Datacenter Manager migrates a
guest to a different cluster with *delete source*, the box's link reads **missing** on its old
cluster. On the next status poll Tmuxifier searches every host profile for exactly one guest with
the same kind, the same name and the same `net0` MAC address — a fingerprint it records on the link
from the guest's config on the first poll after the box is linked — and re-links the box to it.
Anything less certain changes nothing: no match, two or more matches, a cluster it cannot read, a
same-name guest still locked mid-migration, another box carrying the same fingerprint, or a link
recorded before this feature and not yet fingerprinted all leave the box **missing** for you to
re-link with **Edit link**. Only the link moves: if the guest's address changed on its new cluster,
fix the box's host with Edit box. A migration that *keeps* the source (`qm remote-migrate`'s
default) leaves the old guest stopped where it was and is not followed.

**Deprovision waits while a missing guest might be alive elsewhere.** Deprovisioning a missing
guest releases its NetBox address and forgets its host key, which would be wrong for a guest that
is still running on another cluster. So for a fingerprinted link, **Deprovision** on a missing box
is refused, with the reason, whenever the guest may still exist: it was found on another cluster
(the next poll re-links it), several guests match, another box carries the same fingerprint, a
cluster cannot be read, or a same-name guest is still locked mid-migration. Plain box removal is
always available.

**Keep the source cluster's host profile until moved boxes have re-linked.** The follow starts only
from a link that reads **missing**, and only a readable source cluster can say its guest is gone.
If the source cluster's host profile is removed, or cannot be read, before the poll that re-links a
moved box, that box's link reads **unknown** instead of missing and never follows — re-link it with
**Edit link**, or re-add the profile with the same endpoint so the link can heal and then follow.

**A VMID that changed kind is never auto-corrected.** VMIDs get reused once a guest is destroyed, so
if the number your box is linked to now belongs to a guest of the *other* kind — a container where
you linked a VM, or vice versa — Tmuxifier shows a **mismatch** state with an explanation instead of
guessing, and the only action offered is **Edit link** to re-point the box. Nothing about the stored
link changes on its own, even the node, until you resolve it by hand.

The same applies when the linked VMID now holds a different guest of the *same* kind: when a linked
guest's name changes, Tmuxifier checks its MAC against the one it recorded and shows **mismatch** if
it differs (a plain rename of the same guest is just picked up).

**Actions** live in the Proxmox hub's **Guests** tab (each row carries a **CT** or **VM** badge, and
the search box filters on it too — type `vm` or `ct` to narrow the list), gated by state: a stopped
guest offers **Start** and **Deprovision**; a running one offers **Shutdown**, **Stop now** (a forceful
immediate stop), **Reboot**, and **Deprovision**; a guest PVE can't find offers **Deprovision** as a
local-only link cleanup, refused while the guest might have moved to another cluster (see above).
Each action runs as a pollable job. A linked guest that has become a template shows a
**TEMPLATE** badge and offers only **Edit link**: every action on a template is refused.

**Shutdown on a VM needs a way to receive it.** Proxmox sends a shutdown request as an ACPI
power-button event; any guest OS running `acpid` or a systemd equivalent handles that with no extra
setup, and the QEMU guest agent (if installed in the guest) gives PVE a second, more reliable path.
A VM with neither — for example one sitting at a boot menu or BIOS prompt with no OS loaded — cannot
act on either signal, so **Shutdown** will run out **Tmuxifier's own** 10-minute job timeout and
fail — Tmuxifier sends PVE no timeout of its own for a plain Shutdown, so PVE's underlying task
keeps waiting even after Tmuxifier gives up on it. A container's Shutdown is on a shorter, PVE-owned
clock: the LXC shutdown API defaults its own timeout to 60 seconds when none is given, so the same
action fails much sooner for a container than for a VM. Use **Stop** for an
immediate power-off, or **Deprovision**, which escalates to a forced stop on its own (see below) once
its grace period passes.

**A paused VM reads as unreachable, not as paused.** Pausing is a VM-only operation — a container
can't be paused — so this is a state the rest of Tmuxifier has no vocabulary for. PVE reports
`paused`, which Tmuxifier folds into `unknown` along with every other state that isn't exactly
`running` or `stopped`; meanwhile the guest's CPU is frozen, so the SSH probe fails and the box
paints red with a connection error. Nothing destructive can follow — an `unknown` guest offers no
lifecycle actions at all — but the reading points at the network when PVE knows the real answer. If
a linked VM goes unreachable for no apparent reason, check whether it is paused in Proxmox before
you debug anything else. Resume it and it returns to normal on the next poll.

**Deprovision** is the destructive path and stays disabled until you type the box's exact label to
confirm. It asks PVE to shut the guest down gracefully, then — this now applies to containers as well
as VMs — hands PVE a 120-second grace period and a force-stop flag on that same request, so PVE
itself escalates to a hard stop if the guest hasn't gone down cleanly by then; there's no window
where Tmuxifier and PVE disagree about whether the guest is still running. Once stopped, Tmuxifier
destroys the guest **and its attached disks/volumes**, **keeps** any independent backup archives,
then removes the local box. The hub's **Activity** tab merges lifecycle and provision jobs
newest-first (history persists to `data/proxmox-lifecycle-jobs.json`).

**Re-address** moves a linked **container or VM** to another NetBox-managed VLAN/IP without
rebuilding it. On a running or stopped guest the Guests tab offers **Re-address**, which reads the
guest's live network from Proxmox (bridge, VLAN tag, address, gateway — Tmuxifier stores none of
these), lists the IPv4 prefixes NetBox knows by VLAN (a VLAN with more than one prefix is shown
but not selectable, the same rule provisioning applies), and previews the next free address
(non-binding). Its button — **Re-address**, or **Restart and re-address** for a running VM — runs a
lifecycle job that, in this order: allocates the next free address from the chosen VLAN's prefix
(skipping the gateway, stamping `description`/`dns_name` the way provisioning does, from the
guest's hostname, which for a VM is its Proxmox name); refuses if another box already sits at that
address; writes the new VLAN tag and address to the guest (what that involves differs by kind,
below); re-points the box at the new address; then releases the old NetBox record — by its stamped
id when the link carries one, and by address whenever an old IPv4 address is known (from a
container's `net0`, a VM's `ipconfig0` or, for a `dhcp` guest, the box's own host), in addition to
the id, so a hand-registered record goes too even when the link never had a stamped one. The job's
own fresh allocation is never swept by that address lookup, even on the anticipated path where
NetBox hands the guest back the address it already had. The `known_hosts` entry for the new address
is always removed — it was just handed out by NetBox as free. The old address's entry is removed
too, but only when that address is an IP literal; an entry for a hostname is never removed by this
job, which cannot prove what that name will resolve to. A container's key does not change, so such
an entry stays valid if DNS is later repointed. A VM's keys normally do change (below), so for a VM
that entry may hold a key the VM no longer has: if you point the box back at that hostname, it is
refused on the changed key, and the ⚷ **Forget host key** action (see [the terminal
guide](terminal.md)), used once you have checked the VM yourself, clears it. The bridge never
changes, and a guest on `dhcp` can be moved onto a managed VLAN but not back.

**A container** has its `tag`, `ip` and `gw` written to `net0` — every other key, including
`hwaddr`, the bridge and any IPv6 settings, is left exactly as it was. A running container is
re-plugged live by Proxmox; open terminals drop and reconnect once SSH answers at the new address.
A stopped one takes the change at its next start. Its SSH host keys do not change.

**A VM** is moved through its cloud-init drive, so it needs one. A VM without a cloud-init drive is
refused: the dialog shows *VM has no cloud-init drive — its address cannot be changed from
Tmuxifier* in place of the current network, and there is nothing to submit. Only the IPv4 `ip` and
`gw` of `ipconfig0` and the `tag` of `net0` change; everything else in both, including the bridge,
the MAC and any `ip6`/`gw6`, stays as it was. A `dhcp` VM becomes static, at the address NetBox
allocated. What the move does depends on the VM's state, and the dialog says which before you
confirm:

- **A running VM is restarted.** Tmuxifier asks Proxmox for a clean shutdown (never a forced stop)
  and waits for it on the same clock as the plain **Shutdown** action, Tmuxifier's own 10-minute
  job timeout (see *Shutdown on a VM needs a way to receive it* above). It then writes the new
  network to the stopped VM, re-points the box, and starts the VM again, so **every tmux session
  and agent on it ends**. On the cluster this was measured on, the whole move took well under a
  minute. Once the VM is running, the job asks its guest agent which addresses the VM's network
  card came up with, for up to 90 seconds, and releases the old NetBox record unless the agent
  names only other addresses (a second address beside the new one does not count against the
  move). If the agent is not enabled in the VM, or does not answer in time, the job goes on, and
  its log says the move could not be confirmed.
- **A stopped VM is not started.** The new network is written and takes effect at its next start;
  the old record is released at once, without confirmation, as for a stopped container. The job
  checks the VM's state once more immediately before writing and stops, with nothing written, if
  the VM is no longer stopped. That check narrows the window but cannot close it: a VM started in
  the instant between the check and the write is written while it runs.

**A VM normally comes back with new SSH host keys.** cloud-init treats a network configuration it
has not had before as a new instance and regenerates the VM's host keys — at the restart for a
running VM, at its next start for a stopped one. Every move to a freshly allocated address is such
a configuration in practice. The exception is a move back to a configuration the VM had before:
cloud-init recognises that earlier instance and keeps the keys it has. Its files, users and
`authorized_keys` are kept either way. Tmuxifier trusts the new
address on first contact, as it does a new box (the job has already forgotten any `known_hosts`
entry for an address NetBox just handed out as free), and forgets the old address's entry once the
old record is released. Other machines that SSH to the VM will warn about a changed host key.

That first contact is safe because of the order of the VM image's own services: the Ubuntu cloud
image this was measured with starts SSH only after cloud-init has regenerated the keys. Tmuxifier
does not enforce that order. An image that starts SSH before cloud-init has run could answer at
the new address with its old key; Tmuxifier then refuses the box on the changed key, which is the
right refusal, and the ⚷ **Forget host key** action (see [the terminal guide](terminal.md)), used
once you have checked the VM yourself, clears it.

The token needs no privilege beyond what the lifecycle actions and VM provisioning already use. A
container's config write needs `VM.Config.Network`; a VM's needs that and `VM.Config.Cloudinit`,
and its shutdown and start need `VM.PowerMgmt`. The address check reads the guest agent
(`VM.GuestAgent.Audit`). These are the documented requirements; as in step 1, they were not each
verified on their own. All of them are part of the grant described in step 1 above.

If the job fails before Proxmox is written, the fresh allocation is released and the guest's
network is unchanged (a running VM's shutdown may still have taken effect: see below). If Proxmox
accepted the change but the box record could not be updated, the job names both addresses in its
error and releases nothing — fix the box host by hand in Edit box (a VM the job shut down is left
stopped, and the error says so: start it from the Guests tab once the box points at the right
address). A job interrupted by a restart between allocation and the Proxmox write releases its
allocation on the next boot; one interrupted later leaves it and says so in its log, since the
server cannot know whether Proxmox wrote the config.

**What a failed VM re-address leaves.** The job's error says where it stopped:

- **The VM's state changed behind the dialog.** The request carries the state the dialog showed.
  If the VM is no longer in it when you confirm, the server refuses with *guest is now `<state>` —
  refresh the Guests tab, then reopen Re-address* and nothing happens: the Guests row keeps the
  state it was drawn with until the tab is refreshed. If it changes after the job has started, the
  job stops with *guest is now `<state>`, not `<state>` — nothing was changed* and releases any
  address it had reserved; that includes a stopped VM found started just before the write.
- **The shutdown fails.** Nothing was written, the new address is released, and the job never
  starts the VM. It reads the VM's state once more, logs it (*last seen state*), and the error
  says what it found. A VM seen stopped (Proxmox's shutdown task can fail on its own timeout while
  the guest powers off afterwards) gets *VM shut down but the job stopped there — nothing was
  written and the VM is now stopped: start it from the Guests tab*; it is at its old address.
  Anything else, a state that could not be read included, gets *VM was not seen to shut down —
  nothing was written; it may still stop, check it in the Guests tab*: the VM may still be
  running, or may stop later, at its old address either way.
- **The config write fails.** When Proxmox answered with a refusal, Tmuxifier reads the VM's
  config back. If its network settings are as they were, nothing landed: the new address is
  released, and a VM the job had shut down is started again at its old address (the error ends
  *the VM was started again at its old address*, or *the VM is stopped: start it from the Guests
  tab* when that start failed). If the settings read back changed or cannot be read, or Proxmox
  never answered the write (a timeout, a dropped connection, or its proxy reporting that it could
  not reach the node), or ran it as a task Tmuxifier never saw finish, the write may have landed:
  nothing is released and nothing is started, and the error ends *the config write may have
  landed: NetBox ip `<id>` (`<new address>`) was kept and the VM is stopped; check its network in
  Proxmox before starting it* (for a VM that was already stopped, *; check its network in
  Proxmox*). The box still points at the old address. Check it in Proxmox first; if the VM turns
  out not to hold the new address, delete that record in NetBox yourself.
- **The VM did not start** (*the new address is written and the box points at `<new>`, but the VM
  did not start: start it from the Guests tab*). The VM did not come up: it is normally stopped,
  with its new network written, so check it in Proxmox. The box already points at the new address.
  The old NetBox record is kept, because nothing confirmed that the VM left it, and the log names
  it (*kept NetBox ip `<id>` (`<address>`): the move was not confirmed*). Start the VM, and once it
  is at the new address release the old record in NetBox by hand.
- **The VM started but answers at another address** (*VM started but answers at `<seen>`, not
  `<new>` — its image did not apply the new cloud-init network config*). The VM is running on the
  new VLAN at the address it reported (the first one, when its agent reported several and none was
  the new one), the box points at the address it was meant to have, and the job released neither
  NetBox record. The usual cause is the early-boot networking described under the `dracut` line of
  [Preparing a VM template](#preparing-a-vm-template). Fix the VM's network, or point the box at
  the address it is using in Edit box, and tidy NetBox by hand.
- **Tmuxifier restarts while a VM is being moved.** A job interrupted at the allocation or at the
  shutdown releases its address at the next boot (an interruption at the shutdown also logs that
  the VM may have been shut down, and that nothing was written). One interrupted at the write, the
  box update or the start leaves its address. Interrupted at the write or the box update, its log
  also says the box may still point at the old address: check the box host against the VM's
  network. A VM that was running and is interrupted at any of those three also logs that it may be
  stopped: start it from the Guests tab once its network is checked. Tmuxifier never powers a
  guest on or off at boot.
