import { test, expect, type Locator, type Page } from '@playwright/test';
import { startFakePve } from '../helpers/fakePve.js';

// The Proxmox hub's VM presets end to end (proxmoxPresets.ts over proxmoxPresetView.ts,
// and the provision job in proxmoxProvision.js). The pure halves are unit-tested; what
// only a browser can show lives here: the Type radios swap in the VM form, a template's
// facts turn into notes under it and a blocking one disables Create, the saved preset is
// tagged VM, and provisioning it clones the template through the real job.
//
// Everything is the real server and the real store; the only stand-in is the Proxmox
// API itself (helpers/fakePve.js), whose request log is what the clone test reads.
//
// The static address is TEST-NET-1 (RFC 5737), never one a real network could answer:
// the e2e server runs with the operator's HOME, so the link phase's known_hosts forget
// and the setup job's ssh wait both act as the operator. Nothing at 192.0.2.50 can
// answer, so no host key is learned, no key is offered, and the forget finds no entry.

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
