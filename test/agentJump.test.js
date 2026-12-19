import { test, expect } from 'vitest';
import { jumpTargetOf, needsSelect, panePlaces, sidebarAgents, sidebarSeries, createSeenHold, HOLD_MAX_MS } from '../src/web/agentJump.ts';

const entry = (over = {}) => ({
  session: 'main', windowId: '@3', windowIndex: 2, windowName: 'frontend', paneIndex: 1,
  agent: 'claude', state: 'done', ts: 100, visible: false, focused: false, attached: true, ...over,
});

test('jumpTargetOf takes the session and window from the pane entry', () => {
  const agents = { '%12': entry(), '%13': entry({ session: 'other', windowId: '@7', focused: true, visible: true }) };
  expect(jumpTargetOf('b1', agents, '%12')).toEqual({ boxId: 'b1', pane: '%12', session: 'main', windowId: '@3', focused: false });
  expect(jumpTargetOf('b1', agents, '%13')).toEqual({ boxId: 'b1', pane: '%13', session: 'other', windowId: '@7', focused: true });
});

test('jumpTargetOf is null for an unknown pane, an inherited key and no map', () => {
  const agents = { '%12': entry() };
  expect(jumpTargetOf('b1', agents, '%99')).toBeNull();
  expect(jumpTargetOf('b1', agents, 'constructor')).toBeNull();
  expect(jumpTargetOf('b1', agents, 'toString')).toBeNull();
  expect(jumpTargetOf('b1', undefined, '%12')).toBeNull();
  expect(jumpTargetOf('b1', { '%12': null }, '%12')).toBeNull();
});

test('needsSelect is false only for an entry already focused', () => {
  const agents = {
    '%1': entry({ visible: true, focused: true }),
    '%2': entry({ visible: true, focused: false }), // in the window in front, another pane focused
    '%3': entry({ visible: false, focused: false }), // a background window
  };
  expect(needsSelect(jumpTargetOf('b1', agents, '%1'))).toBe(false);
  expect(needsSelect(jumpTargetOf('b1', agents, '%2'))).toBe(true);
  expect(needsSelect(jumpTargetOf('b1', agents, '%3'))).toBe(true);
});

// ── Host Shell rows are its own session's (spec 2026-11-26 §7.1) ─────────────
test('sidebarAgents keeps only the local session on the Host Shell and every entry on a box', () => {
  const agents = { '%1': entry({ session: 'local' }), '%2': entry({ session: 'main' }), '%3': entry({ session: 'local', state: 'blocked' }) };
  expect(Object.keys(sidebarAgents('__local__', agents)).sort()).toEqual(['%1', '%3']);
  expect(sidebarAgents('b1', agents)).toEqual(agents);
  expect(sidebarAgents('__local__', undefined)).toEqual({});
  // An inherited key is never an entry.
  expect(Object.hasOwn(sidebarAgents('__local__', agents), 'constructor')).toBe(false);
});

test('sidebarSeries narrows the Host Shell latest sample, leaves boxes and history alone', () => {
  const older = { t: 1, up: true, agents: { '%9': entry({ session: 'main' }) } };
  const latest = { t: 2, up: true, agents: { '%1': entry({ session: 'local' }), '%2': entry({ session: 'main', state: 'blocked' }) } };
  const box = [{ t: 2, up: true, agents: { '%5': entry({ session: 'main' }) } }];
  const series = { __local__: [older, latest], b1: box };
  const out = sidebarSeries(series);
  expect(out.b1).toBe(box);
  expect(out.__local__.at(-1).agents).toEqual({ '%1': latest.agents['%1'] });
  expect(out.__local__.at(-1).t).toBe(2);
  expect(series.__local__[1].agents['%2']).toBeDefined(); // input untouched
  expect(sidebarSeries({ b1: box })).toEqual({ b1: box });
});

