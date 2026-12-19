import { test, expect } from 'vitest';
import { draftOfStage, stageMatches, planSelect, SLOTS } from '../src/web/layoutsView.ts';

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

// ---- beyond the brief: the rules of planSelect the tests above do not reach ----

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
