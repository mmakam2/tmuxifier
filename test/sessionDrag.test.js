import { test, expect } from 'vitest';
import { SESSION_DRAG_TYPE, decodeSessionDrag, encodeSessionDrag, planSessionDrop } from '../src/web/sessionDrag.ts';
import { sessionInstance } from '../src/web/agentSwitcherCommit.ts';

const input = (target, panes, parked, sess) => ({ target, panes, parked, sessionOf: (iid) => sess[iid] ?? 'web' });
const plan = (target, panes, parked, sess, zone, maxPanes = 4) =>
  planSessionDrop({ ...input(target, panes, parked, sess), zone, maxPanes });

const RIGHT = { kind: 'stage-edge', edge: 'right' };

// ── the payload ──────────────────────────────────────────────────────────────

test('the payload has its own type, so a box drop never reads it', () => {
  expect(SESSION_DRAG_TYPE).toBe('text/x-tmuxifier-session');
});

test('a payload round-trips its box and pane', () => {
  expect(decodeSessionDrag(encodeSessionDrag('box-1', '%12'))).toEqual({ boxId: 'box-1', pane: '%12' });
  expect(decodeSessionDrag(encodeSessionDrag('__local__', '%0'))).toEqual({ boxId: '__local__', pane: '%0' });
});

test('anything that is not a box and a tmux pane id decodes to nothing', () => {
  for (const raw of [
    undefined, null, '', 'box-1', '{', 'null', '[]', '["box-1"]', '["box-1","%1","extra"]',
    '{"boxId":"box-1","pane":"%1"}', '[1,"%1"]', '["box-1",1]', '["","%1"]',
    '["box-1","1"]', '["box-1","%"]', '["box-1","%1x"]', '["box-1","%1 "]', '["box-1","@1"]',
    `["box-1","%${'1'.repeat(11)}"]`, `["${'b'.repeat(129)}","%1"]`,
  ]) expect(decodeSessionDrag(raw), String(raw)).toBeNull();
});

// ── which pane instance a drag carries (the zones are gated by it) ───────────

test('a docked pane already on the session is the one in flight', () => {
  expect(sessionInstance(input({ boxId: 'x', session: 't2' }, ['x#1', 'x#2'], [], { 'x#1': 't1', 'x#2': 't2' })))
    .toEqual({ iid: 'x#2', docked: true, resetTab: false });
});

test('the Host Shell has one session: its docked pane is the one in flight', () => {
  expect(sessionInstance(input({ boxId: '__local__', session: 'local' }, ['x#1', '__local__#1'], [], {})))
    .toEqual({ iid: '__local__#1', docked: true, resetTab: false });
  expect(sessionInstance(input({ boxId: '__local__', session: 'local' }, ['x#1'], [], {})))
    .toEqual({ iid: '__local__#1', docked: false, resetTab: false });
});

test('a parked terminal on the session is reused, lowest ordinal first', () => {
  expect(sessionInstance(input({ boxId: 'x', session: 't2' }, ['y#1'], ['x#3', 'x#2'], { 'x#2': 't2', 'x#3': 't2' })))
    .toEqual({ iid: 'x#2', docked: false, resetTab: false });
});

test('otherwise the next ordinal the stage does not hold; a parked terminal there on another session is reset', () => {
  expect(sessionInstance(input({ boxId: 'x', session: 't2' }, ['y#1'], [], {})))
    .toEqual({ iid: 'x#1', docked: false, resetTab: false });
  expect(sessionInstance(input({ boxId: 'x', session: 't2' }, ['x#1'], [], { 'x#1': 't1' })))
    .toEqual({ iid: 'x#2', docked: false, resetTab: false });
  expect(sessionInstance(input({ boxId: 'x', session: 't2' }, ['y#1'], ['x#1'], { 'x#1': 't1' })))
    .toEqual({ iid: 'x#1', docked: false, resetTab: true });
});

// ── what a drop does ─────────────────────────────────────────────────────────

test('an edge drop of a session no pane shows docks a new pane there', () => {
  expect(plan({ boxId: 'x', session: 't2' }, ['y#1'], [], {}, RIGHT))
    .toEqual({ kind: 'dock', iid: 'x#1', resetTab: false, drop: RIGHT });
  const edge = { kind: 'pane-edge', paneId: 'y#1', edge: 'bottom' };
  expect(plan({ boxId: 'x', session: 't2' }, ['y#1'], [], {}, edge))
    .toEqual({ kind: 'dock', iid: 'x#1', resetTab: false, drop: edge });
});

test('a box already docked on another session gets a second pane, never a re-pointed first one', () => {
  expect(plan({ boxId: 'x', session: 't2' }, ['x#1'], [], { 'x#1': 't1' }, RIGHT))
    .toEqual({ kind: 'dock', iid: 'x#2', resetTab: false, drop: RIGHT });
});

