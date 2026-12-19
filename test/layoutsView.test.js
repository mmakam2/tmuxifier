import { test, expect } from 'vitest';
import {
  draftOfStage, stageMatches, planSelect, SLOTS,
  WORKER_SESSION_RE, liveOfStatus, liveOfLocal, judgePane, noticeChip, noticeSentence, noticeKey,
  cardOf, previewOf, agoText, unreadLine, droppedLine, layoutChangedLine, noBoxLeftLine, sameStage,
  PREVIOUS_STAGE_KEY, encodePrevious, decodePrevious, sameArrangement, previousMeta,
  shownSessions, PREVIOUS_STAGE_MAX, LAYOUT_NAME_MAX,
} from '../src/web/layoutsView.ts';
import { serialize } from '../src/web/stageLayout.ts';

const row = (children, ratios = children.map(() => 1 / children.length)) => ({ orientation: 'row', children, ratios });
const col = (children, ratios = children.map(() => 1 / children.length)) => ({ orientation: 'column', children, ratios });
const P = (box, session) => ({ box, boxName: box, session, window: null, splits: null });
const sessionsOf = (m) => (iid) => m[iid];

test('a draft names slots in reading order and records every pane\'s session', () => {
  const d = draftOfStage(row(['a#1', col(['b#1', '__local__#1'])], [0.6, 0.4]), 'b#1', sessionsOf({ 'a#1': 'api', 'b#1': 'web', '__local__#1': 'web' }));
  expect(d).toEqual({ root: row(['p1', col(['p2', 'p3'])], [0.6, 0.4]), focused: 'p2',
    panes: { p1: { box: 'a', session: 'api' }, p2: { box: 'b', session: 'web' }, p3: { box: '__local__', session: 'local' } } });
  expect(draftOfStage(null, null, () => 'web')).toBeNull();
  expect(SLOTS).toEqual(['p1', 'p2', 'p3', 'p4']);
});
test('ON STAGE compares shape, boxes and sessions, and ignores divider positions', () => {
  const layout = { root: row(['p1', 'p2'], [0.5, 0.5]), panes: { p1: P('a', 'api'), p2: P('b', 'web') } };
  const s = sessionsOf({ 'a#1': 'api', 'b#2': 'web' });
  expect(stageMatches(layout, row(['a#1', 'b#2'], [0.7, 0.3]), s)).toBe(true);
  expect(stageMatches(layout, col(['a#1', 'b#2']), s)).toBe(false);
  expect(stageMatches(layout, row(['b#2', 'a#1']), s)).toBe(false);
  expect(stageMatches(layout, row(['a#1', 'b#2']), sessionsOf({ 'a#1': 'web', 'b#2': 'web' }))).toBe(false);
  expect(stageMatches(layout, 'a#1', s)).toBe(false);
  expect(stageMatches(layout, null, s)).toBe(false);
});
test('a select of the layout already on the stage reuses every pane and releases none', () => {
  const layout = { root: row(['p1', 'p2']), focused: 'p2', panes: { p1: P('a', 'api'), p2: P('b', 'web') } };
  const plan = planSelect({ layout, knownBoxes: ['a', 'b'], docked: ['a#1', 'b#1'], parked: [], sessionOf: sessionsOf({ 'a#1': 'api', 'b#1': 'web' }) });
  expect(plan).toEqual({ root: row(['a#1', 'b#1']), focusedId: 'b#1', dropped: [], release: [],
    assign: { p1: { iid: 'a#1', session: 'api', reset: false }, p2: { iid: 'b#1', session: 'web', reset: false } } });
});
test('a pane on the wanted session is reused before one that must reconnect, and docked before parked', () => {
  const layout = { root: 'p1', focused: 'p1', panes: { p1: P('a', 'api') } };
  const s = sessionsOf({ 'a#1': 'web', 'a#2': 'api', 'a#3': 'api' });
  expect(planSelect({ layout, knownBoxes: ['a'], docked: ['a#1'], parked: ['a#3', 'a#2'], sessionOf: s }).assign.p1).toEqual({ iid: 'a#2', session: 'api', reset: false });
  expect(planSelect({ layout, knownBoxes: ['a'], docked: ['a#1'], parked: [], sessionOf: s }).assign.p1).toEqual({ iid: 'a#1', session: 'api', reset: true });
});
test('two panes of one box get two panes, the second a new ordinal', () => {
  const layout = { root: row(['p1', 'p2']), focused: 'p1', panes: { p1: P('a', 'api'), p2: P('a', 'web') } };
  const plan = planSelect({ layout, knownBoxes: ['a'], docked: ['a#1'], parked: [], sessionOf: sessionsOf({ 'a#1': 'web' }) });
  expect(plan.assign).toEqual({ p1: { iid: 'a#2', session: 'api', reset: false }, p2: { iid: 'a#1', session: 'web', reset: false } });
});
test('a box that is gone is left out, the split closes up, and what is left on the stage is released', () => {
  const layout = { root: row(['p1', col(['p2', 'p3'])]), focused: 'p2', panes: { p1: P('a', 'api'), p2: P('gone', 'x'), p3: P('__local__', 'local') } };
  const plan = planSelect({ layout, knownBoxes: ['a', '__local__'], docked: ['z#1'], parked: [], sessionOf: sessionsOf({ 'z#1': 'web' }) });
  expect(plan.root).toEqual(row(['a#1', '__local__#1']));
  expect(plan.dropped).toEqual(['p2']);
  expect(plan.focusedId).toBe('a#1');
  expect(plan.release).toEqual(['z#1']);
  expect(planSelect({ layout: { root: 'p1', focused: 'p1', panes: { p1: P('gone', 'x') } }, knownBoxes: [], docked: [], parked: [], sessionOf: () => 'web' }))
    .toMatchObject({ root: null, focusedId: null, dropped: ['p1'] });
});

// ---- the rules of planSelect the tests above do not reach ----

