import { test, expect } from 'vitest';
import { buildReadLayoutRemote, buildNewWindowRemote, buildRestoreSplitsRemote, LAYOUT_READ_DONE } from '../src/server/boxActions.js';
import { parseLayoutRows, frontWindow, sessionWindows, windowAt } from '../src/server/layoutRead.js';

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
test('the restore counts the window\'s panes on the box right before it applies the arrangement', () => {
  const lines = buildRestoreSplitsRemote('api', '@7', { add: 2, panes: 3, layout: THREE }).split('\n');
  const count = `[ "$("$TMUX_BIN" display-message -p -t '=api:@7' '#{window_panes}')" = 3 ]`;
  expect(lines.filter((l) => l === count)).toHaveLength(1);
  expect(lines.at(-2)).toBe(count);
  expect(lines.at(-1)).toBe(`"$TMUX_BIN" select-layout -t '=api:@7' '${THREE}'`);
  // The count is the saved one, whatever `add` is.
  expect(buildRestoreSplitsRemote('web', '@12', { add: 1, panes: 2, layout: 'ac9d,200x50,0,0{100x50,0,0,0,99x50,101,0,1}' }).split('\n').at(-2))
    .toBe(`[ "$("$TMUX_BIN" display-message -p -t '=web:@12' '#{window_panes}')" = 2 ]`);
});

