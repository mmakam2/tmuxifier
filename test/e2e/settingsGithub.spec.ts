import { test, expect, type Page } from '@playwright/test';

// Settings → GitHub end to end (settingsGithub.ts over githubView.ts), and the return from
// GitHub at boot (main.ts). The server's GitHub host is fixed, so the stand-in is the browser's
// own API calls: every /api/github/ request is answered here, and nothing reaches GitHub.

const ACCOUNTS = [
  { id: 'a1', ownerLogin: 'you', ownerType: 'User', appName: 'tmuxifier-one', appSlug: 'tmuxifier-one', installed: true, repoCount: 4, ignoredInstallations: 1, error: null },
  { id: 'a2', ownerLogin: 'your-org', ownerType: 'Organization', appName: 'tmuxifier-two', appSlug: 'tmuxifier-two', installed: false, repoCount: null, ignoredInstallations: 0, error: null },
];
const PEM = '-----BEGIN RSA PRIVATE KEY-----\nnot-a-real-key\n-----END RSA PRIVATE KEY-----';

type Call = { method: string; path: string; search: string; body: unknown; address?: string };
// A route answer held back until the test lets it go.
function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { wait, open };
}
type Holds = { list?: Promise<void>; convert?: Promise<void>; remove?: Promise<void> };

// A small stand-in for the account routes. `accounts` is live: paste and delete change it.
async function stubApi(page: Page, opts: { accounts?: typeof ACCOUNTS; max?: number; convertError?: string; pasteError?: string; holds?: Holds } = {}) {
  let accounts = [...(opts.accounts ?? ACCOUNTS)];
  const calls: Call[] = [];
  await page.route('**/api/github/**', async (route) => {
    const req = route.request();
    const { pathname: path, search } = new URL(req.url());
    const method = req.method();
    const call: Call = { method, path, search, body: req.postData() ? req.postDataJSON() : null };
    calls.push(call);
    if (method === 'GET' && path === '/api/github/accounts') {
      await opts.holds?.list;
      // A refreshed read finds one more repo on the first account.
      const seen = search === '?refresh=1' ? accounts.map((a) => (a.id === 'a1' ? { ...a, repoCount: 5 } : a)) : accounts;
      return route.fulfill({ json: { accounts: seen, max: opts.max ?? 5 } });
    }
    if (path === '/api/github/accounts/manifest') {
      return route.fulfill({ json: { action: 'https://github.com/organizations/your-org/settings/apps/new?state=tmxgh-s1', manifest: { name: 'tmuxifier-three', public: false }, state: 'tmxgh-s1' } });
    }
    if (path === '/api/github/accounts/convert') {
      call.address = await page.evaluate(() => location.search);
      await opts.holds?.convert;
      return opts.convertError
        ? route.fulfill({ status: 400, json: { error: opts.convertError } })
        : route.fulfill({ status: 201, json: { account: ACCOUNTS[1] } });
    }
    if (method === 'POST' && path === '/api/github/accounts') {
      return opts.pasteError
        ? route.fulfill({ status: 400, json: { error: opts.pasteError } })
        : route.fulfill({ status: 201, json: { account: ACCOUNTS[0] } });
    }
    if (method === 'DELETE') {
      await opts.holds?.remove;
      accounts = accounts.filter((a) => `/api/github/accounts/${a.id}` !== path);
      return route.fulfill({ json: { ok: true } });
    }
    return route.fulfill({ status: 404, json: { error: 'not found' } });
  });
  return calls;
}

async function unlock(page: Page) {
  await page.fill('#pw', 'e2e');
  await page.click('button:has-text("Unlock")');
  await expect(page.locator('.box .name', { hasText: 'localhost' })).toBeVisible({ timeout: 10000 });
}

async function openGithub(page: Page) {
  await page.goto('/');
  await unlock(page);
  await page.click('#settings');
  await page.click('[data-tab="github"]');
  await expect(page.getByRole('heading', { name: 'GitHub accounts' })).toBeVisible();
}

