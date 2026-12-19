import { buildReadLayoutRemote, buildNewWindowRemote, buildRestoreSplitsRemote, buildEnsureSessionRemote } from './boxActions.js';
import { parseLayoutRows, sessionWindows, windowAt, frontWindow } from './layoutRead.js';
import { isWorkerSession } from './agentWorkerRules.js';
import { SESSION_NAME_RE } from './sshCommand.js';
import { isStamp } from './layoutStore.js';

// What a saved layout does on the boxes, between the layout routes and the boxes. Two actions:
//   - `capture(panes)`, when a layout is saved: reads, for each pane, which tmux window is in
//     front of its session and how that window is split, so the store can keep them;
//   - `create(layoutId, slot, what, stamp)`, on one explicit click: runs exactly one script that
//     makes one missing thing (the session, the window or the window's splits) for one pane of a
//     saved layout.
// `create` is the only way a saved layout causes a command on a box. Its request carries ids, a
// lookup key and a stamp: the session name, the window number and the arrangement string all come
// from the stored record, and the window id a restore targets comes from a read made just before
// it. The stamp is the layout's `updatedAt` as the browser last read it (`isStamp`, exact): it is
// compared with the record and never built into anything, so a key whose label was read from a
// layout since replaced in another tab answers 409 `layout changed` and runs nothing. Nothing here
// writes `box.sessionName`. A box's setup gate is tested before a create reads the box and again
// immediately before it writes, so a setup job that starts during the read is still caught; one
// that starts while the script runs is not.
//
// A create decides from a read and then writes, so two creates of one box must not interleave:
// both would read the same window, both would add the missing panes, and the window would end up
// with more panes than saved and no saved arrangement (the restore's count check stops only the
// final select-layout, after the extra splits). Two tabs on one layout, a reload during a slow
// create, or two slots whose sessions share one window object (a grouped `<name>-N` duplicate)
// all do that. So creates of one box run one after another on a small private chain: a Map from
// the box id (localBoxId for the Host Shell) to the tail of that box's creates, holding the read,
// the checks that depend on it, the second setup gate and the write. A second press then reads
// after the first one's write and finds nothing to create. The refusals that need no read answer
// at once, off the chain, and are made again, from the layout, the pane and the box read again,
// when the create's turn comes (`admit`): a create can wait there many seconds, and a box removed
// or re-addressed meanwhile must get nothing at its old address. The refresh after a 200 runs off
// the chain too; a create that rejects does not stop
// the next one; the entry is dropped when the create that settles is still the box's tail;
// creates of different boxes run side by side. A chain and not concurrency.js's
// mapWithConcurrency (that bounds one batch, it does not order calls that arrive apart) nor
// singleFlight.js (that would hand one create's answer to the other caller). What the chain does
// not order: a write that times out (15 s, 20 s for a session) settles its turn while the shell
// on the box can still be running it, so the next create can read meanwhile; and the chain is
// keyed by box record, so two records for one machine, or a box that points at the Tmuxifier host
// as the service user beside the Host Shell, get two chains that run side by side.
//
// One private function, `readBox`, is the only place a read is run, and the rows it returns are
// asked about only through `layoutRead.js`'s `sessionWindows`, `windowAt` and `frontWindow`. A
// window name can forge rows (read that file's header), so a session whose rows contradict each
// other or reach the row cap counts as a read that failed: a capture leaves the pane unread, a
// create answers 502.
// `readTimeoutMs` bounds a box's read; the Host Shell's `readLayout()` keeps its own fixed bound.
//
// The arrangement string never goes into an answer, also not through tmux's own words: tmux
// echoes a string it refuses (`invalid layout: <the whole string>`, measured on tmux 3.6), and a
// 300-character cut of that still holds a long prefix of it. So a failed `splits` whose words
// name the refusal, or hold the stored string's first 16 characters, is answered with a fixed
// sentence. That is the one scrub, for both transports: a box's words are tested before they are
// cut, the Host Shell's as its own action already cut them.
//
// A capture failure is `Object.assign(new Error(message), { status })`; a create resolves
// `{ status, body }` for the route to send as it is. Pinned by test/layoutActions.test.js.

export const LAYOUT_CREATE_KINDS = Object.freeze(['session', 'window', 'splits']);

const HOST_SHELL_NAME = 'Host Shell';
const SESSION_TIMEOUT_MS = 20000; // the session-create route's own bound
const WRITE_TIMEOUT_MS = 15000; // the window-select route's own bound
const MAX_WORDS = 300;
const ECHO_PREFIX = 16;
const REFUSED_ARRANGEMENT = 'tmux refused the saved arrangement';

const refuse = (status, error) => ({ status, body: { error } });
const fail = (status, message) => Object.assign(new Error(message), { status });