test('sidebarSeries narrows the Host Shell panes that run no agent the same way', () => {
  const shell = (session) => ({ session, windowId: '@0', windowIndex: 0, windowName: 'zsh', paneIndex: 0, cmd: 'zsh', visible: true, focused: true, attached: true });
  const latest = { t: 2, up: true, agents: {}, panes: { '%1': shell('local'), '%2': shell('main') } };
  const out = sidebarSeries({ __local__: [latest] });
  expect(out.__local__[0].panes).toEqual({ '%1': shell('local') });
  expect(Object.keys(latest.panes)).toEqual(['%1', '%2']); // input untouched
  expect(Object.keys(sidebarAgents('__local__', latest.panes))).toEqual(['%1']);
  // A sample with no panes key gains none.
  expect('panes' in sidebarSeries({ __local__: [{ t: 1, up: true, agents: {} }] }).__local__[0]).toBe(false);
});

// ── A sidebar row can be a pane that runs no agent ───────────────────────────
test('panePlaces is every pane of the box, the agent winning a shared id', () => {
  const shell = { session: 'main', windowId: '@4', windowIndex: 1, windowName: 'logs', paneIndex: 0, cmd: 'tail', visible: false, focused: false, attached: true };
  const agents = { '%1': entry({ session: 'main', windowId: '@3', focused: true }) };
  const all = panePlaces(agents, { '%2': shell, '%1': { ...shell, windowId: '@9' }, '%3': null });
  expect(Object.keys(all).sort()).toEqual(['%1', '%2']);
  expect(all['%1'].windowId).toBe('@3');
  expect(Object.getPrototypeOf(all)).toBe(null);
  expect(panePlaces(undefined, undefined)).toEqual({});
  // The jump to a shell pane is found by its own entry, like an agent's.
  expect(jumpTargetOf('b1', all, '%2')).toEqual({ boxId: 'b1', pane: '%2', session: 'main', windowId: '@4', focused: false });
  expect(jumpTargetOf('b1', panePlaces(agents, undefined), '%2')).toBeNull();
});

test('a jump to a pane that runs no agent holds the box until that pane is shown in front', () => {
  const shell = (visible) => ({ session: 'main', windowId: '@4', windowIndex: 1, windowName: 'logs', paneIndex: 0, cmd: 'tail', visible, focused: visible, attached: true });
  const done = entry({ session: 'main', windowId: '@3', state: 'done', visible: true });
  const hold = createSeenHold();
  const jump = hold.begin('b1', '%2');
  hold.settle('b1', jump, true, 0);
  // Fetched after the select, but still the window being left: the done agent
  // there must not be acknowledged on the strength of it.
  hold.applied('b1', hold.fetchStarted(), () => panePlaces({ '%1': done }, { '%2': shell(false) }), 10);
  expect(hold.held('b1')).toBe(true);
  hold.applied('b1', hold.fetchStarted(), () => panePlaces({ '%1': { ...done, visible: false } }, { '%2': shell(true) }), 20);
  expect(hold.held('b1')).toBe(false);
});

// ── A jump holds the box's acknowledgements (spec 2026-11-26 §7.3 step 3) ───
const at = (map) => (id) => map[id];
const shows = (pane, visible) => ({ [pane]: entry({ visible, focused: visible }) });

test('a hold lasts until a series fetched after the select settled shows the pane visible', () => {
  const h = createSeenHold();
  expect(h.held('b1')).toBe(false);
  const before = h.fetchStarted(); // a poll already in flight when the jump starts
  const j = h.begin('b1', '%5');
  expect(h.held('b1')).toBe(true);
  expect(h.held('b2')).toBe(false);
  const during = h.fetchStarted(); // started while the select is outstanding
  h.applied(null, before, at({ b1: shows('%5', true) }), 1000);
  h.applied('b1', during, at({ b1: shows('%5', true) }), 1000);
  expect(h.held('b1')).toBe(true); // the select has not even settled
  h.settle('b1', j, true, 1000);
  h.applied(null, during, at({ b1: shows('%5', true) }), 1000); // started before the settle
  expect(h.held('b1')).toBe(true);
  // Fetched after, but still the old view: the server has not re-read the box.
  h.applied('b1', h.fetchStarted(), at({ b1: shows('%5', false) }), 2000);
  expect(h.held('b1')).toBe(true);
  h.applied('b2', h.fetchStarted(), at({ b2: shows('%5', true) }), 2000); // another box says nothing of b1
  expect(h.held('b1')).toBe(true);
  h.applied('b1', h.fetchStarted(), at({ b1: shows('%5', true) }), 3000);
  expect(h.held('b1')).toBe(false);
});

