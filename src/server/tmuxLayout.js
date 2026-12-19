// The one rule for a tmux window arrangement string (`#{window_layout}`), and the parser that
// turns an accepted one into a shape a browser can draw. A string read off a box is untrusted
// input, and an arrangement ends up quoted into a shell command, so anything that stores one,
// reads one back or quotes one must pass it through here first. The regex is only the first
// gate: the recursive-descent parser then has to consume the whole string, so anything it does
// not fully understand is refused rather than repaired. Pure: no I/O, and it never throws,
// whatever it is given. Pinned by test/tmuxLayout.test.js.
//
// Grammar, after the four hex checksum digits and a comma:
//   cell  = W 'x' H ',' X ',' Y  ( ',' PANE_ID  |  '{' cell (',' cell)+ '}'  |  '[' cell (',' cell)+ ']' )
// `{...}` is a row (children side by side, sized by width); `[...]` is a column (sized by
// height). Numbers are decimal, leading zeros allowed. Nothing may follow the root cell.

export const LAYOUT_MAX_LEN = 1024;
export const LAYOUT_MAX_PANES = 32;
export const LAYOUT_RE = /^[0-9a-f]{4},[0-9]+x[0-9]+,[0-9]+,[0-9]+[0-9x,{}\[\]]*$/;

// Returns a shape, or null when `layout` is not an arrangement of exactly `panes` panes.
// A shape is `true` (one pane) or `{ dir: 'row' | 'column', sizes, children }`, where `sizes`
// are each child's share of the split (width for a row, height for a column), to four decimals.
export function parseWindowLayout(layout, panes) {
  if (typeof layout !== 'string' || layout.length > LAYOUT_MAX_LEN || !LAYOUT_RE.test(layout)) return null;
  if (typeof panes !== 'number' || !Number.isInteger(panes) || panes < 1 || panes > LAYOUT_MAX_PANES) return null;

  let at = 5; // past the four checksum digits and their comma
  let leaves = 0;

  const digits = () => {
    const from = at;
    while (at < layout.length && layout[at] >= '0' && layout[at] <= '9') at++;
    if (at === from) return null;
    const n = parseInt(layout.slice(from, at), 10);
    return Number.isSafeInteger(n) ? n : null;
  };
  const eat = (ch) => {
    if (layout[at] !== ch) return false;
    at++;
    return true;
  };

  // One cell: `{ shape, w, h }`, or null. A parent needs the child's own width and height.
  const cell = () => {
    const w = digits();
    if (w === null || !eat('x')) return null;
    const h = digits();
    if (h === null || !eat(',')) return null;
    if (digits() === null || !eat(',') || digits() === null) return null; // x and y: read, never used

    if (eat(',')) { // a leaf: the pane id
      if (digits() === null) return null;
      leaves += 1;
      return leaves > panes ? null : { shape: true, w, h };
    }

    const open = layout[at];
    if (open !== '{' && open !== '[') return null;
    at += 1;
    const dir = open === '{' ? 'row' : 'column';
    const close = open === '{' ? '}' : ']';
    const kids = [];
    do {
      const kid = cell();
      if (kid === null) return null;
      kids.push(kid);
    } while (eat(','));
    if (kids.length < 2 || !eat(close)) return null;

    const key = dir === 'row' ? 'w' : 'h';
    const total = kids.reduce((sum, kid) => sum + kid[key], 0);
    if (!(total > 0)) return null; // nothing to divide by
    return {
      shape: {
        dir,
        sizes: kids.map((kid) => Math.round((kid[key] / total) * 10000) / 10000),
        children: kids.map((kid) => kid.shape),
      },
      w,
      h,
    };
  };

  const root = cell();
  if (root === null || at !== layout.length || leaves !== panes) return null;
  return root.shape;
}

export function isWindowLayout(layout, panes) {
  return parseWindowLayout(layout, panes) !== null;
}
