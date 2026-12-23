// What a pane's header gives up when it is too narrow for all it holds: the pure half (the order,
// unit-tested) and the DOM half that measures (paneHeader.ts starts it for every header; the width
// sweep in test/e2e/paneHeaderFit.spec.ts covers it).
//
// Fixed widths alone cannot decide this: the state chip runs from `idle` to `blocked · permission`,
// a session name from three letters to eighteen, and a theme changes every one of them. While they
// did, the dot and the title were squeezed to nothing, the picker was drawn over the chip and the
// chip wrapped onto two lines: the chip that says an agent needs you (#58). So a part leaves when
// it does not fit, measured in the header as it is laid out, with its real parts. The widths in
// CAPS stay as upper bounds: at or under one its part is away even where there would be room, so a
// narrow header's look does not change with every change of its chip.
//
// The marks are `data-away` on the header, words from `Part`; style.css draws what each one means.

export type Part = 'chip' | 'dot' | 'title' | 'cause' | 'keys' | 'target' | 'words';

// Header content widths (px) at or under which a part is away whatever else the header holds.
export const CAPS: Partial<Record<Part, number>> = { words: 560, target: 520, keys: 400 };

// Most important first. `words` are the lifecycle keys' words (away, they are marks), `target` the
// address, `keys` the lifecycle slot, `cause` the half of the state chip after its state
// (`blocked · permission` becomes `blocked`), `chip` the whole state chip. The session picker is
// never away: once the dot is, it is cut by its own ellipsis.
// What the lifecycle slot holds can move it up. An armed key is one click from firing and is gone
// by itself in seconds: it outranks everything, or arming one (its cap grows by a word) could take
// it from under the second click. A power action's own chip (under way, failed) comes right after
// the state chip.
export function fitOrder(slot: 'armed' | 'chip' | null = null): Part[] {
  if (slot === 'armed') return ['keys', 'chip', 'dot', 'title', 'cause', 'target', 'words'];
  if (slot === 'chip') return ['chip', 'keys', 'dot', 'title', 'cause', 'target', 'words'];
  return ['chip', 'dot', 'title', 'cause', 'keys', 'target', 'words'];
}

// Each part is tried in turn with every less important one away, and stays if it fits. Once one
// does not, neither do the parts after it, whatever their size, so parts leave in one order as a
// header narrows. The state chip and the lifecycle slot are the exceptions: what is left when one
// of them does not fit can still be room for the small dot and the title.
// It depends only on its arguments, never on the marks a header had, so it cannot flap.
export function chooseAway(order: Part[], fits: (away: ReadonlySet<Part>, tried: Part) => boolean, capped: ReadonlySet<Part> = new Set()): Set<Part> {
  const away = new Set<Part>(order);
  for (const part of order) {
    if (capped.has(part)) continue;
    away.delete(part);
    if (fits(away, part)) continue;
    away.add(part);
    if (part !== 'chip' && !(part === 'keys' && order.indexOf('keys') < order.indexOf('dot'))) break;
  }
  return away;
}

// A part counts as past an edge from 0.01px: parts are laid out in steps of a 64th of a pixel or
// finer, and two edges that meet differ by no more than the rounding of their conversion to CSS
// pixels, far below this.
const OVER = 0.01;

// Whether a header holds more than it has room for, judged by its drawn parts, never by its groups'
// boxes: a key or chip of the actions past the header's content edge or out of its group on the
// left, or a part of the identity past the first drawn part of the actions less the header's gap.
// style.css lets nothing shrink under its content but the title and the address (each to a floor)
// and, once the dot is away, the picker (to a floor while the state chip is drawn), so every other
// part overflows rather than being squeezed, and is seen here.
function overFull(header: HTMLElement): boolean {
  const id = header.querySelector<HTMLElement>('.pane-header-id');
  const acts = header.querySelector<HTMLElement>('.pane-header-actions');
  if (!id || !acts) return false;
  const drawn = (group: HTMLElement) =>
    [...group.children].filter((part) => part.getClientRects().length > 0).map((part) => part.getBoundingClientRect());
  const style = getComputedStyle(header);
  const room = header.getBoundingClientRect().right - parseFloat(style.paddingRight) - parseFloat(style.borderRightWidth);
  const gap = parseFloat(style.columnGap) || 0;
  const a = acts.getBoundingClientRect();
  const keys = drawn(acts);
  if (keys.some((k) => k.left < a.left - OVER || k.right > room + OVER)) return true;
  const start = keys.length ? Math.min(...keys.map((k) => k.left)) : a.left;
  return drawn(id).some((p) => p.right > start - gap + OVER);
}

// Whether the title is cut to less than about ten letters. The parts under it in the order are
// drawn only where it is not: a name cut to "w…" beside a whole address names nothing. (`title`
// itself needs no more than its 1em floor.)
const TITLE_READS_EM = 8;
function titleCut(header: HTMLElement): boolean {
  const title = header.querySelector<HTMLElement>('.pane-title');
  if (!title || title.getClientRects().length === 0) return false;
  // scrollWidth is a whole number, rounded either way: under a pixel is no cut.
  const whole = Math.min(title.scrollWidth, TITLE_READS_EM * parseFloat(getComputedStyle(title).fontSize));
  return title.getBoundingClientRect().width < whole - 1;
}

// Decides a header's marks and leaves them on it. Made in one task, so no trial is ever painted.
export function fitHeader(header: HTMLElement): void {
  if (header.getClientRects().length === 0) return; // not laid out (a parked pane): fitted when it is
  const style = getComputedStyle(header);
  const room = header.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  const capped = new Set((Object.keys(CAPS) as Part[]).filter((part) => room <= CAPS[part]!));
  const slot = header.querySelector('.pane-lifecycle-slot');
  const held = slot?.querySelector('.armed') ? 'armed' : slot?.querySelector('.pane-chip') ? 'chip' : null;
  const mark = (away: ReadonlySet<Part>) => {
    if (away.size) header.dataset.away = [...away].join(' ');
    else delete header.dataset.away;
  };
  const needsTitle = new Set<Part>(['cause', 'target', 'words', ...(held ? [] : ['keys' as const])]);
  mark(chooseAway(fitOrder(held), (away, tried) => {
    mark(away);
    return !overFull(header) && !(needsTitle.has(tried) && titleCut(header));
  }, capped));
}

// Fits a header from now until the returned stop: when its width changes, when anything in it does
// (its parts' classes, `hidden` and text; never the fit's own mark, a `data-*` attribute), and when
// the theme, the mode or a font does. All of those change what fits. A ResizeObserver reports a
// newly laid out header before its first paint, so no header is painted unfitted.
export function watchHeaderFit(header: HTMLElement): () => void {
  const refit = () => fitHeader(header);
  let width = -1;
  const resize = new ResizeObserver(([entry]) => {
    const w = entry.contentRect.width;
    if (w !== width) { width = w; refit(); }
  });
  resize.observe(header);
  const change = new MutationObserver(refit);
  change.observe(header, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class', 'hidden'] });
  change.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-mode'] });
  document.fonts.addEventListener('loadingdone', refit);
  return () => {
    resize.disconnect();
    change.disconnect();
    document.fonts.removeEventListener('loadingdone', refit);
  };
}
