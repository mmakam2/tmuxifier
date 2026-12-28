// Pure half of dragging a sidebar pane row onto the stage: the row's session is
// opened where it is dropped, and its window and pane are put in front, exactly
// as a click on the row does it in the focused pane. The DOM half is in main.ts
// (buildAgentRow's dragstart, the stage's drop, dropSession).
//
// The payload names a box and a tmux pane id and nothing else. The session and
// window come from that pane's own entry in the latest health sample at the
// moment of the drop (agentJump.ts jumpTargetOf), never from the row and never
// from the payload: a payload can come from another window of the app, or from
// anything else that can start a drag, so it is parsed as untrusted text and
// only ever used as two lookup keys.
//
// A session is never opened twice by a drop: two panes on one session only
// mirror each other. So a session a docked pane already shows MOVES that pane
// to the drop (as a drag of its header would); only a session no docked pane
// shows adds a pane, and the four-pane cap gates that as it gates a box drop.
// No DOM access: unit-tested in node (test/sessionDrag.test.js).
import { boxOfInstance, type DropSpec } from './stageLayout';
import type { DropTarget } from './stagePanes';
import { LOCAL_BOX } from './agentSwitcherList';
import { sessionInstance, type SessionInstanceInput } from './agentSwitcherCommit';

// Its own type: the stage's box drop reads `text/x-tmuxifier-box` and a pane
// move `text/x-tmuxifier-pane`, and neither may take this for one of theirs.
export const SESSION_DRAG_TYPE = 'text/x-tmuxifier-session';

const PANE_ID_RE = /^%\d{1,9}$/; // sshCommand.js PANE_ID_RE
const BOX_ID_MAX = 128;

export function encodeSessionDrag(boxId: string, pane: string): string {
  return JSON.stringify([boxId, pane]);
}

export function decodeSessionDrag(raw: string | null | undefined): { boxId: string; pane: string } | null {
  if (!raw) return null;
  let v: unknown;
  try { v = JSON.parse(raw); } catch { return null; }
  if (!Array.isArray(v) || v.length !== 2) return null;
  const [boxId, pane] = v;
  if (typeof boxId !== 'string' || !boxId || boxId.length > BOX_ID_MAX) return null;
  if (typeof pane !== 'string' || !PANE_ID_RE.test(pane)) return null;
  return { boxId, pane };
}

export type SessionDropPlan =
  | { kind: 'none' }
  // Dropped on the pane that already shows the session: nothing moves.
  | { kind: 'focus'; paneId: string }
  // The docked pane that shows the session goes to the drop.
  | { kind: 'move'; iid: string; drop: DropSpec }
  | { kind: 'swap'; iid: string; with: string }
  // The middle of a pane of the same box: that pane is pointed at the session.
  | { kind: 'switch'; paneId: string }
  // A pane is added on the session (`resetTab`: see sessionInstance).
  | { kind: 'dock'; iid: string; resetTab: boolean; drop: DropSpec }
  | { kind: 'replace'; occupant: string; iid: string; resetTab: boolean };

export interface SessionDropInput extends SessionInstanceInput {
  zone: DropTarget;
  maxPanes: number;
}

export function planSessionDrop(i: SessionDropInput): SessionDropPlan {
  const { zone } = i;
  // The zones were built when the drag entered the stage; the stage may have
  // changed under them since.
  if (zone.kind !== 'stage-edge' && !i.panes.includes(zone.paneId)) return { kind: 'none' };
  const { iid, docked, resetTab } = sessionInstance(i);

  if (docked) {
    if (zone.kind !== 'stage-edge' && zone.paneId === iid) return { kind: 'focus', paneId: iid };
    if (zone.kind === 'replace') return { kind: 'swap', iid, with: zone.paneId };
    return { kind: 'move', iid, drop: zone };
  }

  if (zone.kind === 'replace') {
    const occupant = zone.paneId;
    if (i.target.boxId !== LOCAL_BOX && boxOfInstance(occupant) === i.target.boxId) return { kind: 'switch', paneId: occupant };
    return { kind: 'replace', occupant, iid, resetTab };
  }
  if (i.panes.length >= i.maxPanes) return { kind: 'none' };
  return { kind: 'dock', iid, resetTab, drop: zone };
}
