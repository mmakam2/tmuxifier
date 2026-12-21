import { test, expect, type Page } from '@playwright/test';
import { startFakePve } from '../helpers/fakePve.js';

// Issue #63: saving a linked box whose guest is shut down used to run setup over ssh and end in a
// red "Setup failed". The route's rule is in test/setupRoutes.test.js and the words in
// test/setupStatus.test.js; what only a browser can show is here: Save keeps the edit, no setup
// panel opens, one neutral line says setup did not run, and the box gets no failed badge.
//
// The real server, store and inventory; only the Proxmox API is a stand-in (helpers/fakePve.js).
// The box's address is TEST-NET-1 (RFC 5737), so a setup that did run would fail, never succeed.

const VMID = 141;
const GUEST = {
  vmid: VMID, name: 'e2e-stopped-vm', node: 'pve-a', status: 'stopped',
  config: { name: 'e2e-stopped-vm', net0: 'virtio=BC:24:11:AA:CC:02,bridge=vmbr0' },
};
const NOTICE = 'Saved. The box is stopped, so setup did not run. Start it and save again to run setup.';

let pve: Awaited<ReturnType<typeof startFakePve>>;
let boxId: string;

async function dropE2eState(page: Page) {
  const boxes: { id: string; label: string }[] = await (await page.request.get('/api/boxes')).json();
  for (const b of boxes) if (b.label.startsWith('e2e-stopped')) await page.request.delete(`/api/boxes/${b.id}`);
  const hosts: { id: string; name: string }[] = await (await page.request.get('/api/proxmox/hosts')).json();
  for (const h of hosts) if (h.name.startsWith('e2e-stopped')) await page.request.delete(`/api/proxmox/hosts/${h.id}`);
}

const row = (page: Page) => page.locator('.box', { has: page.locator('.name', { hasText: /^e2e-stopped-box$/ }) }).first();

async function openEdit(page: Page) {
  await row(page).locator('.edit').click();
  await expect(page.getByRole('heading', { name: 'Edit box' })).toBeVisible();
  return page.locator('.modal.box-modal');
}

async function setupJobs(page: Page) {
  const jobs: { boxId: string; status: string }[] = await (await page.request.get('/api/setup')).json();
  return jobs.filter((j) => j.boxId === boxId);
}

// Every class the setup panel is given from here on, so a panel that opened and closed again
// between two assertions is still seen.
async function watchPanel(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as { panelOpened: boolean };
    w.panelOpened = false;
    const panel = document.getElementById('provision-panel')!;
    new MutationObserver(() => { if (panel.classList.contains('open')) w.panelOpened = true; })
      .observe(panel, { attributes: true, attributeFilter: ['class'] });
  });
  return () => page.evaluate(() => (window as unknown as { panelOpened: boolean }).panelOpened);
}

test.beforeEach(async ({ page }) => {
  pve = await startFakePve({ nodes: ['pve-a'], guests: [GUEST] });
  await page.goto('/');
  await page.fill('#pw', 'e2e');
  await page.click('button:has-text("Unlock")');
  await expect(page.locator('.box .name', { hasText: 'localhost' })).toBeVisible({ timeout: 10000 });
  await dropE2eState(page);
  const inspected = await (await page.request.post('/api/proxmox/inspect', { data: { endpoint: pve.endpoint } })).json();
  const host = await page.request.post('/api/proxmox/hosts', {
    data: { name: 'e2e-stopped-pve', endpoint: pve.endpoint, tokenId: 'root@pam!e2e', tokenSecret: 'secret', verifyMode: 'pin', fingerprint256: inspected.fingerprint256, defaultNode: null },
  });
  expect(host.ok(), await host.text()).toBe(true);
  const box = await page.request.post('/api/boxes', { data: { label: 'e2e-stopped-box', host: '192.0.2.61' } });
  expect(box.ok(), await box.text()).toBe(true);
  boxId = (await box.json()).id;
  const link = await page.request.put(`/api/boxes/${boxId}/proxmox`, {
    data: { hostId: (await host.json()).id, node: 'pve-a', vmid: VMID },
  });
  expect(link.ok(), await link.text()).toBe(true);
  await page.reload();
  await expect(row(page)).toBeVisible({ timeout: 10000 });
});
test.afterEach(async ({ page }) => {
  await dropE2eState(page);
  await pve.close();
});

test('a tag saved on a box whose guest is stopped is kept, with a notice instead of a failed setup', async ({ page }) => {
  const modal = await openEdit(page);
  await expect(modal.locator('.box-pve-association')).toContainText('| stopped');
  await modal.getByLabel('Tag', { exact: true }).fill('e2e-parked');
  const panelOpened = await watchPanel(page);
  await modal.getByRole('button', { name: 'Save' }).click();

  const toast = page.locator('.toast', { hasText: 'setup did not run' });
  await expect(toast).toHaveText(NOTICE);
  await expect(toast).toHaveClass(/toast-info/);
  await expect(page.getByRole('heading', { name: 'Edit box' })).toHaveCount(0);
  expect(await panelOpened()).toBe(false);
  expect(await setupJobs(page)).toEqual([]);
  await expect(row(page)).not.toContainText('setup failed');
  const saved = (await (await page.request.get('/api/boxes')).json()).find((b: { id: string }) => b.id === boxId);
  expect(saved.tags).toEqual(['e2e-parked']);
});

test('the Setup tab says setup will not run before Save, and ticked options start no job', async ({ page }) => {
  const modal = await openEdit(page);
  await modal.getByRole('tab', { name: /^Setup/ }).click();
  await expect(modal.locator('.box-tab-panel:not([hidden]) .setup-hint').first())
    .toHaveText('This box is stopped, so Save will not run setup and nothing ticked here is installed. Start it first.');
  await modal.getByLabel('git', { exact: true }).check();
  await modal.getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('.toast', { hasText: 'setup did not run' })).toHaveText(NOTICE);
  expect(await setupJobs(page)).toEqual([]);
});

test('a guest that started after the box was last read as stopped is set up as before', async ({ page }) => {
  const modal = await openEdit(page);
  await expect(modal.locator('.box-pve-association')).toContainText('| stopped');
  pve.setGuestStatus(VMID, 'running');
  await modal.getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('#provision-panel')).toHaveClass(/open/);
  await expect.poll(async () => (await setupJobs(page)).length).toBe(1);
});
