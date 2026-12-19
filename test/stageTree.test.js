import { test, expect } from 'vitest';
import { sanitizeStageTree, leavesOf, LAYOUT_SLOTS, MIN_RATIO } from '../src/server/stageTree.js';
import { restore, MIN_RATIO as WEB_MIN_RATIO } from '../src/web/stageLayout.ts';

const row = (children, ratios) => ({ orientation: 'row', children, ratios });
const col = (children, ratios) => ({ orientation: 'column', children, ratios });
const web = (root) => restore(JSON.stringify({ v: 3, root, focusedId: null, sessions: {} }), [...LAYOUT_SLOTS]).root;

test('the server normalizes a tree exactly as the web client does', () => {
  const cases = [
    'p1',
    row(['p1', 'p2'], [0.5, 0.5]),
    row(['p1', col(['p2', 'p3'], [0.3, 0.7])], [0.4, 0.6]),
    row(['p1', row(['p2', 'p3'], [0.5, 0.5])], [0.5, 0.5]),   // a same-way child merges into its parent
    row(['p1'], [1]),                                          // one child collapses
    row(['p1', 'p2'], [0.9, 0.1]),                             // a ratio under the floor falls back to even
    row(['p1', 'p2'], 'nope'),
  ];
  for (const c of cases) expect(sanitizeStageTree(c)).toEqual(web(c));
  expect(MIN_RATIO).toBe(WEB_MIN_RATIO);
});
test('only slot keys are leaves, each at most once, and at most four', () => {
  expect(sanitizeStageTree('web01#1')).toBeNull();
  expect(sanitizeStageTree(row(['p1', 'p1'], [0.5, 0.5]))).toBeNull();
  expect(sanitizeStageTree(row(['p1', 'p5'], [0.5, 0.5]))).toBeNull();
});
test('a shape that is not a tree is refused', () => {
  for (const bad of [null, undefined, 42, {}, { orientation: 'diagonal', children: ['p1', 'p2'] }, row([], [])]) {
    expect(sanitizeStageTree(bad)).toBeNull();
  }
});
test('leavesOf walks depth first', () => {
  expect(leavesOf(sanitizeStageTree(row(['p2', col(['p1', 'p3'], [0.5, 0.5])], [0.5, 0.5])))).toEqual(['p2', 'p1', 'p3']);
});

test('the four slots fit and a fifth leaf cannot, however it is nested', () => {
  const four = row(['p1', col(['p2', row(['p3', 'p4'], [0.5, 0.5])], [0.5, 0.5])], [0.5, 0.5]);
  expect(leavesOf(sanitizeStageTree(four)).sort()).toEqual(['p1', 'p2', 'p3', 'p4']);
  expect(sanitizeStageTree(row(['p1', 'p2', 'p3', 'p4', 'p5'], [0.2, 0.2, 0.2, 0.2, 0.2]))).toBeNull();
  // the same slot reached through two branches is still a duplicate
  expect(sanitizeStageTree(row(['p1', col(['p2', 'p1'], [0.5, 0.5])], [0.5, 0.5]))).toBeNull();
});

test('a leaf that is not a string is refused', () => {
  for (const leaf of [1, true, null, ['p1'], undefined]) {
    expect(sanitizeStageTree(row(['p1', leaf], [0.5, 0.5]))).toBeNull();
  }
});

test('the ratios of a normalized split sum to one, rounded to four decimals', () => {
  const t = sanitizeStageTree(row(['p1', 'p2', 'p3'], [1, 1, 1]));
  expect(t.ratios).toEqual([0.3333, 0.3333, 0.3333]);
  const merged = sanitizeStageTree(row(['p1', row(['p2', 'p3'], [0.25, 0.75])], [0.5, 0.5]));
  expect(merged.ratios).toEqual([0.5, 0.125, 0.375]);
});

test('the allowed slots are the second argument', () => {
  expect(sanitizeStageTree(row(['a', 'b'], [0.5, 0.5]), ['a', 'b'])).toEqual(row(['a', 'b'], [0.5, 0.5]));
  expect(sanitizeStageTree('p1', ['a', 'b'])).toBeNull();
});

test('the result shares nothing with the input', () => {
  const input = row(['p1', 'p2'], [0.5, 0.5]);
  const out = sanitizeStageTree(input);
  out.children.push('p3');
  out.ratios[0] = 0;
  expect(input).toEqual(row(['p1', 'p2'], [0.5, 0.5]));
});

test('the server rounds ratios, floors them and tolerates their sum exactly as the web client does', () => {
  const cases = [
    row(['p1', 'p2', 'p3'], [1, 1, 1]),                    // thirds: rounding to four decimals
    row(['p1', 'p2', 'p3'], [0.3333, 0.3333, 0.3334]),     // already four decimals, sums to 1
    row(['p1', 'p2'], [0.1995, 0.8005]),                   // just above the floor (MIN_RATIO - 0.001): kept
    row(['p1', 'p2'], [0.199, 0.801]),                     // on the floor
    row(['p1', 'p2'], [0.1985, 0.8015]),                   // just under the floor: even split
    row(['p1', 'p2'], [0.505, 0.5]),                       // sums to 1.005, within the tolerance: rescaled
    row(['p1', 'p2'], [0.5, 0.505]),
    row(['p1', 'p2'], [0.505, 0.505]),                     // sums to 1.01, on the tolerance edge
    row(['p1', 'p2'], [0.52, 0.5]),                        // sums to 1.02, outside it: even split
    col([row(['p1', 'p2'], [0.3333, 0.6667]), row(['p3', 'p4'], [0.45, 0.56])], [0.4, 0.6]),
    row(['p1', col(['p2', row(['p3', 'p4'], [0.3, 0.7])], [0.55, 0.45])], [0.35, 0.65]),
  ];
  for (const c of cases) expect(sanitizeStageTree(c)).toEqual(web(c));
});

test('it never throws: a tree too deep for the stack and a cycle are refused', () => {
  let deep = 'p1';
  for (let i = 0; i < 200000; i += 1) deep = { orientation: i % 2 ? 'row' : 'column', children: [deep, 'p2'], ratios: [0.5, 0.5] };
  expect(() => sanitizeStageTree(deep)).not.toThrow();
  expect(sanitizeStageTree(deep)).toBeNull();
  const loop = { orientation: 'row', children: ['p1'], ratios: [1] };
  loop.children.push(loop);
  expect(sanitizeStageTree(loop)).toBeNull();
  expect(sanitizeStageTree('p1', 42)).toBeNull();
});
