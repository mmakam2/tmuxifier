import { test, expect, type Page, type Locator } from '@playwright/test';

// A box removed in another tab or browser while this tab has it docked (goneBoxes.ts, and
// `closeGoneBoxes` in main.ts). The tab is told nothing: it notices when a status read loses the
// box's entry, reads its box list again, and the pane leaves the stage with one line saying why.
//
// The removal is made with `page.request`, which shares the page's cookie and runs none of its
// code: to the page it is another browser's. The boxes are made on TEST-NET-1 (RFC 5737): they
// never answer, so nothing is opened or ended on the fixture box when they are removed.

const configured = process.env.E2E_BOX_SESSION!;

async function login(page: Page) {
  await page.goto('/');
  await page.fill('#pw', 'e2e');
  await page.click('button:has-text("Unlock")');
  await expect(page.locator('.box .name', { hasText: 'localhost' })).toBeVisible({ timeout: 10000 });
}

const paneOf = (page: Page, label: string): Locator =>
  page.locator('.stage-pane', { has: page.locator('.pane-title', { hasText: new RegExp(`^${label}$`) }) });

const cardNamed = (page: Page, name: string): Locator =>
  page.locator('.layout-card', { has: page.locator('.layout-name', { hasText: new RegExp(`^${name}$`) }) });

async function openManager(page: Page) {
  await page.click('#layouts');
  await expect(page.locator('.modal.layouts-modal')).toBeVisible();
}

async function boxIdOf(page: Page, label: string): Promise<string> {
  const boxes = (await (await page.request.get('/api/boxes')).json()) as { id: string; label: string }[];
  const id = boxes.find((b) => b.label === label)?.id;
  expect(id, `box ${label}`).toBeTruthy();
  return id!;
}

async function addBox(page: Page, label: string, host: string): Promise<string> {
  const made = await page.request.post('/api/boxes', { data: { label, host } });
  expect(made.ok()).toBe(true);
  return ((await made.json()) as { id: string }).id;
}

const removeBox = (page: Page, id: string) => page.request.delete(`/api/boxes/${encodeURIComponent(id)}`);

const goneLine = (label: string) => `${label} is no longer in Tmuxifier. Its pane was closed.`;

test('a box removed in another browser leaves this tab\'s stage by itself, with a line saying why', async ({ page }) => {
  test.setTimeout(180000);
  const label = 'e2e-gone-pane';
  await login(page);
  const goneId = await addBox(page, label, '192.0.2.63');
  try {
    // The status has an entry for the box before this tab reads it: losing that entry is how the
    // tab notices.
    await expect.poll(async () => Object.hasOwn(await (await page.request.get('/api/status')).json(), goneId), { timeout: 60000 }).toBe(true);
    await page.reload();
    await expect(page.locator('.box .name', { hasText: label })).toBeVisible({ timeout: 10000 });
    await page.locator('.box .name', { hasText: 'localhost' }).click();
    await page.getByRole('button', { name: `Dock beside current terminal — ${label}` }).click();
    await expect(page.locator('.stage-pane')).toHaveCount(2);
    await expect(paneOf(page, label)).toHaveCount(1);

    expect((await removeBox(page, goneId)).ok()).toBe(true);

    // Within the server's next sweep and this tab's next status poll (30 s).
    await expect(page.locator('.toast', { hasText: goneLine(label) })).toBeVisible({ timeout: 100000 });
    await expect(page.locator('.stage-pane')).toHaveCount(1);
    await expect(paneOf(page, 'localhost')).toHaveCount(1);
    await expect(page.locator('.box .name', { hasText: label })).toHaveCount(0);
  } finally {
    await removeBox(page, goneId);
  }
});

test('a select over a stage that a removed box has left keeps the Previous stage there was', async ({ page }) => {
  test.setTimeout(120000);
  const label = 'e2e-gone-prev';
  await login(page);
  const goneId = await addBox(page, label, '192.0.2.64');
  try {
    const localId = await boxIdOf(page, 'localhost');
    const saved = await page.request.post('/api/layouts', { data: {
      name: 'Gone solo', focused: 'p1', root: 'p1', panes: { p1: { box: localId, session: configured } },
    } });
    expect(saved.status()).toBe(201);
    await page.reload();
    await expect(page.locator('.box .name', { hasText: label })).toBeVisible({ timeout: 10000 });

    // The stage to keep: localhost beside db-primary, which the select of Gone solo replaces.
    await page.locator('.box .name', { hasText: 'localhost' }).click();
    await page.getByRole('button', { name: 'Dock beside current terminal — db-primary' }).click();
    await expect(page.locator('.stage-pane')).toHaveCount(2);
    await openManager(page);
    const solo = cardNamed(page, 'Gone solo');
    await solo.locator('.layout-pick').click();
    await expect(page.locator('.modal.layouts-modal')).toHaveCount(0);
    await expect(page.locator('.stage-pane')).toHaveCount(1);

    // The box that will go, docked beside what the layout left, and removed in another browser.
    await page.getByRole('button', { name: `Dock beside current terminal — ${label}` }).click();
    await expect(page.locator('.stage-pane')).toHaveCount(2);
    expect((await removeBox(page, goneId)).ok()).toBe(true);
    // This tab reads its box list again, as an add, an edit or an import in it makes it do.
    await page.evaluate(() => window.dispatchEvent(new Event('tmuxifier:boxes-changed')));
    await expect(page.locator('.box .name', { hasText: label })).toHaveCount(0);

    // The layout already on the stage: the select changes nothing, so it keeps nothing new.
    await openManager(page);
    await solo.locator('.layout-pick').click();
    await expect(page.locator('.modal.layouts-modal')).toHaveCount(0);
    await expect(page.locator('.stage-pane')).toHaveCount(1);
    await openManager(page);
    const prev = page.locator('.layout-card.previous');
    await expect(prev.locator('.layout-meta')).toHaveText('2 panes · before Gone solo');
    await prev.locator('.layout-pick').click();
    await expect(page.locator('.modal.layouts-modal')).toHaveCount(0);
    await expect(page.locator('.stage-pane')).toHaveCount(2);
    await expect(paneOf(page, 'localhost')).toHaveCount(1);
    await expect(paneOf(page, 'db-primary')).toHaveCount(1);
  } finally {
    const res = await page.request.get('/api/layouts');
    if (res.ok()) {
      for (const l of (await res.json()) as { id: string; name: string }[]) {
        if (l.name === 'Gone solo') await page.request.delete(`/api/layouts/${encodeURIComponent(l.id)}`);
      }
    }
    await removeBox(page, goneId);
  }
});
