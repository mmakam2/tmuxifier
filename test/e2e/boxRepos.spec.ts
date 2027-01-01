import { test, expect, type Page } from '@playwright/test';

// Edit Box → Repos (githubReposSection.ts over githubView.ts). The server's GitHub host
// is fixed, so the stand-in is the browser's own API calls: the account list and the box's repo
// routes are answered here, and nothing reaches GitHub or gives the fixture box a token. The box
// record itself is saved for real, as by any Edit Box save.

const BOX = 'untagged-worker';
const HOSTILE = 'you/<img src=x onerror="window.__pwned=1">';

type Repo = { repoId: number; accountId: string; level: 'read' | 'write'; fullName: string };
const stored: Repo[] = [{ repoId: 1, accountId: 'a1', level: 'read', fullName: 'you/billing-api' }];
const AVAILABLE = {
  accounts: [
    {
      accountId: 'a1', ownerLogin: 'you', error: null, truncated: false,
      repos: [
        { repoId: 1, fullName: 'you/billing-api', private: true },
        { repoId: 2, fullName: 'you/shared-protos', private: true },
        { repoId: 3, fullName: HOSTILE, private: false },
      ],
    },
    { accountId: 'a2', ownerLogin: 'your-org', error: 'Bad credentials', truncated: false, repos: [] },
    { accountId: 'a3', ownerLogin: 'big-org', error: null, truncated: true, repos: [{ repoId: 1, fullName: 'you/billing-api', private: true }] },
  ],
};
const OFF = { state: 'off', renewedAt: null, reason: null, account: null, notGranted: [], notConnected: [], report: null };

interface Stub { repos?: Repo[]; status?: object; refuse?: string; refuseStatus?: number; getError?: string; hold?: Promise<void> }

async function stubApi(page: Page, opts: Stub = {}) {
  const puts: unknown[] = [];
  const view = { repos: opts.repos ?? stored, sshRewrite: true, status: opts.status ?? OFF };
  await page.route('**/api/github/repos', (route) => route.fulfill({ json: AVAILABLE }));
  await page.route('**/api/boxes/*/repos', async (route) => {
    const req = route.request();
    if (req.method() === 'GET') {
      await opts.hold;
      if (opts.getError) return route.fulfill({ status: 502, json: { error: opts.getError } });
      return route.fulfill({ json: view });
    }
    puts.push(req.postDataJSON());
    return opts.refuse
      ? route.fulfill({ status: opts.refuseStatus ?? 400, json: { error: opts.refuse } })
      : route.fulfill({ json: view });
  });
  return puts;
}

async function openRepos(page: Page) {
  await page.goto('/');
  await page.fill('#pw', 'e2e');
  await page.click('button:has-text("Unlock")');
  await page.locator('.box', { has: page.locator('.name', { hasText: new RegExp(`^${BOX}$`) }) }).first().locator('.edit').click();
  await expect(page.getByRole('heading', { name: 'Edit box' })).toBeVisible();
  await page.getByRole('tab', { name: /^Repos/ }).click();
  return page.locator('.modal.box-modal .gh-repos');
}

// Save, and wait out the setup run an Edit Box save starts, so the next test finds the box idle.
async function save(page: Page) {
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('heading', { name: 'Edit box' })).toHaveCount(0, { timeout: 10000 });
  const boxes = (await (await page.request.get('/api/boxes')).json()) as { id: string; label: string }[];
  const id = boxes.find((b) => b.label === BOX)!.id;
  await expect.poll(async () => {
    const res = await page.request.get(`/api/boxes/${id}/setup`);
    return res.status() === 204 ? 'none' : (await res.json()).status;
  }, { timeout: 120000, intervals: [500, 1000] }).not.toBe('running');
}

const row = (page: Page, name: string) => page.locator('.gh-repo', { has: page.getByText(name, { exact: true }) });

test('a repo picked from the list marks the tab and is sent once, without its name', async ({ page }) => {
  const puts = await stubApi(page);
  const section = await openRepos(page);
  await expect(section.locator('.gh-repo')).toHaveCount(1);

  await section.getByRole('button', { name: 'Add repo' }).click();
  // The chosen repo is not offered again; the account that failed says why.
  await expect(section.locator('.gh-pick')).toHaveText(['you/shared-protos', HOSTILE]);
  await expect(section.locator('.gh-picker')).toContainText('Bad credentials');
  // An account whose list was cut says so, in its own group, also with nothing of it to offer.
  await expect(section.locator('.gh-group', { hasText: 'big-org' })).toContainText('Only the first 1000 repos of big-org are listed.');
  await section.getByLabel('Filter repos').fill('proto');
  await expect(section.locator('.gh-pick')).toHaveText(['you/shared-protos']);
  // Enter in the filter must not save the modal.
  await section.getByLabel('Filter repos').press('Enter');
  await section.locator('.gh-pick').click();
  await expect(section.locator('.gh-repo')).toHaveCount(2);
  await expect(section.getByLabel('Access to you/shared-protos')).toHaveValue('read');

  await page.getByRole('tab', { name: /^Box/ }).click();
  await expect(page.getByRole('tab', { name: 'Repos, unsaved changes' })).toHaveText('Reposedited');
  // Repo access is not an agent setting: the Agents tab says nothing about it.
  await expect(page.getByRole('tab', { name: /^Agents/ })).toHaveText('Agents');
  expect(puts).toEqual([]);
  await save(page);
  expect(puts).toEqual([{
    repos: [{ repoId: 1, accountId: 'a1', level: 'read' }, { repoId: 2, accountId: 'a1', level: 'read' }],
    sshRewrite: true,
  }]);
});

