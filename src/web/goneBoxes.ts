// A box that left Tmuxifier while this tab had it on screen: removed in another tab or browser,
// or by a flow of this tab that closed none of its panes. Pure; main.ts acts on the answers
// (`closeGoneBoxes` whenever it has read the box list, and the status poll that makes it read).
//
// Why it is here at all: a tab read its box list only on its own adds, edits and removals, so a
// box removed elsewhere kept its pane docked until a reload. And a layout select over such a
// stage kept it as the Previous stage, which read back without the gone box could equal the stage
// the select had just made: the card was hidden and the stage kept before it was lost. So a
// select from the manager reads the list first too (`selectLayout` in main.ts), whatever the poll
// has noticed by then.
import { boxOfInstance } from './stageLayout';

/** The pane ids of `paneIds` whose box is not in `knownBoxes`, in the order given. The caller
 *  lists the Host Shell among the known boxes, as it does for a stage it restores. */
export function goneBoxPanes(paneIds: string[], knownBoxes: string[]): string[] {
  const known = new Set(knownBoxes);
  return paneIds.filter((iid) => !known.has(boxOfInstance(iid)));
}

/**
 * Whether a full status read lacks a box this tab lists, though a status has had an entry for it
 * (`seen`). The server's sweep gives every box it knows an entry, so that is what a removal made
 * elsewhere looks like, and the tab reads its box list again.
 *
 * A state, asked at every full read, not the edge between two reads. While it holds each read asks
 * again, so a list re-read that failed is made at the next poll, and a removal made while a
 * restarted server had no status yet (empty until its first sweep ends) is seen once the sweep has
 * answered for the others. It ends by itself: the re-read drops a removed box from the list, and a
 * box that is still there has its entry back with the next sweep. A box just added is in no status
 * yet and was never seen, so it does not count.
 */
export function statusLostBox(listed: string[], seen: ReadonlySet<string>, now: Record<string, unknown>): boolean {
  return listed.some((id) => seen.has(id) && !Object.hasOwn(now, id));
}

/** The one line said when panes left the stage because their boxes are gone: the boxes by label
 *  (none known: `A box`) and how many panes went. */
export function goneBoxesLine(labels: string[], panes: number): string {
  const who = labels.length === 0 ? 'A box is' : `${labels.join(', ')} ${labels.length === 1 ? 'is' : 'are'}`;
  const what = labels.length > 1 ? 'Their panes were' : panes === 1 ? 'Its pane was' : 'Its panes were';
  return `${who} no longer in Tmuxifier. ${what} closed.`;
}
