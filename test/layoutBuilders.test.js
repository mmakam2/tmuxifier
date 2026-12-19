import { test, expect } from 'vitest';
import { buildReadLayoutRemote, buildNewWindowRemote, buildRestoreSplitsRemote, LAYOUT_READ_DONE } from '../src/server/boxActions.js';
import { parseLayoutRows, frontWindow } from '../src/server/layoutRead.js';

const THREE = '21be,200x50,0,0{100x50,0,0,0,99x50,101,0[99x25,101,0,1,99x24,101,26,2]}';

test('the read lists each named session by exact target and ends with its marker', () => {
  const s = buildReadLayoutRemote(['api', 'web']);
  expect(s).toContain("list-windows -t '=api' -F '__LAY__ ");
  expect(s).toContain("list-windows -t '=web' -F '__LAY__ ");
  expect(s.trimEnd().endsWith(`echo ${LAYOUT_READ_DONE}`)).toBe(true);
  expect(s).not.toMatch(/new-|kill-|split-|select-|send-keys/);
});
test('the creating scripts use exact targets and never swallow a failure', () => {
  expect(buildNewWindowRemote('api', 2)).toContain("new-window -t '=api:2'");
  const r = buildRestoreSplitsRemote('api', '@7', { add: 2, panes: 3, layout: THREE });
  expect(r.match(/split-window -d -t '=api:@7'/g)).toHaveLength(2);
  expect(r.match(/select-layout -t '=api:@7' tiled/g)).toHaveLength(2);
  expect(r.trimEnd().endsWith(`select-layout -t '=api:@7' '${THREE}'`)).toBe(true);
  for (const s of [buildNewWindowRemote('api', 2), r]) expect(s).not.toContain('|| true');
});
test('every builder refuses a bad argument and rewrites nothing', () => {
  for (const bad of ['', 'my session', "web'", 'web:1', 'a'.repeat(65), 42, null, undefined]) {
    expect(() => buildReadLayoutRemote([bad])).toThrow();
    expect(() => buildNewWindowRemote(bad, 1)).toThrow();
    expect(() => buildRestoreSplitsRemote(bad, '@1', { add: 1, panes: 2, layout: THREE })).toThrow();
  }
  expect(() => buildReadLayoutRemote([])).toThrow();
  expect(() => buildReadLayoutRemote(['a', 'b', 'c', 'd', 'e'])).toThrow();
  for (const bad of [-1, 1.5, '2', 1000000, null]) expect(() => buildNewWindowRemote('api', bad)).toThrow();
  for (const bad of ['7', '@1;rm -rf /', "@1'", 42]) expect(() => buildRestoreSplitsRemote('api', bad, { add: 2, panes: 3, layout: THREE })).toThrow();
  for (const o of [{ add: 0, panes: 3, layout: THREE }, { add: 32, panes: 3, layout: THREE }, { add: 2, panes: 4, layout: THREE },
    { add: 2, panes: 3, layout: "x';touch /tmp/x;'" }, {}]) expect(() => buildRestoreSplitsRemote('api', '@7', o)).toThrow();
});
test('the parser allowlists every field, keeps a row whose arrangement fails without it, and reports the marker', () => {
  const out = [
    `__LAY__ api:0:@0:0:1:ac9d,200x50,0,0,0:zsh`,
    `__LAY__ api:2:@4:1:3:${THREE}:logs: tail`,
    `__LAY__ api:3:@5:0:2:not-a-layout:odd`,
    `__LAY__ api:x:@6:0:1:ac9d,200x50,0,0,0:bad index`,
    `__LAY__ my session:1:@7:0:1:ac9d,200x50,0,0,0:bad session`,
    `__LAY__ api:4:7:0:1:ac9d,200x50,0,0,0:bad id`,
    'noise', LAYOUT_READ_DONE,
  ].join('\n');
  const { done, rows } = parseLayoutRows(out);
  expect(done).toBe(true);
  expect(rows.map((r) => r.index)).toEqual([0, 2, 3]);
  expect(rows[1]).toEqual({ session: 'api', index: 2, id: '@4', active: true, panes: 3, layout: THREE, name: 'logs: tail' });
  expect(rows[2].layout).toBeNull();
  expect(frontWindow(rows, 'api')).toEqual({ window: { index: 2, name: 'logs: tail' }, splits: { panes: 3, layout: THREE } });
  expect(frontWindow(rows, 'web')).toBeNull();
  expect(parseLayoutRows('__LAY__ api:0:@0:1:1:ac9d,200x50,0,0,0:zsh').done).toBe(false);
});

