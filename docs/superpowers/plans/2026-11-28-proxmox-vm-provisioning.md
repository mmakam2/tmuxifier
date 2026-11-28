# Proxmox VM Provisioning Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Proxmox preset can describe a VM; provisioning from it clones an operator-prepared template VM, configures it through cloud-init, links it as a `qemu` box and runs the usual setup job.

**Architecture:** The preset gains a `kind`; `createProvision` branches on it. The VM path adds request-time template checks and a `configure` phase between `create` (now a clone) and `start`. Everything PVE-syntax-shaped is a pure, tested helper in `proxmoxParams.js`; the API client gains four thin `qemu` methods; the web form is a pure view module under a DOM half.

**Tech Stack:** Node ESM (plain `.js` server), Fastify, TypeScript + Vite web client, vitest (`environment: 'node'`), Playwright e2e, dependency-free MCP server.

**Spec:** `docs/superpowers/specs/2026-11-28-proxmox-vm-provisioning-design.md` — read it first; this plan argues from it.

## Global Constraints

- Container provisioning behaves exactly as today. A stored preset with no `kind` is a container preset; stored container records gain no new key.
- Every check that can run before PVE creates anything runs in `createProvision`, before a job exists, and its error ends `— nothing was provisioned`.
- `kind` and vmid are re-validated immediately before they become a URL path segment, even when the caller already checked (closed allowlists rule).
- Everything read from PVE (resource rows, guest config, agent output) is untrusted: allowlist it, drop what fails, never rewrite it.
- Never destroy a guest the job could not finish building. A failed job releases its NetBox reservation and names the vmid and node in its log.
- No secret (API token, keys, root password) is logged, returned to the browser or written into a test, doc or commit.
- The repo is public: placeholders only (`pve-a`, `cluster-a`, `example.com`, `192.168.1.x`). Never the operator's cluster, node, storage or host names — including in the facts document of Task 3.
- TDD with real code, no mocks: dependencies are injected fakes of the factory arguments, as the existing tests do.
- Do not run `npm run build` in the main checkout (it blanks the live app). Work in a worktree; `npm run typecheck` and `npx vitest run <file>` are the safe checks.
- Tests and subagents never touch the default tmux server.
- Conventional-commit messages, ending with the session's attribution line.
- Files with real names or secrets stay in the session scratchpad and are never committed.

## Review Focus

Failure modes the spec implies; each is pinned by a test in the task named.

1. **The template was moved to another node after the preset was saved** → the clone is issued on the template's *current* node, and the job's node is the preset's target, else that current node. (Task 6)
2. **The template's `boot:` order lists a CD-ROM, the cloud-init drive or a NIC before the disk, or the size is in `M`/`T`** → the boot disk is the first real disk; size converts to GiB. (Task 4)
3. **The guest agent reports loopback, link-local, IPv6-only or a second NIC first** → the address is the first usable IPv4 of the interface whose MAC is the clone's `net0` MAC, else none. (Task 4)
4. **The clone's `net0` already has a `tag`, has none, or carries `firewall=1`/`mtu=`** → only `bridge` and `tag` change; every other pair keeps its place and the MAC is untouched. (Task 4)
5. **The server restarts while a VM job is in `configure`** → the job reloads `interrupted`, and its NetBox reservation is released because no box was linked. (Task 6)

---

## File Structure

| File | Change | Responsibility |
|---|---|---|
| `docs/proxmox.md` | modify | template recipe (Task 1), VM presets guide (Task 13) |
| `src/server/proxmoxApi.js` | modify | four `qemu` client methods |
| `docs/superpowers/specs/2026-11-28-proxmox-vm-provisioning-facts.md` | create | what the live checks found (placeholders only) |
| `src/server/proxmoxParams.js` | modify | pure VM helpers |
| `src/server/proxmoxValidate.js` | modify | per-kind preset validation, `isGuestName` |
| `src/server/proxmoxStore.js` | modify | per-kind normalization, kind-change refusal, read-side `kind` |
| `src/server/proxmoxProvision.js` | modify | request-time template checks, VM job path |
| `src/server/setupManager.js` | modify | optional SSH wait deadline |
| `src/server/server.js` | modify | `images` storage group, two `vm-templates` reads |
| `src/web/proxmox.ts` | modify | preset union type, template types, two fetchers |
| `src/web/proxmoxPresetView.ts` | create | pure: notes, VM spec, kind tag |
| `src/web/presetSummary.ts` | modify | VM summary line |
| `src/web/proxmoxPresets.ts`, `src/web/proxmoxUi.ts`, `src/web/style.css` | modify | form type switch, notes, list tag, Provision tab wording |
| `src/mcp/shape.js`, `src/mcp/tools.js` | modify | preset lines and tool description |
| `test/helpers/fakePve.js` | modify | a routed fake PVE with template VMs |
| `test/e2e/proxmoxVmPreset.spec.ts` | create | the browser walk |
| `docs/mcp.md`, `README.md`, `CLAUDE.md`, `AGENTS.md` | modify | living docs |

---

### Task 1: Template recipe, then stop for the operator

**Files:**
- Modify: `docs/proxmox.md` (new section `### Preparing a VM template`, placed directly before `## Proxmox guest lifecycle`)
- Add to the branch: the spec and this plan (they are untracked in the main checkout; copy them into the worktree)

**Interfaces:**
- Produces: a template VM on the operator's shared-storage cluster. The operator reports its **vmid, name, and the VLAN the probe VM of Task 3 may sit on**.

- [ ] **Step 1: Write the recipe section.** It must contain, in this order: what a template is for (one paragraph: VM presets clone it; it needs a cloud-init drive); the commands below with `<storage>` explained as "a storage every node can reach, if you have one, so the template can be cloned onto any node and its VMs live-migrate without copying the disk"; the optional guest-agent step and what omitting it costs (no `dhcp` address discovery; leave `--agent` off the `qm create` line); the note that each cluster needs its own template.

```sh
# On one PVE node, as root. Check the image URL for the release you want.
wget https://cloud-images.ubuntu.com/releases/26.04/release/ubuntu-26.04-server-cloudimg-amd64.img

# Optional but recommended: bake in the guest agent (apt install libguestfs-tools first).
# --truncate matters: clones sharing a machine-id get the same DHCP lease.
virt-customize -a ubuntu-26.04-server-cloudimg-amd64.img \
  --install qemu-guest-agent --truncate /etc/machine-id

qm create 9000 --name ubuntu-2604-cloud --ostype l26 --memory 2048 --cores 2 \
  --cpu x86-64-v2-AES --scsihw virtio-scsi-single --net0 virtio,bridge=vmbr0 \
  --agent enabled=1 --serial0 socket --vga serial0
qm set 9000 --scsi0 <storage>:0,import-from=$PWD/ubuntu-26.04-server-cloudimg-amd64.img,discard=on
qm set 9000 --ide2 <storage>:cloudinit --boot order=scsi0
qm template 9000
```

- [ ] **Step 2: Commit** the spec, the plan and the recipe: `docs(proxmox): VM provisioning design, plan and template recipe`.
- [ ] **Step 3: STOP.** Give the operator the recipe text and ask for the template's vmid and name and the probe VLAN. Task 2 may proceed while waiting; nothing after Task 2 starts until Task 3 is written down.

---

### Task 2: API client — the four `qemu` methods

**Files:**
- Modify: `src/server/proxmoxApi.js`
- Test: `test/proxmoxApi.test.js`

**Interfaces:**
- Produces (all `async`, on the object `createProxmoxClient` returns):
  - `cloneQemu(node, vmid, params)` → `POST /nodes/{node}/qemu/{vmid}/clone`, returns the UPID
  - `setQemuConfig(node, vmid, params)` → `PUT /nodes/{node}/qemu/{vmid}/config`
  - `resizeQemuDisk(node, vmid, { disk, size })` → `PUT /nodes/{node}/qemu/{vmid}/resize`
  - `qemuAgentInterfaces(node, vmid)` → `GET /nodes/{node}/qemu/{vmid}/agent/network-get-interfaces`
