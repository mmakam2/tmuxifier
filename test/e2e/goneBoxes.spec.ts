import { test, expect, type Page, type Locator, type Route } from '@playwright/test';

// A box removed in another tab or browser while this tab has it docked (goneBoxes.ts, and
// `closeGoneBoxes` in main.ts). The tab is told nothing: it notices when a status read has no
// entry for the box, reads its box list again, and the pane leaves the stage with one line saying
// why.
//
// The removal is made with `page.request`, which shares the page's cookie and runs none of its
// code: to the page it is another browser's. The boxes are made on TEST-NET-1 (RFC 5737): they
// never answer, so nothing is opened or ended on the fixture box when they are removed.
//
// `tmuxifier:boxes-changed` is the app's own event for "read the box list again" (a box import
// fires it): the cases that are not about how the tab notices use it instead of waiting a poll.

const configured = process.env.E2E_BOX_SESSION!;

async function login(page: Page) {
  await page.goto('/');
  await page.fill('#pw', 'e2e');
  await page.click('button:has-text("Unlock")');
  await expect(page.locator('.box .name', { hasText: 'localhost' })).toBeVisible({ timeout: 10000 });
}

const paneOf = (page: Page, label: string): Locator =>
  page.locator('.stage-pane', { has: page.locator('.pane-title', { hasText: new RegExp(`^${label}$`) }) });

const rowOf = (page: Page, label: string): Locator => page.locator('.box .name', { hasText: label });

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

async function dropLayout(page: Page, name: string) {
  const res = await page.request.get('/api/layouts');
  if (!res.ok()) return;
  for (const l of (await res.json()) as { id: string; name: string }[]) {
    if (l.name === name) await page.request.delete(`/api/layouts/${encodeURIComponent(l.id)}`);
  }
}

const readListAgain = (page: Page) => page.evaluate(() => { window.dispatchEvent(new Event('tmuxifier:boxes-changed')); });

const dockBeside = (page: Page, label: string) =>
  page.getByRole('button', { name: `Dock beside current terminal — ${label}` }).click();

const goneLine = (label: string) => `${label} is no longer in Tmuxifier. Its pane was closed.`;

test('a box removed in another browser leaves this tab\'s stage by itself, with a line saying why', async ({ page }) => {
  test.setTimeout(180000);
  const label = 'e2e-gone-pane';
  await login(page);
  const goneId = await addBox(page, label, '192.0.2.63');
  try {
    // The status has an entry for the box before this tab reads it: a later read without one is
    // how the tab notices.
    await expect.poll(async () => Object.hasOwn(await (await page.request.get('/api/status')).json(), goneId), { timeout: 60000 }).toBe(true);
    await page.reload();
    await expect(rowOf(page, label)).toBeVisible({ timeout: 10000 });
    await rowOf(page, 'localhost').click();
    await dockBeside(page, label);
    await expect(page.locator('.stage-pane')).toHaveCount(2);
    await expect(paneOf(page, label)).toHaveCount(1);

    expect((await removeBox(page, goneId)).ok()).toBe(true);

    // Within the server's next sweep and this tab's next status poll (30 s).
    await expect(page.locator('.toast', { hasText: goneLine(label) })).toBeVisible({ timeout: 100000 });
    await expect(page.locator('.stage-pane')).toHaveCount(1);
    await expect(paneOf(page, 'localhost')).toHaveCount(1);
    await expect(rowOf(page, label)).toHaveCount(0);
  } finally {
    await removeBox(page, goneId);
  }
});

// Leaves the stage on localhost beside the box `label`, with localhost beside db-primary kept as
// the Previous stage: the stage the select of `layoutName` (localhost alone) replaced.
async function keptStageThenGoneBoxDocked(page: Page, label: string, layoutName: string): Promise<Locator> {
  const localId = await boxIdOf(page, 'localhost');
  const saved = await page.request.post('/api/layouts', { data: {
    name: layoutName, focused: 'p1', root: 'p1', panes: { p1: { box: localId, session: configured } },
  } });
  expect(saved.status()).toBe(201);
  await page.reload();
  await expect(rowOf(page, label)).toBeVisible({ timeout: 10000 });

  await rowOf(page, 'localhost').click();
  await dockBeside(page, 'db-primary');
  await expect(page.locator('.stage-pane')).toHaveCount(2);
  await openManager(page);
  const solo = cardNamed(page, layoutName);
  await solo.locator('.layout-pick').click();
  await expect(page.locator('.modal.layouts-modal')).toHaveCount(0);
  await expect(page.locator('.stage-pane')).toHaveCount(1);

  await dockBeside(page, label);
  await expect(page.locator('.stage-pane')).toHaveCount(2);
  return solo;
}

// The Previous stage card still holds localhost beside db-primary, and its select puts them back.
async function expectKeptStage(page: Page, layoutName: string) {
  await openManager(page);
  const prev = page.locator('.layout-card.previous');
  await expect(prev.locator('.layout-meta')).toHaveText(`2 panes · before ${layoutName}`);
  await prev.locator('.layout-pick').click();
  await expect(page.locator('.modal.layouts-modal')).toHaveCount(0);
  await expect(page.locator('.stage-pane')).toHaveCount(2);
  await expect(paneOf(page, 'localhost')).toHaveCount(1);
  await expect(paneOf(page, 'db-primary')).toHaveCount(1);
}

