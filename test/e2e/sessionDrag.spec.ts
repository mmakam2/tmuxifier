import { test, expect, type Locator, type Page } from '@playwright/test';
import { onBox } from './agentPaneBox';

// A sidebar pane row dragged onto the stage opens ITS session where it is
// dropped and puts its window in front (main.ts dropSession over the pure
// sessionDrag.ts). Before this the rows were plain buttons: only the box's own
// row started a drag, and that docks the box's default session (or, for a
// docked box, whichever session the duplicate rule picks).
//
// The box is the isolated sshd fixture; all three seeded boxes are aliases of
// it, so every box lists the same panes and the rows are scoped to one box's
// group. The second session is not one the terminal owns (its name is not
// `<configured>-N`), so /term attaches it by exact target and never creates it:
// a pane left on it after the cleanup's kill cannot bring it back.
//
// Native HTML5 drag, as in split.spec.ts: down on the row, two moves so the
// browser promotes the gesture to a drag, then the drop over a zone.

const session = process.env.E2E_BOX_SESSION!;
const session2 = `${session}-sd`;

async function login(page: Page) {
  await page.goto('/');
  await page.fill('#pw', 'e2e');
  await page.click('button:has-text("Unlock")');
  await expect(page.locator('.box .name', { hasText: 'localhost' })).toBeVisible({ timeout: 10000 });
}

// Reload until `check` passes: the boot poll reads the server's current cache,
// which the 2 s server poll keeps fresh (the client's own poll is 30 s).
async function reloadUntil(page: Page, check: () => Promise<void>, timeout = 30000) {
  await expect(async () => {
    await page.reload();
    await expect(page.locator('.box .name', { hasText: 'localhost' })).toBeVisible({ timeout: 10000 });
    await check();
  }).toPass({ timeout });
}

// Two windows, each printing a line that names it: `one` in front, `two` behind.
function buildSecondSession(): { one: string; two: string } {
  const win = (tag: string) => `bash -c 'echo ${tag}; exec sleep 600'`;
  onBox(`tmux kill-session -t '=${session2}' 2>/dev/null; tmux new-session -d -s '${session2}' -n one ${win('SD_WINDOW_ONE')}`);
  const one = onBox(`tmux display-message -p -t '=${session2}:' '#{pane_id}'`).trim();
  const two = onBox(`tmux new-window -d -P -F '#{pane_id}' -t '=${session2}:' -n two ${win('SD_WINDOW_TWO')}`).trim();
  expect(one).toMatch(/^%\d+$/);
  expect(two).toMatch(/^%\d+$/);
  return { one, two };
}

// `<configured>-2` too: no step here makes it, but a gesture gone wrong (a box
// row dragged in place of a session row) would, and the next spec's picker
// would list it.
function killSecondSession() {
  try { onBox(`tmux kill-session -t '=${session2}' 2>/dev/null; tmux kill-session -t '=${session}-2' 2>/dev/null; true`); } catch { /* gone */ }
}

async function boxIdOf(page: Page, label: RegExp): Promise<string> {
  const row = page.locator('.box', { has: page.locator('.name', { hasText: label }) }).first();
  return (await row.getAttribute('data-id'))!;
}

const paneRow = (page: Page, boxId: string, pane: string): Locator =>
  page.locator(`li.box-agents[data-agents-for="${boxId}"] button.box-agent[data-pane="${pane}"]`);

// The session a stage pane is on: its picker's current row is `w:<session>:@id`,
// or `s:<session>` before the windows are listed.
const onSession = (name: string) => new RegExp(`^[ws]:${name}(:|$)`);
const currentRow = (pane: Locator) => pane.locator('.session-picker .session-picker-row.current');

