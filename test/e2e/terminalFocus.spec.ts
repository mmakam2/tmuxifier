import { test, expect, type Page, type Locator, type Route } from '@playwright/test';

// A terminal never takes the keyboard from behind an open window. Two of its own jobs end some
// time after they were started and then focus it: an upload (a pasted or dropped file) and a
// dictation (the transcript is typed, and Enter should submit it). A window opened in between
// (Edit Box, Settings, the Layouts manager) has the keyboard by then, and what is typed there can
// be a token or a password: it must not go to the box. The stage repaint's half of the same rule
// is in layouts.spec.ts.
//
// Two more ways the focus left an open window: the phone composer, closed by the page when the
// screen turns wider than the phone layout, handed the keyboard to the terminal; and the copy that
// saves a dictation a busy pane refused took it for a hidden field and left it on nothing.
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
// began() resolves once the page has sent one: the job is under way and waits for its answer,
// which is the server's unless `answer` gives another.
async function hold(page: Page, glob: string, answer: (route: Route) => Promise<void> = (route) => route.continue()) {
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  let sent!: () => void;
  const began = new Promise<void>((r) => { sent = r; });
  await page.route(glob, async (route: Route) => { sent(); await held; await answer(route); });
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

// What the server answers for a dictation whose text a busy pane did not take: the page copies it.
const REFUSED = 'kept from a busy pane';
const refuse = (route: Route) => route.fulfill({ json: { text: REFUSED, injected: false, mode: 'busy' } });

// Dictates into the pane; the answer waits for release().
async function dictate(page: Page, pane: Locator) {
  const mic = pane.locator('.voice-btn');
  await expect(mic).toBeVisible({ timeout: 10000 });
  await expect(mic).toBeEnabled();
  const voice = await hold(page, '**/api/voice*', refuse);
  const done = answered(page, '/api/voice');
  await mic.dispatchEvent('pointerdown');
  await page.waitForTimeout(500); // capture a little synthetic audio
  await mic.dispatchEvent('pointerup');
  await voice.began();
  return { release: voice.release, done };
}

test('a dictation a busy pane refuses under an open window is copied and leaves the focus in that window', async ({ page }) => {
  // Plain HTTP off localhost has no async clipboard, so the copy goes through a hidden field.
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { value: undefined }));
  const typed = termInput(page);
  const pane = await openLocalhost(page);
  try {
    const voice = await dictate(page, pane);
    const field = await openManager(page);
    await page.keyboard.type('before');
    voice.release();
    await voice.done();
    await expect(pane.locator('.xterm-rows')).toContainText('pane busy');

    await page.keyboard.type(' after ');
    await expect(field).toHaveValue('before after ');
    await expect(field).toBeFocused();
    // The copy itself still works: the transcript is what a paste gives.
    await page.keyboard.press('Control+V');
    await expect(field).toHaveValue(`before after ${REFUSED}`);
    await page.waitForTimeout(500);
    expect(letters(typed)).toEqual([]);
  } finally {
    await clearPrompt(page, pane);
  }
});

test('a dictation a busy pane refuses leaves the keyboard in the terminal when the browser rejects the copy', async ({ page }) => {
  await page.addInitScript(() => {
    navigator.clipboard.writeText = () => Promise.reject(new DOMException('not allowed', 'NotAllowedError'));
  });
  const pane = await openLocalhost(page);
  try {
    const voice = await dictate(page, pane);
    voice.release();
    await voice.done();
    await expect(pane.locator('.xterm-rows')).toContainText('pane busy');
    await expect(pane.locator('.xterm-helper-textarea')).toBeFocused();
  } finally {
    await clearPrompt(page, pane);
  }
});

// The composer's bar shows on a touch screen no wider than the phone breakpoint. A phone turned to
// landscape and a foldable opened are both wider than that: the page closes the composer by itself.
test.describe('a touch screen turned wider than the phone layout', () => {
  const WIDE = { width: 844, height: 390 };
  test.use({ viewport: WIDE, hasTouch: true, isMobile: true });

  // A docked pane in portrait with the composer open and the keyboard in its field.
  async function composeInPortrait(page: Page): Promise<Locator> {
    const pane = await openLocalhost(page);
    await page.setViewportSize({ width: WIDE.height, height: WIDE.width });
    await page.click('.touch-keys > button[aria-label="compose"]');
    await expect(page.locator('.composer-field')).toBeFocused();
    return pane;
  }

  async function turnWide(page: Page) {
    await page.setViewportSize(WIDE);
    await expect(page.locator('.touch-keys')).toBeHidden();
    await expect(page.locator('.touch-keys')).not.toHaveClass(/composing/);
  }

  test('closes the composer and leaves the focus and every key typed in an open window', async ({ page }) => {
    const typed = termInput(page);
    const pane = await composeInPortrait(page);
    try {
      await page.click('#phone-menu');
      await page.click('#add');
      const field = page.locator('.modal.box-modal').getByLabel('Host or alias');
      await field.click();
      await page.keyboard.type('before');

      await turnWide(page);

      await page.keyboard.type(' after');
      await expect(field).toHaveValue('before after');
      await expect(field).toBeFocused();
      await page.waitForTimeout(500);
      expect(letters(typed)).toEqual([]);
    } finally {
      await clearPrompt(page, pane);
    }
  });

  test('closes the composer and gives the keyboard to the terminal when no window is open', async ({ page }) => {
    const pane = await composeInPortrait(page);
    await turnWide(page);
    await expect(pane.locator('.xterm-helper-textarea')).toBeFocused();
  });
});
