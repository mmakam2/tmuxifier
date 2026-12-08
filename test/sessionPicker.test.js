import { test, expect } from 'vitest';
import { isSoleWindow, killLegend, rowKey, canKillTarget, renderKey, sessionNameProblem, canStarTarget } from '../src/web/sessionPicker.ts';
import { startTargetsOf } from '../src/web/agentWorkersView.ts';
import { WINDOW_INDENT, createTarget } from '../src/web/paneHeader.ts';

const s = (name) => ({ kind: 'session', value: `s:${name}`, label: name, session: name });
const w = (name, id, label) => ({ kind: 'window', value: `w:${name}:${id}`, label, session: name, windowId: id });

test('a session with one window: that window is the sole one', () => {
  const rows = [s('web'), w('web', '@1', '1: zsh'), s('other'), w('other', '@2', '1: bash'), w('other', '@3', '2: vim')];
  expect(isSoleWindow(rows, rows[1])).toBe(true);
  expect(isSoleWindow(rows, rows[3])).toBe(false);
  expect(isSoleWindow(rows, rows[4])).toBe(false);
});

test('a session row is never a sole window', () => {
  const rows = [s('web'), w('web', '@1', '1: zsh')];
  expect(isSoleWindow(rows, rows[0])).toBe(false);
});

test('the legend for a sole window says the session goes with it', () => {
  // tmux destroys a session when its last window goes. Not special-cased — but
  // not allowed to be a surprise either.
  const sole = w('web', '@1', '1: zsh');
  expect(killLegend(sole, true)).toMatch(/session/i);
  expect(killLegend(sole, false)).not.toMatch(/session/i);
});

test('the legend names what is about to die', () => {
  expect(killLegend(s('web'), false)).toContain('web');
  expect(killLegend(w('web', '@2', '2: claude'), false)).toContain('2: claude');
});

test('rowKey carries the session, so an armed row cannot migrate to another', () => {
  // A grouped session shares window objects, so '@7' alone appears under two
  // session names. Keying an arm by id alone would let a poll move the arm onto
  // a different session's row — and then fire on it.
  expect(rowKey(w('web', '@7', '1: zsh'))).not.toBe(rowKey(w('webclone', '@7', '1: zsh')));
  expect(rowKey(s('web'))).not.toBe(rowKey(w('web', '@7', '1: zsh')));
});

test('the legend strips the real window indent from labels before confirmation', () => {
  // Window labels in the dropdown are indented with WINDOW_INDENT (non-breaking
  // space + arrow). The legend must strip this so the confirmation reads
  // "kill 2: claude?" not "kill  → 2: claude?". Assert both the positive
  // (label name is in the legend) and negative (indent/arrow are not).
  const indent = WINDOW_INDENT + '2: claude';
  const legend = killLegend(w('web', '@2', indent), false);
  expect(legend).toContain('2: claude');
  expect(legend).not.toMatch(/→/);
  expect(legend).not.toContain(WINDOW_INDENT);
});

test('start rows are neither sessions nor windows to the sole-window rule', () => {
  // A start row carries session: '' and names nothing on the box; appending them
  // must not change which window is the last of its session.
  const rows = [s('web'), w('web', '@1', '1: zsh'), s('other'), w('other', '@2', '1: bash'), w('other', '@3', '2: vim')];
  const withStarts = [...rows, ...startTargetsOf([{ name: 'api' }, { name: 'web' }])];
  for (const t of rows) expect(isSoleWindow(withStarts, t)).toBe(isSoleWindow(rows, t));
  for (const t of withStarts.slice(rows.length)) expect(isSoleWindow(withStarts, t)).toBe(false);
});

test('a start row is keyed by its value', () => {
  const [start] = startTargetsOf([{ name: 'api' }]);
  expect(rowKey(start)).toBe('start:api');
});

test('a start row has no kill; session and window rows do', () => {
  const [start] = startTargetsOf([{ name: 'api' }]);
  expect(canKillTarget(start)).toBe(false);
  expect(canKillTarget(s('web'))).toBe(true);
  expect(canKillTarget(w('web', '@1', '1: zsh'))).toBe(true);
});

test('the render key changes with the rows, the selected row and the armed row', () => {
  // The popup skips its DOM rebuild when the key is unchanged.
  const list = (win) => ({ value: 's:web', options: [s('web'), { ...w('web', '@1', '1: zsh'), ...win }] });
  const base = renderKey(list({}), null);
  expect(renderKey(list({}), null)).toBe(base);
  expect(renderKey(list({ label: '1: vim' }), null)).not.toBe(base);
  expect(renderKey(list({ disabled: true, title: 'why' }), null)).not.toBe(base);
  expect(renderKey({ ...list({}), value: 'w:web:@1' }, null)).not.toBe(base);
  expect(renderKey(list({}), 'w:web:@1')).not.toBe(base);
  expect(renderKey(null, null)).not.toBe(base);
});

test('the render key ignores agent state: the rows show none, so a state change rebuilds nothing', () => {
  const list = (win) => ({ value: 's:web', options: [s('web'), { ...w('web', '@1', '1: zsh'), ...win }] });
  expect(renderKey(list({ agent: 'blocked', agentCause: 'permission' }), null)).toBe(renderKey(list({}), null));
});

// --- the create row ----------------------------------------------------------
test('the create row has no kill and is never a window', () => {
  const create = createTarget();
  const only = w('web', '@1', '1: zsh');
  expect(canKillTarget(create)).toBe(false);
  expect(isSoleWindow([s('web'), only, create], create)).toBe(false);
  expect(isSoleWindow([s('web'), only, create], only)).toBe(true);
  expect(rowKey(create)).toBe('create:');
});

test('a session name is judged trimmed; empty and out-of-rule names are refused', () => {
  const refusal = 'session names: 1-64 letters, digits, _ or -';
  expect(sessionNameProblem('  api  ')).toBeNull();
  expect(sessionNameProblem('a_b-9')).toBeNull();
  expect(sessionNameProblem('a'.repeat(64))).toBeNull();
  expect(sessionNameProblem('')).toBe(refusal);
  expect(sessionNameProblem('   ')).toBe(refusal);
  expect(sessionNameProblem('my session')).toBe(refusal);
  expect(sessionNameProblem('a'.repeat(65))).toBe(refusal);
});

// --- the default star --------------------------------------------------------
test('stars go on switchable session rows only', () => {
  expect(canStarTarget(s('web'))).toBe(true);
  expect(canStarTarget({ ...s('my session'), disabled: true })).toBe(false);
  expect(canStarTarget(w('web', '@1', '1: zsh'))).toBe(false);
  expect(canStarTarget(createTarget())).toBe(false);
  expect(canStarTarget(startTargetsOf([{ name: 'api' }])[0])).toBe(false);
});

test('the render key changes when the default moves', () => {
  // The popup skips its rebuild on an unchanged key, so a star that moved
  // would otherwise stay painted on the old row.
  const a = { value: 's:web', options: [{ ...s('web'), isDefault: true }, s('api')] };
  const b = { value: 's:web', options: [s('web'), { ...s('api'), isDefault: true }] };
  expect(renderKey(a, null)).not.toBe(renderKey(b, null));
  expect(renderKey(a, null)).toBe(renderKey({ value: 's:web', options: [{ ...s('web'), isDefault: true }, s('api')] }, null));
});
