import fs from 'node:fs';
import path from 'node:path';
import { test, expect, type Page, type Locator } from '@playwright/test';
import { buildAgentPanes, markerDir, now, onBox, resetAgentPanes, writePaneMarker, type AgentPaneLayout } from './agentPaneBox';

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

interface SavedLayout { id: string; name: string; updatedAt: string; panes: Record<string, unknown> }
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

// Points `pane` at `session` from its own dropdown, as the operator does, and waits until its
// header names that session.
async function pickSession(pane: Locator, session: string) {
  const picker = pane.locator('.session-picker');
  await picker.locator('.session-picker-trigger').click();
  const row = picker.locator(`.session-picker-row[data-key="s:${session}"]`);
  await expect(row).toHaveCount(1, { timeout: 10000 });
  await row.locator('.session-picker-pick').click();
  await expect(picker.locator('.session-picker-row.current'))
    .toHaveAttribute('data-key', new RegExp(`^[ws]:${session}(:|$)`), { timeout: 15000 });
}

// Every request the page sends between start() and stop(), with the body of each POST.
interface Sent { method: string; path: string; body: unknown }
function requestsOf(page: Page) {
  let out: Sent[] | null = null;
  page.on('request', (r) => {
    if (!out) return;
    let body: unknown = null;
    if (r.method() === 'POST') {
      try { body = r.postDataJSON(); } catch { body = r.postData(); }
    }
    out.push({ method: r.method(), path: new URL(r.url()).pathname, body });
  });
  return {
    start() { out = []; },
    stop(): Sent[] { const got = out ?? []; out = null; return got; },
  };
}

// The answer to the next window select the page sends. Request events reach the test only as its
// event loop turns (every onBox call blocks it), so a recording is stopped once this answer is in,
// never on the box's word alone: by then every request the page sent before it has been seen.
function windowAnswered(page: Page) {
  const answer = page.waitForResponse((r) => r.request().method() === 'POST' && /\/window$/.test(new URL(r.url()).pathname), { timeout: 30000 });
  answer.catch(() => { /* awaited where it matters; a test that failed before then never is */ });
  return answer;
}

// What a select may send beyond its reads: nothing that writes a box, a layout or a pane's
// session, and one POST, the window select of `boxId` with `body`. The probe is the fresh read
// of the box the check judges (the pane dropdown's own re-probe, which writes nothing); opening a
// pane posts nothing (its requests are GETs).
function expectOnlyTheWindow(sent: Sent[], boxId: string, body: { session: string; windowId: string }) {
  const box = `/api/boxes/${encodeURIComponent(boxId)}`;
  expect(sent.filter((r) => r.method === 'PATCH' || r.method === 'DELETE' || r.method === 'PUT')).toEqual([]);
  expect(sent.filter((r) => /^\/api\/layouts\/[^/]+\/panes\/[^/]+\/create$/.test(r.path))).toEqual([]);
  expect(sent.filter((r) => r.method === 'POST' && r.path !== `${box}/probe`))
    .toEqual([{ method: 'POST', path: `${box}/window`, body }]);
}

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
    // A socket event reaches the test only as its event loop turns, and the client count above is
    // a synchronous ssh call, so the list may not hold the open socket yet: look until it does,
    // and name every recorded socket when it never comes.
    let found: { url: string; closed: boolean } | undefined;
    await expect(() => {
      found = sockets.find((s) => !s.closed && isLocal(s.url) && s.url.includes(`session=${spare}`));
      expect(found, `an open terminal socket on ${spare}; recorded: ${JSON.stringify(sockets)}`).toBeTruthy();
    }).toPass({ timeout: 10000 });
    const onSpare = found!;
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

// The page's status reads say db-primary's guest is stopped from `stop()` on, so the next one the
// page applies flips that pane to its stopped panel: a derived state changes, and the stage repaints
// once. The fixture has no Proxmox host, so the flag is the only part of the answer changed.
async function stopBoxInStatus(page: Page, boxId: string) {
  let stopped = false;
  await page.route('**/api/status*', async (route) => {
    if (!stopped) { await route.continue(); return; }
    const res = await route.fetch();
    const body = (await res.json()) as Record<string, Record<string, unknown>>;
    if (body[boxId]) body[boxId] = { ...body[boxId], proxmoxState: 'stopped' };
    await route.fulfill({ response: res, json: body });
  });
  return { stop() { stopped = true; } };
}

// Keystroke frames that carry typed letters, not a terminal's own replies to a query.
const letters = (typed: string[]) => typed.filter((d) => /^[a-z ]+$/.test(d));

test('a stage repaint under the manager leaves the focus and every key typed in its name field', async ({ page }) => {
  test.setTimeout(120000);
  const typed = termInput(page);
  await login(page);
  const dbId = await boxIdOf(page, 'db-primary');
  try {
    await page.locator('.box .name', { hasText: 'localhost' }).click();
    await page.getByRole('button', { name: 'Dock beside current terminal — db-primary' }).click();
    const local = paneOf(page, 'localhost');
    const db = paneOf(page, 'db-primary');
    await promptIn(local);
    await promptIn(db);
    await local.click();
    await expect(local).toHaveClass(/focused/);
    const status = await stopBoxInStatus(page, dbId);

    await openManager(page);
    const field = page.getByLabel('Layout name');
    await expect(field).toBeFocused();
    status.stop();
    await page.keyboard.type('before');
    // The repaint: the next status the page applies puts db-primary's pane on its stopped panel.
    await expect(db.locator('.stopped-box-state')).toBeVisible({ timeout: 45000 });
    await page.keyboard.type(' after');
    await expect(field).toHaveValue('before after');
    await expect(field).toBeFocused();
    await expect(local.locator('.xterm-helper-textarea')).not.toBeFocused();
    // Long enough for a frame a terminal sent to have been seen: no terminal had a letter.
    await page.waitForTimeout(500);
    expect(letters(typed)).toEqual([]);
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  }
});

// Edit Box opened from a box row's ✎, which the repaint draws again (the sidebar rows are rebuilt on
// every repaint): the opener the window would give the focus back to is gone when it closes, and the
// terminal the repaint did not focus gets it, as it had it before the repaint held off.
test('a window whose opener a repaint replaced gives the focus to the terminal when it closes', async ({ page }) => {
  test.setTimeout(120000);
  const typed = termInput(page);
  await login(page);
  const dbId = await boxIdOf(page, 'db-primary');
  try {
    await page.locator('.box .name', { hasText: 'localhost' }).click();
    await page.getByRole('button', { name: 'Dock beside current terminal — db-primary' }).click();
    const local = paneOf(page, 'localhost');
    const db = paneOf(page, 'db-primary');
    await promptIn(local);
    await promptIn(db);
    await local.click();
    await expect(local).toHaveClass(/focused/);
    const status = await stopBoxInStatus(page, dbId);

    const opener = page.getByRole('button', { name: 'Edit localhost', exact: true });
    await opener.click();
    const dialog = page.locator('.modal-backdrop .modal');
    await expect(dialog).toBeVisible();
    const inDialog = () => page.evaluate(() => !!document.activeElement?.closest('.modal-backdrop'));
    expect(await inDialog()).toBe(true);
    // The ✎ that opened it, marked so its leaving the page can be seen.
    await opener.evaluate((b) => { (b as HTMLElement).dataset.e2eOpener = '1'; });
    status.stop();
    await expect(db.locator('.stopped-box-state')).toBeVisible({ timeout: 45000 });
    await expect(page.locator('[data-e2e-opener]')).toHaveCount(0);
    expect(await inDialog()).toBe(true);
    await expect(local.locator('.xterm-helper-textarea')).not.toBeFocused();

    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(local.locator('.xterm-helper-textarea')).toBeFocused();
    await page.waitForTimeout(500);
    expect(letters(typed)).toEqual([]);
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  }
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

// After a select each pane puts the window its layout was saved with back in front, once a fresh
// read of its box says it is not (`runLayoutChecks` in main.ts), and that window select is the
// only thing the select sends a box. Its own session, so the configured session every other test
// docks on keeps its windows.
test('a select puts the saved window in front, also when the layout is already on the stage', async ({ page }) => {
  test.setTimeout(120000);
  const session = 'layoutwin2e';
  onBox(`tmux kill-session -t '=${session}' 2>/dev/null; tmux new-session -d -s '${session}' && tmux new-window -d -t '=${session}:1' && tmux select-window -t '=${session}:1'`);
  const inFront = () => onBox(`tmux display-message -p -t '=${session}:' '#{window_index}'`).trim();
  const windowOf = (index: number) => onBox(`tmux display-message -p -t '=${session}:${index}' '#{window_id}'`).trim();
  const windowZero = windowOf(0);
  const windowOne = windowOf(1);
  expect(inFront()).toBe('1');
  const sent = requestsOf(page);
  await login(page);
  try {
    const localId = await boxIdOf(page, 'localhost');
    await page.locator('.box .name', { hasText: 'localhost' }).click();
    const pane = paneOf(page, 'localhost');
    const current = pane.locator('.session-picker .session-picker-row.current');
    await promptIn(pane);
    await pickSession(pane, session);
    await openManager(page);
    const card = await saveStage(page, 'Win');
    await expect(card.locator('.layout-chip.on-stage')).toBeVisible();
    // The save read the box: window 1 is the one recorded.
    const stored = (await listLayouts(page)).find((l) => l.name === 'Win')!;
    expect(stored.panes.p1).toMatchObject({ box: localId, session, window: { index: 1 } });
    await page.click('.pve-close');

    // Window 0 in front on the box, and the page has learned it (the header names it), as it has
    // by the time an operator who switched windows reaches for a layout. The stage has not
    // changed, so the card still reads ON STAGE.
    onBox(`tmux select-window -t '=${session}:0'`);
    expect(inFront()).toBe('0');
    await expect(current).toHaveAttribute('data-key', `w:${session}:${windowZero}`, { timeout: 15000 });
    await openManager(page);
    await expect(card.locator('.layout-chip.on-stage')).toBeVisible();
    let answered = windowAnswered(page);
    sent.start();
    await card.locator('.layout-pick').click();
    await expect(page.locator('.modal.layouts-modal')).toHaveCount(0);
    await expect.poll(inFront, { timeout: 20000 }).toBe('1');
    await answered;
    expectOnlyTheWindow(sent.stop(), localId, { session, windowId: windowOne });
    await expect(current).toHaveAttribute('data-key', `w:${session}:${windowOne}`, { timeout: 15000 });

    // Window 0 in front again, the logo empties the stage, and the card brings window 1 back.
    onBox(`tmux select-window -t '=${session}:0'`);
    expect(inFront()).toBe('0');
    await expect(current).toHaveAttribute('data-key', `w:${session}:${windowZero}`, { timeout: 15000 });
    await page.click('#home');
    await expect(page.locator('.stage-pane')).toHaveCount(0);
    await openManager(page);
    await expect(card.locator('.layout-chip.on-stage')).toHaveCount(0);
    answered = windowAnswered(page);
    sent.start();
    await card.locator('.layout-pick').click();
    await expect(page.locator('.modal.layouts-modal')).toHaveCount(0);
    await expect(page.locator('.stage-pane')).toHaveCount(1);
    await expect.poll(inFront, { timeout: 20000 }).toBe('1');
    await answered;
    expectOnlyTheWindow(sent.stop(), localId, { session, windowId: windowOne });
    await expect(current).toHaveAttribute('data-key', `w:${session}:${windowOne}`, { timeout: 15000 });
  } finally {
    await dropLayouts(page, ['Win']);
    try { onBox(`tmux kill-session -t '=${session}'`); } catch { /* gone */ }
  }
});

// The seen hold of a select: the select repaints the stage before its check
// knows which window it will put in front, while the series in hand still shows the window being
// LEFT in front, with a finished turn in it. That turn was never on screen and must stay `done`.
// buildAgentPanes (agentPaneBox.ts): window `api` holds one fake claude, window `front` two.
test('a select does not mark a finished turn in the window it leaves as seen', async ({ page }) => {
  test.setTimeout(180000);
  const session = 'layoutseen2e';
  let fixture: AgentPaneLayout | null = null;
  const sent = requestsOf(page);
  const seen: { pane: string; ts: number }[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && /\/agent-seen$/.test(r.url())) seen.push(r.postDataJSON());
  });
  try {
    fixture = buildAgentPanes(session);
    const { one, twoA } = fixture;
    const inFront = () => onBox(`tmux display-message -p -t '=${session}:' '#{window_id}'`).trim();
    // The layout is saved with `front` in front.
    onBox(`tmux select-window -t '=${session}:${twoA.windowId}'`);
    expect(inFront()).toBe(twoA.windowId);
    await login(page);
    const localId = await boxIdOf(page, 'localhost');
    await page.locator('.box .name', { hasText: 'localhost' }).click();
    const pane = paneOf(page, 'localhost');
    await promptIn(pane);
    await pickSession(pane, session);
    await expect(pane.locator('.xterm-rows')).toContainText('AGENT_WINDOW_TWO_A', { timeout: 15000 });
    await openManager(page);
    await saveStage(page, 'Seen');
    const stored = (await listLayouts(page)).find((l) => l.name === 'Seen')!;
    expect(stored.panes.p1).toMatchObject({ box: localId, session, window: { index: twoA.windowIndex } });
    await page.click('.pve-close');

    // The logo empties the stage first, so no pane is looking at `api` when its agent finishes
    // (a docked pane that shows it would see it, rightly). Then `api` in front, and its turn done.
    await page.click('#home');
    await expect(page.locator('.stage-pane')).toHaveCount(0);
    onBox(`tmux select-window -t '=${session}:${one.windowId}'`);
    expect(inFront()).toBe(one.windowId);
    const t0 = now();
    writePaneMarker(session, one.pane, 'ready', t0, 'stop'); // ready/stop reads `done` until seen
    // The page's own series has the finished turn before the select, in the window in front: what
    // the select's repaint would report as seen without the hold.
    const row = page.locator(`li.box-agents[data-agents-for="${localId}"] button.box-agent[data-pane="${one.pane}"]`);
    await expect(row).toHaveAttribute('data-state', 'done', { timeout: 45000 });
    await page.bringToFront();
    expect(await page.evaluate(() => document.hasFocus())).toBe(true);
    expect(seen).toEqual([]);

    await openManager(page);
    const answered = windowAnswered(page);
    sent.start();
    await cardNamed(page, 'Seen').locator('.layout-pick').click();
    await expect(page.locator('.modal.layouts-modal')).toHaveCount(0);
    await expect(page.locator('.stage-pane')).toHaveCount(1);
    await expect.poll(inFront, { timeout: 20000 }).toBe(twoA.windowId);
    await answered;
    // No agent-seen among them, so nothing of `api` was reported while the select moved off it.
    expectOnlyTheWindow(sent.stop(), localId, { session, windowId: twoA.windowId });
    await expect(pane.locator('.xterm-rows')).toContainText('AGENT_WINDOW_TWO_A', { timeout: 15000 });

    await page.waitForTimeout(5000);
    const series = (await (await page.request.get(`/api/health/series?box=${encodeURIComponent(localId)}`)).json()) as
      Record<string, { agents?: Record<string, { state?: string }> }[]>;
    expect(series[localId]?.at(-1)?.agents?.[one.pane]?.state).toBe('done');
    expect(seen.filter((p) => p.pane === one.pane)).toEqual([]);
    await expect(row).toHaveAttribute('data-state', 'done');
  } finally {
    await dropLayouts(page, ['Seen']);
    resetAgentPanes(fixture, session);
    try { onBox(`tmux kill-session -t '=${session}'`); } catch { /* gone */ }
  }
});

