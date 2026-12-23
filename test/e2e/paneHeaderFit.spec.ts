import { test, expect, type Page, type Locator } from '@playwright/test';
import { buildAgentPanes, now, onBox, resetAgentPanes, writePaneMarker, type AgentPaneLayout } from './agentPaneBox';

// A pane's header at every width it can be given, in the real app (headerFit.ts, #58): no part is
// drawn over another, squeezed to nothing or wrapped, and the state chip outlasts the rest. The
// header itself is given each width, not the pane, so no terminal is resized by the sweep.

const configured = process.env.E2E_BOX_SESSION!;

async function login(page: Page) {
  await page.goto('/');
  await page.fill('#pw', 'e2e');
  await page.click('button:has-text("Unlock")');
  await expect(page.locator('.box .name', { hasText: 'localhost' })).toBeVisible({ timeout: 10000 });
}

// The fixture has no Proxmox host, so the lifecycle keys are put in with the markup paint() in
// paneLifecycle.ts makes, as teardown.spec.ts does.
async function addLifecycleKeys(pane: Locator, armed = false) {
  await pane.locator('.pane-lifecycle-slot').evaluate((slot, armed) => {
    slot.replaceChildren(...[['shutdown', 'SHUTDOWN', '\uf011'], ['reboot', 'REBOOT', '\uf021'], ['stop', 'STOP', '\uf04d']].map(([action, word, mark]) => {
      const key = document.createElement('button');
      const on = armed && action === 'shutdown';
      key.className = `pane-life pane-life-${action}${on ? ' armed' : ''}`;
      const w = document.createElement('span');
      w.className = 'pane-life-word';
      w.textContent = on ? `${word}?` : word;
      const i = document.createElement('span');
      i.className = 'pane-life-icon';
      i.textContent = mark;
      key.append(w, i);
      return key;
    }));
  }, armed);
}

// Every width from `hi` down to `lo`: what is wrong at it (as words), and which parts are drawn.
// Two frames a width, so what is measured is what the header's own observer did.
function sweep(pane: Locator, hi: number, lo: number, step: number) {
  return pane.locator('.pane-header').evaluate(async (header: HTMLElement, { hi, lo, step }) => {
    const PARTS = {
      dot: '.pane-header-id > .dot', title: '.pane-title', target: '.pane-target', picker: '.session-picker-trigger',
      keys: '.pane-lifecycle-slot', chip: '.pane-header-actions > .pane-chip', voice: '.pane-voice-slot', refresh: '.pane-refresh', undock: '.pane-undock',
    };
    const problems: string[] = [];
    const drawn: Record<number, string[]> = {};
    for (let width = hi; width >= lo; width -= step) {
      header.style.width = `${width}px`;
      await new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())));
      const h = header.getBoundingClientRect();
      const boxes = Object.entries(PARTS).flatMap(([name, sel]) => {
        const el = header.querySelector(sel);
        return el && el.getClientRects().length ? [{ name, b: el.getBoundingClientRect() }] : [];
      }).filter(({ name, b }) => !(name === 'keys' && b.width === 0));
      drawn[width] = boxes.map((x) => x.name);
      for (const { name, b } of boxes) {
        if (b.width < 8.9) problems.push(`${width}: ${name} squeezed to ${b.width.toFixed(1)}`);
        if (b.left < h.left - 0.01 || b.right > h.right + 0.01) problems.push(`${width}: ${name} outside the header`);
        if (name === 'chip' && b.height > 22) problems.push(`${width}: chip wrapped`);
      }
      boxes.forEach((x, i) => boxes.slice(i + 1).forEach((y) => {
        if (x.b.left < y.b.right - 0.01 && y.b.left < x.b.right - 0.01) problems.push(`${width}: ${x.name} on ${y.name}`);
      }));
    }
    header.style.width = '';
    return { problems, drawn };
  }, { hi, lo, step });
}

