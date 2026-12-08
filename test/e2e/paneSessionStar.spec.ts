import { test, expect, type Page, type Locator, type PlaywrightWorkerArgs } from '@playwright/test';

// The pane picker's default star: one click makes a session the box's default
// (the same PATCH Edit Box's Save sends, carrying only the session name) and
// moves no pane.
//
// Every test puts the box's default back in `finally`, before anything else:
// the suite runs workers: 1 against one fixture box, and every later spec
// assumes the default it was configured with.

const BOX_PATCH = /\/api\/boxes\/[^/]+$/;

async function login(page: Page) {
  await page.goto('/');
  await page.fill('#pw', 'e2e');
  await page.click('button:has-text("Unlock")');
  await expect(page.locator('.box .name', { hasText: 'localhost' })).toBeVisible({ timeout: 10000 });
}

async function promptIn(pane: Locator) {
  await expect(pane.locator('.xterm-rows')).toContainText(/[#$%>]/, { timeout: 15000 });
}

type BoxRec = { id: string; label: string; sessionName: string };
async function boxRecord(page: Page): Promise<BoxRec> {
  const boxes: BoxRec[] = await (await page.request.get('/api/boxes')).json();
  return boxes.find((b) => b.label === 'localhost')!;
}

// The session a pane shows, read off its own picker: the selected row is the
// session row or one of that session's windows.
async function shownSession(pane: Locator): Promise<string> {
  const picker = pane.locator('.session-picker');
  await picker.locator('.session-picker-trigger').click();
  const key = (await picker.locator('.session-picker-row.current').getAttribute('data-key'))!;
  await picker.locator('.session-picker-trigger').click();
  await expect(picker.locator('.session-picker-pop')).toBeHidden();
  return key.startsWith('s:') ? key.slice(2) : key.split(':')[1];
}

// The session a pane's TERMINAL is attached to, asked of tmux inside it. The
// header (shownSession above) is painted from the same override map the star
// rewrites, so by itself it cannot tell "the pane stayed" from "the header
// says it stayed while the terminal moved", which is the one thing the star
// must never do. `clear` first, and an output shape the typed command's own
// text cannot match (`S=[` is followed there by `$`, not by a name).
async function sessionOnTerminal(page: Page, pane: Locator): Promise<string> {
  await pane.locator('.xterm').click();
  await page.keyboard.type("clear; echo \"S=[$(tmux display-message -p '#S')]\"");
  await page.keyboard.press('Enter');
  const rows = pane.locator('.xterm-rows');
  await expect(rows).toContainText(/S=\[[A-Za-z0-9_-]+\]/, { timeout: 10000 });
  return (await rows.innerText()).match(/S=\[([A-Za-z0-9_-]+)\]/)![1];
}

// Pane A on the box's own session (no pick of its own), pane B on `e2estar`.
async function twoPanes(page: Page) {
  await login(page);
  const box = await boxRecord(page);
  expect((await page.request.post(`/api/boxes/${box.id}/sessions`, { data: { name: 'e2estar' } })).status()).toBe(200);
  const row = page.locator('.box', { hasText: 'localhost' }).first();
  await row.locator('.name').click();
  const a = page.locator('.stage-pane').nth(0);
  await promptIn(a);
  await row.locator('.dock').click();
  const b = page.locator('.stage-pane').nth(1);
  await promptIn(b);
  // The duplicate adopts a free live session, which is e2estar unless an
  // earlier spec left one behind: pick it outright when it did not.
  if (await shownSession(b) !== 'e2estar') {
    const picker = b.locator('.session-picker');
    await picker.locator('.session-picker-trigger').click();
    await picker.locator('.session-picker-row[data-key="s:e2estar"] .session-picker-pick').click();
    await promptIn(b);
  }
  expect(await shownSession(a)).toBe(box.sessionName);
  expect(await shownSession(b)).toBe('e2estar');
  return { box, a, b };
}

// Through a request context of its own, logged in by itself, not through the
// page: a test that timed out has had its page closed under it, and a restore
// that then failed quietly would leave the box's default changed for every
// spec after this one.
async function restore(playwright: PlaywrightWorkerArgs['playwright'], box: BoxRec, extra: string[] = []) {
  const api = await playwright.request.newContext({ baseURL: 'http://127.0.0.1:7438' });
  try {
    expect((await api.post('/api/login', { data: { password: 'e2e' } })).status()).toBe(200);
    expect((await api.patch(`/api/boxes/${box.id}`, { data: { sessionName: box.sessionName } })).status()).toBe(200);
    for (const session of ['e2estar', ...extra, `${box.sessionName}-2`]) {
      await api.post(`/api/boxes/${box.id}/kill`, { data: { session } }).catch(() => {});
    }
  } finally {
    await api.dispose();
  }
}

// The session cookie outlives a reload: the workspace comes back without a login.
async function reloaded(page: Page) {
  await page.reload();
  await expect(page.locator('.box .name', { hasText: 'localhost' })).toBeVisible({ timeout: 10000 });
}

// Every PATCH of a box the page sends, with its body.
function watchPatches(page: Page): unknown[] {
  const bodies: unknown[] = [];
  page.on('request', (r) => { if (BOX_PATCH.test(r.url()) && r.method() === 'PATCH') bodies.push(r.postDataJSON()); });
  return bodies;
}

async function openPicker(pane: Locator) {
  const picker = pane.locator('.session-picker');
  await picker.locator('.session-picker-trigger').click();
  await expect(picker.locator('.session-picker-pop')).toBeVisible();
  return picker;
}

test('stars are on session rows only, filled on the default', async ({ page, playwright }) => {
  const { box, a } = await twoPanes(page);
  const patches = watchPatches(page);
  try {
    const picker = await openPicker(a);
    const own = picker.locator(`.session-picker-row[data-key="s:${box.sessionName}"] .session-picker-star`);
    await expect(own).toHaveCount(1);
    await expect(own).toHaveClass(/\bon\b/);
    // The filled star states the default; it is not a control.
    expect(await own.evaluate((el) => el.tagName)).toBe('SPAN');
    await expect(own).toHaveAttribute('aria-label', `${box.sessionName} is the default session`);

    const other = picker.locator('.session-picker-row[data-key="s:e2estar"] .session-picker-star');
    await expect(other).toHaveCount(1);
    await expect(other).not.toHaveClass(/\bon\b/);
    expect(await other.evaluate((el) => el.tagName)).toBe('BUTTON');
    await expect(other).toHaveAttribute('aria-label', 'make e2estar the default session');

    await expect(picker.locator('.session-picker-star.on')).toHaveCount(1);
    await expect(picker.locator('.session-picker-row[data-key^="w:"]').first()).toBeVisible();
    await expect(picker.locator('.session-picker-row[data-key^="w:"] .session-picker-star')).toHaveCount(0);
    await expect(picker.locator('.session-picker-row.create .session-picker-star')).toHaveCount(0);
    await expect(picker.locator('.session-picker-row.start .session-picker-star')).toHaveCount(0);

    await own.click();
    await page.waitForTimeout(400);
    await expect(picker.locator('.session-picker-pop')).toBeVisible();
    expect(patches).toEqual([]);
  } finally {
    await restore(playwright, box);
  }
});

test('a star changes the default and moves no pane', async ({ page, playwright }) => {
  const { box, a, b } = await twoPanes(page);
  const patches = watchPatches(page);
  try {
    // From pane B: the starred-from pane shows the new default, pane A the old.
    const picker = await openPicker(b);
    await picker.locator('.session-picker-row[data-key="s:e2estar"] button.session-picker-star').click();
    await expect(page.locator('.toast', { hasText: 'e2estar is now the default session' })).toBeVisible({ timeout: 10000 });
    expect(patches).toEqual([{ sessionName: 'e2estar' }]);
    expect((await boxRecord(page)).sessionName).toBe('e2estar');

    await promptIn(a);
    await promptIn(b);
    // Each pane reconnected by this browser's own doing: no server-side drop
    // was ever seen as a failure.
    await page.waitForTimeout(1500);
    await expect(a.locator('.xterm-rows')).not.toContainText('disconnected');
    await expect(b.locator('.xterm-rows')).not.toContainText('disconnected');
    expect(await shownSession(a)).toBe(box.sessionName);
    expect(await shownSession(b)).toBe('e2estar');
    // And the terminals are where the headers say: asked of tmux itself.
    expect(await sessionOnTerminal(page, a)).toBe(box.sessionName);
    expect(await sessionOnTerminal(page, b)).toBe('e2estar');

    // The star moved.
    const after = await openPicker(a);
    await expect(after.locator('.session-picker-row[data-key="s:e2estar"] .session-picker-star')).toHaveClass(/\bon\b/);
    await expect(after.locator(`.session-picker-row[data-key="s:${box.sessionName}"] button.session-picker-star`)).toHaveCount(1);
    await expect(after.locator('.session-picker-star.on')).toHaveCount(1);
    await page.keyboard.press('Escape');

    // And a reload keeps both panes where they are: pane A's pin is part of
    // the saved layout.
    await reloaded(page);
    const a2 = page.locator('.stage-pane').nth(0);
    const b2 = page.locator('.stage-pane').nth(1);
    await promptIn(a2);
    await promptIn(b2);
    expect(await shownSession(a2)).toBe(box.sessionName);
    expect(await shownSession(b2)).toBe('e2estar');
    expect(await sessionOnTerminal(page, a2)).toBe(box.sessionName);
    expect(await sessionOnTerminal(page, b2)).toBe('e2estar');
  } finally {
    await restore(playwright, box);
  }
});

test('a reload while the star is being saved still moves no pane', async ({ page, playwright }) => {
  const { box, a, b } = await twoPanes(page);
  try {
    // The server applies the change at once; the answer reaches the page late.
    await page.route(BOX_PATCH, async (route) => {
      if (route.request().method() !== 'PATCH') { await route.fallback(); return; }
      const answer = await route.fetch();
      await new Promise((r) => setTimeout(r, 4000));
      await route.fulfill({ response: answer }).catch(() => {});
    });
    const picker = await openPicker(b);
    await picker.locator('.session-picker-row[data-key="s:e2estar"] button.session-picker-star').click();
    await expect.poll(async () => (await boxRecord(page)).sessionName, { timeout: 3000 }).toBe('e2estar');

    // Reload before the answer: the pins must already be in the saved layout,
    // or pane A, which had no pick of its own, comes back on the new default.
    // The reload also aborts the request under the page, which the page sees
    // as a failed star: that must not undo the pins on the way out.
    await reloaded(page);
    const a2 = page.locator('.stage-pane').nth(0);
    const b2 = page.locator('.stage-pane').nth(1);
    await promptIn(a2);
    await promptIn(b2);
    expect(await sessionOnTerminal(page, a2)).toBe(box.sessionName);
    expect(await sessionOnTerminal(page, b2)).toBe('e2estar');
    expect(await shownSession(a2)).toBe(box.sessionName);
  } finally {
    await restore(playwright, box);
  }
});

test('a pick made in another pane while a star fails is kept', async ({ page, playwright }) => {
  const { box, a, b } = await twoPanes(page);
  try {
    expect((await page.request.post(`/api/boxes/${box.id}/sessions`, { data: { name: 'e2estar2' } })).status()).toBe(200);
    await page.route(BOX_PATCH, async (route) => {
      if (route.request().method() !== 'PATCH') { await route.fallback(); return; }
      await new Promise((r) => setTimeout(r, 3000));
      await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'boom' }) });
    });
    // Past the trigger's 3 s freshness window, so the open lists e2estar2.
    await page.waitForTimeout(3200);
    const picker = await openPicker(a);
    await expect(picker.locator('.session-picker-row[data-key="s:e2estar2"]')).toHaveCount(1, { timeout: 10000 });
    await page.keyboard.press('Escape');

    const starring = await openPicker(b);
    await starring.locator('.session-picker-row[data-key="s:e2estar2"] button.session-picker-star').click();
    // While the star is in flight, pane A picks a session of its own.
    const picking = await openPicker(a);
    await picking.locator('.session-picker-row[data-key="s:e2estar2"] .session-picker-pick').click();

    await expect(page.locator('.toast-error', { hasText: 'boom' })).toBeVisible({ timeout: 10000 });
    await promptIn(a);
    await promptIn(b);
    // The failed star undoes only what it did: pane A keeps its own pick.
    expect(await sessionOnTerminal(page, a)).toBe('e2estar2');
    expect(await sessionOnTerminal(page, b)).toBe('e2estar');
    expect(await shownSession(a)).toBe('e2estar2');
  } finally {
    await restore(playwright, box, ['e2estar2']);
  }
});