test('an edge drop on a full stage adds nothing', () => {
  expect(plan({ boxId: 'x', session: 't2' }, ['a#1', 'b#1', 'c#1', 'd#1'], [], {}, RIGHT)).toEqual({ kind: 'none' });
  expect(plan({ boxId: 'x', session: 't2' }, ['a#1', 'b#1'], [], {}, RIGHT, 2)).toEqual({ kind: 'none' });
});

test('a full stage still moves the pane that already shows the session', () => {
  expect(plan({ boxId: 'x', session: 't2' }, ['a#1', 'b#1', 'c#1', 'x#1'], [], { 'x#1': 't2' }, RIGHT))
    .toEqual({ kind: 'move', iid: 'x#1', drop: RIGHT });
});

test('the middle of a pane of another box: that pane is replaced', () => {
  expect(plan({ boxId: 'x', session: 't2' }, ['y#1', 'z#1'], [], {}, { kind: 'replace', paneId: 'z#1' }))
    .toEqual({ kind: 'replace', occupant: 'z#1', iid: 'x#1', resetTab: false });
  // A full stage too: a replace adds no pane.
  expect(plan({ boxId: 'x', session: 't2' }, ['a#1', 'b#1', 'c#1', 'd#1'], [], {}, { kind: 'replace', paneId: 'c#1' }))
    .toEqual({ kind: 'replace', occupant: 'c#1', iid: 'x#1', resetTab: false });
});

test('the middle of a pane of the same box on another session: that pane is pointed at the session', () => {
  expect(plan({ boxId: 'x', session: 't2' }, ['y#1', 'x#1'], [], { 'x#1': 't1' }, { kind: 'replace', paneId: 'x#1' }))
    .toEqual({ kind: 'switch', paneId: 'x#1' });
  // Even with a parked terminal on the session, as the agent switcher decides.
  expect(plan({ boxId: 'x', session: 't2' }, ['x#1'], ['x#2'], { 'x#1': 't1', 'x#2': 't2' }, { kind: 'replace', paneId: 'x#1' }))
    .toEqual({ kind: 'switch', paneId: 'x#1' });
});

test('a session a docked pane shows is moved, never opened twice', () => {
  const edge = { kind: 'pane-edge', paneId: 'y#1', edge: 'left' };
  expect(plan({ boxId: 'x', session: 't2' }, ['y#1', 'x#1'], [], { 'x#1': 't2' }, edge))
    .toEqual({ kind: 'move', iid: 'x#1', drop: edge });
  expect(plan({ boxId: 'x', session: 't2' }, ['y#1', 'x#1'], [], { 'x#1': 't2' }, { kind: 'replace', paneId: 'y#1' }))
    .toEqual({ kind: 'swap', iid: 'x#1', with: 'y#1' });
});

test('dropped on the pane that already shows it: only the focus moves there', () => {
  expect(plan({ boxId: 'x', session: 't2' }, ['y#1', 'x#1'], [], { 'x#1': 't2' }, { kind: 'replace', paneId: 'x#1' }))
    .toEqual({ kind: 'focus', paneId: 'x#1' });
  expect(plan({ boxId: 'x', session: 't2' }, ['y#1', 'x#1'], [], { 'x#1': 't2' }, { kind: 'pane-edge', paneId: 'x#1', edge: 'top' }))
    .toEqual({ kind: 'focus', paneId: 'x#1' });
});

test('the Host Shell only ever moves or docks its one pane', () => {
  expect(plan({ boxId: '__local__', session: 'local' }, ['x#1'], [], {}, RIGHT))
    .toEqual({ kind: 'dock', iid: '__local__#1', resetTab: false, drop: RIGHT });
  expect(plan({ boxId: '__local__', session: 'local' }, ['x#1', '__local__#1'], [], {}, { kind: 'replace', paneId: 'x#1' }))
    .toEqual({ kind: 'swap', iid: '__local__#1', with: 'x#1' });
});

test('a zone naming a pane that has left the stage does nothing', () => {
  expect(plan({ boxId: 'x', session: 't2' }, ['y#1'], [], {}, { kind: 'replace', paneId: 'gone#1' })).toEqual({ kind: 'none' });
  expect(plan({ boxId: 'x', session: 't2' }, ['y#1'], [], {}, { kind: 'pane-edge', paneId: 'gone#1', edge: 'left' })).toEqual({ kind: 'none' });
});

test('an empty stage takes an edge drop as its first pane', () => {
  expect(plan({ boxId: 'x', session: 't2' }, [], [], {}, RIGHT))
    .toEqual({ kind: 'dock', iid: 'x#1', resetTab: false, drop: RIGHT });
});
