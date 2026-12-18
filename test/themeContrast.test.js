// test/themeContrast.test.js
import { test, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { THEMES, ROOT_THEME_ID, LIGHT_ANSI, LIGHT_MIN_CONTRAST } from '../src/web/themes.ts';

// WCAG 2.1 AA for the two text tokens every theme leans on for small print:
// `--muted` (secondary legends) and `--dim` (tertiary: metrics, ages, idle
// chips, group names, placeholders). Measured in a browser on 2026-11-28, the
// Vercel theme's dim read 3.7:1 on a raised row and the Original theme's
// 3.1:1, across some hundreds of 10-11px elements. A theme that repaints the
// chassis has to carry these two with it.
const WEB = path.join(process.cwd(), 'src/web');
const css = fs.readFileSync(path.join(WEB, 'style.css'), 'utf8');
const AA = 4.5;

function tokensOf(block) {
  const out = {};
  for (const m of block.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) out[m[1]] = m[2].trim();
  return out;
}
const OPEN = '/* === THEME TOKENS (color literals allowed) === */';
const CLOSE = '/* === END THEME TOKENS === */';
// The declaration block of one exact selector (list), as written in a sheet.
function blockOf(text, selector, where) {
  const start = text.indexOf(`\n${selector} {`);
  expect(start, `${where}: no "${selector}" block`).toBeGreaterThan(-1);
  return text.slice(start, text.indexOf('\n}', start));
}
const fence = css.slice(css.indexOf(OPEN), css.indexOf(CLOSE));
const themeText = (id) => fs.readFileSync(path.join(WEB, 'themes', `${id}.css`), 'utf8');
// What each block sets by itself.
function ownTokens(id, mode) {
  if (id === ROOT_THEME_ID) {
    return tokensOf(blockOf(fence, mode === 'light' ? ':root[data-mode="light"]' : ':root', 'style.css'));
  }
  const root = `:root[data-theme="${id}"]`;
  return tokensOf(blockOf(`\n${themeText(id)}`, mode === 'light' ? `${root}[data-mode="light"]` : root, `${id}.css`));
}
// The cascade: root dark, root light, the theme's dark, the theme's light.
function themeTokens(id, mode = 'dark') {
  const layers = [ownTokens(ROOT_THEME_ID, 'dark')];
  if (mode === 'light') layers.push(ownTokens(ROOT_THEME_ID, 'light'));
  if (id !== ROOT_THEME_ID) {
    layers.push(ownTokens(id, 'dark'));
    if (mode === 'light') layers.push(ownTokens(id, 'light'));
  }
  return Object.assign({}, ...layers);
}
// Every theme in both modes: a light mode is held to the bar the dark one is.
const VARIANTS = THEMES.flatMap(({ id }) => ['dark', 'light'].map((mode) => ({ id, mode, name: `${id} (${mode})` })));

const rgb = (hex) => {
  expect(hex, 'a plain 6-digit hex literal').toMatch(/^#[0-9a-f]{6}$/i);
  return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
};
const lin = (c) => { const v = c / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
const lum = ([r, g, b]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
function contrast(a, b) {
  const [hi, lo] = [lum(rgb(a)), lum(rgb(b))].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

test('the contrast helper agrees with the reference values', () => {
  expect(contrast('#ffffff', '#000000')).toBeCloseTo(21, 5);
  expect(contrast('#777777', '#ffffff')).toBeCloseTo(4.48, 2); // the classic near-miss gray
});

for (const { id, mode, name } of VARIANTS) {
  test(`${name}: muted and dim text meet AA on the panel and on a raised row`, () => {
    const t = themeTokens(id, mode);
    for (const ink of ['--muted', '--dim']) {
      for (const surface of ['--panel', '--panel-2']) {
        const ratio = contrast(t[ink], t[surface]);
        expect(ratio, `${name}: ${ink} ${t[ink]} on ${surface} ${t[surface]} is ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(AA);
      }
    }
  });

  test(`${name}: dim stays a visible step below muted`, () => {
    const t = themeTokens(id, mode);
    const step = contrast(t['--muted'], t['--panel']) / contrast(t['--dim'], t['--panel']);
    expect(step, `${name}: muted ${t['--muted']} over dim ${t['--dim']} is a ${step.toFixed(2)}x step`).toBeGreaterThanOrEqual(1.2);
  });
}

// The body of the one rule whose selector list is exactly `selector`.
function ruleBody(selector) {
  const plain = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const at = plain.indexOf(`\n${selector} {`);
  expect(at, `rule "${selector}" not found`).toBeGreaterThan(-1);
  return plain.slice(at, plain.indexOf('}', at));
}

// Dimming text by opacity multiplies the theme's ratio by whatever the element
// sits on, so a token that passes stops passing: these read 1.6-3.3:1 in every
// theme. Subordinate text takes a dimmer token, never a fraction of one.
test('text that used to be dimmed by opacity is dimmed by a token', () => {
  expect(css, 'a board column with no cards is not dimmed whole').not.toMatch(/\.dash-board-col\.[a-z-]+\s*\{[^}]*opacity/);
  for (const sel of [
    '.dash-sublegend',
    '.pane-header .pane-target',
    '.pane-header .pane-act',
    '.pane-header .session-picker-trigger',
    '.pane-header .pane-life',
  ]) {
    expect(ruleBody(sel), `${sel} dims by opacity`).not.toMatch(/(^|[\s;{])opacity\s*:/);
  }
});

// `.empty` is the fresh-install hero's rule (full height, 24px padding,
// centred). A board column toggled that same class when it had no cards and
// inherited all of it: its head floated in the middle of the board.
test('a board column with no cards does not wear the hero\'s .empty class', () => {
  const dash = fs.readFileSync(path.join(WEB, 'dashboard.ts'), 'utf8');
  expect(dash).toMatch(/col\.root\.classList\.toggle\('no-cards'/);
  expect(dash).not.toMatch(/col\.root\.classList\.toggle\('empty'/);
  expect(css).not.toMatch(/\.dash-board-col\.empty/);
  expect(css).toMatch(/\.dash-board-col\.no-cards \.dash-board-head/);
});

// Health-event icons are Nerd Font PUA glyphs. Under a sans chrome face (the
// default Vercel theme) they fell through to a system face and every Events
// row opened on a missing-glyph box.
test('event icons pin the bundled Nerd Font face, like every other PUA glyph', () => {
  expect(ruleBody('.event-icon')).toMatch(/font-family:\s*'MesloLGMDZ Nerd Font'/);
});

// State-coloured text on a tint of a state colour: the "working" chip is the
// accent on a wash of the accent, "blocked" the red on a wash of the red. A
// wash lifts the surface towards the ink, so a colour that clears AA on the
// bare panel can fall under it on its own chip: measured in a browser on
// 2026-11-29, the Vercel theme's working chip read 4.36:1 and its blocked
// chip 4.4:1 (issue #32). Every rule that sets token-coloured text and a
// token wash together is held to AA here, on each surface a chip can sit on.
const SURFACES = ['--bg', '--panel', '--panel-2'];
const hexOf = (t, name, seen = []) => {
  const v = t[name];
  expect(v, `token ${[...seen, name].join(' -> ')} is not defined`).toBeTruthy();
  const ref = /^var\((--[a-z0-9-]+)\)$/.exec(v);
  if (ref) return hexOf(t, ref[1], [...seen, name]);
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(v);
  return short ? `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}` : v;
};
// `color-mix(in srgb, C p%, transparent)` is C at alpha p, so over an opaque
// surface it paints p of C and the rest of the surface, per sRGB channel.
function over(tint, pct, surface) {
  const [c, s] = [rgb(tint), rgb(surface)];
  return `#${c.map((v, i) => Math.round(v * pct / 100 + s[i] * (1 - pct / 100)).toString(16).padStart(2, '0')).join('')}`;
}
const INK_RE = /^var\((--[a-z0-9-]+)\)$/;
const WASH_RE = /^color-mix\(in srgb, var\((--[a-z0-9-]+)\) ([0-9.]+)%, transparent\)$/;
// Every flat rule of a sheet that pairs a token `color` with a token wash.
function washedText(sheet) {
  const out = [];
  for (const m of sheet.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const decl = {};
    for (const d of m[2].split(';')) {
      const at = d.indexOf(':');
      if (at > 0) decl[d.slice(0, at).trim()] = d.slice(at + 1).trim();
    }
    const ink = INK_RE.exec(decl.color || '');
    const wash = WASH_RE.exec(decl.background || decl['background-color'] || '');
    if (ink && wash) out.push({ selector: m[1].trim().replace(/\s+/g, ' '), ink: ink[1], wash: wash[1], pct: Number(wash[2]) });
  }
  return out;
}
const sheetsOf = (id) => (id === ROOT_THEME_ID ? [css] : [css, fs.readFileSync(path.join(WEB, 'themes', `${id}.css`), 'utf8')]);

test('the wash helper composites like the browser does', () => {
  expect(over('#ffffff', 50, '#000000')).toBe('#808080');
  expect(over('#e5484d', 16, '#0a0a0a')).toBe('#2d1415');
  expect(washedText('.a { color: var(--x); background: color-mix(in srgb, var(--y) 12%, transparent); }\n.b { border-color: var(--x); background: var(--y); }'))
    .toEqual([{ selector: '.a', ink: '--x', wash: '--y', pct: 12 }]);
});

test('the state chips are among the rules the wash scan finds', () => {
  const found = washedText(css).map((r) => r.selector).join('\n');
  for (const sel of ['.badge-agent-working', '.badge-agent-blocked', '.dash-chip-working', '.dash-chip-blocked', '.pane-chip.chip-agent-working', '.pane-chip.chip-agent-blocked']) {
    expect(found, `${sel} is not scanned`).toContain(sel);
  }
});

for (const { id, mode, name } of VARIANTS) {
  test(`${name}: state-coloured text meets AA on its own wash`, () => {
    const t = themeTokens(id, mode);
    const short = [];
    for (const r of sheetsOf(id).flatMap(washedText)) {
      for (const surface of SURFACES) {
        const ground = over(hexOf(t, r.wash), r.pct, hexOf(t, surface));
        const ratio = contrast(hexOf(t, r.ink), ground);
        if (ratio < AA) short.push(`${r.selector}: ${r.ink} on ${r.pct}% ${r.wash} over ${surface} is ${ratio.toFixed(2)}:1`);
      }
    }
    expect(short, `${name}: ${short.length} under AA`).toEqual([]);
  });
}

// `--accent-ink` follows `--accent` by itself (it is `var(--accent)` in the
// fence), but `--crit-ink` is a colour of its own, picked against the red it
// sits on. A theme that repaints the red and inherits the root's ink would
// print one theme's red text on another's wash.
for (const { id, mode, name } of VARIANTS.filter((v) => v.id !== ROOT_THEME_ID)) {
  test(`${name}: a repainted --crit carries its --crit-ink`, () => {
    const own = ownTokens(id, mode);
    expect('--crit-ink' in own, `${id}.css sets --crit ${own['--crit']} and no --crit-ink`).toBe('--crit' in own);
  });
}

// --- Light modes ------------------------------------------------------------
// About a hundred rules write `color: var(--accent|ok|warn|crit|auth|commit)`.
// On a dark chassis a lamp colour is also readable text; on a light one it is
// not (amber on white is under 2:1), so in light mode those tokens ARE the text
// colour and the lamps burn at their own `--lamp-*`.
const LEGENDS = ['--text', '--muted', '--dim', '--accent', '--accent-ink', '--ok', '--warn', '--crit', '--crit-ink', '--auth', '--commit', '--crit-soft'];
for (const { id } of THEMES) {
  test(`${id} (light): every token used as text meets AA on every chassis surface`, () => {
    const t = themeTokens(id, 'light');
    const short = [];
    for (const ink of LEGENDS) {
      for (const surface of [...SURFACES, '--screen', '--key-hi', '--header-hi', '--key-lit']) {
        const ratio = contrast(hexOf(t, ink), hexOf(t, surface));
        if (ratio < AA) short.push(`${ink} ${hexOf(t, ink)} on ${surface} ${hexOf(t, surface)} is ${ratio.toFixed(2)}:1`);
      }
    }
    expect(short).toEqual([]);
  });

  test(`${id} (light): the commit key's legend and the script editor's syntax meet AA`, () => {
    const t = themeTokens(id, 'light');
    const short = [];
    for (const [ink, surface] of [
      ...['--commit-hi', '--commit-hi-2', '--commit-mid', '--commit-mid-2'].map((s) => ['--commit-ink', s]),
      ...['--syn-string', '--syn-const', '--syn-fn'].map((s) => [s, '--screen']),
    ]) {
      const ratio = contrast(hexOf(t, ink), hexOf(t, surface));
      if (ratio < AA) short.push(`${ink} on ${surface} is ${ratio.toFixed(2)}:1`);
    }
    expect(short).toEqual([]);
  });

  test(`${id} (light): the chassis is light and the surfaces stay apart`, () => {
    const t = themeTokens(id, 'light');
    for (const s of ['--bg', '--panel', '--panel-2', '--screen']) expect(lum(rgb(hexOf(t, s))), `${s} ${t[s]}`).toBeGreaterThan(0.55);
    expect(hexOf(t, '--panel')).not.toBe(hexOf(t, '--panel-2'));
  });
}

// A colour the dark block sets and the light one forgets would show the dark
// value in light mode, with no error from CSS. Everything is repainted but what
// is listed here, and each entry says why it may stay.
const SAME_IN_BOTH_MODES = {
  'typeface': ['--face', '--face-code'],
  'corner radius': ['--r-card', '--r-well'],
  'a translucent wash in the accent hue, over either screen': ['--term-sel'],
};
const sameInBoth = Object.values(SAME_IN_BOTH_MODES).flat();
// Instrument only: its orange key and Google's button read on both chassis.
const ROOT_SAME = ['--commit-hi', '--commit-hi-2', '--commit-mid', '--commit-mid-2', '--commit-deep', '--commit-edge', '--commit-rim', '--commit-ink',
  '--gbtn-bg', '--gbtn-bg-hover', '--gbtn-ink', '--gbtn-border'];
for (const { id } of THEMES) {
  test(`${id}: the light block repaints every colour the dark block sets`, () => {
    const light = ownTokens(id, 'light');
    const skip = [...sameInBoth, ...(id === ROOT_THEME_ID ? ROOT_SAME : [])];
    const forgotten = Object.keys(ownTokens(id, 'dark')).filter((k) => !skip.includes(k) && !(k in light));
    expect(forgotten, `${id}: tokens light mode would inherit from the dark block`).toEqual([]);
    for (const k of sameInBoth) expect(k in light, `${id}: ${k} is not a light-mode token`).toBe(false);
  });
}

// The terminal follows the mode. xterm's own 16 colours are picked for a black
// screen (its yellow is 1.2:1 on white), so light mode brings its own. The floor
// re-inks text a program sends too pale, but the palette is legible without it, so
// its colours stay the ones written here.
test('the light terminal palette reads on every light screen', () => {
  const base = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];
  const names = [...base, ...base.map((n) => `bright${n[0].toUpperCase()}${n.slice(1)}`)];
  expect(Object.keys(LIGHT_ANSI).sort()).toEqual([...names].sort());
  const short = [];
  for (const { id } of THEMES) {
    const t = themeTokens(id, 'light');
    for (const [name, ink] of Object.entries(LIGHT_ANSI)) {
      const ratio = contrast(ink, hexOf(t, '--screen'));
      if (ratio < AA) short.push(`${name} on ${id} is ${ratio.toFixed(2)}:1`);
    }
    // What xterm paints by itself: the text and the cursor, as plain literals.
    for (const ink of ['--text', '--accent']) expect(contrast(hexOf(t, ink), hexOf(t, '--screen')), `${id} ${ink}`).toBeGreaterThanOrEqual(AA);
  }
  expect(short).toEqual([]);
  expect(LIGHT_MIN_CONTRAST).toBe(AA);
});

// Outside the fence a black shadow or a white wash is written for a dark
// chassis. `--shade` scales the first and `--wash` flips the second.
test('shadows scale with --shade and washes flip with --wash', () => {
  const plain = css.slice(css.indexOf(CLOSE)).replace(/\/\*[\s\S]*?\*\//g, '');
  expect(plain.match(/rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*[0-9.]+\s*\)/g) ?? [], 'write rgba(0, 0, 0, calc(A * var(--shade)))').toEqual([]);
  expect(plain.match(/background(?:-color)?\s*:\s*rgba\(\s*255[^)]*\)/g) ?? [], 'write rgba(var(--wash), A)').toEqual([]);
  expect(plain.match(/border-bottom-color:\s*var\(--bg\)/g) ?? [], 'a key\'s lower edge is --key-foot').toEqual([]);
});
