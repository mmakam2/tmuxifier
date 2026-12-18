// test/styleTokens.test.js
import { test, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// The themes-engine contract: every color in style.css flows from the token
// block, so a theme file overriding tokens re-skins the whole app. Allowed
// outside the fence: pure black/white highlights and shadows ("physics"), the
// `--wash` fills that a light mode turns dark, and non-color text.
const WEB = path.join(process.cwd(), 'src/web');
const css = fs.readFileSync(path.join(WEB, 'style.css'), 'utf8');
const OPEN = '/* === THEME TOKENS (color literals allowed) === */';
const CLOSE = '/* === END THEME TOKENS === */';

const BW_WASH = /rgba?\(\s*0\s*,\s*0\s*,\s*0\s*(?:,[^)]*)?\)|rgba?\(\s*255\s*,\s*255\s*,\s*255\s*(?:,[^)]*)?\)|rgba\(var\(--wash\),[^)]*\)/g;
// #hex, rgb()/rgba(), hsl()/hsla(), and %23-encoded hex inside data: URIs.
const COLOR = /#[0-9a-fA-F]{3,8}\b|%23[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/g;

test('style.css: color literals live only inside the token fence', () => {
  const open = css.indexOf(OPEN);
  const close = css.indexOf(CLOSE);
  expect(open, 'token fence opening marker missing').toBeGreaterThan(-1);
  expect(close, 'token fence closing marker missing').toBeGreaterThan(open);
  const outside = (css.slice(0, open) + css.slice(close + CLOSE.length)).replace(BW_WASH, '');
  const hits = outside.match(COLOR) ?? [];
  expect(hits, `color literals outside the token fence (first 15): ${hits.slice(0, 15).join(' ')}`).toEqual([]);
});

test('theme files: every rule is [data-theme]-scoped, no at-rules', () => {
  const dir = path.join(WEB, 'themes');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.css')) : [];
  for (const f of files) {
    const text = fs.readFileSync(path.join(dir, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const selectors = text.split('}').map((chunk) => chunk.split('{')[0].trim()).filter(Boolean);
    for (const sel of selectors) {
      // An @media line fails this on purpose: theme files hold flat rules only,
      // so this naive parser stays valid.
      expect(sel.includes('[data-theme='), `${f}: unscoped selector "${sel}"`).toBe(true);
    }
  }
});

// A CSS `filter` paints the element's WHOLE box — its border and box-shadow
// included, not just the raster inside it. The Original theme used one to
// rotate the mark's baked-in amber to cyan, and it rotated the token-colored
// `border: 1px solid var(--border)` right along with it: #202938 navy landed
// on #352524, a warm reddish rim around a cool logo. Themes recolor the mark
// by swapping the asset (theme.ts), never by filtering it.
test('theme files: the logo mark is swapped, never filtered', () => {
  const dir = path.join(WEB, 'themes');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.css')) : [];
  for (const f of files) {
    const text = fs.readFileSync(path.join(dir, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    for (const chunk of text.split('}')) {
      const [sel, body = ''] = chunk.split('{');
      if (!/\.login-logo|\.brand-home\s+img|\.brand\s+img/.test(sel)) continue;
      expect(/(^|[\s;])filter\s*:/.test(body), `${f}: filter on the logo mark ("${sel.trim()}")`).toBe(false);
    }
  }
});

// theme.ts owns which raster a theme wears, so it must be the only door to the
// asset: a module importing the logo directly would render the default mark
// under every theme and silently reintroduce the need for a CSS filter.
test('the logo raster is imported only by theme.ts', () => {
  const offenders = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== 'assets') walk(p); continue; }
      if (!/\.tsx?$/.test(e.name) || e.name === 'theme.ts') continue;
      if (/from\s+'[^']*tmuxifier-logo[^']*'/.test(fs.readFileSync(p, 'utf8'))) offenders.push(path.relative(WEB, p));
    }
  };
  walk(WEB);
  expect(offenders, `import the logo through theme.ts instead: ${offenders.join(', ')}`).toEqual([]);
});

