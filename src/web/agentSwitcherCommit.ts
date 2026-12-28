// Pure commit planner for the agent switcher: what releasing the chord on a
// row does to the stage, as data. A later DOM task executes the plan.
//
// `resetTab` tells the executor that the chosen instance is a parked terminal
// attached to ANOTHER session, which ensureTab would otherwise reuse as is.
// The ordinal is chosen against the DOCKED panes only; a parked instance at
// that ordinal is reused.
import { boxOfInstance, instanceId, nextOrdinal, ordinalOfInstance } from './stageLayout';
import { LOCAL_BOX } from './agentSwitcherList';

export interface CommitInput {
  target: { boxId: string; session: string };
  panes: string[];
  focused: string | null;
  parked: string[];
  sessionOf(iid: string): string;
}
export type CommitPlan =
  | { kind: 'focus'; paneId: string }
  | { kind: 'switch'; paneId: string }
  | { kind: 'replace'; occupant: string; iid: string; resetTab: boolean }
  | { kind: 'open'; iid: string; resetTab: boolean };

// The pane instance that shows, or will show, `target.session`: a docked pane
// already on it (the Host Shell's one pane, whatever it shows), else a parked
// terminal on it (lowest ordinal), else the box's lowest ordinal the stage does
// not hold. `resetTab`: a parked terminal sits at that ordinal on ANOTHER
// session. Shared with a session row's drag onto the stage (sessionDrag.ts).
export interface SessionInstanceInput {
  target: { boxId: string; session: string };
  panes: string[];
  parked: string[];
  sessionOf(iid: string): string;
}
export interface SessionInstance { iid: string; docked: boolean; resetTab: boolean }

export function sessionInstance(i: SessionInstanceInput): SessionInstance {
  const { boxId, session } = i.target;

  const shown = i.panes.find(
    (p) => boxOfInstance(p) === boxId && (boxId === LOCAL_BOX || i.sessionOf(p) === session),
  );
  if (shown !== undefined) return { iid: shown, docked: true, resetTab: false };

  if (boxId === LOCAL_BOX) return { iid: instanceId(LOCAL_BOX, 1), docked: false, resetTab: false };

  const onSession = i.parked
    .filter((p) => boxOfInstance(p) === boxId && i.sessionOf(p) === session)
    .sort((a, b) => ordinalOfInstance(a) - ordinalOfInstance(b))[0];
  if (onSession !== undefined) return { iid: onSession, docked: false, resetTab: false };

  const iid = instanceId(boxId, nextOrdinal(boxId, i.panes));
  return { iid, docked: false, resetTab: i.parked.includes(iid) };
}

export function planCommit(i: CommitInput): CommitPlan {
  const { boxId } = i.target;

  const { iid, docked, resetTab } = sessionInstance(i);
  if (docked) return { kind: 'focus', paneId: iid };

  if (i.panes.length === 0) return { kind: 'open', iid, resetTab };

  const occupant = i.focused !== null && i.panes.includes(i.focused) ? i.focused : i.panes[0];
  if (boxOfInstance(occupant) === boxId) return { kind: 'switch', paneId: occupant };
  return { kind: 'replace', occupant, iid, resetTab };
}