// The sidebar is rebuilt by health reads, and rows that arrive above this one
// (the box's own session, once its first pane has created it; another box's
// rows) shift it. Chrome picks a drag's source when the pointer has MOVED, by
// what is then under the point that was pressed: a shift between the press and
// the first move starts the drag on whatever slid in there, the box's own row
// for one, whose drop duplicates the box. (Measured: with the list pushed down
// between the two, `dragstart` fires on `li.box`.) So the gesture is only
// carried to the stage once `dragstart` has fired on the row itself; any other
// start is let go over the sidebar, which takes no drop, and made again.
async function dragOnto(page: Page, src: Locator, to: { x: number; y: number }, zone: Locator) {
  await expect(async () => {
    await src.scrollIntoViewIfNeeded();
    const b = (await src.boundingBox())!;
    const at = { x: b.x + b.width / 2, y: b.y + b.height / 2 };
    await src.evaluate((el) => {
      const w = window as unknown as { dragFrom?: boolean };
      delete w.dragFrom;
      document.addEventListener('dragstart', (e) => { w.dragFrom = e.target === el; }, { capture: true, once: true });
    });
    await page.mouse.move(at.x, at.y);
    await page.mouse.down();
    await page.mouse.move(at.x + 12, at.y, { steps: 4 });
    const from = await page.evaluate(() => (window as unknown as { dragFrom?: boolean }).dragFrom);
    if (from !== true) {
      // Not a click either: the release is away from where the press was.
      await page.mouse.move(at.x, 2);
      await page.mouse.up();
    }
    expect(from, 'the drag started on the row').toBe(true);
  }).toPass({ timeout: 20000 });
  await page.mouse.move(to.x, to.y, { steps: 10 });
  await expect(zone).toBeVisible();
  await page.mouse.up();
}

test('a session row dropped on a stage edge docks a pane on that session; a session already on the stage is moved, never opened twice', async ({ page }) => {
  test.setTimeout(150000);
  const terms: string[] = [];
  page.on('websocket', (ws) => { if (/\/term\?/.test(ws.url())) terms.push(ws.url()); });
  try {
    const panes = buildSecondSession();
    await login(page);
    const boxId = await boxIdOf(page, /^localhost$/);
    await reloadUntil(page, async () => { await expect(paneRow(page, boxId, panes.two)).toBeVisible({ timeout: 5000 }); });

    // The box on its own session first: the drop must add a pane beside it,
    // not re-point this one.
    await page.locator('.box .name', { hasText: /^localhost$/ }).click();
    await expect(page.locator('.stage-pane')).toHaveCount(1);
    const first = page.locator('.stage-pane').first();
    await expect(currentRow(first)).toHaveAttribute('data-key', onSession(session), { timeout: 15000 });
    const firstId = (await first.getAttribute('data-pane-id'))!;
    await expect.poll(() => terms.length).toBe(1);

    // ── 1. The row of the window BEHIND, onto the stage's right edge.
    const stage = (await page.locator('#stage').boundingBox())!;
    await dragOnto(page, paneRow(page, boxId, panes.two),
      { x: stage.x + stage.width - 30, y: stage.y + stage.height / 2 }, page.locator('.drop-zone-right'));

    await expect(page.locator('.stage-pane')).toHaveCount(2);
    const added = page.locator('.stage-pane').nth(1);
    const addedId = (await added.getAttribute('data-pane-id'))!;
    expect(addedId).not.toBe(firstId);
    await expect(currentRow(added)).toHaveAttribute('data-key', onSession(session2), { timeout: 15000 });
    // Its window came to the front: the drop is the row's jump, not only a dock.
    await expect(added.locator('.xterm-rows')).toContainText('SD_WINDOW_TWO', { timeout: 15000 });
    // The pane that was there is untouched.
    await expect(page.locator('.stage-pane').first()).toHaveAttribute('data-pane-id', firstId);
    await expect(currentRow(page.locator('.stage-pane').first())).toHaveAttribute('data-key', onSession(session));
    // Born on the session: one attach for the new pane, straight to it.
    await expect.poll(() => terms.length).toBe(2);
    expect(new URL(terms[1]).searchParams.get('session')).toBe(session2);
    // No drag state left behind for the next gesture.
    await expect(page.locator('.drop-zone')).toHaveCount(0);
    await expect(page.locator('#stage')).not.toHaveClass(/dragging/);

    // ── 2. The session's OTHER window, onto the left edge: the session is
    // already on the stage, so its pane moves there (two panes on one session
    // would only mirror each other) and that window comes to the front.
    await dragOnto(page, paneRow(page, boxId, panes.one),
      { x: stage.x + 30, y: stage.y + stage.height / 2 }, page.locator('.drop-zone-left'));

    await expect(page.locator('.stage-pane')).toHaveCount(2);
    await expect(page.locator('.stage-pane').first()).toHaveAttribute('data-pane-id', addedId);
    await expect(page.locator('.stage-pane').nth(1)).toHaveAttribute('data-pane-id', firstId);
    await expect(page.locator('.stage-pane').first().locator('.xterm-rows')).toContainText('SD_WINDOW_ONE', { timeout: 15000 });

    // ── 3. A row dropped on the pane that already shows its session: nothing
    // moves on the stage, and the row's window still comes to the front.
    const shown = page.locator('.stage-pane').first();
    const shownRect = (await shown.boundingBox())!;
    await dragOnto(page, paneRow(page, boxId, panes.two),
      { x: shownRect.x + shownRect.width / 2, y: shownRect.y + shownRect.height / 2 },
      page.locator(`.drop-zone-replace[data-pane-id="${addedId}"]`));

    await expect(shown.locator('.xterm-rows')).toContainText('SD_WINDOW_TWO', { timeout: 15000 });
    await expect(page.locator('.stage-pane')).toHaveCount(2);
    await expect(page.locator('.stage-pane').first()).toHaveAttribute('data-pane-id', addedId);
    await expect(page.locator('.stage-pane').nth(1)).toHaveAttribute('data-pane-id', firstId);
    // Neither the move nor that drop reattached anything.
    await page.waitForTimeout(1500);
    expect(terms).toHaveLength(2);
  } finally {
    killSecondSession();
  }
});

