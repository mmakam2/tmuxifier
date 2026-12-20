import { test, expect, type Page } from '@playwright/test';

// The rail's head: under the nameplate a ledger, one row per destination (a
// drawn mark, the name, a count where there is one), and the Add box key beside
// the search field. The collapsed rail keeps every row as its mark alone.
// The rows' order and names are unit-tested (test/railNav.test.js); this file
// is what only a browser can say: where things land, what stays reachable
// collapsed and at phone width, and that the keys still do their work.

async function login(page: Page) {
  await page.goto('/');
  await page.fill('#pw', 'e2e');
  await page.click('button:has-text("Unlock")');
  await expect(page.locator('.box .name', { hasText: 'localhost' })).toBeVisible({ timeout: 10000 });
}

const boxOf = async (page: Page, selector: string) => (await page.locator(selector).first().boundingBox())!;

// The fixture has no Proxmox host profile, so that row is hidden (its own test below shows it).
const ROWS: Array<[string, string]> = [
  ['#fleet-toggle', 'Fleet Command'],
  ['#fleet-jobs', 'Fleet Jobs'],
  ['#events', 'Events'],
  ['#messages', 'Messages'],
  ['#layouts', 'Layouts'],
];

async function collapse(page: Page) {
  await page.click('#sidebar-toggle');
  await expect(page.locator('.layout')).toHaveClass(/sidebar-collapsed/);
  await expect.poll(async () => (await boxOf(page, '.sidebar')).width).toBeLessThanOrEqual(64);
}

test('the ledger is one full-width row per destination, between the nameplate and the search field', async ({ page }) => {
  await login(page);
  await expect(page.locator('#proxmox')).toBeHidden();
  const brand = await boxOf(page, '.brand');
  let floor = brand.y + brand.height;
  const first = await boxOf(page, ROWS[0][0]);
  for (const [id, name] of ROWS) {
    const row = await boxOf(page, id);
    expect(row.y, `${id} is under the row before it`).toBeGreaterThanOrEqual(floor);
    expect(row.height, id).toBe(28);
    expect({ x: row.x, w: row.width }, `${id} spans the same width as the first row`).toEqual({ x: first.x, w: first.width });
    await expect(page.locator(`${id} .rail-label`)).toHaveText(name);
    await expect(page.locator(`${id} .rail-label`)).toBeVisible();
    // The mark is a 16px drawing left of the name, in the row's own colour.
    const mark = await boxOf(page, `${id} svg.rail-icon`);
    const label = await boxOf(page, `${id} .rail-label`);
    expect({ w: mark.width, h: mark.height }, id).toEqual({ w: 16, h: 16 });
    expect(mark.x + mark.width, id).toBeLessThan(label.x);
    floor = row.y + row.height;
  }
  expect(first.width, 'a row is as wide as the brand row above it').toBe(brand.width);
  expect((await boxOf(page, '#search')).y).toBeGreaterThanOrEqual(floor);
});

test('with a Proxmox host the Proxmox row sits between Messages and Layouts', async ({ page }) => {
  await login(page);
  // What main.ts does once a host profile exists; the fixture has none.
  await page.evaluate(() => { (document.querySelector('#proxmox') as HTMLElement).hidden = false; });
  const messages = await boxOf(page, '#messages');
  const proxmox = await boxOf(page, '#proxmox');
  const layouts = await boxOf(page, '#layouts');
  expect(proxmox.y).toBe(messages.y + messages.height);
  expect(layouts.y).toBe(proxmox.y + proxmox.height);
  await expect(page.locator('#proxmox .rail-label')).toHaveText('Proxmox');
});

test('the Add box key is a square key beside the search field, and opens the Add box panel', async ({ page }) => {
  await login(page);
  const search = await boxOf(page, '#search');
  const key = await boxOf(page, '#add');
  expect(key.y).toBe(search.y);
  expect(key.height).toBe(search.height);
  expect(key.width).toBe(key.height);
  expect(key.x - (search.x + search.width), 'right of the field, a small gap away').toBeGreaterThan(0);
  expect(key.x - (search.x + search.width)).toBeLessThanOrEqual(8);
  const brand = await boxOf(page, '.brand');
  expect(Math.round(key.x + key.width), 'the row ends where the brand row ends').toBe(Math.round(brand.x + brand.width));
  await expect(page.locator('#add svg.rail-icon')).toBeVisible();

  await page.getByRole('button', { name: 'Add box', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Add box' })).toBeVisible();
});

test('the brand row keys are drawn marks, and the collapse key keeps its mark through a press', async ({ page }) => {
  await login(page);
  for (const id of ['#sidebar-toggle', '#settings', '#logout']) {
    await expect(page.locator(`${id} svg.rail-icon`), id).toBeVisible();
    expect((await page.locator(id).textContent())!.trim(), `${id} types no glyph`).toBe('');
  }
  await page.getByRole('button', { name: 'Collapse sidebar' }).click();
  await expect(page.getByRole('button', { name: 'Expand sidebar' })).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('#sidebar-toggle svg.rail-icon')).toBeVisible();
  await page.getByRole('button', { name: 'Expand sidebar' }).click();
  await expect(page.getByRole('button', { name: 'Collapse sidebar' })).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('#sidebar-toggle svg.rail-icon')).toBeVisible();
});