test('a draft of a lone pane is one slot, and its focus falls back to the first slot when nothing is focused', () => {
  const s = sessionsOf({ 'a#1': 'api', 'a#2': 'web' });
  expect(draftOfStage('a#1', 'a#1', s)).toEqual({ root: 'p1', focused: 'p1', panes: { p1: { box: 'a', session: 'api' } } });
  expect(draftOfStage(row(['a#1', 'a#2']), null, s).focused).toBe('p1');
  expect(draftOfStage(row(['a#1', 'a#2']), 'gone#1', s).focused).toBe('p1');
});
test('a draft of a stage with more panes than there are slots is null, never a slot that does not exist', () => {
  const five = row(['a#1', 'a#2', 'a#3', 'a#4', 'a#5']);
  expect(draftOfStage(five, 'a#1', () => 'web')).toBeNull();
  const four = row(['a#1', 'a#2', 'a#3', 'a#4']);
  expect(Object.keys(draftOfStage(four, 'a#4', () => 'web').panes)).toEqual(['p1', 'p2', 'p3', 'p4']);
});
test('ON STAGE ignores the Host Shell\'s session, and a layout of a lone pane matches a lone pane', () => {
  const layout = { root: row(['p1', 'p2']), panes: { p1: P('__local__', 'local'), p2: P('b', 'web') } };
  expect(stageMatches(layout, row(['__local__#1', 'b#1']), sessionsOf({ '__local__#1': 'anything', 'b#1': 'web' }))).toBe(true);
  expect(stageMatches(layout, row(['__local__#1', 'c#1']), sessionsOf({ 'c#1': 'web' }))).toBe(false);
  const one = { root: 'p1', panes: { p1: P('a', 'api') } };
  expect(stageMatches(one, 'a#3', sessionsOf({ 'a#3': 'api' }))).toBe(true);
  expect(stageMatches(one, 'a#3', sessionsOf({ 'a#3': 'web' }))).toBe(false);
  expect(stageMatches(one, row(['a#1', 'a#2']), sessionsOf({ 'a#1': 'api', 'a#2': 'api' }))).toBe(false);
});
test('ON STAGE compares nesting and the count of panes, not only the order of the leaves', () => {
  const layout = { root: row(['p1', col(['p2', 'p3'])]), panes: { p1: P('a', 'api'), p2: P('b', 'web'), p3: P('c', 'db') } };
  const s = sessionsOf({ 'a#1': 'api', 'b#1': 'web', 'c#1': 'db' });
  expect(stageMatches(layout, row(['a#1', col(['b#1', 'c#1'])]), s)).toBe(true);
  expect(stageMatches(layout, col(['a#1', row(['b#1', 'c#1'])]), s)).toBe(false);
  expect(stageMatches(layout, row([col(['a#1', 'b#1']), 'c#1']), s)).toBe(false);
  expect(stageMatches(layout, row(['a#1', 'b#1']), s)).toBe(false);
  expect(stageMatches(layout, row(['a#1', 'b#1', 'c#1']), s)).toBe(false);
  // a stage that is the layout with a pane more, or a pane less, at the same level
  const flat = { root: row(['p1', 'p2']), panes: { p1: P('a', 'api'), p2: P('b', 'web') } };
  expect(stageMatches(flat, row(['a#1', 'b#1']), s)).toBe(true);
  expect(stageMatches(flat, row(['a#1', 'b#1', 'c#1']), s)).toBe(false);
  expect(stageMatches({ root: row(['p1', 'p2', 'p3']), panes: layout.panes }, row(['a#1', 'b#1']), s)).toBe(false);
});
test('a second Host Shell slot is dropped, and the first one takes the one Host Shell', () => {
  const layout = { root: row(['p1', 'p2', 'p3']), focused: 'p2', panes: { p1: P('__local__', 'local'), p2: P('__local__', 'local'), p3: P('a', 'api') } };
  const plan = planSelect({ layout, knownBoxes: ['a', '__local__'], docked: [], parked: [], sessionOf: () => 'api' });
  expect(plan.assign).toEqual({
    p1: { iid: '__local__#1', session: 'local', reset: false },
    p3: { iid: 'a#1', session: 'api', reset: false },
  });
  expect(plan.dropped).toEqual(['p2']);
  expect(plan.root).toEqual(row(['__local__#1', 'a#1']));
  expect(plan.focusedId).toBe('__local__#1');
});
test('the Host Shell always keeps its session and never reconnects, whatever the stage says of it', () => {
  const layout = { root: 'p1', focused: 'p1', panes: { p1: P('__local__', 'other') } };
  const plan = planSelect({ layout, knownBoxes: ['__local__'], docked: ['__local__#1'], parked: [], sessionOf: () => 'whatever' });
  expect(plan.assign.p1).toEqual({ iid: '__local__#1', session: 'local', reset: false });
  expect(plan.release).toEqual([]);
});
test('a pane of the wanted session is taken docked first, then lowest ordinal, whatever order the lists come in', () => {
  const layout = { root: 'p1', focused: 'p1', panes: { p1: P('a', 'api') } };
  const s = sessionsOf({ 'a#1': 'api', 'a#2': 'api', 'a#3': 'api', 'a#4': 'api' });
  const pick = (docked, parked) => planSelect({ layout, knownBoxes: ['a'], docked, parked, sessionOf: s }).assign.p1.iid;
  expect(pick(['a#3', 'a#2'], ['a#1'])).toBe('a#2');
  expect(pick([], ['a#4', 'a#3'])).toBe('a#3');
  expect(pick(['a#4'], ['a#1', 'a#2'])).toBe('a#4');
});
test('a pane on the wanted session goes to its slot even when an earlier slot would have taken it to reconnect it', () => {
  const layout = { root: row(['p1', 'p2']), focused: 'p1', panes: { p1: P('a', 'web'), p2: P('a', 'api') } };
  const plan = planSelect({ layout, knownBoxes: ['a'], docked: ['a#1'], parked: [], sessionOf: sessionsOf({ 'a#1': 'api' }) });
  expect(plan.assign).toEqual({ p1: { iid: 'a#2', session: 'web', reset: false }, p2: { iid: 'a#1', session: 'api', reset: false } });
  expect(plan.release).toEqual([]);
});
test('a pane that must reconnect is taken docked before parked, lowest ordinal first, and marked reset', () => {
  const layout = { root: 'p1', focused: 'p1', panes: { p1: P('a', 'api') } };
  const s = sessionsOf({ 'a#1': 'web', 'a#2': 'web', 'a#3': 'web' });
  const pick = (docked, parked) => planSelect({ layout, knownBoxes: ['a'], docked, parked, sessionOf: s }).assign.p1;
  expect(pick(['a#2'], ['a#1'])).toEqual({ iid: 'a#2', session: 'api', reset: true });
  expect(pick([], ['a#3', 'a#2'])).toEqual({ iid: 'a#2', session: 'api', reset: true });
  expect(pick(['a#3', 'a#2'], [])).toEqual({ iid: 'a#2', session: 'api', reset: true });
});
test('no pane is used twice: a second slot of the same box and session reconnects another pane, then opens a new one', () => {
  const layout = { root: row(['p1', 'p2', 'p3']), focused: 'p1', panes: { p1: P('a', 'api'), p2: P('a', 'api'), p3: P('a', 'api') } };
  const s = sessionsOf({ 'a#1': 'api', 'a#2': 'web' });
  const plan = planSelect({ layout, knownBoxes: ['a'], docked: ['a#1', 'a#2'], parked: [], sessionOf: s });
  expect(plan.assign).toEqual({
    p1: { iid: 'a#1', session: 'api', reset: false },
    p2: { iid: 'a#2', session: 'api', reset: true },
    p3: { iid: 'a#3', session: 'api', reset: false },
  });
});
test('a new pane takes the lowest ordinal that no docked, parked or assigned pane of its box holds', () => {
  const slots = { p1: P('a', 'x'), p2: P('a', 'y'), p3: P('a', 'z') };
  const plan = (docked, parked, m) => planSelect({ layout: { root: row(['p1', 'p2', 'p3']), focused: 'p1', panes: slots }, knownBoxes: ['a'], docked, parked, sessionOf: sessionsOf(m) }).assign;
  // a docked 2 and a parked 3 are in use: the third slot gets 1
  expect(plan(['a#2'], ['a#3'], { 'a#2': 'x', 'a#3': 'y' }).p3).toEqual({ iid: 'a#1', session: 'z', reset: false });
  // a docked 1 and a parked 3 leave 2 free, not 4
  expect(plan(['a#1'], ['a#3'], { 'a#1': 'x', 'a#3': 'y' }).p3).toEqual({ iid: 'a#2', session: 'z', reset: false });
  // a pane a new one has just been given is held too: three new panes are 1, 2, 3, never 1, 1, 1
  expect(plan([], [], {})).toEqual({
    p1: { iid: 'a#1', session: 'x', reset: false },
    p2: { iid: 'a#2', session: 'y', reset: false },
    p3: { iid: 'a#3', session: 'z', reset: false },
  });
  // the one docked pane is reused by the slot that wants its session, so the new ones go around it
  expect(plan(['a#2'], [], { 'a#2': 'x' })).toEqual({
    p1: { iid: 'a#2', session: 'x', reset: false },
    p2: { iid: 'a#1', session: 'y', reset: false },
    p3: { iid: 'a#3', session: 'z', reset: false },
  });
});
test('the ordinals of another box mean nothing to a new pane, and its docked panes are released', () => {
  const layout = { root: 'p1', focused: 'p1', panes: { p1: P('a', 'api') } };
  const plan = planSelect({ layout, knownBoxes: ['a', 'b'], docked: ['b#1', 'b#2'], parked: ['b#3'], sessionOf: () => 'api' });
  expect(plan.assign.p1).toEqual({ iid: 'a#1', session: 'api', reset: false });
  expect(plan.release).toEqual(['b#1', 'b#2']);
});
test('a four-slot layout is planned in reading order, mixing reuse, reconnect and new panes', () => {
  const layout = {
    root: row(['p1', col(['p2', row(['p3', 'p4'])])], [0.4, 0.6]),
    focused: 'p4',
    panes: { p1: P('a', 'api'), p2: P('b', 'web'), p3: P('__local__', 'local'), p4: P('a', 'db') },
  };
  const plan = planSelect({
    layout, knownBoxes: ['a', 'b', '__local__'], docked: ['b#1', 'a#1'], parked: ['a#2'],
    sessionOf: sessionsOf({ 'a#1': 'db', 'a#2': 'api', 'b#1': 'web' }),
  });
  expect(plan.assign).toEqual({
    p1: { iid: 'a#2', session: 'api', reset: false },
    p2: { iid: 'b#1', session: 'web', reset: false },
    p3: { iid: '__local__#1', session: 'local', reset: false },
    p4: { iid: 'a#1', session: 'db', reset: false },
  });
  expect(plan.root).toEqual(row(['a#2', col(['b#1', row(['__local__#1', 'a#1'])])], [0.4, 0.6]));
  expect(plan.focusedId).toBe('a#1');
  expect(plan.dropped).toEqual([]);
  expect(plan.release).toEqual([]);
});
test('a dropped slot is undocked the way the stage does it, and the ratios of what is left are kept in proportion', () => {
  const layout = { root: row(['p1', 'p2', 'p3'], [0.5, 0.25, 0.25]), focused: 'p1', panes: { p1: P('a', 'api'), p2: P('gone', 'x'), p3: P('b', 'web') } };
  const plan = planSelect({ layout, knownBoxes: ['a', 'b'], docked: [], parked: [], sessionOf: () => 'api' });
  expect(plan.root).toEqual(row(['a#1', 'b#1'], [0.6667, 0.3333]));
  expect(plan.dropped).toEqual(['p2']);
});
test('when the focused slot is dropped the focus falls to the first pane left, and when it is kept it is that slot\'s pane', () => {
  const panes = { p1: P('a', 'api'), p2: P('gone', 'x'), p3: P('b', 'web') };
  const root = row(['p1', 'p2', 'p3']);
  const base = { knownBoxes: ['a', 'b'], docked: [], parked: [], sessionOf: () => 'api' };
  expect(planSelect({ ...base, layout: { root, focused: 'p2', panes } }).focusedId).toBe('a#1');
  expect(planSelect({ ...base, layout: { root, focused: 'p3', panes } }).focusedId).toBe('b#1');
  expect(planSelect({ ...base, layout: { root, focused: 'p9', panes } }).focusedId).toBe('a#1');
});
test('every docked pane the layout does not take is released, in the order given, and a parked pane never is', () => {
  const layout = { root: 'p1', focused: 'p1', panes: { p1: P('a', 'api') } };
  const plan = planSelect({ layout, knownBoxes: ['a', 'b'], docked: ['b#2', 'a#1', 'b#1'], parked: ['a#2', 'b#3'], sessionOf: () => 'api' });
  expect(plan.assign.p1.iid).toBe('a#1');
  expect(plan.release).toEqual(['b#2', 'b#1']);
});
test('a select reads the input and changes none of it', () => {
  const layout = { root: row(['p1', col(['p2', 'p3'])]), focused: 'p2', panes: { p1: P('a', 'api'), p2: P('gone', 'x'), p3: P('b', 'web') } };
  const input = { layout, knownBoxes: ['a', 'b'], docked: ['a#1'], parked: ['b#1'], sessionOf: () => 'api' };
  const before = JSON.stringify({ ...input, sessionOf: null });
  planSelect(input);
  expect(JSON.stringify({ ...input, sessionOf: null })).toBe(before);
});

