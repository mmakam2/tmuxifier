import { test, expect, afterEach } from 'vitest';
import { createWorkerBench } from './helpers/workerBench.js';
import { buildReadLayoutRemote, buildNewWindowRemote, buildRestoreSplitsRemote } from '../src/server/boxActions.js';
import { parseLayoutRows, frontWindow, windowAt } from '../src/server/layoutRead.js';
import { parseWindowLayout } from '../src/server/tmuxLayout.js';

// The layout manager's three box-side scripts against a REAL tmux server: what the route runs on
// a box to read the window in front, create a window at a number and put its splits back. What
// a recording stand-in cannot show is how tmux itself answers: that the exact `=api` never
// reaches `api2`, that a number in use is refused, that a window with too little room, or one
// that ends short of the saved count, ends the restore before the arrangement is applied (tmux
// would accept it on fewer panes than it has cells and exit 0), that a row a window name with a
// newline forges beside a real active row makes its session ambiguous, and what a saved
// arrangement does to the window's size.
//
// Isolation: test/helpers/workerBench.js (a private tmux server on its own -L socket under a
// private TMUX_TMPDIR and HOME, an environment built from scratch). Its `bin/tmux` wrapper heads
// the script's PATH, so each script's own tmux lookup lands on the private server and never on
// the operator's. `cleanup` kills that server only. The fixture's panes run `sleep 600`, so no
// shell of the fixture reads an rc file; the panes a restore adds are plain shells, as on a box.

const benches = [];
afterEach(async () => {
  for (const b of benches.splice(0)) await b.cleanup();
});

// Session `api` (200x50): one window of three panes, `|` then the right half cut in two.
// Session `api2`: one window, there to show that `api` is never `api2`.
function fixture() {
  const b = createWorkerBench({ defaultShell: 'bash' });
  benches.push(b);
  const out = (...args) => b.tmux(...args).trim();
  const win = out('new-session', '-d', '-s', 'api', '-x', '200', '-y', '50', '-P', '-F', '#{window_id}', 'sleep 600');
  const first = out('display-message', '-p', '-t', `=api:${win}`, '#{pane_id}');
  const right = out('split-window', '-d', '-h', '-t', `=api:${win}.${first}`, '-P', '-F', '#{pane_id}', 'sleep 600');
  out('split-window', '-d', '-v', '-t', `=api:${win}.${right}`, 'sleep 600');
  out('new-session', '-d', '-s', 'api2', '-x', '200', '-y', '50', 'sleep 600');
  const panes = (session = 'api', w = win) => out('list-panes', '-t', `=${session}:${w}`, '-F', '#{pane_id}').split('\n');
  return {
    b, out, win, panes,
    read: (...sessions) => parseLayoutRows(b.run('sh', buildReadLayoutRemote(sessions)).stdout),
    front: (session = 'api') => frontWindow(parseLayoutRows(b.run('sh', buildReadLayoutRemote([session])).stdout).rows, session),
    // Kill every pane of the window but the first, as a window that lost its splits.
    killSplits: (session = 'api', w = win) => { for (const p of panes(session, w).slice(1)) b.tmux('kill-pane', '-t', p); },
  };
}

// Two shapes (tmuxLayout.js's parse) are the same arrangement: the same directions and child
// counts all the way down, each share of a split within `tol`.
function sameShape(a, b, tol) {
  if (a === true || b === true) return a === b;
  if (a.dir !== b.dir || a.children.length !== b.children.length) return false;
  return a.sizes.every((s, i) => Math.abs(s - b.sizes[i]) <= tol) && a.children.every((c, i) => sameShape(c, b.children[i], tol));
}

test('the read returns the window in front with its count and arrangement, and only for the session named', () => {
  const f = fixture();
  const { rows, done } = parseLayoutRows(f.b.run('sh', buildReadLayoutRemote(['api'])).stdout);
  expect(done).toBe(true);
  expect(rows.every((r) => r.session === 'api')).toBe(true);
  expect(frontWindow(rows, 'api').splits.panes).toBe(3);
  expect(frontWindow(rows, 'api').splits.layout).toBe(f.out('display-message', '-p', '-t', `=api:${f.win}`, '#{window_layout}'));
});

