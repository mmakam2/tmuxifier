import { test, expect, type Page, type Locator } from '@playwright/test';
import { onBox } from './agentPaneBox';

// Saved stage layouts end to end: the Layouts key, the manager (layoutsModal.ts) and the select
// (`applyLayout` in main.ts). A save records the stage; one click on a card brings it back.
//
// Fixture facts (test/e2e/global-setup.js): `localhost` and `db-primary` are two ssh names for one
// fixture tmux server, and both are configured on the same session, so their panes show one
// session. Every test deletes the layouts it made in a `finally`, and no other spec makes layouts,
// so the manager lists only the current test's. The Previous stage is kept in the tab's
// `sessionStorage`, and every test has a page of its own, so each starts with none.

const configured = process.env.E2E_BOX_SESSION!;

async function login(page: Page) {
  await page.goto('/');
  await page.fill('#pw', 'e2e');
  await page.click('button:has-text("Unlock")');
  await expect(page.locator('.box .name', { hasText: 'localhost' })).toBeVisible({ timeout: 10000 });
}

async function promptIn(pane: Locator) {
  await expect(pane.locator('.xterm-rows')).toContainText(/[#$%>]/, { timeout: 15000 });
}

async function run(page: Page, pane: Locator, command: string) {
  await pane.click();
  await page.keyboard.type(command);
  await page.keyboard.press('Enter');
}

const paneOf = (page: Page, label: string): Locator =>
  page.locator('.stage-pane', { has: page.locator('.pane-title', { hasText: new RegExp(`^${label}$`) }) });

const exactly = (s: string) => new RegExp(`^${s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
const cardNamed = (page: Page, name: string): Locator =>
  page.locator('.layout-card', { has: page.locator('.layout-name', { hasText: exactly(name) }) });

async function openManager(page: Page) {
  await page.click('#layouts');
  await expect(page.locator('.modal.layouts-modal')).toBeVisible();
}

// Saves the stage under `name` from the manager's own field and waits for its card.
async function saveStage(page: Page, name: string): Promise<Locator> {
  await page.fill('.layouts-name', name);
  await page.click('.layouts-save-key');
  const card = cardNamed(page, name);
  await expect(card).toHaveCount(1, { timeout: 20000 });
  return card;
}

interface SavedLayout { id: string; name: string; panes: Record<string, unknown> }
async function listLayouts(page: Page): Promise<SavedLayout[]> {
  const res = await page.request.get('/api/layouts');
  expect(res.ok()).toBe(true);
  return res.json();
}

async function dropLayouts(page: Page, names: string[]) {
  const res = await page.request.get('/api/layouts');
  if (!res.ok()) return;
  for (const l of (await res.json()) as SavedLayout[]) {
    if (names.includes(l.name)) await page.request.delete(`/api/layouts/${encodeURIComponent(l.id)}`);
  }
}

async function boxIdOf(page: Page, label: string): Promise<string> {
  const boxes = (await (await page.request.get('/api/boxes')).json()) as { id: string; label: string }[];
  const id = boxes.find((b) => b.label === label)?.id;
  expect(id, `box ${label}`).toBeTruthy();
  return id!;
}

// Every terminal socket the page opens, and whether it has closed.
function termSockets(page: Page) {
  const out: { url: string; closed: boolean }[] = [];
  page.on('websocket', (ws) => {
    if (!ws.url().includes('/term?')) return;
    const rec = { url: ws.url(), closed: false };
    out.push(rec);
    ws.on('close', () => { rec.closed = true; });
  });
  return out;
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

// How many tmux clients are attached to `session` on the fixture box.
const clients = (session: string): number => {
  try {
    return onBox(`tmux list-clients -t '=${session}' -F x`).split('\n').filter(Boolean).length;
  } catch {
    return -1;
  }
};

test('save a two-pane stage, empty it, and one click brings both panes back', async ({ page }) => {
  await login(page);
  try {
    await page.locator('.box .name', { hasText: 'localhost' }).click();
    await page.getByRole('button', { name: 'Dock beside current terminal — db-primary' }).click();
    await expect(page.locator('.stage-pane')).toHaveCount(2);
    await page.click('#layouts');
    await expect(page.locator('.modal.layouts-modal h2')).toHaveText('Layouts');
    await expect(page.locator('.modal.layouts-modal .pve-close')).toHaveAttribute('aria-label', 'Close layouts');
    // With panes on the stage the manager opens in the name field, and the save key waits for a name.
    await expect(page.getByLabel('Layout name')).toBeFocused();
    await expect(page.locator('.layouts-save-key')).toBeDisabled();
    await page.fill('.layouts-name', 'Morning');
    await page.click('.layouts-save-key');
    const card = page.locator('.layout-card', { has: page.locator('.layout-name', { hasText: /^Morning$/ }) });
    await expect(card.locator('.layout-chip.on-stage')).toBeVisible();
    await expect(card.locator('.layout-chip.on-stage')).toHaveText('ON STAGE');
    await expect(card.locator('.layout-cell')).toHaveCount(2);
    await expect(card.locator('.layout-meta')).toHaveText('2 panes · 2 boxes · saved just now');
    await page.click('.pve-close');
    await expect(page.locator('.modal.layouts-modal')).toHaveCount(0);
    await expect(page.locator('#layouts')).toBeFocused();
    await page.click('#home');
    await expect(page.locator('.stage-pane')).toHaveCount(0);
    await page.click('#layouts');
    // An empty stage: the focus is on the first card's select key (the Previous stage the logo
    // kept), nothing is ON STAGE, and a name alone saves nothing.
    await expect(page.locator('.layouts-grid > .layout-card').first().locator('.layout-pick')).toBeFocused();
    await expect(page.locator('.layout-card.previous .layout-pick')).toBeFocused();
    await expect(card.locator('.layout-chip.on-stage')).toHaveCount(0);
    await page.fill('.layouts-name', 'Nothing');
    await expect(page.locator('.layouts-save-key')).toBeDisabled();
    await card.locator('.layout-pick').click();
    await expect(page.locator('.modal.layouts-modal')).toHaveCount(0);
    await expect(page.locator('.stage-pane')).toHaveCount(2);
    await expect(paneOf(page, 'localhost')).toHaveCount(1);
    await expect(paneOf(page, 'db-primary')).toHaveCount(1);
  } finally {
    await dropLayouts(page, ['Morning', 'Nothing']);
  }
});

test('a select releases the panes that leave the stage', async ({ page }) => {
  const sockets = termSockets(page);
  const spare = 'layoutrele2e';
  onBox(`tmux kill-session -t '=${spare}' 2>/dev/null; tmux new-session -d -s '${spare}'`);
  await login(page);
  try {
    await page.locator('.box .name', { hasText: 'localhost' }).click();
    await promptIn(paneOf(page, 'localhost'));
    await openManager(page);
    await saveStage(page, 'Solo');
    await page.click('.pve-close');

    await page.getByRole('button', { name: 'Dock beside current terminal — db-primary' }).click();
    const db = paneOf(page, 'db-primary');
    await promptIn(db);
    // The pane that will leave the stage is put on a session of its own, so the tmux clients of
    // that session are this pane's alone.
    const picker = db.locator('.session-picker');
    await picker.locator('.session-picker-trigger').click();
    const row = picker.locator('.session-picker-row', { hasText: spare }).first();
    await expect(row).toHaveCount(1, { timeout: 10000 });
    await row.locator('.session-picker-pick').click();
    await expect(db.locator('.session-picker .session-picker-row.current'))
      .toHaveAttribute('data-key', new RegExp(`^[ws]:${spare}(:|$)`), { timeout: 15000 });
    await expect.poll(() => clients(spare), { timeout: 15000 }).toBe(1);
    const dbId = await boxIdOf(page, 'db-primary');
    const isSpare = (u: string) => u.includes(`box=${encodeURIComponent(dbId)}`) && u.includes(`session=${spare}`);
    await expect.poll(() => sockets.filter((s) => !s.closed && isSpare(s.url)).length).toBe(1);
    const leaving = sockets.find((s) => !s.closed && isSpare(s.url))!;

    await openManager(page);
    await cardNamed(page, 'Solo').locator('.layout-pick').click();
    await expect(page.locator('.modal.layouts-modal')).toHaveCount(0);
    await expect(page.locator('.stage-pane')).toHaveCount(1);
    await expect(paneOf(page, 'localhost')).toHaveCount(1);
    // Closed, not parked: no terminal is kept off the stage, its socket is closed, and tmux drops
    // its client at once (a close that is not a release keeps it for the 45 s grace window).
    await expect(page.locator('.stage-parking .term')).toHaveCount(0);
    await expect.poll(() => leaving.closed).toBe(true);
    await expect.poll(() => clients(spare), { timeout: 5000 }).toBe(0);
  } finally {
    await dropLayouts(page, ['Solo']);
    try { onBox(`tmux kill-session -t '=${spare}'`); } catch { /* gone */ }
  }
});

test('selecting the layout already on the stage reconnects nothing', async ({ page }) => {
  const sockets = termSockets(page);
  await login(page);
  try {
    await page.locator('.box .name', { hasText: 'localhost' }).click();
    await page.getByRole('button', { name: 'Dock beside current terminal — db-primary' }).click();
    const local = paneOf(page, 'localhost');
    await promptIn(local);
    await promptIn(paneOf(page, 'db-primary'));
    await run(page, local, 'clear; echo KEEP_$((40+2))');
    await expect(local.locator('.xterm-rows')).toContainText('KEEP_42', { timeout: 10000 });

    await openManager(page);
    const card = await saveStage(page, 'Steady');
    await expect(card.locator('.layout-chip.on-stage')).toBeVisible();
    // A pane that reconnects gets a new terminal element and a new socket: mark the terminals
    // and count the sockets before the select.
    await page.evaluate(() => document.querySelectorAll('.stage-pane .term').forEach((t) => t.setAttribute('data-e2e-kept', '1')));
    await expect(page.locator('.stage-pane .term[data-e2e-kept="1"]')).toHaveCount(2);
    const opened = sockets.length;
    const closedBefore = sockets.filter((s) => s.closed).length;

    await card.locator('.layout-pick').click();
    await expect(page.locator('.modal.layouts-modal')).toHaveCount(0);
    await expect(page.locator('.stage-pane')).toHaveCount(2);
    // Long enough for a reconnect to have opened its socket.
    await page.waitForTimeout(1500);
    await expect(page.locator('.stage-pane .term[data-e2e-kept="1"]')).toHaveCount(2);
    expect(sockets.length).toBe(opened);
    expect(sockets.filter((s) => s.closed).length).toBe(closedBefore);
    await expect(local.locator('.xterm-rows')).toContainText('KEEP_42');
  } finally {
    await dropLayouts(page, ['Steady']);
  }
});

test('a pane on another session goes back to the layout’s session, and the box is not changed', async ({ page }) => {
  const sockets = termSockets(page);
  const spare = 'layoutback2e';
  onBox(`tmux kill-session -t '=${spare}' 2>/dev/null; tmux new-session -d -s '${spare}'`);
  await login(page);
  try {
    const localId = await boxIdOf(page, 'localhost');
    const boxBefore = ((await (await page.request.get('/api/boxes')).json()) as { id: string; sessionName?: string }[])
      .find((b) => b.id === localId)!;
    await page.locator('.box .name', { hasText: 'localhost' }).click();
    const pane = paneOf(page, 'localhost');
    await promptIn(pane);
    await openManager(page);
    await saveStage(page, 'Home');
    await page.click('.pve-close');

    // The same pane is pointed at another session from its own dropdown.
    const picker = pane.locator('.session-picker');
    await picker.locator('.session-picker-trigger').click();
    const row = picker.locator('.session-picker-row', { hasText: spare }).first();
    await expect(row).toHaveCount(1, { timeout: 10000 });
    await row.locator('.session-picker-pick').click();
    const current = pane.locator('.session-picker .session-picker-row.current');
    await expect(current).toHaveAttribute('data-key', new RegExp(`^[ws]:${spare}(:|$)`), { timeout: 15000 });
    await expect.poll(() => clients(spare), { timeout: 15000 }).toBe(1);
    const isLocal = (u: string) => u.includes(`box=${encodeURIComponent(localId)}`);
    const onSpare = sockets.find((s) => !s.closed && isLocal(s.url) && s.url.includes(`session=${spare}`))!;
    expect(onSpare).toBeTruthy();
    const before = sockets.length;

    await openManager(page);
    await expect(cardNamed(page, 'Home').locator('.layout-chip.on-stage')).toHaveCount(0);
    await cardNamed(page, 'Home').locator('.layout-pick').click();
    await expect(page.locator('.modal.layouts-modal')).toHaveCount(0);
    await expect(page.locator('.stage-pane')).toHaveCount(1);
    // The pane follows the box's own session again: a new terminal on it, the spare one closed.
    await expect(current).toHaveAttribute('data-key', new RegExp(`^[ws]:${configured}(:|$)`), { timeout: 15000 });
    await expect.poll(() => onSpare.closed).toBe(true);
    await expect.poll(() => sockets.slice(before).filter((s) => !s.closed && isLocal(s.url) && !s.url.includes(`session=${spare}`)).length).toBe(1);
    await promptIn(pane);
    // A pane-local pick, never a box write: the box's session is what it was, and the spare
    // session is still on the box.
    const boxAfter = ((await (await page.request.get('/api/boxes')).json()) as { id: string; sessionName?: string }[])
      .find((b) => b.id === localId)!;
    expect(boxAfter.sessionName).toBe(boxBefore.sessionName);
    expect(onBox(`tmux has-session -t '=${spare}' && echo yes`).trim()).toBe('yes');
  } finally {
    await dropLayouts(page, ['Home']);
    try { onBox(`tmux kill-session -t '=${spare}'`); } catch { /* gone */ }
  }
});

test('rename, replace with the current stage, and an armed delete', async ({ page }) => {
  await login(page);
  try {
    await page.locator('.box .name', { hasText: 'localhost' }).click();
    await expect(page.locator('.stage-pane')).toHaveCount(1);
    await openManager(page);
    // Enter in the name field saves.
    await page.fill('.layouts-name', 'Dawn');
    await page.press('.layouts-name', 'Enter');
    await expect(cardNamed(page, 'Dawn')).toHaveCount(1, { timeout: 20000 });
    const id = (await cardNamed(page, 'Dawn').getAttribute('data-layout-id'))!;
    const card = page.locator(`.layout-card[data-layout-id="${id}"]`);
    const stored = async () => (await listLayouts(page)).find((l) => l.id === id);

    // ✎ -> rename to Evening -> Save: the card reads Evening.
    await card.getByRole('button', { name: 'Edit Dawn' }).click();
    await expect(card.locator('.layout-rename')).toHaveValue('Dawn');
    await card.locator('.layout-rename').fill('Evening');
    await card.locator('.layout-commit').click();
    await expect(card.locator('.layout-rename')).toHaveCount(0);
    await expect(card.locator('.layout-name')).toHaveText('Evening');
    await expect(card.locator('.layout-cell')).toHaveCount(1);
    expect((await stored())?.name).toBe('Evening');
    await page.click('.pve-close');

    // Dock a second pane, ✎ -> Replace with current stage -> Save: the card has two cells.
    await page.getByRole('button', { name: 'Dock beside current terminal — db-primary' }).click();
    await expect(page.locator('.stage-pane')).toHaveCount(2);
    await openManager(page);
    await expect(card.locator('.layout-chip.on-stage')).toHaveCount(0);
    await card.getByRole('button', { name: 'Edit Evening' }).click();
    await card.locator('.layout-replace').click();
    // The preview is drawn from the stage, and nothing is written before Save.
    await expect(card.locator('.layout-cell')).toHaveCount(2);
    await expect(card.locator('.layout-cell-title')).toHaveText(['localhost', 'db-primary']);
    expect(Object.keys((await stored())!.panes)).toHaveLength(1);
    await card.locator('.layout-commit').click();
    await expect(card.locator('.layout-rename')).toHaveCount(0);
    await expect(card.locator('.layout-cell')).toHaveCount(2);
    await expect(card.locator('.layout-chip.on-stage')).toBeVisible();
    expect(Object.keys((await stored())!.panes)).toHaveLength(2);

    // ✕ once: armed, and nothing is deleted yet.
    const del = card.locator('.layout-del');
    await expect(del).toHaveAttribute('aria-label', 'Delete Evening');
    await del.click();
    await expect(del).toHaveText('Delete?');
    await expect(del).toHaveClass(/armed/);
    await expect(del).toHaveAttribute('aria-label', 'Confirm delete Evening');
    await expect(card).toHaveCount(1);
    expect(await stored()).toBeTruthy();
    // ✕ again: the card is gone and the server has no Evening.
    await del.click();
    await expect(card).toHaveCount(0);
    expect((await listLayouts(page)).some((l) => l.name === 'Evening')).toBe(false);
  } finally {
    await dropLayouts(page, ['Dawn', 'Evening']);
  }
});

test('a layout deleted elsewhere is reported and the list reloads', async ({ page }) => {
  await login(page);
  try {
    await page.locator('.box .name', { hasText: 'localhost' }).click();
    await expect(page.locator('.stage-pane')).toHaveCount(1);
    await openManager(page);
    const card = await saveStage(page, 'Short lived');
    const id = (await card.getAttribute('data-layout-id'))!;

    // Another browser deletes it while this manager is open, then its card is clicked here.
    expect((await page.request.delete(`/api/layouts/${encodeURIComponent(id)}`)).ok()).toBe(true);
    await card.locator('.layout-pick').click();
    const line = page.locator('.layouts-line');
    await expect(line).toHaveAttribute('role', 'status');
    await expect(line).toHaveText('That layout no longer exists.');
    await expect(card).toHaveCount(0);
    await expect(page.locator('.modal.layouts-modal')).toBeVisible();
    await expect(page.locator('.stage-pane')).toHaveCount(1);

    // Escape closes the manager, and the focus goes back to the Layouts key.
    await page.keyboard.press('Escape');
    await expect(page.locator('.modal.layouts-modal')).toHaveCount(0);
    await expect(page.locator('#layouts')).toBeFocused();
  } finally {
    await dropLayouts(page, ['Short lived']);
  }
});

test('a layout name is shown as text, never as markup', async ({ page }) => {
  const name = '<img src=x onerror=alert(1)>';
  const dialogs: string[] = [];
  page.on('dialog', (d) => { dialogs.push(d.message()); void d.dismiss(); });
  await login(page);
  try {
    await page.locator('.box .name', { hasText: 'localhost' }).click();
    await expect(page.locator('.stage-pane')).toHaveCount(1);
    await openManager(page);
    const card = await saveStage(page, name);
    await expect(card.locator('.layout-name')).toHaveText(name);
    await expect(card.locator('img')).toHaveCount(0);
    await expect(card.locator('.layout-pick')).toHaveAttribute('aria-label', `Open layout ${name}`);
    await expect(card.locator('.layout-edit')).toHaveAttribute('aria-label', `Edit ${name}`);
    await expect(page.locator('.modal.layouts-modal img')).toHaveCount(0);
    expect(dialogs).toEqual([]);
  } finally {
    await dropLayouts(page, [name]);
  }
});

test('a box that is gone: its chip and cell, a select that leaves it out, and a layout with no box left', async ({ page }) => {
  test.setTimeout(90000);
  const goneLabel = 'e2e-layout-gone';
  await login(page);
  // A box that never answers (TEST-NET-1, RFC 5737), removed once the layouts name it.
  const made = await page.request.post('/api/boxes', { data: { label: goneLabel, host: '192.0.2.61' } });
  expect(made.ok()).toBe(true);
  const goneId = ((await made.json()) as { id: string }).id;
  try {
    const localId = await boxIdOf(page, 'localhost');
    const both = page.request.post('/api/layouts', { data: {
      name: 'Lab both', focused: 'p1',
      root: { orientation: 'row', children: ['p1', 'p2'], ratios: [0.5, 0.5] },
      panes: { p1: { box: localId, session: configured }, p2: { box: goneId, session: 'lab' } },
    } });
    const only = page.request.post('/api/layouts', { data: {
      name: 'Lab only', focused: 'p1', root: 'p1', panes: { p1: { box: goneId, session: 'lab' } },
    } });
    for (const res of await Promise.all([both, only])) expect(res.status()).toBe(201);
    expect((await page.request.delete(`/api/boxes/${encodeURIComponent(goneId)}`)).ok()).toBe(true);
    await page.reload();
    await expect(page.locator('.box .name', { hasText: 'localhost' })).toBeVisible({ timeout: 10000 });

    await openManager(page);
    const bothCard = cardNamed(page, 'Lab both');
    const onlyCard = cardNamed(page, 'Lab only');
    await expect(bothCard.locator('.layout-chip.gone')).toHaveText('1 BOX GONE');
    await expect(bothCard.locator('.layout-cell.gone')).toHaveCount(1);
    await expect(bothCard.locator('.layout-cell.gone .layout-cell-title')).toHaveText(goneLabel);
    await expect(bothCard.locator('.layout-meta')).toHaveText('2 panes · 1 box left · saved just now');
    await expect(bothCard.locator('.layout-pick')).toBeEnabled();
    await expect(onlyCard.locator('.layout-chip.gone')).toHaveText('1 BOX GONE');
    await expect(onlyCard.locator('.layout-pick')).toBeDisabled();
    await expect(onlyCard.locator('.layout-pick')).toHaveAttribute('title', 'None of its boxes is in Tmuxifier any more.');

    await bothCard.locator('.layout-pick').click();
    await expect(page.locator('.modal.layouts-modal')).toHaveCount(0);
    await expect(page.locator('.toast', { hasText: `Lab both: ${goneLabel} is no longer in Tmuxifier. 1 of 2 panes opened.` })).toBeVisible();
    await expect(page.locator('.stage-pane')).toHaveCount(1);
    await expect(paneOf(page, 'localhost')).toHaveCount(1);
  } finally {
    await dropLayouts(page, ['Lab both', 'Lab only']);
    await page.request.delete(`/api/boxes/${encodeURIComponent(goneId)}`);
  }
});

test('the pane-focus chord is inert while the manager is open, and the keys stay in its name field', async ({ page }) => {
  const typed = termInput(page);
  await login(page);
  await page.locator('.box .name', { hasText: 'localhost' }).click();
  await page.getByRole('button', { name: 'Dock beside current terminal — db-primary' }).click();
  const local = paneOf(page, 'localhost');
  const db = paneOf(page, 'db-primary');
  await promptIn(local);
  await promptIn(db);
  await local.click();
  await expect(local).toHaveClass(/focused/);

  await openManager(page);
  const field = page.getByLabel('Layout name');
  await expect(field).toBeFocused();
  await page.keyboard.type('ab');
  // Ctrl+Shift+→ would move the pane focus to db-primary, the pane on the right.
  await page.keyboard.press('Control+Shift+ArrowRight');
  await page.keyboard.press('Control+Shift+ArrowLeft');
  await expect(field).toBeFocused();
  // The field had the chord as a text field does: Ctrl+Shift+← selected the word before the caret.
  expect(await field.evaluate((i: HTMLInputElement) => [i.selectionStart, i.selectionEnd])).toEqual([0, 2]);
  await expect(local).toHaveClass(/focused/);
  await expect(db).not.toHaveClass(/focused/);
  await page.keyboard.press('End');
  await page.keyboard.type('c');
  await expect(field).toHaveValue('abc');
  await expect(field).toBeFocused();
  // Long enough for a frame a terminal sent to have been seen: no terminal had the letter.
  await page.waitForTimeout(500);
  expect(typed.filter((d) => d === 'c')).toEqual([]);
});

test('an edit Save of a layout deleted elsewhere is reported and the list reloads', async ({ page }) => {
  await login(page);
  try {
    await page.locator('.box .name', { hasText: 'localhost' }).click();
    await expect(page.locator('.stage-pane')).toHaveCount(1);
    await openManager(page);
    await expect(page.locator('.layouts-name')).toHaveAttribute('maxlength', '48');
    const id = (await (await saveStage(page, 'Doomed')).getAttribute('data-layout-id'))!;
    const card = page.locator(`.layout-card[data-layout-id="${id}"]`);
    await card.getByRole('button', { name: 'Edit Doomed' }).click();
    await expect(card.locator('.layout-rename')).toHaveAttribute('maxlength', '48');
    await card.locator('.layout-rename').fill('Renamed');

    // Another browser deletes it while the form is open; then the form's Save is pressed here.
    expect((await page.request.delete(`/api/layouts/${encodeURIComponent(id)}`)).ok()).toBe(true);
    await card.locator('.layout-commit').click();
    await expect(page.locator('.layouts-line')).toHaveText('That layout no longer exists.');
    await expect(page.locator('.layouts-line')).toHaveClass(/err/);
    await expect(card).toHaveCount(0);
    await expect(page.locator('.layout-card.editing')).toHaveCount(0);
    await expect(page.locator('.layouts-empty')).toBeVisible();
    await expect(page.locator('.modal.layouts-modal')).toBeVisible();
    expect((await listLayouts(page)).some((l) => l.name === 'Renamed' || l.name === 'Doomed')).toBe(false);
  } finally {
    await dropLayouts(page, ['Doomed', 'Renamed']);
  }
});

test('an edit Save never writes back the name the form started from over one another browser gave', async ({ page }) => {
  await login(page);
  try {
    await page.locator('.box .name', { hasText: 'localhost' }).click();
    await expect(page.locator('.stage-pane')).toHaveCount(1);
    await openManager(page);
    const card = await saveStage(page, 'Dusk');
    const id = (await card.getAttribute('data-layout-id'))!;
    const mine = page.locator(`.layout-card[data-layout-id="${id}"]`);
    await mine.getByRole('button', { name: 'Edit Dusk' }).click();
    await expect(mine.locator('.layout-rename')).toHaveValue('Dusk');

    // Another browser renames it, then a save from this manager reloads the list, which rebuilds
    // the open form from the fresh record.
    const renamed = await page.request.patch(`/api/layouts/${encodeURIComponent(id)}`, { data: { name: 'Night' } });
    expect(renamed.ok()).toBe(true);
    await saveStage(page, 'Spare');
    await expect(mine.locator('.layout-rename')).toHaveCount(1);

    // The form's name was not touched: its Save sends no name, and Night stands.
    await mine.locator('.layout-commit').click();
    await expect(mine.locator('.layout-rename')).toHaveCount(0);
    await expect(mine.locator('.layout-name')).toHaveText('Night');
    // Long enough for a PATCH this Save sent to have been answered.
    await page.waitForTimeout(500);
    expect((await listLayouts(page)).find((l) => l.id === id)?.name).toBe('Night');
  } finally {
    await dropLayouts(page, ['Dusk', 'Night', 'Spare']);
  }
});

test('the logo keeps the stage as Previous stage, a click puts it back, and a reload keeps the card', async ({ page }) => {
  await login(page);
  await page.locator('.box .name', { hasText: 'localhost' }).click();
  await page.getByRole('button', { name: 'Dock beside current terminal — db-primary' }).click();
  await expect(page.locator('.stage-pane')).toHaveCount(2);
  await promptIn(paneOf(page, 'localhost'));
  await promptIn(paneOf(page, 'db-primary'));
  await page.click('#home');
  await expect(page.locator('.stage-pane')).toHaveCount(0);

  await openManager(page);
  const prev = page.locator('.layout-card.previous');
  await expect(prev).toHaveCount(1);
  await expect(page.locator('.layouts-grid > .layout-card').first()).toHaveClass(/\bprevious\b/);
  await expect(prev.locator('.layout-name')).toHaveText('Previous stage');
  await expect(prev.locator('.layout-cell')).toHaveCount(2);
  await expect(prev.locator('.layout-cell-title')).toHaveText(['localhost', 'db-primary']);
  await expect(prev.locator('.layout-cell-sub')).toHaveText([configured, configured]);
  await expect(prev.locator('.layout-meta')).toHaveText('2 panes · before the dashboard');
  await expect(prev.locator('.layout-pick')).toHaveAttribute('aria-label', 'Open previous stage');
  await expect(prev.locator('.layout-edit, .layout-del, .layout-chip')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.locator('.modal.layouts-modal')).toHaveCount(0);

  // A reload keeps it: the stage comes back empty, as the logo left it, and the card is still there.
  await page.reload();
  await expect(page.locator('.box .name', { hasText: 'localhost' })).toBeVisible({ timeout: 10000 });
  await expect(page.locator('.stage-pane')).toHaveCount(0);
  await openManager(page);
  await expect(prev).toHaveCount(1);
  await expect(prev.locator('.layout-meta')).toHaveText('2 panes · before the dashboard');
  await prev.locator('.layout-pick').click();
  await expect(page.locator('.modal.layouts-modal')).toHaveCount(0);
  await expect(page.locator('.stage-pane')).toHaveCount(2);
  await expect(paneOf(page, 'localhost')).toHaveCount(1);
  await expect(paneOf(page, 'db-primary')).toHaveCount(1);
  await promptIn(paneOf(page, 'db-primary'));

  // What is on the stage is the Previous stage now, so the manager has no card for it.
  await openManager(page);
  await expect(page.locator('.layouts-empty')).toBeVisible();
  await expect(page.locator('.layout-card.previous')).toHaveCount(0);
});

test('selecting a layout keeps what it replaced, and selecting Previous stage swaps the two', async ({ page }) => {
  const sockets = termSockets(page);
  await login(page);
  try {
    await page.locator('.box .name', { hasText: 'localhost' }).click();
    await promptIn(paneOf(page, 'localhost'));
    await openManager(page);
    await saveStage(page, 'Solo');
    await expect(page.locator('.layout-card.previous')).toHaveCount(0);
    await page.click('.pve-close');
    await page.getByRole('button', { name: 'Dock beside current terminal — db-primary' }).click();
    await expect(page.locator('.stage-pane')).toHaveCount(2);
    await promptIn(paneOf(page, 'db-primary'));

    await openManager(page);
    await cardNamed(page, 'Solo').locator('.layout-pick').click();
    await expect(page.locator('.stage-pane')).toHaveCount(1);
    await expect(paneOf(page, 'localhost')).toHaveCount(1);
    await openManager(page);
    const prev = page.locator('.layout-card.previous');
    await expect(prev.locator('.layout-meta')).toHaveText('2 panes · before Solo');
    await expect(prev.locator('.layout-cell-title')).toHaveText(['localhost', 'db-primary']);
    await expect(cardNamed(page, 'Solo').locator('.layout-chip.on-stage')).toBeVisible();

    // Previous stage: both panes again, and the one-pane stage it replaced is the card now.
    await prev.locator('.layout-pick').click();
    await expect(page.locator('.modal.layouts-modal')).toHaveCount(0);
    await expect(page.locator('.stage-pane')).toHaveCount(2);
    await expect(paneOf(page, 'localhost')).toHaveCount(1);
    await expect(paneOf(page, 'db-primary')).toHaveCount(1);
    const db = paneOf(page, 'db-primary');
    await promptIn(db);
    await openManager(page);
    await expect(prev.locator('.layout-cell')).toHaveCount(1);
    await expect(prev.locator('.layout-cell-title')).toHaveText(['localhost']);
    // What going back replaced says so, never "the dashboard": no logo was involved.
    await expect(prev.locator('.layout-meta')).toHaveText('1 pane · before going back');
    await expect(cardNamed(page, 'Solo').locator('.layout-chip.on-stage')).toHaveCount(0);

    // Once more: one pane, and the pane that left the stage is closed with a release, not parked.
    const dbId = await boxIdOf(page, 'db-primary');
    const onDb = (u: string) => u.includes(`box=${encodeURIComponent(dbId)}`);
    await expect.poll(() => sockets.filter((s) => !s.closed && onDb(s.url)).length).toBe(1);
    const leaving = sockets.find((s) => !s.closed && onDb(s.url))!;
    await prev.locator('.layout-pick').click();
    await expect(page.locator('.stage-pane')).toHaveCount(1);
    await expect(paneOf(page, 'localhost')).toHaveCount(1);
    await expect(page.locator('.stage-parking .term')).toHaveCount(0);
    await expect.poll(() => leaving.closed).toBe(true);
    await openManager(page);
    await expect(prev.locator('.layout-meta')).toHaveText('2 panes · before going back');
  } finally {
    await dropLayouts(page, ['Solo']);
  }
});

test('selecting the layout already on the stage leaves no Previous stage card', async ({ page }) => {
  await login(page);
  try {
    await page.locator('.box .name', { hasText: 'localhost' }).click();
    await promptIn(paneOf(page, 'localhost'));
    await openManager(page);
    const card = await saveStage(page, 'Same');
    await expect(card.locator('.layout-chip.on-stage')).toBeVisible();
    await card.locator('.layout-pick').click();
    await expect(page.locator('.modal.layouts-modal')).toHaveCount(0);
    await expect(page.locator('.stage-pane')).toHaveCount(1);
    await openManager(page);
    await expect(card.locator('.layout-chip.on-stage')).toBeVisible();
    await expect(page.locator('.layout-card.previous')).toHaveCount(0);
    await page.click('.pve-close');

    // Nor does it replace a Previous stage there is: select Same over two panes, then Same again
    // while it is on the stage, and the card still holds the two panes.
    await page.getByRole('button', { name: 'Dock beside current terminal — db-primary' }).click();
    await expect(page.locator('.stage-pane')).toHaveCount(2);
    await openManager(page);
    await card.locator('.layout-pick').click();
    await expect(page.locator('.stage-pane')).toHaveCount(1);
    await openManager(page);
    const prev = page.locator('.layout-card.previous');
    await expect(prev.locator('.layout-meta')).toHaveText('2 panes · before Same');
    await expect(card.locator('.layout-chip.on-stage')).toBeVisible();
    await card.locator('.layout-pick').click();
    await expect(page.locator('.modal.layouts-modal')).toHaveCount(0);
    await openManager(page);
    await expect(prev.locator('.layout-meta')).toHaveText('2 panes · before Same');
    await expect(prev.locator('.layout-cell')).toHaveCount(2);
  } finally {
    await dropLayouts(page, ['Same']);
  }
});

test('a select that leaves the stage as it was keeps the Previous stage there was', async ({ page }) => {
  test.setTimeout(90000);
  const goneLabel = 'e2e-layout-half';
  await login(page);
  // A box that never answers (TEST-NET-1, RFC 5737), removed once the layout names it.
  const made = await page.request.post('/api/boxes', { data: { label: goneLabel, host: '192.0.2.62' } });
  expect(made.ok()).toBe(true);
  const goneId = ((await made.json()) as { id: string }).id;
  try {
    const localId = await boxIdOf(page, 'localhost');
    const saved = await page.request.post('/api/layouts', { data: {
      name: 'Lab half', focused: 'p1',
      root: { orientation: 'row', children: ['p1', 'p2'], ratios: [0.5, 0.5] },
      panes: { p1: { box: localId, session: configured }, p2: { box: goneId, session: 'lab' } },
    } });
    expect(saved.status()).toBe(201);
    expect((await page.request.delete(`/api/boxes/${encodeURIComponent(goneId)}`)).ok()).toBe(true);
    await page.reload();
    await expect(page.locator('.box .name', { hasText: 'localhost' })).toBeVisible({ timeout: 10000 });

    await page.locator('.box .name', { hasText: 'localhost' }).click();
    await page.getByRole('button', { name: 'Dock beside current terminal — db-primary' }).click();
    await expect(page.locator('.stage-pane')).toHaveCount(2);
    await openManager(page);
    const half = cardNamed(page, 'Lab half');
    await half.locator('.layout-pick').click();
    await expect(page.locator('.modal.layouts-modal')).toHaveCount(0);
    await expect(page.locator('.stage-pane')).toHaveCount(1);
    await openManager(page);
    const prev = page.locator('.layout-card.previous');
    await expect(prev.locator('.layout-meta')).toHaveText('2 panes · before Lab half');

    // Again: its gone box is left out again, so the stage stays as it is and nothing is kept.
    await half.locator('.layout-pick').click();
    await expect(page.locator('.modal.layouts-modal')).toHaveCount(0);
    await expect(page.locator('.stage-pane')).toHaveCount(1);
    await openManager(page);
    await expect(prev.locator('.layout-meta')).toHaveText('2 panes · before Lab half');
    await prev.locator('.layout-pick').click();
    await expect(page.locator('.modal.layouts-modal')).toHaveCount(0);
    await expect(page.locator('.stage-pane')).toHaveCount(2);
    await expect(paneOf(page, 'localhost')).toHaveCount(1);
    await expect(paneOf(page, 'db-primary')).toHaveCount(1);
  } finally {
    await dropLayouts(page, ['Lab half']);
    await page.request.delete(`/api/boxes/${encodeURIComponent(goneId)}`);
  }
});

test('the Layouts key is hidden at phone width', async ({ page }) => {
  await login(page);
  await expect(page.locator('#layouts')).toBeVisible();
  await page.setViewportSize({ width: 600, height: 900 });
  // At phone width the sidebar is a drawer, and a closed drawer hides every key in it: open it
  // first, so a key beside Layouts is visible while Layouts is not.
  await page.click('#phone-menu');
  await expect(page.locator('.layout.drawer-open')).toHaveCount(1);
  await expect(page.locator('#events')).toBeVisible();
  await expect(page.locator('#layouts')).toBeHidden();
});
