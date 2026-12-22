import { describe, expect, test } from 'vitest';
import {
  AGENT_EFFORTS,
  AGENT_MODELS,
  CLOSE_IDLE_DEFAULT,
  CLOSE_IDLE_MAX,
  CLOSE_IDLE_MIN,
  EMPTY_WORKERS,
  MAX_PROJECTS,
  PROJECT_NAME_RE,
  WORKER_AGENTS,
  WORKER_DIR_RE,
  WORKER_MODES,
  WORKER_ORIGINS,
  WORKER_PREFIX,
  WORKER_SESSION_RE,
  WORKERS_MAX_DEFAULT,
  WORKERS_MAX_LIMIT,
  isWorkerDir,
  isWorkerSession,
  normalizeWorkers,
  runningWorkers,
  workerQuiet,
  workerSessionName,
} from '../src/server/agentWorkerRules.js';
import { SESSION_NAME_RE } from '../src/server/sshCommand.js';

describe('constants', () => {
  test('are the values the design names, and frozen', () => {
    expect([MAX_PROJECTS, WORKERS_MAX_LIMIT, WORKERS_MAX_DEFAULT, WORKER_PREFIX]).toEqual([8, 8, 3, 'worker-']);
    expect(WORKER_MODES).toEqual(['interactive']);
    expect(WORKER_AGENTS).toEqual({ claude: { launch: 'claude', kind: 'claude' } });
    expect(EMPTY_WORKERS).toEqual({ projects: [], mailStart: false, max: 3, closeIdleMin: null });
    expect([CLOSE_IDLE_MIN, CLOSE_IDLE_MAX, CLOSE_IDLE_DEFAULT]).toEqual([5, 1440, 30]);
    expect(WORKER_ORIGINS).toEqual(['mail', 'operator']);
    for (const o of [WORKER_MODES, WORKER_AGENTS, WORKER_AGENTS.claude, WORKER_ORIGINS, EMPTY_WORKERS, EMPTY_WORKERS.projects])
      expect(Object.isFrozen(o)).toBe(true);
    expect(PROJECT_NAME_RE.test('a0-b')).toBe(true);
    expect(WORKER_DIR_RE.test('/opt/x')).toBe(true);
  });
});

describe('isWorkerDir', () => {
  test('accepts absolute paths in the allowlist only', () => {
    for (const ok of ['/opt/billing-api', '/root/dir', '/srv/a.b_c-d/e']) expect(isWorkerDir(ok)).toBe(true);
    for (const bad of ['', '/', 'opt/x', '/opt/x/', '/opt//x', '/opt/../etc', '/opt/x y', "/opt/x'", '/opt/$HOME', '/opt/x;ls', `/${'a'.repeat(200)}`, 7, null])
      expect(isWorkerDir(bad)).toBe(false);
  });
  test('a dot-dot segment is refused wherever it stands, a longer dotted name is not', () => {
    for (const bad of ['/..', '/../x', '/opt/..', '/opt/../x']) expect(isWorkerDir(bad)).toBe(false);
    for (const ok of ['/opt/...', '/opt/..x', '/opt/x..y', '/.hidden']) expect(isWorkerDir(ok)).toBe(true);
  });
  test('a newline or a non-string never passes', () => {
    for (const bad of ['/opt/x\n', '/opt/\nx', '/opt/x\r', undefined, {}, ['/opt/x'], true]) expect(isWorkerDir(bad)).toBe(false);
  });
  test('the longest allowed path passes, one more character does not', () => {
    expect(isWorkerDir(`/${'a'.repeat(199)}`)).toBe(true);
    expect(isWorkerDir(`/${'a'.repeat(200)}`)).toBe(false);
  });
});