test('the read lists every window of a session, names the one in front, and answers for several sessions at once', () => {
  const f = fixture();
  f.out('new-window', '-d', '-t', '=api:5', '-n', 'logs: tail', 'sleep 600');
  const { rows, done } = f.read('api', 'api2');
  expect(done).toBe(true);
  expect(rows.map((r) => `${r.session}:${r.index}`)).toEqual(['api:0', 'api:5', 'api2:0']);
  expect(rows.find((r) => r.index === 5)).toMatchObject({ session: 'api', id: expect.stringMatching(/^@\d+$/), active: false, panes: 1, name: 'logs: tail' });
  expect(f.front('api')).toMatchObject({ window: { index: 0 }, splits: { panes: 3 } });
  f.out('select-window', '-t', '=api:5');
  expect(f.front('api')).toEqual({ window: { index: 5, name: 'logs: tail' }, splits: { panes: 1, layout: expect.stringMatching(/^[0-9a-f]{4},200x50,0,0,\d+$/) } });
});

test('a session that is not there reads as no rows, with the marker', () => {
  const f = fixture();
  expect(parseLayoutRows(f.b.run('sh', buildReadLayoutRemote(['nope'])).stdout)).toEqual({ done: true, rows: [] });
});

test('a window named with a newline to forge a front window makes its session ambiguous, not that window in front', () => {
  const f = fixture();
  // `new-window -n` keeps a raw newline in the name (`rename-window` escapes it): the name of
  // window 1 continues the answer with a row that says window 7 is in front, ahead of the real
  // row of window 2, which is.
  f.out('new-window', '-d', '-t', '=api:1', '-n', 'x\n__LAY__ api:7:@7:1:2:ac9d,200x50,0,0{100x50,0,0,0,99x50,101,0,1}:fake front', 'sleep 600');
  f.out('new-window', '-d', '-t', '=api:2', 'sleep 600');
  f.out('select-window', '-t', '=api:2');
  const { rows, done } = f.read('api');
  expect(done).toBe(true);
  expect(rows.some((r) => r.index === 7 && r.name === 'fake front')).toBe(true); // the forged row parsed
  expect(rows.filter((r) => r.session === 'api' && r.active)).toHaveLength(2);
  expect(frontWindow(rows, 'api')).toBeNull();
  expect(windowAt(rows, 'api', 2)).toBeNull();
  expect(windowAt(rows, 'api', 7)).toBeNull();
  expect(frontWindow(f.read('api2').rows, 'api2')).toMatchObject({ window: { index: 0 } });
});

test('a name that is only the start of one session is not that session, in any of the three scripts', () => {
  const f = fixture();
  // `web` prefixes exactly one session, so unlike `ap` (api and api2: ambiguous, refused by any
  // target) a bare `-t 'web'` would resolve to web2 and act there. The exact `=web` must not.
  const web2 = f.out('new-session', '-d', '-s', 'web2', '-x', '200', '-y', '50', '-P', '-F', '#{window_id}', 'sleep 600');
  const snapshot = () => f.out('list-panes', '-a', '-F', '#{session_name}:#{window_index}:#{window_id}:#{pane_id}');
  const before = snapshot();
  const layout = f.front().splits.layout;

  expect(f.read('web')).toEqual({ done: true, rows: [] });
  expect(f.b.run('sh', buildNewWindowRemote('web', 7)).code).not.toBe(0);
  expect(f.b.run('sh', buildRestoreSplitsRemote('web', web2, { add: 2, panes: 3, layout })).code).not.toBe(0);

  expect(snapshot()).toBe(before);
  expect(f.read('web2').rows).toHaveLength(1);
});

test('a zoomed window still reads as its whole arrangement', () => {
  const f = fixture();
  const before = f.front().splits;
  f.out('resize-pane', '-Z', '-t', `=api:${f.win}.${f.panes()[0]}`);
  expect(f.out('display-message', '-p', '-t', `=api:${f.win}`, '#{window_zoomed_flag}')).toBe('1');
  // window_layout keeps the arrangement; window_visible_layout would be the one-pane zoomed view.
  expect(f.front().splits).toEqual(before);
});

test('a window is created at its number and put in front, refused when the number is taken, and never in a session that only prefixes', () => {
  const f = fixture();
  const api2 = f.out('list-windows', '-t', '=api2', '-F', '#{window_index}');
  expect(f.b.run('sh', buildNewWindowRemote('api', 5)).code).toBe(0);
  expect(f.out('display-message', '-p', '-t', '=api:', '#{window_index}')).toBe('5');
  expect(f.out('list-windows', '-t', '=api2', '-F', '#{window_index}')).toBe(api2);   // api is never api2
  expect(f.b.run('sh', buildNewWindowRemote('api', 5)).code).not.toBe(0);
  const before = f.out('list-windows', '-a', '-F', '#{session_name}:#{window_index}');
  expect(f.b.run('sh', buildNewWindowRemote('ap', 7)).code).not.toBe(0);
  expect(f.out('list-windows', '-a', '-F', '#{session_name}:#{window_index}')).toBe(before);
});

