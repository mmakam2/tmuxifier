# VM re-address Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The existing `readdress` lifecycle action moves a linked Proxmox VM (not only a container) to a new NetBox-managed VLAN/IP.

**Architecture:** `runReaddress` in `proxmoxLifecycle.js` gains a VM branch: a running VM is shut down through PVE, one config write carries the new `net0` tag and cloud-init `ipconfig0`, the box is relinked, the VM is started and the guest agent confirms the move before the old NetBox record is released. A new request field `expectState` stops a restart the operator did not see coming. The dialog and the net route serve both kinds.

**Tech Stack:** Node ESM (plain `.js` server, factory functions with injected dependencies), TypeScript web client, vitest (`environment: 'node'`, real code over fakes, no mocks).

**Spec:** `docs/superpowers/specs/2026-12-13-vm-readdress-design.md`. Measurements it cites as F1–F9: `docs/superpowers/specs/2026-12-13-vm-readdress-facts.md`. Read both before any task.

## Global Constraints

- **The container path does not move.** Every existing test in `test/proxmoxLifecycle.test.js`, `test/proxmoxReaddress.test.js`, `test/proxmoxGuests.test.js` and `test/server.test.js` keeps passing unchanged, except the three assertions this plan names as flipped (Task 2, Task 5, Task 6).
- `vlan` stays the only client value that reaches PVE or NetBox, integer-checked before any I/O. `expectState` reaches neither.
- Re-address stays browser-session only: `DEVICE_LIFECYCLE_ACTIONS` (`server.js`) and the MCP `ROUTES` table (`src/mcp/apiClient.js`) are not touched.
- PVE-side strings (`name`, `net0`, `ipconfig0`) are box-side content: bounded before they enter a job record or a response. The guest agent's answer goes only through `agentIpv4ForMac`.
- No `known_hosts` removal beyond the two the container job already makes (new address at `allocate-ip`, old address at `verify`).
- Tests assert exact strings or use `expect.stringMatching` / `toContain`; never a bare RegExp as a value inside `toMatchObject` (it matches anything).
- Public repo: tests and docs use placeholders only (`192.168.x.x`, `example.com`, `pve`, `dev-01`).
- Never run `npm run build` in the main checkout. Checks are `npx vitest run <file>`, `npm run typecheck`, `npm test`.
- Each task updates the `docs/architecture/` entry of the module it changes, in the same commit. Conventional-commit messages.

## Review Focus

Inputs the spec implies but does not spell out; each is pinned by a test in the task named.

1. **An `ipconfig0` that is not `ip=…,gw=…`**: `gw` before `ip`, a repeated `ip`, `ip6`-only, an empty string. The rewrite must emit exactly one `ip` and one `gw` and keep everything else. (Task 1)
2. **A `net0` with no `bridge`.** `rewriteQemuNet0` would write `bridge=null`; the job must fail at `inspect` with nothing allocated. (Task 3)
3. **`setQemuConfig` answering with a task id** instead of `null`: the job polls it before going on. (Task 3)
4. **A guest agent that answers oddly**: only loopback/link-local, no NIC with the VM's MAC, or the old address on the first polls and the new one a moment later. Only an answer that is still "another usable address" when the wait ends is a contradiction; the others are "not confirmed" or success. (Task 4)
5. **A VM with the agent disabled in its config**: the job must not sit out the whole confirmation timeout. (Task 4)

---

### Task 0: Workspace

- [ ] Create the feature worktree and branch `vm-readdress` with superpowers:using-git-worktrees.
- [ ] Copy the three untracked documents from the main checkout into the worktree at the same paths and commit them: `docs/superpowers/specs/2026-12-13-vm-readdress-design.md`, `docs/superpowers/specs/2026-12-13-vm-readdress-facts.md`, `docs/superpowers/plans/2026-12-13-vm-readdress.md` (`docs: VM re-address design, facts and plan`).
- [ ] `npm test` in the worktree. Expected: green. This is the baseline.

---

### Task 1: Pure `ipconfig0` rewrite and the VM network reader

**Files:**
- Modify: `src/server/proxmoxParams.js` (beside `buildIpconfig0` / `parseIpconfig0`)
- Test: `test/proxmoxParams.test.js`
- Docs: `docs/architecture/proxmox-netbox.md` (the `proxmoxParams.js` entry)

**Interfaces:**
- Produces:
  - `rewriteIpconfig0(str, { ip, gateway }) -> string`
  - `describeQemuNet(config) -> { hostname: string|null, bridge: string|null, vlan: number|null, ip: string|null, gateway: string|null }`
  - `QEMU_NO_CLOUDINIT = 'VM has no cloud-init drive — its address cannot be changed from Tmuxifier'` (exported string)

- [ ] **Step 1: Write the failing tests**

