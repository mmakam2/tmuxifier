// Agent workers: the per-box settings rules and the worker session rules. Pure, no I/O
// (design sections 5.1 and 5.2).
//
//   <box id>: {
//     projects: [ { name, dir, trust } ],   // 0..8, order kept; the first is the default
//     mailStart: false,                     // may a message start a worker here
//     max: 3,                               // worker sessions allowed on this box, 1..8
//     closeIdleMin: null                    // close an idle worker after this many minutes,
//                                           // 5..1440; null is off, and is what a record written
//                                           // before the setting existed reads as
//   }
//
// A project is the operator's own entry: `name` is only ever a lookup key (a lead names a
// project, the server finds its directory), and `dir` is the operator's directory on the box.
// That directory reaches a shell, so it is checked twice with the same rule: `normalizeWorkers`
// refuses a bad one when the record is written, and the starter calls `isWorkerDir` again on
// the value it is about to single-quote into the remote script, because a record read back
// from `data/agent-workers.json` is a file, not proof (an edit by hand, or an older writer,
// would otherwise reach the box). `isWorkerDir` is the one definition of "a safe directory"
// for both checks, so they cannot drift apart.
//
// Explicit values are validated, never rewritten: a bad name, directory, `max` or `closeIdleMin`
// throws, it is not trimmed, lower-cased, parsed or clamped (`'30'` is refused, not read as 30).
// `trust` and `mailStart` are on only for a literal `true`. An omitted or null `closeIdleMin` is
// off (`null`), never `CLOSE_IDLE_DEFAULT`: that is only the number a form offers when the
// operator ticks the setting on. Names are collected in a Set, never as keys of an object, so no
// user-controlled string is a property name here.
//
// A worker is a tmux session named `worker-<project>-<n>`. What is running is counted from the
// box's own pane listing (the caller passes it in), so the count survives a restart of
// Tmuxifier and needs no stored state. `isWorkerSession` is the strict test of that name (the
// project part must itself be a project name, the number starts at 1), and `workerQuiet` is the
// rule for "this worker session is quiet": it answers from what the caller already holds (the
// box's pane rows, pane marks and session rows) and never closes anything or looks at a clock.
//
// `WORKER_ORIGINS` is the closed list of ways a worker comes to be, for whoever records or reads
// one: a message started it (`mail`) or the operator pressed Start (`operator`). Nothing in this
// module records an origin.
//
// `AGENT_MODELS` and `AGENT_EFFORTS` are what an agent that sends work may ask for it to run on
// (`tmx send --model`, `--effort`): Claude Code's own words, and deliberately not all of them. They
// are lookup keys like every other list here: the listener, the store and the start script each
// check a word against them, and the script writes the table's word, never the sender's.

import { agentKindOf } from './agentKind.js';
import { SESSION_NAME_RE } from './sshCommand.js';

export const PROJECT_NAME_RE = /^[a-z0-9][a-z0-9-]{0,23}$/;
export const WORKER_DIR_RE = /^\/[A-Za-z0-9._/-]{1,199}$/;

export const MAX_PROJECTS = 8;
export const WORKERS_MAX_LIMIT = 8;
export const WORKERS_MAX_DEFAULT = 3;
export const WORKER_PREFIX = 'worker-';
// `worker-<project>-<n>`: the project part is a project name, the number is 1..9999 with no
// leading zero. Stricter than WORKER_PREFIX alone (`worker-x` is not a worker session), and
// within SESSION_NAME_RE (7 + 24 + 1 + 4 <= 64), so a name that passes is also a valid tmux target.
export const WORKER_SESSION_RE = /^worker-[a-z0-9][a-z0-9-]{0,23}-[1-9][0-9]{0,3}$/;

// "Close a worker that sat idle" bounds, in minutes. The default is only what a form shows when
// the setting is first ticked on; a stored or omitted value is null (off), never the default.
export const CLOSE_IDLE_MIN = 5;
export const CLOSE_IDLE_MAX = 1440;
export const CLOSE_IDLE_DEFAULT = 30;

// Closed lists: a mode or an agent is a lookup key, nothing a caller types reaches a shell.
export const WORKER_MODES = Object.freeze(['interactive']);
export const WORKER_AGENTS = Object.freeze({
  claude: Object.freeze({ launch: 'claude', kind: 'claude' }),
});
// How a worker came to be: a message started it (`mail`), or the operator pressed Start
// (`operator`). A closed list, so a value read back from a file is looked up, never trusted.
export const WORKER_ORIGINS = Object.freeze(['mail', 'operator']);

// The model aliases and effort levels a sender may name (see the header).
export const AGENT_MODELS = Object.freeze(['haiku', 'sonnet', 'opus']);
export const AGENT_EFFORTS = Object.freeze(['low', 'medium', 'high']);

export const EMPTY_WORKERS = Object.freeze({
  projects: Object.freeze([]),
  mailStart: false,
  max: WORKERS_MAX_DEFAULT,
  closeIdleMin: null,
});

