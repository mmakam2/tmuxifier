import { test, expect, type Page } from '@playwright/test';

// Sessions are managed from the pane header. Edit Box has no session control and
// its Save says nothing about the session, so it cannot move the box's default;
// Add Box keeps one plain field, because the name is needed before setup creates
// the session. Every write is answered here, so no box or setup job is made.

async function login(page: Page) {
  await page.goto('/');
  await page.fill('#pw', 'e2e');
  await page.click('button:has-text("Unlock")');
  await expect(page.locator('.box .name', { hasText: 'localhost' })).toBeVisible({ timeout: 10000 });
}

async function openEdit(page: Page) {
  await page.locator('.box', { hasText: 'localhost' }).first().locator('.edit').click();
  await expect(page.getByRole('heading', { name: 'Edit box' })).toBeVisible();
  return page.locator('.modal.box-modal');
}

async function openAdd(page: Page) {
  await page.getByRole('button', { name: /add box/i }).first().click();
  await expect(page.getByRole('heading', { name: 'Add box' })).toBeVisible();
  return page.locator('.modal.box-modal');
}

// Answers the save with a refusal, so the dialog stays open and nothing follows it.
async function captureWrite(page: Page, method: 'POST' | 'PATCH', url: RegExp) {
  const bodies: any[] = [];
  await page.route(url, async (route) => {
    if (route.request().method() !== method) return route.fallback();
    bodies.push(route.request().postDataJSON());
    await route.fulfill({ status: 400, contentType: 'application/json', body: '{"error":"stopped by the test"}' });
  });
  return bodies;
}

test('Edit Box has no session control and its Save sends no session name', async ({ page }) => {
  await login(page);
  const bodies = await captureWrite(page, 'PATCH', /\/api\/boxes\/[^/]+$/);
  const modal = await openEdit(page);
  await expect(modal.locator('.session-picker')).toHaveCount(0);
  await expect(modal.getByLabel(/tmux session/i)).toHaveCount(0);

  await modal.getByRole('button', { name: 'Save' }).click();
  await expect(modal.getByRole('alert')).toHaveText('stopped by the test');
  expect(bodies).toHaveLength(1);
  expect(bodies[0]).not.toHaveProperty('sessionName');
});

// The fixture boxes are stored with no `user`: ssh takes it from the fixture's
// ssh config. Edit Box used to show such a box as `root`, and Save wrote
// `user: root` into a box that had none (#38). Unset must read as unset.
test('a box with no stored user opens with an empty User field and saves none', async ({ page }) => {
  await login(page);
  const bodies = await captureWrite(page, 'PATCH', /\/api\/boxes\/[^/]+$/);
  const modal = await openEdit(page);
  await expect(modal.getByLabel('User', { exact: true })).toHaveValue('');
  await modal.getByRole('button', { name: 'Save' }).click();
  await expect(modal.getByRole('alert')).toHaveText('stopped by the test');
  expect(bodies[0].user).toBeNull();
});

test('Add Box takes a session name, refuses a bad one and sends nothing for an empty one', async ({ page }) => {
  await login(page);
  const bodies = await captureWrite(page, 'POST', /\/api\/boxes$/);
  const modal = await openAdd(page);
  await modal.getByLabel('Host or alias').fill('192.168.1.10');
  const session = modal.getByLabel('tmux session (optional)');
  await expect(session).toHaveValue('');

  // Refused, never rewritten: the store would turn this into another name.
  await session.fill('my session');
  await modal.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(modal.getByRole('alert')).toHaveText('session names: 1-64 letters, digits, _ or -');
  await expect(session).toBeFocused();
  expect(bodies).toHaveLength(0);

  await session.fill(' main ');
  await modal.getByRole('button', { name: 'Add', exact: true }).click();
  await expect.poll(() => bodies.length).toBe(1);
  expect(bodies[0].sessionName).toBe('main');

  await session.fill('');
  await modal.getByRole('button', { name: 'Add', exact: true }).click();
  await expect.poll(() => bodies.length).toBe(2);
  expect(bodies[1]).not.toHaveProperty('sessionName');
});
