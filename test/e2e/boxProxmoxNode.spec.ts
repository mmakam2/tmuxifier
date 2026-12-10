import { test, expect, type Locator, type Page } from '@playwright/test';
import { startFakePve } from '../helpers/fakePve.js';

// Edit Box's Proxmox section against a guest that moves (issue #25). The section used to
// be built once from the box's stored link, which the server moves only when its
// inventory next looks: a migrated guest kept its old node on screen until the tab was
// reloaded. The pure half (the summary line) is in test/proxmoxAssociation.test.js and
// the route in test/proxmoxRoutes.test.js; what only a browser can show lives here: the
// section names the node the guest is on now, repaints while it stays open, and hands
// the picker the link as it stands.
//
// Everything is the real server and the real store; the only stand-in is the Proxmox
// API itself (helpers/fakePve.js), whose moveGuest() is the migration. The guest is
// stopped, so the status sweep never tries to reach the box, and its address is
// TEST-NET-1 (RFC 5737), which no real network answers.

const VMID = 140;
const GUEST = {
  vmid: VMID, name: 'e2e-node-vm', node: 'pve-a', status: 'stopped',
  config: { name: 'e2e-node-vm', net0: 'virtio=BC:24:11:AA:CC:01,bridge=vmbr0' },
};

async function login(page: Page) {
  await page.goto('/');
  await page.fill('#pw', 'e2e');
  await page.click('button:has-text("Unlock")');
  await expect(page.locator('.box .name', { hasText: 'localhost' })).toBeVisible({ timeout: 10000 });
}

// The shared e2e server keeps its store between specs: everything this file makes is
// named e2e-node*, and is removed before and after each test.
async function dropE2eState(page: Page) {
  const boxes: { id: string; label: string }[] = await (await page.request.get('/api/boxes')).json();
  for (const b of boxes) if (b.label.startsWith('e2e-node')) await page.request.delete(`/api/boxes/${b.id}`);
  const hosts: { id: string; name: string }[] = await (await page.request.get('/api/proxmox/hosts')).json();
  for (const h of hosts) if (h.name.startsWith('e2e-node')) await page.request.delete(`/api/proxmox/hosts/${h.id}`);
}

async function openEdit(page: Page) {
  await page.locator('.box', { has: page.locator('.name', { hasText: /^e2e-node-box$/ }) }).first().locator('.edit').click();
  await expect(page.getByRole('heading', { name: 'Edit box' })).toBeVisible();
  return page.locator('.modal.box-modal .box-pve-association');
}

// A picker control by its exact field caption. getByLabel cannot do it exactly for a
// <select>: the wrapping label's text includes every option's.
function control(scope: Locator, caption: string) {
  return scope.locator('label.field')
    .filter({ has: scope.page().locator(':scope > span', { hasText: new RegExp(`^${caption}$`) }) })
    .locator('select');
}

let pve: Awaited<ReturnType<typeof startFakePve>>;

test.beforeEach(async ({ page }) => {
  pve = await startFakePve({ nodes: ['pve-a', 'pve-b'], guests: [GUEST] });
  await login(page);
  await dropE2eState(page);
  // Add the host the way the form would: inspect, then pin what it reports.
  const inspected = await (await page.request.post('/api/proxmox/inspect', { data: { endpoint: pve.endpoint } })).json();
  const host = await page.request.post('/api/proxmox/hosts', {
    data: { name: 'e2e-node-pve', endpoint: pve.endpoint, tokenId: 'root@pam!e2e', tokenSecret: 'secret', verifyMode: 'pin', fingerprint256: inspected.fingerprint256, defaultNode: null },
  });
  expect(host.ok(), await host.text()).toBe(true);
  const box = await page.request.post('/api/boxes', { data: { label: 'e2e-node-box', host: '192.0.2.60' } });
  expect(box.ok(), await box.text()).toBe(true);
  const link = await page.request.put(`/api/boxes/${(await box.json()).id}/proxmox`, {
    data: { hostId: (await host.json()).id, node: 'pve-a', vmid: VMID },
  });
  expect(link.ok(), await link.text()).toBe(true);
  await page.reload();
  await expect(page.locator('.box .name', { hasText: 'e2e-node-box' })).toBeVisible({ timeout: 10000 });
});
test.afterEach(async ({ page }) => {
  await dropE2eState(page);
  await pve.close();
});

test('Edit Box left open across a migration shows the new node, and the picker opens on it', async ({ page }) => {
  const section = await openEdit(page);
  await expect(section).toContainText('e2e-node-pve | pve-a | VM | VMID 140 | e2e-node-vm | stopped');

  pve.moveGuest(VMID, 'pve-b');
  // No reload and no reopen: the open summary asks again by itself.
  await expect(section).toContainText('e2e-node-pve | pve-b | VM | VMID 140 | e2e-node-vm | stopped', { timeout: 25000 });

  await section.getByRole('button', { name: 'Change association' }).click();
  await expect(control(section, 'Node')).toHaveValue('pve-b');
  await expect(control(section, 'Guest')).toHaveValue(`qemu:${VMID}`);
  await page.getByRole('button', { name: 'Cancel' }).click();
});

test('Edit Box opened right after a migration names the new node', async ({ page }) => {
  pve.moveGuest(VMID, 'pve-b');
  const section = await openEdit(page);
  await expect(section).toContainText('e2e-node-pve | pve-b | VM | VMID 140 | e2e-node-vm | stopped');
  await page.getByRole('button', { name: 'Cancel' }).click();
});