// Where the collapse key's chevron points, measured on the screen: the x of
// its point (the middle of the stroke) against the x of its two ends.
const chevron = (page: Page) => page.locator('#sidebar-toggle svg.rail-icon path').evaluate((el) => {
  const path = el as SVGPathElement;
  const toScreen = path.getScreenCTM()!;
  const length = path.getTotalLength();
  const x = (at: number) => { const p = path.getPointAtLength(at); return new DOMPoint(p.x, p.y).matrixTransform(toScreen).x; };
  const [point, a, b] = [x(length / 2), x(0), x(length)];
  return point < Math.min(a, b) - 1 ? 'left' : point > Math.max(a, b) + 1 ? 'right' : 'neither';
});

test('the collapse key is an arrow: it points left while the sidebar is open and right while it is collapsed', async ({ page }) => {
  await login(page);
  expect(await chevron(page)).toBe('left');
  await page.getByRole('button', { name: 'Collapse sidebar' }).click();
  await expect(page.locator('.layout')).toHaveClass(/sidebar-collapsed/);
  expect(await chevron(page)).toBe('right');
  // A reload opens the page collapsed: the arrow is right from the first paint.
  await page.reload();
  await expect(page.getByRole('button', { name: 'Expand sidebar' })).toBeVisible({ timeout: 10000 });
  expect(await chevron(page)).toBe('right');
  await page.getByRole('button', { name: 'Expand sidebar' }).click();
  await expect(page.locator('.layout')).not.toHaveClass(/sidebar-collapsed/);
  expect(await chevron(page)).toBe('left');
});

test('the collapsed rail keeps every destination as its mark, named and working', async ({ page }) => {
  await login(page);
  await collapse(page);
  const rail = await boxOf(page, '.sidebar');
  let floor = (await boxOf(page, '#logout')).y;
  for (const [id, name] of ROWS) {
    const key = page.locator(id);
    await expect(key, id).toBeVisible();
    const b = await boxOf(page, id);
    expect(b.x, id).toBeGreaterThanOrEqual(rail.x);
    expect(b.x + b.width, id).toBeLessThanOrEqual(rail.x + rail.width);
    expect(b.y, `${id} is under the key before it`).toBeGreaterThan(floor);
    floor = b.y;
    await expect(page.locator(`${id} svg.rail-icon`), id).toBeVisible();
    // The name is clipped, not removed: nothing of it is drawn, and the key still answers to it.
    const label = await boxOf(page, `${id} .rail-label`);
    expect(label.width, id).toBeLessThanOrEqual(1);
    // (From its start: a row with a count adds it to the name, "Events, 3 unseen".)
    await expect(page.getByRole('button', { name: new RegExp(`^${name}`) }), name).toHaveCount(1);
  }
  // The field, its Add box key and the list belong to the open rail only.
  await expect(page.locator('#add')).toBeHidden();
  await expect(page.locator('#search')).toBeHidden();

  await page.getByRole('button', { name: /^Events/ }).click();
  await expect(page.locator('#events-panel')).toHaveClass(/\bopen\b/);
  await expect(page.locator('#events')).toHaveClass(/\bactive\b/);
  await page.locator('#events-panel .fleet-panel-close').click();
  await expect(page.locator('#events')).not.toHaveClass(/\bactive\b/);
});

