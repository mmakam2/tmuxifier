# Add to HA on the VM preset: facts measured on PVE 9

**Date:** 2026-12-15
**Against:** a three-node PVE 9.3 cluster with shared storage, datacenter options
`ha: shutdown_policy=migrate` and `crs: ha=static, ha-rebalance-on-start=1`, through the live app
running the candidate build and its own API token. One throwaway VM was provisioned from a VM
preset with **Add to HA** ticked (a full clone of an Ubuntu 26.04 cloud-image template, NetBox
auto-static address), shut down, started, re-addressed across VLANs while running and
deprovisioned. The operator made the preset and pressed Provision, Re-address and Deprovision in
the browser; Shutdown and Start were asked through the MCP server. The cluster was read beside
the app with read-only calls (`/cluster/ha/resources/<sid>`, `/cluster/ha/status/current`,
`/cluster/resources`, each node's task list). Names, ids and addresses below are placeholders.

This answers the five points under "To measure during the build" in
`2026-12-14-vm-preset-ha-design.md`. Nothing measured contradicts the design. One statement in the
design and the plan was wrong and is corrected in fact 7.

## 1. The add, and a running VM stays where it is

The preset names node `pve-b`; the template is on `pve-a`. The job's markers, in order:

```
# allocated 192.168.1.50/24 from 192.168.1.0/24 (gw 192.168.1.1, NetBox ip 41)
# clone UPID:pve-a:…:qmclone:9000:…
# resize UPID:pve-b:…:resize:131:…
# start UPID:pve-b:…:qmstart:131:…
# added to HA as vm:131 (started)
```

- `POST /cluster/ha/resources` with `sid`, `state` and `comment` returned without error. The job
  record reads `ha: true, haAdded: true, haFailed: false`, status `done`.
- `GET /cluster/ha/resources/vm:131` then gives `state: started`, `comment: dev-01` (the
  hostname), `type: vm`, and nothing else the app sent.
- `GET /cluster/ha/status/current` gives the service row `vm:131 (pve-b, started)` with
  `request_state: started`, `crm_state: started`, and the cluster's own defaults
  `max_restart: 1`, `max_relocate: 1`, `failback: 1`, `auto-rebalance: 1`.
- The VM stayed on `pve-b`. Its task list holds only the app's own `resize` and `qmstart`: adding
  a running VM as `started` produced no HA start and no migration.
- The whole job, clone included, took 28 s.

## 2. Shutdown is an HA stop, and HA leaves the VM stopped

`POST …/status/shutdown` on the HA-managed VM is answered with a task of type **`hastop`**, not
`qmshutdown`. It ends within the second; its log is `Requesting HA stop for VM 131`.

- The HA resource's `state` becomes `stopped` (`request_state: stopped`).
- 11 s after the request the node's HA manager runs the real `qmshutdown`, as `root@pam`; it took
  2 s.
- The lifecycle job did not stop at the task: it finished 23 s after the request, once the
  cluster reported the VM stopped.
- The service row then reads `vm:131 (pve-b, stopped)`, and it stayed so for the half minute until
  a start was asked.

## 3. Start is an HA start; the VM came back on the same node

`POST …/status/start` is answered with a task of type **`hastart`** (`Requesting HA start for VM
131`, 1 s).

- The resource's `state` returns to `started`; the service row reads `starting`, then `started`.
- 11 s after the request the HA manager runs `qmstart` as `root@pam` (1 s).
- With `ha-rebalance-on-start=1` the VM started on `pve-b` again, the node it was on. One run:
  this does not show that rebalance-on-start never moves a VM the app starts.
- The lifecycle job finished 21 s after the request, when the cluster reported the VM running.
  The inventory showed the VM running on `pve-b`.

## 4. Re-address of a running HA-managed VM

A move from VLAN 10 (`192.168.1.50/24`) to VLAN 20 (`192.168.2.50/24`), new address from NetBox.
The job's markers:

```
# before: virtio=…,bridge=vmbr0,tag=10 | ip=192.168.1.50/24,gw=192.168.1.1
# allocated 192.168.2.50/24 from 192.168.2.0/24 (gw 192.168.2.1, NetBox ip 42)
# shutdown UPID:pve-b:…:hastop:131:…
# applied: virtio=…,bridge=vmbr0,tag=20 | ip=192.168.2.50/24,gw=192.168.2.1
# box dev-01 now 192.168.2.50
# start UPID:pve-b:…:hastart:131:…
# guest agent confirms 192.168.2.50
# released NetBox ip 41
```

- Shutdown and start ran as in facts 2 and 3: `hastop`, the HA manager's `qmshutdown` 19 s after
  the request, `hastart`, the HA manager's `qmstart` 10 s after that.
- The app asked for the start as soon as the VM read stopped, while the service row's
  `crm_state` still read `request_stop`. HA took the start; nothing was refused.
- The VM came back on `pve-b`, so the guest agent was read on the job's node and confirmed the
  new address. The risk the design named (a start on another node, an agent read with no answer)
  did not arise in this run and is still not measured.
- Afterwards the resource reads `state: started`, same comment. The job took 50 s.

## 5. Deprovision removes the HA resource

Deprovision of the running VM: `hastop`, the HA manager's `qmshutdown` 16 s after the request,
then the app's `qmdestroy` (which the app sends with `purge`). The destroy task's log ends:

```
purging VM 131 from related configurations..
NOTE: removed VM 131 from HA resource configuration.
TASK OK
```

- `GET /cluster/ha/resources/vm:131` then answers `500 no such resource 'vm:131'`, and the
  service row is gone from the HA status.
- The job logged `# released NetBox ip 42` and the box was removed. It took 29 s.

## 6. What the privilege read returns

`GET /access/permissions?path=/` for the app's token answers one object keyed by path,
`{ "/": { "<Privilege>": 1, … } }`. The token used here holds a broad role on `/`, `Sys.Console`
among it, each with the value `1`. The provision was let through.

## 7. Correction: `0` is not "absent"

The design (under the privilege check) and the plan (Review Focus 1) say a privilege listed as
`"Sys.Console": 0` is absent. That is wrong. The value is PVE's propagate flag: `0` is a privilege
held on that path without Propagate, and PVE's own check asks only whether the key is defined. The
final review read this from PVE's source; the code accepts `0`, `1`, `false` and `true`
(`tokenHasRootPrivilege`). It is not measured: no token here held a grant without Propagate.

## 8. The MCP preset line

A newly started MCP server lists the preset with a trailing ` ha`. A preset stored before the
update has no `ha` key and lists without it. An MCP server process that was already running when
the app was updated keeps the old wording until it is started again (it loads its formatter once).

## Not measured

- A node failure (fence, restart on another node) and a planned node shutdown (live migration by
  the shutdown policy). Both are Proxmox's behaviour and were not provoked.
- The minimal grant: a token holding only the guide's two roles plus a `Sys.Console`-only role on
  `/`, with or without Propagate. Whether that privilege is necessary and sufficient for the add
  is still read from PVE's documentation and source.
- Every failure path: a token refused at Provision, an add that Proxmox refuses (`haFailed`), a
  job interrupted around the add. They are covered over a fake cluster only.
- A preset that does not start its VM (the add with `state: stopped`).
- A start that HA places on another node, and what a re-address then reads from the guest agent.
- Reboot and Stop from the Guests tab on an HA-managed VM.
- The form against a real cluster's storage list: the operator made the preset in the form on
  shared storage; the refusing note for node-local storage was seen only against the fake cluster
  of the browser spec.