// ---- verdicts, notice words and the card model ----

const SAVED = { box: 'a', boxName: 'web01', session: 'api', window: { index: 2, name: 'logs' }, splits: { panes: 3, shape: null } };
const status = (over = {}) => ({ reachable: true, tmux: true,
  sessions: [{ name: 'api', windows: 2, windowList: [{ id: '@1', index: 0, name: 'zsh', active: true }, { id: '@4', index: 2, name: 'logs', active: false }] }, { name: 'web', windows: 1, windowList: [{ id: '@0', index: 0, name: 'zsh', active: true }] }],
  panes: [{ session: 'api', windowId: '@1', pane: '%1', index: 0, active: true, zoomed: false, cmd: 'zsh' }, { session: 'api', windowId: '@4', pane: '%5', index: 0, active: true, zoomed: false, cmd: 'tail' }],
  ...over });
const ctx = { configured: 'web', local: false };

test('no answer is pending; an unreachable box is no answer', () => {
  expect(judgePane(SAVED, liveOfStatus(undefined), ctx)).toEqual({ pending: true, select: null, notice: null });
  expect(liveOfStatus({ reachable: false })).toBeNull();
});
test('the saved window is put in front, and fewer panes than saved raise the splits notice', () => {
  expect(judgePane(SAVED, liveOfStatus(status()), ctx)).toEqual({ pending: false, select: '@4', notice: { kind: 'splits', live: 1, saved: 3 } });
});
test('a window already in front is not selected, and as many panes or more raise nothing', () => {
  const s = status();
  s.sessions[0].windows = 1;
  s.sessions[0].windowList = [{ id: '@4', index: 2, name: 'logs', active: true }];
  s.panes = [1, 2, 3, 4].map((n) => ({ session: 'api', windowId: '@4', pane: `%${n}`, index: n, active: n === 1, zoomed: false, cmd: 'zsh' }));
  expect(judgePane(SAVED, liveOfStatus(s), ctx)).toEqual({ pending: false, select: null, notice: null });
});
test('an unknown pane count never raises the splits notice', () => {
  expect(judgePane(SAVED, liveOfStatus(status({ panes: undefined })), ctx)).toEqual({ pending: false, select: '@4', notice: null });
});
test('a missing window, and a missing session of each kind', () => {
  expect(judgePane({ ...SAVED, window: { index: 7, name: 'gone' } }, liveOfStatus(status()), ctx).notice).toEqual({ kind: 'window', session: 'api', index: 7, name: 'gone' });
  const live = liveOfStatus(status());
  expect(judgePane({ ...SAVED, session: 'old' }, live, ctx)).toEqual({ pending: false, select: null, notice: { kind: 'session', session: 'old', on: 'web', worker: false } });
  expect(judgePane({ ...SAVED, session: 'worker-api-1' }, live, ctx).notice).toMatchObject({ kind: 'session', worker: true });
  expect(judgePane({ ...SAVED, session: 'web-2' }, live, ctx)).toEqual({ pending: false, select: null, notice: null });   // the terminal creates it
  expect(judgePane({ ...SAVED, session: 'web' }, liveOfStatus(status({ sessions: [] })), ctx).notice).toBeNull();
});
test('the Host Shell is judged from its pane places and never loses its session', () => {
  const place = (windowId, windowIndex, visible) => ({ session: 'local', windowId, windowIndex, windowName: 'zsh', paneIndex: 0, visible, focused: false, attached: true });
  const live = liveOfLocal({ '%1': place('@0', 0, true), '%2': place('@3', 1, false), '%3': place('@3', 1, false) });
  const saved = { box: '__local__', boxName: 'Host Shell', session: 'local', window: { index: 1, name: 'zsh' }, splits: { panes: 3, shape: null } };
  expect(judgePane(saved, live, { configured: 'local', local: true })).toEqual({ pending: false, select: '@3', notice: { kind: 'splits', live: 2, saved: 3 } });
  expect(liveOfLocal(undefined)).toBeNull();
});
test('the words of each notice', () => {
  const session = { kind: 'session', session: 'api', on: 'web', worker: false };
  expect(noticeChip(session)).toBe('api gone');
  expect(noticeSentence(session)).toBe('api is not on this box. This pane is on web.');
  expect(noticeKey(session)).toEqual({ what: 'session', label: 'Create api' });

  const worker = { kind: 'session', session: 'worker-api-1', on: 'web', worker: true };
  expect(noticeChip(worker)).toBe('worker-api-1 gone');
  expect(noticeSentence(worker)).toBe('worker-api-1 has ended. This pane is on web.');
  expect(noticeKey(worker)).toBeNull();

  const named = { kind: 'window', session: 'api', index: 2, name: 'logs' };
  expect(noticeChip(named)).toBe('window 2 gone');
  expect(noticeSentence(named)).toBe('Window 2 (logs) is not in api.');
  expect(noticeKey(named)).toEqual({ what: 'window', label: 'New window' });

  const unnamed = { kind: 'window', session: 'api', index: 2, name: '' };
  expect(noticeChip(unnamed)).toBe('window 2 gone');
  expect(noticeSentence(unnamed)).toBe('Window 2 is not in api.');
  expect(noticeKey(unnamed)).toEqual({ what: 'window', label: 'New window' });

  const splits = { kind: 'splits', live: 1, saved: 3 };
  expect(noticeChip(splits)).toBe('1 of 3 panes');
  expect(noticeSentence(splits)).toBe('This window had 3 panes. It has 1 now.');
  expect(noticeKey(splits)).toEqual({ what: 'splits', label: 'Restore splits' });
});
test('the worker name rule is the server\'s', async () => {
  const { WORKER_SESSION_RE: server } = await import('../src/server/agentWorkerRules.js');
  expect(WORKER_SESSION_RE.source).toBe(server.source);
  expect(WORKER_SESSION_RE.flags).toBe(server.flags);
});
test('a card counts panes and boxes, names the boxes that are gone, and shows a renamed box by its name today', () => {
  const layout = { id: 'ly-1', name: 'Old lab', createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(), root: row(['p1', 'p2']), focused: 'p1',
    panes: { p1: { ...SAVED, box: 'gone', boxName: 'lab01' }, p2: { ...SAVED, box: 'a', boxName: 'old-name' } } };
  const boxes = [{ id: 'a', label: 'web01' }];
  expect(cardOf(layout, boxes, 3 * 7 * 86400000)).toEqual({ id: 'ly-1', name: 'Old lab', meta: '2 panes · 1 box left · saved 3 weeks ago', goneBoxes: ['lab01'], selectable: true });
  const pv = previewOf(layout, (id) => boxes.find((b) => b.id === id)?.label ?? null);
  expect(pv.children[0]).toMatchObject({ kind: 'cell', slot: 'p1', title: 'lab01', gone: true });
  expect(pv.children[1]).toMatchObject({ kind: 'cell', slot: 'p2', title: 'web01', sub: 'api › 2 logs', gone: false });
});
test('agoText, unreadLine and droppedLine', () => {
  const s = (n) => n * 1000;
  const min = (n) => n * 60000;
  const h = (n) => n * 3600000;
  const d = (n) => n * 86400000;
  // a minute: 59 s is still now, 60 s is the first minute
  expect(agoText(0, 0)).toBe('just now');
  expect(agoText(0, s(59))).toBe('just now');
  expect(agoText(0, s(60))).toBe('1 min ago');
  expect(agoText(0, s(119))).toBe('1 min ago');
  expect(agoText(0, min(59) + s(59))).toBe('59 min ago');
  // an hour: 59 min is minutes, 60 min is the first hour
  expect(agoText(0, min(60))).toBe('1 h ago');
  expect(agoText(0, min(119))).toBe('1 h ago');
  expect(agoText(0, h(23) + min(59))).toBe('23 h ago');
  // a day: 23 h is hours, 24 h is yesterday, and yesterday ends at 48 h
  expect(agoText(0, h(24))).toBe('yesterday');
  expect(agoText(0, h(47) + min(59))).toBe('yesterday');
  expect(agoText(0, h(48))).toBe('2 days ago');
  expect(agoText(0, h(71) + min(59))).toBe('2 days ago');
  expect(agoText(0, d(13) + h(23))).toBe('13 days ago');
  // a fortnight: 13 days is days, 14 days is two weeks
  expect(agoText(0, d(14))).toBe('2 weeks ago');
  expect(agoText(0, d(20) + h(23))).toBe('2 weeks ago');
  expect(agoText(0, d(21))).toBe('3 weeks ago');
  expect(agoText(0, d(364))).toBe('52 weeks ago');
  // a year: 364 days is weeks, 365 days is over a year
  expect(agoText(0, d(365))).toBe('over a year ago');
  expect(agoText(0, d(800))).toBe('over a year ago');
  // a stamp ahead of the clock is not an age
  expect(agoText(s(5), 0)).toBe('just now');

  expect(unreadLine(['lab02'])).toBe('lab02 did not answer. Its window and splits were not recorded.');
  expect(unreadLine(['lab02', 'db01'])).toBe('lab02, db01 did not answer. Their windows and splits were not recorded.');

  expect(droppedLine('Old lab', ['lab01'], 1, 2)).toBe('Old lab: lab01 is no longer in Tmuxifier. 1 of 2 panes opened.');
  expect(droppedLine('Old lab', ['lab01', 'lab02'], 1, 3)).toBe('Old lab: lab01, lab02 are no longer in Tmuxifier. 1 of 3 panes opened.');
});