test('the parser drops a row with any field out of its allowlist, cleans the name, and keeps at most 200 rows', () => {
  const ok = 'ac9d,200x50,0,0,0';
  const bad = [
    `__LAY__ api:1000000:@1:0:1:${ok}:index of seven digits`,
    `__LAY__ api:1:@1:2:1:${ok}:active flag of 2`,
    `__LAY__ api:1:@1:0:12345:${ok}:pane count of five digits`,
    `__LAY__ ${'a'.repeat(65)}:1:@1:0:1:${ok}:session name too long`,
    `__LAY__ api:1:@1:0:1:${ok}`,
    `__LAY__api:1:@1:0:1:${ok}:no space after the tag`,
  ];
  expect(parseLayoutRows(bad.join('\n')).rows).toEqual([]);

  const noisy = parseLayoutRows(`__LAY__ api:1:@1:0:1:${ok}:a\u0007b\u202ec${'d'.repeat(100)}\n__LAY__ api:2:@2:0:1:${ok}:`);
  expect(noisy.rows[0].name).toBe(`abc${'d'.repeat(61)}`);
  expect(noisy.rows[1].name).toBe('');
  expect(noisy.done).toBe(false);

  const many = Array.from({ length: 250 }, (_, i) => `__LAY__ api:${i}:@${i}:0:1:${ok}:w${i}`).join('\n');
  expect(parseLayoutRows(many).rows).toHaveLength(200);
  expect(parseLayoutRows(`${many}\n${LAYOUT_READ_DONE}`).done).toBe(true);
  expect(parseLayoutRows('')).toEqual({ done: false, rows: [] });
});
test('the window in front is the active row, and its splits are null when its arrangement failed', () => {
  const ok = 'ac9d,200x50,0,0,0';
  const { rows } = parseLayoutRows([
    `__LAY__ api:0:@0:0:1:${ok}:idle`,
    `__LAY__ api:1:@1:1:2:${ok}:odd`,
    `__LAY__ web:0:@2:0:1:${ok}:no front`,
  ].join('\n'));
  // `odd` says two panes but its string has one cell: the row stays, the splits do not.
  expect(rows.map((r) => r.layout)).toEqual([ok, null, ok]);
  expect(frontWindow(rows, 'api')).toEqual({ window: { index: 1, name: 'odd' }, splits: null });
  expect(frontWindow(rows, 'web')).toBeNull();
});
test('a restore refuses more splits than a window of that many panes can lack, and a missing or odd options argument', () => {
  expect(() => buildRestoreSplitsRemote('api', '@7', { add: 3, panes: 3, layout: THREE })).toThrow('invalid split count');
  expect(() => buildRestoreSplitsRemote('api', '@7', { add: 2.5, panes: 3, layout: THREE })).toThrow('invalid split count');
  expect(() => buildRestoreSplitsRemote('api', '@7', { add: '2', panes: 3, layout: THREE })).toThrow('invalid split count');
  expect(() => buildRestoreSplitsRemote('api', '@7', { add: 1, panes: 1, layout: 'ac9d,200x50,0,0,0' })).toThrow('invalid pane count');
  expect(() => buildRestoreSplitsRemote('api', '@7', { add: 2, panes: 3, layout: `${THREE}'` })).toThrow('invalid layout');
  for (const o of [undefined, null, 'x', 7]) expect(() => buildRestoreSplitsRemote('api', '@7', o)).toThrow();
  expect(() => buildRestoreSplitsRemote('api', '@7', { add: 2, panes: 3, layout: THREE })).not.toThrow();
});
