import { test, expect } from 'vitest';
import { parseWindowLayout, isWindowLayout, LAYOUT_MAX_LEN, LAYOUT_MAX_PANES } from '../src/server/tmuxLayout.js';

const THREE = '21be,200x50,0,0{100x50,0,0,0,99x50,101,0[99x25,101,0,1,99x24,101,26,2]}';

test('a three-pane arrangement parses into a row holding a column', () => {
  expect(parseWindowLayout(THREE, 3)).toEqual({
    dir: 'row', sizes: [0.5025, 0.4975],
    children: [true, { dir: 'column', sizes: [0.5102, 0.4898], children: [true, true] }],
  });
});
test('one pane is a leaf, and a plain column keeps its proportions', () => {
  expect(parseWindowLayout('ac9d,200x50,0,0,0', 1)).toBe(true);
  expect(parseWindowLayout('a8ad,200x50,0,0[200x12,0,0,0,200x12,0,13,4,200x24,0,26,3]', 3))
    .toEqual({ dir: 'column', sizes: [0.25, 0.25, 0.5], children: [true, true, true] });
});
test('the cell count must equal the pane count, and the count must be a whole number from 1 to 32', () => {
  for (const n of [2, 4, 0, 33, 3.5, '3', null, undefined]) expect(parseWindowLayout(THREE, n)).toBeNull();
  expect(LAYOUT_MAX_PANES).toBe(32);
});
test('anything that is not an arrangement is refused', () => {
  const bad = ['abcd,10x10,0,0;touch /tmp/x', '21be,200x50,0,0{100x50,0,0,0', '21BE,200x50,0,0,0', '200x50,0,0,0',
    "21be,200x50,0,0,0'", THREE + '}', '', 42, null, undefined, 'a'.repeat(LAYOUT_MAX_LEN + 1)];
  for (const s of bad) expect(isWindowLayout(s, 1)).toBe(false);
});
test('the length limit is 1024 characters, whatever the grammar says', () => {
  const padded = (n) => `ac9d,${'0'.repeat(n - 17)}200x50,0,0,0`;   // a valid one-pane string of n characters
  expect(LAYOUT_MAX_LEN).toBe(1024);
  expect(padded(1024)).toHaveLength(1024);
  expect(isWindowLayout(padded(1024), 1)).toBe(true);
  expect(isWindowLayout(padded(1025), 1)).toBe(false);
});