// The window a check puts in front is given to its seen hold before the select is sent, so the
// hold ends on a series that shows that window in front, never merely on the first series fetched
// after the select: one fetched right after it can still describe the window left. Such series
// are served here for the first reads after the select's answer, and the finished turn in the
// window left stays `done`, while the one in the window brought back is seen once a series shows
// it in front, well inside the hold's cap.
test('a series that still shows the window left does not end the seen hold', async ({ page }) => {
  test.setTimeout(180000);
  const session = 'layoutstale2e';
  let fixture: AgentPaneLayout | null = null;
  const seen: { pane: string; ts: number }[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && /\/agent-seen$/.test(r.url())) seen.push(r.postDataJSON());
  });
  try {
    fixture = buildAgentPanes(session);
    const { one, twoA } = fixture;
    const inFront = () => onBox(`tmux display-message -p -t '=${session}:' '#{window_id}'`).trim();
    onBox(`tmux select-window -t '=${session}:${twoA.windowId}'`);
    await login(page);
    const localId = await boxIdOf(page, 'localhost');
    await page.locator('.box .name', { hasText: 'localhost' }).click();
    const pane = paneOf(page, 'localhost');
    await promptIn(pane);
    await pickSession(pane, session);
    await openManager(page);
    await saveStage(page, 'Stale');
    await page.click('.pve-close');

    // Off the stage, `api` in front, and both turns done: `api`'s in front, `front`'s behind it.
    await page.click('#home');
    await expect(page.locator('.stage-pane')).toHaveCount(0);
    onBox(`tmux select-window -t '=${session}:${one.windowId}'`);
    const t0 = now();
    writePaneMarker(session, one.pane, 'ready', t0, 'stop');
    writePaneMarker(session, twoA.pane, 'ready', t0, 'stop');
    const rowOf = (p: string) => page.locator(`li.box-agents[data-agents-for="${localId}"] button.box-agent[data-pane="${p}"]`);
    await expect(rowOf(one.pane)).toHaveAttribute('data-state', 'done', { timeout: 45000 });
    await expect(rowOf(twoA.pane)).toHaveAttribute('data-state', 'done', { timeout: 45000 });
    type Series = Record<string, { agents?: Record<string, { state?: string; visible?: boolean }> }[]>;
    const stale = (await (await page.request.get('/api/health/series')).json()) as Series;
    expect(stale[localId]?.at(-1)?.agents?.[one.pane]).toMatchObject({ state: 'done', visible: true });
    await page.bringToFront();
    expect(await page.evaluate(() => document.hasFocus())).toBe(true);

    // The window select answers as the box does; the next two series reads after it get the
    // series from before the select.
    let answered = false;
    let served = 0;
    await page.route('**/api/boxes/*/window', async (route) => {
      const res = await route.fetch();
      await route.fulfill({ response: res });
      answered = true;
    });
    await page.route('**/api/health/series*', async (route) => {
      if (!answered || served >= 2) { await route.continue(); return; }
      served += 1;
      const box = new URL(route.request().url()).searchParams.get('box');
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify(box ? { [box]: stale[box] ?? [] } : stale) });
    });
    await openManager(page);
    await cardNamed(page, 'Stale').locator('.layout-pick').click();
    await expect(page.locator('.modal.layouts-modal')).toHaveCount(0);
    await expect.poll(inFront, { timeout: 20000 }).toBe(twoA.windowId);
    await expect.poll(() => served, { timeout: 45000 }).toBeGreaterThanOrEqual(1);
    // The window brought back is seen once a real series shows it in front...
    await expect.poll(() => seen.filter((p) => p.pane === twoA.pane).length, { timeout: 40000 }).toBe(1);
    expect(seen.filter((p) => p.pane === twoA.pane)).toEqual([{ pane: twoA.pane, ts: t0 }]);
    // ...and the window left never was.
    expect(seen.filter((p) => p.pane === one.pane)).toEqual([]);
    const series = (await (await page.request.get(`/api/health/series?box=${encodeURIComponent(localId)}`)).json()) as Series;
    expect(series[localId]?.at(-1)?.agents?.[one.pane]?.state).toBe('done');
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await dropLayouts(page, ['Stale']);
    resetAgentPanes(fixture, session);
    try { onBox(`tmux kill-session -t '=${session}'`); } catch { /* gone */ }
  }
});

// Two panes of one box: their checks send one window select at a time, in the order the layout
// reads, the second only once the first was answered (the seen hold takes a box to run its selects
// in the order its holds were begun). Each answer is slowed, so a second select sent beside the
// first would be seen going out before the first answer.
test('two panes of one box get their windows one select at a time, in the order the layout reads', async ({ page }) => {
  test.setTimeout(120000);
  const [a, b] = ['layoutpa2e', 'layoutpb2e'];
  for (const s of [a, b]) {
    onBox(`tmux kill-session -t '=${s}' 2>/dev/null; tmux new-session -d -s '${s}' && tmux new-window -d -t '=${s}:1' && tmux select-window -t '=${s}:1'`);
  }
  const inFront = (s: string) => onBox(`tmux display-message -p -t '=${s}:' '#{window_index}'`).trim();
  const windowOf = (s: string, index: number) => onBox(`tmux display-message -p -t '=${s}:${index}' '#{window_id}'`).trim();
  const order: string[] = [];
  await login(page);
  try {
    await page.locator('.box .name', { hasText: 'localhost' }).click();
    await page.getByRole('button', { name: 'Dock another pane of this box — localhost' }).click();
    await expect(page.locator('.stage-pane')).toHaveCount(2);
    const left = page.locator('.stage-pane').nth(0);
    const right = page.locator('.stage-pane').nth(1);
    await promptIn(left);
    await promptIn(right);
    await pickSession(left, a);
    await pickSession(right, b);
    await openManager(page);
    await saveStage(page, 'Pair');
    const stored = (await listLayouts(page)).find((l) => l.name === 'Pair')!;
    expect(stored.panes.p1).toMatchObject({ session: a, window: { index: 1 } });
    expect(stored.panes.p2).toMatchObject({ session: b, window: { index: 1 } });
    await page.click('.pve-close');

    for (const s of [a, b]) onBox(`tmux select-window -t '=${s}:0'`);
    await expect(left.locator('.session-picker .session-picker-row.current')).toHaveAttribute('data-key', `w:${a}:${windowOf(a, 0)}`, { timeout: 15000 });
    await expect(right.locator('.session-picker .session-picker-row.current')).toHaveAttribute('data-key', `w:${b}:${windowOf(b, 0)}`, { timeout: 15000 });
    await page.route('**/api/boxes/*/window', async (route) => {
      const { session } = route.request().postDataJSON() as { session: string };
      order.push(`sent ${session}`);
      const res = await route.fetch();
      await new Promise((r) => setTimeout(r, 1500));
      order.push(`answered ${session}`);
      await route.fulfill({ response: res });
    });
    await openManager(page);
    await cardNamed(page, 'Pair').locator('.layout-pick').click();
    await expect(page.locator('.modal.layouts-modal')).toHaveCount(0);
    await expect.poll(() => [inFront(a), inFront(b)], { timeout: 40000 }).toEqual(['1', '1']);
    await expect.poll(() => order.length, { timeout: 15000 }).toBe(4);
    expect(order).toEqual([`sent ${a}`, `answered ${a}`, `sent ${b}`, `answered ${b}`]);
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await dropLayouts(page, ['Pair']);
    // The pane docked beside the first opened on a duplicate's session, `<configured>-2`, unless it
    // adopted one, and left it when it was picked onto `b`: nothing shows it now.
    for (const s of [a, b, `${configured}-2`]) {
      try { onBox(`tmux kill-session -t '=${s}' 2>/dev/null`); } catch { /* gone */ }
    }
  }
});

// A second select while the first one's window select is out. Its checks are judged only on a read
// of the box made after that route answered, and the two routes are never out together: the
// second waits for the first's answer, reads the box, and puts its own window back. "Second" is
// saved on the window that was in front before "First", so a second select judged on a read from
// before the first's route finds its window already in front, and the first's route then leaves
// "First"'s window there. Both turns are finished off the stage: `front`'s, in the window the
// second select leaves, is never reported seen; `api`'s, in the window it ends on, is, once its
// hold ends. The first route is held before it reaches the box until a second after the second
// select, and goes on unchanged; the handler imposes no other order.
test('a second select while the first one\'s window select is out ends in its own window, and is seen', async ({ page }) => {
  test.setTimeout(180000);
  const session = 'layouttwice2e';
  let fixture: AgentPaneLayout | null = null;
  const seen: { pane: string; ts: number }[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && /\/agent-seen$/.test(r.url())) seen.push(r.postDataJSON());
  });
  try {
    fixture = buildAgentPanes(session);
    const { one, twoA } = fixture;
    const inFront = () => onBox(`tmux display-message -p -t '=${session}:' '#{window_id}'`).trim();
    await login(page);
    const localId = await boxIdOf(page, 'localhost');
    await page.locator('.box .name', { hasText: 'localhost' }).click();
    const pane = paneOf(page, 'localhost');
    const current = pane.locator('.session-picker .session-picker-row.current');
    await promptIn(pane);
    await pickSession(pane, session);
    // "First" is saved with `front` in front, "Second" with `api`.
    onBox(`tmux select-window -t '=${session}:${twoA.windowId}'`);
    await expect(current).toHaveAttribute('data-key', `w:${session}:${twoA.windowId}`, { timeout: 15000 });
    await openManager(page);
    await saveStage(page, 'First');
    await page.click('.pve-close');
    onBox(`tmux select-window -t '=${session}:${one.windowId}'`);
    await expect(current).toHaveAttribute('data-key', `w:${session}:${one.windowId}`, { timeout: 15000 });
    await openManager(page);
    await saveStage(page, 'Second');
    await page.click('.pve-close');
    // Off the stage, `api` in front, and both turns done.
    await page.click('#home');
    await expect(page.locator('.stage-pane')).toHaveCount(0);
    const t0 = now();
    writePaneMarker(session, one.pane, 'ready', t0, 'stop');
    writePaneMarker(session, twoA.pane, 'ready', t0, 'stop');
    const rowOf = (p: string) => page.locator(`li.box-agents[data-agents-for="${localId}"] button.box-agent[data-pane="${p}"]`);
    await expect(rowOf(one.pane)).toHaveAttribute('data-state', 'done', { timeout: 45000 });
    await expect(rowOf(twoA.pane)).toHaveAttribute('data-state', 'done', { timeout: 45000 });
    await page.bringToFront();
    expect(await page.evaluate(() => document.hasFocus())).toBe(true);
    expect(seen).toEqual([]);

    const windowPosts: unknown[] = [];
    let out = 0;
    let most = 0;
    let firstAnswered = false;
    let releaseFirst!: () => void;
    const firstHeld = new Promise<void>((r) => { releaseFirst = r; });
    await page.route('**/api/boxes/*/window', async (route) => {
      const first = windowPosts.length === 0;
      windowPosts.push(route.request().postDataJSON());
      out += 1;
      most = Math.max(most, out);
      try {
        if (first) await firstHeld;
        const res = await route.fetch();
        await route.fulfill({ response: res });
      } finally {
        out -= 1;
        if (first) firstAnswered = true;
      }
    });
    await openManager(page);
    await cardNamed(page, 'First').locator('.layout-pick').click();
    await expect(page.locator('.modal.layouts-modal')).toHaveCount(0);
    await expect.poll(() => windowPosts.length, { timeout: 20000 }).toBe(1);
    const started = Date.now();
    await openManager(page);
    await cardNamed(page, 'Second').locator('.layout-pick').click();
    await expect(page.locator('.modal.layouts-modal')).toHaveCount(0);
    await page.waitForTimeout(1000);
    expect(windowPosts).toHaveLength(1);
    releaseFirst();
    await expect.poll(() => firstAnswered, { timeout: 20000 }).toBe(true);
    // The first route has run on the box, so `api` in front again is the second select's doing.
    await expect.poll(inFront, { timeout: 30000 }).toBe(one.windowId);
    await expect(current).toHaveAttribute('data-key', `w:${session}:${one.windowId}`, { timeout: 15000 });
    expect(windowPosts).toEqual([{ session, windowId: twoA.windowId }, { session, windowId: one.windowId }]);
    expect(most).toBe(1);
    await expect.poll(() => seen.filter((p) => p.pane === one.pane).length, { timeout: 30000 }).toBe(1);
    expect(Date.now() - started).toBeLessThan(50000);
    expect(seen.filter((p) => p.pane === one.pane)).toEqual([{ pane: one.pane, ts: t0 }]);
    expect(seen.filter((p) => p.pane === twoA.pane)).toEqual([]);
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await dropLayouts(page, ['First', 'Second']);
    resetAgentPanes(fixture, session);
    try { onBox(`tmux kill-session -t '=${session}'`); } catch { /* gone */ }
  }
});