test('a refused select is covered by the first series fetched after it', () => {
  const h = createSeenHold();
  const j = h.begin('b1', '%5');
  h.settle('b1', j, false, 1000);
  h.applied('b1', h.fetchStarted(), at({ b1: shows('%5', false) }), 1000);
  expect(h.held('b1')).toBe(false);
});

test('a pane gone from the series, or HOLD_MAX_MS after the settle, ends the hold', () => {
  const gone = createSeenHold();
  gone.settle('b1', gone.begin('b1', '%5'), true, 1000);
  gone.applied('b1', gone.fetchStarted(), at({ b1: shows('%6', false) }), 1000);
  expect(gone.held('b1')).toBe(false);

  const stale = createSeenHold();
  stale.settle('b1', stale.begin('b1', '%5'), true, 1000);
  stale.applied('b1', stale.fetchStarted(), at({ b1: shows('%5', false) }), 1000 + HOLD_MAX_MS - 1);
  expect(stale.held('b1')).toBe(true);
  stale.applied('b1', stale.fetchStarted(), at({ b1: shows('%5', false) }), 1000 + HOLD_MAX_MS);
  expect(stale.held('b1')).toBe(false);
});

test('a fleet-wide series releases every box whose jump it covers, and no other', () => {
  const h = createSeenHold();
  const a = h.begin('b1', '%1');
  const b = h.begin('b2', '%2');
  h.settle('b1', a, true, 0);
  h.settle('b2', b, true, 0);
  h.applied(null, h.fetchStarted(), at({ b1: shows('%1', true), b2: shows('%2', false) }), 10);
  expect(h.held('b1')).toBe(false);
  expect(h.held('b2')).toBe(true);
});

test('a second jump to the same box keeps the hold while its select is out, and a later jump\'s cover releases both', () => {
  const h = createSeenHold();
  const first = h.begin('b1', '%1');
  const second = h.begin('b1', '%2');
  h.settle('b1', first, true, 0);
  const both = { b1: { ...shows('%1', true), ...shows('%2', true) } };
  h.applied('b1', h.fetchStarted(), at(both), 10);
  expect(h.held('b1')).toBe(true); // the second select is still out
  h.settle('b1', second, true, 20);
  expect(h.held('b1')).toBe(true);
  h.applied('b1', h.fetchStarted(), at(both), 30);
  expect(h.held('b1')).toBe(false);
});

// Two jumps of one box to different windows: the earlier target is never visible again once the
// later select has moved the window, so it must not hold the box until HOLD_MAX_MS.
test('a later jump supersedes an earlier one: its cover releases every hold of the box', () => {
  const h = createSeenHold();
  const first = h.begin('b1', '%1');
  h.settle('b1', first, true, 0);
  const second = h.begin('b1', '%2');
  h.settle('b1', second, true, 10);
  // Fetched after both settles: %2 in front, %1 in a background window.
  h.applied('b1', h.fetchStarted(), at({ b1: { ...shows('%1', false), ...shows('%2', true) } }), 20);
  expect(h.held('b1')).toBe(false);
});

test('a later jump supersedes nothing while an earlier select is still out, nor before its own cover', () => {
  const h = createSeenHold();
  const first = h.begin('b1', '%1');
  const second = h.begin('b1', '%2');
  h.settle('b1', second, true, 10); // the later select answered first
  h.applied('b1', h.fetchStarted(), at({ b1: { ...shows('%1', false), ...shows('%2', true) } }), 20);
  expect(h.held('b1')).toBe(true); // the first select may still move the window
  h.settle('b1', first, true, 30); // its answer arrives last; the box ran it first
  h.applied('b1', h.fetchStarted(), at({ b1: { ...shows('%1', false), ...shows('%2', true) } }), 40);
  expect(h.held('b1')).toBe(false); // the latest BEGUN jump is covered: begin order, not answer order
  // A series that shows only the earlier target in front releases the earlier jump alone.
  const back = createSeenHold();
  const a = back.begin('b1', '%1');
  const b = back.begin('b1', '%2');
  back.settle('b1', a, true, 0);
  back.settle('b1', b, true, 10);
  back.applied('b1', back.fetchStarted(), at({ b1: { ...shows('%1', true), ...shows('%2', false) } }), 20);
  expect(back.held('b1')).toBe(true);
  back.applied('b1', back.fetchStarted(), at({ b1: { ...shows('%1', false), ...shows('%2', true) } }), 30);
  expect(back.held('b1')).toBe(false);

  const stale = createSeenHold();
  stale.settle('b1', stale.begin('b1', '%1'), true, 0);
  stale.settle('b1', stale.begin('b1', '%2'), true, 10);
  stale.applied('b1', stale.fetchStarted(), at({ b1: { ...shows('%1', true), ...shows('%2', false) } }), 20);
  expect(stale.held('b1')).toBe(true); // the series still shows the earlier jump's window: not the later's cover
});

