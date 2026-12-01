import { test, expect, type Page } from '@playwright/test';
import { buildAgentPanes, now, onBox, resetAgentPanes, writePaneMarker, type AgentPaneLayout } from './agentPaneBox';

// Phone mode end to end: the drawer shell, the single-pane stage with its
// top-bar switcher, and the touch key bar reaching the pty. Runs under the
// Pixel 5 device profile (see playwright.config.ts) — 393px wide, touch on,
// which is what makes both the `max-width: 720px` and the `pointer: coarse`
// halves of the phone CSS match. Geometry for the key bar itself lives in
// touchBar.spec.ts, which runs in this same project.

async function login(page: Page) {
  await page.goto('/');
  await page.fill('#pw', 'e2e');
  await page.click('button:has-text("Unlock")');
  // The phone bar is the phone-mode tell: it exists in the DOM at every width
  // but only displays under the breakpoint.
  await expect(page.locator('#phone-menu')).toBeVisible({ timeout: 10000 });
}

// Idempotent: the open drawer is fixed and opaque and covers the ☰ that opened
// it, so a second tap is swallowed by the drawer rather than toggling it shut.
async function openDrawer(page: Page) {
  const layout = page.locator('.layout');
  if (!(await layout.evaluate((el) => el.classList.contains('drawer-open')))) await page.click('#phone-menu');
  await expect(layout).toHaveClass(/drawer-open/);
}

const cap = (page: Page, id: string) => page.locator(`#touch-keys button[aria-label="${id}"]`);

