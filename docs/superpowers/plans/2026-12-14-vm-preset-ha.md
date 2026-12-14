# VM preset "Add to HA" Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A VM preset can say "Add to HA"; a VM provisioned from it is registered as a plain Proxmox HA resource after it is started and linked.

**Architecture:** One boolean on the VM preset record, validated and stored like its other fields. The provision job checks the token's `Sys.Console` privilege at request time and gains one best-effort phase, `ha`, after `link`. Two new PVE client methods and one allowlisting reader carry it; the web form gets one checkbox and one blocking note.

**Tech Stack:** Node ESM server (`src/server/*.js`), TypeScript web client (`src/web/*.ts`), vitest (`environment: 'node'`, no DOM), Playwright e2e against `test/helpers/fakePve.js`.

**Spec:** `docs/superpowers/specs/2026-12-14-vm-preset-ha-design.md`

## Global Constraints

- VM presets only. A container preset with `ha: true` is refused, never dropped.
- The HA call sends exactly `sid`, `state`, `comment`. `sid` is `vm:<vmid>` built from a re-checked integer; `state` is `started` or `stopped` and nothing else.
- A failed HA add never fails the job and never unlinks a box.
- Every request-time refusal ends ` — nothing was provisioned`.
- The required privilege is `Sys.Console` on path `/`.
- Cluster output is untrusted: the permissions answer is read by own key only and never logged.
- Tests use the real modules with injected clients, no mocks of the module under test. vitest has no DOM: logic goes in the pure half (`proxmoxPresetView.ts`), the DOM half only paints.
- Web fetches go through `http.ts` (already true of `proxmox.ts`).
- No real cluster, node, guest names or addresses in any committed file: `pve-a`, `dev-01`, `192.168.1.x`, `192.0.2.x`.
- Never run `npm run build` in the main checkout. Work in a worktree; `npm run typecheck` is the safe check. Do not commit a `node_modules` symlink.
- Conventional-commit messages. A module change updates its entry in `docs/architecture/` in the same commit.

## Review Focus

1. **A permissions answer that is not the documented shape** (`null`, an array, `{ "/": null }`, `"Sys.Console": 0` or `"1"`): read as "privilege absent", a clean 400, never a `TypeError`. Pinned in Task 2.
2. **An HA resource already defined for the vmid** (the operator typed a vmid whose stale HA entry survives): the add fails, the job still ends `done` with the warning. Pinned in Task 3.
3. **A stored record the validator never saw** (a hand-edited container preset with `ha: true`, a VM preset with `ha: 'yes'`): the job acts only on `kind === 'qemu'` and `ha === true`. Pinned in Task 3.
4. **Unticking**: saving an HA preset with the box unticked turns it off, and a preset saved before this field opens unticked. Pinned in Tasks 1 and 4.
5. **A multi-line or very long PVE error** in the warning: the log line stays one line and bounded. Pinned in Task 3.

---

### Task 1: The preset field

**Files:**
- Modify: `src/server/proxmoxValidate.js` (`assertVmPreset`, `assertContainerPreset`)
- Modify: `src/server/proxmoxStore.js` (`normalizePreset`)
- Modify: `docs/architecture/proxmox-netbox.md` (the `proxmoxValidate.js` and `proxmoxStore.js` entries)
- Test: `test/proxmoxValidate.test.js`, `test/proxmoxStore.test.js`

**Interfaces:**
- Produces: a VM preset record always carries `ha: boolean` (`false` when not sent). A container record has no `ha` key.

- [ ] **Step 1: Write the failing tests**

In `test/proxmoxValidate.test.js`, beside the existing VM preset cases (the fixture at line ~214, called `VM` below) and a valid container fixture (`CT`):