test('a failed star leaves the default, the stars and the panes as they were', async ({ page, playwright }) => {
  const { box, a, b } = await twoPanes(page);
  try {
    await page.route(BOX_PATCH, (route) => (route.request().method() === 'PATCH'
      ? route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'boom' }) })
      : route.fallback()));
    const picker = await openPicker(a);
    await picker.locator('.session-picker-row[data-key="s:e2estar"] button.session-picker-star').click();
    await expect(page.locator('.toast-error', { hasText: 'boom' })).toBeVisible({ timeout: 10000 });
    expect((await boxRecord(page)).sessionName).toBe(box.sessionName);

    await promptIn(a);
    await promptIn(b);
    expect(await shownSession(a)).toBe(box.sessionName);
    expect(await shownSession(b)).toBe('e2estar');
    const after = await openPicker(a);
    await expect(after.locator(`.session-picker-row[data-key="s:${box.sessionName}"] .session-picker-star`)).toHaveClass(/\bon\b/);
    await page.keyboard.press('Escape');

    // No pin was left behind on pane A. Change the default without the star:
    // a pane with no pick of its own follows it, a pinned one would not.
    await page.unroute(BOX_PATCH);
    expect((await page.request.patch(`/api/boxes/${box.id}`, { data: { sessionName: 'e2estar' } })).status()).toBe(200);
    await reloaded(page);
    const a2 = page.locator('.stage-pane').nth(0);
    await promptIn(a2);
    expect(await shownSession(a2)).toBe('e2estar');
  } finally {
    await restore(playwright, box);
  }
});