describe('normalizeWorkers', () => {
  test('fills defaults and keeps order', () => {
    expect(normalizeWorkers({ projects: [{ name: 'api', dir: '/opt/billing-api' }, { name: 'web', dir: '/opt/web', trust: true }] }))
      .toEqual({ projects: [{ name: 'api', dir: '/opt/billing-api', trust: false }, { name: 'web', dir: '/opt/web', trust: true }], mailStart: false, max: 3, closeIdleMin: null });
  });
  test('an empty object is the empty record, as a fresh copy', () => {
    const w = normalizeWorkers({});
    expect(w).toEqual(EMPTY_WORKERS);
    expect(w).not.toBe(EMPTY_WORKERS);
    expect(Object.isFrozen(w.projects)).toBe(false);
  });
  test('refuses bad input, naming the field', () => {
    const p = (name, dir) => ({ name, dir });
    expect(() => normalizeWorkers(null)).toThrow('workers must be an object');
    expect(() => normalizeWorkers([])).toThrow('workers must be an object');
    expect(() => normalizeWorkers('x')).toThrow('workers must be an object');
    expect(() => normalizeWorkers({ projects: 'x' })).toThrow('projects must be an array');
    expect(() => normalizeWorkers({ projects: Array.from({ length: 9 }, (_, i) => p(`p${i}`, '/opt/x')) })).toThrow('too many projects');
    expect(() => normalizeWorkers({ projects: [p('API', '/opt/x')] })).toThrow('bad project name');
    expect(() => normalizeWorkers({ projects: [p('api', '/opt/../x')] })).toThrow('bad directory');
    expect(() => normalizeWorkers({ projects: [p('api', '/opt/x'), p('api', '/opt/y')] })).toThrow('duplicate project name');
    for (const max of [0, 9, 1.5, '3']) expect(() => normalizeWorkers({ projects: [], max })).toThrow('max must be 1 to 8');
  });
  test('a name that is not a project name is refused', () => {
    for (const name of ['', '-a', 'a_b', 'a b', 'a'.repeat(25), '../x', 7, null, undefined])
      expect(() => normalizeWorkers({ projects: [{ name, dir: '/opt/x' }] })).toThrow('bad project name');
    expect(normalizeWorkers({ projects: [{ name: 'a'.repeat(24), dir: '/opt/x' }] }).projects[0].name).toBe('a'.repeat(24));
  });
  test('a project that is not an object is refused', () => {
    for (const project of [null, 'api', 7, [], undefined])
      expect(() => normalizeWorkers({ projects: [project] })).toThrow('project must be an object');
  });
  test('eight projects pass, and the limits of max are inclusive', () => {
    const projects = Array.from({ length: 8 }, (_, i) => ({ name: `p${i}`, dir: '/opt/x' }));
    expect(normalizeWorkers({ projects }).projects).toHaveLength(8);
    expect(normalizeWorkers({ projects: [], max: 1 }).max).toBe(1);
    expect(normalizeWorkers({ projects: [], max: 8 }).max).toBe(8);
  });
  test('max is never defaulted for a value that was sent', () => {
    expect(() => normalizeWorkers({ max: null })).toThrow('max must be 1 to 8');
    expect(() => normalizeWorkers({ max: NaN })).toThrow('max must be 1 to 8');
    expect(normalizeWorkers({}).max).toBe(3);
  });
  test('closeIdleMin is null when absent or null, and an integer 5 to 1440 is kept', () => {
    expect(normalizeWorkers({}).closeIdleMin).toBeNull();
    expect(normalizeWorkers({ closeIdleMin: undefined }).closeIdleMin).toBeNull();
    expect(normalizeWorkers({ closeIdleMin: null }).closeIdleMin).toBeNull();
    for (const n of [5, 30, 1440]) expect(normalizeWorkers({ closeIdleMin: n }).closeIdleMin).toBe(n);
  });
  test('closeIdleMin outside the range, or not an integer, is refused and never clamped or parsed', () => {
    for (const bad of [4, 1441, 0, -5, 30.5, '30', true, false, NaN, Infinity, [], {}, [30]])
      expect(() => normalizeWorkers({ closeIdleMin: bad }), JSON.stringify(bad)).toThrow('closeIdleMin must be 5 to 1440');
  });
  test('trust and mailStart are on only for a literal true', () => {
    const w = normalizeWorkers({ projects: [{ name: 'api', dir: '/opt/x', trust: 'yes' }], mailStart: 1 });
    expect(w.projects[0].trust).toBe(false);
    expect(w.mailStart).toBe(false);
    expect(normalizeWorkers({ projects: [{ name: 'api', dir: '/opt/x', trust: true }], mailStart: true }))
      .toMatchObject({ mailStart: true, projects: [{ trust: true }] });
  });
  test('only the three project fields survive', () => {
    const w = normalizeWorkers({ projects: [{ name: 'api', dir: '/opt/x', launch: 'rm -rf /', mode: 'x' }], extra: 1 });
    expect(w).toEqual({ projects: [{ name: 'api', dir: '/opt/x', trust: false }], mailStart: false, max: 3, closeIdleMin: null });
  });
  test('the result does not share the input objects', () => {
    const input = { name: 'api', dir: '/opt/x' };
    const w = normalizeWorkers({ projects: [input] });
    expect(w.projects[0]).not.toBe(input);
  });
});

