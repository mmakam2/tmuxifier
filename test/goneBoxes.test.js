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

const seen = (...ids) => new Set(ids);

test('statusLostBox is true when a listed box that a status has had is missing from this read', () => {
  expect(statusLostBox(['a', 'b'], seen('a', 'b'), { a: {} })).toBe(true);
});

test('statusLostBox is false while every listed box a status has had still has its entry', () => {
  expect(statusLostBox(['a', 'b'], seen('a', 'b'), { a: {}, b: {} })).toBe(false);
  expect(statusLostBox([], seen('a'), {})).toBe(false);
});

test('statusLostBox is false for a box no status has had yet: one just added is not swept', () => {
  expect(statusLostBox(['a', 'new'], seen('a'), { a: {} })).toBe(false);
});

test('statusLostBox ignores a missing entry of a box this tab does not list', () => {
  // This tab removed it itself and read its list again before the status dropped the entry.
  expect(statusLostBox(['a'], seen('a', 'removedHere'), { a: {} })).toBe(false);
});

test('statusLostBox is a state, not an edge: it holds at every read until the list or the status changes', () => {
  // The list re-read it asked for failed, so the box is still listed: the next read asks again.
  const listed = ['a', 'b'];
  const had = seen('a', 'b');
  expect(statusLostBox(listed, had, { a: {} })).toBe(true);
  expect(statusLostBox(listed, had, { a: {} })).toBe(true);
  // The re-read went through and the box is no longer listed.
  expect(statusLostBox(['a'], had, { a: {} })).toBe(false);
});

test('statusLostBox sees a removal made while a restarted server had no status yet', () => {
  // After a restart the status is empty until the first sweep ends. Every box looks lost then
  // (the re-read finds them all listed and closes nothing), and the box removed meanwhile still
  // looks lost once the sweep has answered for the others.
  const listed = ['a', 'b'];
  const had = seen('a', 'b');
  expect(statusLostBox(listed, had, {})).toBe(true);
  expect(statusLostBox(listed, had, { a: {} })).toBe(true);
});

test('statusLostBox reads own entries only: a box id is not looked up on the prototype', () => {
  expect(statusLostBox(['toString'], seen('toString'), {})).toBe(true);
  expect(statusLostBox(['toString'], seen('toString'), { toString: {} })).toBe(false);
  expect(statusLostBox(['constructor'], seen(), {})).toBe(false);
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
