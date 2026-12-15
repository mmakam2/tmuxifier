import { test, expect, type Locator, type Page } from '@playwright/test';
import { startFakePve } from '../helpers/fakePve.js';

// The Proxmox hub's VM presets end to end (proxmoxPresets.ts over proxmoxPresetView.ts,
// and the provision job in proxmoxProvision.js). The pure halves are unit-tested; what
// only a browser can show lives here: the Type radios swap in the VM form, a template's
// facts turn into notes under it and a blocking one disables Create, the saved preset is
// tagged VM, and provisioning it clones the template through the real job. Add to HA: the
// checkbox, its blocking note, the refusal of a token that may not add an HA resource,
// the HA call once the box is linked, and what a failed add leaves on the status line.
//
// Everything is the real server and the real store; the only stand-in is the Proxmox
// API itself (helpers/fakePve.js), whose request log is what the clone test reads.
//
// The static address is TEST-NET-1 (RFC 5737), never one a real network could answer,
// so the setup job's ssh wait reaches nothing. That wait and the link phase's
// known_hosts forget use the suite's own known_hosts and key (test/helpers/e2eHost.js),
// never the runner's.

const TEMPLATES = [
  {
    vmid: 9000, name: 'ubuntu-2604-cloud', node: 'pve-a',
    config: {
      name: 'ubuntu-2604-cloud', template: 1, cpu: 'host', agent: '1', cores: 2, memory: 2048,
      boot: 'order=scsi0', scsi0: 'ceph:base-9000-disk-0,size=3584M',
      ide2: 'ceph:vm-9000-cloudinit,media=cdrom', net0: 'virtio=BC:24:11:AA:BB:CC,bridge=vmbr0',
    },
  },
  {
    vmid: 9001, name: 'no-cloud-init', node: 'pve-a',
    config: {
      name: 'no-cloud-init', template: 1, agent: '1', cores: 2, memory: 2048,
      boot: 'order=scsi0', scsi0: 'ceph:base-9001-disk-0,size=3584M',
      net0: 'virtio=BC:24:11:AA:BB:CD,bridge=vmbr0',
    },
  },
];

async function login(page: Page) {
  await page.goto('/');
  await page.fill('#pw', 'e2e');
  await page.click('button:has-text("Unlock")');
  await expect(page.locator('.box .name', { hasText: 'localhost' })).toBeVisible({ timeout: 10000 });
}

// The shared e2e server keeps its store between specs: everything this file makes is
// named e2e-*, and is removed before and after each test. Deleting the box also cancels
// the setup job the provision started.
async function dropE2eState(page: Page) {
  const boxes: { id: string; label: string }[] = await (await page.request.get('/api/boxes')).json();
  for (const b of boxes) if (b.label.startsWith('e2e-vm')) await page.request.delete(`/api/boxes/${b.id}`);
  const presets: { id: string; name: string }[] = await (await page.request.get('/api/proxmox/presets')).json();
  for (const p of presets) if (p.name.startsWith('e2e-')) await page.request.delete(`/api/proxmox/presets/${p.id}`);
  const hosts: { id: string; name: string }[] = await (await page.request.get('/api/proxmox/hosts')).json();
  for (const h of hosts) if (h.name.startsWith('e2e-')) await page.request.delete(`/api/proxmox/hosts/${h.id}`);
}

// Add through the API the way the form would: inspect, then pin what it reports.
async function addHostViaApi(page: Page, name: string, endpoint: string) {
  const inspected = await (await page.request.post('/api/proxmox/inspect', { data: { endpoint } })).json();
  const r = await page.request.post('/api/proxmox/hosts', {
    data: { name, endpoint, tokenId: 'root@pam!e2e', tokenSecret: 'secret', verifyMode: 'pin', fingerprint256: inspected.fingerprint256, defaultNode: null },
  });
  expect(r.ok(), await r.text()).toBe(true);
}

// The hub's key is shown only while a host exists, and that is read at render: reload
// after the host is added, then open the hub on a tab.
async function openHub(page: Page, tab: 'Presets' | 'Provision') {
  await page.reload();
  await expect(page.locator('.box .name', { hasText: 'localhost' })).toBeVisible({ timeout: 10000 });
  await page.click('#proxmox');
  await page.click(`.pve-tab[data-tab="${tab}"]`);
}