// ---- the rules the tests above do not reach ----

test('a layout\'s window and splits are null when the box was not read, and splits alone when its arrangement was unusable: nothing recorded is nothing to restore', () => {
  // window recorded, splits null: the window is selected, no splits notice, and the preview draws no split lines
  const arrangementLost = { ...SAVED, splits: null };
  expect(judgePane(arrangementLost, liveOfStatus(status()), ctx)).toEqual({ pending: false, select: '@4', notice: null });
  expect(previewOf({ root: 'p1', panes: { p1: arrangementLost } }, () => 'web01')).toMatchObject({ kind: 'cell', slot: 'p1', shape: null });
  // neither recorded: a live session is all there is to judge
  expect(judgePane({ ...SAVED, window: null, splits: null }, liveOfStatus(status()), ctx)).toEqual({ pending: false, select: null, notice: null });
});
test('a window is looked up by its number: the same name under another number is not it', () => {
  const s = status();
  s.sessions[0].windowList = [{ id: '@1', index: 0, name: 'logs', active: true }, { id: '@4', index: 3, name: 'logs', active: false }];
  expect(judgePane(SAVED, liveOfStatus(s), ctx).notice).toEqual({ kind: 'window', session: 'api', index: 2, name: 'logs' });
  s.sessions[0].windows = 3;
  s.sessions[0].windowList.push({ id: '@9', index: 2, name: 'renamed', active: false });
  expect(judgePane({ ...SAVED, splits: null }, liveOfStatus(s), ctx)).toEqual({ pending: false, select: '@9', notice: null });
});
test('a session is judged before its window, and a missing session never reaches the window or the panes', () => {
  expect(judgePane({ ...SAVED, session: 'old', window: { index: 7, name: 'gone' } }, liveOfStatus(status()), ctx))
    .toEqual({ pending: false, select: null, notice: { kind: 'session', session: 'old', on: 'web', worker: false } });
});
test('a live session whose windows were not listed raises no window notice and selects nothing', () => {
  const s = status();
  delete s.sessions[0].windowList;
  expect(judgePane(SAVED, liveOfStatus(s), ctx)).toEqual({ pending: false, select: null, notice: null });
  s.sessions[0].windowList = [];
  expect(judgePane(SAVED, liveOfStatus(s), ctx)).toEqual({ pending: false, select: null, notice: null });
});
test('exactly as many panes as saved raise nothing, and a window in front can still have lost panes', () => {
  const s = status();
  s.panes = [1, 2, 3].map((n) => ({ session: 'api', windowId: '@4', pane: `%${n}`, index: n, active: n === 1, zoomed: false, cmd: 'zsh' }));
  expect(judgePane(SAVED, liveOfStatus(s), ctx)).toEqual({ pending: false, select: '@4', notice: null });
  s.sessions[0].windows = 1;
  s.sessions[0].windowList = [{ id: '@4', index: 2, name: 'logs', active: true }];
  s.panes = s.panes.slice(0, 2);
  expect(judgePane(SAVED, liveOfStatus(s), ctx)).toEqual({ pending: false, select: null, notice: { kind: 'splits', live: 2, saved: 3 } });
});
test('the Host Shell\'s session raises no notice even when the live box does not list it', () => {
  const saved = { box: '__local__', boxName: 'Host Shell', session: 'local', window: null, splits: null };
  const empty = { sessions: [], windowsOf: () => [] };
  // the exemption is the Host Shell's own, not the configured session's: it holds with any configured name
  expect(judgePane(saved, empty, { configured: 'web', local: true })).toEqual({ pending: false, select: null, notice: null });
  expect(judgePane(saved, empty, { configured: 'local', local: true })).toEqual({ pending: false, select: null, notice: null });
  expect(judgePane({ ...saved, session: 'old', box: 'a' }, empty, { configured: 'web', local: false }).notice).toMatchObject({ kind: 'session', session: 'old' });
});
test('a duplicate pane\'s name is the terminal\'s to create only for its own configured session', () => {
  const live = liveOfStatus(status());
  expect(judgePane({ ...SAVED, session: 'web-2' }, live, ctx).notice).toBeNull();
  expect(judgePane({ ...SAVED, session: 'web-1' }, live, ctx).notice).toMatchObject({ kind: 'session', session: 'web-1' });
  expect(judgePane({ ...SAVED, session: 'other-2' }, live, ctx).notice).toMatchObject({ kind: 'session', session: 'other-2' });
});
test('a worker session is told from an operator session by name', () => {
  for (const name of ['worker-api-1', 'worker-a-9999', 'worker-0a-b-12']) expect(WORKER_SESSION_RE.test(name)).toBe(true);
  for (const name of ['worker-api', 'worker-api-0', 'worker-api-12345', 'worker--1', 'Worker-api-1', 'xworker-api-1', 'worker-api-1x']) expect(WORKER_SESSION_RE.test(name)).toBe(false);
});
test('a box\'s window panes are counted per session: a window object another session shares is not this session\'s panes', () => {
  const s = status();
  s.panes.push(...[1, 2, 3, 4].map((n) => ({ session: 'web', windowId: '@4', pane: `%${n + 10}`, index: n, active: false, zoomed: false, cmd: 'zsh' })));
  expect(liveOfStatus(s).windowsOf('api')).toEqual([
    { id: '@1', index: 0, active: true, panes: 1 },
    { id: '@4', index: 2, active: false, panes: 1 },
  ]);
  // a window with no pane row has no count: a window always has a pane, so none is a listing torn between calls
  expect(liveOfStatus(s).windowsOf('web')).toEqual([{ id: '@0', index: 0, active: true, panes: null }]);
});
test('a box answer lists its sessions, knows no windows of a session it does not have, and has no counts without the pane listing', () => {
  const live = liveOfStatus(status({ panes: undefined }));
  expect(live.sessions).toEqual(['api', 'web']);
  expect(live.windowsOf('api').map((w) => w.panes)).toEqual([null, null]);
  expect(live.windowsOf('nope')).toEqual([]);
});
test('the Host Shell\'s windows are grouped from its own session\'s panes, in front when any pane shows', () => {
  const place = (session, windowId, windowIndex, visible) => ({ session, windowId, windowIndex, windowName: 'zsh', paneIndex: 0, visible, focused: false, attached: true });
  const live = liveOfLocal({
    '%1': place('local', '@0', 0, false), '%2': place('local', '@0', 0, true), '%5': place('local', '@0', 0, false),
    '%3': place('local', '@3', 1, false),
    '%4': place('other', '@8', 5, true),
  });
  expect(live.sessions).toEqual(['local']);
  expect(live.windowsOf('local')).toEqual([
    { id: '@0', index: 0, active: true, panes: 3 },
    { id: '@3', index: 1, active: false, panes: 1 },
  ]);
  expect(live.windowsOf('other')).toEqual([]);
  expect(liveOfLocal({}).sessions).toEqual(['local']);
  expect(liveOfLocal({}).windowsOf('local')).toEqual([]);
});
test('a name is returned as it was written: no trimming, no markup made of it', () => {
  const odd = '  <b>x</b> & "y"  ';
  expect(noticeSentence({ kind: 'window', session: odd, index: 2, name: odd })).toBe(`Window 2 (${odd}) is not in ${odd}.`);
  expect(noticeChip({ kind: 'session', session: odd, on: odd, worker: false })).toBe(`${odd} gone`);
  expect(noticeSentence({ kind: 'session', session: odd, on: odd, worker: false })).toBe(`${odd} is not on this box. This pane is on ${odd}.`);
  expect(unreadLine([odd])).toBe(`${odd} did not answer. Its window and splits were not recorded.`);
  expect(droppedLine(odd, [odd], 0, 2)).toBe(`${odd}: ${odd} is no longer in Tmuxifier. 0 of 2 panes opened.`);
  const layout = { root: 'p1', panes: { p1: { ...SAVED, boxName: odd, session: odd, window: { index: 1, name: odd } } } };
  expect(previewOf(layout, () => null).title).toBe(odd);
  expect(previewOf(layout, () => odd)).toMatchObject({ title: odd, sub: `${odd} › 1 ${odd}` });
});
test('a card of four panes on three boxes, one pane on one box, and one that is only the Host Shell', () => {
  const at = (n) => new Date(n).toISOString();
  const four = { id: 'ly-4', name: 'Four', createdAt: at(0), updatedAt: at(0), root: row(['p1', row(['p2', 'p3', 'p4'])]), focused: 'p1',
    panes: { p1: { ...SAVED, box: 'a' }, p2: { ...SAVED, box: 'b', boxName: 'db01' }, p3: { ...SAVED, box: 'c', boxName: 'lab01' }, p4: { ...SAVED, box: 'a' } } };
  const all = [{ id: 'a', label: 'web01' }, { id: 'b', label: 'db01' }, { id: 'c', label: 'lab01' }];
  expect(cardOf(four, all, 2 * 86400000)).toEqual({ id: 'ly-4', name: 'Four', meta: '4 panes · 3 boxes · saved 2 days ago', goneBoxes: [], selectable: true });
  const one = { id: 'ly-1', name: 'One', createdAt: at(0), updatedAt: at(0), root: 'p1', focused: 'p1', panes: { p1: { ...SAVED, box: 'a' } } };
  expect(cardOf(one, all, 90000).meta).toBe('1 pane · 1 box · saved 1 min ago');
  const host = { ...one, panes: { p1: { box: '__local__', boxName: 'Host Shell', session: 'local', window: null, splits: null } } };
  expect(cardOf(host, [], 90000)).toMatchObject({ meta: '1 pane · 1 box · saved 1 min ago', goneBoxes: [], selectable: true });
});
test('a card with every box gone is not selectable, names each gone box once, and says no box is left', () => {
  const layout = { id: 'ly-2', name: 'Lab', createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(), root: row(['p1', 'p2', 'p3']), focused: 'p1',
    panes: { p1: { ...SAVED, box: 'x', boxName: 'lab01' }, p2: { ...SAVED, box: 'y', boxName: 'lab02' }, p3: { ...SAVED, box: 'x', boxName: 'lab01' } } };
  expect(cardOf(layout, [{ id: 'a', label: 'web01' }], 3 * 7 * 86400000)).toEqual({
    id: 'ly-2', name: 'Lab', meta: '3 panes · no box left · saved 3 weeks ago', goneBoxes: ['lab01', 'lab02'], selectable: false });
  // two of three boxes are left
  const three = { ...layout, root: row(['p1', 'p2', 'p3']), panes: { p1: { ...SAVED, box: 'x', boxName: 'lab01' }, p2: { ...SAVED, box: 'a' }, p3: { ...SAVED, box: 'b' } } };
  expect(cardOf(three, [{ id: 'a', label: 'web01' }, { id: 'b', label: 'db01' }], 0).meta).toBe('3 panes · 2 boxes left · saved just now');
});
test('a stamp that does not parse leaves the saved part out of a card, and the clock is only what is passed in', () => {
  const layout = { id: 'ly-3', name: 'Odd', createdAt: 'x', updatedAt: 'not a date', root: row(['p1', 'p2']), focused: 'p1',
    panes: { p1: { ...SAVED, box: 'a' }, p2: { ...SAVED, box: 'a' } } };
  const boxes = [{ id: 'a', label: 'web01' }];
  expect(cardOf(layout, boxes, 0).meta).toBe('2 panes · 1 box');
  expect(cardOf({ ...layout, updatedAt: '' }, boxes, 0).meta).toBe('2 panes · 1 box');
  expect(cardOf({ ...layout, updatedAt: new Date(60000).toISOString() }, boxes, 180000).meta).toBe('2 panes · 1 box · saved 2 min ago');
});
test('a preview follows the tree, keeps each split\'s orientation and ratios, and says where each pane was', () => {
  const layout = { root: row(['p1', col(['p2', 'p3'], [0.25, 0.75])], [0.6, 0.4]),
    panes: {
      p1: { ...SAVED, box: 'a', session: 'api', window: { index: 2, name: 'logs' }, splits: { panes: 2, shape: { dir: 'row', sizes: [0.5, 0.5], children: [true, true] } } },
      p2: { box: '__local__', boxName: 'Host Shell', session: 'local', window: null, splits: null },
      p3: { ...SAVED, box: 'gone', boxName: 'lab01', session: 'main', window: { index: 0, name: '' }, splits: { panes: 1, shape: true } },
    } };
  const labels = { a: 'web01' };
  const pv = previewOf(layout, (id) => labels[id] ?? null);
  expect(pv).toEqual({ kind: 'split', orientation: 'row', ratios: [0.6, 0.4], children: [
    { kind: 'cell', slot: 'p1', title: 'web01', sub: 'api › 2 logs', gone: false, shape: { dir: 'row', sizes: [0.5, 0.5], children: [true, true] } },
    { kind: 'split', orientation: 'column', ratios: [0.25, 0.75], children: [
      { kind: 'cell', slot: 'p2', title: 'Host Shell', sub: '', gone: false, shape: null },
      { kind: 'cell', slot: 'p3', title: 'lab01', sub: 'main › 0', gone: true, shape: true },
    ] },
  ] });
});
test('a preview cell\'s second line: session and window, session alone, and the Host Shell\'s window alone', () => {
  const cell = (pane, labelOf = () => 'web01') => previewOf({ root: 'p1', panes: { p1: pane } }, labelOf);
  expect(cell({ ...SAVED, window: { index: 2, name: 'logs' } }).sub).toBe('api › 2 logs');
  expect(cell({ ...SAVED, window: { index: 2, name: '' } }).sub).toBe('api › 2');
  expect(cell({ ...SAVED, window: null }).sub).toBe('api');
  // the title is the Host Shell's own word, whatever name the saved pane carries
  const host = { box: '__local__', boxName: 'this machine', session: 'local', window: { index: 1, name: 'zsh' }, splits: null };
  expect(cell(host, () => null)).toMatchObject({ title: 'Host Shell', sub: '1 zsh', gone: false });
  expect(cell({ ...host, window: null }, () => null)).toMatchObject({ title: 'Host Shell', sub: '', gone: false });
});
test('a preview reads the layout and changes none of it', () => {
  const layout = { root: row(['p1', 'p2']), panes: { p1: SAVED, p2: { ...SAVED, box: 'gone' } } };
  const before = JSON.stringify(layout);
  const pv = previewOf(layout, () => null);
  pv.ratios.push(9);
  expect(JSON.stringify(layout)).toBe(before);
});