describe('workerSessionName', () => {
  test('takes the lowest free number, skipping leftovers', () => {
    expect(workerSessionName('api', [])).toBe('worker-api-1');
    expect(workerSessionName('api', ['main', 'worker-api-1', 'worker-api-3', 'worker-web-2'])).toBe('worker-api-2');
  });
  test('a number is taken only by the same project, and the name is exact', () => {
    expect(workerSessionName('api', ['worker-api-10', 'worker-api-x', 'worker-api-1-2', 'xworker-api-1'])).toBe('worker-api-1');
    expect(workerSessionName('api', ['worker-api-1', 'worker-api-2', 'worker-api-3'])).toBe('worker-api-4');
  });
  test('always passes SESSION_NAME_RE, even for the longest project name', () => {
    const name = workerSessionName('a'.repeat(24), []);
    expect(name).toBe(`worker-${'a'.repeat(24)}-1`);
    expect(SESSION_NAME_RE.test(name)).toBe(true);
  });
  test('refuses a project that is not a project name instead of rewriting it', () => {
    for (const bad of ['API', '', '../x', "a'b", 'a'.repeat(25), 7, null, undefined])
      expect(() => workerSessionName(bad, [])).toThrow('bad project name');
  });
});

describe('runningWorkers', () => {
  const row = (session, pane, cmd) => ({ session, windowId: '@1', pane, index: 0, active: true, zoomed: false, cmd });
  test('counts worker sessions with a pane running claude', () => {
    expect(runningWorkers([
      row('worker-api-1', '%1', 'claude'), row('worker-api-2', '%2', 'zsh'),
      row('worker-x', '%3', 'claude'), row('main', '%4', 'claude'), row('worker-web-1', '%5', 'codex'),
    ])).toBe(2);
  });
  test('counts a worker session once when any of its panes runs claude', () => {
    expect(runningWorkers([
      { session: 'worker-site-1', pane: '%1', cmd: 'zsh' }, { session: 'worker-site-1', pane: '%2', cmd: 'claude' },
      { session: 'worker-site-2', pane: '%3', cmd: 'zsh' }, { session: 'main', pane: '%4', cmd: 'claude' },
    ])).toBe(1);
    expect(runningWorkers([row('worker-a-1', '%1', 'claude'), row('worker-a-1', '%2', 'claude')])).toBe(1);
  });
  test('an empty listing, and a listing with malformed rows, count what is well formed', () => {
    expect(runningWorkers([])).toBe(0);
    expect(runningWorkers([null, undefined, 7, {}, { session: 7, cmd: 'claude' }, { session: 'worker-a-1' }, { session: 'worker-a-2', cmd: 'claude' }])).toBe(1);
    // the session rows' shape is not pane rows
    expect(runningWorkers([{ name: 'worker-a-1', paneCmd: 'claude' }])).toBe(0);
  });
  test('claude with a version suffix is claude, and the prefix must lead the name', () => {
    expect(runningWorkers([{ session: 'worker-a-1', cmd: 'claude-2.1' }, { session: 'my-worker-a-1', cmd: 'claude' }])).toBe(1);
  });
});

