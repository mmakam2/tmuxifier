// The stage's split tree, as the server validates it. A saved stage layout is a tree whose
// leaves are slot keys (`p1`..`p4`), never pane ids: the browser sends one and the server
// keeps it, so the server must decide for itself what a tree is.
//
//   tree := 'p1' | 'p2' | 'p3' | 'p4'
//         | { orientation: 'row' | 'column', children: tree[], ratios: number[] }
//
// This is a deliberate copy of the web client's own validator, the private `sanitize()` and
// `normalize()` in src/web/stageLayout.ts (server `.js` cannot import web `.ts` at runtime),
// and test/stageTree.test.js is what keeps the two the same: it runs the same trees through
// both and compares the results, and it compares `MIN_RATIO`. Change one and the other, or
// that test fails. The canonical form is the client's:
//   - a split has at least 2 children (one child collapses into that child)
//   - a child split never shares its parent's orientation (it merges in as siblings, its
//     ratios scaled by the parent's slot)
//   - ratios parallel the children, sum to 1 and are rounded to four decimals; a ratio list
//     that is not an array of the right length, has a ratio under `MIN_RATIO - 0.001`, or does
//     not sum to 1 (within 0.01) is replaced by an even split, not refused
//
// What the client does not check, the server does, on the normalized tree: every leaf is one
// of the allowed slot keys, and no slot appears twice (so there are at most as many leaves
// as slots). A tree that fails any rule is refused, never repaired: `sanitizeStageTree` answers
// `null`. It never throws, whatever it is given: a tree nested past the stack, a cycle, or a
// `slots` argument that cannot be iterated all answer `null` too.

export const LAYOUT_SLOTS = Object.freeze(['p1', 'p2', 'p3', 'p4']);
export const MIN_RATIO = 0.2;

const isSplit = (n) => typeof n !== 'string';
const even = (n) => Array.from({ length: n }, () => 1 / n);
const round = (x) => Math.round(x * 1e4) / 1e4;

// Restore canonical form: single-child splits collapse, same-way child splits merge into their
// parent, and ratios rescale proportionally to sum to 1 (non-positive ones fall back to even).
function normalize(node) {
  if (!isSplit(node)) return node;
  const children = [];
  const ratios = [];
  node.children.forEach((c, i) => {
    const n = normalize(c);
    const r = node.ratios[i] ?? 0;
    if (isSplit(n) && n.orientation === node.orientation) {
      n.children.forEach((gc, j) => { children.push(gc); ratios.push(r * n.ratios[j]); });
    } else { children.push(n); ratios.push(r); }
  });
  if (children.length === 1) return children[0];
  const sum = ratios.reduce((a, b) => a + b, 0);
  const usable = sum > 0 && ratios.every((x) => x > 0);
  return {
    orientation: node.orientation,
    children,
    ratios: usable ? ratios.map((x) => round(x / sum)) : even(children.length),
  };
}

// Structural validation: a leaf is a string, a split has an orientation and at least one child,
// and per-split ratio sanity falls back to even. Slot keys are checked afterwards.
function sanitize(node) {
  if (typeof node === 'string') return node;
  const s = node;
  if (!s || (s.orientation !== 'row' && s.orientation !== 'column') || !Array.isArray(s.children)) return null;
  const children = [];
  for (const c of s.children) {
    const n = sanitize(c);
    if (n == null) return null;
    children.push(n);
  }
  if (children.length === 0) return null;
  const r = s.ratios;
  const sane = Array.isArray(r) && r.length === children.length
    && r.every((x) => typeof x === 'number' && x >= MIN_RATIO - 0.001)
    && Math.abs(r.reduce((a, b) => a + b, 0) - 1) < 0.01;
  return normalize({ orientation: s.orientation, children, ratios: sane ? r : even(children.length) });
}

// The slot keys of a tree, depth first (a null tree has none).
export function leavesOf(tree) {
  if (tree == null) return [];
  if (!isSplit(tree)) return [tree];
  return tree.children.flatMap((c) => leavesOf(c));
}

// The normalized tree, or null when `node` is not a tree, names a leaf outside `slots`, or
// names a slot twice.
export function sanitizeStageTree(node, slots = LAYOUT_SLOTS) {
  try {
    const tree = sanitize(node);
    if (tree == null) return null;
    const allowed = new Set(slots);
    const seen = new Set();
    for (const leaf of leavesOf(tree)) {
      if (!allowed.has(leaf) || seen.has(leaf)) return null;
      seen.add(leaf);
    }
    return tree;
  } catch {
    return null;
  }
}