test('a second star while one is in flight is ignored', async ({ page, playwright }) => {
  const { box, a } = await twoPanes(page);
  const patches = watchPatches(page);
  try {
    expect((await page.request.post(`/api/boxes/${box.id}/sessions`, { data: { name: 'e2estar2' } })).status()).toBe(200);
    await page.route(BOX_PATCH, async (route) => {
      if (route.request().method() !== 'PATCH') { await route.fallback(); return; }
      await new Promise((r) => setTimeout(r, 2000));
      await route.continue();
    });
    // Past the trigger's 3 s freshness window, so this open's probe lists e2estar2.
    await page.waitForTimeout(3200);
    const picker = await openPicker(a);
    await expect(picker.locator('.session-picker-row[data-key="s:e2estar2"]')).toHaveCount(1, { timeout: 10000 });
    await picker.locator('.session-picker-row[data-key="s:e2estar"] button.session-picker-star').click();
    // While the first is held, star another.
    const again = await openPicker(a);
    await again.locator('.session-picker-row[data-key="s:e2estar2"] button.session-picker-star').click();

    await expect(page.locator('.toast', { hasText: 'e2estar is now the default session' })).toBeVisible({ timeout: 10000 });
    await page.waitForTimeout(1000);
    expect(patches).toEqual([{ sessionName: 'e2estar' }]);
    expect((await boxRecord(page)).sessionName).toBe('e2estar');
  } finally {
    await restore(playwright, box, ['e2estar2']);
  }
});