```js
test('rewriteIpconfig0 replaces only ip and gw, keeps every other key in place, and never doubles a key', () => {
  const to = { ip: '192.168.30.7/24', gateway: '192.168.30.1' };
  expect(rewriteIpconfig0('ip=192.168.1.10/24,gw=192.168.1.1', to)).toBe('ip=192.168.30.7/24,gw=192.168.30.1');
  expect(rewriteIpconfig0('ip=dhcp', to)).toBe('ip=192.168.30.7/24,gw=192.168.30.1');
  expect(rewriteIpconfig0(undefined, to)).toBe('ip=192.168.30.7/24,gw=192.168.30.1');
  expect(rewriteIpconfig0('', to)).toBe('ip=192.168.30.7/24,gw=192.168.30.1');
  expect(rewriteIpconfig0('ip6=auto,ip=dhcp', to)).toBe('ip6=auto,ip=192.168.30.7/24,gw=192.168.30.1');
  expect(rewriteIpconfig0('gw=192.168.1.1,ip=192.168.1.10/24,ip6=2001:db8::5/64,gw6=2001:db8::1', to))
    .toBe('ip=192.168.30.7/24,gw=192.168.30.1,ip6=2001:db8::5/64,gw6=2001:db8::1');
  expect(rewriteIpconfig0('ip=192.168.1.10/24,ip=192.168.1.11/24,gw=192.168.1.1,gw=192.168.1.2', to)).toBe('ip=192.168.30.7/24,gw=192.168.30.1');
  expect(rewriteIpconfig0('ip6=auto', to)).toBe('ip=192.168.30.7/24,gw=192.168.30.1,ip6=auto');
});

test('rewriteIpconfig0 throws on an address or gateway it would have to guess at', () => {
  expect(() => rewriteIpconfig0('ip=dhcp', { ip: '192.168.30.7', gateway: '192.168.30.1' })).toThrow(/CIDR/);
  expect(() => rewriteIpconfig0('ip=dhcp', { ip: '192.168.30.7/24', gateway: 'gw,ip6=auto' })).toThrow(/gateway/);
  expect(() => rewriteIpconfig0('ip=dhcp', { ip: '192.168.30.7/24' })).toThrow(/gateway/);
});

test('describeQemuNet reads name, bridge, tag and the static IPv4 of ipconfig0; dhcp and a missing ipconfig0 read as null', () => {
  const net0 = 'virtio=BC:24:11:AA:BB:CC,bridge=vmbr0,tag=10';
  expect(describeQemuNet({ name: 'vm-01', net0, ipconfig0: 'ip=192.168.1.10/24,gw=192.168.1.1' }))
    .toEqual({ hostname: 'vm-01', bridge: 'vmbr0', vlan: 10, ip: '192.168.1.10/24', gateway: '192.168.1.1' });
  expect(describeQemuNet({ name: 'vm-01', net0, ipconfig0: 'ip=dhcp' })).toEqual({ hostname: 'vm-01', bridge: 'vmbr0', vlan: 10, ip: null, gateway: null });
  expect(describeQemuNet({ net0: 'virtio=BC:24:11:AA:BB:CC,bridge=vmbr0' })).toEqual({ hostname: null, bridge: 'vmbr0', vlan: null, ip: null, gateway: null });
  expect(describeQemuNet({ name: 'x'.repeat(400), net0 }).hostname).toHaveLength(255);
  expect(() => describeQemuNet({ name: 'vm-01' })).toThrow('VM has no net0 interface');
});
```

- [ ] **Step 2: Run** `npx vitest run test/proxmoxParams.test.js` — expected: FAIL, the three names are not exported.

- [ ] **Step 3: Implement in `src/server/proxmoxParams.js`**
  - `rewriteIpconfig0`: split on `,`; drop every `ip=` and `gw=` token; put `ip=<ip>,gw=<gateway>` where the first `ip=` token was, or at the front when there was none; keep every other non-empty token in order. Throw `ipconfig0 needs a CIDR address, got …` when `!isCidr(ip)` and `ipconfig0 gateway is not an IPv4 address: …` when `!isIp(gateway)` (gateway is required here, unlike `buildIpconfig0`).
  - `describeQemuNet`: `net0` not a string throws `new Error('VM has no net0 interface')`; `bridge`/`vlan` from `describeNet0(parseNet0(config.net0))`; `ip`/`gateway` from `parseIpconfig0(config.ipconfig0)`; `hostname` is `config.name` sliced to 255 when it is a string, else null.

- [ ] **Step 4: Run** `npx vitest run test/proxmoxParams.test.js` — expected: PASS.

- [ ] **Step 5: Update** the `proxmoxParams.js` entry in `docs/architecture/proxmox-netbox.md` (the two functions and the constant, one line each) **and commit**: `feat(proxmox): ipconfig0 rewrite and VM network reader for re-address`.

---

### Task 2: `createJob` accepts a VM and checks `expectState`

**Files:**
- Modify: `src/server/proxmoxLifecycle.js` (`createJob`, the job record, the top of `runReaddress`)
- Test: `test/proxmoxLifecycle.test.js`
- Docs: `docs/architecture/proxmox-netbox.md` (lifecycle entry), `docs/architecture/server-routes.md` (lifecycle-jobs body)

**Interfaces:**
- Consumes: nothing from Task 1.
- Produces: readdress job records carry `expectState: 'running' | 'stopped' | null`. `createJob({ boxId, action: 'readdress', vlan, expectState })`.

Rules (spec, "`expectState`"):
- The key present with any value other than `'running'`/`'stopped'` (including `null`) → 400, message contains `expectState`. Present on any action but `readdress` → 400 `expectState applies only to readdress`. Both checked with `vlan`, before the box read.
- VM link and no `expectState` → 400 `expectState is required to re-address a VM`.
- Given and different from the state `createJob` just read → 409 `guest is now <state> — reopen Re-address`. No job record.
- The `readdress is available for containers only` refusal is removed.
- In `runReaddress`, right after the existing state checks and before `job.phase = 'inspect'`: when `job.expectState` is set and differs from `current.state`, throw `guest is now <state>, not <expectState> — nothing was changed`.

- [ ] **Step 1: Write the failing tests.** Add a `vmFixture` beside `readdressFixture` (Tasks 3 and 4 extend it):