test('a select over a stage that a removed box has left keeps the Previous stage there was', async ({ page }) => {
  test.setTimeout(120000);
  const label = 'e2e-gone-prev';
  await login(page);
  const goneId = await addBox(page, label, '192.0.2.64');
  try {
    const solo = await keptStageThenGoneBoxDocked(page, label, 'Gone solo');
    expect((await removeBox(page, goneId)).ok()).toBe(true);
    await readListAgain(page);
    await expect(rowOf(page, label)).toHaveCount(0);

    // The layout already on the stage: the select changes nothing, so it keeps nothing new.
    await openManager(page);
    await solo.locator('.layout-pick').click();
    await expect(page.locator('.modal.layouts-modal')).toHaveCount(0);
    await expect(page.locator('.stage-pane')).toHaveCount(1);
    await expectKeptStage(page, 'Gone solo');
  } finally {
    await dropLayout(page, 'Gone solo');
    await removeBox(page, goneId);
  }
});

test('a select made before this tab has noticed the removal reads the box list first, and keeps the Previous stage there was', async ({ page }) => {
  test.setTimeout(120000);
  const label = 'e2e-gone-select';
  await login(page);
  const goneId = await addBox(page, label, '192.0.2.65');
  try {
    const solo = await keptStageThenGoneBoxDocked(page, label, 'Gone first');
    expect((await removeBox(page, goneId)).ok()).toBe(true);

    // Nothing has made this tab read its list: the select does.
    await openManager(page);
    await solo.locator('.layout-pick').click();
    await expect(page.locator('.modal.layouts-modal')).toHaveCount(0);
    await expect(rowOf(page, label)).toHaveCount(0);
    await expect(page.locator('.stage-pane')).toHaveCount(1);
    await expectKeptStage(page, 'Gone first');
  } finally {
    await dropLayout(page, 'Gone first');
    await removeBox(page, goneId);
  }
});

// The page as a tab in the background sees itself, and back. The removal that closes a pane is
// made in another tab, so this one is usually not the one being looked at.
async function setHidden(page: Page, hidden: boolean) {
  await page.evaluate((h) => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => h });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (h ? 'hidden' : 'visible') });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}

test('a tab that was not looked at when the box left says the line when it is looked at again', async ({ page }) => {
  test.setTimeout(90000);
  const label = 'e2e-gone-hidden';
  await login(page);
  const goneId = await addBox(page, label, '192.0.2.66');
  try {
    await page.reload();
    await expect(rowOf(page, label)).toBeVisible({ timeout: 10000 });
    await rowOf(page, 'localhost').click();
    await dockBeside(page, label);
    await expect(page.locator('.stage-pane')).toHaveCount(2);

    await setHidden(page, true);
    expect((await removeBox(page, goneId)).ok()).toBe(true);
    await readListAgain(page);
    await expect(rowOf(page, label)).toHaveCount(0);
    await expect(page.locator('.stage-pane')).toHaveCount(1);
    await expect(page.locator('.toast')).toHaveCount(0);
    // Longer than a toast stays (3.5 s): one shown while hidden would be gone by now.
    await page.waitForTimeout(4500);

    await setHidden(page, false);
    await expect(page.locator('.toast', { hasText: goneLine(label) })).toBeVisible();
  } finally {
    await removeBox(page, goneId);
  }
});

test('an older answer to a box list read that lands last closes nothing', async ({ page }) => {
  test.setTimeout(90000);
  const label = 'e2e-gone-order';
  await login(page);
  await rowOf(page, 'localhost').click();
  await expect(page.locator('.stage-pane')).toHaveCount(1);
  let goneId = '';
  try {
    // The next read of the box list is answered by the server at once and handed to the page only
    // at release(): an answer made before the box below existed, arriving after one that lists it.
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let answered!: () => void;
    const made = new Promise<void>((r) => { answered = r; });
    let handed!: () => void;
    const landed = new Promise<void>((r) => { handed = r; });
    let first = true;
    await page.route('**/api/boxes', async (route: Route) => {
      if (route.request().method() !== 'GET' || !first) { await route.continue(); return; }
      first = false;
      const res = await route.fetch();
      answered();
      await held;
      await route.fulfill({ response: res });
      handed();
    });
    await readListAgain(page);
    await made;

    goneId = await addBox(page, label, '192.0.2.67');
    await readListAgain(page);
    await expect(rowOf(page, label)).toBeVisible({ timeout: 10000 });
    await dockBeside(page, label);
    await expect(page.locator('.stage-pane')).toHaveCount(2);

    release();
    await landed;
    // Long enough for the page to have acted on the answer.
    await page.evaluate(() => new Promise((r) => setTimeout(r, 500)));
    await expect(page.locator('.stage-pane')).toHaveCount(2);
    await expect(paneOf(page, label)).toHaveCount(1);
    await expect(rowOf(page, label)).toHaveCount(1);
    await expect(page.locator('.toast')).toHaveCount(0);
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {});
    if (goneId) await removeBox(page, goneId);
  }
});