test('a refused later jump supersedes nothing: the earlier one still waits for its own cover', () => {
  const h = createSeenHold();
  const first = h.begin('b1', '%1');
  h.settle('b1', first, true, 0);
  const second = h.begin('b1', '%2');
  h.settle('b1', second, false, 10);
  h.applied('b1', h.fetchStarted(), at({ b1: { ...shows('%1', false), ...shows('%2', false) } }), 20);
  expect(h.held('b1')).toBe(true);
  h.applied('b1', h.fetchStarted(), at({ b1: { ...shows('%1', true), ...shows('%2', false) } }), 30);
  expect(h.held('b1')).toBe(false);
});

// ── A picker pick of a window in another session (no target pane) ──────────
const inSession = (session, windowId, visible) => entry({ session, windowId, visible, focused: visible });

test('a window hold is covered by a series fetched after the settle in which nothing of the session outside the window is visible', () => {
  const h = createSeenHold();
  const j = h.beginWindow('b1', 'main', '@2');
  expect(h.held('b1')).toBe(true);
  const oldView = { '%1': inSession('main', '@1', true), '%2': inSession('main', '@2', false), '%9': inSession('web', '@5', true) };
  const newView = { '%1': inSession('main', '@1', false), '%2': inSession('main', '@2', true), '%9': inSession('web', '@5', true) };
  h.applied('b1', h.fetchStarted(), at({ b1: newView }), 0); // before the settle
  expect(h.held('b1')).toBe(true);
  h.settle('b1', j, true, 10);
  h.applied('b1', h.fetchStarted(), at({ b1: oldView }), 20); // after, but the old window still in front
  expect(h.held('b1')).toBe(true);
  h.applied('b1', h.fetchStarted(), at({ b1: newView }), 30); // another session's visible pane says nothing
  expect(h.held('b1')).toBe(false);
  // A session with no agent visible outside the window is covered at once, as is a box gone.
  const quiet = createSeenHold();
  quiet.settle('b1', quiet.beginWindow('b1', 'main', '@2'), true, 0);
  quiet.applied('b1', quiet.fetchStarted(), at({ b1: { '%1': inSession('main', '@1', false) } }), 10);
  expect(quiet.held('b1')).toBe(false);
  const gone = createSeenHold();
  gone.settle('b1', gone.beginWindow('b1', 'main', '@2'), true, 0);
  gone.applied('b1', gone.fetchStarted(), at({}), 10);
  expect(gone.held('b1')).toBe(false);
  // HOLD_MAX_MS is still the last resort.
  const capped = createSeenHold();
  capped.settle('b1', capped.beginWindow('b1', 'main', '@2'), true, 0);
  capped.applied('b1', capped.fetchStarted(), at({ b1: oldView }), HOLD_MAX_MS);
  expect(capped.held('b1')).toBe(false);
});

test('cancel releases a hold at once (a refused or failed select moved nothing), and only that one', () => {
  const h = createSeenHold();
  const j = h.beginWindow('b1', 'main', '@2');
  h.cancel('b1', j);
  expect(h.held('b1')).toBe(false);
  const jump = h.begin('b1', '%1');
  const pick = h.beginWindow('b1', 'main', '@2');
  h.cancel('b1', pick);
  expect(h.held('b1')).toBe(true); // the jump's hold stays
  h.cancel('b1', 999); // unknown: harmless
  h.cancel('b2', jump); // another box: harmless
  expect(h.held('b1')).toBe(true);
  h.settle('b1', jump, true, 0);
  h.applied('b1', h.fetchStarted(), at({ b1: shows('%1', true) }), 10);
  expect(h.held('b1')).toBe(false);
});