test('a session row dropped on the middle of a pane: a pane of its own box is pointed at the session, another box\'s is replaced', async ({ page }) => {
  test.setTimeout(150000);
  try {
    const panes = buildSecondSession();
    await login(page);
    const boxId = await boxIdOf(page, /^localhost$/);
    await reloadUntil(page, async () => { await expect(paneRow(page, boxId, panes.two)).toBeVisible({ timeout: 5000 }); });

    await page.locator('.box .name', { hasText: /^localhost$/ }).click();
    await page.getByRole('button', { name: 'Dock beside current terminal — db-primary' }).click();
    await expect(page.locator('.stage-pane')).toHaveCount(2);
    const own = page.locator('.stage-pane').first();
    const other = page.locator('.stage-pane').nth(1);
    await expect(own.locator('.pane-title')).toHaveText(/localhost/i);
    await expect(other.locator('.pane-title')).toHaveText(/db-primary/i);
    await expect(currentRow(own)).toHaveAttribute('data-key', onSession(session), { timeout: 15000 });
    const ownId = (await own.getAttribute('data-pane-id'))!;

    // ── 1. Onto the middle of the box's own pane: the same pane, now on the session.
    const ownBox = (await own.boundingBox())!;
    await dragOnto(page, paneRow(page, boxId, panes.two),
      { x: ownBox.x + ownBox.width / 2, y: ownBox.y + ownBox.height / 2 }, page.locator(`.drop-zone-replace[data-pane-id="${ownId}"]`));

    await expect(page.locator('.stage-pane')).toHaveCount(2);
    await expect(page.locator('.stage-pane').first()).toHaveAttribute('data-pane-id', ownId);
    await expect(currentRow(own)).toHaveAttribute('data-key', onSession(session2), { timeout: 15000 });
    await expect(own.locator('.xterm-rows')).toContainText('SD_WINDOW_TWO', { timeout: 15000 });
    await expect(other.locator('.pane-title')).toHaveText(/db-primary/i);

    // ── 2. A row of ANOTHER box onto the middle of that pane: the pane there is
    // replaced by a pane of the row's box on the row's session. The same window
    // again: every fixture box is one tmux server, and this box's sample may
    // still be the one from before step 1 moved that server's window, so a row
    // of the other window could read as already in front and send no select.
    const otherBoxId = await boxIdOf(page, /^untagged-worker$/);
    const otherId = (await other.getAttribute('data-pane-id'))!;
    const otherRect = (await other.boundingBox())!;
    await dragOnto(page, paneRow(page, otherBoxId, panes.two),
      { x: otherRect.x + otherRect.width / 2, y: otherRect.y + otherRect.height / 2 }, page.locator(`.drop-zone-replace[data-pane-id="${otherId}"]`));

    await expect(page.locator('.stage-pane')).toHaveCount(2);
    const replaced = page.locator('.stage-pane').nth(1);
    await expect(replaced.locator('.pane-title')).toHaveText(/untagged-worker/i);
    await expect(currentRow(replaced)).toHaveAttribute('data-key', onSession(session2), { timeout: 15000 });
    await expect(replaced.locator('.xterm-rows')).toContainText('SD_WINDOW_TWO', { timeout: 15000 });
    await expect(page.locator('.stage-pane').first()).toHaveAttribute('data-pane-id', ownId);
  } finally {
    killSecondSession();
  }
});