// Absolute, in the allowlist, no `..` segment, no `//`, no trailing `/`. The regex has no `m`
// flag, so `$` does not match before a trailing newline.
export function isWorkerDir(dir) {
  return typeof dir === 'string'
    && WORKER_DIR_RE.test(dir)
    && !dir.includes('//')
    && !dir.endsWith('/')
    && !dir.split('/').includes('..');
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function normalizeProject(raw, seen) {
  if (!isPlainObject(raw)) throw new Error('project must be an object');
  if (typeof raw.name !== 'string' || !PROJECT_NAME_RE.test(raw.name)) throw new Error('bad project name');
  // The name passed the allowlist above, so it is safe to put in a message.
  if (!isWorkerDir(raw.dir)) throw new Error(`bad directory for project ${raw.name}`);
  if (seen.has(raw.name)) throw new Error(`duplicate project name: ${raw.name}`);
  seen.add(raw.name);
  return { name: raw.name, dir: raw.dir, trust: raw.trust === true };
}

export function normalizeWorkers(raw) {
  if (!isPlainObject(raw)) throw new Error('workers must be an object');
  let projects = [];
  if (raw.projects !== undefined) {
    if (!Array.isArray(raw.projects)) throw new Error('projects must be an array');
    if (raw.projects.length > MAX_PROJECTS) throw new Error('too many projects');
    const seen = new Set();
    projects = raw.projects.map((p) => normalizeProject(p, seen));
  }
  let max = WORKERS_MAX_DEFAULT;
  if (raw.max !== undefined) {
    if (!Number.isInteger(raw.max) || raw.max < 1 || raw.max > WORKERS_MAX_LIMIT) {
      throw new Error(`max must be 1 to ${WORKERS_MAX_LIMIT}`);
    }
    max = raw.max;
  }
  let closeIdleMin = null;
  if (raw.closeIdleMin !== undefined && raw.closeIdleMin !== null) {
    if (!Number.isInteger(raw.closeIdleMin) || raw.closeIdleMin < CLOSE_IDLE_MIN || raw.closeIdleMin > CLOSE_IDLE_MAX) {
      throw new Error(`closeIdleMin must be ${CLOSE_IDLE_MIN} to ${CLOSE_IDLE_MAX}`);
    }
    closeIdleMin = raw.closeIdleMin;
  }
  return { projects, mailStart: raw.mailStart === true, max, closeIdleMin };
}

// Whether `name` is a worker session's name as the starter builds it. Any value that is not a
// string is not one (a one-element array would otherwise be read as its element).
export function isWorkerSession(name) {
  return typeof name === 'string' && SESSION_NAME_RE.test(name) && WORKER_SESSION_RE.test(name);
}

// `worker-<project>-<n>`, n the lowest number from 1 that is not in `sessionNames`. A leftover
// session keeps its number, so a new worker never takes over its name. The project is checked
// again here so the result always passes SESSION_NAME_RE (7 + 24 + 1 + digits <= 64).
export function workerSessionName(project, sessionNames) {
  if (typeof project !== 'string' || !PROJECT_NAME_RE.test(project)) throw new Error('bad project name');
  const taken = new Set(sessionNames);
  let n = 1;
  while (taken.has(`${WORKER_PREFIX}${project}-${n}`)) n += 1;
  return `${WORKER_PREFIX}${project}-${n}`;
}

// Worker sessions with any pane running the agent, each counted once, from pane rows
// ({ session, cmd, ... }[]). The pane command is part of the test because a worker's name can
// outlive its Claude (design 5.8): a leftover shell is not counted. Any pane, not only the
// active one: an operator who splits a worker's window still has that worker running.
export function runningWorkers(panes) {
  const running = new Set();
  for (const p of panes) {
    if (p && typeof p.session === 'string' && p.session.startsWith(WORKER_PREFIX)
      && agentKindOf(p.cmd) === WORKER_AGENTS.claude.kind) running.add(p.session);
  }
  return running.size;
}

// Whether worker session `session` is quiet, the state an idle-close count is made of. All of
// these hold, and any doubt is false (a worker that is closed by mistake loses
// work, one that is left open loses nothing):
//   - `session` is a worker session's name (`isWorkerSession`);
//   - a pane row of it runs Claude Code (`panes`: the box's `{ session, cmd, ... }` rows). A
//     leftover shell under a worker's name is not a worker that sat idle;
//   - at least one mark names it and every such mark is `ready` (`marks`: the box's pane
//     markers, `{ '%N': { session, state, ... } }`, what `parsePaneMarks` returns). One working or
//     blocked pane, or a state this rule does not know, is not quiet; a session no mark names
//     has no word from its agent, so it is not judged quiet either. Read mark by mark, not from
//     a summary of the session, so that a mark whose state is unknown cannot be outvoted by a
//     ready sibling;
//   - its row in `sessions` (the status probe's session listing, `{ name, attached, ... }`) has
//     `attached === false`: a viewer attached to it is a person looking at it. A row without a
//     boolean `attached`, no row at all, or `sessions` that is not an array is not quiet.
export function workerQuiet({ session, panes, marks, sessions } = {}) {
  if (!isWorkerSession(session)) return false;
  if (!Array.isArray(panes)
    || !panes.some((p) => p && p.session === session && agentKindOf(p.cmd) === WORKER_AGENTS.claude.kind)) return false;
  if (marks === null || typeof marks !== 'object') return false;
  const named = Object.values(marks).filter((m) => m && typeof m === 'object' && m.session === session);
  if (named.length === 0 || !named.every((m) => m.state === 'ready')) return false;
  if (!Array.isArray(sessions)) return false;
  const row = sessions.find((s) => s && s.name === session);
  return row !== undefined && row.attached === false;
}
