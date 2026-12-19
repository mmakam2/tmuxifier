// A box that left Tmuxifier while this tab had it on screen: removed in another tab or browser,
// or by a flow of this tab that closed none of its panes. Pure; main.ts acts on the answers
// (`closeGoneBoxes` when it reads the box list again, and the status poll that makes it read).
//
// Why it is here at all: a tab read its box list only on its own adds, edits and removals, so a
// box removed elsewhere kept its pane docked until a reload. And a layout select over such a
// stage kept it as the Previous stage, which read back without the gone box could equal the stage
// the select had just made: the card was hidden and the stage kept before it was lost.
import { boxOfInstance } from './stageLayout';

/** The pane ids of `paneIds` whose box is not in `knownBoxes`, in the order given. The caller
 *  lists the Host Shell among the known boxes, as it does for a stage it restores. */
export function goneBoxPanes(paneIds: string[], knownBoxes: string[]): string[] {
  const known = new Set(knownBoxes);
  return paneIds.filter((iid) => !known.has(boxOfInstance(iid)));
}

/**
 * Whether a full status read lost a box this tab lists: the read before had an entry for it and
 * this one has none. The server's sweep gives every box it knows an entry, so that is what a
 * removal elsewhere looks like. An edge, not a state: a box just added has no entry yet and never
 * had one, and after the one re-read this asks for the tab no longer lists the box.
 */
export function statusLostBox(listed: string[], before: Record<string, unknown>, now: Record<string, unknown>): boolean {
  return listed.some((id) => Object.hasOwn(before, id) && !Object.hasOwn(now, id));
}

/** The one line said when panes left the stage because their boxes are gone: the boxes by label
 *  (none known: `A box`) and how many panes went. */
export function goneBoxesLine(labels: string[], panes: number): string {
  const who = labels.length === 0 ? 'A box is' : `${labels.join(', ')} ${labels.length === 1 ? 'is' : 'are'}`;
  const what = labels.length > 1 ? 'Their panes were' : panes === 1 ? 'Its pane was' : 'Its panes were';
  return `${who} no longer in Tmuxifier. ${what} closed.`;
}