// A dropdown keeps focus after a pick, so the global offset ring sat on it for as
// long as the operator stayed in the form and made it read as larger than the
// text inputs beside it. Inputs opt out of the ring and light their own border;
// a select does the same through ONE rule next to the global one. It has to win
// `border-color` against every select rule below it, and CSS gives no error when
// it loses, so the test also compares specificity, not just that the rule exists.
const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '');
const rulesOf = (text) => {
  const rules = [];
  for (const chunk of stripComments(text).split('}')) {
    const open = chunk.lastIndexOf('{');
    if (open < 0) continue;
    const head = chunk.slice(0, open);
    const selector = head.slice(head.lastIndexOf('{') + 1).trim();
    if (!selector || selector.startsWith('@')) continue;
    // A comma inside :where(...) belongs to one selector.
    for (const part of selector.split(/,(?![^()]*\))/)) rules.push({ selector: part.trim(), body: chunk.slice(open + 1) });
  }
  return rules;
};
// [class-level, type-level]: classes, attributes and pseudo-classes, then type
// selectors. :where() counts for nothing, which is why the global ring is weak.
const specificity = (selector) => {
  // :not(X) weighs what X weighs; the pseudo-class itself adds nothing.
  const bare = selector.replace(/:where\([^)]*\)/g, '').replace(/:not\(([^)]*)\)/g, '$1');
  const classLevel = bare.match(/\.[\w-]+|\[[^\]]*\]|(?<!:):(?!:)[\w-]+/g) ?? [];
  const rest = bare.replace(/\.[\w-]+|\[[^\]]*\]|(?<!:):(?!:)[\w-]+(\([^)]*\))?/g, ' ');
  return [classLevel.length, (rest.match(/[a-z][\w-]*/gi) ?? []).length];
};
const beats = (a, b) => a[0] > b[0] || (a[0] === b[0] && a[1] > b[1]);

test('style.css: a focused select lights its border like an input, with no offset ring', () => {
  const rules = rulesOf(css);
  const focus = rules.filter((r) => !r.selector.includes(':where(') && /(^|[\s>+~])select\b[^\s]*:focus-visible/.test(r.selector));
  expect(focus.length, 'one select:focus-visible rule').toBe(1);
  const [{ selector, body }] = focus;
  expect(body).toMatch(/outline:\s*none/);
  expect(body).toMatch(/border-color:\s*color-mix\(in srgb, var\(--accent\) 45%, transparent\)/);
  expect(body).toMatch(/box-shadow:\s*0 0 0 2px color-mix\(in srgb, var\(--accent\) 12%, transparent\)/);
  expect(body, 'a select stays a raised key: no recess').not.toMatch(/--recess/);
  expect(body, 'it must win by specificity, not by !important').not.toMatch(/!important/);
  // It must beat every rule that sets a select's own border, or the border it
  // lights would silently lose to `border: 1px solid var(--border)`.
  const own = rules.filter((r) => /(^|[\s>+~])select$/.test(r.selector) && /(^|[\s;])border\s*:/.test(r.body));
  expect(own.length, 'the select border rules the check compares against').toBeGreaterThan(0);
  for (const r of own) {
    expect(beats(specificity(selector), specificity(r.selector)), `"${selector}" must outrank "${r.selector}"`).toBe(true);
  }
});

test('theme files: nothing gives a select an outline or a focus treatment of its own', () => {
  const dir = path.join(WEB, 'themes');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.css')) : [];
  expect(files.length).toBeGreaterThan(0);
  for (const f of files) {
    for (const r of rulesOf(fs.readFileSync(path.join(dir, f), 'utf8'))) {
      if (!/(^|[\s>+~])select\b/.test(r.selector)) continue;
      expect(/outline\s*:/.test(r.body), `${f}: outline on a select ("${r.selector}")`).toBe(false);
      expect(/:focus/.test(r.selector), `${f}: focus rule on a select ("${r.selector}")`).toBe(false);
    }
  }
});

// The browser's own dropdown arrow ignores padding and sat almost on the border.
// A select draws its chevron as a background instead, inset like its text. The
// rule sets only longhands (each place keeps its own fill through `background`),
// so it has to outrank every rule that sets a select's `background` or `padding`.
test('style.css: a dropdown draws its own chevron, inset from the edge', () => {
  const rules = rulesOf(css);
  const chevron = rules.filter((r) => /(^|[\s>+~])select\b/.test(r.selector) && /(^|[\s;])appearance\s*:\s*none/.test(r.body));
  expect(chevron.length, 'one rule turns the native arrow off').toBe(1);
  const [{ selector, body }] = chevron;
  expect(selector, 'a list box has no arrow to replace').toMatch(/:not\(\[multiple\]\)/);
  expect(selector).toMatch(/:not\(\[size\]\)/);
  expect(body).toMatch(/background-image:\s*linear-gradient\(/);
  expect(body, 'the chevron follows the text color, in every theme and when disabled').toMatch(/currentColor/);
  expect(body).toMatch(/background-repeat:\s*no-repeat/);
  expect(body).toMatch(/background-position:\s*right \d+px center,\s*right \d+px center/);
  expect(body, 'text must not run under the chevron').toMatch(/padding-right:\s*\d+px/);
  expect(body, 'the shorthand would wipe the fill each place sets').not.toMatch(/(^|[\s;])background\s*:/);
  expect(body).not.toMatch(/!important/);
  const own = rules.filter((r) => /(^|[\s>+~])select$|\.mail-add$/.test(r.selector) && /(^|[\s;])(background|padding)\s*:/.test(r.body));
  expect(own.length, 'the select rules the check compares against').toBeGreaterThan(3);
  for (const r of own) {
    expect(beats(specificity(selector), specificity(r.selector)), `"${selector}" must outrank "${r.selector}"`).toBe(true);
  }
});