// What a failed script's words become in an answer: trimmed, at most 300 characters, `failed`
// when there are none, and for `splits` the fixed sentence whenever they could carry the saved
// arrangement (see the header).
function failureWords(what, words, layout) {
  if (what === 'splits' && (/invalid layout/i.test(words) || words.includes(layout.slice(0, ECHO_PREFIX)))) {
    return REFUSED_ARRANGEMENT;
  }
  return words.trim().slice(0, MAX_WORDS) || 'failed';
}

export function createLayoutActions({ boxStore, layoutStore, boxActions, localShellActions, setupManager = null, statusPoller = null, localBoxId, localSession, readTimeoutMs = 8000 }) {
  // Reads the windows of `sessions` on `box`, or of the Host Shell's own session when `box` is
  // null. `{ ok: true, rows }`, or `{ ok: false }` for a read that threw, exited non-zero or was
  // cut off before its marker.
  async function readBox(box, sessions) {
    try {
      const res = box === null
        ? await localShellActions.readLayout()
        : await boxActions.execCommand(box, buildReadLayoutRemote(sessions), { timeoutMs: readTimeoutMs });
      if (box === null ? res?.ok !== true : res?.code !== 0) return { ok: false };
      const { done, rows } = parseLayoutRows(res.stdout);
      return done ? { ok: true, rows } : { ok: false };
    } catch {
      return { ok: false };
    }
  }

  // The one script of a create. `{ ok: true }`, or `{ ok: false, words }` with what it printed
  // (stderr, or stdout when stderr is empty). A builder that refuses an argument (a read row can
  // say anything, say a window of 0 panes) fails with no words before anything runs, and a
  // transport that throws fails with no words too.
  async function write(box, what, session, pane, row) {
    const splits = what === 'splits'
      ? { add: pane.splits.panes - row.panes, panes: pane.splits.panes, layout: pane.splits.layout }
      : null;
    try {
      if (box === null) {
        const res = what === 'window'
          ? await localShellActions.newWindow({ index: pane.window.index })
          : await localShellActions.restoreSplits({ windowId: row.id, ...splits });
        return res?.ok === true ? { ok: true } : { ok: false, words: String(res?.error ?? '') };
      }
      const script = what === 'session' ? buildEnsureSessionRemote(session, box.startupCommand)
        : what === 'window' ? buildNewWindowRemote(session, pane.window.index)
          : buildRestoreSplitsRemote(session, row.id, splits);
      const res = await boxActions.execCommand(box, script, { timeoutMs: what === 'session' ? SESSION_TIMEOUT_MS : WRITE_TIMEOUT_MS });
      if (res?.code === 0) return { ok: true };
      return { ok: false, words: String(res?.stderr ?? '').trim() || String(res?.stdout ?? '').trim() };
    } catch {
      return { ok: false, words: '' };
    }
  }

  // `panes` is `{ [slot]: { box, session } }`, as normalizeStage returns it. Every box is looked
  // up before any is read, so an unknown box refuses the save without a read; then one read per
  // distinct box, in parallel, naming each of its sessions once.
  async function capture(panes) {
    const entries = Object.entries(panes);
    const boxes = new Map(); // box id -> box, or null for the Host Shell
    for (const [, p] of entries) {
      if (boxes.has(p.box)) continue;
      if (p.box === localBoxId) { boxes.set(p.box, null); continue; }
      const box = await boxStore.getBox(p.box);
      if (!box) throw fail(400, 'box not found');
      boxes.set(p.box, box);
    }
    const sessionOf = (p) => (p.box === localBoxId ? localSession : p.session);
    const reads = new Map();
    await Promise.all([...boxes].map(async ([boxId, box]) => {
      const sessions = [...new Set(entries.filter(([, p]) => p.box === boxId).map(([, p]) => sessionOf(p)))];
      reads.set(boxId, await readBox(box, sessions));
    }));
    const out = {};
    const unread = [];
    for (const [slot, p] of entries) {
      const box = boxes.get(p.box);
      const session = sessionOf(p);
      const read = reads.get(p.box);
      const front = read.ok ? frontWindow(read.rows, session) : null;
      if (front === null) unread.push(slot);
      out[slot] = {
        box: p.box,
        boxName: box === null ? HOST_SHELL_NAME : box.label,
        session,
        window: front === null ? null : front.window,
        splits: front === null ? null : front.splits,
      };
    }
    return { panes: out, unread };
  }

  const chains = new Map(); // box id, or localBoxId -> the tail of that box's creates

  // Runs `job` once every earlier create of the same box has settled, and returns its promise.
  // The tail kept in the map never rejects, so a create that rejects does not stop the next one.
  function onChain(key, job) {
    const run = (chains.get(key) ?? Promise.resolve()).then(job);
    const tail = run.then(() => {}, () => {});
    chains.set(key, tail);
    tail.then(() => { if (chains.get(key) === tail) chains.delete(key); });
    return run;
  }

  // The part of a create that runs on the box's chain (`box` null is the Host Shell): the read,
  // the checks that depend on it, the setup gate once more, and the one script.
  async function readAndWrite(box, what, session, pane) {
    const read = await readBox(box, [session]);
    const live = read.ok ? sessionWindows(read.rows, session) : null;
    if (live === null) return refuse(502, 'box did not answer');
    if (what === 'session') {
      if (live.length > 0) return refuse(409, 'nothing to create');
    } else if (live.length === 0) {
      return refuse(409, 'session first');
    }
    let row = null;
    if (what === 'window' && (!pane.window || windowAt(read.rows, session, pane.window.index))) {
      return refuse(409, 'nothing to create');
    }
    if (what === 'splits') {
      if (!pane.window || !pane.splits) return refuse(409, 'nothing to create');
      row = windowAt(read.rows, session, pane.window.index);
      if (!row) return refuse(409, 'window first');
      if (row.panes >= pane.splits.panes) return refuse(409, 'nothing to create');
    }
    // A setup job can have started while the box was read.
    if (box !== null && setupManager?.currentForBox(box.id)?.status === 'running') return refuse(409, 'box setup is still running');

    const res = await write(box, what, session, pane, row);
    if (!res.ok) return refuse(502, failureWords(what, res.words, pane.splits?.layout ?? ''));
    return { status: 200, body: { ok: true, what } };
  }

  // What a create stands on, read now from the stores: the layout (whose `updatedAt` must still
  // be `stamp`), the pane, the box and the session name, with every refusal that needs no read.
  // `{ refused }` with the answer, or `{ pane, box, local, session }` (`box` null for the Host
  // Shell). Run before the chain and again when the create's turn comes.
  async function admit(layoutId, slot, what, stamp) {
    const layout = await layoutStore.getLayout(layoutId);
    if (!layout) return { refused: refuse(404, 'layout not found') };
    if (layout.updatedAt !== stamp) return { refused: refuse(409, 'layout changed') };
    const pane = typeof slot === 'string' && Object.hasOwn(layout.panes, slot) ? layout.panes[slot] : null;
    if (!pane) return { refused: refuse(404, 'pane not found') };
    const local = pane.box === localBoxId;
    const box = local ? null : await boxStore.getBox(pane.box);
    if (!local && !box) return { refused: refuse(409, 'box is no longer in Tmuxifier') };
    if (!local && setupManager?.currentForBox(box.id)?.status === 'running') return { refused: refuse(409, 'box setup is still running') };
    if (what === 'session' && local) return { refused: refuse(400, 'the Host Shell session is not created here') };
    if (what === 'session' && isWorkerSession(pane.session)) return { refused: refuse(400, 'a worker session is started by the worker starter') };
    // Tested once more before anything is built from it: buildEnsureSessionRemote rewrites a bad
    // name where the read and the other builders throw.
    const session = local ? localSession : pane.session;
    if (typeof session !== 'string' || !SESSION_NAME_RE.test(session)) return { refused: refuse(400, 'invalid layout') };
    return { pane, box, local, session };
  }

  // The checks run top to bottom; the first that applies answers. Read the module's entry in
  // docs/architecture/boxes-ssh-tmux.md for the table. `stamp` is the layout's `updatedAt` as the
  // browser last read it: compared, never built into anything.
  async function create(layoutId, slot, what, stamp) {
    if (!LAYOUT_CREATE_KINDS.includes(what)) return refuse(400, 'unknown action');
    if (!isStamp(stamp)) return refuse(400, 'invalid stamp');
    const before = await admit(layoutId, slot, what, stamp);
    if (before.refused) return before.refused;
    const key = before.local ? localBoxId : before.box.id;

    const answer = await onChain(key, async () => {
      // The turn can come many seconds later, behind other creates of the box: the box may have
      // been removed or re-addressed and the layout replaced meanwhile. Only what is read now is
      // used. A record now on another chain (two updates in one millisecond share a stamp) is
      // refused rather than run off its own box's chain.
      const now = await admit(layoutId, slot, what, stamp);
      if (now.refused) return now.refused;
      if ((now.local ? localBoxId : now.box.id) !== key) return refuse(409, 'layout changed');
      return readAndWrite(now.box, what, now.session, now.pane);
    });
    if (answer.status !== 200) return answer;
    // Off the chain, best-effort: the box has changed whatever the poller says next.
    try {
      if (before.local) await statusPoller?.refreshAgents?.(localBoxId);
      else await statusPoller?.probeOne?.(key);
    } catch { /* the next sweep will catch up */ }
    return answer;
  }

  return { capture, create };
}