test('splits are restored to the saved count and arrangement after panes are killed', () => {
  const f = fixture();
  const saved = f.front().splits;
  f.killSplits();
  expect(f.panes()).toHaveLength(1);
  expect(f.b.run('sh', buildRestoreSplitsRemote('api', f.win, { add: 2, panes: 3, layout: saved.layout })).code).toBe(0);
  const now = f.front().splits;
  expect(now.panes).toBe(3);
  expect(f.panes()).toHaveLength(3);
  expect(parseWindowLayout(now.layout, 3)).toEqual(parseWindowLayout(saved.layout, 3));
});

test('six panes come back in an 80x24 window', () => {
  const f = fixture();
  const win = f.out('new-session', '-d', '-s', 'small', '-x', '80', '-y', '24', '-P', '-F', '#{window_id}', 'sleep 600');
  for (let i = 0; i < 5; i += 1) {
    f.out('split-window', '-d', '-t', `=small:${win}`, 'sleep 600');
    f.out('select-layout', '-t', `=small:${win}`, 'tiled');
  }
  expect(f.panes('small', win)).toHaveLength(6);
  const saved = f.front('small').splits;
  expect(saved.panes).toBe(6);

  f.killSplits('small', win);
  expect(f.panes('small', win)).toHaveLength(1);
  expect(f.b.run('sh', buildRestoreSplitsRemote('small', win, { add: 5, panes: 6, layout: saved.layout })).code).toBe(0);

  const now = f.front('small').splits;
  expect(now.panes).toBe(6);
  expect(f.panes('small', win)).toHaveLength(6);
  expect(f.out('display-message', '-p', '-t', `=small:${win}`, '#{window_width}x#{window_height}')).toBe('80x24');
  expect(parseWindowLayout(now.layout, 6)).toEqual(parseWindowLayout(saved.layout, 6));
});

// `resize-window` gives the window a manual size, and a manual size is one tmux holds: the
// arrangement is scaled to it. (A window that nothing holds is another case, the next test.)
test('the saved arrangement scales to a window held at another size (a manual size set with resize-window)', () => {
  const f = fixture();
  const saved = f.front().splits;
  f.out('resize-window', '-t', `=api:${f.win}`, '-x', '120', '-y', '40');
  expect(f.out('display-message', '-p', '-t', `=api:${f.win}`, '#{window_width}x#{window_height}')).toBe('120x40');
  f.killSplits();
  expect(f.b.run('sh', buildRestoreSplitsRemote('api', f.win, { add: 2, panes: 3, layout: saved.layout })).code).toBe(0);

  const now = f.front().splits;
  expect(now.panes).toBe(3);
  expect(now.layout).not.toBe(saved.layout);
  expect(f.out('display-message', '-p', '-t', `=api:${f.win}`, '#{window_width}x#{window_height}')).toBe('120x40');
  const want = parseWindowLayout(saved.layout, 3);
  const got = parseWindowLayout(now.layout, 3);
  expect(want).toMatchObject({ dir: 'row' });
  expect(sameShape(want, got, 0.03)).toBe(true);
});

// With the default `window-size latest` the size comes from the clients attached, and none is:
// nothing holds the window, so applying the saved 200x50 string resizes the window to 200x50.
// Once a client attaches, the window follows it and the proportions hold (measured, not run
// here: a client needs a terminal).
test('a window nothing holds is resized to the size of the saved arrangement, not scaled', () => {
  const f = fixture();
  const saved = f.front().splits;
  expect(f.out('show-options', '-gv', 'window-size')).toBe('latest');
  const win = f.out('new-session', '-d', '-s', 'small', '-x', '80', '-y', '24', '-P', '-F', '#{window_id}', 'sleep 600');
  const size = () => f.out('display-message', '-p', '-t', `=small:${win}`, '#{window_width}x#{window_height}');
  expect(size()).toBe('80x24');
  expect(f.out('list-clients', '-t', '=small')).toBe('');
  expect(f.b.run('sh', buildRestoreSplitsRemote('small', win, { add: 2, panes: 3, layout: saved.layout })).code).toBe(0);
  expect(size()).toBe('200x50');
  expect(f.front('small').splits.panes).toBe(3);
  expect(parseWindowLayout(f.front('small').splits.layout, 3)).toEqual(parseWindowLayout(saved.layout, 3));
});