test('settling an unknown or already released jump is harmless, and an inherited key is no pane', () => {
  const h = createSeenHold();
  h.settle('b1', 42, true, 0);
  expect(h.held('b1')).toBe(false);
  const j = h.begin('b1', 'constructor');
  h.settle('b1', j, true, 0);
  h.applied('b1', h.fetchStarted(), at({ b1: {} }), 10); // not listed: gone
  expect(h.held('b1')).toBe(false);
  h.settle('b1', j, true, 0);
  expect(h.held('b1')).toBe(false);
});

// ── A hold begun before the window is known (a saved layout brought back) ───
test('a pending hold holds the box with nothing to wait for, and cancel releases it', () => {
  const h = createSeenHold();
  const j = h.beginPending('b');
  h.applied('b', h.fetchStarted(), () => ({}), 1000);
  expect(h.held('b')).toBe(true);
  h.cancel('b', j);
  expect(h.held('b')).toBe(false);
});
test('a pending hold given its window and settled is covered as a window pick is', () => {
  const h = createSeenHold();
  const j = h.beginPending('b');
  h.setWindow('b', j, 'api', '@4');
  h.settle('b', j, true, 1000);
  const elsewhere = { '%1': { session: 'api', windowId: '@1', windowIndex: 0, windowName: 'zsh', paneIndex: 0, visible: true, focused: true, attached: true } };
  h.applied('b', h.fetchStarted(), () => elsewhere, 1100);
  expect(h.held('b')).toBe(true);                       // the window being left is still in front
  const arrived = { '%5': { ...elsewhere['%1'], windowId: '@4', windowIndex: 2 } };
  h.applied('b', h.fetchStarted(), () => arrived, 1200);
  expect(h.held('b')).toBe(false);
});
test('a pending hold settled without a window is covered by the first later series', () => {
  const h = createSeenHold();
  const j = h.beginPending('b');
  h.settle('b', j, true, 1000);
  h.applied('b', h.fetchStarted(), () => ({ '%1': { session: 'api', windowId: '@1', windowIndex: 0, windowName: '', paneIndex: 0, visible: true, focused: true, attached: true } }), 1100);
  expect(h.held('b')).toBe(false);
});
test('setWindow on an unknown or a settled entry changes nothing, and the cap still ends a hold', () => {
  const h = createSeenHold();
  h.setWindow('b', 99, 'api', '@4');
  expect(h.held('b')).toBe(false);
  const j = h.beginPending('b');
  h.setWindow('b', j, 'api', '@4');
  h.settle('b', j, true, 1000);
  h.setWindow('b', j, 'web', '@9');
  const stuck = { '%1': { session: 'api', windowId: '@1', windowIndex: 0, windowName: '', paneIndex: 0, visible: true, focused: true, attached: true } };
  h.applied('b', h.fetchStarted(), () => stuck, 1000 + HOLD_MAX_MS - 1);
  expect(h.held('b')).toBe(true);
  h.applied('b', h.fetchStarted(), () => stuck, 1000 + HOLD_MAX_MS);
  expect(h.held('b')).toBe(false);
});

// How a pending entry meets the rules of the other holds.
test('a pending hold never settled is held at any age: the cap counts from a settle', () => {
  const h = createSeenHold();
  const j = h.beginPending('b');
  h.setWindow('b', j, 'api', '@4');
  h.applied('b', h.fetchStarted(), at({ b: { '%1': inSession('api', '@4', true) } }), 10 * HOLD_MAX_MS);
  expect(h.held('b')).toBe(true);
  h.settle('b', j, true, 10 * HOLD_MAX_MS);
  h.applied('b', h.fetchStarted(), at({ b: { '%1': inSession('api', '@4', true) } }), 10 * HOLD_MAX_MS);
  expect(h.held('b')).toBe(false);
});

