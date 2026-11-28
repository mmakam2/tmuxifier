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