```js
test('a VM preset takes ha as a boolean or not at all', () => {
  for (const ha of [true, false, undefined, null]) expect(() => assertPresetInput({ ...VM, ha }, opts)).not.toThrow();
  for (const ha of ['yes', 1, 0, {}]) expect(() => assertPresetInput({ ...VM, ha }, opts)).toThrow('ha must be true or false');
});
test('a container preset cannot be added to HA', () => {
  for (const ha of [false, undefined, null]) expect(() => assertPresetInput({ ...CT, ha }, opts)).not.toThrow();
  for (const ha of [true, 'yes', 1]) expect(() => assertPresetInput({ ...CT, ha }, opts)).toThrow('a container preset cannot be added to HA');
});
```

In `test/proxmoxStore.test.js`, beside the VM preset tests (fixture at line ~188):

```js
test('a VM preset stores ha, false when not sent, and an update can turn it off', async () => {
  const on = await store.addPreset({ ...VM_SPEC, name: 'ha-on', ha: true });
  const plain = await store.addPreset({ ...VM_SPEC, name: 'plain' });
  expect(on.ha).toBe(true);
  expect(plain.ha).toBe(false);
  expect((await store.updatePreset(on.id, { ...VM_SPEC, name: 'ha-on', ha: false })).ha).toBe(false);
});
test('a container preset record has no ha key', async () => {
  expect(Object.hasOwn(await store.addPreset(CT_SPEC), 'ha')).toBe(false);
});
```

Use the fixtures and store construction those files already have; the names above stand for them.

- [ ] **Step 2: Run them, expect failures**

Run: `npx vitest run test/proxmoxValidate.test.js test/proxmoxStore.test.js`
Expected: the four new tests FAIL (no throw; `ha` undefined).

- [ ] **Step 3: Implement**

- `assertVmPreset`: `spec.ha != null && typeof spec.ha !== 'boolean'` throws `ha must be true or false`.
- `assertContainerPreset`: `spec.ha != null && spec.ha !== false` throws `a container preset cannot be added to HA`.
- `normalizePreset`, qemu branch only: `ha: spec.ha === true`.