test('the tab lists each account with its line, the install link and the limits', async ({ page }) => {
  await stubApi(page);
  await openGithub(page);

  const rows = page.locator('.gh-account');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText('you');
  await expect(rows.nth(0)).toContainText('tmuxifier-one');
  await expect(rows.nth(0).locator('.gh-line')).toHaveText('4 repos, 1 other installation ignored');
  await expect(rows.nth(1).locator('.gh-line')).toHaveText('App created. Install it on your-org and choose its repos.');
  const link = rows.nth(1).getByRole('link');
  await expect(link).toHaveAttribute('href', 'https://github.com/apps/tmuxifier-two/installations/new');
  await expect(link).toHaveAttribute('target', '_blank');
  await expect(link).toHaveAttribute('rel', 'noopener noreferrer');

  const content = page.locator('.pve-content');
  await expect(content).toContainText('Tmuxifier can never give a box a repo that no connected app is installed on.');
  await expect(content.locator('.gh-steps li')).toHaveCount(3);
});

test('Connect with an organization posts the manifest form to GitHub', async ({ page }) => {
  const calls = await stubApi(page);
  let posted: { url: string; body: string | null } | null = null;
  await page.route('https://github.com/**', async (route) => {
    posted = { url: route.request().url(), body: route.request().postData() };
    await route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>stand-in</title>' });
  });
  await openGithub(page);

  await page.getByLabel('An organization').check();
  const name = page.getByLabel('Organization name');
  await name.fill('a/b');
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(page.locator('.gh-connect .pve-err')).toContainText('Organization name:');
  expect(calls.filter((c) => c.path.endsWith('/manifest'))).toHaveLength(0);

  await name.fill('your-org');
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await page.waitForURL(/^https:\/\/github\.com\//);
  expect(calls.find((c) => c.path.endsWith('/manifest'))?.body).toEqual({ org: 'your-org' });
  expect(posted!.url).toBe('https://github.com/organizations/your-org/settings/apps/new?state=tmxgh-s1');
  const field = new URLSearchParams(posted!.body ?? '').get('manifest');
  expect(JSON.parse(field!)).toEqual({ name: 'tmuxifier-three', public: false });
});

test('Disconnect takes two presses', async ({ page }) => {
  const calls = await stubApi(page);
  await openGithub(page);

  const first = page.locator('.gh-account').nth(0);
  await first.getByRole('button', { name: 'Disconnect' }).click();
  await expect(first.getByRole('button', { name: 'Really disconnect?' })).toBeFocused();
  expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(0);
  await first.getByRole('button', { name: 'Really disconnect?' }).click();
  await expect(page.locator('.gh-account')).toHaveCount(1);
  expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual(['/api/github/accounts/a1']);
});

for (const [outcome, pasteError] of [['accepted', undefined], ['refused', 'not a private key']] as const) {
  test(`a pasted key that is ${outcome} is cleared from the form and shown nowhere`, async ({ page }) => {
    const calls = await stubApi(page, { pasteError });
    await openGithub(page);

    await page.getByText('Paste an app’s id and private key instead').click();
    await page.getByLabel('App id').fill('123456');
    const key = page.getByLabel('Private key');
    await key.fill(PEM);
    await page.getByRole('button', { name: 'Add app' }).click();

    await expect(page.locator('.gh-notice')).toHaveText(pasteError ?? 'Connected you.');
    await expect(key).toHaveValue('');
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({ appId: '123456', privateKey: PEM });
    expect(await page.content()).not.toContain('not-a-real-key');
  });
}

test('at the account limit the connect controls are disabled with the reason', async ({ page }) => {
  await stubApi(page, { max: 2 });
  await openGithub(page);

  await expect(page.locator('.gh-full')).toContainText('2 accounts are connected, the most Tmuxifier holds.');
  await expect(page.getByRole('button', { name: 'Connect', exact: true })).toBeDisabled();
  await expect(page.getByLabel('An organization')).toBeDisabled();
  await page.getByText('Paste an app’s id and private key instead').click();
  await expect(page.getByRole('button', { name: 'Add app' })).toBeDisabled();
});

test('the return from GitHub converts once, leaves a clean address and shows the tab', async ({ page }) => {
  await page.goto('/');
  await unlock(page);
  const calls = await stubApi(page);
  await page.goto('/?code=abc&state=tmxgh-x');

  await expect(page.locator('.gh-notice')).toHaveText('Connected your-org.');
  await expect(page.locator('[data-tab="github"]')).toHaveClass(/active/);
  expect(new URL(page.url()).search).toBe('');
  // Bare before the code was sent, not only afterwards; and the list it then reads is fresh.
  expect(calls.find((c) => c.path.endsWith('/convert'))?.address).toBe('');
  expect(calls.find((c) => c.method === 'GET')?.search).toBe('?refresh=1');
  await page.reload();
  await expect(page.locator('.box .name', { hasText: 'localhost' })).toBeVisible({ timeout: 10000 });
  expect(calls.filter((c) => c.path.endsWith('/convert')).map((c) => c.body)).toEqual([{ code: 'abc', state: 'tmxgh-x' }]);
});

test('a refused return shows the server\'s words in the tab', async ({ page }) => {
  await page.goto('/');
  await unlock(page);
  await stubApi(page, { convertError: 'bad state' });
  await page.goto('/?code=abc&state=tmxgh-x');
  await expect(page.locator('.gh-notice')).toHaveText('bad state');
});

// The state belongs to the session that asked for it, so a return that meets the login screen
// cannot succeed: it is dropped, and nothing is sent after unlocking.
test('a return that meets the login screen is dropped', async ({ page }) => {
  const calls = await stubApi(page);
  await page.goto('/?code=abc&state=tmxgh-x');
  await expect(page.locator('#pw')).toBeVisible();
  expect(new URL(page.url()).search).toBe('');
  await unlock(page);
  await expect(page.locator('.settings-modal')).toHaveCount(0);
  expect(calls).toHaveLength(0);
});

test('names from GitHub are rendered as text', async ({ page }) => {
  const hostile = '<img src=x onerror="window.__pwned=1">';
  await stubApi(page, { accounts: [{ ...ACCOUNTS[0], ownerLogin: hostile, appName: hostile, error: hostile }] });
  await openGithub(page);

  const row = page.locator('.gh-account');
  await expect(row.locator('strong')).toHaveText(hostile);
  await expect(row.locator('.gh-line')).toHaveText(hostile);
  await expect(row.locator('img')).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
});

test('Refresh reads GitHub again and repaints the count', async ({ page }) => {
  const holds: Holds = {};
  const calls = await stubApi(page, { holds });
  await openGithub(page);
  const line = page.locator('.gh-account').nth(0).locator('.gh-line');
  await expect(line).toHaveText('4 repos, 1 other installation ignored');

  const held = gate();
  holds.list = held.wait;
  const refresh = page.getByRole('button', { name: 'Refresh' });
  await refresh.click();
  await expect(refresh).toBeDisabled();
  held.open();
  await expect(line).toHaveText('5 repos, 1 other installation ignored');
  await expect(refresh).toBeEnabled();
  expect(calls.filter((c) => c.method === 'GET').map((c) => c.search)).toEqual(['', '?refresh=1']);
});

test('a Disconnect in flight stays disabled while another row is armed', async ({ page }) => {
  const held = gate();
  const calls = await stubApi(page, { holds: { remove: held.wait } });
  await openGithub(page);

  const rows = page.locator('.gh-account');
  await rows.nth(0).getByRole('button').click();
  await rows.nth(0).getByRole('button').click();
  await rows.nth(1).getByRole('button').click();
  await expect(rows.nth(1).getByRole('button')).toHaveText('Really disconnect?');
  await expect(rows.nth(0).getByRole('button')).toBeDisabled();
  held.open();
  await expect(rows).toHaveCount(1);
  expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(1);
});

test('the boot notice survives a tab switch while the list is loading', async ({ page }) => {
  await page.goto('/');
  await unlock(page);
  const held = gate();
  await stubApi(page, { convertError: 'bad state', holds: { list: held.wait } });
  await page.goto('/?code=abc&state=tmxgh-x');
  await expect(page.locator('.pve-content')).toHaveText('Loading…');
  await page.click('[data-tab="boxes"]');
  await page.click('[data-tab="github"]');
  held.open();
  await expect(page.locator('.gh-notice')).toHaveText('bad state');
});

test('a return that finds Settings already open uses it', async ({ page }) => {
  await page.goto('/');
  await unlock(page);
  const held = gate();
  await stubApi(page, { holds: { convert: held.wait } });
  await page.goto('/?code=abc&state=tmxgh-x');
  await page.click('#settings');
  await expect(page.locator('.settings-modal')).toHaveCount(1);
  held.open();
  await expect(page.locator('.gh-notice')).toHaveText('Connected your-org.');
  await expect(page.locator('.settings-modal')).toHaveCount(1);
  await expect(page.locator('[data-tab="github"]')).toHaveClass(/active/);
});