test('restoring splits on a zoomed window unzooms it and still reaches the saved count', () => {
  const f = fixture();
  const saved = f.front().splits;
  f.b.tmux('kill-pane', '-t', f.panes()[2]);
  f.out('resize-pane', '-Z', '-t', `=api:${f.win}.${f.panes()[0]}`);
  expect(f.out('display-message', '-p', '-t', `=api:${f.win}`, '#{window_zoomed_flag}')).toBe('1');
  expect(f.b.run('sh', buildRestoreSplitsRemote('api', f.win, { add: 1, panes: 3, layout: saved.layout })).code).toBe(0);
  expect(f.out('display-message', '-p', '-t', `=api:${f.win}`, '#{window_zoomed_flag}')).toBe('0');
  expect(f.front().splits.panes).toBe(3);
});

// tmux's own checksum of an arrangement body (layout_checksum), so a string built here is one
// tmux accepts: the four hex digits in front of `WxH,X,Y{...}`.
function withChecksum(body) {
  let c = 0;
  for (const ch of body) c = (((c >> 1) + ((c & 1) << 15)) + ch.charCodeAt(0)) & 0xffff;
  return `${c.toString(16).padStart(4, '0')},${body}`;
}

test('a restore that cannot split ends at the split that failed, with tmux\'s own status, and never applies the arrangement', () => {
  const f = fixture();
  // A 12x5 window has no room for 32 panes: the second split already answers "no space for new
  // pane". The arrangement is a real one (32 columns, 63x5) that tmux WOULD apply to a window
  // with fewer panes than cells, dropping cells and exiting 0: a script that ran on past the
  // failed split would end in success on a half-built window.
  const win = f.out('new-session', '-d', '-s', 'tiny', '-x', '12', '-y', '5', '-P', '-F', '#{window_id}', 'sleep 600');
  const layout = withChecksum(`63x5,0,0{${Array.from({ length: 32 }, (_, i) => `1x5,${i * 2},0,${i}`).join(',')}}`);
  const r = f.b.run('sh', buildRestoreSplitsRemote('tiny', win, { add: 31, panes: 32, layout }));
  expect(r.code).not.toBe(0);
  expect(f.panes('tiny', win).length).toBeGreaterThan(1);
  expect(f.panes('tiny', win).length).toBeLessThan(32);
  expect(f.out('display-message', '-p', '-t', `=tiny:${win}`, '#{window_layout}')).not.toContain('63x5');
});

test('a restore that ends with fewer panes than were saved fails and applies nothing', () => {
  const f = fixture();
  // The panes were counted at the read; since then one closed (or a new pane's shell exited at
  // once). Here `add` leaves the window one pane short of `panes`. tmux would take the string on
  // 2 panes, drop its third cell and exit 0, and the route would report success. The string is a
  // row of three: on 2 panes it would be a row of two, while the 2 panes the splits left are
  // tiled one above the other.
  const layout = withChecksum('200x50,0,0{66x50,0,0,0,66x50,67,0,1,66x50,134,0,2}');
  f.killSplits();
  expect(f.panes()).toHaveLength(1);
  const r = f.b.run('sh', buildRestoreSplitsRemote('api', f.win, { add: 1, panes: 3, layout }));
  expect(r.code).not.toBe(0);
  expect(f.panes()).toHaveLength(2);
  expect(parseWindowLayout(f.front().splits.layout, 2)).toMatchObject({ dir: 'column' });
});

test('a restore names its window exactly: another session\'s window, or a window that is gone, changes nothing', () => {
  const f = fixture();
  const saved = f.front().splits;
  f.killSplits();
  const snapshot = () => f.out('list-panes', '-a', '-F', '#{session_name}:#{window_id}:#{pane_id}');
  const before = snapshot();
  const opts = { add: 2, panes: 3, layout: saved.layout };
  expect(f.b.run('sh', buildRestoreSplitsRemote('api', '@9999', opts)).code).not.toBe(0);
  // api2 has its own window, but the window id belongs to api: the pair does not exist.
  expect(f.b.run('sh', buildRestoreSplitsRemote('api2', f.win, opts)).code).not.toBe(0);
  expect(snapshot()).toBe(before);
});
