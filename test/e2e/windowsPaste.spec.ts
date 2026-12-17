import { test, expect, type Page } from '@playwright/test';

// Ctrl+V in a terminal, in a browser on Windows. Left to itself xterm turns the
// key into the byte ^V and cancels it, and a cancelled keydown means the
// browser never fires its `paste` event: no text, and no image upload either
// (wireUploads listens for that same event). These tests press the real key and
// read the real clipboard, because a synthesized paste event passes either way.
//
// Playwright derives navigator.userAgentData from the user agent (not
// navigator.platform), and that is what terminal.ts looks at first.
// clipboard-read is deliberately NOT granted: the native paste event needs no
// permission, so nothing here may depend on one.
test.use({
  userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
  permissions: ['clipboard-write'],
});

async function openPane(page: Page) {
  await page.goto('/');
  await page.fill('#pw', 'e2e');
  await page.click('button:has-text("Unlock")');
  await page.locator('.box .name', { hasText: 'localhost' }).click();
  const pane = page.locator('.stage-pane').first();
  await expect(pane.locator('.xterm-rows')).toContainText(/[#$%>]/, { timeout: 15000 });
  await pane.click();
  return pane;
}

// The pasted text is never run; wipe it so the shared session's prompt is
// clean for whichever spec comes next.
async function wipeLine(page: Page) {
  await page.keyboard.press('Control+U').catch(() => {});
}

test('Ctrl+V pastes the clipboard text, once', async ({ page }) => {
  const pane = await openPane(page);
  // The premise: without it this would silently test the Linux shortcuts.
  expect(await page.evaluate(() => (navigator as any).userAgentData?.platform)).toBe('Windows');
  const marker = `WINPASTE_${Date.now().toString(36)}`;
  await page.evaluate((t) => navigator.clipboard.writeText(t), marker);
  try {
    await page.keyboard.press('Control+V');
    const rows = pane.locator('.xterm-rows');
    await expect(rows).toContainText(marker, { timeout: 5000 });
    // A second copy would arrive right behind the first.
    await page.waitForTimeout(500);
    expect((await rows.innerText()).split(marker).length - 1).toBe(1);
  } finally {
    await wipeLine(page);
  }
});

test('Ctrl+V uploads a clipboard image and types its path', async ({ page }) => {
  const pane = await openPane(page);
  await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 2;
    const png = await new Promise<Blob>((ok) => canvas.toBlob((b) => ok(b!), 'image/png'));
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
  });
  try {
    await page.keyboard.press('Control+V');
    await expect(pane.locator('.xterm-rows')).toContainText(/\.tmuxifier-uploads\/\S*\.png/, { timeout: 15000 });
  } finally {
    await wipeLine(page);
  }
});
