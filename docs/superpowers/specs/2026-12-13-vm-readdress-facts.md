# VM re-address: facts measured on PVE 9

**Date:** 2026-12-13
**Against:** a three-node PVE 9.3 cluster with shared storage, through the app's own API token
and client methods. Two throwaway clones of an Ubuntu 26.04 cloud-image template (guest agent,
cloud-init drive, cloud-init 26.2) were made and destroyed: the first was moved between three
NetBox-allocated addresses on one VLAN (facts 1–7), the second between two VLANs (facts 8–9).
Their NetBox records were released. Names and addresses below are
placeholders.

This is the record the design `2026-12-13-vm-readdress-design.md` builds on. It answers the open
questions of issue #23.

## 1. Writing `ipconfig0` to a running VM

`PUT /nodes/<node>/qemu/<vmid>/config` with `{ ipconfig0: 'ip=192.168.1.51/24,gw=192.168.1.1' }`
on a running VM returned `null` (synchronous, no task id).

- `GET …/config` shows the new `ipconfig0` at once. `GET …/pending` shows nothing pending.
- The guest is unaffected: the agent still reports the old address, the cloud-init drive the
  guest sees still carries the old `network-config` and the old `instance-id`.

## 2. A reboot from inside the guest does not apply it

`systemctl reboot` in the guest: the VM came back on the **old** address, same `instance-id`,
same drive content. PVE regenerates the cloud-init drive only when PVE itself starts the VM.

## 3. A reboot through PVE applies it

`POST …/status/reboot`: the task finished in 3 s and the guest agent reported the **new**
address 15–16 s after the request. The drive carried a new `network-config` and a new
`instance-id`; the guest's netplan file was rewritten with the new address and gateway.

## 4. A stopped VM takes it at its next start

Shutdown, config write, `POST …/status/start`: the agent reported the written address 13 s after
the request.

## 5. A new address is a new cloud-init instance: SSH host keys are regenerated

PVE derives `instance-id` from the generated configuration, so a changed `ipconfig0` changes it.
cloud-init then treats the boot as a first boot of a new instance and re-runs its once-per-instance
modules. Observed across the change in fact 3:

| | before | after |
|---|---|---|
| SSH host keys (`ssh_host_*_key`) | key A | **key B (regenerated)** |
| `/etc/machine-id` | unchanged | unchanged |
| files in `/root`, a user added by hand | kept | kept |
| a key appended by hand to `/root/.ssh/authorized_keys` | kept | kept |
| a line added by hand to `/etc/hosts` | — | gone (the image sets `manage_etc_hosts: true`, which rewrites the file on **every** boot; not caused by the re-address) |

Moving back to an address the VM had before (fact 4 wrote the first address again) produced the
first `instance-id` again; cloud-init found that instance's records and did **not** regenerate
keys. Key regeneration therefore happens on a move to a configuration the guest has not had
before, which is every NetBox-allocated move in practice.

## 6. `ssh_deletekeys: false` in the guest keeps the keys

With `/etc/cloud/cloud.cfg.d/99-keep-hostkeys.cfg` containing `ssh_deletekeys: false`, a move to a
third, never-used address (new `instance-id`) kept the host key. Recorded as an option the design
does not take.

## 7. The guest agent can read the host key

`GET …/agent/file-read?file=/etc/ssh/ssh_host_ed25519_key.pub` returned the public key with the
app's existing token. Recorded as an option the design does not take.

## 8. A cross-VLAN move by shut down, write, start

A second throwaway clone, running on VLAN 10, was moved to VLAN 20 the way the design does it:
`POST …/status/shutdown` (stopped 7 s after the request), one
`PUT …/config` with `{ net0: 'virtio=<mac>,bridge=vmbr0,tag=20', ipconfig0: 'ip=192.168.20.50/24,gw=192.168.20.1' }`
(returned `null`; both keys read back at once), `POST …/status/start`. The guest agent reported
the new address 12.8 s after the start request, about 21 s after the shutdown request. The guest
answered SSH at the new address on the new VLAN; `net0` kept its MAC and bridge.

## 9. The new host key exists before sshd can answer

The design trusts the first SSH connection to the new address, so the new key has to be the first
one served. On the image's units:

- `cloud-init-network.service` (the stage that runs cloud-init's `ssh` module) is ordered
  `Before=sshd-keygen.service ssh.service sysinit.target`.
- `ssh.service` is `After=cloud-init-network.service`, and it is socket-activated: `ssh.socket` is
  `After=sysinit.target`, so even the listening socket opens only after that stage has finished.

And as observed on the boot of fact 8 (guest journal and `cloud-init.log`, one clock), with a
client polling the new address for its host key every 0.2 s from before the start request:

| time (s past the minute) | event |
|---|---|
| 39.421 | cloud-init network stage starts |
| 39.556–39.607 | the `ssh` module runs `ssh-keygen` for rsa, ecdsa, ed25519 (key file written at 39.607) |
| 39.613 | network stage finished |
| 39.630 | `ssh.socket` listening |
| 39.752 | sshd listening |
| 39.925 | the polling client's first connection reaches sshd |
| 40.094 | the guest agent's first answer with the new address reaches the API caller |

The key read from the guest afterwards differed from the one before the move, and the earliest
moment anything could connect was after it had been written. So on this image sshd cannot answer
on the new instance with the old key, and the guest agent's "new address" answer (which the job
waits for before going on) arrives after sshd is already serving the new key.

This is a property of the distribution's unit ordering, measured on Ubuntu 26.04 with cloud-init
26.2. An image that starts sshd before cloud-init's network stage would not have it.

## Not measured

- A VLAN **tag** change on a running VM (the probe stayed on one VLAN). The design avoids the
  question: it shuts a running VM down before writing, so every write lands on a stopped VM.
- A VM whose image does not apply cloud-init network config on a later boot. The design treats
  that as a guest that "still answers at the old address" after the restart.
- A `dhcp` VM (issue #28: never run live at all).