// The answer of a dropped check's route, arriving late, touches no check: the newer check of the
// same pane, waiting for its read, still puts its own window back and ends its hold. Here the
// first select's route is held until after the second select and then answered 502 by the test
// (it never reaches the box), and the read the second select's check then asks for is held a
// second longer, so that check is waiting when the late answer is in hand.
test('a late answer of a dropped check leaves the newer check of its pane to bring its window back', async ({ page }) => {
  test.setTimeout(180000);
  const session = 'layoutlate2e';
  let fixture: AgentPaneLayout | null = null;
  const seen: { pane: string; ts: number }[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && /\/agent-seen$/.test(r.url())) seen.push(r.postDataJSON());
  });
  try {
    fixture = buildAgentPanes(session);
    const { one, twoA } = fixture;
    const idle = onBox(`tmux new-window -d -P -F '#{window_id}' -t '=${session}:2' -n idle`).trim();
    const inFront = () => onBox(`tmux display-message -p -t '=${session}:' '#{window_id}'`).trim();
    await login(page);
    const localId = await boxIdOf(page, 'localhost');
    await page.locator('.box .name', { hasText: 'localhost' }).click();
    const pane = paneOf(page, 'localhost');
    const current = pane.locator('.session-picker .session-picker-row.current');
    await promptIn(pane);
    await pickSession(pane, session);
    // "Idle" is saved with `idle` in front, "Front" with `front`.
    onBox(`tmux select-window -t '=${session}:${idle}'`);
    await expect(current).toHaveAttribute('data-key', `w:${session}:${idle}`, { timeout: 15000 });
    await openManager(page);
    await saveStage(page, 'Idle');
    await page.click('.pve-close');
    onBox(`tmux select-window -t '=${session}:${twoA.windowId}'`);
    await expect(current).toHaveAttribute('data-key', `w:${session}:${twoA.windowId}`, { timeout: 15000 });
    await openManager(page);
    await saveStage(page, 'Front');
    await page.click('.pve-close');
    // Off the stage, `api` in front, and both turns done.
    await page.click('#home');
    await expect(page.locator('.stage-pane')).toHaveCount(0);
    onBox(`tmux select-window -t '=${session}:${one.windowId}'`);
    const t0 = now();
    writePaneMarker(session, one.pane, 'ready', t0, 'stop');
    writePaneMarker(session, twoA.pane, 'ready', t0, 'stop');
    const rowOf = (p: string) => page.locator(`li.box-agents[data-agents-for="${localId}"] button.box-agent[data-pane="${p}"]`);
    await expect(rowOf(one.pane)).toHaveAttribute('data-state', 'done', { timeout: 45000 });
    await expect(rowOf(twoA.pane)).toHaveAttribute('data-state', 'done', { timeout: 45000 });
    await page.bringToFront();
    expect(await page.evaluate(() => document.hasFocus())).toBe(true);

    const windowPosts: unknown[] = [];
    let releaseFirst!: () => void;
    const firstHeld = new Promise<void>((r) => { releaseFirst = r; });
    let firstAnswered = false;
    await page.route('**/api/boxes/*/window', async (route) => {
      const first = windowPosts.length === 0;
      windowPosts.push(route.request().postDataJSON());
      if (!first) { await route.continue(); return; }
      await firstHeld;
      await route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'window select failed' }) });
      firstAnswered = true;
    });
    let probesHeld = false;
    let releaseProbes!: () => void;
    const probesWait = new Promise<void>((r) => { releaseProbes = r; });
    await page.route(`**/api/boxes/${encodeURIComponent(localId)}/probe`, async (route) => {
      if (!probesHeld) { await route.continue(); return; }
      const res = await route.fetch();
      await probesWait;
      await route.fulfill({ response: res });
    });
    await openManager(page);
    await cardNamed(page, 'Idle').locator('.layout-pick').click();
    await expect(page.locator('.modal.layouts-modal')).toHaveCount(0);
    await expect.poll(() => windowPosts.length, { timeout: 20000 }).toBe(1);
    expect(windowPosts[0]).toEqual({ session, windowId: idle });
    probesHeld = true;
    await openManager(page);
    await cardNamed(page, 'Front').locator('.layout-pick').click();
    await expect(page.locator('.modal.layouts-modal')).toHaveCount(0);
    await page.waitForTimeout(1000);
    releaseFirst();
    await expect.poll(() => firstAnswered, { timeout: 20000 }).toBe(true);
    await page.waitForTimeout(1000);
    expect(inFront()).toBe(one.windowId);
    releaseProbes();
    await expect.poll(inFront, { timeout: 30000 }).toBe(twoA.windowId);
    expect(windowPosts).toEqual([{ session, windowId: idle }, { session, windowId: twoA.windowId }]);
    await expect.poll(() => seen.filter((p) => p.pane === twoA.pane).length, { timeout: 30000 }).toBe(1);
    expect(seen.filter((p) => p.pane === twoA.pane)).toEqual([{ pane: twoA.pane, ts: t0 }]);
    expect(seen.filter((p) => p.pane === one.pane)).toEqual([]);
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await dropLayouts(page, ['Idle', 'Front']);
    resetAgentPanes(fixture, session);
    try { onBox(`tmux kill-session -t '=${session}'`); } catch { /* gone */ }
  }
});

// The operator's latest act wins: a jump (here a sidebar row) to a pane on the session a check
// waits to move ends that check, so once the check's read answers, the jump's window stays in
// front. The select's fresh read is held until the jump has run on the box.
test('a jump while a check waits for its read keeps the jump\'s window in front', async ({ page }) => {
  test.setTimeout(180000);
  const session = 'layoutjump2e';
  let fixture: AgentPaneLayout | null = null;
  try {
    fixture = buildAgentPanes(session);
    const { one, twoA } = fixture;
    const idle = onBox(`tmux new-window -d -P -F '#{window_id}' -t '=${session}:2' -n idle`).trim();
    const inFront = () => onBox(`tmux display-message -p -t '=${session}:' '#{window_id}'`).trim();
    onBox(`tmux select-window -t '=${session}:${twoA.windowId}'`);
    await login(page);
    const localId = await boxIdOf(page, 'localhost');
    await page.locator('.box .name', { hasText: 'localhost' }).click();
    const pane = paneOf(page, 'localhost');
    const current = pane.locator('.session-picker .session-picker-row.current');
    await promptIn(pane);
    await pickSession(pane, session);
    await expect(current).toHaveAttribute('data-key', `w:${session}:${twoA.windowId}`, { timeout: 15000 });
    await openManager(page);
    await saveStage(page, 'Jump');
    await page.click('.pve-close');
    // `idle` in front, and the page has it.
    onBox(`tmux select-window -t '=${session}:${idle}'`);
    await expect(current).toHaveAttribute('data-key', `w:${session}:${idle}`, { timeout: 15000 });
    const row = page.locator(`li.box-agents[data-agents-for="${localId}"] button.box-agent[data-pane="${one.pane}"]`);
    await expect(row).toBeVisible({ timeout: 30000 });

    const windowPosts: Record<string, unknown>[] = [];
    page.on('request', (r) => {
      if (r.method() === 'POST' && /\/window$/.test(new URL(r.url()).pathname)) windowPosts.push(r.postDataJSON());
    });
    let probed = false;
    let probeAnswered = false;
    let releaseProbe!: () => void;
    const probeHeld = new Promise<void>((r) => { releaseProbe = r; });
    await page.route(`**/api/boxes/${encodeURIComponent(localId)}/probe`, async (route) => {
      if (probed) { await route.continue(); return; }
      probed = true;
      const res = await route.fetch();
      await probeHeld;
      await route.fulfill({ response: res });
      probeAnswered = true;
    });
    await openManager(page);
    await cardNamed(page, 'Jump').locator('.layout-pick').click();
    await expect(page.locator('.modal.layouts-modal')).toHaveCount(0);
    await expect.poll(() => probed, { timeout: 10000 }).toBe(true);
    // The jump: `api`'s agent row, in the pane already on that session.
    await row.click();
    await expect.poll(inFront, { timeout: 20000 }).toBe(one.windowId);
    releaseProbe();
    await expect.poll(() => probeAnswered, { timeout: 20000 }).toBe(true);
    await page.waitForTimeout(4000);
    expect(inFront()).toBe(one.windowId);
    // The jump's own select carries its pane; a layout check's never does.
    expect(windowPosts.filter((b) => !('paneId' in b))).toEqual([]);
    expect(windowPosts.length).toBeGreaterThanOrEqual(1);
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await dropLayouts(page, ['Jump']);
    resetAgentPanes(fixture, session);
    try { onBox(`tmux kill-session -t '=${session}'`); } catch { /* gone */ }
  }
});

// A check judges its pane on the fresh read of its box the select made, never on a status the
// page had in hand, which can be from before a window was switched in the terminal. Here every
// status read the page makes from the click on is answered with the status from before the switch,
// and the select's fresh read (the probe) is held until such a stale status has been applied; the
// check still waits for the probe, which says `api` is in front, and puts `front` back.
test('a check waits for a read made after the select, never judging the status in hand', async ({ page }) => {
  test.setTimeout(180000);
  const session = 'layoutread2e';
  let fixture: AgentPaneLayout | null = null;
  try {
    fixture = buildAgentPanes(session);
    const { one, twoA, twoB } = fixture;
    const inFront = () => onBox(`tmux display-message -p -t '=${session}:' '#{window_id}'`).trim();
    onBox(`tmux select-window -t '=${session}:${twoA.windowId}'`);
    await login(page);
    const localId = await boxIdOf(page, 'localhost');
    await page.locator('.box .name', { hasText: 'localhost' }).click();
    const pane = paneOf(page, 'localhost');
    const current = pane.locator('.session-picker .session-picker-row.current');
    await promptIn(pane);
    await pickSession(pane, session);
    await expect(current).toHaveAttribute('data-key', `w:${session}:${twoA.windowId}`, { timeout: 15000 });
    await openManager(page);
    await saveStage(page, 'Read');
    await page.click('.pve-close');
    // The box's status with `front` in front. Then `api` in front on the box, and the page learns
    // it. The select's read is a probe of its own whenever it is made (`fresh`).
    const stale = (await (await page.request.get('/api/status')).json()) as Record<string, unknown>;
    onBox(`tmux select-window -t '=${session}:${one.windowId}'`);
    await expect(current).toHaveAttribute('data-key', `w:${session}:${one.windowId}`, { timeout: 15000 });

    let staleOn = false;
    let staleServed = 0;
    let probed = false;
    let releaseProbe!: () => void;
    const probeHeld = new Promise<void>((r) => { releaseProbe = r; });
    await page.route('**/api/status*', async (route) => {
      if (!staleOn) { await route.continue(); return; }
      staleServed += 1;
      const box = new URL(route.request().url()).searchParams.get('box');
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify(box ? { [box]: stale[box] } : stale) });
    });
    await page.route(`**/api/boxes/${encodeURIComponent(localId)}/probe`, async (route) => {
      probed = true;
      const res = await route.fetch();
      await probeHeld;
      await route.fulfill({ response: res });
    });
    staleOn = true;
    await openManager(page);
    await cardNamed(page, 'Read').locator('.layout-pick').click();
    await expect(page.locator('.modal.layouts-modal')).toHaveCount(0);
    await expect.poll(() => probed, { timeout: 10000 }).toBe(true);
    // While the probe is out, a status read is applied: an agent's marker changes on the box, the
    // box nudges the page, and the page reads the box's status (the stale one) and its series.
    writePaneMarker(session, twoB.pane, 'working', now(), 'prompt');
    await expect.poll(() => staleServed, { timeout: 45000 }).toBeGreaterThanOrEqual(1);
    await page.waitForTimeout(1000);
    expect(inFront()).toBe(one.windowId);
    staleOn = false;
    releaseProbe();
    await expect.poll(inFront, { timeout: 20000 }).toBe(twoA.windowId);
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await dropLayouts(page, ['Read']);
    resetAgentPanes(fixture, session);
    try { onBox(`tmux kill-session -t '=${session}'`); } catch { /* gone */ }
  }
});

// A failed select of one pane is an answer like any other: the box's other checks read the box
// again and go on at once, not at the next poll (30 s). Here the first pane's window select is
// answered 502 by the test (it never reaches the box).
test('a failed select of one pane lets the box\'s other pane go on at once', async ({ page }) => {
  test.setTimeout(120000);
  const [a, b] = ['layoutfa2e', 'layoutfb2e'];
  for (const s of [a, b]) {
    onBox(`tmux kill-session -t '=${s}' 2>/dev/null; tmux new-session -d -s '${s}' && tmux new-window -d -t '=${s}:1' && tmux select-window -t '=${s}:1'`);
  }
  const inFront = (s: string) => onBox(`tmux display-message -p -t '=${s}:' '#{window_index}'`).trim();
  const windowOf = (s: string, index: number) => onBox(`tmux display-message -p -t '=${s}:${index}' '#{window_id}'`).trim();
  const posts: string[] = [];
  await login(page);
  try {
    await page.locator('.box .name', { hasText: 'localhost' }).click();
    await page.getByRole('button', { name: 'Dock another pane of this box — localhost' }).click();
    await expect(page.locator('.stage-pane')).toHaveCount(2);
    const left = page.locator('.stage-pane').nth(0);
    const right = page.locator('.stage-pane').nth(1);
    await promptIn(left);
    await promptIn(right);
    await pickSession(left, a);
    await pickSession(right, b);
    await openManager(page);
    await saveStage(page, 'Fail');
    await page.click('.pve-close');
    for (const s of [a, b]) onBox(`tmux select-window -t '=${s}:0'`);
    await expect(left.locator('.session-picker .session-picker-row.current')).toHaveAttribute('data-key', `w:${a}:${windowOf(a, 0)}`, { timeout: 15000 });
    await expect(right.locator('.session-picker .session-picker-row.current')).toHaveAttribute('data-key', `w:${b}:${windowOf(b, 0)}`, { timeout: 15000 });
    let failedAt = 0;
    await page.route('**/api/boxes/*/window', async (route) => {
      const { session } = route.request().postDataJSON() as { session: string };
      posts.push(session);
      if (session !== a) { await route.continue(); return; }
      await route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'window select failed' }) });
      failedAt = Date.now();
    });
    await openManager(page);
    await cardNamed(page, 'Fail').locator('.layout-pick').click();
    await expect(page.locator('.modal.layouts-modal')).toHaveCount(0);
    await expect.poll(() => failedAt, { timeout: 20000 }).toBeGreaterThan(0);
    await expect.poll(() => inFront(b), { timeout: 8000 }).toBe('1');
    expect(Date.now() - failedAt).toBeLessThan(8000);
    expect(inFront(a)).toBe('0');
    expect(posts).toEqual([a, b]);
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await dropLayouts(page, ['Fail']);
    for (const s of [a, b, `${configured}-2`]) {
      try { onBox(`tmux kill-session -t '=${s}' 2>/dev/null`); } catch { /* gone */ }
    }
  }
});