async function openLocalhost(page: Page) {
  await openDrawer(page);
  await page.locator('.box .name', { hasText: 'localhost' }).click();
  await expect(page.locator('.layout')).not.toHaveClass(/drawer-open/);
  const pane = page.locator('.stage-pane');
  await expect(pane).toHaveCount(1);
  await expect(pane.locator('.xterm-rows')).toContainText(/[#$%>]/, { timeout: 15000 });
  // Every seeded box attaches the SAME tmux session (global-setup gives all
  // three the fixture's session name), and tmux sizes a window to its most
  // recent client — so a ~40-column phone attach re-wraps whatever the last
  // desktop client left on the input line. Clearing it means the assertions
  // below read a line this test wrote, not a rewrapped remnant of another one.
  await page.keyboard.press('Control+U');
  return pane;
}

test('drawer opens, box opens one full pane, drawer closes on pick', async ({ page }) => {
  await login(page);
  await expect(page.locator('.phone-bar')).toBeVisible();
  // The rows have to EXIST before their invisibility means anything: toBeHidden()
  // is satisfied by a locator matching nothing, and login() only waits for
  // #phone-menu, so the box list may still be a fetch away. Without this gate the
  // assertion below passes on an empty drawer — including one that never renders.
  await expect(page.locator('.box')).toHaveCount(3);
  // Closed, the drawer is off-canvas and out of the tab order — the box list is
  // unreachable until the ☰ opens it.
  await expect(page.locator('.box .name', { hasText: 'localhost' })).toBeHidden();
  await openDrawer(page);
  await openLocalhost(page);
});

test('host shell: a tap anywhere on its row opens it AND closes the drawer', async ({ page }) => {
  await login(page);
  await expect(page.locator('.box')).toHaveCount(3);
  await openDrawer(page);
  // The dot is a plain span — reaching it means the ROW is the control, both
  // for opening (main.ts) and for the drawer's close-on-activation list.
  await page.locator('.local-shell .local-dot').click();
  await expect(page.locator('.local-shell')).toHaveClass(/active/);
  await expect(page.locator('.layout')).not.toHaveClass(/drawer-open/);
});

test('a desktop split renders as ONE pane; switcher swaps without reconnecting', async ({ page }) => {
  await login(page);

  // Box ids are minted at import, so the layout has to be seeded from the ids
  // the running server actually holds. page.request rides the page's own cookie
  // jar, so this is an authenticated read.
  const boxes = await (await page.request.get('/api/boxes')).json();
  const idOf = (label: string) => {
    const b = boxes.find((x: { label: string }) => x.label === label);
    expect(b, `seeded box ${label} missing`).toBeTruthy();
    return b.id as string;
  };
  const [first, second] = [idOf('localhost'), idOf('db-primary')];

  // The shape serialize() writes (stageLayout.ts): { v, root, focusedId }, with
  // a split node of { orientation, children, ratios }. Written before the
  // reload because renderDashboard reads the key once, up front, and every
  // repaint after that writes it back.
  //
  // Seeded as v2 on purpose — it is also the restore MIGRATION under test. A v2
  // leaf is a bare box id and restore() rewrites it to the instance id `<box>#1`
  // (single-instance history), which is what the pane ids below are. Every one
  // of those assertions is an EXACT match, never a prefix: `[data-pane-id="X#1"]`
  // does not match `X#1#1`, so a double migration fails here rather than passing
  // on a substring.
  await page.evaluate(([a, b]) => {
    localStorage.setItem('tmuxifier.stageLayout', JSON.stringify({
      v: 2,
      root: { orientation: 'row', children: [a, b], ratios: [0.5, 0.5] },
      focusedId: a,
    }));
  }, [first, second]);

  // Every /term socket this page opens from here on. A switch that reconnected
  // would show up as an extra one; parking the pane instead of tearing it down
  // is the whole point.
  const sockets: string[] = [];
  page.on('websocket', (ws) => { if (ws.url().includes('/term')) sockets.push(ws.url()); });

  await page.reload();
  await expect(page.locator('.stage-pane')).toHaveCount(1);
  // WHICH pane, not just how many. Every seeded box attaches the same tmux
  // session, so screen content cannot tell the two apart — the pane's own id
  // and the socket's `box=` parameter are the only exact signals available, and
  // without them this test would pass on a switcher that rendered the same box
  // twice.
  await expect(page.locator(`.stage-pane[data-pane-id="${first}#1"]`)).toHaveCount(1);
  await expect(page.locator('.stage-pane .xterm-rows')).toContainText(/[#$%>]/, { timeout: 15000 });
  // The two-pane split survives in the model — only ONE pane is rendered, and
  // only that pane connects.
  expect(sockets).toHaveLength(1);
  expect(new URL(sockets[0]).searchParams.get('box')).toBe(first);

  const sw = page.locator('#phone-switch');
  await expect(sw).toBeEnabled();
  await expect(sw).toHaveValue(`${first}#1`);
  await expect(sw.locator('option')).toHaveCount(2);

  await sw.selectOption({ index: 1 });
  await expect(page.locator('.stage-pane')).toHaveCount(1);
  await expect(page.locator(`.stage-pane[data-pane-id="${second}#1"]`)).toHaveCount(1);
  await expect(page.locator('.stage-pane .xterm-rows')).toContainText(/[#$%>]/, { timeout: 15000 });
  expect(sockets, 'switching to the second pane connects it once').toHaveLength(2);
  expect(new URL(sockets[1]).searchParams.get('box')).toBe(second);

  await sw.selectOption(`${first}#1`);
  // Back on the first pane with no new socket: it was parked, still attached.
  await expect(page.locator('.stage-pane')).toHaveCount(1);
  await expect(page.locator(`.stage-pane[data-pane-id="${first}#1"]`)).toHaveCount(1);
  await expect(page.locator('.stage-pane .xterm-rows')).toContainText(/[#$%>]/, { timeout: 5000 });
  expect(sockets, 'switching back must reuse the parked terminal').toHaveLength(2);
});

test('key bar: esc reaches the pty without stealing focus', async ({ page }) => {
  await login(page);
  const pane = await openLocalhost(page);
  // The bar's whole reason for using pointerdown + preventDefault is that a
  // normal click would move focus off xterm's hidden textarea and dismiss the
  // soft keyboard on every key press. Asserted directly, because the keyboard
  // steps below only detect a steal indirectly.
  const focusInPane = () => page.evaluate(() => !!document.activeElement?.closest('.stage-pane'));

  try {
    // cat -v renders control bytes visibly, so a tap on the bar's esc key is
    // observable as ^[ rather than as an invisible byte we have to take on faith.
    await page.keyboard.type('cat -v');
    await page.keyboard.press('Enter');
    // tap(), not dispatchEvent('pointerdown'): a synthetic dispatch has no
    // default action to prevent, so preventDefault() could be deleted (or the
    // handlers moved to 'click') without failing anything. A real tap runs the
    // browser's own touch → pointerdown → mousedown → focus sequence, which is
    // the thing the handler exists to interrupt.
    await cap(page, 'esc').tap();
    await expect.poll(focusInPane, { message: 'the esc cap stole focus from the terminal' }).toBe(true);
    await page.keyboard.press('Enter');
    await expect(pane).toContainText('^[', { timeout: 10000 });
    // (The sticky-ctrl leg lived here until the ctrl cap was dropped for the
    // composer toggle — signal delivery via the bar is still pinned by "the
    // dedicated ^C cap interrupts the foreground process" below.)
  } finally {
    // Never leave `cat -v` holding the shared session's tty on a failure path:
    // every other spec in both projects attaches this same tmux session, and a
    // foreground reader there would swallow their input. A real Ctrl+C, not the
    // bar's sticky one — this has to work even when the bar is what failed.
    await page.keyboard.press('Control+C').catch(() => {});
  }
});

test('a cap fires from the keyboard, not only from a finger', async ({ page }) => {
  await login(page);
  await openLocalhost(page);
  // preventDefault() on pointerdown suppresses the click a POINTER gesture
  // would synthesize — which also left these caps dead to Enter, Space and to
  // any assistive technology that activates a control rather than pointing at
  // it. A keyboard-originated click carries detail 0, which is what the bar
  // discriminates on, so this must fire without double-firing a tap. Driven
  // through the compose cap (the ctrl cap, the old vehicle, was dropped for
  // it): opening moves focus INTO the composer field by design, so only the
  // opening direction is keyboard-drivable here.
  const compose = cap(page, 'compose');
  await compose.focus();
  await page.keyboard.press('Enter');
  await expect(compose, 'Enter on the focused cap must open the composer').toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.composer-field')).toBeVisible();
});

// ('an armed ctrl does not survive a logout' lived here until the ctrl cap was
// dropped: with no cap to arm the modifier, the scenario is unreachable from
// the UI. teardownWorkspace keeps its stickyCtrl.disarm() as defense in depth
// for the day the cap returns — restoring it is one catalog line.)

test('phone chrome is media-query gated: invisible at desktop width', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');
  await page.fill('#pw', 'e2e');
  await page.click('button:has-text("Unlock")');
  // The sidebar is a sidebar again, not a drawer — reachable with no ☰ tap.
  await expect(page.locator('.box .name', { hasText: 'localhost' })).toBeVisible({ timeout: 10000 });
  await expect(page.locator('.phone-bar')).toBeHidden();
  await expect(page.locator('#touch-keys')).toBeHidden();
});

test('touch drag on the terminal scrolls the pty instead of panning the page', async ({ page }) => {
  await login(page);
  const pane = await openLocalhost(page);
  // cat -v echoes control bytes: an upward drag must arrive as down-arrows —
  // the same sequences a desktop wheel produces at scrollback 0 — and the
  // touchmove must be cancelled, because an unconsumed pan at page top is the
  // browser's pull-to-refresh gesture.
  //
  // `clear` first: the seeded session persists across runs and repeats, so an
  // earlier run's arrows would satisfy the assertion before this drag. The
  // marker is printed after the clear, so the drag cannot land before it and
  // have its echo wiped.
  await pane.click();
  await page.keyboard.type("clear; echo DRAG''_READY; cat -v");
  await page.keyboard.press('Enter');
  try {
    await expect(pane).toContainText('DRAG_READY', { timeout: 10000 });
    const cancelled = await page.evaluate(() => {
      const screen = document.querySelector('.stage-pane .xterm-screen') as HTMLElement;
      const rect = screen.getBoundingClientRect();
      const x = rect.x + rect.width / 2;
      const mk = (type: string, y: number) => {
        const touch = new Touch({ identifier: 1, target: screen, clientX: x, clientY: y, pageX: x, pageY: y });
        return new TouchEvent(type, { touches: [touch], changedTouches: [touch], bubbles: true, cancelable: true });
      };
      const startY = rect.y + rect.height / 2;
      screen.dispatchEvent(mk('touchstart', startY));
      const move = mk('touchmove', startY - 60); // finger up = scroll down
      screen.dispatchEvent(move);
      return move.defaultPrevented;
    });
    // A down-arrow in either encoding (#36). xterm sends ESC O B, because tmux
    // keeps every attached terminal in keypad-transmit mode, and tmux
    // re-encodes it as ESC [ B for this pane only when it takes the bytes as
    // typed keys. Input it reads faster than assume-paste-time (1 ms) counts
    // as a paste and goes through raw: a server busy with the viewers earlier
    // specs left attached reads the command and the drag in one go, and cat
    // shows ^[OB. Either way it is the down-arrow; an up-arrow still fails.
    await expect(page.locator('.stage-pane .xterm-rows')).toContainText(/\^\[[[O]B/, { timeout: 10000 });
    expect(cancelled, 'touchmove must be cancelled or the browser pans (pull-to-refresh)').toBe(true);
  } finally {
    // End cat so the shared session is at a prompt for whatever runs next.
    await page.locator('.stage-pane').click();
    await cap(page, 'ctrl-c').tap();
  }
});

test('caret-pan visualViewport scrolls do not yank the page or refit', async ({ page }) => {
  await login(page);
  await openLocalhost(page);
  // While the soft keyboard is open, every caret pan is a visualViewport
  // scroll event with the height unchanged. Acting on those — scrollTo(0,0)
  // plus a refit and a {t:'r'} resize per open terminal — is what made
  // typing lag: the handler must be a no-op unless the height actually moved.
  const scrollToCalls = await page.evaluate(async () => {
    // Prime: the first event after mount is allowed to apply (initial
    // measure) — the caret-pan case is every event AFTER that.
    window.visualViewport!.dispatchEvent(new Event('resize'));
    await new Promise((r) => setTimeout(r, 80));
    let n = 0;
    const orig = window.scrollTo.bind(window);
    (window as unknown as { scrollTo: (...a: number[]) => void }).scrollTo = (...a: number[]) => { n++; orig(...(a as [number, number])); };
    for (let i = 0; i < 3; i++) {
      window.visualViewport!.dispatchEvent(new Event('scroll'));
      await new Promise((r) => setTimeout(r, 80)); // past the 50ms debounce each time
    }
    (window as unknown as { scrollTo: typeof orig }).scrollTo = orig;
    return n;
  });
  expect(scrollToCalls, 'unchanged-height viewport events must be no-ops').toBe(0);
});

test('the dedicated ^C cap interrupts the foreground process', async ({ page }) => {
  await login(page);
  const pane = await openLocalhost(page);
  // The sticky-ctrl path cannot work under a composing soft keyboard (the IME
  // commits words, not characters), which is exactly why this cap exists: it
  // sends ETX itself. cat -v proves delivery — ^C echoes and cat exits.
  await pane.click();
  await page.keyboard.type('cat -v');
  await page.keyboard.press('Enter');
  await cap(page, 'ctrl-c').tap();
  await expect(pane.locator('.xterm-rows')).toContainText('^C', { timeout: 10000 });
  await page.keyboard.type('echo CTRLC_CAP_DONE');
  await page.keyboard.press('Enter');
  // Only a live shell prompt (cat gone) executes the echo.
  await expect(pane).toContainText('CTRLC_CAP_DONE', { timeout: 10000 });
});

test('tap guard: taps are inert to a mouse-tracking app, a long-press clicks', async ({ page }) => {
  await login(page);
  const pane = await openLocalhost(page);
  await pane.click(); // mouse focus, BEFORE tracking turns on — a click then would click the app
  try {
    // Enable mouse tracking (1002) + SGR encoding (1006) in the pane, exactly
    // as a TUI would; tmux mirrors the pane's request out to xterm, so
    // term.modes.mouseTrackingMode goes non-'none'. cat -v then renders any
    // report the shell receives visibly as ^[[<… — the pty-effect signal.
    // `clear` first is load-bearing: the seeded tmux session persists across
    // runs and repeats, and a PREVIOUS run's long-press left its ^[[<…M pair
    // on the visible screen — without the clear, the not.toContainText below
    // reads someone else's evidence.
    await page.keyboard.type("clear; printf '\\033[?1002h\\033[?1006h'; echo TRACKING''_ON; cat -v");
    await page.keyboard.press('Enter');
    await expect(pane).toContainText('TRACKING_ON', { timeout: 10000 });

    const rect = (await pane.boundingBox())!;
    const x = Math.round(rect.x + rect.width / 2);
    const y = Math.round(rect.y + rect.height / 2);

    // A tap must deliver NO mouse report — this is the accidental-selection
    // bug. Give the round trip a beat, then assert the screen stayed clean.
    await page.touchscreen.tap(x, y);
    await page.waitForTimeout(750);
    await expect(pane).not.toContainText('[<');
    // …and the tap still focused the terminal (the guard preventDefaults the
    // browser's own focus path, so it must refocus explicitly).
    expect(await page.evaluate(() => !!document.activeElement?.closest('.stage-pane'))).toBe(true);

    // The positive control that keeps the assertion above honest: the same
    // spot held past HOLD_MS must deliver the SGR press/release pair.
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    await page.waitForTimeout(700); // > HOLD_MS
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await expect(pane).toContainText('[<', { timeout: 10000 });

    // A long-press is an option pick, not a typing intent — it must not deploy
    // the soft keyboard. xterm's own mouse-tracking mousedown handler calls
    // this.focus() on the synthetic press, so the guard restores the
    // pre-gesture focus state: unfocused stays unfocused…
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    await page.waitForTimeout(700);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    expect(await page.evaluate(() => !!document.activeElement?.closest('.stage-pane')),
      'a long-press from unfocused must not focus (= must not open the soft keyboard)').toBe(false);

    // Mid-hold, Android's native long-press fires `contextmenu`, and xterm's
    // own handler responds by focusing the textarea for right-click paste —
    // AFTER the guard's blur, which on a phone re-summons the soft keyboard
    // (the close-then-reopen flap seen on device). During a guarded gesture
    // the event must be swallowed before xterm ever sees it.
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    await page.waitForTimeout(700); // > HOLD_MS — the press has been dispatched
    const midHold = await page.evaluate(([cx, cy]) => {
      const el = document.elementFromPoint(cx, cy)!;
      const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: cx, clientY: cy });
      el.dispatchEvent(ev);
      return { prevented: ev.defaultPrevented, focused: !!document.activeElement?.closest('.stage-pane') };
    }, [x, y] as [number, number]);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    expect(midHold.prevented, 'contextmenu during a guarded hold must be swallowed').toBe(true);
    expect(midHold.focused, 'contextmenu during a guarded hold must not focus the terminal').toBe(false);

    // …and — the Z Fold repro — focused with NO soft keyboard visible must
    // blur: Android's back gesture hides the keyboard without blurring, so a
    // focused textarea proves nothing, and preserving focus in that state
    // made xterm's focus() call re-summon the keyboard on every long-press.
    // Playwright never has a soft keyboard (keyboardOpen is false), so this
    // env IS that state. The keyboard-up keep-focus case is unit-covered by
    // holdKeepsFocus — visualViewport height cannot be faked here.
    await pane.click();
    expect(await page.evaluate(() => !!document.activeElement?.closest('.stage-pane'))).toBe(true);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    await page.waitForTimeout(700);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    expect(await page.evaluate(() => !!document.activeElement?.closest('.stage-pane')),
      'focused with the keyboard hidden must blur, or the click re-summons the keyboard').toBe(false);
  } finally {
    // Never leave cat -v holding the shared session's tty, and never leave
    // mouse tracking on for the next spec: both outlive this page. The blur
    // leg above ends with NOTHING focused — and keyboard events go to the
    // focused element — so refocus the pane first, or this cleanup types
    // into the void and every later spec inherits a wedged, tracking-on tty
    // (that exact cascade failed 12 tests once).
    await pane.click().catch(() => {});
    await page.keyboard.press('Control+C').catch(() => {});
    await page.keyboard.type("printf '\\033[?1002l\\033[?1006l'").catch(() => {});
    await page.keyboard.press('Enter').catch(() => {});
  }
});

test('phone mode gives the pane header no session control', async ({ page }) => {
  await login(page);
  await openLocalhost(page);
  // The header row is the most contested space on a phone, and sessions are
  // managed from the Edit Box modal off the box list instead.
  await expect(page.locator('.stage-pane .session-picker')).toHaveCount(0);
});

test('the agent switcher is off on a phone', async ({ page }) => {
  await login(page);
  await openLocalhost(page);
  // Whether #agent-switcher was EVER attached, read off the mutation records so
  // a mount and unmount within one task still counts.
  await page.evaluate(() => {
    const w = window as unknown as { __swAttached: boolean };
    w.__swAttached = false;
    new MutationObserver((recs) => {
      for (const r of recs) for (const n of r.addedNodes) if ((n as Element).id === 'agent-switcher') w.__swAttached = true;
    }).observe(document.body, { childList: true });
  });
  await page.keyboard.down('Control');
  await page.keyboard.down('Shift');
  await page.keyboard.press('KeyK');
  await page.keyboard.up('Shift');
  await page.keyboard.up('Control');
  expect(await page.evaluate(() => (window as unknown as { __swAttached: boolean }).__swAttached)).toBe(false);
  await expect(page.locator('#agent-switcher')).toHaveCount(0);
});

// The drawer carries the same agent rows as the desktop sidebar (spec
// 2026-11-26 §7.1), and a tap on one jumps to its pane and closes the drawer,
// like a tap on a box row.
test('drawer: agent rows under a box; a tap jumps to the pane and closes the drawer', async ({ page }) => {
  test.setTimeout(120000);
  const session = process.env.E2E_BOX_SESSION!;
  let layout: AgentPaneLayout | null = null;
  const windowPosts: Record<string, unknown>[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && /\/api\/boxes\/[^/]+\/window$/.test(r.url())) windowPosts.push(r.postDataJSON());
  });
  try {
    layout = buildAgentPanes(session);
    const { one, twoA, twoB } = layout;
    writePaneMarker(session, one.pane, 'working', now(), 'prompt');
    writePaneMarker(session, twoA.pane, 'working', now(), 'prompt');
    writePaneMarker(session, twoB.pane, 'blocked', now(), 'question');

    await login(page);
    const boxes = await (await page.request.get('/api/boxes')).json();
    const boxId = boxes.find((b: { label: string }) => b.label === 'localhost').id as string;
    const rows = page.locator(`li.box-agents[data-agents-for="${boxId}"] button.box-agent`);
    // Rows arrive with the health series; a reload re-runs the boot poll.
    await expect(async () => {
      await page.reload();
      await expect(page.locator('#phone-menu')).toBeVisible({ timeout: 10000 });
      await expect(rows).toHaveCount(3, { timeout: 5000 });
    }).toPass({ timeout: 30000 });

    await openDrawer(page);
    await expect(rows.locator('.box-agent-name')).toHaveText([one.name, twoA.name, twoB.name]);
    const target = page.locator(`li.box-agents[data-agents-for="${boxId}"] button.box-agent[data-pane="${twoB.pane}"]`);
    await expect(target).toBeVisible();
    await target.tap();
    await expect(page.locator('.layout')).not.toHaveClass(/drawer-open/);
    const pane = page.locator('.stage-pane');
    await expect(pane).toHaveCount(1);
    await expect.poll(() => windowPosts.length, { timeout: 10000 }).toBe(1);
    expect(windowPosts[0]).toEqual({ session, windowId: twoB.windowId, paneId: twoB.pane });
    await expect(pane.locator('.xterm-rows')).toContainText('AGENT_WINDOW_TWO_B', { timeout: 15000 });
    expect(onBox(`tmux display-message -p -t '=${session}:' '#{window_id} #{pane_id}'`).trim()).toBe(`${twoB.windowId} ${twoB.pane}`);
  } finally {
    resetAgentPanes(layout, session);
  }
});

// Standby on a phone used to open on an empty, disabled <select> (the pane
// switcher with nothing to switch) above a row of terminal keys with no
// terminal to send them to. Neither means anything until a pane is docked.
test('standby shows the nameplate: no empty pane switcher and no key bar until a pane is docked', async ({ page }) => {
  await login(page);
  await expect(page.locator('.box')).toHaveCount(3);
  await expect(page.locator('.stage-pane')).toHaveCount(0);
  await expect(page.locator('.layout')).toHaveClass(/stage-empty/);
  await expect(page.locator('#phone-switch')).toBeHidden();
  await expect(page.locator('#touch-keys')).toBeHidden();
  await expect(page.locator('.phone-title')).toBeVisible();
  await expect(page.locator('.phone-title')).toHaveText('tmuxifier');

  await openLocalhost(page);
  await expect(page.locator('.layout')).not.toHaveClass(/stage-empty/);
  await expect(page.locator('#phone-switch')).toBeVisible();
  await expect(page.locator('#touch-keys')).toBeVisible();
  await expect(page.locator('.phone-title')).toBeHidden();
});

// ↻ kills the box's tmux session and ✕ removes the box. At 20x18px, 3px apart,
// they were one slipped thumb from the Edit key between them. A phone is for
// checking in: the two keys that destroy something are not offered there, and
// what stays is a real touch target.
test('the drawer offers no session-killing or box-removing key, and Edit is thumb-sized', async ({ page }) => {
  await login(page);
  await expect(page.locator('.box')).toHaveCount(3);
  await openDrawer(page);
  await expect(page.locator('.box .name', { hasText: 'localhost' })).toBeVisible();
  // They exist (desktop needs them) and are not displayed.
  await expect(page.locator('.box .refresh')).toHaveCount(3);
  await expect(page.locator('.box .rm')).toHaveCount(3);
  for (const sel of ['.box .refresh', '.box .rm', '.local-shell .local-refresh']) {
    for (const el of await page.locator(sel).all()) await expect(el, sel).toBeHidden();
  }
  for (const sel of ['.box .edit', '.local-shell .local-edit']) {
    const keys = await page.locator(sel).all();
    expect(keys.length, sel).toBeGreaterThan(0);
    for (const key of keys) {
      await expect(key, sel).toBeVisible();
      const r = (await key.boundingBox())!;
      expect(r.width, `${sel} width`).toBeGreaterThanOrEqual(40);
      expect(r.height, `${sel} height`).toBeGreaterThanOrEqual(40);
    }
  }
  // Nothing was pushed out of the drawer to make the room.
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  const name = (await page.locator('.box .name', { hasText: 'localhost' }).boundingBox())!;
  expect(name.width).toBeGreaterThan(60);
});