```js
const VM_BOX = { ...BOX, proxmox: { ...BOX.proxmox, kind: 'qemu' } };
const VM_NET0 = 'virtio=BC:24:11:AA:BB:CC,bridge=vmbr0,tag=10';
const VM_CONFIG = { name: 'dev-01', net0: VM_NET0, ipconfig0: 'ip=192.168.1.10/24,gw=192.168.1.1', ide2: 'ceph:vm-131-cloudinit,media=cdrom,size=4M', agent: 'enabled=1' };
// state is live: the fake shutdown/start move it, and inventory.refreshBox reports it.
function vmFixture(initial = 'running', { config = VM_CONFIG, agent = () => '192.168.30.7', client: clientOver = {}, ...overrides } = {}) { /* as readdressFixture, with: */
  // guestConfig -> calls.push(`config:${kind}:${node}:${vmid}`), returns config
  // setQemuConfig(node, vmid, params) -> calls.push(['set', params]), returns null
  // shutdownGuest(kind, node, vmid, opts) -> calls.push(['shutdown', opts ?? null]); state = 'stopped'; returns 'UPID:shutdown'
  // startGuest(kind, node, vmid) -> calls.push('start'); state = 'running'; returns 'UPID:start'
  // taskStatus -> { status: 'stopped', exitstatus: 'OK' }
  // qemuAgentInterfaces -> calls.push('agent'); returns { result: [{ 'hardware-address': 'bc:24:11:aa:bb:cc', 'ip-addresses': [{ 'ip-address-type': 'ipv4', 'ip-address': agent() }] }] }
  // boxStore.getBox returns the stored VM_BOX (netboxIpId 99); inventory.refreshBox -> { boxId: 'B1', state, node: 'pve', vmid: 131, kind: 'qemu' }
  // agentConfirmMs: 50 by default; returns { manager, calls, forgets, getStored, setState: (s) => { state = s; } }
}

test('readdress createJob accepts a VM only with a matching expectState', async () => {
  const f = vmFixture('running');
  await expect(f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30 })).rejects.toMatchObject({ statusCode: 400, message: 'expectState is required to re-address a VM' });
  await expect(f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'stopped' })).rejects.toMatchObject({ statusCode: 409, message: 'guest is now running — reopen Re-address' });
  for (const expectState of ['missing', '', 1, null]) {
    await expect(f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState })).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/expectState/) });
  }
  await expect(f.manager.createJob({ boxId: 'B1', action: 'reboot', expectState: 'running' })).rejects.toMatchObject({ statusCode: 400, message: 'expectState applies only to readdress' });
  expect(f.manager.listJobs()).toEqual([]);
  const summary = await f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'running' });
  expect(summary).toMatchObject({ action: 'readdress', kind: 'qemu', status: 'running' });
  expect(f.manager.getJob('J1').expectState).toBe('running');
  await f.manager._settled('J1'); // whatever it does until Task 3, it must not outlive the test
});

test('a container readdress needs no expectState but honours one', async () => {
  const f = readdressFixture('running');
  await expect(f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'stopped' })).rejects.toMatchObject({ statusCode: 409, message: 'guest is now running — reopen Re-address' });
  await f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30 });
  await f.manager._settled('J1');
  expect(f.manager.getJob('J1')).toMatchObject({ status: 'done', expectState: null });
});

test('a guest whose state changed between createJob and the run fails with nothing changed', async () => {
  let n = 0; // createJob reads 'stopped'; the job's own read finds 'running'
  const f = readdressFixture('stopped', { inventory: { refreshBox: async () => ({ boxId: 'B1', state: n++ === 0 ? 'stopped' : 'running', node: 'pve', vmid: 131, kind: 'lxc' }) } });
  await f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'stopped' });
  await f.manager._settled('J1');
  expect(f.manager.getJob('J1')).toMatchObject({ status: 'error', error: 'guest is now running, not stopped — nothing was changed' });
  expect(f.calls).toEqual([]);
});
```

  In the existing test `readdress refusals create no job: VM link, …`: delete the `qemu` fixture, its `containers only` assertion and its entry in the final loop, and drop `VM link, ` from the name. This is the one flipped assertion of this task.

- [ ] **Step 2: Run** `npx vitest run test/proxmoxLifecycle.test.js` — expected: the three new tests FAIL (a VM is refused with `containers only`; `expectState` is unknown).

- [ ] **Step 3: Implement** the rules above. Until Task 3 lands, a VM job that reaches `runReaddress` fails at `inspect`; that is fine, the first test only asserts the summary.

- [ ] **Step 4: Run** `npx vitest run test/proxmoxLifecycle.test.js` — expected: PASS, including every existing container test.

- [ ] **Step 5: Update docs** (lifecycle entry: `expectState` and its four answers; `server-routes.md`: the body gains `expectState`) **and commit**: `feat(proxmox): readdress accepts a VM and checks the state the operator confirmed`.

---

### Task 3: The VM job, stopped path

**Files:**
- Modify: `src/server/proxmoxLifecycle.js` (`runReaddress`)
- Test: `test/proxmoxLifecycle.test.js`
- Docs: `docs/architecture/proxmox-netbox.md`

**Interfaces:**
- Consumes: `rewriteIpconfig0`, `describeQemuNet`, `QEMU_NO_CLOUDINIT` (Task 1); `rewriteQemuNet0`, `qemuHasCloudInit`, `parseNet0` (existing); `client.setQemuConfig(node, vmid, params)`; `vmFixture` (Task 2).
- Produces: `runReaddress` handles `job.kind === 'qemu'` for a stopped VM with phases `inspect → allocate-ip → apply → relink → release → verify`. How the function is split between the kinds is the implementer's choice; the container branch's calls, order and messages must not change.