// A form control by its exact field caption. getByLabel cannot do it exactly for a
// <select>: the wrapping label's text includes every option's.
function control(scope: Page | Locator, caption: string) {
  const page = 'page' in scope ? scope.page() : scope;   // `has` is matched inside each label
  return scope.locator('label.field')
    .filter({ has: page.locator(':scope > span', { hasText: new RegExp(`^${caption}$`) }) })
    .locator('select, input');
}

async function newVmPreset(page: Page) {
  await page.getByRole('button', { name: '+ New preset' }).click();
  await page.getByRole('radio', { name: 'VM', exact: true }).check();
  // The VM form is in once its template list has loaded.
  await expect(page.getByLabel('Template VM').locator('option')).toHaveText([
    '9000 ubuntu-2604-cloud (pve-a)', '9001 no-cloud-init (pve-a)',
  ]);
}

let pve: Awaited<ReturnType<typeof startFakePve>>;

test.beforeEach(async ({ page }) => {
  pve = await startFakePve({ templates: TEMPLATES });
  await login(page);
  await dropE2eState(page);
  await addHostViaApi(page, 'e2e-pve', pve.endpoint);
});
test.afterEach(async ({ page }) => {
  await dropE2eState(page);
  await pve.close();
});

test('a VM preset shows what will not migrate cleanly, and refuses a template with no cloud-init drive', async ({ page }) => {
  await openHub(page, 'Presets');
  await newVmPreset(page);

  await page.getByLabel('Template VM').selectOption({ label: '9001 no-cloud-init (pve-a)' });
  await expect(page.locator('.pve-notes li.blocks')).toHaveText('This template has no cloud-init drive. A VM cloned from it cannot be given an address or a key.');
  await expect(page.getByRole('button', { name: 'Create', exact: true })).toBeDisabled();

  await page.getByLabel('Template VM').selectOption({ label: '9000 ubuntu-2604-cloud (pve-a)' });
  await expect(page.locator('.pve-notes li')).toHaveText(['CPU type host: live migration only between identical CPUs.']);
  await expect(page.getByRole('button', { name: 'Create', exact: true })).toBeEnabled();

  const storage = control(page, 'Storage');
  await expect(storage.locator('option')).toHaveText(['same as template', 'ceph', 'local-lvm']);
  await storage.selectOption('local-lvm');
  await expect(page.locator('.pve-notes li')).toContainText(['Disk on node-local storage: a live migration copies the disk.']);
});