// A box whose setup is running refuses a window select with 409. The refused check is not looked at
// again for LAYOUT_RETRY_MS (5 s), whatever pass comes in between, so two boxes refused together
// never keep each other's retries going: each box's probe is slowed by a different amount here,
// and over 8 s each box gets at most two window selects. The holds stay on meanwhile, so nothing
// in the windows being left is reported seen, and once the boxes stop refusing, each saved window
// comes back.
test('a refused select waits before it retries, also on two boxes refused together', async ({ page }) => {
  test.setTimeout(180000);
  const sessions = ['layoutra2e', 'layoutrb2e'];
  const fixtures: (AgentPaneLayout | null)[] = [null, null];
  const seen: { pane: string; ts: number }[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && /\/agent-seen$/.test(r.url())) seen.push(r.postDataJSON());
  });
  try {
    for (const [i, s] of sessions.entries()) fixtures[i] = buildAgentPanes(s);
    const [fa, fb] = fixtures as AgentPaneLayout[];
    const inFront = (s: string) => onBox(`tmux display-message -p -t '=${s}:' '#{window_id}'`).trim();
    onBox(`tmux select-window -t '=${sessions[0]}:${fa.twoA.windowId}'`);
    onBox(`tmux select-window -t '=${sessions[1]}:${fb.twoA.windowId}'`);
    await login(page);
    const localId = await boxIdOf(page, 'localhost');
    const dbId = await boxIdOf(page, 'db-primary');
    await page.locator('.box .name', { hasText: 'localhost' }).click();
    await page.getByRole('button', { name: 'Dock beside current terminal — db-primary' }).click();
    await expect(page.locator('.stage-pane')).toHaveCount(2);
    const left = paneOf(page, 'localhost');
    const right = paneOf(page, 'db-primary');
    await promptIn(left);
    await promptIn(right);
    await pickSession(left, sessions[0]);
    await pickSession(right, sessions[1]);
    await expect(left.locator('.session-picker .session-picker-row.current')).toHaveAttribute('data-key', `w:${sessions[0]}:${fa.twoA.windowId}`, { timeout: 15000 });
    await expect(right.locator('.session-picker .session-picker-row.current')).toHaveAttribute('data-key', `w:${sessions[1]}:${fb.twoA.windowId}`, { timeout: 15000 });
    await openManager(page);
    await saveStage(page, 'Setup');
    await page.click('.pve-close');
    // Off the stage, `api` in front in both sessions, and its turn done.
    await page.click('#home');
    await expect(page.locator('.stage-pane')).toHaveCount(0);
    const t0 = now();
    for (const [i, f] of [fa, fb].entries()) {
      onBox(`tmux select-window -t '=${sessions[i]}:${f.one.windowId}'`);
      writePaneMarker(sessions[i], f.one.pane, 'ready', t0, 'stop');
    }
    const rowOf = (box: string, p: string) => page.locator(`li.box-agents[data-agents-for="${box}"] button.box-agent[data-pane="${p}"]`);
    await expect(rowOf(localId, fa.one.pane)).toHaveAttribute('data-state', 'done', { timeout: 45000 });
    await expect(rowOf(dbId, fb.one.pane)).toHaveAttribute('data-state', 'done', { timeout: 45000 });
    await page.bringToFront();
    expect(await page.evaluate(() => document.hasFocus())).toBe(true);

    const boxOf = (url: string) => decodeURIComponent(new URL(url).pathname.split('/')[3] ?? '');
    const posts: Record<string, number> = { [localId]: 0, [dbId]: 0 };
    let refusing = true;
    await page.route('**/api/boxes/*/window', async (route) => {
      const id = boxOf(route.request().url());
      posts[id] = (posts[id] ?? 0) + 1;
      if (!refusing) { await route.continue(); return; }
      await route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'box setup is still running' }) });
    });
    const delay: Record<string, number> = { [localId]: 300, [dbId]: 450 };
    await page.route('**/api/boxes/*/probe', async (route) => {
      const res = await route.fetch();
      await new Promise((r) => setTimeout(r, delay[boxOf(route.request().url())] ?? 0));
      await route.fulfill({ response: res });
    });
    await openManager(page);
    await cardNamed(page, 'Setup').locator('.layout-pick').click();
    await expect(page.locator('.modal.layouts-modal')).toHaveCount(0);
    await expect(page.locator('.stage-pane')).toHaveCount(2);
    await expect.poll(() => posts[localId] > 0 && posts[dbId] > 0, { timeout: 20000 }).toBe(true);
    await page.waitForTimeout(8000);
    const counted = { ...posts };
    expect(counted[localId]).toBeLessThanOrEqual(2);
    expect(counted[dbId]).toBeLessThanOrEqual(2);
    expect(seen.filter((p) => p.pane === fa.one.pane || p.pane === fb.one.pane)).toEqual([]);
    refusing = false;
    await expect.poll(() => inFront(sessions[0]), { timeout: 20000 }).toBe(fa.twoA.windowId);
    await expect.poll(() => inFront(sessions[1]), { timeout: 20000 }).toBe(fb.twoA.windowId);
    await page.waitForTimeout(3000);
    expect(seen.filter((p) => p.pane === fa.one.pane || p.pane === fb.one.pane)).toEqual([]);
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await dropLayouts(page, ['Setup']);
    for (const [i, s] of sessions.entries()) {
      resetAgentPanes(fixtures[i], s);
      try { onBox(`tmux kill-session -t '=${s}'`); } catch { /* gone */ }
    }
  }
});

// A window route already sent cannot be recalled: dropping its check, here by a jump to the pane
// the page's series says is focused (which only docks and holds nothing of its own), leaves the
// check's seen hold on until the route answers. The route runs on the box and its answer is held;
// until then the page is served the series from before the select, which still shows `api` in
// front with its turn done. That turn is never reported seen, while the answer is held or after.
test('a check dropped while its route is out keeps its seen hold until the route answers', async ({ page }) => {
  test.setTimeout(180000);
  const session = 'layoutkeep2e';
  let fixture: AgentPaneLayout | null = null;
  const seen: { pane: string; ts: number }[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && /\/agent-seen$/.test(r.url())) seen.push(r.postDataJSON());
  });
  try {
    fixture = buildAgentPanes(session);
    const { one, twoA, twoB } = fixture;
    const inFront = () => onBox(`tmux display-message -p -t '=${session}:' '#{window_id}'`).trim();
    onBox(`tmux select-window -t '=${session}:${twoA.windowId}'`);
    await login(page);
    const localId = await boxIdOf(page, 'localhost');
    await page.locator('.box .name', { hasText: 'localhost' }).click();
    const pane = paneOf(page, 'localhost');
    const current = pane.locator('.session-picker .session-picker-row.current');
    await promptIn(pane);
    await pickSession(pane, session);
    await expect(current).toHaveAttribute('data-key', `w:${session}:${twoA.windowId}`, { timeout: 15000 });
    await openManager(page);
    await saveStage(page, 'Keep');
    await page.click('.pve-close');
    // Off the stage, `api` in front, and its turn done.
    await page.click('#home');
    await expect(page.locator('.stage-pane')).toHaveCount(0);
    onBox(`tmux select-window -t '=${session}:${one.windowId}'`);
    const t0 = now();
    writePaneMarker(session, one.pane, 'ready', t0, 'stop');
    const row = page.locator(`li.box-agents[data-agents-for="${localId}"] button.box-agent[data-pane="${one.pane}"]`);
    await expect(row).toHaveAttribute('data-state', 'done', { timeout: 45000 });
    type Series = Record<string, { agents?: Record<string, { state?: string; visible?: boolean }> }[]>;
    const stale = (await (await page.request.get('/api/health/series')).json()) as Series;
    expect(stale[localId]?.at(-1)?.agents?.[one.pane]).toMatchObject({ state: 'done', visible: true });
    await page.bringToFront();
    expect(await page.evaluate(() => document.hasFocus())).toBe(true);
    expect(seen).toEqual([]);

    let serveStale = false;
    let staleServed = 0;
    await page.route('**/api/health/series*', async (route) => {
      if (!serveStale) { await route.continue(); return; }
      staleServed += 1;
      const box = new URL(route.request().url()).searchParams.get('box');
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify(box ? { [box]: stale[box] ?? [] } : stale) });
    });
    let ran = false;
    let answered = false;
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    await page.route('**/api/boxes/*/window', async (route) => {
      if ('paneId' in (route.request().postDataJSON() as object)) { await route.continue(); return; }
      const res = await route.fetch();
      ran = true;
      await held;
      await route.fulfill({ response: res });
      answered = true;
    });
    serveStale = true;
    await openManager(page);
    await cardNamed(page, 'Keep').locator('.layout-pick').click();
    await expect(page.locator('.modal.layouts-modal')).toHaveCount(0);
    await expect(page.locator('.stage-pane')).toHaveCount(1);
    await expect.poll(() => ran, { timeout: 20000 }).toBe(true);
    expect(inFront()).toBe(twoA.windowId);
    // The jump: `api`'s row, whose pane the series in hand says is focused, so it only docks. Then a
    // marker change on the box has the page apply a series (the stale one) and report what it shows.
    await row.click();
    const servedBefore = staleServed;
    writePaneMarker(session, twoB.pane, 'working', now(), 'prompt');
    await expect.poll(() => staleServed, { timeout: 30000 }).toBeGreaterThan(servedBefore);
    await page.waitForTimeout(2000);
    expect(seen.filter((p) => p.pane === one.pane)).toEqual([]);
    serveStale = false;
    release();
    await expect.poll(() => answered, { timeout: 20000 }).toBe(true);
    await page.waitForTimeout(5000);
    expect(seen.filter((p) => p.pane === one.pane)).toEqual([]);
    // The route had run: its window is the one in front.
    expect(inFront()).toBe(twoA.windowId);
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await dropLayouts(page, ['Keep']);
    resetAgentPanes(fixture, session);
    try { onBox(`tmux kill-session -t '=${session}'`); } catch { /* gone */ }
  }
});

// A read that applied no status is no read: the checks it was for wait LAYOUT_RETRY_MS and read
// the box again, never judging the status in hand, which predates the route that just ran. Here
// the first select's route runs on the box and is answered 502 by the test after the second
// select, the probe asked after that answer is answered 502 too, and the status reads the page
// makes meanwhile are served the status from before the first route.
test('a read that fails is made again after the retry wait, never judged on the status in hand', async ({ page }) => {
  test.setTimeout(180000);
  const session = 'layoutfail2e';
  let fixture: AgentPaneLayout | null = null;
  try {
    fixture = buildAgentPanes(session);
    const { one, twoA } = fixture;
    const inFront = () => onBox(`tmux display-message -p -t '=${session}:' '#{window_id}'`).trim();
    await login(page);
    const localId = await boxIdOf(page, 'localhost');
    await page.locator('.box .name', { hasText: 'localhost' }).click();
    const pane = paneOf(page, 'localhost');
    const current = pane.locator('.session-picker .session-picker-row.current');
    await promptIn(pane);
    await pickSession(pane, session);
    // "First" is saved with `front` in front, "Second" with `api`, which is in front.
    onBox(`tmux select-window -t '=${session}:${twoA.windowId}'`);
    await expect(current).toHaveAttribute('data-key', `w:${session}:${twoA.windowId}`, { timeout: 15000 });
    await openManager(page);
    await saveStage(page, 'First');
    await page.click('.pve-close');
    onBox(`tmux select-window -t '=${session}:${one.windowId}'`);
    await expect(current).toHaveAttribute('data-key', `w:${session}:${one.windowId}`, { timeout: 15000 });
    await openManager(page);
    await saveStage(page, 'Second');
    await page.click('.pve-close');
    const stale = (await (await page.request.get('/api/status')).json()) as Record<string, unknown>;

    const windowPosts: unknown[] = [];
    let releaseFirst!: () => void;
    const firstHeld = new Promise<void>((r) => { releaseFirst = r; });
    let firstAnswered = false;
    let staleOn = false;
    await page.route('**/api/boxes/*/window', async (route) => {
      const first = windowPosts.length === 0;
      windowPosts.push(route.request().postDataJSON());
      if (!first) { await route.continue(); return; }
      await firstHeld;
      await route.fetch(); // it runs on the box
      await route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'window select failed' }) });
      firstAnswered = true;
    });
    let failedProbes = 0;
    await page.route(`**/api/boxes/${encodeURIComponent(localId)}/probe`, async (route) => {
      if (!firstAnswered || failedProbes > 0) { await route.continue(); return; }
      failedProbes += 1;
      await route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'probe failed' }) });
    });
    await page.route('**/api/status*', async (route) => {
      if (!staleOn) { await route.continue(); return; }
      const box = new URL(route.request().url()).searchParams.get('box');
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify(box ? { [box]: stale[box] } : stale) });
    });
    await openManager(page);
    await cardNamed(page, 'First').locator('.layout-pick').click();
    await expect(page.locator('.modal.layouts-modal')).toHaveCount(0);
    await expect.poll(() => windowPosts.length, { timeout: 20000 }).toBe(1);
    staleOn = true;
    await openManager(page);
    await cardNamed(page, 'Second').locator('.layout-pick').click();
    await expect(page.locator('.modal.layouts-modal')).toHaveCount(0);
    await page.waitForTimeout(1000);
    releaseFirst();
    await expect.poll(() => failedProbes, { timeout: 20000 }).toBe(1);
    const failedAt = Date.now();
    expect(inFront()).toBe(twoA.windowId);
    await page.waitForTimeout(1500);
    staleOn = false;
    await expect.poll(inFront, { timeout: 20000 }).toBe(one.windowId);
    expect(Date.now() - failedAt).toBeGreaterThanOrEqual(4000);
    expect(windowPosts).toEqual([{ session, windowId: twoA.windowId }, { session, windowId: one.windowId }]);
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await dropLayouts(page, ['First', 'Second']);
    resetAgentPanes(fixture, session);
    try { onBox(`tmux kill-session -t '=${session}'`); } catch { /* gone */ }
  }
});

// --- Notices ------------------------------------------------------------------------------------
// A select builds nothing that is missing. A saved session, window or split that is no longer on
// the box gives the pane's header a notice (layoutNotice.ts), and only the notice's key creates the
// missing thing, through the layout's create route; then the pane is judged again as a select
// judges it, and the next missing thing, if any, is the next notice. Each test makes its own
// session and removes it, and what a key created in it, in its `finally`.

// Every toast the page shows, as `<class>|<text>`, from the first page load on (a reload starts a
// new list).
async function recordToasts(page: Page): Promise<() => Promise<string[]>> {
  await page.addInitScript(() => {
    const seen: string[] = [];
    (window as unknown as { e2eToasts: string[] }).e2eToasts = seen;
    new MutationObserver((records) => {
      for (const r of records) {
        for (const n of r.addedNodes) {
          if (n instanceof HTMLElement && n.classList.contains('toast')) seen.push(`${n.className}|${n.textContent ?? ''}`);
        }
      }
    }).observe(document, { childList: true, subtree: true });
  });
  return () => page.evaluate(() => (window as unknown as { e2eToasts?: string[] }).e2eToasts ?? []);
}