test('no part of a pane header is covered, squeezed or wrapped at any width, in any theme', async ({ page }) => {
  test.setTimeout(150000);
  let agents: AgentPaneLayout | null = null;
  try {
    agents = buildAgentPanes(configured);
    writePaneMarker(configured, agents.one.pane, 'blocked', now(), 'permission');
    await page.setViewportSize({ width: 1600, height: 800 });
    await login(page);
    const panes = page.locator('.stage-pane');
    await page.locator('.box .name', { hasText: 'localhost' }).click();
    await expect(panes).toHaveCount(1);
    await page.locator('.box', { has: page.locator('.name', { hasText: 'localhost' }) }).locator('.dock').click();
    await expect(panes).toHaveCount(2, { timeout: 10000 });
    const pane = panes.nth(0);
    const chip = pane.locator('.pane-header-actions > .pane-chip');
    await expect(chip).toHaveText('blocked · permission', { timeout: 40000 });

    for (const theme of ['instrument', 'original', 'vercel']) {
      await page.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
      await page.evaluate(() => document.fonts.ready);
      for (const linked of [false, true]) {
        if (linked) await addLifecycleKeys(pane);
        else await pane.locator('.pane-lifecycle-slot').evaluate((s) => s.replaceChildren());
        const { problems, drawn } = await sweep(pane, 640, 200, 4);
        const where = `${theme}${linked ? ', linked' : ''}`;
        expect(problems, where).toEqual([]);
        // The chip that says an agent needs you is there in every pane of 260px or more, and from
        // 394px (the width in the report) so are the dot and the title.
        for (const [width, parts] of Object.entries(drawn)) {
          if (Number(width) >= 260) expect(parts, `${where} at ${width}`).toContain('chip');
          if (Number(width) >= 392) expect(parts, `${where} at ${width}`).toEqual(expect.arrayContaining(['dot', 'title', 'picker', 'chip']));
        }
      }
    }
    // What a narrow header shortens is whole in the chip's tooltip.
    await expect(chip).toHaveAttribute('title', 'blocked · permission');
  } finally {
    // The second pane's own session (duplicate panes): left behind, the next spec's picker lists it.
    try { onBox(`tmux kill-session -t '=${configured}-2' 2>/dev/null`); } catch { /* none */ }
    resetAgentPanes(agents, configured);
  }
});

// Arming a key widens it by its word. In a header with no room for that, the rest gives way: the key
// about to take a second click is never the part that leaves.
test('an armed lifecycle key stays while the header around it gives way', async ({ page }) => {
  test.setTimeout(120000);
  let agents: AgentPaneLayout | null = null;
  try {
    agents = buildAgentPanes(configured);
    writePaneMarker(configured, agents.one.pane, 'blocked', now(), 'permission');
    await page.setViewportSize({ width: 1600, height: 800 });
    await login(page);
    const pane = page.locator('.stage-pane').nth(0);
    await page.locator('.box .name', { hasText: 'localhost' }).click();
    await expect(pane.locator('.pane-header-actions > .pane-chip')).toHaveText('blocked · permission', { timeout: 40000 });
    await addLifecycleKeys(pane, true);
    const { problems, drawn } = await sweep(pane, 640, 424, 4);
    expect(problems).toEqual([]);
    for (const [width, parts] of Object.entries(drawn)) expect(parts, `at ${width}`).toContain('keys');
    await pane.locator('.pane-header').evaluate((h: HTMLElement) => { h.style.width = '430px'; });
    await expect(pane.locator('.pane-life.armed .pane-life-word')).toBeVisible();
  } finally {
    resetAgentPanes(agents, configured);
  }
});

// The fit runs in a ResizeObserver, after layout and before the paint, so no frame ever shows a
// header that has been narrowed and not fitted yet. A ResizeObserver made after the header's own is
// called after it, in the same frame: what it reads is what that frame paints.
test('a narrowed header is fitted before its first paint', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 800 });
  await login(page);
  const pane = page.locator('.stage-pane').nth(0);
  await page.locator('.box .name', { hasText: 'localhost' }).click();
  await expect(pane.locator('.xterm-rows')).toContainText(/[#$%>]/, { timeout: 15000 });
  await addLifecycleKeys(pane);
  const seen = await pane.locator('.pane-header').evaluate(async (header: HTMLElement) => {
    const frame = () => new Promise<void>((done) => requestAnimationFrame(() => done()));
    const out: { width: number; words: number }[] = [];
    const painted = new ResizeObserver(() => out.push({
      width: header.offsetWidth,
      words: [...header.querySelectorAll('.pane-life-word')].filter((w) => w.getClientRects().length > 0).length,
    }));
    painted.observe(header);
    await frame(); await frame();
    for (const width of [900, 459, 900, 459]) { header.style.width = `${width}px`; await frame(); await frame(); }
    painted.disconnect();
    return out.slice(1);
  });
  expect(seen).toEqual([{ width: 900, words: 3 }, { width: 459, words: 0 }, { width: 900, words: 3 }, { width: 459, words: 0 }]);
});
