import { test, expect, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';

// Light mode end to end: the key beside the logo flips the chassis and the open
// terminals, stays in the collapsed rail, and the choice is the server's, with a
// localStorage mirror so the login screen paints in it before a session exists.
//
// The preference is server-global and this server is shared by every spec, so
// the file hands dark back, as theme.spec.ts does with the theme.

async function login(page: Page) {
  await page.goto('/');
  await page.fill('#pw', 'e2e');
  await page.click('button:has-text("Unlock")');
  await expect(page.locator('.box .name', { hasText: 'localhost' })).toBeVisible({ timeout: 10000 });
}

async function toggle(page: Page) {
  const saved = page.waitForResponse(
    (r) => r.url().includes('/api/ui-settings') && r.request().method() === 'PATCH' && r.ok(),
    { timeout: 10000 },
  );
  await page.click('#mode-toggle');
  await saved;
}

const bg = (page: Page, sel: string) => page.locator(sel).first().evaluate((el) => getComputedStyle(el).backgroundColor);

test.afterEach(async ({ page }) => {
  try {
    await page.request.post('/api/login', { data: { password: 'e2e' } });
    await page.request.patch('/api/ui-settings', { data: { mode: null, theme: 'vercel' } });
  } catch { /* the assertions are the proof; this only keeps a red run from leaking */ }
});

test('the key beside the logo flips the chassis, persists, and paints the login screen', async ({ page }) => {
  await login(page);
  const html = page.locator('html');
  const key = page.locator('#mode-toggle');
  await expect(html).not.toHaveAttribute('data-mode', /./);
  await expect(key).toHaveAttribute('aria-label', 'Switch to light mode');
  const dark = await bg(page, 'body');

  // Beside the logo: right of the nameplate, on its line.
  const home = (await page.locator('#home').boundingBox())!;
  const box = (await key.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(home.x + home.width);
  expect(box.x - (home.x + home.width)).toBeLessThan(16);
  expect(Math.abs((box.y + box.height / 2) - (home.y + home.height / 2))).toBeLessThan(3);

  await toggle(page);
  await expect(html).toHaveAttribute('data-mode', 'light');
  await expect(key).toHaveAttribute('aria-label', 'Switch to dark mode');
  expect(await bg(page, 'body')).not.toBe(dark);

  // A browser that never saw the toggle follows the server.
  await page.evaluate(() => localStorage.removeItem('tmuxifier.mode'));
  await page.reload();
  await expect(page.locator('.box .name', { hasText: 'localhost' })).toBeVisible({ timeout: 10000 });
  await expect(html).toHaveAttribute('data-mode', 'light');

  // Signed out, theme-boot.js paints from the mirror.
  await page.context().clearCookies();
  await page.reload();
  await expect(page.locator('#pw')).toBeVisible({ timeout: 10000 });
  await expect(html).toHaveAttribute('data-mode', 'light');

  await login(page);
  await toggle(page);
  await expect(html).not.toHaveAttribute('data-mode', /./);
  expect(await bg(page, 'body')).toBe(dark);
});

test('the key stays, and works, in the collapsed rail', async ({ page }) => {
  await login(page);
  await page.click('#sidebar-toggle');
  await expect(page.locator('.layout')).toHaveClass(/sidebar-collapsed/);
  const key = page.locator('#mode-toggle');
  await expect(key).toBeVisible();
  // Wholly inside the 56px rail, directly under the logo, once it has settled.
  await expect.poll(async () => {
    const rail = (await page.locator('.sidebar').boundingBox())!;
    const k = (await key.boundingBox())!;
    const logo = (await page.locator('.brand-home img').boundingBox())!;
    return rail.width < 60 && k.x >= rail.x && k.x + k.width <= rail.x + rail.width
      && k.y >= logo.y + logo.height && k.y - (logo.y + logo.height) < 16;
  }).toBe(true);
  await toggle(page);
  await expect(page.locator('html')).toHaveAttribute('data-mode', 'light');
  await toggle(page);
  await expect(page.locator('html')).not.toHaveAttribute('data-mode', /./);
});

const lum = (css: string) => {
  const [r, g, b] = css.match(/[\d.]+/g)!.slice(0, 3).map((n) => {
    const v = Number(n) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: string, b: string) => {
  const [x, y] = [lum(a), lum(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};

// The terminal on screen: its ground, its ink, and the colour one printed word got.
async function screen(page: Page) {
  return page.locator('.stage-pane .xterm').first().evaluate((el) => {
    const painted = [el, ...el.querySelectorAll('*')].map((n) => getComputedStyle(n).backgroundColor);
    const word = (w: string) => {
      const s = [...el.querySelectorAll('.xterm-rows span')].find((n) => n.textContent!.trim() === w);
      return s ? getComputedStyle(s).color : null;
    };
    return {
      ground: painted.find((c) => c !== 'rgba(0, 0, 0, 0)') ?? '',
      ink: getComputedStyle(el.querySelector('.xterm-rows')!).color,
      pale: word('PALE'), yellow: word('YELLOW'), row: word('│ ROW │'), reversed: word('REVERSED'),
    };
  });
}

for (const [id, label] of [['vercel', 'Vercel'], ['instrument', 'Bench Instrument'], ['original', 'Original']]) {
  test(`${label}: an open terminal turns light with the page, and back`, async ({ page }) => {
    await page.request.post('/api/login', { data: { password: 'e2e' } });
    await page.request.patch('/api/ui-settings', { data: { theme: id } });
    await page.goto('/'); // the request above already signed this context in
    await page.locator('.box .name', { hasText: 'localhost' }).click();
    await expect(page.locator('.stage-pane .xterm')).toBeVisible({ timeout: 15000 });
    await expect(page.locator('.xterm-rows')).toContainText('$', { timeout: 15000 });
    await page.locator('.stage-pane .xterm').click();
    // What programs written for a dark screen send: white, the 16-colour yellow, a
    // table row in white (line drawing, then words, in one run), reversed text.
    await page.keyboard.type("clear; printf '\\033[38;2;255;255;255mPA''LE\\033[0m \\033[33mYEL''LOW\\033[0m"
      + " \\033[38;2;255;255;255m\\342\\224\\202 RO''W \\342\\224\\202\\033[0m \\033[7mREVER''SED\\033[0m\\n'");
    await page.keyboard.press('Enter');
    await expect.poll(async () => (await screen(page)).reversed, { timeout: 10000 }).not.toBeNull();

    const dark = await screen(page);
    expect(lum(dark.ground)).toBeLessThan(0.02);
    expect(dark.pale, 'dark mode draws what the program sent').toBe('rgb(255, 255, 255)');

    await toggle(page);
    await expect.poll(async () => lum((await screen(page)).ground)).toBeGreaterThan(0.85);
    const light = await screen(page);
    for (const [what, color] of Object.entries({ ink: light.ink, pale: light.pale!, yellow: light.yellow!, row: light.row! })) {
      expect(contrast(color, light.ground), `${what} ${color} on ${light.ground}`).toBeGreaterThanOrEqual(4.45);
    }

    // White is ink, not the first gray that would pass.
    expect([light.pale, light.row]).toEqual([light.ink, light.ink]);
    expect(light.reversed, 'reversed text is the screen color, on ink').toBe(light.ground);

    // A terminal opened while light is the same one.
    await page.reload();
    await expect.poll(async () => (await screen(page).catch(() => null))?.pale, { timeout: 15000 }).toBe(light.pale);
    expect((await screen(page)).ground).toBe(light.ground);

    await toggle(page);
    await expect.poll(async () => screen(page)).toEqual(dark);
  });
}

// tmux 3.6 asks to be told of a light/dark change and passes it on to programs
// that ask in turn. Older ones never ask, and must get nothing: the report would
// reach the shell as typed text.
test('tmux on the box is told when the terminal changes mode', async ({ page }) => {
  const [major, minor] = execFileSync('tmux', ['-V'], { encoding: 'utf8' }).match(/(\d+)\.(\d+)/)!.slice(1).map(Number);
  test.skip(major < 3 || (major === 3 && minor < 6), 'tmux 3.6 or newer reports a client theme');
  await login(page);
  await page.locator('.box .name', { hasText: 'localhost' }).click();
  await expect(page.locator('.xterm-rows')).toContainText('$', { timeout: 15000 });
  let n = 0;
  const told = async () => {
    n += 1;
    await page.locator('.stage-pane .xterm').click(); // the toggle took the focus
    await page.keyboard.type(`clear; tmux display-message -p 'is-${n}-#{client_theme}-'`);
    await page.keyboard.press('Enter');
    const row = page.locator('.xterm-rows > div', { hasText: new RegExp(`^is-${n}-`) });
    await expect(row).toBeVisible({ timeout: 10000 });
    return (await row.textContent())!.trim();
  };
  expect(await told()).toBe('is-1-dark-');
  await toggle(page);
  await expect.poll(told, { timeout: 10000 }).toMatch(/-light-$/);
  // A reloaded page still knows tmux asked.
  await page.reload();
  await expect(page.locator('.xterm-rows')).toContainText('$', { timeout: 15000 });
  await toggle(page);
  await expect.poll(told, { timeout: 10000 }).toMatch(/-dark-$/);
});
