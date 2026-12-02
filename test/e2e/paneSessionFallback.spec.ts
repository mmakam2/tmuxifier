import { test, expect } from '@playwright/test';

// A pane on a session the terminal does not own (a worker's, or one the
// operator made) and what happens when that session ends.
//
// Attaching used to be `new-session -A` for every name, so a pane whose session
// had ended got it back as a plain shell under the old name: a worker's Claude
// exited and `worker-<project>-<n>` reappeared as bash, for good. And the
// picker listed only the live sessions plus the pane's own, so on a box whose
// own session was not running there was no row leading back to it.
//
// Now the terminal creates only the box's own session (and a duplicate pane's
// `<configured>-N`); any other is attached, never created, and when it is gone
// the pane goes back to the box's own. The picker always offers that one.

async function login(page) {
  await page.goto('/');
  await page.fill('#pw', 'e2e');
  await page.click('button:has-text("Unlock")');
  await expect(page.locator('.box .name', { hasText: 'localhost' })).toBeVisible({ timeout: 10000 });
}

async function promptIn(pane) {
  await expect(pane.locator('.xterm-rows')).toContainText(/[#$%>]/, { timeout: 15000 });
}

async function run(page, pane, command) {
  await pane.click();
  await page.keyboard.type(command);
  await page.keyboard.press('Enter');
}

// The session this pane's terminal is attached to, read off the pane. The
// marker is computed by the shell, so the typed command never matches it.
async function sessionOf(page, pane, timeout = 10000) {
  const tag = `S${Math.floor(Math.random() * 1e6)}`;
  await run(page, pane, `clear; echo ${tag}_$((1+1))_$(tmux display-message -p '#S')_end`);
  const rows = pane.locator('.xterm-rows');
  const re = new RegExp(`${tag}_2_([A-Za-z0-9_-]+)_end`);
  await expect(rows).toContainText(re, { timeout });
  return (await rows.innerText()).match(re)![1];
}

// The same, for a pane whose terminal is being rebuilt right now: keys typed
// before its connection is open go nowhere, so the question is asked again
// until an answer comes back.
async function landsOn(page, pane, session) {
  await expect(async () => {
    expect(await sessionOf(page, pane, 3000)).toBe(session);
  }).toPass({ timeout: 40000 });
}

// Open the pane's picker on a list probed after `hover`.
async function openPicker(page, pane) {
  const picker = pane.locator('.session-picker');
  const trigger = picker.locator('.session-picker-trigger');
  // Let an earlier probe's freshness window (3 s) lapse, so this hover probes.
  await page.waitForTimeout(3200);
  const probed = page.waitForRequest(
    (r) => /\/api\/boxes\/[^/]+\/probe$/.test(r.url()) && r.method() === 'POST',
    { timeout: 10000 },
  );
  await trigger.hover();
  await probed;
  await trigger.click();
  return picker;
}

async function pick(picker, name) {
  const row = picker.locator('.session-picker-row', { has: picker.page().locator('.session-picker-pick', { hasText: new RegExp(`^${name}$`) }) });
  await expect(row).toHaveCount(1, { timeout: 10000 });
  await row.locator('.session-picker-pick').click();
}

test('a pane whose session ends goes back to the box\'s own session; the ended one is not recreated', async ({ page }) => {
  await login(page);
  await page.locator('.box .name', { hasText: 'localhost' }).click();
  const pane = page.locator('.stage-pane').first();
  await promptIn(pane);
  const configured = await sessionOf(page, pane);
  const spare = 'fallbacke2e';

  try {
    // A session the terminal does not own, as a worker's is: made on the box,
    // detached, and ended by its own shell exiting.
    await run(page, pane, `tmux new-session -d -s ${spare}`);
    await promptIn(pane);
    await pick(await openPicker(page, pane), spare);
    await expect.poll(() => sessionOf(page, pane), { timeout: 20000 }).toBe(spare);

    // Its shell exits, so the session ends under the pane.
    await run(page, pane, 'exit');

    // The pane says what happened and lands on the box's own session.
    await expect(page.locator('.toast', { hasText: `${spare} has ended` })).toBeVisible({ timeout: 20000 });
    await expect.poll(() => sessionOf(page, pane), { timeout: 20000 }).toBe(configured);

    // And nothing put the ended session back: the old attach did, ~1 s later.
    await page.waitForTimeout(2500);
    await run(page, pane, `clear; echo GONE_$((1+1))_$(tmux has-session -t '=${spare}' 2>/dev/null; echo $?)_end`);
    await expect(pane.locator('.xterm-rows')).toContainText('GONE_2_1_end', { timeout: 10000 });

    // The picker no longer offers it, and still names this pane's session.
    const picker = await openPicker(page, pane);
    await expect(picker.locator('.session-picker-pick', { hasText: new RegExp(`^${spare}$`) })).toHaveCount(0, { timeout: 10000 });
    await expect(picker.locator('.session-picker-pick', { hasText: new RegExp(`^${configured}$`) })).toHaveCount(1);
    await page.keyboard.press('Escape');
  } finally {
    await run(page, pane, `tmux kill-session -t '=${spare}' 2>/dev/null`).catch(() => {});
  }
});

test('the picker offers the box\'s own session when it is not running, and picking it brings the pane back', async ({ page }) => {
  await login(page);
  await page.locator('.box .name', { hasText: 'localhost' }).click();
  const pane = page.locator('.stage-pane').first();
  await promptIn(pane);
  const configured = await sessionOf(page, pane);
  const spare = 'backhomee2e';

  try {
    await run(page, pane, `tmux new-session -d -s ${spare}`);
    await promptIn(pane);
    await pick(await openPicker(page, pane), spare);
    await expect.poll(() => sessionOf(page, pane), { timeout: 20000 }).toBe(spare);

    // The box's own session ends while the pane is elsewhere: the screenshot
    // in the bug report, a box with only workers' sessions on it.
    await run(page, pane, `tmux kill-session -t '=${configured}'`);
    await promptIn(pane);

    // It is still offered, and picking it attaches (creating it afresh).
    await pick(await openPicker(page, pane), configured);
    await expect.poll(() => sessionOf(page, pane), { timeout: 20000 }).toBe(configured);

    // The session the pane left is untouched: leaving is not ending.
    await run(page, pane, `clear; echo KEPT_$((1+1))_$(tmux has-session -t '=${spare}' 2>/dev/null; echo $?)_end`);
    await expect(pane.locator('.xterm-rows')).toContainText('KEPT_2_0_end', { timeout: 10000 });
  } finally {
    await run(page, pane, `tmux kill-session -t '=${spare}' 2>/dev/null`).catch(() => {});
  }
});

// The pane's own Reconnect (↻, two clicks: arm, then confirm).
async function reconnect(pane) {
  const cap = pane.locator('.pane-refresh');
  await cap.click();
  await expect(cap).toHaveClass(/armed/);
  await cap.click();
  await expect(cap).not.toHaveClass(/armed/);
}

test('Reconnect on a pane that shows another session kills it and puts the pane on the box\'s own', async ({ page }) => {
  await login(page);
  await page.locator('.box .name', { hasText: 'localhost' }).click();
  const pane = page.locator('.stage-pane').first();
  await promptIn(pane);
  const configured = await sessionOf(page, pane);
  const spare = 'reconnecte2e';

  try {
    await run(page, pane, `tmux new-session -d -s ${spare}`);
    await promptIn(pane);
    await pick(await openPicker(page, pane), spare);
    await expect.poll(() => sessionOf(page, pane), { timeout: 20000 }).toBe(spare);

    // The key says where it leads before it is pressed.
    await expect(pane.locator('.pane-refresh')).toHaveAttribute('title', `Reconnect: kills ${spare} and puts this pane on ${configured}`);
    await reconnect(pane);

    // Straight to the box's own session: the pane was sent there, so nothing
    // reports the killed session as one that "has ended".
    await landsOn(page, pane, configured);
    await expect(page.locator('.toast', { hasText: 'has ended' })).toHaveCount(0);
    await expect(pane.locator('.pane-refresh')).toHaveAttribute('title', /starts a fresh one/);

    // Killed, and not put back under its old name.
    await page.waitForTimeout(2500);
    await run(page, pane, `clear; echo GONE_$((1+1))_$(tmux has-session -t '=${spare}' 2>/dev/null; echo $?)_end`);
    await expect(pane.locator('.xterm-rows')).toContainText('GONE_2_1_end', { timeout: 10000 });
    const picker = await openPicker(page, pane);
    await expect(picker.locator('.session-picker-pick', { hasText: new RegExp(`^${spare}$`) })).toHaveCount(0, { timeout: 10000 });
    await page.keyboard.press('Escape');
  } finally {
    await run(page, pane, `tmux kill-session -t '=${spare}' 2>/dev/null`).catch(() => {});
  }
});

test('Reconnect on a duplicate pane beside the box\'s own session gives it a fresh session of its own name', async ({ page }) => {
  await login(page);
  await page.locator('.box .name', { hasText: 'localhost' }).click();
  const first = page.locator('.stage-pane').first();
  await promptIn(first);
  const configured = await sessionOf(page, first);

  const row = page.locator('.box', { has: page.locator('.name', { hasText: 'localhost' }) });
  await row.locator('.dock').click();
  await expect(page.locator('.stage-pane')).toHaveCount(2, { timeout: 10000 });
  const second = page.locator('.stage-pane').nth(1);
  await promptIn(second);
  const windowsOf = async () => {
    const tag = `W${Math.floor(Math.random() * 1e6)}`;
    await run(page, second, `clear; echo ${tag}_$((1+1))_$(tmux list-windows | wc -l | tr -d ' ')_end`);
    const re = new RegExp(`${tag}_2_(\\d+)_end`);
    await expect(second.locator('.xterm-rows')).toContainText(re, { timeout: 10000 });
    return Number((await second.locator('.xterm-rows').innerText()).match(re)![1]);
  };
  let own = `${configured}-2`;

  try {
    own = await sessionOf(page, second);
    expect(own).toBe(`${configured}-2`);
    // Something to lose, so a fresh session can be told from the old one.
    await run(page, second, 'tmux new-window -d');
    await expect.poll(windowsOf, { timeout: 15000 }).toBe(2);

    await reconnect(second);

    // Its own name again, not a second view of the first pane's session, and
    // the old session's extra window is gone with it.
    await landsOn(page, second, own);
    await expect.poll(windowsOf, { timeout: 15000 }).toBe(1);
    expect(await sessionOf(page, first)).toBe(configured);
  } finally {
    // As duplicatePanes.spec.ts: undock, kill by exact name from the other
    // pane, and again once the parked terminal's reconnect has had its turn.
    await second.locator('.pane-undock').click().catch(() => {});
    await run(page, first, `tmux kill-session -t '=${own}' 2>/dev/null`).catch(() => {});
    await page.waitForTimeout(1200).catch(() => {});
    await run(page, first, `tmux kill-session -t '=${own}' 2>/dev/null`).catch(() => {});
  }
});
