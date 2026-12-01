import { test, expect } from '@playwright/test';

// Nothing covered a dropped-and-restored WebSocket before this: the existing
// reattach specs reload the page, which builds a fresh Terminal, and the whole
// hazard here is the reconnect path that REUSES the live one.
//
// This does not discriminate the replay-clear in sessions.js — the fixture's
// tmux session is a near-empty prompt, so the replay's own absolute-positioned
// output lands in the same cells and the screen comes out clean either way.
// What it does guard is that a reconnect leaves a clean, working terminal at
// all, which is worth its runtime: an earlier attempt at the same bug — having
// the client ask the server to skip the replay entirely — passed every unit and
// route test and still broke this, because the client's own "[disconnected…]"
// chrome desynced its grid from tmux's and nothing repainted it.
test('a dropped socket reconnects to a clean, working terminal', async ({ page }) => {
  // Capture the live socket objects so the test can drop one. Chromium's
  // setOffline only gates NEW requests — it leaves an established WebSocket
  // open — so emulated offline cannot produce the blip this test needs.
  await page.addInitScript(() => {
    const Original = window.WebSocket;
    (window as unknown as { __termSockets: WebSocket[] }).__termSockets = [];
    window.WebSocket = new Proxy(Original, {
      construct(target, args: [string, (string | string[])?]) {
        const ws = new target(...args);
        if (String(args[0]).includes('/term')) {
          (window as unknown as { __termSockets: WebSocket[] }).__termSockets.push(ws);
        }
        return ws;
      },
    });
  });

  await page.goto('/');
  await page.fill('#pw', 'e2e');
  await page.click('button:has-text("Unlock")');

  const localhost = page.locator('.box .name', { hasText: 'localhost' });
  await expect(localhost).toBeVisible({ timeout: 10000 });
  await localhost.click();
  const screen = page.locator('.xterm-rows').first();
  await expect(screen).toContainText(/[#$%>]/, { timeout: 15000 });

  // Markers no earlier run can have left on the screen. Every spec attaches the
  // same tmux session, so with a fixed string a retry or a --repeat-each run
  // found the previous run's copies already there, the wait below passed before
  // this run's command had even echoed, and the count after the reconnect came
  // out two higher (#36).
  const nonce = Date.now().toString(36);
  const before = `RECONNECT_BEFORE_${nonce}`;
  const after = `RECONNECT_AFTER_${nonce}`;
  const copies = async (marker: string) => ((await screen.textContent()) ?? '').split(marker).length - 1;

  // Two copies once the command has run: the tty's echo of the typed line, and
  // the command's own output a moment later. Counting at the first sight of the
  // marker could catch the echo alone.
  await page.keyboard.type(`echo ${before}\n`);
  await expect.poll(() => copies(before), { timeout: 15000 }).toBe(2);

  // Drop the socket the way a network blip does; the client's own backoff
  // reconnects it into the still-live PTY.
  await page.evaluate(() => {
    const socks = (window as unknown as { __termSockets: WebSocket[] }).__termSockets;
    socks[socks.length - 1].close();
  });
  await page.waitForFunction(() => {
    const socks = (window as unknown as { __termSockets: WebSocket[] }).__termSockets;
    return socks.length > 1 && socks[socks.length - 1].readyState === WebSocket.OPEN;
  }, null, { timeout: 20000 });

  // The rebuilt screen carries none of the client's own reconnect chrome…
  await expect(screen).not.toContainText('disconnected', { timeout: 15000 });
  await expect(screen).not.toContainText('connecting to');

  // And it is still a working terminal.
  await page.keyboard.type(`echo ${after}\n`);
  await expect.poll(() => copies(after), { timeout: 15000 }).toBe(2);
  // …and no second copy of what was already on it. Counted only now: the server
  // sends the replay before it adds the socket as a listener (sessions.js
  // attach), so once this command's output is on screen the whole replay has
  // been rendered, and a duplicate it carried would show here.
  expect(await copies(before)).toBe(2);
});