test('a VM preset saves, is tagged VM, and provisions by cloning', async ({ page }) => {
  await openHub(page, 'Presets');
  await newVmPreset(page);

  await page.getByLabel('Preset Name').fill('e2e-vm');
  await page.getByLabel('Template VM').selectOption({ label: '9000 ubuntu-2604-cloud (pve-a)' });
  const storage = control(page, 'Storage');
  await expect(storage.locator('option')).toHaveText(['same as template', 'ceph', 'local-lvm']);
  await expect(storage).toHaveValue('');
  await expect(page.getByLabel('Bridge')).toHaveValue('vmbr0');
  await page.getByLabel('Disk GiB').fill('20');
  await page.getByLabel('IP mode').selectOption('static');
  await page.getByLabel('CIDR').fill('192.0.2.50/24');
  await page.getByLabel('Gateway').fill('192.0.2.1');
  await page.getByRole('button', { name: 'Create', exact: true }).click();

  await expect(page.locator('.pve-preset-master-row', { hasText: 'e2e-vm' }).locator('.pve-kind-tag')).toHaveText('VM');
  // Saved, the form is the edit form of that preset.
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeVisible();

  await page.click('.pve-tab[data-tab="Provision"]');
  const content = page.locator('.pve-hub .pve-content');
  // The list says which kind each preset is: the option reads the tag, a middle dot, the name.
  await expect(control(content, 'Preset').locator('option', { hasText: 'e2e-vm' })).toHaveText('VM · e2e-vm');
  await control(content, 'Preset').selectOption({ label: 'VM · e2e-vm' });
  // The summary line sits right under the Preset select.
  await expect(content.locator('.pve-sub').first()).toHaveText('VM · clone of ubuntu-2604-cloud · 2c / 2 GiB · disk 20 GiB · static IP');

  await content.getByLabel('Hostname', { exact: true }).fill('e2e-vm-01');
  await content.getByRole('button', { name: 'Provision', exact: true }).click();
  await expect(page.locator('.pve-phase')).toContainText('vmid 131', { timeout: 30_000 });

  // The phase names the vmid from the allocate phase on, so wait for the box the link
  // phase adds: by then every call the job makes has been made.
  await expect.poll(async () => {
    const boxes: { label: string; host: string }[] = await (await page.request.get('/api/boxes')).json();
    return boxes.find((b) => b.label === 'e2e-vm-01')?.host ?? null;
  }, { timeout: 30_000 }).toBe('192.0.2.50');

  const paths = pve.requests.filter((r) => r.method !== 'GET').map((r) => `${r.method} ${r.path}`);
  expect(paths).toEqual(['POST /api2/json/nodes/pve-a/qemu/9000/clone', 'PUT /api2/json/nodes/pve-a/qemu/131/config',
    'PUT /api2/json/nodes/pve-a/qemu/131/resize', 'POST /api2/json/nodes/pve-a/qemu/131/status/start']);
  const configBody = new URLSearchParams(pve.requests.find((r) => r.path.endsWith('/131/config') && r.method === 'PUT')!.body);
  expect(configBody.get('ciupgrade')).toBe('0');
  expect(configBody.get('ipconfig0')).toBe('ip=192.0.2.50/24,gw=192.0.2.1');
  const resizeBody = new URLSearchParams(pve.requests.find((r) => r.path.endsWith('/131/resize'))!.body);
  expect(Object.fromEntries(resizeBody)).toEqual({ disk: 'scsi0', size: '20G' });
});

const HA_LOCAL = 'HA cannot recover a VM whose disk is on node-local storage. Choose shared storage or untick Add to HA.';
const NOT_IN_HA = 'not added to HA: add it in Proxmox (Datacenter → HA)';

// Fills the VM form for an HA preset on the 9000 template and saves it.
async function createHaPreset(page: Page, name: string, cidr: string) {
  await page.getByLabel('Preset Name').fill(name);
  await page.getByLabel('Template VM').selectOption({ label: '9000 ubuntu-2604-cloud (pve-a)' });
  await expect(control(page, 'Storage').locator('option')).toHaveText(['same as template', 'ceph', 'local-lvm']);
  await page.getByLabel('Add to HA').check();
  await page.getByLabel('IP mode').selectOption('static');
  await page.getByLabel('CIDR').fill(cidr);
  await page.getByLabel('Gateway').fill('192.0.2.1');
}

async function provision(page: Page, preset: string, hostname: string) {
  await page.click('.pve-tab[data-tab="Provision"]');
  const content = page.locator('.pve-hub .pve-content');
  await control(content, 'Preset').selectOption({ label: `VM · ${preset}` });
  await content.getByLabel('Hostname', { exact: true }).fill(hostname);
  return content;
}

const boxHost = async (page: Page, label: string) => {
  const boxes: { label: string; host: string }[] = await (await page.request.get('/api/boxes')).json();
  return boxes.find((b) => b.label === label)?.host ?? null;
};
const writes = () => pve.requests.filter((r) => r.method !== 'GET').map((r) => `${r.method} ${r.path}`);