// ---- what the server could not read is no answer, never a box with nothing on it ----

test('a status the server could not read is no answer, so a pane is pending and raises no notice', () => {
  // pane rows with no session rows: the server leaves `panes` out and sends no sessions (status.js tmuxState)
  const torn = { reachable: true, tmux: true, sessions: [] };
  expect(liveOfStatus(torn)).toBeNull();
  expect(judgePane(SAVED, liveOfStatus(torn), ctx)).toEqual({ pending: true, select: null, notice: null });
  // no session list at all, or one that is not a list
  expect(liveOfStatus({ reachable: true })).toBeNull();
  expect(liveOfStatus({ reachable: true, tmux: true, panes: [] })).toBeNull();
  expect(liveOfStatus({ reachable: true, tmux: true, sessions: 'api' })).toBeNull();
  expect(judgePane(SAVED, liveOfStatus({ reachable: true }), ctx).pending).toBe(true);
  // sessions without the pane listing are an answer: the sessions and windows were read, only the counts were not
  expect(liveOfStatus(status({ panes: undefined })).sessions).toEqual(['api', 'web']);
});
test('a box with no sessions at all is an answer, empty: the session it had is gone', () => {
  const empty = { reachable: true, tmux: true, sessions: [], panes: [] };
  const noTmux = { reachable: true, tmux: false, sessions: [], panes: [] };
  for (const s of [empty, noTmux]) {
    const live = liveOfStatus(s);
    expect(live.sessions).toEqual([]);
    expect(live.windowsOf('api')).toEqual([]);
    expect(judgePane(SAVED, live, ctx)).toEqual({ pending: false, select: null, notice: { kind: 'session', session: 'api', on: 'web', worker: false } });
    // the box's own session is the terminal's to create, as ever
    expect(judgePane({ ...SAVED, session: 'web' }, live, ctx)).toEqual({ pending: false, select: null, notice: null });
  }
});
test('a window list shorter than its session\'s own count was cut off: no window notice', () => {
  const s = status();
  s.sessions[0].windows = 3;                                   // three windows, one listed
  s.sessions[0].windowList = [{ id: '@1', index: 0, name: 'zsh', active: true }];
  expect(liveOfStatus(s).windowsOf('api')).toEqual([]);
  expect(judgePane(SAVED, liveOfStatus(s), ctx)).toEqual({ pending: false, select: null, notice: null });
  // the whole list, without the saved window, is the window notice
  s.sessions[0].windowList = [{ id: '@1', index: 0, name: 'zsh', active: true }, { id: '@2', index: 1, name: 'vim', active: false }, { id: '@3', index: 3, name: 'db', active: false }];
  expect(judgePane(SAVED, liveOfStatus(s), ctx).notice).toEqual({ kind: 'window', session: 'api', index: 2, name: 'logs' });
  // a session row with no usable count leaves the list as it is
  for (const windows of [undefined, NaN, null]) {
    s.sessions[0].windows = windows;
    s.sessions[0].windowList = [{ id: '@1', index: 0, name: 'zsh', active: true }];
    expect(judgePane(SAVED, liveOfStatus(s), ctx).notice).toEqual({ kind: 'window', session: 'api', index: 2, name: 'logs' });
  }
  // a list cut off in one session leaves the others judged: web has its one window listed in full
  const t = status();
  t.sessions[0].windows = 3;
  expect(judgePane({ ...SAVED, session: 'web', window: { index: 7, name: 'gone' }, splits: null }, liveOfStatus(t), ctx).notice)
    .toEqual({ kind: 'window', session: 'web', index: 7, name: 'gone' });
  expect(judgePane(SAVED, liveOfStatus(t), ctx)).toEqual({ pending: false, select: null, notice: null });
});
test('a window with no pane rows has no count and raises no splits notice; a count that is lower still does', () => {
  const s = status();
  s.panes = s.panes.filter((p) => p.windowId !== '@4');        // the saved window has no rows
  expect(liveOfStatus(s).windowsOf('api').map((w) => w.panes)).toEqual([1, null]);
  expect(judgePane({ ...SAVED, splits: { panes: 1, shape: null } }, liveOfStatus(s), ctx)).toEqual({ pending: false, select: '@4', notice: null });
  expect(judgePane(SAVED, liveOfStatus(s), ctx)).toEqual({ pending: false, select: '@4', notice: null });
  expect(judgePane(SAVED, liveOfStatus(status()), ctx).notice).toEqual({ kind: 'splits', live: 1, saved: 3 });
});
test('a preview of a slot the layout has no pane for is a cell that is gone, and a card does not count it', () => {
  const layout = { id: 'ly-5', name: 'Torn', createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(), root: row(['p1', 'p2']), focused: 'p1', panes: { p1: SAVED } };
  const pv = previewOf(layout, () => 'web01');
  expect(pv.children[0]).toMatchObject({ kind: 'cell', slot: 'p1', title: 'web01', gone: false });
  expect(pv.children[1]).toEqual({ kind: 'cell', slot: 'p2', title: '', sub: '', gone: true, shape: null });
  expect(cardOf(layout, [{ id: 'a', label: 'web01' }], 0).meta).toBe('1 pane · 1 box · saved just now');
});

