// test/themeContrast.test.js
import { test, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { THEMES, ROOT_THEME_ID } from '../src/web/themes.ts';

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
const rootTokens = tokensOf(css.slice(css.indexOf(OPEN), css.indexOf(CLOSE)));

function themeTokens(id) {
  if (id === ROOT_THEME_ID) return rootTokens;
  const text = fs.readFileSync(path.join(WEB, 'themes', `${id}.css`), 'utf8');
  const start = text.indexOf(`:root[data-theme="${id}"] {`);
  expect(start, `${id}.css: token block not found`).toBeGreaterThan(-1);
  return { ...rootTokens, ...tokensOf(text.slice(start, text.indexOf('\n}', start))) };
}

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

for (const { id } of THEMES) {
  test(`${id}: muted and dim text meet AA on the panel and on a raised row`, () => {
    const t = themeTokens(id);
    for (const ink of ['--muted', '--dim']) {
      for (const surface of ['--panel', '--panel-2']) {
        const ratio = contrast(t[ink], t[surface]);
        expect(ratio, `${id}: ${ink} ${t[ink]} on ${surface} ${t[surface]} is ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(AA);
      }
    }
  });

  test(`${id}: dim stays a visible step below muted`, () => {
    const t = themeTokens(id);
    const step = contrast(t['--muted'], t['--panel']) / contrast(t['--dim'], t['--panel']);
    expect(step, `${id}: muted ${t['--muted']} over dim ${t['--dim']} is a ${step.toFixed(2)}x step`).toBeGreaterThanOrEqual(1.2);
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

for (const { id } of THEMES) {
  test(`${id}: state-coloured text meets AA on its own wash`, () => {
    const t = themeTokens(id);
    const short = [];
    for (const r of sheetsOf(id).flatMap(washedText)) {
      for (const surface of SURFACES) {
        const ground = over(hexOf(t, r.wash), r.pct, hexOf(t, surface));
        const ratio = contrast(hexOf(t, r.ink), ground);
        if (ratio < AA) short.push(`${r.selector}: ${r.ink} on ${r.pct}% ${r.wash} over ${surface} is ${ratio.toFixed(2)}:1`);
      }
    }
    expect(short, `${id}: ${short.length} under AA`).toEqual([]);
  });
}

// `--accent-ink` follows `--accent` by itself (it is `var(--accent)` in the
// fence), but `--crit-ink` is a colour of its own, picked against the red it
// sits on. A theme that repaints the red and inherits the root's ink would
// print one theme's red text on another's wash.
for (const { id } of THEMES.filter((th) => th.id !== ROOT_THEME_ID)) {
  test(`${id}: a repainted --crit carries its --crit-ink`, () => {
    const text = fs.readFileSync(path.join(WEB, 'themes', `${id}.css`), 'utf8');
    const start = text.indexOf(`:root[data-theme="${id}"] {`);
    const own = tokensOf(text.slice(start, text.indexOf('\n}', start)));
    expect('--crit-ink' in own, `${id}.css sets --crit ${own['--crit']} and no --crit-ink`).toBe('--crit' in own);
  });
}
