// Agent workers, the pure half (design 5.1, 5.4): the rules the Edit Box section
// checks before it saves, and every word it shows. agentWorkersSection.ts is the
// DOM half.
//
// The rules are the server's (src/server/agentWorkerRules.js), copied because the
// web bundle does not import server code; test/agentWorkersView.test.js pins the
// regexes and limits equal and runs one list of directories through both
// `projectProblem` and the server's `isWorkerDir`, and the idle-time limits and
// verdicts (`closeIdleProblem` against `normalizeWorkers`). The server stays the
// authority: a row passing here is still checked on PUT and again before the
// directory reaches a shell.
//
// Explicit values are validated, never rewritten: nothing here trims or
// lower-cases what the operator typed.
import type { WorkerProject, WorkerSettings } from './agentWorkers';
import type { SessionTarget } from './paneHeader';

export const PROJECT_NAME_RE = /^[a-z0-9][a-z0-9-]{0,23}$/;
export const WORKER_DIR_RE = /^\/[A-Za-z0-9._/-]{1,199}$/;
export const MAX_PROJECTS = 8;
export const WORKERS_MAX_LIMIT = 8;
// The idle close (the record's `closeIdleMin`): minutes, null is off. The default is only
// what the field offers when the tick is first set, never a value the record takes by itself.
export const CLOSE_IDLE_MIN = 5;
export const CLOSE_IDLE_MAX = 1440;
export const CLOSE_IDLE_DEFAULT = 30;

const NAME_MSG = 'Name: lowercase letters, digits and dashes, up to 24';
const DIR_MSG = 'Directory: an absolute path with no spaces';
const DUP_MSG = 'That name is already used';
const MAX_MSG = `Worker sessions: a whole number from 1 to ${WORKERS_MAX_LIMIT}`;
const COUNT_MSG = `At most ${MAX_PROJECTS} projects`;
const IDLE_MSG = `Idle time must be ${CLOSE_IDLE_MIN} to ${CLOSE_IDLE_MAX} minutes`;

// The server's isWorkerDir: absolute, in the allowlist, no `..` segment, no `//`,
// no trailing `/`.
function isWorkerDir(dir: string): boolean {
  return WORKER_DIR_RE.test(dir) && !dir.includes('//') && !dir.endsWith('/') && !dir.split('/').includes('..');
}

/** What is wrong with one row, or null. `others` are the rows its name must not repeat
 *  (the section passes the rows above it, so only the later of two equal names is flagged). */
export function projectProblem(p: WorkerProject, others: readonly WorkerProject[]): string | null {
  if (!PROJECT_NAME_RE.test(p.name)) return NAME_MSG;
  if (!isWorkerDir(p.dir)) return DIR_MSG;
  if (others.some((o) => o.name === p.name)) return DUP_MSG;
  return null;
}

export function maxProblem(n: number): string | null {
  return Number.isInteger(n) && n >= 1 && n <= WORKERS_MAX_LIMIT ? null : MAX_MSG;
}

/** null (off) is fine; anything else must be a whole number of minutes in range. An empty or
 *  partial field reaches here as NaN, which is refused. */
export function closeIdleProblem(n: number | null): string | null {
  if (n === null) return null;
  return Number.isInteger(n) && n >= CLOSE_IDLE_MIN && n <= CLOSE_IDLE_MAX ? null : IDLE_MSG;
}

/** The first problem in the record, rows in order, then `max`, then the idle time, or null. */
export function workersProblem(w: WorkerSettings): string | null {
  if (w.projects.length > MAX_PROJECTS) return COUNT_MSG;
  for (let i = 0; i < w.projects.length; i += 1) {
    const problem = projectProblem(w.projects[i], w.projects.slice(0, i));
    if (problem) return problem;
  }
  return maxProblem(w.max) ?? closeIdleProblem(w.closeIdleMin);
}

/** Order counts: the first project is the default. */
export function workersChanged(a: WorkerSettings, b: WorkerSettings): boolean {
  if (a.mailStart !== b.mailStart || a.max !== b.max || a.closeIdleMin !== b.closeIdleMin || a.projects.length !== b.projects.length) return true;
  return a.projects.some((p, i) => {
    const q = b.projects[i];
    return p.name !== q.name || p.dir !== q.dir || p.trust !== q.trust;
  });
}

export function startLabel(project: string): string {
  return `Start Claude in ${project}`;
}

/** The pane picker's start rows (design 5.4), one per project in the order listed,
 *  appended after the session and window rows. A project name is a lookup key the
 *  server resolves; the row never carries a directory. */
export function startTargetsOf(projects: readonly { name: string }[]): SessionTarget[] {
  return projects.map((p) => ({ kind: 'start', value: `start:${p.name}`, label: startLabel(p.name), session: '', project: p.name }));
}
