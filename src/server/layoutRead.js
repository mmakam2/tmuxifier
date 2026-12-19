// The parser of buildReadLayoutRemote's answer (boxActions.js): one row per window of the named
// sessions and a closing marker. Everything in a row came off a box, so every field is
// allowlisted and a row that fails any check drops instead of the whole answer (parseTmuxWindows'
// posture): a session name that is not a session name, an index that is not a plain decimal of at
// most six digits, an id that is not a window id, an active flag that is not 0 or 1, a pane count
// that is not a plain decimal of at most four digits. The arrangement is the one field that does
// not drop its row: a window whose string fails the rule (tmuxLayout.js) is still a window the
// operator is looking at, so its row stays with `layout: null` and only its splits are lost. The
// name is whatever follows the sixth `:`, rejoined, then cleaned as a probe's window name is.
// At most MAX_ROWS rows are kept. `done` says the marker arrived: without it the read was cut off.
// Pure: no I/O, and it never throws, whatever it is given. Pinned by test/layoutBuilders.test.js
// (the parser) and test/layoutTmux.integration.test.js (against a real tmux).

import { LAYOUT_ROW_TAG, LAYOUT_READ_DONE } from './boxActions.js';
import { SESSION_NAME_RE, WINDOW_ID_RE } from './sshCommand.js';
import { cleanWindowName } from './status.js';
import { isWindowLayout } from './tmuxLayout.js';

const MAX_ROWS = 200;
const INDEX_RE = /^\d{1,6}$/;
const COUNT_RE = /^\d{1,4}$/;
const ROW_PREFIX = `${LAYOUT_ROW_TAG} `;

// `{ done, rows: [{ session, index, id, active, panes, layout, name }] }`; `layout` is the
// arrangement string, or null when it does not pass the rule for that many panes.
export function parseLayoutRows(stdout) {
  const rows = [];
  let done = false;
  for (const line of String(stdout).split(/\r?\n/)) {
    if (line.trim() === LAYOUT_READ_DONE) { done = true; continue; }
    if (rows.length >= MAX_ROWS || !line.startsWith(ROW_PREFIX)) continue;
    const parts = line.slice(ROW_PREFIX.length).split(':');
    if (parts.length < 7) continue;
    const [session, indexRaw, id, activeRaw, panesRaw, layout] = parts;
    if (!SESSION_NAME_RE.test(session) || !INDEX_RE.test(indexRaw) || !WINDOW_ID_RE.test(id)) continue;
    if (activeRaw !== '0' && activeRaw !== '1') continue;
    if (!COUNT_RE.test(panesRaw)) continue;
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

// The window in front of `session`: its active row, as `{ window: { index, name }, splits }`.
// `splits` is `{ panes, layout }`, or null when that row's arrangement failed the rule. Null when
// the session has no active row in `rows` (it was not there, or its row was dropped).
export function frontWindow(rows, session) {
  const row = rows.find((r) => r.session === session && r.active);
  if (!row) return null;
  return {
    window: { index: row.index, name: row.name },
    splits: row.layout === null ? null : { panes: row.panes, layout: row.layout },
  };
}
