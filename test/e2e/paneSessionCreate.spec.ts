import { test, expect, type Page } from '@playwright/test';

// The pane picker's New session row: a name field inside the popup that makes
// the session on the box and then points this pane at it.
//
// Browser-level on purpose: the row's whole behaviour is DOM (a field that must
// survive the popup's own keyboard handling, its outside-click close and a
// status poll that rebuilds every row), and vitest runs without one.

const REFUSAL = 'session names: 1-64 letters, digits, _ or -';
const SESSIONS_POST = /\/api\/boxes\/[^/]+\/sessions$/;

async function login(page: Page) {
  await page.goto('/');
  await page.fill('#pw', 'e2e');
  await page.click('button:has-text("Unlock")');
  await expect(page.locator('.box .name', { hasText: 'localhost' })).toBeVisible({ timeout: 10000 });
}

// Docks the fixture box and answers its pane, its picker and the box record.
async function dock(page: Page) {
  await login(page);
  const boxes: { id: string; label: string; sessionName: string }[] = await (await page.request.get('/api/boxes')).json();
  const box = boxes.find((b) => b.label === 'localhost')!;
  await page.locator('.box .name', { hasText: 'localhost' }).click();
  const pane = page.locator('.stage-pane').first();
  await expect(pane.locator('.xterm-rows')).toContainText(/[#$%>]/, { timeout: 15000 });
  return { box, pane, picker: pane.locator('.session-picker') };
}

async function openField(picker: ReturnType<Page['locator']>) {
  await picker.locator('.session-picker-trigger').click();
  await picker.locator('.session-picker-row.create .session-picker-pick').click();
  const input = picker.locator('.session-picker-create-input');
  await expect(input).toBeFocused();
  return input;
}

// Straight at the route, not back through the picker: a test that failed
// half-way must still leave the shared tmux server as it found it.
async function killSession(page: Page, boxId: string, session: string) {
  await page.request.post(`/api/boxes/${boxId}/kill`, { data: { session } }).catch(() => {});
}

function countCreates(page: Page): () => number {
  let n = 0;
  page.on('request', (r) => { if (SESSIONS_POST.test(r.url()) && r.method() === 'POST') n += 1; });
  return () => n;
}

test('the create row makes a session and points this pane at it', async ({ page }) => {
  const { box, pane, picker } = await dock(page);
  try {
    await picker.locator('.session-picker-trigger').click();
    // After every session and window row.
    const kinds = await picker.locator('.session-picker-row').evaluateAll((rows) => rows.map((r) => (r as HTMLElement).dataset.key ?? ''));
    const at = kinds.indexOf('create:');
    expect(at).toBeGreaterThan(-1);
    expect(kinds.slice(at + 1).some((k) => k.startsWith('s:') || k.startsWith('w:'))).toBe(false);
    expect(kinds.slice(0, at).every((k) => k.startsWith('s:') || k.startsWith('w:'))).toBe(true);

    await picker.locator('.session-picker-row.create .session-picker-pick').click();
    const input = picker.locator('.session-picker-create-input');
    await expect(input).toBeFocused();
    // Picking the row opens the field; it does not close the popup.
    await expect(picker.locator('.session-picker-pop')).toBeVisible();

    const created = page.waitForResponse((r) => SESSIONS_POST.test(r.url()) && r.request().method() === 'POST');
    // Typed with spaces round it: the name is sent trimmed, not only judged so.
    await page.keyboard.type('  e2ecreate  ');
    await page.keyboard.press('Enter');
    expect((await created).status()).toBe(200);
    expect((await created).request().postDataJSON()).toEqual({ name: 'e2ecreate' });

    await expect(picker.locator('.session-picker-pop')).toBeHidden();
    // The pane is on the new session: a shell there, not the "has ended"
    // fallback a pane gets when its session is not on the box.
    await expect(pane.locator('.xterm-rows')).toContainText(/[#$%>]/, { timeout: 15000 });
    await expect(page.locator('.toast', { hasText: 'has ended' })).toHaveCount(0);

    // Outside the trigger's 3 s freshness window, so this open re-probes the
    // box. Window rows are only ever emitted for a session the probe found
    // live, so this is the proof the session exists on the box (the session
    // row alone is always offered for the pane's own session, live or not).
    await page.waitForTimeout(3200);
    await picker.locator('.session-picker-trigger').click();
    await expect(picker.locator('.session-picker-row[data-key^="w:e2ecreate:"]')).toHaveCount(1, { timeout: 10000 });
    await expect(picker.locator('.session-picker-row.current')).toHaveAttribute('data-key', /^(s:e2ecreate$|w:e2ecreate:)/);

    // Pane-local: the box's default is what it was.
    const after: { id: string; sessionName: string }[] = await (await page.request.get('/api/boxes')).json();
    expect(after.find((b) => b.id === box.id)!.sessionName).toBe(box.sessionName);
  } finally {
    await killSession(page, box.id, 'e2ecreate');
  }
});

test('an out-of-rule name is refused in the row and nothing is sent', async ({ page }) => {
  const { picker } = await dock(page);
  const creates = countCreates(page);
  const input = await openField(picker);
  await page.keyboard.type('bad name');
  await page.keyboard.press('Enter');
  await expect(picker.locator('.session-picker-create-hint')).toHaveText(REFUSAL);
  await expect(input).toHaveValue('bad name');
  await expect(input).toBeFocused();
  await expect(picker.locator('.session-picker-pop')).toBeVisible();
  // An empty name is refused too, never sent as the store's default.
  await input.fill('   ');
  await page.keyboard.press('Enter');
  await expect(picker.locator('.session-picker-create-hint')).toHaveText(REFUSAL);
  await page.waitForTimeout(300);
  expect(creates()).toBe(0);
});

test('caret keys in the name field move the caret, not the row focus', async ({ page }) => {
  const { picker } = await dock(page);
  const input = await openField(picker);
  await page.keyboard.type('ab');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.type('c');
  await expect(input).toHaveValue('acb');
  await page.keyboard.press('Home');
  await page.keyboard.type('x');
  await expect(input).toHaveValue('xacb');
  await page.keyboard.press('End');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.type('z');
  await expect(input).toHaveValue('xacbz');
  await expect(input).toBeFocused();
});

test('Escape puts the row back and leaves the popup open', async ({ page }) => {
  const { picker } = await dock(page);
  const input = await openField(picker);
  await page.keyboard.type('half');
  await page.keyboard.press('Escape');
  await expect(input).toHaveCount(0);
  await expect(picker.locator('.session-picker-pop')).toBeVisible();
  const pick = picker.locator('.session-picker-row.create .session-picker-pick');
  await expect(pick).toBeFocused();
  // The name that was typed is discarded, not kept for the next opening.
  await pick.click();
  await expect(picker.locator('.session-picker-create-input')).toHaveValue('');
});

test('a click outside closes the popup and discards the name', async ({ page }) => {
  const { pane, picker } = await dock(page);
  const creates = countCreates(page);
  await openField(picker);
  await page.keyboard.type('gone');
  await pane.locator('.xterm').click();
  await expect(picker.locator('.session-picker-pop')).toBeHidden();
  await picker.locator('.session-picker-trigger').click();
  await expect(picker.locator('.session-picker-create-input')).toHaveCount(0);
  await expect(picker.locator('.session-picker-row.create .session-picker-pick')).toBeVisible();
  expect(creates()).toBe(0);
});

test('a status poll while typing does not eat the field', async ({ page }) => {
  const { box, picker } = await dock(page);
  try {
    const input = await openField(picker);
    await page.keyboard.type('e2e');
    // Let the trigger's 3 s freshness window lapse, so the hover below is a
    // new probe and not an answer from cache with no list change at all.
    await page.waitForTimeout(3600);
    // Change the box's session list behind the open field.
    expect((await page.request.post(`/api/boxes/${box.id}/sessions`, { data: { name: 'e2ekeys' } })).status()).toBe(200);
    const probed = page.waitForResponse(
      (r) => /\/api\/boxes\/[^/]+\/probe$/.test(r.url()) && r.request().method() === 'POST',
      { timeout: 10000 },
    );
    await picker.locator('.session-picker-trigger').hover();
    await probed;
    // Long enough for the fresh list to have reached the picker.
    await page.waitForTimeout(1000);
    await expect(input).toHaveValue('e2e');
    await expect(input).toBeFocused();
    // Held, not applied: the rows under the field are the ones it opened over.
    await expect(picker.locator('.session-picker-row[data-key="s:e2ekeys"]')).toHaveCount(0);
    await page.keyboard.type('x');
    await expect(input).toHaveValue('e2ex');
    // Closing the field applies what was held.
    await page.keyboard.press('Escape');
    await expect(picker.locator('.session-picker-row[data-key="s:e2ekeys"]')).toHaveCount(1, { timeout: 5000 });
  } finally {
    await killSession(page, box.id, 'e2ekeys');
  }
});

test('Enter twice sends one create', async ({ page }) => {
  const { box, picker } = await dock(page);
  const creates = countCreates(page);
  await page.route(SESSIONS_POST, async (route) => {
    await new Promise((r) => setTimeout(r, 700));
    await route.continue();
  });
  try {
    const input = await openField(picker);
    await page.keyboard.type('e2ecreate');
    await page.keyboard.press('Enter');
    // In flight: the field says so and takes no more typing.
    await expect(picker.locator('.session-picker-create-hint')).toHaveText('creating e2ecreate…');
    await expect(input).not.toBeEditable();
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await expect(picker.locator('.session-picker-pop')).toBeHidden({ timeout: 10000 });
    expect(creates()).toBe(1);
  } finally {
    await page.unroute(SESSIONS_POST);
    await killSession(page, box.id, 'e2ecreate');
  }
});

test('a refused create is shown and the pane stays where it was', async ({ page }) => {
  const { picker } = await dock(page);
  await picker.locator('.session-picker-trigger').click();
  const before = await picker.locator('.session-picker-row.current').getAttribute('data-key');
  await picker.locator('.session-picker-trigger').click();
  await page.route(SESSIONS_POST, (route) => route.fulfill({
    status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'box setup is still running' }),
  }));
  try {
    const input = await openField(picker);
    await page.keyboard.type('e2ecreate');
    await page.keyboard.press('Enter');
    await expect(page.locator('.toast-error', { hasText: 'box setup is still running' })).toBeVisible();
    // The field is back in the operator's hands, with what they typed.
    await expect(input).toBeEditable();
    await expect(input).toHaveValue('e2ecreate');
    await expect(input).toBeFocused();
    await expect(picker.locator('.session-picker-pop')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(picker.locator('.session-picker-row.current')).toHaveAttribute('data-key', before!);
  } finally {
    await page.unroute(SESSIONS_POST);
  }
});