- [ ] **Step 4: Run them, expect PASS**, then update the two architecture entries (the VM preset's `ha` field; refused on a container preset).

- [ ] **Step 5: Commit**

```bash
git add src/server/proxmoxValidate.js src/server/proxmoxStore.js test/proxmoxValidate.test.js test/proxmoxStore.test.js docs/architecture/proxmox-netbox.md
git commit -m "feat(proxmox): a VM preset can say it is added to HA"
```

---

### Task 2: PVE client methods and the permissions reader

**Files:**
- Modify: `src/server/proxmoxApi.js`
- Modify: `src/server/proxmoxParams.js`
- Modify: `docs/architecture/proxmox-netbox.md` (the `proxmoxApi.js` and `proxmoxParams.js` entries)
- Test: `test/proxmoxApi.test.js`, `test/proxmoxParams.test.js`

**Interfaces:**
- Produces:
  - `client.tokenPermissions(path = '/'): Promise<unknown>` — `GET /access/permissions?path=<path>`; the calling token's own privileges.
  - `client.addHaResource({ vmid: number, state: 'started' | 'stopped', comment?: string }): Promise<unknown>` — `POST /cluster/ha/resources`.
  - `tokenHasRootPrivilege(permissions: unknown, privilege: string): boolean` exported from `proxmoxParams.js`.

- [ ] **Step 1: Write the failing tests**

`test/proxmoxApi.test.js`, in the style of the `cloneQemu` / `resizeQemuDisk` tests there (the injected `request` records what it was given):

```js
test('tokenPermissions reads the calling token\'s privileges on a path', async () => {
  // GET, no body, url ends '/api2/json/access/permissions?path=%2F'
});
test('addHaResource posts sid, state and comment and nothing else', async () => {
  await client.addHaResource({ vmid: 131, state: 'started', comment: 'dev-01' });
  // POST url ends '/api2/json/cluster/ha/resources'
  expect(Object.fromEntries(new URLSearchParams(sent.body))).toEqual({ sid: 'vm:131', state: 'started', comment: 'dev-01' });
  await client.addHaResource({ vmid: 131, state: 'stopped' });
  expect(Object.fromEntries(new URLSearchParams(sent.body))).toEqual({ sid: 'vm:131', state: 'stopped' });
});
test('addHaResource rejects a bad vmid, state or comment before any request', async () => {
  for (const arg of [
    { vmid: 99, state: 'started' }, { vmid: '131', state: 'started' }, { vmid: 131.5, state: 'started' },
    { vmid: 131, state: 'enabled' }, { vmid: 131, state: 'ignored' }, { vmid: 131 },
    { vmid: 131, state: 'started', comment: 'two words' }, { vmid: 131, state: 'started', comment: 'a\nb' },
    { vmid: 131, state: 'started', comment: 'x'.repeat(64) }, undefined,
  ]) await expect(client.addHaResource(arg)).rejects.toThrow(/^invalid proxmox /);
  expect(requests).toEqual([]);
});
```

`test/proxmoxParams.test.js`:

```js
test('tokenHasRootPrivilege reads one privilege on "/" and nothing else', () => {
  expect(tokenHasRootPrivilege({ '/': { 'Sys.Console': 1 } }, 'Sys.Console')).toBe(true);
  expect(tokenHasRootPrivilege({ '/': { 'Sys.Console': true } }, 'Sys.Console')).toBe(true);
  for (const answer of [null, undefined, 'x', [], {}, { '/': null }, { '/': [] }, { '/': { 'Sys.Console': 0 } },
    { '/': { 'Sys.Console': '1' } }, { '/': { 'VM.Audit': 1 } }, { '/vms': { 'Sys.Console': 1 } },
    Object.create({ '/': { 'Sys.Console': 1 } })]) expect(tokenHasRootPrivilege(answer, 'Sys.Console')).toBe(false);
  expect(tokenHasRootPrivilege({ '/': Object.create({ 'Sys.Console': 1 }) }, 'Sys.Console')).toBe(false);
});
```

- [ ] **Step 2: Run them, expect failures**

Run: `npx vitest run test/proxmoxApi.test.js test/proxmoxParams.test.js`
Expected: FAIL, `client.addHaResource is not a function` / `tokenHasRootPrivilege is not a function`.

- [ ] **Step 3: Implement**

- `tokenPermissions`: `call('GET', '/access/permissions', { path })` (GET parameters already go to the query string).
- `addHaResource`: `async`, like the other guarded qemu methods. Guards beside `vmidSeg`: the vmid through `vmidSeg`; a state guard over the closed list `['started', 'stopped']` throwing `invalid proxmox HA state: <json>`; a comment guard that accepts absent, else requires `isGuestName` (import from `proxmoxValidate.js`) and throws `invalid proxmox HA comment: <json>`. The `vm:` prefix is a constant in the method.
- `tokenHasRootPrivilege`: `Object.hasOwn` at both levels, plain non-array objects only, value `=== 1 || === true`.

- [ ] **Step 4: Run them, expect PASS**, then update the two architecture entries.

- [ ] **Step 5: Commit**

```bash
git add src/server/proxmoxApi.js src/server/proxmoxParams.js test/proxmoxApi.test.js test/proxmoxParams.test.js docs/architecture/proxmox-netbox.md
git commit -m "feat(proxmox): client calls for a token's privileges and an HA resource"
```

---

### Task 3: The provision job

**Files:**
- Modify: `src/server/proxmoxProvision.js`
- Modify: `docs/architecture/proxmox-netbox.md` (the `proxmoxProvision.js` entry)
- Test: `test/proxmoxProvision.test.js`

**Interfaces:**
- Consumes: `client.tokenPermissions('/')`, `client.addHaResource({ vmid, state, comment })`, `tokenHasRootPrivilege` (Task 2); `preset.ha` (Task 1).
- Produces: job fields `ha: true`, `haAdded: boolean`, `haFailed: boolean` (present only on a job from a VM preset with `ha === true`); phase `'ha'`; `summary(j).haFailed: boolean` on every summary (`false` when absent).

- [ ] **Step 1: Extend the test harness**

In `vmClient` (line ~676): add `addHaResource: null` to `defaults` so it is recorded in `calls`, and a `tokenPermissions` read that pushes `['tokenPermissions', path]` onto `reads` and answers `answers.tokenPermissions` (called when a function) or `{ '/': { 'Sys.Console': 1 } }`. Add `const PRESET_VM_HA = { ...PRESET_VM, ha: true };`.

- [ ] **Step 2: Write the failing tests**

```js
test('an HA preset: the VM is added to HA after the box is linked, before the address check', async () => {
  let boxesAtAdd = null;
  const h = vmHarness({ preset: PRESET_VM_HA, agentCheckMs: 0, client: {
    cloneConfig: { ...CLONE_CONFIG, agent: '1' },
    answers: { addHaResource: () => { boxesAtAdd = h.boxStore.added.length; return null; } } } });
  const job = await h.mgr.createProvision({ presetId: 'v1', hostname: 'dev-01', setupOptions: SETUP });
  await h.mgr._settled(job.id);
  const names = h.calls.map((c) => c[0]);
  expect(h.calls.find((c) => c[0] === 'addHaResource')).toEqual(['addHaResource', { vmid: 131, state: 'started', comment: 'dev-01' }]);
  expect(names.indexOf('addHaResource')).toBeGreaterThan(names.indexOf('startGuest'));
  expect(names.indexOf('addHaResource')).toBeLessThan(names.indexOf('qemuAgentInterfaces'));
  expect(boxesAtAdd).toBe(1);
  expect(h.setups).toHaveLength(1);
  expect(h.mgr.getProvision(job.id)).toMatchObject({ status: 'done', phase: 'done', ha: true, haAdded: true, haFailed: false });
  expect(h.mgr.getProvision(job.id).log).toContain('# added to HA as vm:131 (started)\n');
  expect(h.mgr.listProvisions()[0].haFailed).toBe(false);
});

test('an HA preset that does not start its VM adds it as stopped', async () => {
  // preset { ...PRESET_VM_HA, startAfterCreate: false, diskGiB: 4 }
  // addHaResource called with { vmid: 131, state: 'stopped', comment: 'dev-01' }; log contains '(stopped)'
});

test('a preset without ha never asks about HA', async () => {
  // PRESET_VM: no 'addHaResource' in calls, no ['tokenPermissions', '/'] in reads,
  // the job has no `ha` key, listProvisions()[0].haFailed === false
});

test('only a VM preset whose ha is exactly true is added to HA', async () => {
  // { ...PRESET_VM, ha: 'yes' } → no addHaResource call
  // a container preset record carrying ha: true (makeStore({ ...PRESET_STATIC, ha: true }), okClient plus a
  // recording addHaResource) → never called, job done
});

test('a failed HA add warns, sets haFailed and leaves a finished job and a linked box', async () => {
  const h = vmHarness({ preset: PRESET_VM_HA, client: { answers: {
    addHaResource: () => { throw new Error("Proxmox API error 500: resource ID 'vm:131'\nalready defined"); } } } });
  const job = await h.mgr.createProvision({ presetId: 'v1', hostname: 'dev-01', setupOptions: SETUP });
  await h.mgr._settled(job.id);
  const done = h.mgr.getProvision(job.id);
  expect(done).toMatchObject({ status: 'done', phase: 'done', error: null, haAdded: false, haFailed: true, boxId: 'box-1' });
  expect(done.log).toContain("# WARNING: the VM was not added to HA: Proxmox API error 500: resource ID 'vm:131' already defined. Add it in Proxmox (Datacenter → HA).\n");
  expect(h.setups).toHaveLength(1);
  expect(h.mgr.listProvisions()[0].haFailed).toBe(true);
});

test('the HA warning bounds a long cause to 300 characters', async () => {
  // addHaResource throws new Error('x'.repeat(1000)); the log's WARNING line contains exactly 300 x
});

test('a VM that linked no box is still added to HA', async () => {
  // { ...PRESET_VM_DHCP, ha: true }, leaseTimeoutMs: 0, no agent answer:
  // job { needsHost: true, haAdded: true, status: 'done' }, addHaResource called once
});

test.each([
  ['lacks Sys.Console', () => ({ '/': { 'VM.Audit': 1 } }),
    /^this preset adds the VM to HA, which needs Sys\.Console on \/ for the API token — nothing was provisioned$/],
  ['answers nothing usable', () => null,
    /^this preset adds the VM to HA, which needs Sys\.Console on \/ for the API token — nothing was provisioned$/],
  ['cannot be read', () => { throw new Error('Proxmox token lacks permission (403)'); },
    /^could not read the API token's permissions: Proxmox token lacks permission \(403\) — nothing was provisioned$/],
])('an HA preset is refused before anything is built when the token %s', async (_name, tokenPermissions, message) => {
  const h = vmHarness({ preset: PRESET_VM_HA, client: { answers: { tokenPermissions } } });
  await expect(h.mgr.createProvision({ presetId: 'v1', hostname: 'dev-01' })).rejects.toThrow(message);
  expect(h.calls).toEqual([]);
  expect(h.mgr.listProvisions()).toEqual([]);
});

test('the template is checked before the token: a renamed template is what the refusal names', async () => {
  // resources: the 9000 row renamed 'other', tokenPermissions answering {}: rejects with the "no longer named" message
});

test.each([
  ['in ha with no box', { phase: 'ha', boxId: null, ha: true }, '# VM vmid 131 may exist on node pve-b\n# interrupted before the VM was confirmed in HA: check it in Proxmox (Datacenter → HA)\n'],
  ['in ha with a box', { phase: 'ha', boxId: 'B1', ha: true }, '# interrupted before the VM was confirmed in HA: check it in Proxmox (Datacenter → HA)\n'],
  ['in link with a box', { phase: 'link', boxId: 'B1', ha: true }, '# interrupted before the VM was confirmed in HA: check it in Proxmox (Datacenter → HA)\n'],
  ['after the add was recorded', { phase: 'ha', boxId: 'B1', ha: true, haAdded: true }, ''],
  ['after the add failed', { phase: 'ha', boxId: 'B1', ha: true, haFailed: true }, ''],
  ['with no ha asked', { phase: 'link', boxId: 'B1' }, ''],
])('an HA job interrupted %s', (_name, fields, log) => {
  const rows = [{ id: 'j1', kind: 'qemu', status: 'running', vmid: 131, node: 'pve-b', templateNode: 'pve-a', log: '', createdAt: 'now', ...fields }];
  const { mgr } = vmHarness({ load: () => rows });
  expect(mgr.getProvision('j1')).toMatchObject({ status: 'interrupted', log });
});
```

- [ ] **Step 3: Run them, expect failures**

Run: `npx vitest run test/proxmoxProvision.test.js`
Expected: the new tests FAIL; every existing test still PASSES (the existing `'a VM job interrupted in %s'` list stays as it is).

- [ ] **Step 4: Implement**

- `createProvision`, qemu branch, after the disk-size check and only when `preset.ha === true`: read `client.tokenPermissions('/')` (a throw becomes the "could not read" message), then `tokenHasRootPrivilege(answer, 'Sys.Console')`.
- Job record: `...(kind === 'qemu' && preset.ha === true ? { ha: true, haAdded: false, haFailed: false } : {})`.
- `summary(j)`: add `haFailed: j.haFailed === true`.
- `async function addToHa(j, client, preset)`: sets `j.phase = 'ha'`, persists, calls `client.addHaResource({ vmid: j.vmid, state: preset.startAfterCreate ? 'started' : 'stopped', comment: j.hostname })`, records `haAdded` or `haFailed`, appends the success or the WARNING line, persists. It never throws. The cause in the WARNING is `String(e?.message || e).replace(/\s+/g, ' ').slice(0, 300)`.
- `run()`: call `addToHa` when `j.ha === true`, in the linked branch right after the `startSetup` block and before the `checkVmAddress` block, and in the `else` branch after `j.needsHost = true`.
- `VM_LEFT_PHASES` gains `'ha'`.
- Boot reconcile, after the existing `noteVmMayExist` line: for a job that was active, `kind === 'qemu'`, `ha === true`, neither `haAdded` nor `haFailed`, and (`phase === 'ha'` or `boxId`), append `# interrupted before the VM was confirmed in HA: check it in Proxmox (Datacenter → HA)\n`.

- [ ] **Step 5: Run the file, expect PASS**; update the `proxmoxProvision.js` architecture entry (the request-time privilege check, the `ha` phase and where it sits, that it never fails the job, the reconcile line).

- [ ] **Step 6: Commit**

```bash
git add src/server/proxmoxProvision.js test/proxmoxProvision.test.js docs/architecture/proxmox-netbox.md
git commit -m "feat(proxmox): a VM from an HA preset is added to HA once it is linked"
```

---

### Task 4: The web client

**Files:**
- Modify: `src/web/proxmox.ts` (types)
- Modify: `src/web/proxmoxPresetView.ts`, `src/web/presetSummary.ts`
- Modify: `src/web/proxmoxPresets.ts` (`vmBody`), `src/web/proxmoxUi.ts` (the status line at line ~245)
- Modify: `test/helpers/fakePve.js`, `test/e2e/proxmoxVmPreset.spec.ts`
- Modify: `docs/architecture/web-client.md` (the entries of the modules above, where they list what the module decides)
- Test: `test/proxmoxPresetView.test.js`, `test/presetSummary.test.js`

**Interfaces:**
- Consumes: the preset's `ha` (Task 1); `ProvisionSummary.haFailed` and phase `'ha'` (Task 3).
- Produces:
  - `PveQemuPreset.ha: boolean`; `ProvisionPhase` includes `'ha'`; `ProvisionSummary.haFailed: boolean`.
  - `VmNoteInput.ha: boolean`, `VmPresetForm.ha: boolean`, `VmPresetSpec.ha: boolean`.
  - `provisionStatusLine(job: Pick<ProvisionJob, 'status' | 'phase' | 'vmid' | 'error' | 'haFailed'>): string` in `proxmoxPresetView.ts`.

Read `DESIGN.md` before touching the form.

- [ ] **Step 1: Write the failing unit tests**

`test/proxmoxPresetView.test.js` (the file's `notes(over)` helper gains `ha: false` in its defaults):

```js
const HA_LOCAL = 'HA cannot recover a VM whose disk is on node-local storage. Choose shared storage or untick Add to HA.';
test('Add to HA refuses a disk known to be on node-local storage', () => {
  expect(notes({ ha: true, storageShared: false })).toContainEqual({ text: HA_LOCAL, blocks: true });
  // the template's own local disk, storage "same as template"
  expect(notes({ ha: true, storageShared: null, facts: { ...FACTS, bootDisk: { ...FACTS.bootDisk, shared: false } } })).toContainEqual({ text: HA_LOCAL, blocks: true });
  for (const over of [{ ha: false, storageShared: false }, { ha: true, storageShared: true }, { ha: true, storageShared: null }])
    expect(notes(over).map((n) => n.text)).not.toContain(HA_LOCAL);
});
test('buildVmPresetSpec sends the form\'s ha, not the edited preset\'s', () => {
  // form { ...FORM, ha: true, editing: null } → spec.ha === true
  // form { ...FORM, ha: false, editing: { ...EDITING } } → spec.ha === false
});
test('provisionStatusLine', () => {
  expect(provisionStatusLine({ status: 'running', phase: 'ha', vmid: 131, error: null, haFailed: false })).toBe('RUNNING · ha · vmid 131');
  expect(provisionStatusLine({ status: 'error', phase: 'create', vmid: null, error: 'boom', haFailed: false })).toBe('ERROR · create · boom');
  expect(provisionStatusLine({ status: 'done', phase: 'done', vmid: 131, error: null, haFailed: true }))
    .toBe('DONE · done · vmid 131 · not added to HA: add it in Proxmox (Datacenter → HA)');
});
```

(`FACTS.bootDisk.shared` is `true` in that file's fixture, which the third `notes` case relies on; check it and adjust the fixture spread if not.)

`test/presetSummary.test.js`:

```js
test('a VM preset that is added to HA says so last', () => {
  // the file's VM fixture with ha: true → its existing summary string + ' · HA'; with ha: false → unchanged
});
```

- [ ] **Step 2: Run them, expect failures**

Run: `npx vitest run test/proxmoxPresetView.test.js test/presetSummary.test.js`

- [ ] **Step 3: Implement the pure half**

- Types as listed under Interfaces.
- `vmPresetNotes`: after the existing local-storage `inform`, `if (i.ha && shared === false) block(HA_LOCAL text)`.
- `buildVmPresetSpec`: `ha: f.ha`.
- `provisionStatusLine`: the expression `proxmoxUi.ts` builds inline today, plus the `haFailed` suffix.
- `presetSummary`: a qemu preset with `ha` pushes `'HA'` as the last part.

Run the two files again: PASS. Run `npm run typecheck`: the only errors are the two call sites the next step fixes.

- [ ] **Step 4: Implement the DOM half**

- `vmBody`: one checkbox, label text exactly `Add to HA`, initial `editing?.ha ?? false`, in a group titled `High availability` placed after `Resources`, with this line under it: `Restarted on another node if its node fails. Live-migrated off a node that is shut down, when the cluster's HA shutdown policy is migrate.` Its `change` calls `syncNotes`. `syncNotes` passes `ha: <checked>` to `vmPresetNotes`; `buildSpec` passes `ha: <checked>` to `buildVmPresetSpec`.
- `proxmoxUi.ts`: `phase.textContent = provisionStatusLine(job)`.

Run: `npm run typecheck` → no errors. Run: `npx vitest run` → all green (`test/webHttp.test.js` included).

- [ ] **Step 5: e2e**

`test/helpers/fakePve.js`: answer `GET /api2/json/access/permissions` with `{ data: { '/': tokenPrivileges } }` (new option `tokenPrivileges`, default `{ 'Sys.Console': 1 }`) and `POST /api2/json/cluster/ha/resources` with `{ data: null }`, both logged in `requests` like every other call.

`test/e2e/proxmoxVmPreset.spec.ts`, one new test, `'a VM preset with Add to HA refuses node-local storage, and its VM is added to HA once linked'`:
- new VM preset `e2e-vm-ha`, template 9000, tick `Add to HA`; choose storage `local-lvm` → `.pve-notes li.blocks` contains the HA note and `Create` is disabled; back to `same as template` → enabled;
- static `192.0.2.51/24`, gateway `192.0.2.1`, create; on the Provision tab the summary line ends ` · static IP · HA`;
- provision `e2e-vm-02`; wait for the box at `192.0.2.51` as the existing test does, then `expect.poll` until the last non-GET path is `POST /api2/json/cluster/ha/resources`, and its body is `{ sid: 'vm:131', state: 'started', comment: 'e2e-vm-02' }`;
- the existing clone test's exact path list is unchanged (its preset has no HA).

Run: `npx playwright test test/e2e/proxmoxVmPreset.spec.ts`
Expected: 3 passed.

- [ ] **Step 6: Update `docs/architecture/web-client.md`, then commit**

```bash
git add src/web test/proxmoxPresetView.test.js test/presetSummary.test.js test/helpers/fakePve.js test/e2e/proxmoxVmPreset.spec.ts docs/architecture/web-client.md
git commit -m "feat(ui): Add to HA on the VM preset form"
```

---

### Task 5: The MCP line and the guides

**Files:**
- Modify: `src/mcp/shape.js` (`presetsText`)
- Modify: `docs/mcp.md` (the `list_presets` row), `docs/architecture/android-mcp.md` (if it describes the preset line)
- Modify: `docs/proxmox.md`
- Test: `test/mcpShape.test.js`

- [ ] **Step 1: Write the failing test**

In the existing `'scriptsText, presetsText and guestsText render their lists'` test: the VM preset fixture with `ha: true` renders its current line plus a trailing ` ha`; with `ha: false`, `'yes'` or absent the line is unchanged.

- [ ] **Step 2: Run it (FAIL), implement** (`p.ha === true` appends ` ha` to the VM line only), **run it (PASS).**

Run: `npx vitest run test/mcpShape.test.js`

- [ ] **Step 3: `docs/proxmox.md`**

- Step 1 (API token): an HA preset needs `Sys.Console` on `/`, which `PVEVMAdmin` + `PVEAuditor` do not include; a custom role holding only `Sys.Console`, granted on `/`, is enough. State it as PVE's documented requirement.
- "VM presets": add **Add to HA** to the field list; the note table gains the HA note with **Save refused.**, and the sentence above the table says four notes refuse Save.
- A new subsection `### VMs in Proxmox HA` after "VM presets":
  - what is added: a plain HA resource `vm:<vmid>`, state `started` (or `stopped` for a preset that does not start its VM), the hostname as its comment, every other setting the cluster's default, no rule;
  - what HA then does: after a node failure the VM is started again on another node, a fresh boot, so what ran in it (its tmux sessions included) restarts; before a planned node shutdown it is live-migrated, when the datacenter's HA shutdown policy is `migrate`;
  - it needs storage every node reaches;
  - when it is added (after the box is linked) and what a failed add looks like: the job still finishes, the status line reads `not added to HA: add it in Proxmox (Datacenter → HA)`, the log has the cause;
  - deprovision removes the HA resource with the VM.
- Placeholders only.

- [ ] **Step 4: Run the whole suite**

Run: `npm test`
Expected: typecheck clean, vitest all green.

- [ ] **Step 5: Commit**

```bash
git add src/mcp/shape.js test/mcpShape.test.js docs/mcp.md docs/proxmox.md docs/architecture/android-mcp.md
git commit -m "docs(proxmox): VMs in HA, and the MCP preset line names it"
```

---

### Task 6: Live walk (needs the operator)

Not a TDD task. It uses the live app and one throwaway VM on a real cluster. **Ask the operator before creating the VM; an earlier go-ahead for another build does not count.** Wait until no setup, provision, lifecycle, fleet, voice-install or apk-build job is `running` before any restart.

**Files:**
- Create: `docs/superpowers/specs/2026-12-14-vm-preset-ha-facts.md` (what was measured, placeholders only)
- Modify: `docs/proxmox.md` wherever a measurement changes what the guide says

- [ ] **Step 1: Deploy the candidate** as `CLAUDE.md` "Shipping" describes: `npm run build` in the worktree, `rsync -a --delete <worktree>/dist/ ./dist/` plus the changed server files, restart, then fetch one hashed asset and check its content-type.

- [ ] **Step 2: In a real browser**: the VM preset form shows **Add to HA**; ticking it with a node-local storage refuses Save; an existing VM preset opens unticked.

- [ ] **Step 3: Provision one VM from an HA preset** and record: what `POST /cluster/ha/resources` answered; the HA resource (`state`, `comment`); that the VM stayed on its node; the job's log line.

- [ ] **Step 4: From the Guests tab, in order**: Shutdown (the task, the wait, HA leaves it stopped); Start (which node it lands on with rebalance-on-start, and what the job and the Guests row then show); Re-address while running; Deprovision (the HA resource is gone, the NetBox record released).

- [ ] **Step 5: Write the facts doc.** Any result that contradicts the spec goes back to the operator before anything else is changed.

- [ ] **Step 6: Commit the facts doc and any guide correction**

```bash
git add docs/superpowers/specs/2026-12-14-vm-preset-ha-facts.md docs/proxmox.md
git commit -m "docs(proxmox): HA facts measured on PVE 9"
```

Merging, the version bump and the release are the operator's call after the walk (`superpowers:finishing-a-development-branch`). The release notes need an *Upgrading* line: a token built from the guide's two roles needs `Sys.Console` on `/` before an HA preset will provision.