// The sidebar clips what leaves it, and the widest count is "99+".
test('a count in the collapsed rail is a whole pill on its key\'s corner, inside the rail', async ({ page }) => {
  await login(page);
  await collapse(page);
  // Shown and measured in one step: the next status poll hides a count the server does not have.
  const m = await page.evaluate(() => {
    const rect = (el: Element) => { const r = el.getBoundingClientRect(); return { l: r.left, r: r.right, t: r.top, b: r.bottom, w: r.width }; };
    const events = document.querySelector('#events-badge') as HTMLElement;
    events.textContent = '99+';
    events.hidden = false;
    const jobs = document.querySelector('#fleet-jobs .rail-count') as HTMLElement;
    (jobs.querySelector('.rail-count-n') as HTMLElement).textContent = '12';
    jobs.hidden = false;
    return {
      rail: rect(document.querySelector('.sidebar')!),
      events: rect(events), eventsKey: rect(document.querySelector('#events')!), eventsMark: rect(document.querySelector('#events svg')!),
      jobs: rect(jobs), jobsKey: rect(document.querySelector('#fleet-jobs')!),
      unit: getComputedStyle(jobs.querySelector('.rail-count-unit')!).display,
    };
  });
  for (const [pill, key] of [[m.events, m.eventsKey], [m.jobs, m.jobsKey]]) {
    expect(pill.l).toBeGreaterThanOrEqual(m.rail.l);
    expect(pill.r).toBeLessThanOrEqual(m.rail.r);
    expect(pill.t, 'on the top edge of its key').toBeLessThanOrEqual(key.t);
    expect(pill.b).toBeGreaterThan(key.t);
    expect(pill.r, 'past the right edge of its key').toBeGreaterThan(key.r);
  }
  // It may touch the mark's corner; it never covers the mark's middle.
  expect(m.events.b).toBeLessThan((m.eventsMark.t + m.eventsMark.b) / 2);
  // Only the number: the key's name carries the unit there.
  expect(m.unit).toBe('none');
});

// Fleet Command reveals a bar and checkboxes that live in the open rail: armed
// behind a collapsed rail it would light up and show nothing.
test('Fleet Command pressed in the collapsed rail opens the rail and arms', async ({ page }) => {
  await login(page);
  await collapse(page);
  await page.getByRole('button', { name: 'Fleet Command', exact: true }).click();
  await expect(page.locator('.layout')).not.toHaveClass(/sidebar-collapsed/);
  await expect(page.locator('#fleet-toggle')).toHaveClass(/\bactive\b/);
  await expect(page.locator('#fleet-bar')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Collapse sidebar' })).toHaveAttribute('aria-expanded', 'true');
  // Remembered like a press of the collapse key.
  expect(await page.evaluate(() => localStorage.getItem('tmuxifier.sidebarCollapsed'))).toBe('0');

  await page.getByRole('button', { name: 'Fleet Command', exact: true }).click();
  await expect(page.locator('#fleet-toggle')).not.toHaveClass(/\bactive\b/);
  await expect(page.locator('#fleet-bar')).toBeHidden();
  await expect(page.locator('.layout')).not.toHaveClass(/sidebar-collapsed/);
});

test('a row whose drawer is open is lit, and unlit again when it closes', async ({ page }) => {
  await login(page);
  const row = page.locator('#fleet-jobs');
  const paint = () => row.evaluate((n) => `${getComputedStyle(n).backgroundColor} ${getComputedStyle(n.querySelector('svg')!).color}`);
  await page.mouse.move(600, 400); // off the rail: hover has its own paint
  const resting = await paint();
  await row.click();
  await expect(page.locator('#fleet-panel')).toHaveClass(/\bopen\b/);
  await expect(row).toHaveClass(/\bactive\b/);
  await page.mouse.move(600, 400);
  await expect.poll(paint).not.toBe(resting);
  await page.locator('#fleet-panel .fleet-panel-close').click();
  await expect(row).not.toHaveClass(/\bactive\b/);
  await page.mouse.move(600, 400);
  await expect.poll(paint).toBe(resting);
});

test('at phone width the rows and the Add box key are thumb-sized', async ({ page }) => {
  await login(page);
  await page.setViewportSize({ width: 600, height: 900 });
  await page.click('#phone-menu');
  await expect(page.locator('.layout.drawer-open')).toHaveCount(1);
  for (const [id] of ROWS.filter(([id]) => id !== '#layouts')) { // no Layouts key on a phone
    await expect(page.locator(id)).toBeVisible();
    expect((await boxOf(page, id)).height, id).toBeGreaterThanOrEqual(40);
  }
  const key = await boxOf(page, '#add');
  expect(key.width).toBeGreaterThanOrEqual(40);
  expect(key.height).toBeGreaterThanOrEqual(40);
  expect((await boxOf(page, '#search')).height, 'the field keeps the key\'s height').toBe(key.height);
});