describe('WORKER_SESSION_RE and isWorkerSession', () => {
  test('a worker session is worker-<project>-<n>, n from 1', () => {
    for (const ok of ['worker-api-1', 'worker-my-api-12', 'worker-a-9999', `worker-${'a'.repeat(24)}-1`, 'worker-0a-1'])
      expect(isWorkerSession(ok), ok).toBe(true);
  });
  test('anything else is not one', () => {
    for (const bad of [
      'worker-api-0', 'worker-api', 'worker--1', 'worker-API-1', 'web', 'worker-api-01', 'worker-api-10000',
      'worker-api-1-2x', 'worker-api-x', 'xworker-api-1', 'worker-api-1\n', 'worker-a_b-1', `worker-${'a'.repeat(25)}-1`,
      'worker-', '', 'Worker-api-1',
    ]) expect(isWorkerSession(bad), JSON.stringify(bad)).toBe(false);
    for (const bad of [7, null, undefined, {}, ['worker-api-1'], true]) expect(isWorkerSession(bad)).toBe(false);
  });
  test('worker-api-1-2 reads as project api-1 number 2, which is a worker name', () => {
    expect(isWorkerSession('worker-api-1-2')).toBe(true);
  });
  test('every name workerSessionName builds is one, and one SESSION_NAME_RE accepts', () => {
    for (const project of ['a', 'api', 'my-api', 'a'.repeat(24)]) {
      const name = workerSessionName(project, ['x']);
      expect(isWorkerSession(name)).toBe(true);
      expect(SESSION_NAME_RE.test(name)).toBe(true);
    }
    expect(WORKER_SESSION_RE.source).toBe('^worker-[a-z0-9][a-z0-9-]{0,23}-[1-9][0-9]{0,3}$');
  });
});

