import { test, expect } from 'vitest';
import { goneBoxPanes, statusLostBox, goneBoxesLine } from '../src/web/goneBoxes.ts';

// A box removed in another tab or browser: which panes of this tab it takes with it, how the tab
// notices by itself, and the one line it says. What the stage does with the answer is main.ts's
// (test/e2e/goneBoxes.spec.ts).

test('goneBoxPanes names the panes whose box is no longer known, in the order given', () => {
  expect(goneBoxPanes(['a#1', 'b#1', 'a#2', 'c#1'], ['b'])).toEqual(['a#1', 'a#2', 'c#1']);
});

test('goneBoxPanes leaves every pane of a known box, whatever its ordinal', () => {
  expect(goneBoxPanes(['a#1', 'a#2', '__local__#1'], ['a', '__local__'])).toEqual([]);
  expect(goneBoxPanes([], ['a'])).toEqual([]);
});

test('goneBoxPanes knows a box by its whole id, never by a prefix of it', () => {
  expect(goneBoxPanes(['web#1', 'web2#1'], ['web2'])).toEqual(['web#1']);
  expect(goneBoxPanes(['web2#1'], ['web'])).toEqual(['web2#1']);
});

test('statusLostBox is true when a listed box had an entry in the read before and has none now', () => {
  expect(statusLostBox(['a', 'b'], { a: {}, b: {} }, { a: {} })).toBe(true);
});

test('statusLostBox is false while every listed box that had an entry still has one', () => {
  expect(statusLostBox(['a', 'b'], { a: {}, b: {} }, { a: {}, b: {} })).toBe(false);
  expect(statusLostBox([], { a: {} }, {})).toBe(false);
});

test('statusLostBox is false for a box that never had an entry: one just added is not yet swept', () => {
  expect(statusLostBox(['a', 'new'], { a: {} }, { a: {} })).toBe(false);
});

test('statusLostBox ignores an entry lost for a box this tab does not list', () => {
  // This tab removed it itself and read its list again before the status dropped the entry.
  expect(statusLostBox(['a'], { a: {}, removedHere: {} }, { a: {} })).toBe(false);
});

test('statusLostBox reads own entries only: a box id is not looked up on the prototype', () => {
  expect(statusLostBox(['toString'], {}, {})).toBe(false);
  expect(statusLostBox(['constructor'], { constructor: {} }, {})).toBe(true);
});

test('goneBoxesLine says which box left and what happened to its pane', () => {
  expect(goneBoxesLine(['db-primary'], 1)).toBe('db-primary is no longer in Tmuxifier. Its pane was closed.');
});

test('goneBoxesLine counts panes, not boxes, for one box with several panes', () => {
  expect(goneBoxesLine(['db-primary'], 2)).toBe('db-primary is no longer in Tmuxifier. Its panes were closed.');
});

test('goneBoxesLine names every box that left', () => {
  expect(goneBoxesLine(['db-primary', 'cache'], 3)).toBe('db-primary, cache are no longer in Tmuxifier. Their panes were closed.');
});

test('goneBoxesLine still says why when no name is known', () => {
  expect(goneBoxesLine([], 1)).toBe('A box is no longer in Tmuxifier. Its pane was closed.');
  expect(goneBoxesLine([], 2)).toBe('A box is no longer in Tmuxifier. Its panes were closed.');
});