test('an unsettled pending hold keeps the box while a jump before it is settled and covered', () => {
  const h = createSeenHold();
  const jump = h.begin('b', '%1');
  h.settle('b', jump, true, 0);
  const p = h.beginPending('b');
  h.applied('b', h.fetchStarted(), at({ b: shows('%1', true) }), 10);
  expect(h.held('b')).toBe(true);
  h.settle('b', p, true, 20);
  expect(h.held('b')).toBe(true); // no series fetched after this settle yet
  h.applied('b', h.fetchStarted(), at({ b: shows('%1', true) }), 30);
  expect(h.held('b')).toBe(false);
});

test('an unsettled pending hold keeps the box while a jump after it is settled and covered', () => {
  const h = createSeenHold();
  const p = h.beginPending('b');
  const jump = h.begin('b', '%1');
  h.settle('b', jump, true, 0);
  h.applied('b', h.fetchStarted(), at({ b: shows('%1', true) }), 10);
  expect(h.held('b')).toBe(true); // the jump's cover is not the pending entry's
  h.settle('b', p, true, 20);
  h.applied('b', h.fetchStarted(), at({ b: shows('%1', true) }), 30);
  expect(h.held('b')).toBe(false);
});

test('cancel of a pending hold leaves the box held while another entry remains, and only that one goes', () => {
  const h = createSeenHold();
  const jump = h.begin('b', '%1');
  const p = h.beginPending('b');
  h.setWindow('b', p, 'api', '@4');
  h.cancel('b', p);
  expect(h.held('b')).toBe(true);
  h.settle('b', jump, true, 0);
  h.applied('b', h.fetchStarted(), at({ b: shows('%1', false) }), 10);
  expect(h.held('b')).toBe(true); // the jump's own cover, not the cancelled window's
  h.applied('b', h.fetchStarted(), at({ b: shows('%1', true) }), 20);
  expect(h.held('b')).toBe(false);
});

test('setWindow called twice before the settle: the last window stands', () => {
  const h = createSeenHold();
  const p = h.beginPending('b');
  h.setWindow('b', p, 'api', '@4');
  h.setWindow('b', p, 'api', '@5');
  h.settle('b', p, true, 0);
  h.applied('b', h.fetchStarted(), at({ b: { '%1': inSession('api', '@4', true), '%2': inSession('api', '@5', false) } }), 10);
  expect(h.held('b')).toBe(true); // @4 is outside the window that stands
  h.applied('b', h.fetchStarted(), at({ b: { '%1': inSession('api', '@4', false), '%2': inSession('api', '@5', true) } }), 20);
  expect(h.held('b')).toBe(false);
});

test('setWindow does not change the cover of a jump or a window pick', () => {
  const h = createSeenHold();
  const jump = h.begin('b', '%1');
  h.setWindow('b', jump, 'api', '@4');
  h.settle('b', jump, true, 0);
  // %1 is in front (the jump is covered); a window cover of @4 would not be, with @1 visible outside it.
  h.applied('b', h.fetchStarted(), at({ b: { '%1': inSession('api', '@1', true) } }), 10);
  expect(h.held('b')).toBe(false);
  const pick = h.beginWindow('b', 'api', '@2');
  h.setWindow('b', pick, 'api', '@1');
  h.settle('b', pick, true, 20);
  h.applied('b', h.fetchStarted(), at({ b: { '%1': inSession('api', '@1', true) } }), 30);
  expect(h.held('b')).toBe(true); // still the pick's @2: @1 is in front
});

test('a pending hold given its window and settled with a refusal is covered by the first later series', () => {
  const view = { '%1': inSession('api', '@1', true) };
  const refused = createSeenHold();
  const p = refused.beginPending('b');
  refused.setWindow('b', p, 'api', '@4');
  refused.settle('b', p, false, 0);
  refused.applied('b', refused.fetchStarted(), at({ b: view }), 10);
  expect(refused.held('b')).toBe(false); // nothing moved: the old window in front is the answer
  const went = createSeenHold();
  const q = went.beginPending('b');
  went.setWindow('b', q, 'api', '@4');
  went.settle('b', q, true, 0);
  went.applied('b', went.fetchStarted(), at({ b: view }), 10);
  expect(went.held('b')).toBe(true);
});