test('a VM preset with Add to HA refuses node-local storage, and its VM is added to HA once linked', async ({ page }) => {
  await openHub(page, 'Presets');
  await newVmPreset(page);
  // Off for a new preset.
  await expect(page.getByLabel('Add to HA')).not.toBeChecked();
  await createHaPreset(page, 'e2e-vm-ha', '192.0.2.51/24');

  const storage = control(page, 'Storage');
  await storage.selectOption('local-lvm');
  await expect(page.locator('.pve-notes li.blocks')).toHaveText(HA_LOCAL);
  await expect(page.getByRole('button', { name: 'Create', exact: true })).toBeDisabled();
  // Unticking lifts the refusal; so does shared storage.
  await page.getByLabel('Add to HA').uncheck();
  await expect(page.locator('.pve-notes li.blocks')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Create', exact: true })).toBeEnabled();
  await page.getByLabel('Add to HA').check();
  await expect(page.getByRole('button', { name: 'Create', exact: true })).toBeDisabled();
  await storage.selectOption('');
  await expect(page.getByRole('button', { name: 'Create', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Create', exact: true }).click();

  // Saved, the edit form of that preset opens with the box still ticked.
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeVisible();
  await expect(page.getByLabel('Add to HA')).toBeChecked();
  const saved: { name: string; ha?: boolean }[] = await (await page.request.get('/api/proxmox/presets')).json();
  expect(saved.find((p) => p.name === 'e2e-vm-ha')?.ha).toBe(true);

  const content = await provision(page, 'e2e-vm-ha', 'e2e-vm-02');
  await expect(content.locator('.pve-sub').first()).toHaveText('VM · clone of ubuntu-2604-cloud · 2c / 2 GiB · disk 20 GiB · static IP · HA');

  // A token that may not add an HA resource is refused before anything is built.
  pve.setTokenPrivileges({ 'VM.Audit': 1 });
  await content.getByRole('button', { name: 'Provision', exact: true }).click();
  await expect(content.locator('.pve-err')).toHaveText('this preset adds the VM to HA, which needs Sys.Console on / for the API token — nothing was provisioned');
  expect(writes()).toEqual([]);

  pve.setTokenPrivileges({ 'Sys.Console': 1 });
  await content.getByRole('button', { name: 'Provision', exact: true }).click();
  await expect.poll(() => boxHost(page, 'e2e-vm-02'), { timeout: 30_000 }).toBe('192.0.2.51');
  // The HA call is the job's last write, after the start and the link.
  await expect.poll(() => writes().at(-1), { timeout: 30_000 }).toBe('POST /api2/json/cluster/ha/resources');
  expect(writes()).toEqual(['POST /api2/json/nodes/pve-a/qemu/9000/clone', 'PUT /api2/json/nodes/pve-a/qemu/131/config',
    'PUT /api2/json/nodes/pve-a/qemu/131/resize', 'POST /api2/json/nodes/pve-a/qemu/131/status/start',
    'POST /api2/json/cluster/ha/resources']);
  const haBody = new URLSearchParams(pve.requests.find((r) => r.path.endsWith('/cluster/ha/resources'))!.body);
  expect(Object.fromEntries(haBody)).toEqual({ sid: 'vm:131', state: 'started', comment: 'e2e-vm-02' });
  expect(pve.haResources()).toEqual([{ sid: 'vm:131', state: 'started', comment: 'e2e-vm-02' }]);
  await expect(page.locator('.pve-log').first()).toContainText('# added to HA as vm:131 (started)');
  await expect(page.locator('.pve-phase')).not.toContainText(NOT_IN_HA);
});

test('a VM that could not be added to HA is still linked, and its status line says so through setup', async ({ page }) => {
  // The vmid the next clone gets already has an HA resource: PVE refuses a second one.
  pve.seedHaResource('vm:131');
  await openHub(page, 'Presets');
  await newVmPreset(page);
  await createHaPreset(page, 'e2e-vm-ha', '192.0.2.52/24');
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeVisible();

  const content = await provision(page, 'e2e-vm-ha', 'e2e-vm-03');
  await content.getByRole('button', { name: 'Provision', exact: true }).click();
  await expect.poll(() => boxHost(page, 'e2e-vm-03'), { timeout: 30_000 }).toBe('192.0.2.52');
  await expect(page.locator('.pve-log').first()).toContainText("# WARNING: the VM was not added to HA: Proxmox API error 500: resource ID 'vm:131' already defined. Add it in Proxmox (Datacenter → HA).", { timeout: 30_000 });
  // The setup job's line replaces the job's own: the note stays on it.
  await expect(page.locator('.pve-phase')).toHaveText(new RegExp(`^vmid 131 · .* · ${NOT_IN_HA.replace(/[()]/g, '\\$&')}`), { timeout: 30_000 });
  const jobs: { hostname: string; status: string; haFailed: boolean }[] = await (await page.request.get('/api/proxmox/provisions')).json();
  expect(jobs.find((j) => j.hostname === 'e2e-vm-03')).toMatchObject({ status: 'done', haFailed: true });
});
