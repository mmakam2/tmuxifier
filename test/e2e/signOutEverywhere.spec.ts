import { test, expect, type Page } from '@playwright/test';

// Log-out ends the browser it is pressed in; "Sign out everywhere" (Settings →
// Passkeys) ends them all. Two browser contexts stand for two browsers: they
// share nothing, so each holds its own session.

async function login(page: Page) {
  await page.goto('/');
  await page.fill('#pw', 'e2e');
  await page.click('button:has-text("Unlock")');
  await expect(page.locator('#logout')).toBeVisible({ timeout: 10000 });
}
const me = async (page: Page) => (await page.request.get('/api/me')).status();

test('Sign out everywhere ends this browser and another one, and only on the second press', async ({ browser }) => {
  const one = await browser.newContext(); const two = await browser.newContext();
  const a = await one.newPage(); const b = await two.newPage();
  await login(a); await login(b);

  await a.click('#settings');
  await a.click('[data-tab="passkeys"]');
  const button = a.locator('#sign-out-everywhere');
  await expect(button).toHaveText('Sign out everywhere');
  await expect(a.locator('.sign-out-all')).toContainText('Ends every browser session, this one included. Devices and the MCP server stay signed in.');

  await button.click();
  await expect(button).toHaveText('Press again to sign out everywhere');
  expect(await me(b)).toBe(200); // one press ends nothing
  expect(await me(a)).toBe(200);

  await button.click();
  await expect(a.locator('#pw')).toBeVisible({ timeout: 10000 }); // this browser is on the sign-in page
  expect(await me(a)).toBe(401);
  expect(await me(b)).toBe(401);
  // The other browser finds out at its next request and lands on the sign-in page too.
  await b.reload();
  await expect(b.locator('#pw')).toBeVisible({ timeout: 10000 });
  await one.close(); await two.close();
});

test('an armed button disarms by itself', async ({ page }) => {
  await login(page);
  await page.click('#settings');
  await page.click('[data-tab="passkeys"]');
  const button = page.locator('#sign-out-everywhere');
  await button.click();
  await expect(button).toHaveText('Press again to sign out everywhere');
  await expect(button).toHaveText('Sign out everywhere', { timeout: 6000 });
  expect(await me(page)).toBe(200);
});

test('the header log-out ends only this browser', async ({ browser }) => {
  const one = await browser.newContext(); const two = await browser.newContext();
  const a = await one.newPage(); const b = await two.newPage();
  await login(a); await login(b);
  await a.click('#logout');
  await expect(a.locator('#logout')).toHaveCount(0);
  expect(await me(a)).toBe(401);
  expect(await me(b)).toBe(200);
  await one.close(); await two.close();
});