// Every create the page sends (`POST /api/layouts/:id/panes/:slot/create`): its slot and its body.
function createsOf(page: Page): { slot: string; body: unknown }[] {
  const out: { slot: string; body: unknown }[] = [];
  page.on('request', (r) => {
    const m = /^\/api\/layouts\/[^/]+\/panes\/([^/]+)\/create$/.exec(new URL(r.url()).pathname);
    if (m && r.method() === 'POST') out.push({ slot: decodeURIComponent(m[1]), body: r.postDataJSON() });
  });
  return out;
}

const hasSession = (session: string): boolean => {
  try { onBox(`tmux has-session -t '=${session}' 2>/dev/null`); return true; } catch { return false; }
};
const frontOf = (session: string) => onBox(`tmux display-message -p -t '=${session}:' '#{window_index}'`).trim();
const windowsOf = (session: string) => onBox(`tmux list-windows -t '=${session}' -F '#{window_index}'`).trim().split('\n');
const panesIn = (session: string, index: number) => Number(onBox(`tmux display-message -p -t '=${session}:${index}' '#{window_panes}'`).trim());

// `session` made from nothing: window 0, and window 1 split into `panes` panes, in front.
function sessionWithWindowOne(session: string, panes: number) {
  onBox(`tmux kill-session -t '=${session}' 2>/dev/null; tmux new-session -d -s '${session}' && tmux new-window -d -t '=${session}:1'`);
  for (let i = 1; i < panes; i++) onBox(`tmux split-window -d -t '=${session}:1'`);
  onBox(`tmux select-window -t '=${session}:1'`);
  expect(panesIn(session, 1)).toBe(panes);
}

// Every pane of window 1 of `session` but the first is closed.
function keepOnePane(session: string) {
  const ids = onBox(`tmux list-panes -t '=${session}:1' -F '#{pane_id}'`).trim().split('\n');
  for (const id of ids.slice(1)) onBox(`tmux kill-pane -t '${id}'`);
  expect(panesIn(session, 1)).toBe(1);
}

interface StoredPane { session: string; window: { index: number; name: string } | null; splits: { panes: number } | null }

// localhost docked and pointed at `session`, the stage saved as `name`: the pane, what was stored
// for it, and the layout's stamp (`updatedAt`), which every create of its keys carries.
async function saveOn(page: Page, session: string, name: string): Promise<{ pane: Locator; stored: StoredPane; stamp: string }> {
  await page.locator('.box .name', { hasText: 'localhost' }).click();
  const pane = paneOf(page, 'localhost');
  await promptIn(pane);
  await pickSession(pane, session);
  await openManager(page);
  await saveStage(page, name);
  await page.click('.pve-close');
  const layout = (await listLayouts(page)).find((l) => l.name === name)!;
  return { pane, stored: layout.panes.p1 as StoredPane, stamp: layout.updatedAt };
}

async function selectLayout(page: Page, name: string) {
  await openManager(page);
  await cardNamed(page, name).locator('.layout-pick').click();
  await expect(page.locator('.modal.layouts-modal')).toHaveCount(0);
}

// The parts of a pane's notice, as layoutNotice.ts builds them.
function noticeOf(pane: Locator) {
  const pop = pane.locator('.pane-notice-pop[role="dialog"]');
  return {
    chip: pane.locator('button.pane-notice[aria-expanded]'),
    pop,
    text: pop.locator('.pane-notice-text'),
    key: pop.locator('button.pane-notice-key'),
    dismiss: pop.locator('button.pane-notice-dismiss[aria-label="Dismiss"]'),
  };
}

async function openNotice(pane: Locator) {
  const n = noticeOf(pane);
  await n.chip.click();
  await expect(n.chip).toHaveAttribute('aria-expanded', 'true');
  await expect(n.pop).toBeVisible();
  return n;
}

const currentRow = (pane: Locator) => pane.locator('.session-picker .session-picker-row.current');
const onSession = (session: string) => new RegExp(`^[ws]:${session}(:|$)`);

test('a session that ended gives a notice, and Create puts the pane on a new session of that name', async ({ page }) => {
  test.setTimeout(120000);
  const spare = 'layoute2e';
  onBox(`tmux kill-session -t '=${spare}' 2>/dev/null; tmux new-session -d -s '${spare}'`);
  const toasts = await recordToasts(page);
  const creates = createsOf(page);
  await login(page);
  try {
    const { pane, stamp } = await saveOn(page, spare, 'Spare');
    await page.click('#home');
    await expect(page.locator('.stage-pane')).toHaveCount(0);
    onBox(`tmux kill-session -t '=${spare}'`);

    await selectLayout(page, 'Spare');
    const n = noticeOf(pane);
    await expect(n.chip).toHaveText(`${spare} gone`, { timeout: 20000 });
    await expect(page.locator('.toast')).toHaveCount(0);
    // The pane is on the box's own session, and the select created nothing.
    await expect(currentRow(pane)).toHaveAttribute('data-key', onSession(configured), { timeout: 15000 });
    expect(hasSession(spare)).toBe(false);
    expect(creates).toEqual([]);
    // Closed until its chip is pressed.
    await expect(n.chip).toHaveAttribute('aria-expanded', 'false');
    await expect(n.pop).toBeHidden();
    await openNotice(pane);
    await expect(n.text).toHaveText(/^layoute2e is not on this box\. This pane is on .+\.$/);
    await expect(n.text).toHaveText(`${spare} is not on this box. This pane is on ${configured}.`);
    await expect(n.dismiss).toHaveCount(1);
    await expect(n.key).toHaveText(`Create ${spare}`);
    await n.key.click();
    await expect(currentRow(pane)).toHaveAttribute('data-key', onSession(spare), { timeout: 20000 });
    await expect(pane.locator('.pane-notice')).toHaveCount(0);
    expect(hasSession(spare)).toBe(true);
    await promptIn(pane);
    // One create, naming what to create and the layout as it was read, and no toast at all: the
    // corner message ("… has ended") is replaced by the notice.
    expect(creates).toEqual([{ slot: 'p1', body: { what: 'session', stamp } }]);
    expect(await toasts()).toEqual([]);
  } finally {
    await dropLayouts(page, ['Spare']);
    try { onBox(`tmux kill-session -t '=${spare}' 2>/dev/null`); } catch { /* gone */ }
  }
});

test('a missing window gives a notice, and New window creates it at its number', async ({ page }) => {
  test.setTimeout(120000);
  const session = 'layoutnw2e';
  sessionWithWindowOne(session, 1);
  const toasts = await recordToasts(page);
  const creates = createsOf(page);
  await login(page);
  try {
    const { pane, stored, stamp } = await saveOn(page, session, 'Gap');
    expect(stored.window?.index).toBe(1);
    onBox(`tmux kill-window -t '=${session}:1'`);
    expect(windowsOf(session)).toEqual(['0']);

    await selectLayout(page, 'Gap');
    const n = noticeOf(pane);
    await expect(n.chip).toHaveText('window 1 gone', { timeout: 20000 });
    expect(windowsOf(session)).toEqual(['0']);
    expect(creates).toEqual([]);
    await openNotice(pane);
    const name = stored.window!.name;
    await expect(n.text).toHaveText(name === '' ? `Window 1 is not in ${session}.` : `Window 1 (${name}) is not in ${session}.`);
    await expect(n.key).toHaveText('New window');
    await n.key.click();
    await expect.poll(() => frontOf(session), { timeout: 20000 }).toBe('1');
    await expect(n.chip).toHaveCount(0, { timeout: 20000 });
    expect(windowsOf(session)).toEqual(['0', '1']);
    expect(creates).toEqual([{ slot: 'p1', body: { what: 'window', stamp } }]);
    expect((await toasts()).filter((t) => t.includes('toast-error'))).toEqual([]);
  } finally {
    await dropLayouts(page, ['Gap']);
    try { onBox(`tmux kill-session -t '=${session}' 2>/dev/null`); } catch { /* gone */ }
  }
});

// Window 0 is in front at the select, so the check first puts window 1 back in front through the
// window route and raises the notice once that route has answered.
test('fewer tmux panes give a notice, and Restore splits puts the count back', async ({ page }) => {
  test.setTimeout(120000);
  const session = 'layoutsp2e';
  sessionWithWindowOne(session, 3);
  const toasts = await recordToasts(page);
  const creates = createsOf(page);
  await login(page);
  try {
    const { pane, stored, stamp } = await saveOn(page, session, 'Splits');
    expect(stored).toMatchObject({ session, window: { index: 1 }, splits: { panes: 3 } });
    keepOnePane(session);
    onBox(`tmux select-window -t '=${session}:0'`);
    expect(frontOf(session)).toBe('0');

    await selectLayout(page, 'Splits');
    const n = noticeOf(pane);
    await expect(n.chip).toHaveText('1 of 3 panes', { timeout: 20000 });
    expect(frontOf(session)).toBe('1');
    expect(panesIn(session, 1)).toBe(1);
    expect(creates).toEqual([]);
    await openNotice(pane);
    await expect(n.text).toHaveText('This window had 3 panes. It has 1 now.');
    await expect(n.key).toHaveText('Restore splits');
    await n.key.click();
    await expect.poll(() => onBox(`tmux display-message -p -t '=${session}:' '#{window_panes}'`).trim(), { timeout: 20000 }).toBe('3');
    await expect(n.chip).toHaveCount(0, { timeout: 20000 });
    expect(frontOf(session)).toBe('1');
    expect(creates).toEqual([{ slot: 'p1', body: { what: 'splits', stamp } }]);
    expect((await toasts()).filter((t) => t.includes('toast-error'))).toEqual([]);
  } finally {
    await dropLayouts(page, ['Splits']);
    try { onBox(`tmux kill-session -t '=${session}' 2>/dev/null`); } catch { /* gone */ }
  }
});

test('a key pressed after the thing is already back is not an error', async ({ page }) => {
  test.setTimeout(120000);
  const session = 'layoutback3e2e';
  sessionWithWindowOne(session, 3);
  const toasts = await recordToasts(page);
  await login(page);
  try {
    const { pane } = await saveOn(page, session, 'Back already');
    keepOnePane(session);

    await selectLayout(page, 'Back already');
    const n = noticeOf(pane);
    await expect(n.chip).toHaveText('1 of 3 panes', { timeout: 20000 });
    await openNotice(pane);
    // The panes come back on the box before the key is pressed.
    onBox(`tmux split-window -d -t '=${session}:1'`);
    onBox(`tmux split-window -d -t '=${session}:1'`);
    expect(panesIn(session, 1)).toBe(3);
    const answered = page.waitForResponse((r) => r.request().method() === 'POST' && /\/create$/.test(new URL(r.url()).pathname));
    await n.key.click();
    const res = await answered;
    expect(res.status()).toBe(409);
    expect(await res.json()).toEqual({ error: 'nothing to create' });
    await expect(n.chip).toHaveCount(0, { timeout: 20000 });
    expect(panesIn(session, 1)).toBe(3);
    await expect(page.locator('.toast-error')).toHaveCount(0);
    expect((await toasts()).filter((t) => t.includes('toast-error'))).toEqual([]);
  } finally {
    await dropLayouts(page, ['Back already']);
    try { onBox(`tmux kill-session -t '=${session}' 2>/dev/null`); } catch { /* gone */ }
  }
});

// The window the key would restore closes after the notice was raised: the create answers 409
// `window first`. That is no error of the operator's: the pane is judged again, as after a key
// that worked, and its notice becomes the one for the gone window, whose key makes it.
test('a key refused because its window is gone judges the pane again, with no error', async ({ page }) => {
  test.setTimeout(120000);
  const session = 'layoutwf2e';
  sessionWithWindowOne(session, 3);
  const toasts = await recordToasts(page);
  const creates = createsOf(page);
  await login(page);
  try {
    const { pane, stamp } = await saveOn(page, session, 'Window first');
    keepOnePane(session);
    await selectLayout(page, 'Window first');
    const n = noticeOf(pane);
    await expect(n.chip).toHaveText('1 of 3 panes', { timeout: 20000 });
    await openNotice(pane);
    await expect(n.key).toHaveText('Restore splits');
    onBox(`tmux kill-window -t '=${session}:1'`);
    expect(windowsOf(session)).toEqual(['0']);

    const answered = page.waitForResponse((r) => r.request().method() === 'POST' && /\/create$/.test(new URL(r.url()).pathname));
    await n.key.click();
    const res = await answered;
    expect([res.status(), await res.json()]).toEqual([409, { error: 'window first' }]);
    await expect(n.chip).toHaveText('window 1 gone', { timeout: 20000 });
    await openNotice(pane);
    await expect(n.key).toHaveText('New window');
    expect(creates).toEqual([{ slot: 'p1', body: { what: 'splits', stamp } }]);
    expect(windowsOf(session)).toEqual(['0']);
    await expect(page.locator('.toast-error')).toHaveCount(0);
    expect((await toasts()).filter((t) => t.includes('toast-error'))).toEqual([]);
  } finally {
    await dropLayouts(page, ['Window first']);
    try { onBox(`tmux kill-session -t '=${session}' 2>/dev/null`); } catch { /* gone */ }
  }
});

test('a notice does not survive a reload, and a dismissed one is gone', async ({ page }) => {
  test.setTimeout(150000);
  const session = 'layoutdis2e';
  sessionWithWindowOne(session, 1);
  let marker: string | null = null;
  await login(page);
  try {
    const { pane } = await saveOn(page, session, 'Dismissed');
    onBox(`tmux kill-window -t '=${session}:1'`);

    await selectLayout(page, 'Dismissed');
    const n = noticeOf(pane);
    await expect(n.chip).toHaveText('window 1 gone', { timeout: 20000 });
    await openNotice(pane);
    await n.dismiss.click();
    await expect(n.chip).toHaveCount(0);
    await expect(pane.locator('.pane-notice-pop')).toHaveCount(0);
    // The next status of the box arrives (a marker change on the box nudges the page to read it,
    // and the 30 s poll reads it anyway) and brings nothing back.
    const paneId = onBox(`tmux display-message -p -t '=${session}:0' '#{pane_id}'`).trim();
    marker = path.join(markerDir(), `${session}${paneId}`);
    const nextStatus = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/status', { timeout: 45000 });
    writePaneMarker(session, paneId, 'working', now(), 'prompt');
    await nextStatus;
    await page.waitForTimeout(500);
    await expect(n.chip).toHaveCount(0);
    expect(windowsOf(session)).toEqual(['0']);

    // Raised again by a select; then a reload: a notice lives in the page's memory only.
    await selectLayout(page, 'Dismissed');
    await expect(n.chip).toHaveText('window 1 gone', { timeout: 20000 });
    await page.reload();
    await expect(page.locator('.box .name', { hasText: 'localhost' })).toBeVisible({ timeout: 10000 });
    await expect(page.locator('.stage-pane')).toHaveCount(1);
    await promptIn(pane);
    await expect(currentRow(pane)).toHaveAttribute('data-key', onSession(session), { timeout: 15000 });
    await expect(pane.locator('.pane-notice')).toHaveCount(0);
    expect(windowsOf(session)).toEqual(['0']);
  } finally {
    if (marker) fs.rmSync(marker, { force: true });
    await dropLayouts(page, ['Dismissed']);
    try { onBox(`tmux kill-session -t '=${session}' 2>/dev/null`); } catch { /* gone */ }
  }
});