test('a pending hold that learned no window supersedes nothing: an earlier jump still waits for its cover', () => {
  const h = createSeenHold();
  const jump = h.begin('b', '%1');
  h.settle('b', jump, true, 0);
  const p = h.beginPending('b');
  h.settle('b', p, true, 5);
  h.applied('b', h.fetchStarted(), at({ b: shows('%1', false) }), 10);
  expect(h.held('b')).toBe(true);
  h.applied('b', h.fetchStarted(), at({ b: shows('%1', true) }), 20);
  expect(h.held('b')).toBe(false);
  // Only that jump to wait for: a refused one and a window-less pending entry are covered at once.
  const refused = createSeenHold();
  refused.settle('b', refused.begin('b', '%1'), false, 0);
  refused.settle('b', refused.beginPending('b'), true, 5);
  refused.applied('b', refused.fetchStarted(), at({ b: shows('%1', false) }), 10);
  expect(refused.held('b')).toBe(false);
});

test('two pending holds of one box: the box is held while either is unsettled, and an earlier window that never comes back is released at its own cap', () => {
  const h = createSeenHold();
  const first = h.beginPending('b');
  const second = h.beginPending('b');
  h.setWindow('b', first, 'api', '@4');
  h.settle('b', first, true, 0);
  const inFour = { '%1': inSession('api', '@4', true), '%2': inSession('api', '@5', false) };
  h.applied('b', h.fetchStarted(), at({ b: inFour }), 10);
  expect(h.held('b')).toBe(true); // the second is unsettled; the first's own cover is met and it goes
  h.setWindow('b', second, 'api', '@5');
  h.settle('b', second, true, 20);
  h.applied('b', h.fetchStarted(), at({ b: inFour }), 30);
  expect(h.held('b')).toBe(true); // the later window is not in front yet
  h.applied('b', h.fetchStarted(), at({ b: { '%1': inSession('api', '@4', false), '%2': inSession('api', '@5', true) } }), 40);
  expect(h.held('b')).toBe(false);
  // The earlier window is never in front again: the later window's cover does not release it, its own cap does.
  const both = createSeenHold();
  const a = both.beginPending('b');
  const c = both.beginPending('b');
  both.setWindow('b', a, 'api', '@4');
  both.setWindow('b', c, 'api', '@5');
  both.settle('b', a, true, 0);
  both.settle('b', c, true, 1);
  const later = { '%1': inSession('api', '@4', false), '%2': inSession('api', '@5', true) };
  both.applied('b', both.fetchStarted(), at({ b: later }), 10);
  expect(both.held('b')).toBe(true);
  both.applied('b', both.fetchStarted(), at({ b: later }), HOLD_MAX_MS - 1);
  expect(both.held('b')).toBe(true);
  both.applied('b', both.fetchStarted(), at({ b: later }), HOLD_MAX_MS);
  expect(both.held('b')).toBe(false);
});

// A pending hold's select is sent when its window is learned, after the fresh probe, not when the
// hold began: a jump or a pick begun in between is later in begin order and earlier on the box. So no
// other entry's cover speaks for a pending hold: it goes on its own cover or its own cap.
test('a pending hold begun before a jump is not released by the jump\'s cover on a series one probe behind', () => {
  const h = createSeenHold();
  const p = h.beginPending('b');
  const jump = h.begin('b', '%9');
  h.settle('b', jump, true, 100);
  h.setWindow('b', p, 'A', '@4'); // its select ran after the jump's
  h.settle('b', p, true, 200);
  const behind = { '%9': inSession('A', '@2', true), '%4': inSession('A', '@4', false) };
  h.applied('b', h.fetchStarted(), at({ b: behind }), 300);
  expect(h.held('b')).toBe(true); // the jump's window is in front on this series; the layout's already is not
  // The layout's window arrives; the jump's never does, so the jump waits for its own cap.
  const arrived = { '%9': inSession('A', '@2', false), '%4': inSession('A', '@4', true) };
  h.applied('b', h.fetchStarted(), at({ b: arrived }), 400);
  expect(h.held('b')).toBe(true);
  h.applied('b', h.fetchStarted(), at({ b: arrived }), 100 + HOLD_MAX_MS - 1);
  expect(h.held('b')).toBe(true);
  h.applied('b', h.fetchStarted(), at({ b: arrived }), 100 + HOLD_MAX_MS);
  expect(h.held('b')).toBe(false);
});

