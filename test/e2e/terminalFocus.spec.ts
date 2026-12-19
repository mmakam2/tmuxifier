import { test, expect, type Page, type Locator, type Route } from '@playwright/test';

// A terminal never takes the keyboard from behind an open window. Two of its own jobs end some
// time after they were started and then focus it: an upload (a pasted or dropped file) and a
// dictation (the transcript is typed, and Enter should submit it). A window opened in between
// (Edit Box, Settings, the Layouts manager) has the keyboard by then, and what is typed there can
// be a token or a password: it must not go to the box. The stage repaint's half of the same rule
// is in layouts.spec.ts.
//
// The fake microphone is for the dictation case (see voice.spec.ts for the two flags).
test.use({
  permissions: ['microphone'],
  launchOptions: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] },
});

async function login(page: Page) {
  await page.goto('/');
  await page.fill('#pw', 'e2e');
  await page.click('button:has-text("Unlock")');
  await expect(page.locator('.box .name', { hasText: 'localhost' })).toBeVisible({ timeout: 10000 });
}

async function openLocalhost(page: Page): Promise<Locator> {
  await login(page);
  await page.locator('.box .name', { hasText: 'localhost' }).click();
  const pane = page.locator('.stage-pane').first();
  await expect(pane.locator('.xterm-rows')).toContainText(/[#$%>]/, { timeout: 15000 });
  return pane;
}

// Every keystroke frame (`t: 'i'`) the page sends on a terminal socket, by its data.
function termInput(page: Page): string[] {
  const out: string[] = [];
  page.on('websocket', (ws) => {
    if (!ws.url().includes('/term?')) return;
    ws.on('framesent', (f) => {
      try {
        const m = JSON.parse(String(f.payload));
        if (m?.t === 'i' && typeof m.d === 'string') out.push(m.d);
      } catch { /* not JSON */ }
    });
  });
  return out;
}

// Keystroke frames that carry typed letters, not a terminal's own replies to a query.
const letters = (typed: string[]) => typed.filter((d) => /^[a-z ]+$/.test(d));

// Holds every request to `glob` until release(), so the job that made it ends when the test says.
// began() resolves once the page has sent one: the job is under way and waits for its answer.
async function hold(page: Page, glob: string) {
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  let sent!: () => void;
  const began = new Promise<void>((r) => { sent = r; });
  await page.route(glob, async (route: Route) => { sent(); await held; await route.continue(); });
  return { release, began: () => began };
}

// The answer to the page's POST to `pathname`, read to its end, and then long enough for the code
// that awaited it in the page to have run.
function answered(page: Page, pathname: string) {
  const got = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === pathname, { timeout: 30000 });
  got.catch(() => { /* awaited where it matters; a test that failed before then never is */ });
  return async () => {
    await (await got).finished();
    await page.evaluate(() => new Promise((r) => setTimeout(r, 150)));
  };
}

async function openManager(page: Page): Promise<Locator> {
  await page.click('#layouts');
  await expect(page.locator('.modal.layouts-modal')).toBeVisible();
  const field = page.getByLabel('Layout name');
  await expect(field).toBeFocused();
  return field;
}

// Leaves the shared prompt line empty: the path or the transcript the server typed is never run.
// The window is closed from inside it, wherever the focus is by then: a terminal that had taken it
// would keep the Escape to itself.
async function clearPrompt(page: Page, pane: Locator) {
  await page.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {});
  await page.locator('.modal-backdrop .modal').first().focus({ timeout: 2000 }).catch(() => {});
  await page.keyboard.press('Escape').catch(() => {});
  await pane.click({ timeout: 5000 }).catch(() => {});
  await page.keyboard.press('Control+U').catch(() => {});
}

test('an upload that ends under an open window leaves the focus and every key typed in that window', async ({ page }) => {
  const typed = termInput(page);
  const pane = await openLocalhost(page);
  const name = `focus-${Date.now()}.txt`;
  try {
    const upload = await hold(page, '**/api/upload*');
    const done = answered(page, '/api/upload');
    await pane.locator('.xterm-helper-textarea').evaluate((el, fileName) => {
      const dt = new DataTransfer();
      dt.items.add(new File(['e2e-bytes'], fileName, { type: 'text/plain' }));
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    }, name);
    await upload.began();

    const field = await openManager(page);
    await page.keyboard.type('before');
    upload.release();
    await done();
    await expect(pane.locator('.xterm-rows')).toContainText(new RegExp(`\\.tmuxifier-uploads/\\S*${name.replace('.', '\\.')}`), { timeout: 15000 });

    await page.keyboard.type(' after');
    await expect(field).toHaveValue('before after');
    await expect(field).toBeFocused();
    await expect(pane.locator('.xterm-helper-textarea')).not.toBeFocused();
    // Long enough for a frame a terminal sent to have been seen: no terminal had a letter.
    await page.waitForTimeout(500);
    expect(letters(typed)).toEqual([]);
  } finally {
    await clearPrompt(page, pane);
  }
});

test('a dictation that ends under an open window leaves the focus and every key typed in that window', async ({ page }) => {
  const typed = termInput(page);
  const pane = await openLocalhost(page);
  try {
    const mic = pane.locator('.voice-btn');
    await expect(mic).toBeVisible({ timeout: 10000 });
    await expect(mic).toBeEnabled();
    const voice = await hold(page, '**/api/voice*');
    const done = answered(page, '/api/voice');
    await mic.dispatchEvent('pointerdown');
    await page.waitForTimeout(500); // capture a little synthetic audio
    await mic.dispatchEvent('pointerup');
    await voice.began();

    const field = await openManager(page);
    await page.keyboard.type('before');
    voice.release();
    await done();

    await page.keyboard.type(' after');
    await expect(field).toHaveValue('before after');
    await expect(field).toBeFocused();
    await expect(pane.locator('.xterm-helper-textarea')).not.toBeFocused();
    await page.waitForTimeout(500);
    expect(letters(typed)).toEqual([]);
  } finally {
    await clearPrompt(page, pane);
  }
});