test('the previous stage round-trips, prunes boxes that are gone, and is nothing when none is left', () => {
  const payload = JSON.stringify({ v: 3, root: { orientation: 'row', children: ['a#1', 'gone#1'], ratios: [0.5, 0.5] }, focusedId: 'gone#1', sessions: { 'a#1': 'api' } });
  expect(decodePrevious(encodePrevious(payload, 'Morning'), ['a'])).toEqual({ root: 'a#1', focusedId: 'a#1', sessions: { 'a#1': 'api' }, before: 'Morning' });
  expect(decodePrevious(encodePrevious(payload, null), [])).toBeNull();
  for (const raw of [null, '', 'not json', '{}']) expect(decodePrevious(raw, ['a'])).toBeNull();
});
test('two arrangements are the same when shape and sessions are, whatever the dividers', () => {
  const a = { root: { orientation: 'row', children: ['a#1', 'b#1'], ratios: [0.5, 0.5] }, sessions: { 'a#1': 'api' } };
  expect(sameArrangement(a, { ...a, root: { ...a.root, ratios: [0.7, 0.3] } })).toBe(true);
  expect(sameArrangement(a, { ...a, sessions: {} })).toBe(false);
  expect(sameArrangement(a, { root: null, sessions: {} })).toBe(false);
});
test('the words under the card', () => {
  expect(previousMeta(2, 'Morning')).toBe('2 panes · before Morning');
  expect(previousMeta(1, null)).toBe('1 pane · before the dashboard');
});
test('the previous stage is kept under its own key, from what serialize writes', () => {
  expect(PREVIOUS_STAGE_KEY).toBe('tmuxifier.previousStage');
  const root = row(['a#1', col(['b#2', '__local__#1'])], [0.6, 0.4]);
  expect(decodePrevious(encodePrevious(serialize(root, 'b#2', { 'b#2': 'logs' }), null), ['a', 'b', '__local__']))
    .toEqual({ root, focusedId: 'b#2', sessions: { 'b#2': 'logs' }, before: null });
});
test('what sessionStorage holds is untrusted: anything that is not a previous stage is nothing, and a decode never throws', () => {
  const stage = serialize('a#1', 'a#1', {});
  const wrap = (o) => JSON.stringify(o);
  for (const raw of [
    'null', '[]', '42', '"text"', wrap({ stage: 5, before: null }), wrap({ before: null }),
    wrap({ stage: 'not json', before: null }), wrap({ stage: stage, before: 7 }), wrap({ stage: stage, before: {} }),
    wrap({ stage: JSON.stringify({ v: 2, root: 'a', focusedId: 'a' }), before: null }),
    wrap({ stage: JSON.stringify({ v: 3, root: null, focusedId: null, sessions: {} }), before: null }),
    wrap({ stage: JSON.stringify({ v: 3, root: { orientation: 'diagonal', children: ['a#1'] } }), before: null }),
    wrap({ stage: JSON.stringify({ v: 3, root: row(['a#1', 'a#1']) }), before: null }),
    wrap({ stage: JSON.stringify({ v: 3, root: row(['a#1', 'a']) }), before: null }),
    wrap({ stage: JSON.stringify({ v: 3, root: 'a#0' }), before: null }),
  ]) {
    expect(() => decodePrevious(raw, ['a'])).not.toThrow();
    expect(decodePrevious(raw, ['a'])).toBeNull();
  }
});
test('a previous stage keeps a session only for a pane in the tree, and only one the stage accepts as an override', () => {
  const sessions = { 'a#1': 'api', 'a#2': 'bad name', 'b#1': 'web', 'gone#1': 'db', 'x#9': 'x', 'a#3': 7 };
  const payload = JSON.stringify({ v: 3, root: row(['a#1', 'a#2', 'b#1', 'gone#1']), focusedId: 'b#1', sessions });
  expect(decodePrevious(encodePrevious(payload, 'Lab'), ['a', 'b'])?.sessions).toEqual({ 'a#1': 'api', 'b#1': 'web' });
  const long = JSON.stringify({ v: 3, root: 'a#1', focusedId: 'a#1', sessions: { 'a#1': 'x'.repeat(65) } });
  expect(decodePrevious(encodePrevious(long, null), ['a'])?.sessions).toEqual({});
});
test('the name a previous stage was replaced by is cut to the layout name limit', () => {
  const stage = serialize('a#1', 'a#1', {});
  expect(decodePrevious(encodePrevious(stage, 'n'.repeat(60)), ['a'])?.before).toBe('n'.repeat(48));
  expect(decodePrevious(encodePrevious(stage, 'Morning'), ['a'])?.before).toBe('Morning');
});
test('two arrangements differ by a leaf, its place, its orientation or a session it shows', () => {
  const a = { root: row(['a#1', col(['b#1', 'c#1'])]), sessions: { 'b#1': 'logs' } };
  expect(sameArrangement(a, { root: row(['a#1', col(['b#1', 'c#1'], [0.3, 0.7])], [0.8, 0.2]), sessions: { 'b#1': 'logs' } })).toBe(true);
  expect(sameArrangement(a, { root: row(['a#1', col(['c#1', 'b#1'])]), sessions: a.sessions })).toBe(false);
  expect(sameArrangement(a, { root: row(['a#1', row(['b#1', 'c#1'])]), sessions: a.sessions })).toBe(false);
  expect(sameArrangement(a, { root: col(['a#1', col(['b#1', 'c#1'])]), sessions: a.sessions })).toBe(false);
  expect(sameArrangement(a, { root: row(['a#2', col(['b#1', 'c#1'])]), sessions: a.sessions })).toBe(false);
  expect(sameArrangement(a, { root: row(['a#1', 'b#1']), sessions: a.sessions })).toBe(false);
  expect(sameArrangement(a, { ...a, sessions: { 'b#1': 'web' } })).toBe(false);
  expect(sameArrangement(a, { ...a, sessions: { 'b#1': 'logs', 'a#1': 'api' } })).toBe(false);
  // A session of a pane that is not in the tree is not part of the arrangement.
  expect(sameArrangement(a, { ...a, sessions: { 'b#1': 'logs', 'z#1': 'api' } })).toBe(true);
  expect(sameArrangement({ root: null, sessions: {} }, { root: null, sessions: {} })).toBe(false);
});
test('a Previous stage kept by going back says so, by a flag of its own and never by a name', () => {
  // The words: the flag picks the third wording, whatever `before` holds.
  expect(previousMeta(1, null, true)).toBe('1 pane · before going back');
  expect(previousMeta(2, 'Morning', true)).toBe('2 panes · before going back');
  expect(previousMeta(2, 'Morning', false)).toBe('2 panes · before Morning');
  // The round trip: kept by going back reads `back: true`; kept otherwise has no `back` at all.
  const stage = serialize('a#1', 'a#1', {});
  expect(JSON.parse(encodePrevious(stage, null, true)).back).toBe(true);
  expect(decodePrevious(encodePrevious(stage, null, true), ['a'])).toEqual({ root: 'a#1', focusedId: 'a#1', sessions: {}, before: null, back: true });
  expect(decodePrevious(encodePrevious(stage, 'Morning'), ['a'])).not.toHaveProperty('back');
  expect(decodePrevious(encodePrevious(stage, 'Morning', false), ['a'])).not.toHaveProperty('back');
  // Anything but `true` stored reads as absent, and the rest of the value is read as ever.
  for (const back of [false, 'true', 1, null, {}, [true]]) {
    expect(decodePrevious(JSON.stringify({ stage, before: null, back }), ['a'])).toEqual({ root: 'a#1', focusedId: 'a#1', sessions: {}, before: null });
  }
});
test('the sessions an arrangement shows: a pane\'s pick, else its box\'s own, and the Host Shell\'s own', () => {
  const root = row(['a#1', 'a#2', 'b#1', '__local__#1']);
  const own = (box) => ({ a: 'web', b: 'main' })[box];
  expect(shownSessions(root, { 'a#2': 'api', 'z#1': 'gone' }, own)).toEqual({ 'a#1': 'web', 'a#2': 'api', 'b#1': 'main', '__local__#1': 'local' });
  expect(shownSessions('__local__#1', { '__local__#1': 'api' }, own)).toEqual({ '__local__#1': 'local' });
  expect(shownSessions(null, { 'a#1': 'api' }, own)).toEqual({});
  // A pane with no pick and a pane whose pick is its box's own session are one arrangement; a pane
  // on another session is not.
  const plain = { root, sessions: shownSessions(root, {}, own) };
  expect(sameArrangement(plain, { root, sessions: shownSessions(root, { 'a#1': 'web', 'b#1': 'main' }, own) })).toBe(true);
  expect(sameArrangement(plain, { root, sessions: shownSessions(root, { 'a#1': 'api' }, own) })).toBe(false);
});
test('a stored value too long, too deep or too large for a stage is nothing, and reading it never throws', () => {
  const wrap = (stageJson) => JSON.stringify({ stage: stageJson, before: null });
  const stageWith = (rootJson) => `{"v":3,"root":${rootJson},"focusedId":null,"sessions":{}}`;
  const nested = '{"orientation":"row","ratios":[0.5,0.5],"children":["a#1",'.repeat(5000) + '"a#2"' + ']}'.repeat(5000);
  const chain = '{"orientation":"row","ratios":[1],"children":['.repeat(5000) + '"a#1"' + ']}'.repeat(5000);
  const five = JSON.stringify(row(['a#1', 'a#2', 'a#3', 'a#4', 'a#5']));
  const fiveOneGone = JSON.stringify(row(['a#1', 'a#2', 'a#3', 'a#4', 'gone#1']));
  const secondHost = JSON.stringify(row(['a#1', '__local__#2']));
  for (const raw of [wrap(stageWith(nested)), wrap(stageWith(chain)), wrap(stageWith(five)), wrap(stageWith(fiveOneGone)), wrap(stageWith(secondHost))]) {
    expect(() => decodePrevious(raw, ['a', '__local__'])).not.toThrow();
    expect(decodePrevious(raw, ['a', '__local__'])).toBeNull();
  }
  // The length bound: a value one character over it is nothing before it is parsed; at it, it is read.
  expect(PREVIOUS_STAGE_MAX).toBe(8192);
  const stage = serialize('a#1', 'a#1', {});
  const base = encodePrevious(stage, '').length;
  const at = encodePrevious(stage, 'x'.repeat(8192 - base));
  expect(at.length).toBe(8192);
  expect(decodePrevious(at, ['a'])).toEqual({ root: 'a#1', focusedId: 'a#1', sessions: {}, before: 'x'.repeat(48) });
  expect(decodePrevious(encodePrevious(stage, 'x'.repeat(8193 - base)), ['a'])).toBeNull();
  // Four panes and the Host Shell's one pane are a stage.
  expect(decodePrevious(wrap(stageWith(JSON.stringify(row(['a#1', 'a#2', 'a#3', '__local__#1'])))), ['a', '__local__'])?.root)
    .toEqual(row(['a#1', 'a#2', 'a#3', '__local__#1']));
});
test('the layout name limit is the server\'s', async () => {
  const { MAX_LAYOUT_NAME } = await import('../src/server/layoutStore.js');
  expect(LAYOUT_NAME_MAX).toBe(MAX_LAYOUT_NAME);
});

