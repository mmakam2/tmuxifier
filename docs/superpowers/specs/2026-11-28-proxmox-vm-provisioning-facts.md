# Proxmox VM provisioning — facts confirmed on PVE 9

**Date:** 2026-11-28
**Against:** a three-node PVE 9.3 cluster with shared (Ceph RBD) storage, through the app's own
API token and the client methods of Task 2. Template: an Ubuntu 26.04 cloud image with the guest
agent, a cloud-init drive, CPU type `x86-64-v3`, disk on the shared storage. Two throwaway
clones were made and destroyed; their NetBox addresses were released. Names and addresses below
are placeholders.

This is the record the plan's Task 3 asks for: what the design assumed
(`2026-11-28-proxmox-vm-provisioning-design.md`, "Facts to confirm"), what was observed, and
what it changes.

## 1. Clone with `target` and no `storage`

**Expected:** accepted when the template's disks are on shared storage.
**Observed:** `POST /nodes/pve-a/qemu/9000/clone` with `{ newid, name, full: 1, target: 'pve-b' }`
returned a task id and succeeded. The clone's disk and its cloud-init drive both landed on the
same shared storage, and `net0` carried a fresh MAC. The clone's cloud-init line reads
`<storage>:vm-<id>-cloudinit,media=cdrom,size=4M`; the template's has no `size=`.
**Changes:** nothing.

**With `storage` set** (checked later the same day, after the whole-branch review asked):

- Same node, `storage` = a node-local storage: accepted. The disk, the cloud-init drive, the EFI
  variables and the TPM state all land on that storage.
- `target` = another node together with `storage` = a node-local storage: refused by PVE at
  once, nothing created: `500 can't clone to non-shared storage '<storage>'`.

**Changes:** the preset form gains a note for that second combination, which refuses Save,
because such a preset could never provision. (A template whose own disks are on node-local
storage was not exercised: no such template exists.)

## 2. `sshkeys` encoding

**Expected:** the value must itself be URL-encoded inside the form body.
**Observed:** passing `sshkeys: encodeURIComponent(key)` to the client (which form-encodes it
once more) is accepted; the config reads back as `ssh-ed25519%20AAAA…` and decodes to the key.
**Changes:** nothing; `buildQemuConfigParams` uses `encodeURIComponent` as planned.

## 3. Sync or task

**Observed:** `PUT …/config` on a stopped VM returns `null` (synchronous).
`PUT …/resize` returns a `UPID:` string, and the task must be polled.
**Changes:** nothing; the plan already polls whichever returns a `UPID:` string.

## 4. Root key login with `ciuser=root`

**Observed:** PVE's generated user-data is

```yaml
#cloud-config
hostname: <name>
manage_etc_hosts: true
fqdn: <name>
user: root
disable_root: False
ssh_authorized_keys:
  - ssh-ed25519 …
chpasswd:
  expire: False
```

and `ssh root@<address> id -u` prints `0`. With `ciupgrade: 0` there is no `package_upgrade`
line. The root filesystem grew to the resized disk on first boot.
**Changes:** nothing. cloud-init reports `degraded done` because PVE writes the deprecated
`user:` key; that is PVE's, and harmless.

## 5. Guest agent interface list

**Observed:** `GET …/agent/network-get-interfaces` returns

```json
{ "result": [
  { "name": "lo", "hardware-address": "00:00:00:00:00:00",
    "ip-addresses": [ { "ip-address": "127.0.0.1", "ip-address-type": "ipv4", "prefix": 8 },
                      { "ip-address": "::1", "ip-address-type": "ipv6", "prefix": 128 } ] },
  { "name": "eth0", "hardware-address": "bc:24:11:aa:bb:cc",
    "ip-addresses": [ { "ip-address": "192.168.1.29", "ip-address-type": "ipv4", "prefix": 24 },
                      { "ip-address": "fe80::1", "ip-address-type": "ipv6", "prefix": 64 } ] } ] }
```

The hardware address is lower case; `net0` writes it upper case.
**Changes:** nothing; this is the plan's fixture shape, and `agentIpv4ForMac` normalizes case.

## 6. Token privileges