// A worker's session (`worker-<project>-<n>`) belongs to the worker starter: a layout never
// recreates one. A plain tmux session under such a name stands in for a worker here.
test('a worker\'s session that ended gives a notice with no key, and nothing creates it', async ({ page }) => {
  test.setTimeout(120000);
  const worker = 'worker-demo-1';
  onBox(`tmux kill-session -t '=${worker}' 2>/dev/null; tmux new-session -d -s '${worker}'`);
  const toasts = await recordToasts(page);
  const creates = createsOf(page);
  await login(page);
  try {
    const { pane } = await saveOn(page, worker, 'Worker');
    await page.click('#home');
    await expect(page.locator('.stage-pane')).toHaveCount(0);
    onBox(`tmux kill-session -t '=${worker}'`);

    await selectLayout(page, 'Worker');
    const n = noticeOf(pane);
    await expect(n.chip).toHaveText(`${worker} gone`, { timeout: 20000 });
    await expect(currentRow(pane)).toHaveAttribute('data-key', onSession(configured), { timeout: 15000 });
    await openNotice(pane);
    await expect(n.text).toHaveText(`${worker} has ended. This pane is on ${configured}.`);
    await expect(pane.locator('.pane-notice-key')).toHaveCount(0);
    await expect(n.dismiss).toHaveCount(1);
    // Long enough for an attach that recreated the session to have done it.
    await page.waitForTimeout(2500);
    expect(hasSession(worker)).toBe(false);
    expect(creates).toEqual([]);
    expect(await toasts()).toEqual([]);
  } finally {
    await dropLayouts(page, ['Worker']);
    try { onBox(`tmux kill-session -t '=${worker}' 2>/dev/null`); } catch { /* gone */ }
  }
});

// The create is held by the test until the presses are made: Enter held down on the key, then a
// click on it. One create goes out.
test('the key is disabled while its create is out, and pressing it again sends nothing', async ({ page }) => {
  test.setTimeout(120000);
  const session = 'layoutonce2e';
  sessionWithWindowOne(session, 1);
  const creates = createsOf(page);
  await login(page);
  try {
    const { pane, stamp } = await saveOn(page, session, 'Once');
    onBox(`tmux kill-window -t '=${session}:1'`);
    await selectLayout(page, 'Once');
    const n = noticeOf(pane);
    await expect(n.chip).toHaveText('window 1 gone', { timeout: 20000 });

    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let arrived = 0;
    await page.route('**/api/layouts/*/panes/*/create', async (route) => {
      arrived += 1;
      await held;
      await route.continue();
    });
    await openNotice(pane);
    await n.key.focus();
    await page.keyboard.down('Enter');
    await page.keyboard.down('Enter');
    await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    await expect(n.key).toBeDisabled();
    await n.key.click({ force: true });
    await expect.poll(() => arrived).toBe(1);
    // Long enough for a second create to have been sent.
    await page.waitForTimeout(1000);
    expect(arrived).toBe(1);
    expect(creates).toHaveLength(1);
    await expect(n.key).toBeDisabled();
    expect(windowsOf(session)).toEqual(['0']);

    // A repaint builds every header again, this notice's with it. The new view's key is drawn
    // disabled while the create is still out, and neither a forced click nor a press that gets
    // past its disabled state sends a second one.
    await page.getByRole('button', { name: 'Dock beside current terminal — db-primary' }).click();
    await expect(page.locator('.stage-pane')).toHaveCount(2);
    await expect(n.chip).toHaveText('window 1 gone');
    await expect(n.pop).toBeHidden();
    await openNotice(pane);
    await expect(n.key).toBeDisabled();
    await n.key.click({ force: true });
    await n.key.evaluate((b) => { (b as HTMLButtonElement).disabled = false; (b as HTMLButtonElement).click(); });
    await page.waitForTimeout(1000);
    expect(arrived).toBe(1);
    expect(creates).toHaveLength(1);
    expect(windowsOf(session)).toEqual(['0']);

    release();
    await expect.poll(() => frontOf(session), { timeout: 20000 }).toBe('1');
    await expect(n.chip).toHaveCount(0, { timeout: 20000 });
    expect(windowsOf(session)).toEqual(['0', '1']);
    expect(creates).toEqual([{ slot: 'p1', body: { what: 'window', stamp } }]);
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await dropLayouts(page, ['Once']);
    try { onBox(`tmux kill-session -t '=${session}' 2>/dev/null`); } catch { /* gone */ }
  }
});

test('a notice is cleared when another layout is selected and when its pane is picked by hand', async ({ page }) => {
  test.setTimeout(120000);
  const session = 'layoutclr2e';
  sessionWithWindowOne(session, 1);
  await login(page);
  try {
    // "Plain" holds the pane on the box's own session, "Cleared" on `session`'s window 1 and
    // "Same" on its window 0.
    await page.locator('.box .name', { hasText: 'localhost' }).click();
    const pane = paneOf(page, 'localhost');
    await promptIn(pane);
    await openManager(page);
    await saveStage(page, 'Plain');
    await page.click('.pve-close');
    await saveOn(page, session, 'Cleared');
    onBox(`tmux select-window -t '=${session}:0'`);
    await openManager(page);
    await saveStage(page, 'Same');
    await page.click('.pve-close');
    expect((await listLayouts(page)).find((l) => l.name === 'Same')!.panes.p1).toMatchObject({ session, window: { index: 0 } });
    onBox(`tmux kill-window -t '=${session}:1'`);
    const n = noticeOf(pane);

    await selectLayout(page, 'Cleared');
    await expect(n.chip).toHaveText('window 1 gone', { timeout: 20000 });
    await selectLayout(page, 'Plain');
    await expect(currentRow(pane)).toHaveAttribute('data-key', onSession(configured), { timeout: 15000 });
    await expect(n.chip).toHaveCount(0);

    // A layout that keeps the pane on the same session clears it at the select, before its own
    // check has read the box: the probe that read would be is held until the chip is gone.
    await selectLayout(page, 'Cleared');
    await expect(n.chip).toHaveText('window 1 gone', { timeout: 20000 });
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let probes = 0;
    let sent = 0;
    await page.route('**/api/boxes/*/probe', async (route) => { probes += 1; await held; await route.continue(); sent += 1; });
    await selectLayout(page, 'Same');
    await expect.poll(() => probes).toBeGreaterThan(0);
    await expect(n.chip).toHaveCount(0);
    release();
    await expect.poll(() => sent).toBe(probes);
    await page.unrouteAll({ behavior: 'wait' });
    await expect.poll(() => frontOf(session), { timeout: 20000 }).toBe('0');
    await expect(n.chip).toHaveCount(0);

    // Raised again, then a window of the same session picked in the pane's own dropdown.
    await selectLayout(page, 'Cleared');
    await expect(n.chip).toHaveText('window 1 gone', { timeout: 20000 });
    const zero = onBox(`tmux display-message -p -t '=${session}:0' '#{window_id}'`).trim();
    const picker = pane.locator('.session-picker');
    await picker.locator('.session-picker-trigger').click();
    const row = picker.locator(`.session-picker-row[data-key="w:${session}:${zero}"]`);
    await expect(row).toHaveCount(1, { timeout: 10000 });
    await row.locator('.session-picker-pick').click();
    await expect(n.chip).toHaveCount(0);
    expect(windowsOf(session)).toEqual(['0']);
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await dropLayouts(page, ['Plain', 'Cleared', 'Same']);
    try { onBox(`tmux kill-session -t '=${session}' 2>/dev/null`); } catch { /* gone */ }
  }
});

// A notice holds the pane as its select read it, and its key's create reads the stored layout: once
// the manager replaces that layout's stage, or deletes it, the key would act on something else than
// the chip names, or on nothing. A rename changes neither.
test('a notice ends when the manager replaces its layout\'s stage or deletes it, and not on a rename', async ({ page }) => {
  test.setTimeout(120000);
  const session = 'layoutrep2e';
  sessionWithWindowOne(session, 1);
  const creates = createsOf(page);
  await login(page);
  try {
    const { pane } = await saveOn(page, session, 'Kept');
    await openManager(page);
    await saveStage(page, 'Dropped');
    await page.click('.pve-close');
    onBox(`tmux kill-window -t '=${session}:1'`);
    await selectLayout(page, 'Kept');
    const n = noticeOf(pane);
    await expect(n.chip).toHaveText('window 1 gone', { timeout: 20000 });

    await openManager(page);
    const id = (await cardNamed(page, 'Kept').getAttribute('data-layout-id'))!;
    const card = page.locator(`.layout-card[data-layout-id="${id}"]`);
    await card.getByRole('button', { name: 'Edit Kept' }).click();
    await card.locator('.layout-rename').fill('Renamed');
    await card.locator('.layout-commit').click();
    await expect(card.locator('.layout-name')).toHaveText('Renamed');
    await expect(n.chip).toHaveText('window 1 gone');

    await card.getByRole('button', { name: 'Edit Renamed' }).click();
    await card.locator('.layout-replace').click();
    await card.locator('.layout-commit').click();
    await expect(card.locator('.layout-rename')).toHaveCount(0);
    await expect(n.chip).toHaveCount(0);
    expect((await listLayouts(page)).find((l) => l.id === id)!.panes.p1).toMatchObject({ session, window: { index: 0 } });
    await page.click('.pve-close');

    await selectLayout(page, 'Dropped');
    await expect(n.chip).toHaveText('window 1 gone', { timeout: 20000 });
    await openManager(page);
    const del = cardNamed(page, 'Dropped').locator('.layout-del');
    await del.click();
    await expect(del).toHaveClass(/armed/);
    await del.click();
    await expect(cardNamed(page, 'Dropped')).toHaveCount(0);
    await expect(n.chip).toHaveCount(0);
    expect(creates).toEqual([]);
    expect(windowsOf(session)).toEqual(['0']);
  } finally {
    await dropLayouts(page, ['Kept', 'Renamed', 'Dropped']);
    try { onBox(`tmux kill-session -t '=${session}' 2>/dev/null`); } catch { /* gone */ }
  }
});

// Another tab or browser replaces the layout's stage while this tab shows its notice. The key's
// create carries the layout's stamp as this tab read it: the server refuses it and runs nothing on
// the box, and this tab ends the layout's notices and says to select it again.
test('a key whose layout was replaced elsewhere creates nothing, and its notices end with a line to select it again', async ({ page }) => {
  test.setTimeout(120000);
  const session = 'layoutchg2e';
  sessionWithWindowOne(session, 1);
  const toasts = await recordToasts(page);
  const creates = createsOf(page);
  await login(page);
  try {
    const { pane, stamp } = await saveOn(page, session, 'Ops');
    onBox(`tmux kill-window -t '=${session}:1'`);
    await selectLayout(page, 'Ops');
    const n = noticeOf(pane);
    await expect(n.chip).toHaveText('window 1 gone', { timeout: 20000 });

    // As another tab would: the same layout, its stage now the box's own session.
    const id = (await listLayouts(page)).find((l) => l.name === 'Ops')!.id;
    const local = await boxIdOf(page, 'localhost');
    const replaced = await page.request.patch(`/api/layouts/${id}`, { data: { stage: { root: 'p1', focused: 'p1', panes: { p1: { box: local, session: configured } } } } });
    expect(replaced.status()).toBe(200);

    await openNotice(pane);
    await expect(n.key).toHaveText('New window');
    const answered = page.waitForResponse((r) => r.request().method() === 'POST' && /\/create$/.test(new URL(r.url()).pathname));
    await n.key.click();
    const res = await answered;
    expect([res.status(), await res.json()]).toEqual([409, { error: 'layout changed' }]);
    await expect(n.chip).toHaveCount(0);
    await expect(page.locator('.toast', { hasText: 'Ops was changed since it was selected. Select it again.' })).toHaveCount(1);
    expect(creates).toEqual([{ slot: 'p1', body: { what: 'window', stamp } }]);
    expect(windowsOf(session)).toEqual(['0']);
    // Long enough for a check the key had made to have read the box and raised a notice.
    await page.waitForTimeout(2000);
    await expect(n.chip).toHaveCount(0);
    expect((await toasts()).filter((t) => t.includes('toast-error')).map((t) => t.split('|')[1])).toEqual(['Ops was changed since it was selected. Select it again.']);
  } finally {
    await dropLayouts(page, ['Ops']);
    try { onBox(`tmux kill-session -t '=${session}' 2>/dev/null`); } catch { /* gone */ }
  }
});

// A rename moves the layout's stamp. One made in this tab's manager brings the stamp this tab's
// notices hold up to the renamed layout's, so the key still works.
test('a rename in the manager leaves the notice\'s key working', async ({ page }) => {
  test.setTimeout(120000);
  const session = 'layoutren2e';
  sessionWithWindowOne(session, 1);
  const toasts = await recordToasts(page);
  const creates = createsOf(page);
  await login(page);
  try {
    const { pane, stamp } = await saveOn(page, session, 'Before');
    onBox(`tmux kill-window -t '=${session}:1'`);
    await selectLayout(page, 'Before');
    const n = noticeOf(pane);
    await expect(n.chip).toHaveText('window 1 gone', { timeout: 20000 });

    await openManager(page);
    // By id: while it is edited the card shows its name in the rename field, not as its name.
    const id = (await cardNamed(page, 'Before').getAttribute('data-layout-id'))!;
    const card = page.locator(`.layout-card[data-layout-id="${id}"]`);
    await card.getByRole('button', { name: 'Edit Before' }).click();
    await card.locator('.layout-rename').fill('After');
    await card.locator('.layout-commit').click();
    await expect(card.locator('.layout-name')).toHaveText('After');
    await page.click('.pve-close');
    const renamed = (await listLayouts(page)).find((l) => l.name === 'After')!;
    expect(renamed.updatedAt).not.toBe(stamp);

    await expect(n.chip).toHaveText('window 1 gone');
    await openNotice(pane);
    await n.key.click();
    await expect.poll(() => frontOf(session), { timeout: 20000 }).toBe('1');
    await expect(n.chip).toHaveCount(0, { timeout: 20000 });
    expect(windowsOf(session)).toEqual(['0', '1']);
    expect(creates).toEqual([{ slot: 'p1', body: { what: 'window', stamp: renamed.updatedAt } }]);
    expect((await toasts()).filter((t) => t.includes('toast-error'))).toEqual([]);
  } finally {
    await dropLayouts(page, ['Before', 'After']);
    try { onBox(`tmux kill-session -t '=${session}' 2>/dev/null`); } catch { /* gone */ }
  }
});