// A key refused with 409 `layout changed`: the layout was rewritten since this tab read it (a
// replace in another tab, or a rename that did not go through this tab's manager).
test('layoutChangedLine names the layout and says to select it again, the name as it was written', () => {
  expect(layoutChangedLine('Morning')).toBe('Morning was changed since it was selected. Select it again.');
  const odd = '  <b>x</b> & "y"  ';
  expect(layoutChangedLine(odd)).toBe(`${odd} was changed since it was selected. Select it again.`);
});

// Whether a rename's answer still holds the stage the manager listed: only then may the notices of
// the layout take the answer's stamp. Key order does not matter (a record read back from the file
// can list its keys in another order); any value of the tree or of a pane does.
test('sameStage compares the tree and every pane, and nothing else', () => {
  const tree = { orientation: 'row', children: ['p1', 'p2'], ratios: [0.5, 0.5] };
  const a = { id: 'ly-1', name: 'A', createdAt: 't0', updatedAt: 't1', root: tree, focused: 'p1', panes: { p1: { ...SAVED }, p2: { ...SAVED, session: 'web' } } };
  const reordered = { panes: { p2: { session: 'web', ...SAVED, ...{ session: 'web' } }, p1: Object.fromEntries(Object.entries(SAVED).reverse()) }, root: { ratios: [0.5, 0.5], children: ['p1', 'p2'], orientation: 'row' } };
  expect(sameStage(a, { ...a, name: 'B', updatedAt: 't2' })).toBe(true);
  expect(sameStage(a, { ...a, ...reordered })).toBe(true);
  expect(sameStage(a, { ...a, focused: 'p2' })).toBe(true);
  expect(sameStage(a, { ...a, root: { ...tree, ratios: [0.4, 0.6] } })).toBe(false);
  expect(sameStage(a, { ...a, root: 'p1', panes: { p1: { ...SAVED } } })).toBe(false);
  expect(sameStage(a, { ...a, panes: { ...a.panes, p2: { ...SAVED, session: 'api' } } })).toBe(false);
  expect(sameStage(a, { ...a, panes: { ...a.panes, p1: { ...SAVED, window: { index: 9, name: 'x' } } } })).toBe(false);
  expect(sameStage(a, { ...a, panes: { ...a.panes, p1: { ...SAVED, splits: null } } })).toBe(false);
  expect(sameStage(a, { ...a, panes: { ...a.panes, p3: { ...SAVED } } })).toBe(false);
});

// A select that finds none of its boxes left: a layout's, and the Previous stage card's.
test('noBoxLeftLine names what was selected, the name as it was written', () => {
  expect(noBoxLeftLine('Old lab')).toBe('Old lab: none of its boxes is in Tmuxifier any more.');
  expect(noBoxLeftLine('Previous stage')).toBe('Previous stage: none of its boxes is in Tmuxifier any more.');
  const odd = '  <b>x</b> & "y"  ';
  expect(noBoxLeftLine(odd)).toBe(`${odd}: none of its boxes is in Tmuxifier any more.`);
});
