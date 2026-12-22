import { test, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { takeOver, parsePanes, foldForPanes, markerLine } from '../src/server/assets/tmuxifier-opencode-agent.js';

// The acceptance test: replays every line of the real OpenCode 2.2.6
// recording (test/fixtures/opencode-event-trace.jsonl) through the real
// asset's reducer and pane fold, with a fixed pane listing, and asserts the
// marker trail of each tmux session by fixture line. Lines are the 1-based
// physical lines of the fixture, matching
// test/fixtures/README-opencode-event-trace.md. Every `plugin.setup` line runs
// the real hand-over (`takeOver`, what the default export's setup does): one
// in the same pid takes over from the live core (line 316: OpenCode sets the
// plugin up again for proj2 in the same server), one with a new pid is a new
// server process with nothing to take over from (line 403). The cores are
// never attached or swept: events go straight to the core's reducer. Other
// non-event lines are only counted. REPLAY_TRAIL=1 prints the whole trail.

const TRACE = fileURLToPath(new URL('./fixtures/opencode-event-trace.jsonl', import.meta.url));

const PANES = parsePanes(
  'octest\t1\t1\topencode\t/home/user/proj\t%1\n' +
  'octest2\t1\t1\topencode\t/home/user/proj\t%2\n' +
  'octest3\t1\t1\topencode\t/home/user/proj2\t%3\n',
);
const SINCE = new Map([['%1', 0], ['%2', 0], ['%3', 0]]);
const END_RE = /^session\.execution\.(succeeded|interrupted|failed)$/;

test('the recorded OpenCode trace drives the per-pane markers through every scenario', () => {
  expect(PANES.map((p) => p.session)).toEqual(['octest', 'octest2', 'octest3']);
  const lines = readFileSync(TRACE, 'utf8').split('\n');
  if (lines.at(-1) === '') lines.pop();

  const opts = { home: '/nonexistent', listPanes: async () => null, now: () => 0 };
  let core = null;
  let setupPid = null;
  const setups = [];
  const trail = [];
  lines.forEach((text, i) => {
    const n = i + 1;
    const rec = JSON.parse(text);
    if (rec.kind === 'plugin.setup') {
      core = takeOver(rec.pid === setupPid ? core : null, opts);
      setups.push({ n, samePid: rec.pid === setupPid });
      setupPid = rec.pid;
    }
    if (rec.kind === 'event') core.reducer.apply(rec.event);
    const fold = foldForPanes(core.reducer, PANES, SINCE, 0);
    trail.push({ n, kind: rec.kind, type: rec.event?.type ?? '', fold, created: rec.event?.created });
  });
  expect(trail).toHaveLength(427);

  const sc = (f) => `${f.state}/${f.cause}`;
  const st = ({ state, cause, ts }) => ({ state, cause, ts });
  const trailOf = (name) => (n) => sc(trail[n - 1].fold.get(name));
  const at = trailOf('%1');
  const trail2 = trailOf('%2');
  const trail3 = trailOf('%3');
  if (process.env.REPLAY_TRAIL) {
    for (const t of trail) {
      console.log(`${t.n}\t${t.kind === 'event' ? t.type : t.kind}\t${sc(t.fold.get('%1'))}\t${sc(t.fold.get('%2'))}\t${sc(t.fold.get('%3'))}`);
    }
  }

  // (a) warm-up, auto-allowed. A created session that has not started yet is
  // not a finished turn.
  expect(at(15)).toBe('ready/start'); expect(at(17)).toBe('ready/start');
  expect(at(18)).toBe('working/prompt'); expect(at(46)).toBe('ready/stop');
  // (b) Allow once.
  expect(at(60)).toBe('blocked/permission'); expect(at(61)).toBe('working/unblock'); expect(at(78)).toBe('ready/stop');
  // (c) reject with Escape.
  expect(at(92)).toBe('blocked/permission'); expect(at(93)).toBe('working/unblock'); expect(at(97)).toBe('ready/stop');
  // (e) question answered, (f) question dismissed.
  expect(at(127)).toBe('blocked/question'); expect(at(129)).toBe('working/unblock'); expect(at(142)).toBe('ready/stop');
  expect(at(155)).toBe('blocked/question'); expect(at(156)).toBe('working/unblock'); expect(at(160)).toBe('ready/stop');
  // (g) plain text turn.
  expect(at(173)).toBe('ready/stop');
  // (h) Always allow.
  expect(at(187)).toBe('blocked/permission'); expect(at(188)).toBe('working/unblock'); expect(at(204)).toBe('ready/stop');
  // (i) messy background shell: the shell from 221 runs until 247.
  expect(at(219)).toBe('blocked/permission'); expect(at(242).startsWith('working')).toBe(true); // shell still running
  expect(at(248)).toBe('working/resume'); expect(at(266)).toBe('ready/stop');
  // (j) clean background shell: the turn ends at 298 while the shell runs.
  expect(at(280)).toBe('blocked/permission'); expect(at(298)).toBe('working/delegated'); // background gate
  expect(at(303)).toBe('working/resume'); expect(at(313)).toBe('ready/stop');
  // (k) the same-pid setup for proj2 at 316 is a hand-over: everything known
  // about proj survives it, so octest keeps its finished turn from 313.
  expect(setups).toEqual([{ n: 1, samePid: false }, { n: 316, samePid: true }, { n: 403, samePid: false }]);
  expect(at(316)).toBe('ready/stop'); expect(trail[315].fold.get('%1').ts).toBe(Math.floor(trail[312].created / 1000));
  // (k)/(l) a second session in proj folds into both proj panes; proj2 has none.
  expect(trail2(343)).toBe('working/prompt'); expect(at(343)).toBe('working/prompt'); expect(trail3(343)).toBe('ready/start');
  expect(at(344)).toBe(at(343)); // duplicate changes nothing
  // The second session's session.created (336) must not hide octest's finished turn from 313.
  for (let n = 313; n <= 342; n++) expect(at(n), `line ${n}`).toBe('ready/stop');
  expect(trail[341].fold.get('%1').ts).toBe(Math.floor(trail[312].created / 1000));
  // (q) `opencode -c` in a fresh server: no session.created, directory learned at 415.
  expect(at(416)).toBe('working/prompt'); expect(at(426)).toBe('ready/stop');

  // The two proj panes always show the same fold; proj2 never sees a session.
  for (const t of trail) {
    expect(st(t.fold.get('%2')), `line ${t.n}`).toEqual(st(t.fold.get('%1')));
    expect(t.fold.get('%3'), `line ${t.n}`).toEqual({ session: 'octest3', state: 'ready', cause: 'start', ts: 0 });
  }
  // Before the first session exists, and after the server restart until the
  // resumed session's first turn, the proj panes read ready/start.
  for (const n of [1, 14, 403, 414, 415]) expect(at(n), `line ${n}`).toBe('ready/start');

  // The marker ts at 46 equals the execution.succeeded created time in seconds.
  expect(trail[45].type).toBe('session.execution.succeeded');
  expect(trail[45].fold.get('%1').ts).toBe(Math.floor(trail[45].created / 1000));
  expect(markerLine('octest', trail[45].fold.get('%1'), '%1')).toBe(`octest:ready:${Math.floor(trail[45].created / 1000)}:stop:%1\n`);

  // No execution.succeeded|interrupted|failed line ever leaves octest blocked.
  const ends = trail.filter((t) => t.kind === 'event' && END_RE.test(t.type));
  expect(ends.length).toBeGreaterThan(10);
  for (const t of ends) expect(at(t.n).startsWith('blocked'), `line ${t.n}`).toBe(false);
});