test('a level, a removal and the tick are sent; a repo of a gone account stays listed; names are text', async ({ page }) => {
  const puts = await stubApi(page, {
    repos: [
      stored[0],
      { repoId: 3, accountId: 'a1', level: 'write', fullName: HOSTILE },
      { repoId: 7, accountId: 'gone', level: 'write', fullName: 'you/old-tool' },
    ],
  });
  const section = await openRepos(page);
  await expect(section.locator('.gh-repo')).toHaveCount(3);
  await expect(section.locator('.gh-repo-name').nth(1)).toHaveText(HOSTILE);
  await expect(section.locator('img')).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
  await expect(row(page, 'you/old-tool')).toContainText('account not connected');

  await section.getByLabel('Access to you/billing-api').selectOption('write');
  await section.getByRole('button', { name: `Remove ${HOSTILE}` }).click();
  await section.getByLabel('Use this access for git@github.com remotes').uncheck();
  await save(page);
  expect(puts).toEqual([{
    repos: [{ repoId: 1, accountId: 'a1', level: 'write' }, { repoId: 7, accountId: 'gone', level: 'write' }],
    sshRewrite: false,
  }]);
});

test('the status line and the box\'s notes show, and an untouched section sends nothing', async ({ page }) => {
  const report = { gh: true, git: true, wrapper: 'installed', pathLine: false, ownLogin: true, include: 'ok' };
  const puts = await stubApi(page, { status: { ...OFF, state: 'fresh', renewedAt: Date.now() - 5 * 60_000, report } });
  const section = await openRepos(page);
  await expect(section.locator('.gh-status')).toHaveText('Access fresh, renewed 5 min ago');
  await expect(section.locator('.gh-repo-note')).toHaveText([
    'Rerun setup to put the scoped gh on PATH.',
    'This box still has its own GitHub login.',
  ]);
  // A change that is put back is no change.
  const level = section.getByLabel('Access to you/billing-api');
  await level.selectOption('write');
  await level.selectOption('read');
  await page.getByRole('tab', { name: /^Box/ }).click();
  await expect(page.getByRole('tab', { name: /^Repos/ })).toHaveText('Repos');
  await save(page);
  expect(puts).toEqual([]);
});

test('Save before the list has loaded sends nothing', async ({ page }) => {
  let release!: () => void;
  const puts = await stubApi(page, { hold: new Promise<void>((resolve) => { release = resolve; }) });
  const section = await openRepos(page);
  await expect(section).toContainText('Loading repos…');
  await save(page);
  release();
  expect(puts).toEqual([]);
});

for (const [refuseStatus, refuse] of [[400, 'repo not granted to the app'], [502, 'Server Error']] as const) {
  test(`a list refused with ${refuseStatus} keeps the modal open on the Repos tab with the reason`, async ({ page }) => {
    const puts = await stubApi(page, { refuse, refuseStatus });
    const section = await openRepos(page);
    await section.getByLabel('Access to you/billing-api').selectOption('write');
    await page.getByRole('tab', { name: /^Box/ }).click();
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(page.locator('.modal.box-modal > .err')).toHaveText(`Box saved, but the repo settings were not: ${refuse}`);
    await expect(page.getByRole('tab', { name: /^Repos/ })).toHaveAttribute('aria-selected', 'true');
    await expect(section.getByLabel('Access to you/billing-api')).toHaveValue('write');
    expect(puts).toHaveLength(1);
    await page.getByRole('button', { name: 'Cancel' }).click();
  });
}

test('when the list cannot be read, Save keeps the box and sends no list', async ({ page }) => {
  const puts = await stubApi(page, { getError: 'Server Error' });
  const section = await openRepos(page);
  await expect(section).toContainText('Repo settings are unavailable');
  await expect(section.locator('.gh-repo')).toHaveCount(0);
  // The modal closing is the box save having gone through.
  const patched = page.waitForResponse((r) => r.request().method() === 'PATCH' && /\/api\/boxes\/[^/]+$/.test(r.url()) && r.ok());
  await save(page);
  await patched;
  expect(puts).toEqual([]);
});

test('at 50 repos no more can be added, and the section says why', async ({ page }) => {
  await stubApi(page, {
    repos: Array.from({ length: 50 }, (_, i) => ({ repoId: 100 + i, accountId: 'a1', level: 'read' as const, fullName: `you/repo-${i}` })),
  });
  const section = await openRepos(page);
  await expect(section.getByRole('button', { name: 'Add repo' })).toBeDisabled();
  await expect(section).toContainText('At most 50 repos per box');
  await section.getByRole('button', { name: 'Remove you/repo-0' }).click();
  await expect(section.getByRole('button', { name: 'Add repo' })).toBeEnabled();
  await page.getByRole('button', { name: 'Cancel' }).click();
});