describe('workerQuiet', () => {
  const row = (session, pane, cmd) => ({ session, windowId: '@1', pane, index: 0, active: true, zoomed: false, cmd });
  const mark = (session, state) => ({ session, state, cause: null, ts: 1 });
  // A worker that is quiet in every respect; each test breaks one thing.
  const quiet = (over = {}) => ({
    session: 'worker-api-1',
    panes: [row('worker-api-1', '%1', 'claude')],
    marks: { '%1': mark('worker-api-1', 'ready') },
    sessions: [{ name: 'worker-api-1', attached: false }],
    ...over,
  });
  test('true when it runs claude, every mark of it is ready and nobody is attached', () => {
    expect(workerQuiet(quiet())).toBe(true);
  });
  test('false while a viewer is attached, and false when attached is not the boolean false', () => {
    expect(workerQuiet(quiet({ sessions: [{ name: 'worker-api-1', attached: true }] }))).toBe(false);
    for (const attached of [undefined, null, 0, '', 'false']) {
      const row1 = attached === undefined ? { name: 'worker-api-1' } : { name: 'worker-api-1', attached };
      expect(workerQuiet(quiet({ sessions: [row1] })), String(attached)).toBe(false);
    }
  });
  test('false without a row of that name in sessions, or when sessions is not an array', () => {
    expect(workerQuiet(quiet({ sessions: [] }))).toBe(false);
    expect(workerQuiet(quiet({ sessions: [{ name: 'worker-api-2', attached: false }, { name: 'main', attached: false }] }))).toBe(false);
    for (const sessions of [null, undefined, {}, 'x', { 'worker-api-1': { attached: false } }])
      expect(workerQuiet(quiet({ sessions })), JSON.stringify(sessions)).toBe(false);
    expect(workerQuiet(quiet({ sessions: [null, 7, { name: 'worker-api-1', attached: false }] }))).toBe(true);
  });
  test('false while any mark of the session is working or blocked, however many are ready', () => {
    for (const state of ['working', 'blocked', 'done', 'idle', 'bogus', undefined]) {
      expect(workerQuiet(quiet({ marks: { '%1': mark('worker-api-1', state) } })), String(state)).toBe(false);
      expect(workerQuiet(quiet({ marks: { '%1': mark('worker-api-1', 'ready'), '%2': mark('worker-api-1', state) } })), `sibling ${state}`).toBe(false);
    }
  });
  test('false for a worker whose turn is over while its subagent runs', () => {
    expect(workerQuiet(quiet({ marks: { '%1': { ...mark('worker-api-1', 'working'), cause: 'delegated' } } }))).toBe(false);
  });
  test('false when no mark names the session, however the marks are given', () => {
    expect(workerQuiet(quiet({ marks: {} }))).toBe(false);
    expect(workerQuiet(quiet({ marks: { '%9': mark('worker-web-1', 'ready') } }))).toBe(false);
    for (const marks of [null, undefined, 'x', 7, true]) expect(workerQuiet(quiet({ marks })), String(marks)).toBe(false);
  });
  test('a mark of another session never counts, for or against', () => {
    expect(workerQuiet(quiet({ marks: { '%1': mark('worker-api-1', 'ready'), '%2': mark('main', 'working') } }))).toBe(true);
    expect(workerQuiet(quiet({ marks: { '%1': mark('worker-api-1', 'ready'), '%2': null, '%3': 'x' } }))).toBe(true);
  });
  test('a mark that sits on a null-prototype object, as parsePaneMarks builds it, is read', () => {
    const marks = Object.assign(Object.create(null), { '%1': mark('worker-api-1', 'ready') });
    expect(workerQuiet(quiet({ marks }))).toBe(true);
  });
  test('false when no pane of the session runs claude, or the panes are not a list', () => {
    expect(workerQuiet(quiet({ panes: [row('worker-api-1', '%1', 'zsh')] }))).toBe(false);
    expect(workerQuiet(quiet({ panes: [row('worker-api-2', '%1', 'claude'), row('main', '%2', 'claude')] }))).toBe(false);
    expect(workerQuiet(quiet({ panes: [row('worker-api-1', '%1', 'codex')] }))).toBe(false);
    expect(workerQuiet(quiet({ panes: [] }))).toBe(false);
    for (const panes of [null, undefined, {}, 'x']) expect(workerQuiet(quiet({ panes })), String(panes)).toBe(false);
  });
  test('any pane of the session running claude is enough, and a version suffix is claude', () => {
    expect(workerQuiet(quiet({ panes: [row('worker-api-1', '%1', 'zsh'), row('worker-api-1', '%2', 'claude-2.1')] }))).toBe(true);
    expect(workerQuiet(quiet({ panes: [null, 7, row('worker-api-1', '%2', 'claude')] }))).toBe(true);
  });
  test('false for a session that is not a worker session, even when everything else is quiet', () => {
    for (const session of ['main', 'worker-api', 'worker-api-0', 'worker-API-1', 7, null, undefined]) {
      expect(workerQuiet({
        session,
        panes: [row(session, '%1', 'claude')],
        marks: { '%1': mark(session, 'ready') },
        sessions: [{ name: session, attached: false }],
      }), String(session)).toBe(false);
    }
  });
  test('a call with nothing in it is false, never a throw', () => {
    expect(workerQuiet({})).toBe(false);
  });
});

test('the models and efforts a sender may ask for are two short, frozen lists', () => {
  expect(AGENT_MODELS).toEqual(['haiku', 'sonnet', 'opus']);
  expect(AGENT_EFFORTS).toEqual(['low', 'medium', 'high']);
  expect(Object.isFrozen(AGENT_MODELS) && Object.isFrozen(AGENT_EFFORTS)).toBe(true);
});
