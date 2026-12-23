import { describe, expect, test } from 'vitest';
import { chooseAway, fitOrder, CAPS } from '../src/web/headerFit.ts';

// A header as widths: each part drawn costs its width; `need` is what the parts that never leave
// cost. A trial fits when what is drawn fits the room.
const fitsIn = (room, widths, need = 0) => (away) =>
  need + Object.entries(widths).filter(([p]) => !away.has(p)).reduce((n, [, w]) => n + w, 0) <= room;
const W = { chip: 70, dot: 17, title: 80, cause: 70, keys: 64, target: 90, words: 100 };
const away = (room, order = fitOrder()) => [...chooseAway(order, fitsIn(room, W, 100))].sort();

describe('chooseAway', () => {
  test('nothing leaves a header with room for all of it', () => {
    expect(away(1000)).toEqual([]);
  });

  test('as the room shrinks the parts leave in one order, the chip last', () => {
    const left = [];
    for (let room = 1000; room >= 100; room--) {
      for (const p of away(room)) if (!left.includes(p)) left.push(p);
    }
    expect(left).toEqual(['words', 'target', 'keys', 'cause', 'title', 'dot', 'chip']);
  });

  test('a part never comes back while a more important optional part is away', () => {
    // Room for the narrow words but not for the wide address: the words stay away with it.
    const got = chooseAway(fitOrder(), fitsIn(200, { chip: 10, dot: 10, title: 10, cause: 10, keys: 10, target: 500, words: 20 }));
    expect([...got].sort()).toEqual(['target', 'words']);
  });

  test('a chip that does not fit leaves the dot and the title their room', () => {
    const got = chooseAway(fitOrder(), fitsIn(200, { ...W, chip: 500 }, 100));
    expect(got.has('chip')).toBe(true);
    expect(got.has('dot')).toBe(false);
    expect(got.has('title')).toBe(false);
  });

  test('a part held away by a cap is never tried', () => {
    const got = chooseAway(fitOrder(), () => true, new Set(['words', 'target']));
    expect([...got].sort()).toEqual(['target', 'words']);
  });
});

test('an armed lifecycle key outranks every other part, so it is never taken from under a second click', () => {
  expect(fitOrder('armed')[0]).toBe('keys');
  expect([...fitOrder('armed')].sort()).toEqual([...fitOrder()].sort());
  const got = chooseAway(fitOrder('armed'), fitsIn(170, W, 100));
  expect(got.has('keys')).toBe(false);
  expect(got.has('chip')).toBe(true);
});

test('a power action\'s own chip comes right after the state chip', () => {
  expect(fitOrder('chip').slice(0, 2)).toEqual(['chip', 'keys']);
  expect([...fitOrder('chip')].sort()).toEqual([...fitOrder()].sort());
  // Too wide for the room, it still leaves the dot and the title theirs.
  const got = chooseAway(fitOrder('chip'), fitsIn(270, { ...W, keys: 500 }, 100));
  expect([got.has('keys'), got.has('dot'), got.has('title')]).toEqual([true, false, false]);
});

test('the caps keep the widths the header has always given its parts up at', () => {
  expect(CAPS).toEqual({ words: 560, target: 520, keys: 400 });
});