**Observed:** the token the app already uses (a VM-admin role plus auditor, and the datastore
privileges container provisioning needs) was enough for clone, config, resize, start, the agent
read, stop and destroy. No 403 was seen.
**Changes:** the guide lists the privileges a custom role needs; no operator action for a token
set up as the guide already describes.

## 7. Setup's package install on first boot

**Observed:** root SSH answered within 12 seconds of the start task finishing, and cloud-init
was already `done`. `apt-get update && apt-get install -y tmux`, run at once, both exited 0; no
process held an apt or dpkg lock.
**Changes:** no `cloud-init status --wait` step is added to the setup job (Task 7 step 3:
"otherwise add nothing"). The 3-minute wait budget stays as a ceiling for slower storage.

## New: Ubuntu 26.04 ignores a static cloud-init address unless the template is prepared

**Not in the design. Found on the first clone.**

The Ubuntu 26.04 cloud image builds its early-boot image with dracut, and that image runs
`systemd-networkd` with a catch-all `zzzz-dracut-default.network` (`DHCP=yes` on every
non-loopback link). So the NIC is already up, under its predictable name (`ens18`), with a DHCP
lease, before cloud-init's local stage runs. PVE's network config (version 1) names the
interface `eth0` by MAC; cloud-init renders a netplan file with `set-name: eth0`, fails to rename
a link that is up (`[busy] Error renaming … from ens18 to eth0`), and the rendered config, which
matches `Name=eth0`, never applies. The VM keeps the DHCP lease. On a VLAN with DHCP it is
reachable at the wrong address; the address NetBox assigned never answers ("No route to host").

**Fix, in the template** (proven: a first boot of a clone of the rebuilt template came up as
`eth0` on its static address): copy the image's own
`/usr/lib/dracut/dracut.conf.d/no-network/10-no-network.conf` into `/etc/dracut.conf.d/` and
rebuild the early-boot image. Inside `virt-customize` the rebuild needs room the image's root
filesystem does not have: clear the apt lists first and build with `--tmpdir /boot`.

**Changes:**

- The template recipe in `docs/proxmox.md` carries the fix and names the symptom (done with this
  document).
- A `dhcp` preset is unaffected (the early-boot DHCP lease is the address the agent reports).
- Nothing in Tmuxifier can repair a template. Whether the provision job should *report* the
  mismatch (ask the guest agent what address the VM took, and say so in the job log when it is
  not the one assigned) is a question for the operator; it is not in the design.

## A template with UEFI, Secure Boot and a TPM

The operator asked for a virtual TPM in the template (disk encryption itself is a later design).
The template was changed to `bios: ovmf`, `machine: q35`, an `efidisk0` with pre-enrolled keys and
a `tpmstate0` (v2.0), by cloning it, changing the clone and converting that to the template.

**Observed** on a first boot of a clone of it: `/sys/firmware/efi` exists, Secure Boot is
enabled, `/dev/tpm0` is a TPM 2.0, the static address applied, root SSH answered about 20
seconds after start, and the setup install succeeded. The clone's config has

```
efidisk0:  <storage>:vm-<id>-disk-0,efitype=4m,ms-cert=2023k,pre-enrolled-keys=1,size=1M
scsi0:     <storage>:vm-<id>-disk-1,discard=on,size=3584M
tpmstate0: <storage>:vm-<id>-disk-2,size=4M,version=v2.0
boot:      order=scsi0
```

**Changes:** none in code, and two things the code must keep true:

- The boot disk is found by its **key** through `boot: order=…` (`scsi0`), never by volume
  name: on a UEFI VM `…-disk-0` is the EFI variables, not the system disk.
- `efidisk0` and `tpmstate0` are not disks to `qemuBootDisk` (their keys are outside its
  `scsi|virtio|sata|ide` rule), so neither can be picked for a resize.

Clone, resize and destroy (with purge) carried both volumes along with no extra call.

## Also observed

- `GET /cluster/nextid` returns a string; the client's `qemu` methods refuse a non-integer vmid,
  so callers convert it (`Number(await client.nextId())`, as the container path already does).
- A full clone of a 3.5 GiB template on shared storage took a few seconds.
- All nodes of the cluster used had identical CPUs. The template uses `x86-64-v3` rather than
  `host` so a migration is not refused mid-way through a rolling upgrade; the guide says why.