// The popover's rules: it never takes a key from a terminal, Escape closes it only from the chip
// or from inside it (and gives the focus back to the chip), a press inside it puts the focus in it,
// a press outside closes it and still reaches what was pressed, nothing but the operator moves the
// focus into it, and no terminal is resized by it.
test('the notice popover takes nothing from the terminal and closes on Escape or a press outside', async ({ page }) => {
  test.setTimeout(120000);
  const session = 'layoutpop2e';
  sessionWithWindowOne(session, 1);
  const typed = termInput(page);
  await login(page);
  try {
    const { pane } = await saveOn(page, session, 'Popover');
    onBox(`tmux kill-window -t '=${session}:1'`);
    await selectLayout(page, 'Popover');
    const n = noticeOf(pane);
    await expect(n.chip).toHaveText('window 1 gone', { timeout: 20000 });
    await promptIn(pane);
    const screen = pane.locator('.xterm-screen');
    const textarea = pane.locator('textarea.xterm-helper-textarea');
    const before = await screen.boundingBox();

    // Opened by the chip: the focus stays on the chip, and the terminal keeps its size.
    await openNotice(pane);
    await expect(n.chip).toBeFocused();
    await expect(n.key).not.toBeFocused();
    expect(await screen.boundingBox()).toEqual(before);
    // Escape on the chip closes it.
    await page.keyboard.press('Escape');
    await expect(n.pop).toBeHidden();
    await expect(n.chip).toHaveAttribute('aria-expanded', 'false');
    await expect(n.chip).toBeFocused();
    // Escape from its key closes it too, and the focus goes back to the chip.
    await openNotice(pane);
    await page.keyboard.press('Tab');
    await expect(n.key).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(n.pop).toBeHidden();
    await expect(n.chip).toBeFocused();
    // A press on its sentence puts the focus in it, and Escape from there closes it.
    await openNotice(pane);
    await n.text.click();
    await expect(n.pop).toBeVisible();
    await expect(n.pop).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(n.pop).toBeHidden();
    await expect(n.chip).toBeFocused();
    // A press on the terminal closes it and reaches the terminal, which then has the keys: what is
    // typed next appears in it.
    await openNotice(pane);
    await screen.click();
    await expect(n.pop).toBeHidden();
    await expect(textarea).toBeFocused();
    const sent = typed.length;
    await page.keyboard.type('zq7');
    await expect.poll(() => typed.slice(sent).join('')).toContain('zq7');
    await expect(pane.locator('.xterm-rows')).toContainText('zq7');
    // Open while the terminal keeps the keys (a click that moves no focus, as a button press does
    // where buttons take no focus): an Escape typed there goes to the box and leaves it open.
    await n.chip.evaluate((b) => (b as HTMLButtonElement).click());
    await expect(n.pop).toBeVisible();
    await expect(textarea).toBeFocused();
    const esc = typed.length;
    await page.keyboard.press('Escape');
    await expect.poll(() => typed.slice(esc)).toContain('\x1b');
    await expect(n.pop).toBeVisible();
    await expect(n.chip).toHaveAttribute('aria-expanded', 'true');
    // Nor from the page with the focus on nothing.
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await expect(textarea).not.toBeFocused();
    await page.keyboard.press('Escape');
    await expect(n.pop).toBeVisible();
    await expect(n.chip).toHaveAttribute('aria-expanded', 'true');
    await expect(n.chip).toHaveText('window 1 gone');
    expect(await screen.boundingBox()).toEqual(before);
  } finally {
    await dropLayouts(page, ['Popover']);
    try { onBox(`tmux kill-session -t '=${session}' 2>/dev/null`); } catch { /* gone */ }
  }
});

// The parts of a pane's header, each as its left and right edges from the pane's left edge and its
// width (to a hundredth of a pixel), with the pane's width; null for a part the header does not have
// or does not draw (a hidden one has no box). `form` is how the notice is drawn: the marker draws a
// "!" before its text, the text chip does not; `inHeader` is whether the notice lies inside its
// header. `triggerCut` is whether the trigger's text runs past its box (its own ellipsis); `away`
// is what the header's fit took away (`data-away`, headerFit.ts); `run` is the empty run from the
// identity's last drawn part to the notice; `gaps` are the header's gap between the identity and
// the keys, the identity's and the keys'; `em` is the title's font size (its floor); `chipWhole`
// is the state chip's own width without its cause (the last form it is drawn in), laid out whole by
// a clone beside it; `floor` is the narrowest the picker is cut to beside a state chip (5ch).
type Edge = { left: number; right: number; width: number };
async function headerBoxes(pane: Locator) {
  return pane.evaluate((el) => {
    const p = el.getBoundingClientRect();
    const r = (v: number) => Math.round(v * 100) / 100;
    const header = el.querySelector('.pane-header') as HTMLElement;
    const one = (sel: string) => {
      const n = header.querySelector(sel);
      if (!n || n.getClientRects().length === 0) return null;
      const b = n.getBoundingClientRect();
      return { left: r(b.left - p.left), right: r(b.right - p.left), width: r(b.width) };
    };
    const chip = header.querySelector('.pane-notice');
    const hb = header.getBoundingClientRect();
    let form: 'marker' | 'text' | null = null;
    let inHeader: boolean | null = null;
    let run: number | null = null;
    const id = header.querySelector('.pane-header-id') as HTMLElement;
    if (chip) {
      form = getComputedStyle(chip, '::before').content === '"!"' ? 'marker' : 'text';
      const c = chip.getBoundingClientRect();
      inHeader = c.width > 0 && c.top >= hb.top - 0.5 && c.bottom <= hb.bottom + 0.5;
      const drawn = [...id.children].filter((n) => n.getClientRects().length > 0 && n.getBoundingClientRect().width > 0);
      run = r(c.left - (drawn.length ? drawn[drawn.length - 1].getBoundingClientRect().right : id.getBoundingClientRect().left));
    }
    const trig = header.querySelector('.session-picker-trigger') as HTMLElement | null;
    let triggerCut: boolean | null = null;
    if (trig && trig.getClientRects().length > 0) {
      const cs = getComputedStyle(trig);
      const inner = trig.getBoundingClientRect().width - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight)
        - parseFloat(cs.borderLeftWidth) - parseFloat(cs.borderRightWidth);
      const text = document.createRange();
      text.selectNodeContents(trig);
      triggerCut = text.getBoundingClientRect().width > inner + 0.01;
    }
    const state = header.querySelector('.pane-header-actions > .pane-chip') as HTMLElement;
    let chipWhole: number | null = null;
    if (!state.hidden) {
      const clone = state.cloneNode(true) as HTMLElement;
      clone.querySelector('.pane-chip-cause')?.remove();
      clone.style.cssText = 'position:absolute;left:0;top:0;visibility:hidden;display:inline-block;white-space:nowrap';
      header.append(clone);
      chipWhole = r(clone.getBoundingClientRect().width);
      clone.remove();
    }
    const gap = (n: Element) => parseFloat(getComputedStyle(n).columnGap);
    const five = document.createElement('span');
    five.style.cssText = 'position:absolute;visibility:hidden;width:5ch';
    header.append(five);
    const floor = r(five.getBoundingClientRect().width);
    five.remove();
    return {
      pane: r(p.width), dot: one('.pane-header-id > .dot'), title: one('.pane-title'), picker: one('.session-picker'),
      trigger: one('.session-picker-trigger'), chip: one('.pane-notice'), agent: one('.pane-header-actions > .pane-chip'),
      voice: one('.pane-voice-slot'), refresh: one('.pane-refresh'), undock: one('.pane-undock'), form, inHeader,
      triggerCut, away: header.dataset.away ?? '', run, chipWhole, floor,
      gaps: { header: gap(header), id: gap(id), acts: gap(header.querySelector('.pane-header-actions')!) },
      em: parseFloat(getComputedStyle(header.querySelector('.pane-title')!).fontSize),
    };
  });
}

// Every part of a header outside its pane, and every two that overlap, as words. A part the header
// has but draws with no width is a clash too: nothing it holds may be squeezed to nothing.
function clashes(b: Awaited<ReturnType<typeof headerBoxes>>): string[] {
  const all = Object.entries({ dot: b.dot, trigger: b.trigger, chip: b.chip, agent: b.agent, voice: b.voice, refresh: b.refresh, undock: b.undock })
    .filter((e): e is [string, Edge] => e[1] !== null);
  const out: string[] = all.filter(([, e]) => e.width <= 0).map(([name]) => `${name} has no width`);
  const parts = all.filter(([, e]) => e.width > 0);
  for (const [name, e] of parts) if (e.left < 0 || e.right > b.pane) out.push(`${name} outside the pane`);
  for (let i = 0; i < parts.length; i++) {
    for (let j = i + 1; j < parts.length; j++) {
      const [an, a] = parts[i];
      const [cn, c] = parts[j];
      if (a.left < c.right && c.left < a.right) out.push(`${an} on ${cn}`);
    }
  }
  return out;
}

// The rule a header with its notice keeps at every width (headerFit.ts, the fit every header has), as
// measured, not as a fixed outcome: nothing clashes, the notice is drawn in its header, the trigger
// has width and is whole while the dot is drawn, and what is not drawn did not fit. The room it would have had is the
// empty run from the identity's last part to the notice, less the header's gap between the
// identity and its keys (which no part can use), plus what the parts it outranks hold: the state
// chip outranks the dot, the title and all of the trigger past its floor, the dot the title. Not drawn, the state chip would take its
// own width (measured in `plain`, the pane beside it, or in this header where there is none) and
// the keys' gap; the dot 9px (style.css `.dot`) and the identity's gap; the title its 1em floor and
// that gap. Measured to a hundredth of a pixel, so a twentieth is the tolerance. While the state chip's
// cause, the title, the dot or the state chip is taken away the notice is the marker. Returns the noticed header's parts.
const DOT = 9;
const FIT_TOLERANCE = 0.05;
async function expectFit(noticed: Locator, plain: Locator | null) {
  const b = await headerBoxes(noticed);
  const p = plain ? await headerBoxes(plain) : b;
  const where = JSON.stringify(b);
  expect(clashes(b), where).toEqual([]);
  expect(b.inHeader, where).toBe(true);
  if (p.trigger) {
    expect(b.trigger?.width ?? 0, where).toBeGreaterThan(0);
    if (b.dot) expect(b.triggerCut, where).toBe(false);
  }
  const room = b.run! - b.gaps.header;
  const title = b.title ? b.title.width + b.gaps.id : 0;
  const dot = b.dot ? DOT + b.gaps.id : 0;
  const spare = b.picker ? Math.max(0, b.picker.width - b.floor) : 0;
  if (p.chipWhole !== null && !b.agent) expect(room + dot + title + spare, where).toBeLessThan(p.chipWhole + b.gaps.acts + FIT_TOLERANCE);
  if (!b.dot) expect(room + title, where).toBeLessThan(DOT + b.gaps.id + FIT_TOLERANCE);
  if (b.dot && !b.title) expect(room, where).toBeLessThan(b.gaps.id + b.em + FIT_TOLERANCE);
  if (b.title) expect(b.dot, where).not.toBeNull();
  if (b.dot) expect(b.dot.width, where).toBeCloseTo(DOT, 1);
  if (/cause|title|dot|chip/.test(b.away)) expect(b.form, where).toBe('marker');
  return b;
}

// Two animation frames: what a resize's observer does is laid out by then.
const settle = (page: Page) => page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));

// A header with a state chip is measured only on the read the case made. The server serves its
// newest sample, up to one poll old, so a page that has just loaded can be shown the box as it was
// before the case rebuilt its session: a pane the fixture has already replaced, in the state an
// earlier case left it in (`idle`, once that case's page saw it), and a wait for the chip's text
// alone passes on that read, until the case's own marker arrives as `done` and changes the header
// under the measurement. The sidebar's rows for the box are drawn from the same read as the
// header, in the same repaint, and each names its pane. tmux never hands a pane id out twice while
// its server runs, and the fixture keeps the server up (agentPaneBox.ts recreate). So once every
// pane the box has in `session` now has its row, in the state the case expects (`states`, by pane
// id; a pane it does not name has no state), the read in hand was made after the session was
// rebuilt and its markers written, whatever an earlier case left behind.
async function expectOwnRead(page: Page, boxId: string, session: string, states: Record<string, string> = {}) {
  const panes = onBox(`tmux list-panes -s -t '=${session}' -F '#{pane_id}'`).trim().split('\n');
  for (const p of Object.keys(states)) expect(panes, `${session} has ${p}`).toContain(p);
  const want = Object.fromEntries(panes.map((p) => [p, states[p] ?? 'no state']));
  await expect.poll(() => page.evaluate(({ boxId, panes }) => Object.fromEntries(panes.map((p) => {
    const row = document.querySelector<HTMLElement>(`li.box-agents[data-agents-for="${boxId}"] button.box-agent[data-pane="${p}"]`);
    return [p, row ? row.dataset.state ?? 'no state' : 'no row'];
  })), { boxId, panes }), { timeout: 40000 }).toEqual(want);
}