- Each rejects (never throws synchronously) unless `vmid` is an integer 100..999999999; `resizeQemuDisk` also unless `disk` matches `/^(scsi|virtio|sata|ide)\d{1,2}$/` and `size` matches `/^\d{1,5}G$/`.

- [ ] **Step 1: Write the failing tests** (use the file's existing injected `request` fake to capture `{ url, method, body }`):

```js
test('cloneQemu posts the clone to the template node', async () => {
  const c = client(); // the file's helper around createProxmoxClient({ host, request, connect })
  await c.cloneQemu('pve-a', 9000, { newid: 131, name: 'dev-01', full: 1, target: 'pve-b' });
  expect(last.method).toBe('POST');
  expect(last.url).toMatch(/\/nodes\/pve-a\/qemu\/9000\/clone$/);
  expect(new URLSearchParams(last.body).get('target')).toBe('pve-b');
});
test('setQemuConfig is a PUT with a form body', async () => {
  await client().setQemuConfig('pve-a', 131, { cores: 2, ciupgrade: 0 });
  expect(last.method).toBe('PUT');
  expect(last.url).toMatch(/\/nodes\/pve-a\/qemu\/131\/config$/);
  expect(new URLSearchParams(last.body).get('ciupgrade')).toBe('0');
});
test('qemu methods reject a vmid or disk that is not what PVE names', async () => {
  const c = client();
  await expect(c.cloneQemu('pve-a', '9000/../x', {})).rejects.toThrow(/vmid/);
  await expect(c.resizeQemuDisk('pve-a', 131, { disk: 'scsi0,x', size: '20G' })).rejects.toThrow(/disk/);
  await expect(c.resizeQemuDisk('pve-a', 131, { disk: 'scsi0', size: '+20G' })).rejects.toThrow(/size/);
  expect(calls).toHaveLength(0);
});
test('qemuAgentInterfaces reads the agent endpoint', async () => {
  await client().qemuAgentInterfaces('pve-a', 131);
  expect(last.url).toMatch(/\/nodes\/pve-a\/qemu\/131\/agent\/network-get-interfaces$/);
});
```

- [ ] **Step 2: Run** `npx vitest run test/proxmoxApi.test.js` — expect FAIL (`cloneQemu is not a function`).
- [ ] **Step 3: Implement** the four methods beside `setLxcConfig`, with a shared `vmidSeg(vmid)` guard. Leave `createLxc`, `lxcInterfaces`, `setLxcConfig` untouched.
- [ ] **Step 4: Run** the same command — expect PASS.
- [ ] **Step 5: Commit** `feat(proxmox): qemu clone, config, resize and agent client methods`.

---

### Task 3: Live fact check on a real PVE 9 (session lead only — do not delegate)

**Needs:** the operator's answer from Task 1. **Authority (from the spec):** reads, plus cloning that template into **one** throwaway VM, configuring, booting, logging in and destroying it. Nothing else is created; nothing else is deleted.

**Files:**
- Create (scratchpad, never committed): `pve-probe.mjs`, importing `loadConfig`, `createSecretBox`, `createProxmoxStore`, `createProxmoxClient` (the worktree's, with Task 2's methods), `createNetboxStore`, `createNetboxClient`
- Create: `docs/superpowers/specs/2026-11-28-proxmox-vm-provisioning-facts.md`

- [ ] **Step 1: Write the probe** as separate subcommands so each result is read before the next runs: `read`, `clone`, `configure`, `resize`, `start`, `agent`, `destroy`. Rules the script enforces itself:
  - the probe vmid comes from `nextId()` and is written to a state file beside the script the moment it is obtained; the clone's name is `tmx-probe-<vmid>`;
  - `destroy` refuses unless the cluster row for the state file's vmid is `type: 'qemu'`, not a template, and named exactly `tmx-probe-<vmid>`; it stops the VM, calls `destroyGuest('qemu', node, vmid)`, then releases the NetBox address it allocated;
  - it prints no token, key or password.
- [ ] **Step 2: Run it and record each fact.**

| Fact (spec numbering) | How | Record |
|---|---|---|
| 1 | `clone` with `target` = a different node and `storage` unset; read the clone's config | accepted? where the cloud-init drive landed |
| 2 | `configure` with `sshkeys: encodeURIComponent(key)`; read config back and decode | does it decode to the key; if not, which encoding does |
| 3 | return values of `setQemuConfig` and `resizeQemuDisk` (+1 GiB) | `null` or a `UPID:` string each |
| 4 | after `start`: `ssh -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null root@<ip> id -u` with the host's default key | prints `0`? seconds from start until it first succeeds |
| 5 | `agent` (only if the template has the agent) | the JSON shape, one sample with addresses replaced by `192.168.1.x` |
| 6 | every call above | did the existing token suffice; text of any 403 |
| 7 | on the first successful ssh: `apt-get update && apt-get install -y tmux` | succeeded, or the lock error |

  The address for the probe VM is allocated through the repo's NetBox client on the VLAN the operator named (`findPrefixByVlan` → `allocateIp`), exactly as `allocate-ip` does.
- [ ] **Step 3: Destroy the probe VM** and confirm: its vmid is absent from `clusterResources()` and its NetBox record is gone.
- [ ] **Step 4: Write the facts document** — one heading per fact: what was expected, what was observed, what it changes in Tasks 4–7 (or "no change"). Placeholders only.
- [ ] **Step 5: Decide.** Fact 4 false → **STOP and take it to the operator** (spec). A 403 → STOP: the operator extends the token's role. Any other difference is applied in the task the facts document names; update that task's test values before starting it.
- [ ] **Step 6: Commit** `docs(proxmox): VM provisioning facts confirmed on PVE 9`.

---

### Task 4: Pure VM helpers

**Files:**
- Modify: `src/server/proxmoxParams.js`, `src/server/proxmoxValidate.js`
- Test: `test/proxmoxParams.test.js`

**Interfaces:**
- Consumes: `parseNet0`, `net0Field`, `normalizeMac`, `macOfNet0`, `isCidr`, `isIp` (existing).
- Produces, in `proxmoxValidate.js`: `isGuestName(s) → boolean` (the `GUEST_NAME_RE` rule moves here; `cleanGuestName` in `proxmoxParams.js` now calls it — no import cycle).
- Produces, in `proxmoxParams.js`:
  - `qemuBootDisk(config) → { key, storage, sizeGiB } | null`
  - `qemuHasCloudInit(config) → boolean`
  - `qemuCpuType(config) → string | null` (first token of `cpu`, `cputype=` stripped, must match `/^[A-Za-z0-9_.+-]{1,64}$/`)
  - `qemuAgentEnabled(config) → boolean` (`agent` is `1`, starts with `1,`, or contains `enabled=1`)
  - `rewriteQemuNet0(pairs, { bridge, vlan }) → string`
  - `buildIpconfig0({ ipMode, ip, gateway }) → string` (throws on a non-CIDR `ip` or non-IP `gateway`)
  - `parseIpconfig0(str) → { dhcp: boolean, ip: string | null, gateway: string | null }` (never throws)
  - `buildQemuCloneParams(preset, { vmid, hostname, templateNode }) → object`
  - `buildQemuConfigParams(preset, { net0, ip, gateway, publicKeys, password }) → object`
  - `agentIpv4ForMac(agentData, mac) → string | null`

- [ ] **Step 1: Write the failing tests.**

```js
const TPL = { boot: 'order=ide2;scsi0;net0', ide2: 'ceph:vm-9000-cloudinit,media=cdrom',
  scsi0: 'ceph:base-9000-disk-0,discard=on,size=3584M', net0: 'virtio=BC:24:11:AA:BB:CC,bridge=vmbr0,firewall=1',
  cpu: 'cputype=host,flags=+aes', agent: 'enabled=1,fstrim_cloned_disks=1' };

test('qemuBootDisk skips the cloud-init drive, CD-ROMs and NICs, and converts the size', () => {
  expect(qemuBootDisk(TPL)).toEqual({ key: 'scsi0', storage: 'ceph', sizeGiB: 3.5 });
  expect(qemuBootDisk({ bootdisk: 'virtio0', virtio0: 'local-lvm:vm-1-disk-0,size=1T' })).toEqual({ key: 'virtio0', storage: 'local-lvm', sizeGiB: 1024 });
  expect(qemuBootDisk({ boot: 'order=ide2', ide2: 'ISOs:iso/x.iso,media=cdrom' })).toBeNull();
  expect(qemuBootDisk({ boot: 'order=scsi0', scsi0: 'ceph:vm-1-disk-0' })).toBeNull(); // no size
});
test('template facts read from config', () => {
  expect(qemuHasCloudInit(TPL)).toBe(true);
  expect(qemuHasCloudInit({ scsi0: 'ceph:vm-1-disk-0,size=8G' })).toBe(false);
  expect(qemuCpuType(TPL)).toBe('host');
  expect(qemuCpuType({ cpu: 'x86-64-v2-AES' })).toBe('x86-64-v2-AES');
  expect(qemuCpuType({})).toBeNull();
  expect(qemuAgentEnabled(TPL)).toBe(true);
  expect(qemuAgentEnabled({ agent: '0' })).toBe(false);
});
test('rewriteQemuNet0 changes only bridge and tag', () => {
  const p = (s) => parseNet0(s);
  expect(rewriteQemuNet0(p('virtio=BC:24:11:AA:BB:CC,bridge=vmbr0,firewall=1'), { bridge: 'vmbr1', vlan: 3 }))
    .toBe('virtio=BC:24:11:AA:BB:CC,bridge=vmbr1,firewall=1,tag=3');
  expect(rewriteQemuNet0(p('virtio=BC:24:11:AA:BB:CC,bridge=vmbr0,tag=7,mtu=1400'), { bridge: 'vmbr0', vlan: 3 }))
    .toBe('virtio=BC:24:11:AA:BB:CC,bridge=vmbr0,tag=3,mtu=1400');
  expect(rewriteQemuNet0(p('virtio=BC:24:11:AA:BB:CC,bridge=vmbr0,tag=7'), { bridge: 'vmbr0', vlan: null }))
    .toBe('virtio=BC:24:11:AA:BB:CC,bridge=vmbr0');
});
test('ipconfig0 builds and parses', () => {
  expect(buildIpconfig0({ ipMode: 'dhcp' })).toBe('ip=dhcp');
  expect(buildIpconfig0({ ipMode: 'auto-static', ip: '192.168.1.50/24', gateway: '192.168.1.1' })).toBe('ip=192.168.1.50/24,gw=192.168.1.1');
  expect(() => buildIpconfig0({ ipMode: 'static', ip: '192.168.1.50,gw=x' })).toThrow();
  expect(parseIpconfig0('ip=192.168.1.50/24,gw=192.168.1.1,ip6=auto')).toEqual({ dhcp: false, ip: '192.168.1.50/24', gateway: '192.168.1.1' });
  expect(parseIpconfig0('ip=dhcp')).toEqual({ dhcp: true, ip: null, gateway: null });
  expect(parseIpconfig0('garbage')).toEqual({ dhcp: false, ip: null, gateway: null });
});
test('clone params: full clone, target only when it differs, storage only when set', () => {
  const preset = { node: 'pve-b', storage: null };
  expect(buildQemuCloneParams(preset, { vmid: 131, hostname: 'dev-01', templateNode: 'pve-a' }))
    .toEqual({ newid: 131, name: 'dev-01', full: 1, target: 'pve-b' });
  expect(buildQemuCloneParams({ node: null, storage: 'ceph' }, { vmid: 131, hostname: 'dev-01', templateNode: 'pve-a' }))
    .toEqual({ newid: 131, name: 'dev-01', full: 1, storage: 'ceph' });
});
test('config params carry cloud-init and never upgrade on first boot', () => {
  const preset = { cores: 2, memoryMiB: 2048, onboot: true, net: { bridge: 'vmbr0', vlan: 3, ipMode: 'auto-static' },
    dns: { nameserver: '192.168.1.1', searchdomain: null }, boxDefaults: { user: 'root' } };
  const out = buildQemuConfigParams(preset, { net0: 'virtio=BC:24:11:AA:BB:CC,bridge=vmbr9', ip: '192.168.1.50/24',
    gateway: '192.168.1.1', publicKeys: ['ssh-ed25519 AAA you@example.com'], password: null });
  expect(out).toEqual({ cores: 2, memory: 2048, onboot: 1, net0: 'virtio=BC:24:11:AA:BB:CC,bridge=vmbr0,tag=3',
    ipconfig0: 'ip=192.168.1.50/24,gw=192.168.1.1', ciuser: 'root', ciupgrade: 0,
    sshkeys: 'ssh-ed25519%20AAA%20you%40example.com', nameserver: '192.168.1.1' });
});
test('agentIpv4ForMac takes the first usable IPv4 of the matching NIC', () => {
  const data = { result: [
    { name: 'lo', 'hardware-address': '00:00:00:00:00:00', 'ip-addresses': [{ 'ip-address': '127.0.0.1', 'ip-address-type': 'ipv4' }] },
    { name: 'ens19', 'hardware-address': 'bc:24:11:00:00:01', 'ip-addresses': [{ 'ip-address': '192.168.9.9', 'ip-address-type': 'ipv4' }] },
    { name: 'ens18', 'hardware-address': 'bc:24:11:aa:bb:cc', 'ip-addresses': [
      { 'ip-address': 'fe80::1', 'ip-address-type': 'ipv6' }, { 'ip-address': '169.254.3.4', 'ip-address-type': 'ipv4' },
      { 'ip-address': '192.168.1.77', 'ip-address-type': 'ipv4' }] }] };
  expect(agentIpv4ForMac(data, 'BC:24:11:AA:BB:CC')).toBe('192.168.1.77');
  expect(agentIpv4ForMac(data, 'BC:24:11:FF:FF:FF')).toBeNull();
  expect(agentIpv4ForMac({ result: [{ 'hardware-address': 'bc:24:11:aa:bb:cc', 'ip-addresses': [{ 'ip-address': '1.2.3.4; rm', 'ip-address-type': 'ipv4' }] }] }, 'BC:24:11:AA:BB:CC')).toBeNull();
  expect(agentIpv4ForMac(null, 'BC:24:11:AA:BB:CC')).toBeNull();
});
```

- [ ] **Step 2: Run** `npx vitest run test/proxmoxParams.test.js` — FAIL (helpers undefined).
- [ ] **Step 3: Implement.** Decisions the tests do not fix: a disk key is `/^(scsi|virtio|sata|ide)\d{1,2}$/`; a value is a cloud-init drive when its volume part (before the first comma) contains `cloudinit`; a value is a CD-ROM when it has `media=cdrom`; size units are `K M G T`. `sshkeys` joins keys with `\n` then applies `encodeURIComponent` (or whatever Task 3 fact 2 found). `cipassword`, `nameserver`, `searchdomain` appear only when truthy. For `static`, `ip`/`gateway` fall back to `preset.net.cidr`/`preset.net.gateway`, as `buildNet0` does.
- [ ] **Step 4: Run** the same command plus `npx vitest run test/proxmoxInventory.test.js` (it uses `cleanGuestName`) — PASS.
- [ ] **Step 5: Commit** `feat(proxmox): pure helpers for cloning and configuring a VM`.

---

### Task 5: Preset kind — validation and store

**Files:**
- Modify: `src/server/proxmoxValidate.js`, `src/server/proxmoxStore.js`
- Test: `test/proxmoxValidate.test.js`, `test/proxmoxStore.test.js`

**Interfaces:**
- Consumes: `isGuestName` (Task 4), `GUEST_KINDS`.
- Produces: `assertPresetInput(spec, { hostIds })` validating by `spec.kind ?? 'lxc'`. Store: `listPresets()`/`getPreset()` return every preset with `kind` set (`'lxc'` filled in on read, never written for a container); a VM preset is stored as `{ id, name, kind: 'qemu', hostId, node, templateVmid, templateName, storage, diskGiB, cores, memoryMiB, net, dns, onboot, startAfterCreate, boxDefaults, createdAt }`; `updatePreset` throws `a preset's type cannot be changed` when the kind differs.

- [ ] **Step 1: Write the failing tests.**

```js
const VM = { kind: 'qemu', name: 'ubuntu-vm', hostId: 'h1', node: null, templateVmid: 9000, templateName: 'ubuntu-2604-cloud',
  storage: null, diskGiB: 20, cores: 2, memoryMiB: 2048, net: { bridge: 'vmbr0', vlan: 3, ipMode: 'auto-static' } };
const ok = (over) => () => assertPresetInput({ ...VM, ...over }, { hostIds: ['h1'] });

test('a VM preset validates its own fields', () => {
  expect(ok({})).not.toThrow();
  expect(ok({ storage: 'ceph' })).not.toThrow();
  expect(ok({ templateVmid: 99 })).toThrow(/template vmid/);
  expect(ok({ templateVmid: '9000' })).toThrow(/template vmid/);
  expect(ok({ templateName: 'bad name;x' })).toThrow(/template name/);
  expect(ok({ storage: 'a b' })).toThrow(/invalid storage/);
  expect(ok({ diskGiB: 0 })).toThrow(/disk/);
  expect(ok({ net: { bridge: 'vmbr0', ipMode: 'auto-static' } })).toThrow(/auto-static requires a vlan/);
});
test('a VM preset refuses container-only settings instead of dropping them', () => {
  expect(ok({ mounts: [{ id: 'mp0', storage: 'local', sizeGiB: 8, path: '/data' }] })).toThrow(/VM preset cannot have additional disks/);
  expect(ok({ features: { nesting: true } })).toThrow(/VM preset cannot have container features/);
  expect(ok({ mounts: [], features: {} })).not.toThrow();
});
test('an unknown kind is refused; no kind is a container preset', () => {
  expect(ok({ kind: 'docker' })).toThrow(/invalid preset kind/);
  expect(() => assertPresetInput({ ...LXC_SPEC }, { hostIds: ['h1'] })).not.toThrow(); // the file's existing container fixture, no kind
});
```
```js
// proxmoxStore.test.js
test('a VM preset stores only its own fields and reads back with its kind', async () => {
  const p = await store.addPreset({ ...VM, swapMiB: 512, unprivileged: true });
  expect(p).toMatchObject({ kind: 'qemu', templateVmid: 9000, templateName: 'ubuntu-2604-cloud', storage: null });
  for (const k of ['template', 'swapMiB', 'unprivileged', 'features', 'mounts']) expect(p).not.toHaveProperty(k);
});
test('a container preset reads as kind lxc and its file gains no kind', async () => {
  const p = await store.addPreset(LXC_SPEC);
  expect((await store.getPreset(p.id)).kind).toBe('lxc');
  expect(JSON.parse(await fs.readFile(path.join(dir, 'proxmox.json'), 'utf8')).presets[0]).not.toHaveProperty('kind');
});
test("a preset's kind cannot be changed", async () => {
  const p = await store.addPreset(LXC_SPEC);
  await expect(store.updatePreset(p.id, VM)).rejects.toThrow("a preset's type cannot be changed");
});
```

- [ ] **Step 2: Run** `npx vitest run test/proxmoxValidate.test.js test/proxmoxStore.test.js` — FAIL.
- [ ] **Step 3: Implement.** Split `assertPresetInput` into the shared checks (name, host, disk/cores/memory ranges, `net`, `dns`, `node`, `boxDefaults`) and the per-kind ones; container behaviour and messages are unchanged. Error texts: `template vmid must be 100..999999999`, `invalid template name`, `a VM preset cannot have additional disks`, `a VM preset cannot have container features`, `invalid preset kind: <json>`.
- [ ] **Step 4: Run** the same command — PASS.
- [ ] **Step 5: Commit** `feat(proxmox): presets carry a kind; VM presets validate and store their own shape`.

---

### Task 6: Provision manager — the VM path

**Files:**
- Modify: `src/server/proxmoxProvision.js`
- Test: `test/proxmoxProvision.test.js`

**Interfaces:**
- Consumes: Task 2 client methods; Task 4 helpers; `client.clusterResources()`, `client.guestConfig('qemu', node, vmid)`, `client.startGuest('qemu', …)`; `startSetup(box, options, { waitForSsh, readyTimeoutMs })` (Task 7 adds `readyTimeoutMs`; pass it now).
- Produces: `createProvision` handles a `kind: 'qemu'` preset. Job records gain `kind` (`'lxc'` | `'qemu'`) and, for a VM, `templateNode`. New phase `configure`. Exported constant `VM_READY_TIMEOUT_MS = 180000`.

Request-time errors (exact, each a thrown `Error` → HTTP 400):

| Condition | Message |
|---|---|
| read fails | `could not read template VM <vmid>: <pve message> — nothing was provisioned` |
| no row | `template VM <vmid> was not found on this cluster — nothing was provisioned` |
| row is `lxc` or not a template | `guest <vmid> is not a template VM — nothing was provisioned` |
| name differs | `template VM <vmid> is no longer named "<templateName>" — nothing was provisioned` |
| no cloud-init drive | `template VM <vmid> has no cloud-init drive — nothing was provisioned` |
| no boot disk | `template VM <vmid> has no readable boot disk — nothing was provisioned` |
| preset smaller | `preset disk <n> GiB is smaller than the template's <m> GiB — nothing was provisioned` |

- [ ] **Step 1: Write the failing tests.** Add a `vmClient(over)` beside `okClient`: `clusterResources` → `[{ type: 'qemu', vmid: 9000, name: 'ubuntu-2604-cloud', node: 'pve-a', template: 1 }]`; `guestConfig` → the template config for vmid 9000 and, for the clone, `{ net0: 'virtio=BC:24:11:AA:BB:CC,bridge=vmbr9', boot: 'order=scsi0', scsi0: 'ceph:vm-131-disk-0,size=4G', ide2: 'ceph:vm-131-cloudinit,media=cdrom' }`; `cloneQemu`, `setQemuConfig`, `resizeQemuDisk`, `startGuest`, `qemuAgentInterfaces` recording their arguments into `calls`. `PRESET_VM` = Task 5's `VM` with `id: 'v1'`, `ipMode: 'static'`, `cidr: '192.168.1.50/24'`, `gateway: '192.168.1.1'`, `boxDefaults`.

```js
test('VM preset: clone on the template node, configure, resize, start, link as qemu', async () => {
  const { mgr, calls, boxStore, setups } = vmHarness({ preset: { ...PRESET_VM, node: 'pve-b', diskGiB: 20 } });
  const job = await mgr.createProvision({ presetId: 'v1', hostname: 'dev-01' });
  await mgr._settled(job.id);
  expect(calls.map((c) => c[0])).toEqual(['cloneQemu', 'setQemuConfig', 'resizeQemuDisk', 'startGuest']);
  expect(calls[0]).toEqual(['cloneQemu', 'pve-a', 9000, { newid: 131, name: 'dev-01', full: 1, target: 'pve-b' }]);
  expect(calls[1][1]).toBe('pve-b');                      // configure runs on the target node
  expect(calls[1][3]).toMatchObject({ ciupgrade: 0, ipconfig0: 'ip=192.168.1.50/24,gw=192.168.1.1', net0: 'virtio=BC:24:11:AA:BB:CC,bridge=vmbr0,tag=3' });
  expect(calls[2]).toEqual(['resizeQemuDisk', 'pve-b', 131, { disk: 'scsi0', size: '20G' }]);
  expect(boxStore.added[0]).toMatchObject({ host: '192.168.1.50', proxmox: { kind: 'qemu', node: 'pve-b', vmid: 131 } });
  expect(setups[0][2]).toEqual({ waitForSsh: true, readyTimeoutMs: 180000 });
  expect(mgr.getProvision(job.id)).toMatchObject({ status: 'done', kind: 'qemu', templateNode: 'pve-a' });
});
test('a template that moved is cloned from where it is now; no target when the preset names none', async () => {
  const { mgr, calls } = vmHarness({ preset: { ...PRESET_VM, node: null }, templateNode: 'pve-c' });
  await mgr._settled((await mgr.createProvision({ presetId: 'v1', hostname: 'dev-01' })).id);
  expect(calls[0].slice(0, 3)).toEqual(['cloneQemu', 'pve-c', 9000]);
  expect(calls[0][3]).not.toHaveProperty('target');
  expect(calls[1][1]).toBe('pve-c');
});
test('no resize when the preset disk equals the clone', async () => { /* diskGiB: 4 → calls has no resizeQemuDisk */ });
test.each([
  ['absent', [], /was not found on this cluster — nothing was provisioned$/],
  ['a container', [{ type: 'lxc', vmid: 9000, name: 'ubuntu-2604-cloud', node: 'pve-a', template: 1 }], /is not a template VM — nothing was provisioned$/],
  ['no longer a template', [{ type: 'qemu', vmid: 9000, name: 'ubuntu-2604-cloud', node: 'pve-a' }], /is not a template VM/],
  ['renamed', [{ type: 'qemu', vmid: 9000, name: 'other', node: 'pve-a', template: 1 }], /is no longer named "ubuntu-2604-cloud" — nothing was provisioned$/],
])('template %s is refused before a job exists', async (_n, rows, msg) => {
  const { mgr, calls } = vmHarness({ resources: rows });
  await expect(mgr.createProvision({ presetId: 'v1', hostname: 'dev-01' })).rejects.toThrow(msg);
  expect(mgr.listProvisions()).toHaveLength(0);
  expect(calls).toHaveLength(0);
});
test('template without a cloud-init drive, or bigger than the preset, is refused before a job exists', async () => { /* two cases, same shape as above */ });
test('dhcp VM: address from the guest agent by the clone MAC; unusable answer means needsHost', async () => {
  // agent returns the Task 4 fixture → box host '192.168.1.77'; agent returns null → job.needsHost true, no box
});
test('a failing configure releases the NetBox reservation and names the VM in the log', async () => {
  // auto-static preset + setQemuConfig rejects → netbox.releaseIp called with the allocated id,
  // job.status 'error', job.log contains 'vmid 131' and 'pve-a', no destroy call exists on the client at all
});
test('a VM job found in configure after a restart is interrupted and its reservation released', async () => {
  // load: () => [{ id: 'j1', kind: 'qemu', status: 'running', phase: 'configure', netboxIpId: 77, boxId: null, ... }]
  // await mgr._reconciled(); expect releaseIp called with 77; job.status 'interrupted'
});
test('a container preset still never clones', async () => { /* existing PRESET_STATIC with vmClient → calls has no cloneQemu */ });

// Address check (spec: "A static address is checked against what the VM actually took").
// The clone config in these four carries `agent: 'enabled=1'` unless the test says otherwise.
test('static VM that came up on another address: one warning line, job still done, box at the assigned address', async () => {
  // agent answers 192.168.1.60 for the clone MAC; assigned 192.168.1.50
  expect(job.status).toBe('done');
  expect(boxStore.added[0].host).toBe('192.168.1.50');
  expect(job.log).toContain('# WARNING: the VM came up on 192.168.1.60, not the assigned 192.168.1.50. Its template did not apply the cloud-init network config; see "Preparing a VM template" in the Proxmox guide.');
});
test('static VM on its assigned address: no warning', async () => { /* agent answers 192.168.1.50 → log has no "WARNING" */ });
test('no agent in the clone config: the agent is never asked', async () => { /* clone config without `agent` → calls has no qemuAgentInterfaces */ });
test('an agent that never answers: no warning, job done once agentCheckMs has passed', async () => { /* qemuAgentInterfaces rejects; agentCheckMs: 30, sleep advances a fake clock */ });
```

- [ ] **Step 2: Run** `npx vitest run test/proxmoxProvision.test.js` — the new tests FAIL, the existing ones PASS.
- [ ] **Step 3: Implement.** In `createProvision`, after the existing checks and `makeClient(host)`, a VM preset runs `resolveTemplate(client, preset)` → `{ node, bootDisk }`; the job's `node` is `preset.node || node` (never `host.defaultNode` for a VM). In `run`, `allocate` and `allocate-ip` are shared; `create` branches on `j.kind`; the task of the clone is polled on `templateNode`, every later call uses `j.node`. `configure`: read the clone's config (a missing string `net0` throws `cloned VM has no net0`), one `setQemuConfig`, then `resizeQemuDisk` only when `preset.diskGiB` exceeds the clone's boot disk; a `UPID:` string returned by either is polled. `discover` for dhcp polls `qemuAgentInterfaces(...).catch(() => null)` until `leaseTimeoutMs`. For `static`/`auto-static`, when the VM was started and `qemuAgentEnabled(cloneConfig)` is true, `discover` polls the same way for at most `agentCheckMs` (a new `createProvisionManager` option, default `30000`), stops at the first usable answer from `agentIpv4ForMac`, and appends the warning line (exact text in the test) only when that answer differs from the assigned address; it never changes `boxHost` and never throws. The `catch` appends `# VM vmid <id> may exist on node <node>` for a VM job that got past `create`. Container code paths are untouched apart from the branch.
- [ ] **Step 4: Run** the same command — PASS.
- [ ] **Step 5: Commit** `feat(proxmox): provision a VM by cloning a template`.

---

### Task 7: Setup job — a wait deadline for a VM's first boot

**Files:**
- Modify: `src/server/setupManager.js`
- Test: `test/setupManager.test.js`

**Interfaces:**
- Produces: `start(box, options, { waitForSsh = false, readyTimeoutMs = null } = {})`. With `readyTimeoutMs`, the `waiting-ssh` loop keeps probing every `readyDelayMs` until the probe succeeds, the job is cancelled, or `nowMs()` passes start + `readyTimeoutMs`; without it, today's `readyAttempts` rule. It still proceeds to the script run when the wait ends unready.

- [ ] **Step 1: Write the failing tests** (the file's harness injects `probe`, `sleep`, `nowMs`):

```js
test('readyTimeoutMs keeps probing past readyAttempts until the probe succeeds', async () => {
  let t = 0, probes = 0;
  const m = manager({ readyAttempts: 2, readyDelayMs: 3000, nowMs: () => t,
    sleep: async (ms) => { t += ms; }, probe: async () => ++probes >= 7 });
  await m._settled(m.start(BOX, {}, { waitForSsh: true, readyTimeoutMs: 180000 }).id);
  expect(probes).toBe(7);
});
test('readyTimeoutMs gives up at the deadline and still runs the script', async () => {
  let t = 0, probes = 0;
  const m = manager({ readyDelayMs: 3000, nowMs: () => t, sleep: async (ms) => { t += ms; }, probe: async () => { probes++; return false; } });
  await m._settled(m.start(BOX, {}, { waitForSsh: true, readyTimeoutMs: 9000 }).id);
  expect(probes).toBe(4);            // t = 0, 3000, 6000, 9000
  expect(streamed).toHaveLength(1);  // the install run was still attempted
});
test('without readyTimeoutMs the attempts rule is unchanged', async () => { /* readyAttempts: 2, probe false → probes === 2 */ });
```

- [ ] **Step 2: Run** `npx vitest run test/setupManager.test.js` — FAIL.
- [ ] **Step 3: Implement** in `run(j, box, { waitForSsh, readyTimeoutMs })`. If Task 3 fact 7 found the apt lock held even with `ciupgrade: 0`, add here, after the wait and only when `readyTimeoutMs` was given, one best-effort remote command through the existing `probe`-style seam: `command -v cloud-init >/dev/null 2>&1 && timeout 120 cloud-init status --wait >/dev/null 2>&1; true` — and a test that it runs once and that its failure changes nothing. Otherwise add nothing.
- [ ] **Step 4: Run** the same command — PASS.
- [ ] **Step 5: Commit** `feat(setup): a wait deadline for boxes that boot slowly`.

---

### Task 8: Routes

**Files:**
- Modify: `src/server/server.js` (storage route ~line 1715; new routes beside it)
- Test: `test/proxmoxRoutes.test.js`

**Interfaces:**
- Consumes: Task 4 helpers, `cleanGuestName`, `callHost`.
- Produces:
  - `GET /api/proxmox/hosts/:id/nodes/:node/storage` → `{ rootdir, vztmpl, images }`
  - `GET /api/proxmox/hosts/:id/vm-templates` → `[{ vmid, name, node }]`, ascending vmid
  - `GET /api/proxmox/hosts/:id/vm-templates/:vmid` → `{ vmid, name, node, cpu, cloudInit, agent, bootDisk: { key, storage, sizeGiB, shared } | null }`

- [ ] **Step 1: Write the failing tests** (extend `build()`'s `makeProxmoxClient` fake with `storages`, `clusterResources`, `guestConfig`):

```js
test('storage groups include images with the shared flag', async () => {
  // storages → [{ storage: 'ceph', content: 'images,rootdir', shared: 1 }, { storage: 'local', content: 'iso,vztmpl' }]
  expect(res.json().images).toEqual([{ storage: 'ceph', content: 'images,rootdir', shared: 1 }]);
});
test('vm-templates lists only well-formed qemu templates', async () => {
  // rows: a qemu template 9000, a qemu non-template 101, an lxc template 200, a qemu template named 'bad name;x', one with vmid 'x'
  expect(res.json()).toEqual([{ vmid: 9000, name: 'ubuntu-2604-cloud', node: 'pve-a' }]);
});
test('vm-template facts', async () => {
  expect(res.json()).toEqual({ vmid: 9000, name: 'ubuntu-2604-cloud', node: 'pve-a', cpu: 'host', cloudInit: true, agent: true,
    bootDisk: { key: 'scsi0', storage: 'ceph', sizeGiB: 3.5, shared: true } });
});
test('vm-template facts: a non-numeric vmid is 400 before PVE is asked; a non-template is 404', async () => {
  expect((await get('/api/proxmox/hosts/h1/vm-templates/9000%2F..')).statusCode).toBe(400);
  expect(pveCalls).toHaveLength(0);
  expect((await get('/api/proxmox/hosts/h1/vm-templates/101')).statusCode).toBe(404);
});
test('a device token cannot read vm-templates', async () => { /* Bearer token → 403 on both new routes */ });
```

- [ ] **Step 2: Run** `npx vitest run test/proxmoxRoutes.test.js` — FAIL.
- [ ] **Step 3: Implement.** `:vmid` must match `/^\d{3,9}$/`. The facts route reads `clusterResources()`, then `guestConfig('qemu', node, vmid)` and `storages(node)`; `shared` is the truthiness of the boot disk storage's `shared`. Do **not** add either route to `DEVICE_ALLOWED_ROUTES`.
- [ ] **Step 4: Run** the same command — PASS.
- [ ] **Step 5: Commit** `feat(proxmox): routes for VM templates and image storages`.

---

### Task 9: Web — types, fetchers, pure view, summary

**Files:**
- Modify: `src/web/proxmox.ts`, `src/web/presetSummary.ts`
- Create: `src/web/proxmoxPresetView.ts`
- Test: `test/proxmoxPresetView.test.js` (new), `test/presetSummary.test.js`

**Interfaces:**
- Produces in `proxmox.ts`: `PveLxcPreset` (`kind: 'lxc'`, today's fields), `PveQemuPreset` (`kind: 'qemu'`, `templateVmid: number`, `templateName: string`, `storage: string | null`, shared fields), `type PvePreset = PveLxcPreset | PveQemuPreset`; `PveVmTemplate { vmid; name; node }`; `PveVmTemplateFacts extends PveVmTemplate { cpu: string | null; cloudInit: boolean; agent: boolean; bootDisk: { key: string; storage: string; sizeGiB: number; shared: boolean } | null }`; `StorageGroups.images: { storage: string; shared?: number }[]`; `ProvisionPhase` gains `'configure'`; `pve.vmTemplates(hostId)`, `pve.vmTemplateFacts(hostId, vmid)`.
- Produces in `proxmoxPresetView.ts`:
  - `type PresetNote = { text: string; blocks: boolean }`
  - `vmPresetNotes(i: { facts: PveVmTemplateFacts | null; targetNode: string | null; storageShared: boolean | null; ipMode: string; diskGiB: number }): PresetNote[]` — `storageShared` is `null` when the preset uses the template's storage
  - `presetKindTag(p: PvePreset): 'CT' | 'VM'`
  - `buildVmPresetSpec(f: { name; hostId; node; templateVmid; templateName; storage; diskGiB; cores; memoryMiB; net; editing: PveQemuPreset | null }): object`

- [ ] **Step 1: Write the failing tests.** Note texts are the spec's, verbatim:

```js
const FACTS = { vmid: 9000, name: 'ubuntu-2604-cloud', node: 'pve-a', cpu: 'x86-64-v2-AES', cloudInit: true, agent: true,
  bootDisk: { key: 'scsi0', storage: 'ceph', sizeGiB: 3.5, shared: true } };
const notes = (over) => vmPresetNotes({ facts: FACTS, targetNode: null, storageShared: null, ipMode: 'auto-static', diskGiB: 20, ...over });

test('a clean template has no notes', () => expect(notes({})).toEqual([]));
test('no cloud-init drive blocks saving', () => expect(notes({ facts: { ...FACTS, cloudInit: false } })).toEqual([
  { text: 'This template has no cloud-init drive. A VM cloned from it cannot be given an address or a key.', blocks: true }]));
test('migration notes inform without blocking', () => {
  expect(notes({ facts: { ...FACTS, cpu: 'host' } })).toEqual([{ text: 'CPU type host: live migration only between identical CPUs.', blocks: false }]);
  expect(notes({ storageShared: false })).toEqual([{ text: 'Disk on node-local storage: a live migration copies the disk.', blocks: false }]);
  const local = { ...FACTS, bootDisk: { ...FACTS.bootDisk, shared: false } };
  expect(notes({ facts: local }).map((n) => n.text)).toEqual(['Disk on node-local storage: a live migration copies the disk.']);
  expect(notes({ facts: local, targetNode: 'pve-b', storageShared: true }).map((n) => n.text)).toEqual(['This template can only be cloned onto pve-a.']);
});
test('dhcp without an agent, and a disk smaller than the template', () => {
  expect(notes({ facts: { ...FACTS, agent: false }, ipMode: 'dhcp' })).toEqual([{ text: 'No guest agent: a dhcp address cannot be discovered.', blocks: false }]);
  expect(notes({ diskGiB: 2 })).toEqual([{ text: "The template's disk is 3.5 GiB; the preset cannot be smaller.", blocks: true }]);
});
test('no facts yet means no notes', () => expect(notes({ facts: null })).toEqual([]));
test('presetKindTag', () => { expect(presetKindTag({ kind: 'qemu' })).toBe('VM'); expect(presetKindTag({ kind: 'lxc' })).toBe('CT'); });
test('buildVmPresetSpec sends only VM fields and keeps what the form does not show', () => {
  const spec = buildVmPresetSpec({ name: ' vm ', hostId: 'h1', node: '', templateVmid: 9000, templateName: 'ubuntu-2604-cloud', storage: '',
    diskGiB: 20, cores: 2, memoryMiB: 2048, net: { bridge: 'vmbr0', vlan: 3, ipMode: 'auto-static', cidr: null, gateway: null },
    editing: { onboot: true, startAfterCreate: true, dns: { nameserver: '192.168.1.1', searchdomain: null }, boxDefaults: { user: 'root', sessionName: 'web', tags: ['x'] } } });
  expect(spec).toEqual({ kind: 'qemu', name: 'vm', hostId: 'h1', node: null, templateVmid: 9000, templateName: 'ubuntu-2604-cloud', storage: null,
    diskGiB: 20, cores: 2, memoryMiB: 2048, net: { bridge: 'vmbr0', vlan: 3, ipMode: 'auto-static', cidr: null, gateway: null },
    dns: { nameserver: '192.168.1.1', searchdomain: null }, onboot: true, startAfterCreate: true, boxDefaults: { user: 'root', sessionName: 'web', tags: ['x'] } });
});
```
```js
// presetSummary.test.js
test('a VM preset names its template', () => {
  expect(presetSummary({ kind: 'qemu', templateName: 'ubuntu-2604-cloud', cores: 2, memoryMiB: 2048, diskGiB: 20, net: { vlan: 3, ipMode: 'auto-static' } }))
    .toBe('VM · clone of ubuntu-2604-cloud · 2c / 2 GiB · disk 20 GiB · vlan 3 · IP auto (NetBox)');
});
```
  Add `kind: 'lxc'` to the existing summary fixtures; their expected strings do not change.

- [ ] **Step 2: Run** `npx vitest run test/proxmoxPresetView.test.js test/presetSummary.test.js` — FAIL.
- [ ] **Step 3: Implement.** Note order is the spec table's order. The "node-local disk" note uses `storageShared` when not `null`, else `facts.bootDisk.shared`. With a new preset (`editing: null`) the spec's defaults are `dns: { nameserver: null, searchdomain: null }`, `onboot: false`, `startAfterCreate: true`, `boxDefaults: { user: 'root', sessionName: 'web', tags: [] }`.
- [ ] **Step 4: Run** the tests, then `npm run typecheck` — the typecheck will flag every reader of `preset.template`; `proxmoxPresets.ts`/`proxmoxUi.ts` are fixed in Task 10, so narrow them minimally here (`p.kind === 'lxc'`) to get a clean typecheck.
- [ ] **Step 5: Commit** `feat(web): VM preset types, notes and summary`.

---

### Task 10: Web — the preset form, list tag and Provision tab

**Files:**
- Modify: `src/web/proxmoxPresets.ts`, `src/web/proxmoxUi.ts`, `src/web/style.css` (the `pve-*` block)

**Interfaces:**
- Consumes: Task 9's `vmPresetNotes`, `buildVmPresetSpec`, `presetKindTag`, `pve.vmTemplates`, `pve.vmTemplateFacts`, `StorageGroups.images`; `makeRadio` from `dom.ts`.

Read `DESIGN.md` and the spec's form sketch before touching markup. No unit test exists for the DOM half (vitest has no DOM); Task 12's e2e is its test. This task ends on a clean typecheck and a manual look in `npm run dev`.

- [ ] **Step 1: Type choice.** A new preset shows `Type` radios **Container** / **VM** (Container selected); choosing one re-renders the form body. An existing preset shows no radios; its heading is `Edit container preset` or `Edit VM preset`. New: `Create a preset`.
- [ ] **Step 2: VM form body.** Groups and fields, in order: *Identity* — Preset Name, Host, Target node (first option value `''`, label `same as template`, then the host's nodes); *Template* — Template VM (`<vmid> <name> (<node>)`, from `pve.vmTemplates`; a saved template missing from the list stays as `<vmid> <name> (saved)`; an empty list shows the hint `No template VMs on this host. See "Preparing a VM template" in the Proxmox guide.`), then a notes list (`ul.pve-notes`, `aria-live="polite"`, one `li` per note, class `blocks` on a blocking one, `textContent` only); *Disk* — Storage (first option `''` `same as template`, then the `images` group of the target node, or of the template's node when the target is `same as template`), Disk GiB, and `(template: N GiB)` once facts are known; *Resources* — Cores, Memory MiB; *Network* — the existing group, reused, not copied.
- [ ] **Step 3: Notes wiring.** Facts are fetched when the template changes, generation-guarded (a late answer for a template no longer selected is dropped). Notes recompute on template, target node, storage, IP mode and disk changes. Save is disabled while any note `blocks`.
- [ ] **Step 4: Saving.** A VM preset is sent as `buildVmPresetSpec(...)`; a container preset's `buildSpec()` is unchanged and sends no `kind`.
- [ ] **Step 5: Master list.** Each row shows the name and a `span.pve-kind-tag` with `presetKindTag(preset)`; the name still ellipsises, the tag does not.
- [ ] **Step 6: Provision tab** (`proxmoxUi.ts`): heading `Provision a guest`, fieldset legend `Guest`. Nothing else changes; the job view already prints `job.phase` verbatim, so `configure` appears.
- [ ] **Step 7: Verify.** `npm run typecheck` clean; `npx vitest run test/styleTokens.test.js test/webHttp.test.js test/proxmoxPresets.test.js` PASS; in `npm run dev`, create a container preset and confirm the form is as before.
- [ ] **Step 8: Commit** `feat(ui): VM presets in the Proxmox hub`.

---

### Task 11: MCP

**Files:**
- Modify: `src/mcp/shape.js`, `src/mcp/tools.js`
- Test: `test/mcpShape.test.js`, `test/mcpTools.test.js`

- [ ] **Step 1: Write the failing tests.**

```js
// mcpShape.test.js — the existing container expectation gains its kind word, and a VM line is added
expect(presetsText(presets, hosts)).toBe('pr1 small CT host=pve node=pve1 template=debian-12 2c 2048MiB disk 8GiB net vmbr0 vlan 20 static 192.168.1.50/24');
expect(presetsText([{ id: 'pr2', name: 'vm', kind: 'qemu', hostId: 'h1', node: null, templateVmid: 9000, templateName: 'ubuntu-2604-cloud',
  cores: 2, memoryMiB: 2048, diskGiB: 20, net: { bridge: 'vmbr0', vlan: 3, ipMode: 'auto-static' } }], hosts))
  .toBe('pr2 vm VM host=pve node=template node clone-of=9000 ubuntu-2604-cloud 2c 2048MiB disk 20GiB net vmbr0 vlan 3 auto-static');
```
```js
// mcpTools.test.js
expect(TOOLS.find((t) => t.name === 'provision_guest').description).toMatch(/container or a VM/);
```

- [ ] **Step 2: Run** `npx vitest run test/mcpShape.test.js test/mcpTools.test.js` — FAIL.
- [ ] **Step 3: Implement.** `provision_guest` description: `Create a Proxmox guest from a preset — an LXC container or a VM cloned from a template, whichever the preset describes — link it as a box and start its setup. Returns the provision job id; follow it with wait_for_job.` `list_presets` description unchanged. `apiClient.js`'s `ROUTES` is not touched (`test/mcpApiClient.test.js` must still pass).
- [ ] **Step 4: Run** the same command plus `npx vitest run test/mcpApiClient.test.js` — PASS.
- [ ] **Step 5: Commit** `feat(mcp): presets name their kind; provision_guest covers VMs`.

---

### Task 12: e2e — the browser walk against a fake PVE

**Files:**
- Modify: `test/helpers/fakePve.js`
- Create: `test/e2e/proxmoxVmPreset.spec.ts`

**Interfaces:**
- Produces: `startFakePve({ version, nodes = ['pve-a'], templates = [] })` where a template is `{ vmid, name, node, config }`. The returned object gains `requests: { method, path, body }[]`. Calling it with no arguments must answer `/version` exactly as today (`settingsProxmox.spec.ts` depends on it).
- Routes it answers (PVE `{ data }` envelope): `GET /version`, `/nodes`, `/nodes/:n/storage` (one shared `images` storage `ceph`, one local `local-lvm`), `/nodes/:n/network` (`vmbr0`), `/cluster/resources` (the templates plus every clone made), `/cluster/nextid` (`131`), `GET`+`PUT /nodes/:n/qemu/:id/config`, `POST …/qemu/:id/clone` (creates the clone from the template's config with a fresh MAC and a renamed cloud-init volume), `PUT …/resize`, `POST …/status/start`, `GET …/tasks/:upid/status` (`stopped`/`OK`) and `…/log`. Anything else: 501 with the path in the body, so a missing route fails loudly.

- [ ] **Step 1: Extend the helper** as above.
- [ ] **Step 2: Write the spec**, following `settingsProxmox.spec.ts` for login, adding the host through the API and cleaning up (hosts, presets and boxes it created) in `afterEach`. Two templates: `9000 ubuntu-2604-cloud` (cloud-init drive, `cpu: host`, disk on `ceph`) and `9001 no-cloud-init`.

```ts
test('a VM preset shows what will not migrate cleanly, and refuses a template with no cloud-init drive', async ({ page }) => {
  // hub → Presets → + New preset → Type: VM → Template VM 9001
  await expect(page.locator('.pve-notes li.blocks')).toHaveText('This template has no cloud-init drive. A VM cloned from it cannot be given an address or a key.');
  await expect(page.getByRole('button', { name: 'Create' })).toBeDisabled();
  // Template VM 9000
  await expect(page.locator('.pve-notes li')).toHaveText(['CPU type host: live migration only between identical CPUs.']);
  // Storage → local-lvm
  await expect(page.locator('.pve-notes li')).toContainText(['Disk on node-local storage: a live migration copies the disk.']);
});
test('a VM preset saves, is tagged VM, and provisions by cloning', async ({ page }) => {
  // name e2e-vm, template 9000, storage same as template, disk 20, static 192.168.1.50/24 gw 192.168.1.1 → Create
  await expect(page.locator('.pve-preset-master-row', { hasText: 'e2e-vm' }).locator('.pve-kind-tag')).toHaveText('VM');
  // Provision tab → preset e2e-vm
  await expect(page.locator('.pve-sub').first()).toHaveText('VM · clone of ubuntu-2604-cloud · 2c / 2 GiB · disk 20 GiB · static IP');
  // hostname e2e-vm-01 → Provision
  await expect(page.locator('.pve-phase')).toContainText('vmid 131', { timeout: 30_000 });
  const paths = pve.requests.filter((r) => r.method !== 'GET').map((r) => `${r.method} ${r.path}`);
  expect(paths).toEqual(['POST /api2/json/nodes/pve-a/qemu/9000/clone', 'PUT /api2/json/nodes/pve-a/qemu/131/config',
    'PUT /api2/json/nodes/pve-a/qemu/131/resize', 'POST /api2/json/nodes/pve-a/qemu/131/status/start']);
  expect(new URLSearchParams(pve.requests.find((r) => r.path.endsWith('/131/config') && r.method === 'PUT')!.body).get('ciupgrade')).toBe('0');
});
```
  The setup job that follows the link cannot reach `192.168.1.50` and is not asserted; `afterEach` deletes the box, which cancels it.
- [ ] **Step 3: Before running, confirm isolation:** the e2e server's `known_hosts` and data directory are the fixture's, not the operator's (the link phase calls `knownHosts.forget('192.168.1.50', 22)`). Read `playwright.config.ts` and its server bootstrap; if the forget would touch the operator's `~/.ssh/known_hosts`, stop and report instead of running.
- [ ] **Step 4: Run** `npx playwright test test/e2e/proxmoxVmPreset.spec.ts test/e2e/settingsProxmox.spec.ts` — PASS (the second proves the helper's default behaviour is intact).
- [ ] **Step 5: Commit** `test(e2e): VM preset and provision against a fake PVE`.

---

### Task 13: Living docs

**Files:**
- Modify: `docs/proxmox.md`, `docs/mcp.md`, `README.md`, `CLAUDE.md`, `AGENTS.md`

- [ ] **Step 1: `docs/proxmox.md`.** In "Define a preset and provision": a preset is a container or a VM; what a VM preset asks for; what a VM provision does (clone → cloud-init → start → link → setup, first boot does not upgrade packages, setup waits up to 3 minutes for SSH); the notes the form shows and what each means; why VMs (live migration) and what makes one migrate cleanly (shared storage, a CPU type other than `host`). In the token paragraph: the privileges a clone needs — the list from the spec, corrected by Task 3 fact 6. State plainly: re-address is container-only; a failed VM job may leave a VM whose vmid the job log names.
- [ ] **Step 2: `docs/mcp.md`, `README.md`:** wherever provisioning is described as container-only.
- [ ] **Step 3: `CLAUDE.md` and `AGENTS.md` (kept in sync):** the `proxmoxApi.js`, `proxmoxParams.js`, `proxmoxValidate.js`, `proxmoxProvision.js`, `setupManager.js` entries; the `server.js` Proxmox routes; the web "Setup & Proxmox" entry (`proxmoxPresetView.ts`); the MCP entry. Replace "VM provisioning is out of scope" with what is true now. Keep entries to the map's density — rationale lives in the module header comments, which this step also updates in `proxmoxProvision.js` and `proxmoxParams.js`.
- [ ] **Step 4: Verify** `npm test` (typecheck + the whole unit/integration suite) — PASS.
- [ ] **Step 5: Commit** `docs: VM provisioning`.

---

### Task 14: Live validation, then hand back

Follows CLAUDE.md "Shipping" and is run by the session lead. No merge, version bump, tag or push happens in this task; those wait for the operator's word.

- [ ] **Step 1: Before deploying:** no setup, provision, lifecycle, fleet, voice-install or apk-build job is `running`; tell any peer session sharing `dist/` and wait for its answer.
- [ ] **Step 2: Deploy the candidate:** `npm run build` in the worktree; `rsync -a --delete <worktree>/dist/ /root/tmuxifier/dist/`; copy the changed `src/server/` and `src/mcp/` files into the main checkout; restart the service (plain `systemctl`, no `sudo`); retry the health check until it answers 200 and fetch one hashed asset to confirm its real content-type.
- [ ] **Step 3: Walk it on the shared-storage cluster** and record each result:
  1. Create a VM preset from the real template with `auto-static`; the notes match the template.
  2. Provision: the job reaches `done`, the box is linked as a VM, setup completes, the terminal opens, NetBox holds the address with its `dns_name`.
  3. Live-migrate the VM to another node in PVE: the terminal stays connected and the Guests tab shows the new node after the next sweep.
  4. Deprovision it: the VM is gone and the NetBox record is released.
  5. If the template has the guest agent: one `dhcp` provision links at the discovered address. If no VLAN with DHCP is available, say so and skip.
  6. Provision one container from an existing preset: unchanged.
- [ ] **Step 4: Report** to the operator: what passed, what did not, and anything the walk taught that the docs should say. A failure is fixed on the branch and redeployed; rollback is `npm run build` from main plus `git checkout` of the copied server files.
- [ ] **Step 5: STOP** for the operator's validation. Merge and release only when they say so, using the checklist in CLAUDE.md.