test('numbers are decimal whatever their leading zeros', () => {
  expect(parseWindowLayout('21be,0200x050,00,00{0100x050,0,0,000,099x050,0101,0,001}', 2))
    .toEqual({ dir: 'row', sizes: [0.5025, 0.4975], children: [true, true] });
  expect(parseWindowLayout('21be,010x010,0,0{008x010,0,0,0,001x010,9,0,1}', 2))
    .toEqual({ dir: 'row', sizes: [0.8889, 0.1111], children: [true, true] });
});
test('a split whose children have no size to share is refused, one with a single empty child is not', () => {
  expect(parseWindowLayout('21be,0x0,0,0{0x0,0,0,0,0x0,0,0,1}', 2)).toBeNull();
  expect(parseWindowLayout('21be,10x0,0,0[10x0,0,0,0,10x0,0,0,1]', 2)).toBeNull();
  expect(parseWindowLayout('21be,10x10,0,0[10x0,0,0,0,10x10,0,0,1]', 2))
    .toEqual({ dir: 'column', sizes: [0, 1], children: [true, true] });
});
test('a split holds at least two cells, and every bracket is closed by its own kind', () => {
  expect(isWindowLayout('21be,10x10,0,0{10x10,0,0,0}', 1)).toBe(false);
  expect(isWindowLayout('21be,10x10,0,0[5x10,0,0,0,5x10,5,0,1}', 2)).toBe(false);
  expect(isWindowLayout('21be,10x10,0,0{5x10,0,0,0,5x10,5,0,1]', 2)).toBe(false);
  expect(isWindowLayout('21be,10x10,0,0{5x10,0,0,0,5x10,5,0,1}', 2)).toBe(true);
});
test('a cell that is cut short, padded or run together is refused', () => {
  const good = '21be,10x10,0,0{5x10,0,0,0,5x10,5,0,1}';
  expect(isWindowLayout(good, 2)).toBe(true);
  for (const s of [
    good + ',', good + '0', good + ',5x10,0,0,2', good + '{', good.slice(0, -1), good.replace('5x10,5,0,1', '5x10,5,0'),
    good.replace('{5x10', '{x10'), good.replace('x10,0,0,0,', 'x,0,0,0,'), good.replace(',0,0,0,5x10', ',0,0,05x10'),
    good.replace('0,0,0,5x10', '0,0,0,,5x10'), good.replace('0,0,0,5x10', '0,0,0,5x'), '21be,10x10,0,0,', '21be,10x10,0,0',
    '21be,10x10,0,0[]', '21be,10x10,0,0{}', '21be,10x10,0,0xx', '21be,10x10,0,0{{5x10,0,0,0,5x10,5,0,1},5x10,0,0,2}',
  ]) expect(isWindowLayout(s, 2), s).toBe(false);
});
test('a count of cells other than the pane count is refused, however deeply the cells nest', () => {
  // n levels, each a row of two panes and the next level: 2n + 1 panes in all
  const nest = (n) => '21be,' + (function level(k) {
    return k === 0 ? '1x1,0,0,9' : `1x1,0,0{1x1,0,0,0,1x1,0,0,0,${level(k - 1)}}`;
  })(n);
  expect(isWindowLayout(nest(3), 7)).toBe(true);
  expect(isWindowLayout(nest(3), 6)).toBe(false);
  expect(isWindowLayout(nest(3), 8)).toBe(false);
  expect(isWindowLayout(nest(15), 31)).toBe(true);
  expect(isWindowLayout(nest(16), 32)).toBe(false);   // 33 cells
  expect(isWindowLayout('21be,' + '1x1,0,0{'.repeat(100) + '1x1,0,0,0' + '}'.repeat(100), 1)).toBe(false);
  const cells = (n) => `21be,${n}x1,0,0{${Array.from({ length: n }, (_, i) => `1x1,${i},0,${i}`).join(',')}}`;
  expect(isWindowLayout(cells(32), 32)).toBe(true);
  expect(isWindowLayout(cells(33), 32)).toBe(false);
  expect(isWindowLayout(cells(33), 33)).toBe(false);
});
test('a number too large to be exact is refused, and nothing it is given makes it throw', () => {
  expect(isWindowLayout(`21be,${'9'.repeat(400)}x1,0,0,0`, 1)).toBe(false);
  expect(isWindowLayout('21be,10x10,0,0{' + '9'.repeat(400) + 'x10,0,0,0,5x10,5,0,1}', 2)).toBe(false);
  expect(isWindowLayout('21be,10x10,0,0,' + '9'.repeat(400), 1)).toBe(false);
  const odd = [Symbol('x'), 10n, {}, [], () => 'ac9d,200x50,0,0,0', { toString: () => 'ac9d,200x50,0,0,0' }, NaN, Infinity, true, new String('ac9d,200x50,0,0,0')];
  for (const layout of odd) expect(parseWindowLayout(layout, 1)).toBeNull();
  for (const panes of [...odd, -1, 1.0000001, Number.MAX_SAFE_INTEGER, '1', [1], { valueOf: () => 1 }, 1n]) {
    expect(() => parseWindowLayout('ac9d,200x50,0,0,0', panes)).not.toThrow();
    if (panes !== 1) expect(parseWindowLayout('ac9d,200x50,0,0,0', panes)).toBeNull();
  }
  const evil = ['21be,10x10,0,0\n', '21be,10x10,0,0,0\n', '\n21be,10x10,0,0,0', '21be,10x10,0,0,0 ', '21be,10x10,0,0,0\u0000', '21be,\uFF110x10,0,0,0'];
  for (const s of evil) expect(isWindowLayout(s, 1), JSON.stringify(s)).toBe(false);
});