// Two panes of one box side by side, both on the box's own session: the second has the notice of a
// 22-character session that ended. Where fewer than about eight letters of the chip would fit, the
// notice is a marker: the same button, 18px wide, a "!", its whole text its name and its title, and
// it opens the same popover, inside the window. Its header gives up its title, then its dot, then
// its state chip, each only when it does not fit there (expectFit, measured on the case's own read:
// expectOwnRead): an idle chip beside the marker in a pane of about 270px is drawn, as the plain
// pane's header beside it draws its own. In the 270px pane with an agent the chip changes in
// place, by the box's own marker, to blocked with its cause and back, and the header fits again
// each time with no resize. The plain pane's header is the same with the notice up and once it is
// dismissed, and the second's, without its notice, measures as the first; a resize after the
// dismiss leaves both the same. Two panes at 1440 draw the
// text chip.
const NARROW = [
  { viewport: 900, about: 270, withAgent: false, pane: [255, 290] },
  { viewport: 900, about: 270, withAgent: true, pane: [255, 290] },
  { viewport: 840, about: 240, withAgent: true, pane: [230, 255] },
  { viewport: 760, about: 200, withAgent: false, pane: [190, 215] },
] as const;
for (const c of NARROW) {
  test(`a notice in a pane of about ${c.about} px is a marker, and its header gives up only what does not fit${c.withAgent ? ' beside an agent chip' : ''}`, async ({ page }) => {
    test.setTimeout(150000);
    const long = 'layout-narrow-e2e-0001';
    expect(long).toHaveLength(22);
    let agents: AgentPaneLayout | null = null;
    if (c.withAgent) {
      agents = buildAgentPanes(configured);
      writePaneMarker(configured, agents.one.pane, 'ready', now(), 'stop');
    }
    const ready = (pane: Locator) => expect(pane.locator('.xterm-rows')).toContainText(/[#$%>]|AGENT_WINDOW_ONE/, { timeout: 15000 });
    onBox(`tmux kill-session -t '=${long}' 2>/dev/null; tmux new-session -d -s '${long}'`);
    await page.setViewportSize({ width: c.viewport, height: 800 });
    await login(page);
    try {
      const panes = page.locator('.stage-pane');
      await page.locator('.box .name', { hasText: 'localhost' }).click();
      await expect(panes).toHaveCount(1);
      await ready(panes.nth(0));
      await page.locator('.box', { has: page.locator('.name', { hasText: 'localhost' }) }).locator('.dock').click();
      await expect(panes).toHaveCount(2, { timeout: 10000 });
      await ready(panes.nth(1));
      if (!onSession(long).test((await currentRow(panes.nth(1)).getAttribute('data-key')) ?? '')) await pickSession(panes.nth(1), long);
      await openManager(page);
      await saveStage(page, 'Narrow');
      await page.click('.pve-close');
      expect((await listLayouts(page)).find((l) => l.name === 'Narrow')!.panes.p2).toMatchObject({ session: long });
      await page.click('#home');
      await expect(panes).toHaveCount(0);
      onBox(`tmux kill-session -t '=${long}'`);

      await selectLayout(page, 'Narrow');
      await expect(panes).toHaveCount(2);
      const plain = panes.nth(0);
      const noticed = panes.nth(1);
      const n = noticeOf(noticed);
      await expect(n.chip).toHaveText(`${long} gone`, { timeout: 20000 });
      await expect(plain.locator('.pane-notice')).toHaveCount(0);
      await expect(currentRow(noticed)).toHaveAttribute('data-key', onSession(configured), { timeout: 15000 });
      await expect(currentRow(plain)).toHaveAttribute('data-key', onSession(configured), { timeout: 15000 });
      const stateChip = (p: Locator) => p.locator('.pane-header-actions > .pane-chip');
      const boxId = await boxIdOf(page, 'localhost');
      if (agents) {
        // Done until this page has seen it, then idle, on the read made after this case's marker.
        await expectOwnRead(page, boxId, configured, { [agents.one.pane]: 'idle' });
        for (const p of [plain, noticed]) await expect(stateChip(p)).toHaveText(/^idle$/i);
      } else {
        // No agent on the session, on a read made after an earlier case's agents were taken away.
        await expectOwnRead(page, boxId, configured);
        for (const p of [plain, noticed]) await expect(stateChip(p)).toBeHidden();
      }
      await page.waitForTimeout(300);

      const b = await expectFit(noticed, plain);
      console.log(`header with its notice at ${c.viewport}${c.withAgent ? ', with an agent chip' : ''}: ${JSON.stringify(b)}`);
      expect(b.pane).toBeGreaterThan(c.pane[0]);
      expect(b.pane).toBeLessThan(c.pane[1]);
      expect(b.form).toBe('marker');
      expect(b.chip?.width ?? 0).toBeCloseTo(18, 0);
      if (c.withAgent) {
        await expect(stateChip(plain)).toBeVisible();
        expect((await headerBoxes(plain)).agent?.width ?? 0).toBeGreaterThan(0);
        // About 270px has room for the marker and an idle chip, so the chip is drawn.
        if (c.about === 270) expect(b.agent?.width ?? 0).toBeGreaterThan(0);
      }
      // The marker is the chip: its name and its title are the whole text, which it still holds.
      await expect(n.chip).toHaveAccessibleName(`${long} gone`);
      await expect(n.chip).toHaveAttribute('title', `${long} gone`);
      await expect(n.chip).toHaveText(`${long} gone`);
      await expect(n.chip).toHaveAttribute('aria-haspopup', 'dialog');
      await openNotice(noticed);
      const pop = (await n.pop.boundingBox())!;
      const view = page.viewportSize()!;
      expect(pop.x).toBeGreaterThanOrEqual(0);
      expect(pop.y).toBeGreaterThanOrEqual(0);
      expect(pop.x + pop.width).toBeLessThanOrEqual(view.width);
      expect(pop.y + pop.height).toBeLessThanOrEqual(view.height);
      await expect(n.text).toContainText(long);
      await page.keyboard.press('Escape');
      await expect(n.pop).toBeHidden();
      await expect(n.chip).toHaveAttribute('aria-expanded', 'false');

      if (agents && c.about === 270) {
        // The chip changes in place, by the box's own marker, with no resize in between: blocked
        // with its cause does not fit beside the marker, so the header gives the cause up and keeps
        // the state; back to idle, it lays out as before. Blocked is only ever this case's own marker, and the idle after
        // it, on a read made after the blocked one, is the second ready marker's, seen.
        writePaneMarker(configured, agents.one.pane, 'blocked', now(), 'permission');
        await expectOwnRead(page, boxId, configured, { [agents.one.pane]: 'blocked' });
        for (const p of [plain, noticed]) await expect(stateChip(p)).toHaveText('blocked · permission');
        await settle(page);
        const blocked = await expectFit(noticed, plain);
        console.log(`header with its notice, blocked: ${JSON.stringify(blocked)}`);
        expect(blocked.agent?.width ?? 0).toBeGreaterThan(0);
        expect(blocked.away.split(' ')).toContain('cause');
        for (const p of [plain, noticed]) await expect(p.locator('.pane-chip-cause')).toBeHidden();
        writePaneMarker(configured, agents.one.pane, 'ready', now(), 'stop');
        await expectOwnRead(page, boxId, configured, { [agents.one.pane]: 'idle' });
        for (const p of [plain, noticed]) await expect(stateChip(p)).toHaveText(/^idle$/i);
        await settle(page);
        const back = await expectFit(noticed, plain);
        console.log(`header with its notice, idle again: ${JSON.stringify(back)}`);
        expect(back.agent?.width ?? 0).toBeGreaterThan(0);
        expect(back).toEqual(b);
      }

      const plainWith = await headerBoxes(plain);
      console.log(`header with no notice at ${c.viewport}: ${JSON.stringify(plainWith)}`);
      if (c.viewport === 900 && !c.withAgent) {
        // Wide, the chip is text: there is room for all of it the header can show.
        await page.setViewportSize({ width: 1440, height: 800 });
        await expect.poll(async () => (await headerBoxes(noticed)).form).toBe('text');
        const wide = await expectFit(noticed, plain);
        console.log(`header with its notice at 1440: ${JSON.stringify(wide)}`);
        expect(wide.chip?.width ?? 0).toBeGreaterThan(100);
        await page.setViewportSize({ width: c.viewport, height: 800 });
        await expect.poll(async () => (await headerBoxes(noticed)).form).toBe('marker');
        await page.waitForTimeout(300);
      }
      await openNotice(noticed);
      await n.dismiss.click();
      await expect(noticed.locator('.pane-notice')).toHaveCount(0);
      if (c.withAgent) await expect(stateChip(noticed)).toBeVisible();
      await page.waitForTimeout(300);
      expect(await headerBoxes(plain)).toEqual(plainWith);
      expect(await headerBoxes(noticed)).toEqual(plainWith);
      // One fit for both headers: a resize now lays this one out as the plain pane's.
      await page.setViewportSize({ width: c.viewport + 40, height: 800 });
      await settle(page);
      const wider = await headerBoxes(plain);
      expect(wider.pane).toBeGreaterThan(plainWith.pane);
      expect(await headerBoxes(noticed)).toEqual(wider);
      await page.setViewportSize({ width: c.viewport, height: 800 });
      await settle(page);
      expect(await headerBoxes(noticed)).toEqual(await headerBoxes(plain));
    } finally {
      await dropLayouts(page, ['Narrow']);
      try { onBox(`tmux kill-session -t '=${long}' 2>/dev/null`); } catch { /* gone */ }
      try { onBox(`tmux kill-session -t '=${configured}-2' 2>/dev/null`); } catch { /* none */ }
      if (agents) resetAgentPanes(agents, configured);
    }
  });
}

// A notice raised at desktop width, then the window taken to a phone's 390px: the phone layout
// shows the pane alone, with no session picker. Its header keeps the fit's rule there, with an idle
// chip and with a blocked one by the box's own marker: each of the dot, the title and the state
// chip is drawn where it fits, and here all three do beside the notice.
test('a noticed header in the phone layout gives up only what does not fit', async ({ page }) => {
  test.setTimeout(150000);
  const long = 'layout-phone-e2e-00001';
  const agents = buildAgentPanes(configured);
  writePaneMarker(configured, agents.one.pane, 'ready', now(), 'stop');
  onBox(`tmux kill-session -t '=${long}' 2>/dev/null; tmux new-session -d -s '${long}'`);
  await page.setViewportSize({ width: 1280, height: 800 });
  await login(page);
  try {
    const panes = page.locator('.stage-pane');
    await page.locator('.box .name', { hasText: 'localhost' }).click();
    await expect(panes).toHaveCount(1);
    const pane = panes.nth(0);
    await expect(pane.locator('.xterm-rows')).toContainText(/[#$%>]|AGENT_WINDOW_ONE/, { timeout: 15000 });
    await pickSession(pane, long);
    await openManager(page);
    await saveStage(page, 'Phone fit');
    await page.click('.pve-close');
    await page.click('#home');
    await expect(panes).toHaveCount(0);
    onBox(`tmux kill-session -t '=${long}'`);

    await selectLayout(page, 'Phone fit');
    await expect(panes).toHaveCount(1);
    const n = noticeOf(pane);
    await expect(n.chip).toHaveText(`${long} gone`, { timeout: 20000 });
    await expect(currentRow(pane)).toHaveAttribute('data-key', onSession(configured), { timeout: 15000 });
    const stateChip = pane.locator('.pane-header-actions > .pane-chip');
    const boxId = await boxIdOf(page, 'localhost');
    await expectOwnRead(page, boxId, configured, { [agents.one.pane]: 'idle' });
    await expect(stateChip).toHaveText(/^idle$/i);
    await expectFit(pane, null);

    await page.setViewportSize({ width: 390, height: 800 });
    await expect(pane.locator('.session-picker')).toBeHidden();
    await settle(page);
    const idle = await expectFit(pane, null);
    console.log(`phone header with its notice, idle: ${JSON.stringify(idle)}`);
    expect(idle.pane).toBeGreaterThan(380);
    expect(idle.trigger).toBeNull();
    for (const part of [idle.dot, idle.title, idle.agent, idle.chip]) expect(part?.width ?? 0).toBeGreaterThan(0);

    writePaneMarker(configured, agents.one.pane, 'blocked', now(), 'permission');
    await expectOwnRead(page, boxId, configured, { [agents.one.pane]: 'blocked' });
    await expect(stateChip).toHaveText('blocked · permission');
    await settle(page);
    const blocked = await expectFit(pane, null);
    console.log(`phone header with its notice, blocked: ${JSON.stringify(blocked)}`);
    for (const part of [blocked.dot, blocked.title, blocked.agent, blocked.chip]) expect(part?.width ?? 0).toBeGreaterThan(0);
  } finally {
    await page.setViewportSize({ width: 1280, height: 800 });
    await dropLayouts(page, ['Phone fit']);
    try { onBox(`tmux kill-session -t '=${long}' 2>/dev/null`); } catch { /* gone */ }
    resetAgentPanes(agents, configured);
  }
});

// After a key's create the pane is judged again, so the next missing thing is the next notice:
// one press each for the session, its window and the window's splits.
test('a pane missing its session, its window and its splits takes three presses, one thing each', async ({ page }) => {
  test.setTimeout(150000);
  const session = 'layoutall2e';
  sessionWithWindowOne(session, 2);
  const toasts = await recordToasts(page);
  const creates = createsOf(page);
  await login(page);
  try {
    const { pane, stored, stamp } = await saveOn(page, session, 'All three');
    expect(stored).toMatchObject({ session, window: { index: 1 }, splits: { panes: 2 } });
    await page.click('#home');
    await expect(page.locator('.stage-pane')).toHaveCount(0);
    onBox(`tmux kill-session -t '=${session}'`);

    await selectLayout(page, 'All three');
    const n = noticeOf(pane);
    await expect(n.chip).toHaveText(`${session} gone`, { timeout: 20000 });
    await openNotice(pane);
    await expect(n.key).toHaveText(`Create ${session}`);
    await n.key.click();
    // The session made by the key has one window, 0: the pane is on it, and the next notice is
    // window 1's.
    await expect(n.chip).toHaveText('window 1 gone', { timeout: 20000 });
    await expect(currentRow(pane)).toHaveAttribute('data-key', onSession(session), { timeout: 15000 });
    expect(windowsOf(session)).toEqual(['0']);
    await openNotice(pane);
    await expect(n.key).toHaveText('New window');
    await n.key.click();
    await expect(n.chip).toHaveText('1 of 2 panes', { timeout: 20000 });
    expect(windowsOf(session)).toEqual(['0', '1']);
    expect(frontOf(session)).toBe('1');
    await openNotice(pane);
    await expect(n.key).toHaveText('Restore splits');
    await n.key.click();
    await expect.poll(() => panesIn(session, 1), { timeout: 20000 }).toBe(2);
    await expect(n.chip).toHaveCount(0, { timeout: 20000 });
    expect(creates).toEqual([
      { slot: 'p1', body: { what: 'session', stamp } },
      { slot: 'p1', body: { what: 'window', stamp } },
      { slot: 'p1', body: { what: 'splits', stamp } },
    ]);
    expect(await toasts()).toEqual([]);
  } finally {
    await dropLayouts(page, ['All three']);
    try { onBox(`tmux kill-session -t '=${session}' 2>/dev/null`); } catch { /* gone */ }
  }
});