// tmux keeps a raw newline in a window name, so a window can be named to look like more rows of
// the answer. tmux still prints the real row of every window, so a forged row that contradicts a
// real one shows up as a second active row or as a window number or id seen twice (one that
// pushes real rows past the cap is the next case but one).
const ONE = 'ac9d,200x50,0,0,0';
const TWO = 'ac9d,200x50,0,0{100x50,0,0,0,99x50,101,0,1}';
const answer = (...rows) => [...rows, 'noise', LAYOUT_READ_DONE].join('\n');
const FORGED = {
  'a forged active row': answer(
    `__LAY__ api:0:@0:0:1:${ONE}:x\n__LAY__ api:7:@7:1:2:${TWO}:fake front`,
    `__LAY__ api:1:@1:1:1:${ONE}:real`,
    `__LAY__ web:0:@2:1:1:${ONE}:fine`),
  'a forged duplicate of a real window number': answer(
    `__LAY__ api:0:@0:0:1:${ONE}:x\n__LAY__ api:1:@9:0:2:${TWO}:fake`,
    `__LAY__ api:1:@1:1:1:${ONE}:real`,
    `__LAY__ web:0:@2:1:1:${ONE}:fine`),
  'a forged duplicate of a real window id': answer(
    `__LAY__ api:0:@0:0:1:${ONE}:x\n__LAY__ api:5:@1:0:2:${TWO}:fake`,
    `__LAY__ api:1:@1:1:1:${ONE}:real`,
    `__LAY__ web:0:@2:1:1:${ONE}:fine`),
};
for (const [what, out] of Object.entries(FORGED)) {
  test(`${what} in a window name makes that session ambiguous and no other`, () => {
    const { rows } = parseLayoutRows(out);
    expect(rows.some((r) => r.session === 'api' && r.name.includes('fake'))).toBe(true); // the forged row did parse
    expect(sessionWindows(rows, 'api')).toBeNull();
    expect(frontWindow(rows, 'api')).toBeNull();
    for (const index of [0, 1, 5, 7]) expect(windowAt(rows, 'api', index)).toBeNull();
    expect(sessionWindows(rows, 'web')).toHaveLength(1);
    expect(frontWindow(rows, 'web')).toEqual({ window: { index: 0, name: 'fine' }, splits: { panes: 1, layout: ONE } });
    expect(windowAt(rows, 'web', 0)).toMatchObject({ session: 'web', id: '@2' });
  });
}
test('a session\'s windows are its rows in order, and a number resolves to its row', () => {
  const { rows } = parseLayoutRows(answer(
    `__LAY__ api:0:@0:0:1:${ONE}:one`, `__LAY__ web:3:@5:1:1:${ONE}:other`, `__LAY__ api:4:@3:1:2:${TWO}:two`));
  expect(sessionWindows(rows, 'api').map((r) => r.id)).toEqual(['@0', '@3']);
  expect(sessionWindows(rows, 'nope')).toEqual([]);
  expect(windowAt(rows, 'api', 4)).toMatchObject({ id: '@3', name: 'two', panes: 2, layout: TWO });
  expect(windowAt(rows, 'api', 3)).toBeNull(); // web's number, not api's
  expect(windowAt(rows, 'api', 9)).toBeNull();
  expect(windowAt(rows, 'nope', 0)).toBeNull();
});
// A name can carry enough forged rows to push a real row past the 200-row cap, where it is
// dropped and leaves no trace: in its own session (199 forged rows after a real one, the real
// front window last), or in another read in the same answer (a name in `a` forging 200 rows of
// `b`, the real `b` rows after them). A session whose rows reach the cap is therefore ambiguous.
test('a session whose rows reach the cap is ambiguous, whoever wrote them', () => {
  const sameSession = answer(
    [`__LAY__ api:0:@1:0:1:${ONE}:evil`,
      ...Array.from({ length: 199 }, (_, i) => `__LAY__ api:${10 + i}:@${500 + i}:${i === 0 ? 1 : 0}:${i === 0 ? 3 : 1}:${i === 0 ? THREE : ONE}:x`)].join('\n'),
    `__LAY__ api:1:@2:1:1:${ONE}:real-front`);
  const same = parseLayoutRows(sameSession);
  expect(same.done).toBe(true);
  expect(same.rows.filter((r) => r.session === 'api')).toHaveLength(200);
  expect(same.rows.some((r) => r.name === 'real-front')).toBe(false); // the real front was dropped
  expect(sessionWindows(same.rows, 'api')).toBeNull();
  expect(frontWindow(same.rows, 'api')).toBeNull();
  for (const index of [0, 1, 10]) expect(windowAt(same.rows, 'api', index)).toBeNull();

  const crossSession = answer(
    [`__LAY__ a:0:@1:1:1:${ONE}:evil`,
      ...Array.from({ length: 200 }, (_, i) => `__LAY__ b:${10 + i}:@${700 + i}:${i === 0 ? 1 : 0}:1:${ONE}:x`)].join('\n'),
    `__LAY__ b:0:@9:1:1:${ONE}:real-b`);
  const cross = parseLayoutRows(crossSession);
  expect(cross.rows.some((r) => r.name === 'real-b')).toBe(false);
  expect(sessionWindows(cross.rows, 'b')).toBeNull();
  expect(frontWindow(cross.rows, 'b')).toBeNull();
  expect(windowAt(cross.rows, 'b', 10)).toBeNull();
  // The session whose name carried them is not at the cap, and reads as it is.
  expect(frontWindow(cross.rows, 'a')).toEqual({ window: { index: 0, name: 'evil' }, splits: { panes: 1, layout: ONE } });

  // One row under the cap is still read.
  const under = parseLayoutRows(answer(...Array.from({ length: 199 }, (_, i) => `__LAY__ api:${i}:@${i}:${i === 0 ? 1 : 0}:1:${ONE}:w${i}`)));
  expect(sessionWindows(under.rows, 'api')).toHaveLength(199);
  expect(frontWindow(under.rows, 'api')).toMatchObject({ window: { index: 0, name: 'w0' } });
});

test('the row cap counts each session on its own', () => {
  const api = Array.from({ length: 201 }, (_, i) => `__LAY__ api:${i}:@${i}:${i === 0 ? 1 : 0}:1:${ONE}:w${i}`);
  const web = Array.from({ length: 3 }, (_, i) => `__LAY__ web:${i}:@${1000 + i}:${i === 0 ? 1 : 0}:1:${ONE}:v${i}`);
  const { rows } = parseLayoutRows(answer(...api, ...web));
  expect(rows.filter((r) => r.session === 'api')).toHaveLength(200);
  expect(rows.filter((r) => r.session === 'web').map((r) => r.index)).toEqual([0, 1, 2]);
  expect(frontWindow(rows, 'web')).toMatchObject({ window: { index: 0, name: 'v0' } });
});