test('a pending hold begun before a window pick in another session is not released by the pick\'s cover', () => {
  const h = createSeenHold();
  const p = h.beginPending('b');
  const pick = h.beginWindow('b', 'C', '@8');
  h.settle('b', pick, true, 100);
  h.setWindow('b', p, 'A', '@4');
  h.settle('b', p, true, 200);
  const behind = { '%8': inSession('C', '@8', true), '%1': inSession('A', '@1', true) };
  h.applied('b', h.fetchStarted(), at({ b: behind }), 300);
  expect(h.held('b')).toBe(true); // the window being left in A is still in front
  const arrived = { '%8': inSession('C', '@8', true), '%1': inSession('A', '@1', false), '%4': inSession('A', '@4', true) };
  h.applied('b', h.fetchStarted(), at({ b: arrived }), 400);
  expect(h.held('b')).toBe(false); // both covers are met now
});

test('two pending holds on two sessions: the cover of one never releases the other', () => {
  const settled = () => {
    const h = createSeenHold();
    const first = h.beginPending('b');
    const second = h.beginPending('b');
    h.setWindow('b', first, 'A', '@4');
    h.settle('b', first, true, 100);
    h.setWindow('b', second, 'B', '@7');
    h.settle('b', second, true, 200);
    return h;
  };
  const h = settled();
  // A still shows @1 in front. Nothing of B is visible, so B's cover is met and A's is not.
  const leaving = { '%1': inSession('A', '@1', true), '%7': inSession('B', '@7', false) };
  h.applied('b', h.fetchStarted(), at({ b: leaving }), 300);
  expect(h.held('b')).toBe(true);
  const bothFront = { '%1': inSession('A', '@1', true), '%7': inSession('B', '@7', true) };
  h.applied('b', h.fetchStarted(), at({ b: bothFront }), 310);
  expect(h.held('b')).toBe(true);
  const arrived = { '%1': inSession('A', '@1', false), '%4': inSession('A', '@4', true), '%7': inSession('B', '@7', true) };
  h.applied('b', h.fetchStarted(), at({ b: arrived }), 320);
  expect(h.held('b')).toBe(false);
  // A's window never comes back: the hold ends at A's own cap, a minute after its settle.
  const stuck = settled();
  stuck.applied('b', stuck.fetchStarted(), at({ b: leaving }), 100 + HOLD_MAX_MS - 1);
  expect(stuck.held('b')).toBe(true);
  stuck.applied('b', stuck.fetchStarted(), at({ b: leaving }), 100 + HOLD_MAX_MS);
  expect(stuck.held('b')).toBe(false);
});

test('a pending hold settled without a window is covered by any series, and a series that lists nothing of the box', () => {
  const settledAlone = () => {
    const h = createSeenHold();
    h.settle('b', h.beginPending('b'), true, 0);
    return h;
  };
  for (const series of [{ '%1': inSession('A', '@1', true) }, { '%1': inSession('A', '@1', false) }, {}, undefined]) {
    const h = settledAlone();
    expect(() => h.applied('b', h.fetchStarted(), at({ b: series }), 10)).not.toThrow();
    expect(h.held('b')).toBe(false);
  }
  // Fetched before its settle, it covers nothing yet.
  const early = createSeenHold();
  const tick = early.fetchStarted();
  early.settle('b', early.beginPending('b'), true, 0);
  early.applied('b', tick, at({ b: { '%1': inSession('A', '@1', true) } }), 10);
  expect(early.held('b')).toBe(true);
});

test('a pending hold settled without a window goes on its own cover while a later jump is still out', () => {
  const h = createSeenHold();
  const p = h.beginPending('b');
  const jump = h.begin('b', '%1');
  h.settle('b', p, true, 0);
  h.applied('b', h.fetchStarted(), at({ b: shows('%1', false) }), 10);
  expect(h.held('b')).toBe(true); // the jump's select is out
  h.cancel('b', jump);
  expect(h.held('b')).toBe(false); // the pending entry was already released, not left behind
});