What the VM branch does differently from the container's (spec, "Phases for a VM", steps 1, 4, 5):
- **inspect**: `guestConfig('qemu', …)`; `describeQemuNet` (its throw fails the job); no cloud-init drive → `QEMU_NO_CLOUDINIT`; `bridge` null → `VM net0 has no bridge`. `job.oldIp`/`job.oldVlan`/`job.hostname` from the description. `oldAddr` rule as the container's. Log `# before: <net0> | <ipconfig0 or '(no ipconfig0)'>`.
- **apply**: one `setQemuConfig(node, vmid, { net0: rewriteQemuNet0(pairs, { bridge, vlan: job.vlan }), ipconfig0: rewriteIpconfig0(config.ipconfig0, { ip: res.address, gateway: res.gateway }) })`; a string answer is polled with `pollTask` before the phase advances.
- **relink** failure message: `VM is now set to <new> but the box still points at <old> — edit the box host by hand (<cause>)`.
- `onContainerUp` is not called for a VM that was stopped.

- [ ] **Step 1: Write the failing tests**

```js
test('readdress on a stopped VM: one config write with both keys, relink, release, no power call, no agent call', async () => {
  const f = vmFixture('stopped');
  await f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'stopped' });
  await f.manager._settled('J1');
  expect(f.manager.getJob('J1')).toMatchObject({ status: 'done', phase: 'done', error: null, oldIp: '192.168.1.10/24', oldVlan: 10, oldNetboxIpId: 99, hostname: 'dev-01', ip: '192.168.30.7/24', netboxIpId: 120 });
  expect(f.calls).toEqual([
    'config:qemu:pve:131',
    'prefix:30',
    ['allocate', '192.168.30.0/24', { status: 'active', description: 'tmuxifier: dev-01', dns_name: 'dev-01.lan.example.com' }],
    'unique:192.168.30.7:B1',
    ['set', { net0: 'virtio=BC:24:11:AA:BB:CC,bridge=vmbr0,tag=30', ipconfig0: 'ip=192.168.30.7/24,gw=192.168.30.1' }],
    'relink:192.168.30.7:120',
    'release:99',
    'lookup:192.168.1.10',
    'hook:192.168.1.10->192.168.30.7',
  ]);
  expect(f.forgets).toEqual([['192.168.30.7', undefined], ['192.168.1.10', undefined]]);
});

test('a dhcp VM becomes static and its old address is swept from the box host; IPv6 keys survive', async () => {
  const f = vmFixture('stopped', { config: { ...VM_CONFIG, ipconfig0: 'ip=dhcp,ip6=auto' } });
  await f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'stopped' });
  await f.manager._settled('J1');
  expect(f.manager.getJob('J1')).toMatchObject({ status: 'done', oldIp: null });
  expect(f.calls).toContainEqual(['set', { net0: 'virtio=BC:24:11:AA:BB:CC,bridge=vmbr0,tag=30', ipconfig0: 'ip=192.168.30.7/24,gw=192.168.30.1,ip6=auto' }]);
  expect(f.calls).toContain('lookup:192.168.1.10');
});

test('a VM without a cloud-init drive, without net0 or without a bridge fails at inspect with nothing allocated', async () => {
  const { ide2, ...noDrive } = VM_CONFIG;
  const cases = [[noDrive, 'VM has no cloud-init drive — its address cannot be changed from Tmuxifier'],
    [{ ...VM_CONFIG, net0: undefined }, 'VM has no net0 interface'],
    [{ ...VM_CONFIG, net0: 'virtio=BC:24:11:AA:BB:CC,tag=10' }, 'VM net0 has no bridge']];
  for (const [config, error] of cases) {
    const f = vmFixture('stopped', { config });
    await f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'stopped' });
    await f.manager._settled('J1');
    expect(f.manager.getJob('J1')).toMatchObject({ status: 'error', phase: 'inspect', error });
    expect(f.calls).toEqual(['config:qemu:pve:131']);
  }
});

test('a config write that answers with a task id is polled before the box is relinked', async () => {
  const order = [];
  const f = vmFixture('stopped', { client: {
    setQemuConfig: async () => { order.push('set'); return 'UPID:config'; },
    taskStatus: async (node, upid) => { order.push(`task:${upid}`); return { status: 'stopped', exitstatus: 'OK' }; },
  }, boxStore: { readdressBox: async (id, patch) => { order.push('relink'); return { ...VM_BOX, host: patch.host }; } } });
  await f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'stopped' });
  await f.manager._settled('J1');
  expect(order).toEqual(['set', 'task:UPID:config', 'relink']);
});

test('VM apply failure releases the fresh allocation; VM relink failure releases nothing and says VM', async () => {
  const apply = vmFixture('stopped', { client: { setQemuConfig: async () => { throw new Error('config locked'); } } });
  await apply.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'stopped' });
  await apply.manager._settled('J1');
  expect(apply.manager.getJob('J1')).toMatchObject({ status: 'error', phase: 'apply', error: 'config locked', netboxIpId: null });
  expect(apply.calls.filter((c) => typeof c === 'string' && c.startsWith('release:'))).toEqual(['release:120']);
  const relink = vmFixture('stopped', { boxStore: { readdressBox: async () => { throw new Error('disk write failed'); } } });
  await relink.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'stopped' });
  await relink.manager._settled('J1');
  const job = relink.manager.getJob('J1');
  expect(job).toMatchObject({ status: 'error', phase: 'relink', netboxIpId: 120 });
  expect(job.error).toBe('VM is now set to 192.168.30.7 but the box still points at 192.168.1.10 — edit the box host by hand (disk write failed)');
  expect(relink.calls.filter((c) => typeof c === 'string' && c.startsWith('release:'))).toEqual([]);
});

test('a VM handed the address it already has keeps its fresh allocation out of the old-address sweep', async () => {
  const f = vmFixture('stopped', { config: { ...VM_CONFIG, ipconfig0: 'ip=192.168.30.7/24,gw=192.168.30.1' }, netbox: { findIpsByAddress: async () => [{ id: 120, address: '192.168.30.7/24' }, { id: 55, address: '192.168.30.7/32' }] } });
  await f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'stopped' });
  await f.manager._settled('J1');
  expect(f.calls.filter((c) => typeof c === 'string' && c.startsWith('release:'))).toEqual(['release:99', 'release:55']);
});
```

  (`vmFixture` gains the `boxStore` and `netbox` partial overrides these tests use: each is merged over the fixture's own object.)

- [ ] **Step 2: Run** `npx vitest run test/proxmoxLifecycle.test.js` — expected: the six new tests FAIL at `inspect`.
- [ ] **Step 3: Implement** the VM branch for a stopped VM as described above.
- [ ] **Step 4: Run** `npx vitest run test/proxmoxLifecycle.test.js` — expected: PASS, container tests included.
- [ ] **Step 5: Update** the lifecycle entry in `docs/architecture/proxmox-netbox.md` (VM phases for a stopped VM, the two inspect refusals) **and commit**: `feat(proxmox): re-address a stopped VM through its cloud-init config`.

---

### Task 4: The VM job, running path: shut down, start, confirm

**Files:**
- Modify: `src/server/proxmoxLifecycle.js` (`runReaddress`, `run()`'s catch, the load-time reconcile, the factory options)
- Test: `test/proxmoxLifecycle.test.js`
- Docs: `docs/architecture/proxmox-netbox.md`

**Interfaces:**
- Consumes: Task 3's VM branch; `client.shutdownGuest(kind, node, vmid)` (called with **no** options: no force-stop), `client.startGuest`, `client.qemuAgentInterfaces`, `agentIpv4ForMac`, `macOfNet0('qemu', net0)`, `qemuAgentEnabled`, the existing `pollTask` / `waitForState`.
- Produces: factory option `agentConfirmMs = 90000`. Phases for a VM that was running: `inspect → allocate-ip → shutdown → apply → relink → start → release → verify`.

Behaviour (spec, "Phases for a VM" steps 3, 4, 6 and the failure table):
- **shutdown** (after `allocate-ip`): `shutdownGuest`, `pollTask`, `waitForState(job, 'stopped', shutdownTimeoutMs)`. A failure is rethrown as `VM did not shut down, nothing was changed (<cause>)`, after a best-effort log line `# last seen state: <state>` from one more `inventory.refreshBox` (the VM may have stopped late; the job does not start it). `run()`'s catch releases the fresh allocation for a failure at `shutdown` as it does for `allocate-ip` and `apply`.
- **apply** failure when this job shut the VM down: after the release, start the VM again best-effort and append to the error ` — the VM was started again at its old address` or ` — the VM is stopped: start it from the Guests tab`.
- **relink** failure: the VM is not started; the message of Task 3 gains ` — the VM is stopped`.
- **start** (after `relink`): `startGuest`, `pollTask`, `waitForState(job, 'running')`. A failure is rethrown as `the new address is written and the box points at <new>, but the VM did not start: start it from the Guests tab (<cause>)`.
- **confirm**, still in phase `start`: skipped with a log line when `!qemuAgentEnabled(config)` or the MAC cannot be read. Otherwise poll `qemuAgentInterfaces` every `pollMs` until `agentIpv4ForMac` returns the new address (→ go on, log `# guest agent confirms <new>`) or `agentConfirmMs` has passed. A throwing call or a null answer is "nothing yet". When time is up: the last non-null answer being another address fails the job with `VM started but answers at <seen>, not <new> — its image did not apply the new cloud-init network config; it is on VLAN <vlan> and the box points at <new>`; no answer at all goes on with the log line `# guest agent did not confirm the move within <n>s — releasing the old address anyway`.
- Nothing is released when the job fails at `start`: the log names the kept old record (`# kept NetBox ip <oldNetboxIpId> (<oldIp>): the move was not confirmed`).
- `onContainerUp(boxId)` fires at `verify` for a VM this job restarted.
- **Load-time reconcile**: a readdress job interrupted at `shutdown` with a `netboxIpId` joins `orphaned` (released), and gets the extra log line `# interrupted at shutdown: the VM may have been shut down — nothing was written`. `apply` and later stay chaseable. The chaseable log line says `guest` instead of `container`.

- [ ] **Step 1: Write the failing tests**

```js
test('readdress on a running VM: shutdown before the write, start after the relink, agent confirms, then release', async () => {
  const f = vmFixture('running');
  await f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'running' });
  await f.manager._settled('J1');
  expect(f.manager.getJob('J1')).toMatchObject({ status: 'done', phase: 'done', error: null });
  expect(f.calls).toEqual([
    'config:qemu:pve:131', 'prefix:30',
    ['allocate', '192.168.30.0/24', { status: 'active', description: 'tmuxifier: dev-01', dns_name: 'dev-01.lan.example.com' }],
    'unique:192.168.30.7:B1',
    ['shutdown', null],
    ['set', { net0: 'virtio=BC:24:11:AA:BB:CC,bridge=vmbr0,tag=30', ipconfig0: 'ip=192.168.30.7/24,gw=192.168.30.1' }],
    'relink:192.168.30.7:120',
    'start', 'agent',
    'release:99', 'lookup:192.168.1.10',
    'hook:192.168.1.10->192.168.30.7', 'up:B1',
  ]);
  expect(f.manager.getJob('J1').log).toContain('# guest agent confirms 192.168.30.7');
});

test('a VM that will not shut down is left unwritten and the allocation is released', async () => {
  const f = vmFixture('running', { client: { shutdownGuest: async () => { throw new Error('guest agent timeout'); } } });
  await f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'running' });
  await f.manager._settled('J1');
  expect(f.manager.getJob('J1')).toMatchObject({ status: 'error', phase: 'shutdown', error: 'VM did not shut down, nothing was changed (guest agent timeout)', netboxIpId: null });
  expect(f.calls.filter((c) => Array.isArray(c) && c[0] === 'set')).toEqual([]);
  expect(f.calls.filter((c) => typeof c === 'string' && c.startsWith('release:'))).toEqual(['release:120']);
  expect(f.getStored().host).toBe('192.168.1.10');
});

test('an apply failure on a VM this job shut down releases the allocation and starts the VM again', async () => {
  const f = vmFixture('running', { client: { setQemuConfig: async () => { throw new Error('config locked'); } } });
  await f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'running' });
  await f.manager._settled('J1');
  expect(f.manager.getJob('J1')).toMatchObject({ status: 'error', phase: 'apply', error: 'config locked — the VM was started again at its old address', netboxIpId: null });
  expect(f.calls).toContain('start');
  expect(f.calls.filter((c) => typeof c === 'string' && c.startsWith('release:'))).toEqual(['release:120']);
});

test('a relink failure leaves the VM stopped', async () => {
  const f = vmFixture('running', { boxStore: { readdressBox: async () => { throw new Error('disk write failed'); } } });
  await f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'running' });
  await f.manager._settled('J1');
  expect(f.manager.getJob('J1').error).toBe('VM is now set to 192.168.30.7 but the box still points at 192.168.1.10 — edit the box host by hand (disk write failed) — the VM is stopped');
  expect(f.calls).not.toContain('start');
});

test('a VM that does not start keeps both records with the box at the new address', async () => {
  const f = vmFixture('running', { client: { startGuest: async () => { throw new Error('storage offline'); } } });
  await f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'running' });
  await f.manager._settled('J1');
  const job = f.manager.getJob('J1');
  expect(job).toMatchObject({ status: 'error', phase: 'start', netboxIpId: 120 });
  expect(job.error).toBe('the new address is written and the box points at 192.168.30.7, but the VM did not start: start it from the Guests tab (storage offline)');
  expect(f.calls.filter((c) => typeof c === 'string' && c.startsWith('release:'))).toEqual([]);
  expect(job.log).toContain('# kept NetBox ip 99 (192.168.1.10/24): the move was not confirmed');
  expect(f.getStored().host).toBe('192.168.30.7');
});

test('agent answers: another address when time is up fails and releases nothing; a late new address succeeds', async () => {
  const stuck = vmFixture('running', { agent: () => '192.168.1.10' });
  await stuck.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'running' });
  await stuck.manager._settled('J1');
  expect(stuck.manager.getJob('J1')).toMatchObject({ status: 'error', phase: 'start',
    error: 'VM started but answers at 192.168.1.10, not 192.168.30.7 — its image did not apply the new cloud-init network config; it is on VLAN 30 and the box points at 192.168.30.7' });
  expect(stuck.calls.filter((c) => typeof c === 'string' && c.startsWith('release:'))).toEqual([]);
  let n = 0;
  const late = vmFixture('running', { agent: () => (n++ < 2 ? '192.168.1.10' : '192.168.30.7') });
  await late.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'running' });
  await late.manager._settled('J1');
  expect(late.manager.getJob('J1').status).toBe('done');
});

test('agent silent, unusable or absent: the job goes on, says so, and a disabled agent is never asked', async () => {
  for (const agent of [() => '127.0.0.1', () => '169.254.3.4', () => { throw new Error('QEMU guest agent is not running'); }]) {
    const f = vmFixture('running', { agent });
    await f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'running' });
    await f.manager._settled('J1');
    const job = f.manager.getJob('J1');
    expect(job.status).toBe('done');
    expect(job.log).toContain('guest agent did not confirm the move');
    expect(f.calls).toContain('release:99');
  }
  const wrongNic = vmFixture('running', { client: { qemuAgentInterfaces: async () => ({ result: [{ 'hardware-address': '00:11:22:33:44:55', 'ip-addresses': [{ 'ip-address-type': 'ipv4', 'ip-address': '192.168.1.10' }] }] }) } });
  await wrongNic.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'running' });
  await wrongNic.manager._settled('J1');
  expect(wrongNic.manager.getJob('J1').status).toBe('done');
  const off = vmFixture('running', { config: { ...VM_CONFIG, agent: '0' } });
  await off.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'running' });
  await off.manager._settled('J1');
  expect(off.manager.getJob('J1').status).toBe('done');
  expect(off.calls).not.toContain('agent');
});

test('boot reconcile: a VM readdress interrupted at shutdown is released, at start it is only logged, and nothing is powered', async () => {
  const base = { action: 'readdress', boxId: 'B1', hostId: 'H1', node: 'pve', vmid: 131, kind: 'qemu', status: 'running', log: '', createdAt: '2026-12-13T00:00:00.000Z' };
  const f = vmFixture('stopped', { load: () => [{ ...base, id: 'S', phase: 'shutdown', netboxIpId: 130 }, { ...base, id: 'T', phase: 'start', netboxIpId: 131 }] });
  await f.manager._reconciled();
  expect(f.manager.getJob('S')).toMatchObject({ status: 'interrupted', netboxIpId: null });
  expect(f.manager.getJob('S').log).toContain('# interrupted at shutdown: the VM may have been shut down — nothing was written');
  expect(f.manager.getJob('T')).toMatchObject({ status: 'interrupted', netboxIpId: 131 });
  expect(f.calls.filter((c) => c === 'start' || (Array.isArray(c) && c[0] === 'shutdown'))).toEqual([]);
});
```

  (The fixture's `agent` function is called inside `qemuAgentInterfaces`, so a throwing one makes the call throw. With `agentConfirmMs: 50`, `pollMs: 0` and the no-op `sleep`, bound the wait by wall clock or by a poll count that cannot spin forever; the tests above need at least three polls.)

- [ ] **Step 2: Run** `npx vitest run test/proxmoxLifecycle.test.js` — expected: the eight new tests FAIL (no shutdown or start is called).
- [ ] **Step 3: Implement** the behaviour above.
- [ ] **Step 4: Run** `npx vitest run test/proxmoxLifecycle.test.js` — expected: PASS. The existing test `boot reconcile releases an allocation interrupted at allocate-ip and only logs one interrupted at apply or later` must pass with at most its `container` → `guest` wording adjusted.
- [ ] **Step 5: Update** the lifecycle entry in `docs/architecture/proxmox-netbox.md` (the full VM phase list, what each failure leaves, `agentConfirmMs`, the reconcile rule) **and commit**: `feat(proxmox): re-address a running VM by shut down, write, start, with agent confirmation`.

---

### Task 5: The net route answers for a VM

**Files:**
- Modify: `src/server/server.js` (`GET /api/boxes/:id/proxmox/net`, about line 2037, and its comment)
- Test: `test/server.test.js` (the two tests at about lines 1681 and 1705)
- Docs: `docs/architecture/server-routes.md`

**Interfaces:**
- Consumes: `describeQemuNet`, `qemuHasCloudInit`, `QEMU_NO_CLOUDINIT` (Task 1).
- Produces: for a `qemu` link, `200 { hostname, bridge, vlan, ip, gateway }`; `409 { error: QEMU_NO_CLOUDINIT }`; `409 { error: 'VM has no net0 interface' }`; other codes as today. The container answers do not change.

- [ ] **Step 1: Change the tests.** In `GET /api/boxes/:id/proxmox/net reads the container net0 …`, the stub's `guestConfig` returns by `kind`; replace the VM's `409` assertion (the flipped assertion of this task) and rename the test to end `… and reads a VM through its cloud-init config`:

```js
  // kind === 'qemu' -> { name: 'vm-01', net0: 'virtio=BC:24:11:AA:BB:CC,bridge=vmbr0,tag=20', ipconfig0: 'ip=192.168.20.6/24,gw=192.168.20.1', ide2: 'ceph:vm-200-cloudinit,media=cdrom' }
  const vmRes = await app.inject({ method: 'GET', url: `/api/boxes/${vm.id}/proxmox/net`, headers });
  expect(vmRes.statusCode).toBe(200);
  expect(vmRes.json()).toEqual({ hostname: 'vm-01', bridge: 'vmbr0', vlan: 20, ip: '192.168.20.6/24', gateway: '192.168.20.1' });
  expect(configCalls).toContainEqual(['qemu', 'pve', 200]);
```

  Add to the second test (PVE failure / no net0), with a VM box and stubs returning, in turn, a config without the `ide2` line and one without `net0`:

```js
  expect(noDrive.statusCode).toBe(409);
  expect(noDrive.json().error).toBe('VM has no cloud-init drive — its address cannot be changed from Tmuxifier');
  expect(noNet.statusCode).toBe(409);
  expect(noNet.json().error).toBe('VM has no net0 interface');
```

- [ ] **Step 2: Run** `npx vitest run test/server.test.js -t "proxmox/net"` — expected: FAIL (`409 only containers can be re-addressed`).
- [ ] **Step 3: Implement**: read the config with the link's kind; the VM branch checks `net0`, then the drive, then answers `describeQemuNet(config)`; a throw from the parser stays a 502 as for a container.
- [ ] **Step 4: Run** `npx vitest run test/server.test.js -t "proxmox/net"` — expected: PASS.
- [ ] **Step 5: Update** the route's entry in `docs/architecture/server-routes.md` **and commit**: `feat(proxmox): the guest net route reads a VM's cloud-init network`.

---

### Task 6: Web client: the action, the dialog texts, `expectState`

**Files:**
- Modify: `src/web/proxmoxGuests.ts` (`actionsForGuest` and its comment), `src/web/proxmoxReaddress.ts`, `src/web/proxmox.ts` (`createLifecycleJob`'s spec type gains `expectState?: 'running' | 'stopped'`)
- Test: `test/proxmoxGuests.test.js`, `test/proxmoxReaddress.test.js`
- Docs: `docs/architecture/web-client.md`

**Interfaces:**
- Produces, exported from `proxmoxReaddress.ts` (pure):
  - `readdressNoun(kind: PveGuestKind): 'VM' | 'container'`
  - `readdressWarning(kind: PveGuestKind, state: PveGuestState): string`
  - `readdressSubmitLabel(kind: PveGuestKind, state: PveGuestState): string`

Exact copy (the two container texts are today's, moved verbatim out of the DOM code):

| kind, state | `readdressWarning` |
|---|---|
| `qemu`, `running` | `Proxmox restarts this VM to apply the new VLAN tag and address: every tmux session and agent on it ends. It comes back with new SSH host keys, so other machines that connect to it will warn about a changed key. The old address is released to NetBox once the VM is at the new one.` |
| `qemu`, other | `The new VLAN tag and address are written to the VM and take effect at its next start, when it also generates new SSH host keys. The old address is released to NetBox.` |
| `lxc`, `running` | `Proxmox re-plugs eth0 live with the new VLAN tag and address. Open terminals on this box drop and reconnect at the new address once SSH answers there. The old address is released to NetBox.` |
| `lxc`, other | `The new VLAN tag and address are written to the container config and take effect at its next start. The old address is released to NetBox.` |

`readdressSubmitLabel` is `Restart and re-address` for `qemu` + `running`, `Re-address` otherwise.

- [ ] **Step 1: Write the failing tests**

  `test/proxmoxGuests.test.js`, replacing the `kind: 'qemu'` line at about line 72 (the flipped assertion of this task):

```js
  expect(actionsForGuest({ state: 'running', template: false, kind: 'qemu' })).toEqual(['shutdown', 'stop', 'reboot', 'readdress', 'deprovision']);
  expect(actionsForGuest({ state: 'stopped', template: false, kind: 'qemu' })).toEqual(['start', 'readdress', 'deprovision']);
  expect(actionsForGuest({ state: 'missing', template: false, kind: 'qemu' })).toEqual(['deprovision']);
  expect(actionsForGuest({ state: 'running', template: true, kind: 'qemu' })).toEqual([]);
```

  `test/proxmoxReaddress.test.js`: one test asserting the four `readdressWarning` strings of the table with `toBe`, `readdressNoun('qemu') === 'VM'`, `readdressNoun('lxc') === 'container'`, and the three other `readdressSubmitLabel` combinations returning `Re-address`.

- [ ] **Step 2: Run** `npx vitest run test/proxmoxGuests.test.js test/proxmoxReaddress.test.js` — expected: FAIL.
- [ ] **Step 3: Implement.**
  - `actionsForGuest`: the kind test goes; `readdress` is offered for `running` or `stopped`.
  - Dialog: title `Re-address ${readdressNoun(kind)}`; loading text `Reading the ${noun} interface…`; the failure fallback `Could not read the ${noun} interface`; the warning paragraph and the submit button's text from the two functions (the button's text is restored from `readdressSubmitLabel`, not a literal); the request is `{ boxId, action: 'readdress', vlan, expectState: guest.state }` (the dialog only opens for `running` or `stopped`, narrow the type there). `textContent` only, as today.
  - Update the header comment of `proxmoxReaddress.ts` and the `actionsForGuest` comment: both still say container-only.
- [ ] **Step 4: Run** `npx vitest run test/proxmoxGuests.test.js test/proxmoxReaddress.test.js test/proxmoxWebClient.test.js && npm run typecheck` — expected: PASS, no type errors.
- [ ] **Step 5: Update** `docs/architecture/web-client.md` (the two modules' entries) **and commit**: `feat(ui): Re-address for VMs, with the restart and host-key warning`.

---

### Task 7: Operator docs and the full suite

**Files:**
- Modify: `docs/proxmox.md`, `README.md`, `docs/architecture/security.md`; `CLAUDE.md` and `AGENTS.md` only if the check below finds a stale statement.

- [ ] **Step 1: `docs/proxmox.md`.**
  - The **Re-address** paragraph (about line 424) no longer says containers only. Add the VM behaviour as its own short paragraph, in the guide's voice, stating exactly: a VM needs a cloud-init drive; a running VM is shut down, rewritten and started again, so every tmux session and agent on it ends (about 20 s on the measured cluster, say "well under a minute"); the VM comes back with new SSH host keys, Tmuxifier trusts the new address on first contact as it does a new box, and other machines will warn; a stopped VM takes it at its next start; a `dhcp` VM becomes static; only the IPv4 `ip`/`gw` of `ipconfig0` and the `tag` of `net0` change.
  - Add what each failure leaves, from the spec's failure table, as a short list (will not shut down; did not start; started but answers at another address).
  - Add the image caveat from the spec's "Host keys and the first connection": the key is safe because the image starts SSH after cloud-init; an image that does not could show its old key at the new address, the box is then refused on the changed key, and **Forget host key** clears it.
  - Remove the limit `Re-address is container-only` (about line 178).
- [ ] **Step 2: `README.md`**: the lifecycle sentence at about line 339 covers a VM too.
- [ ] **Step 3: `docs/architecture/security.md`**: beside the existing readdress lines (about lines 74–76), one sentence: a VM's host keys change with the move, and no new `known_hosts` rule exists for it, for the reason in the spec's Approach 1.
- [ ] **Step 4: Check** `grep -n -i 'container' CLAUDE.md AGENTS.md | grep -i 'address'` and `grep -rn -i 'containers only\|container-only\|LXC only' docs/*.md docs/architecture README.md src`. Fix any statement this branch made false; leave point-in-time records under `docs/superpowers/` alone.
- [ ] **Step 5: Run** `npm test`. Expected: typecheck clean, every suite green.
- [ ] **Step 6: Commit**: `docs(proxmox): re-address covers VMs`.

---

## After the tasks (not for a task implementer)

1. **Whole-branch review** before anything is deployed: the container feature's one Critical was only visible across phases. Give the reviewer the spec, this plan and the branch diff, and ask specifically about (a) any path that releases an address a guest may still hold, (b) any path that leaves a VM stopped without saying so, (c) the container path's behaviour.
2. **Live validation**, per the repo's standing workflow (build in the worktree, rsync `dist/` plus changed server files, restart when no job is running, fetch one hashed asset). It needs the operator's go-ahead for a throwaway VM and covers the spec's list: a running VM moved between two VLANs, a stopped VM, the terminal reconnecting at the new address with no host-key prompt, the old NetBox record gone, a container re-address still working, and the dialog refusing after the VM's state is changed behind it.
3. **Ship** with the checklist in `CLAUDE.md` ("Shipping"); the release notes get a `### New` entry and close issue #23.
