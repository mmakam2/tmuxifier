// The parser of buildReadLayoutRemote's answer (boxActions.js): one row per window of the named
// sessions and a closing marker. Everything in a row came off a box, so every field is
// allowlisted and a row that fails any check drops instead of the whole answer (parseTmuxWindows'
// posture): a session name that is not a session name, an index that is not a plain decimal of at
// most six digits, an id that is not a window id, an active flag that is not 0 or 1, a pane count
// that is not a plain decimal of at most four digits. The arrangement is the one field that does
// not drop its row: a window whose string fails the rule (tmuxLayout.js) is still a window the
// operator is looking at, so its row stays with `layout: null` and only its splits are lost. The
// name is whatever follows the sixth `:`, rejoined, then cleaned as a probe's window name is.
// At most MAX_ROWS_PER_SESSION rows are kept for each session, so a session with many windows
// never leaves the next one without any. `done` says the marker arrived: without it the read was
// cut off.
//
// A window name can carry a raw newline (tmux keeps it, measured on 3.6), so a name can be
// written to look like more rows of the answer, say an active window of its own, of its own
// session or of another session the same read names. The parser cannot tell such a row from a
// real one. tmux still prints the real row of every window, so a forged row that contradicts a
// real one leaves a trace: a second active row, or a window number or id seen twice. Enough
// forged rows can instead push the real ones past the cap, where they are dropped and contradict
// nothing; a session whose rows reach the cap is therefore treated as contradicting itself (so a
// session that really has 200 windows or more reads as a failed read). sessionWindows is the only
// way to ask for a session's rows, and it answers null for a session whose rows contradict each
// other or reach the cap: nothing is then said about which window is in front or which id a
// number names. A forged row that contradicts nothing leaves no trace: one that is not active and
// uses a fresh number and id, or any row of a session tmux printed no row for (one that is not on
// the box). Such a row can only name a number, an id or an arrangement that passed the rules
// above, which a script then uses as an exact, session-qualified target or a checked string, and
// tmux judges that.
//
// Pure: no I/O, and it never throws, whatever it is given. Pinned by test/layoutBuilders.test.js
// (the parser) and test/layoutTmux.integration.test.js (against a real tmux).

import { LAYOUT_ROW_TAG, LAYOUT_READ_DONE } from './boxActions.js';
import { SESSION_NAME_RE, WINDOW_ID_RE } from './sshCommand.js';
import { cleanWindowName } from './status.js';
import { isWindowLayout } from './tmuxLayout.js';

const MAX_ROWS_PER_SESSION = 200;
const INDEX_RE = /^\d{1,6}$/;
const COUNT_RE = /^\d{1,4}$/;
const ROW_PREFIX = `${LAYOUT_ROW_TAG} `;

// `{ done, rows: [{ session, index, id, active, panes, layout, name }] }`; `layout` is the
// arrangement string, or null when it does not pass the rule for that many panes.
export function parseLayoutRows(stdout) {
  const rows = [];
  const perSession = new Map();
  let done = false;
  for (const line of String(stdout).split(/\r?\n/)) {
    if (line.trim() === LAYOUT_READ_DONE) { done = true; continue; }
    if (!line.startsWith(ROW_PREFIX)) continue;
    const parts = line.slice(ROW_PREFIX.length).split(':');
    if (parts.length < 7) continue;
    const [session, indexRaw, id, activeRaw, panesRaw, layout] = parts;
    if (!SESSION_NAME_RE.test(session) || !INDEX_RE.test(indexRaw) || !WINDOW_ID_RE.test(id)) continue;
    if (activeRaw !== '0' && activeRaw !== '1') continue;
    if (!COUNT_RE.test(panesRaw)) continue;
    const kept = perSession.get(session) ?? 0;
    if (kept >= MAX_ROWS_PER_SESSION) continue;
    perSession.set(session, kept + 1);
    const panes = Number(panesRaw);
    rows.push({
      session,
      index: Number(indexRaw),
      id,
      active: activeRaw === '1',
      panes,
      layout: isWindowLayout(layout, panes) ? layout : null,
      name: cleanWindowName(parts.slice(6).join(':')),
    });
  }
  return { done, rows };
}

// The rows of `session`, in the order they were read: `[]` when it has none, and null when they
// contradict each other (more than one active row, or a window id or a window number twice) or
// reach MAX_ROWS_PER_SESSION (a real row may have been dropped behind forged ones), which a forged
// row in a window name produces. See the header.
export function sessionWindows(rows, session) {
  const mine = rows.filter((r) => r.session === session);
  if (mine.length >= MAX_ROWS_PER_SESSION) return null;
  const ids = new Set(mine.map((r) => r.id));
  const numbers = new Set(mine.map((r) => r.index));
  if (ids.size !== mine.length || numbers.size !== mine.length || mine.filter((r) => r.active).length > 1) return null;
  return mine;
}

// The row of `session` whose window number is `index`, or null when there is none or the
// session's rows are ambiguous (sessionWindows). What turns a saved window number into an id.
export function windowAt(rows, session, index) {
  const mine = sessionWindows(rows, session);
  return mine === null ? null : mine.find((r) => r.index === index) ?? null;
}

// The window in front of `session`: its active row, as `{ window: { index, name }, splits }`.
// `splits` is `{ panes, layout }`, or null when that row's arrangement failed the rule. Null when
// the session has no active row in `rows` (it was not there, or its row was dropped) and when its
// rows are ambiguous (sessionWindows).
export function frontWindow(rows, session) {
  const mine = sessionWindows(rows, session);
  const row = mine === null ? undefined : mine.find((r) => r.active);
  if (!row) return null;
  return {
    window: { index: row.index, name: row.name },
    splits: row.layout === null ? null : { panes: row.panes, layout: row.layout },
  };
}
