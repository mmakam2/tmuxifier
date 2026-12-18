// src/web/themes.ts
// The theme catalog — pure and node-testable (no DOM, no CSS imports; the
// side-effect CSS imports live in theme.ts, the DOM half). Adding a theme:
// 1. src/web/themes/<id>.css with every rule scoped :root[data-theme="<id>"]
//    (test/styleTokens.test.js enforces the scoping), holding a dark token block
//    and a light one (test/themeContrast.test.js reads both),
// 2. one entry here (+ its import in theme.ts),
// and the Appearance picker, persistence, terminals and editor follow.
export interface ThemeDef { id: string; label: string; description: string }

// Two ids, and they are deliberately not the same theme:
// - DEFAULT_THEME_ID is what a null ("never set") or unknown preference
//   resolves to — the theme a fresh install wears. It is also listed first in
//   the picker (test/themes.test.js pins that).
// - ROOT_THEME_ID is the theme :root's own token block paints when <html>
//   carries NO data-theme attribute. It has no themes/<id>.css of its own,
//   because the token fence in style.css IS its stylesheet, and DESIGN.md is
//   written about it.
// Vercel became the default in v1.24.58; Instrument stayed the root. Splitting
// the two names is what let that happen without moving a single token or
// rewriting the default's own CSS as a scoped theme.
export const DEFAULT_THEME_ID = 'vercel';
export const ROOT_THEME_ID = 'instrument';

export const THEMES: ThemeDef[] = [
  { id: 'vercel', label: 'Vercel', description: 'pure black or white, hairline gray, deployment blue — the triangle dashboard' },
  { id: 'instrument', label: 'Bench Instrument', description: 'charcoal or bone chassis, amber phosphor — the machined desk instrument' },
  { id: 'original', label: 'Original', description: 'the first tmuxifier look: deep navy or daylight, cyan glow' },
];

// Unknown/stale ids (removed theme, hand-edited store) read as the default
// rather than propagating an unresolvable id — the clawd normalize pattern.
export function normalizeThemeId(raw: unknown): string {
  return THEMES.some((t) => t.id === raw) ? (raw as string) : DEFAULT_THEME_ID;
}

// Light or dark is a second, independent axis: every theme has both, the theme
// id never changes with it, and <html> carries data-mode="light" or nothing.
// Unset and unknown read as dark, what every install wore before light existed.
export type ThemeMode = 'dark' | 'light';
export function normalizeMode(raw: unknown): ThemeMode {
  return raw === 'light' ? 'light' : 'dark';
}
export function otherMode(mode: ThemeMode): ThemeMode {
  return mode === 'light' ? 'dark' : 'light';
}
// The toggle's name says what a press does, in `title` and `aria-label` both.
export function modeToggleLabel(mode: ThemeMode): string {
  return `Switch to ${otherMode(mode)} mode`;
}

// The terminal in light mode. Dark keeps xterm's own 16 colours, as the programs
// on a box expect them; those are picked for a black screen (the yellow is 1.2:1
// on white), so light brings these, each 4.5:1 on every theme's light --screen.
// One set for every theme: terminal content is the program's, not the chrome's.
// "White" is a dark gray here, because programs use it for ink.
export const LIGHT_ANSI = {
  black: '#24292f', red: '#b8202a', green: '#146c2e', yellow: '#7a5200',
  blue: '#0757ba', magenta: '#7a3fc0', cyan: '#0c6572', white: '#59636e',
  brightBlack: '#656d76', brightRed: '#cf222e', brightGreen: '#1a7f37', brightYellow: '#946200',
  brightBlue: '#0969da', brightMagenta: '#8250df', brightCyan: '#177a82', brightWhite: '#3d444d',
};
// xterm's minimumContrastRatio in light mode: a program that sends its own white
// or pastel (256-colour and RGB, which no palette reaches) has that text redrawn
// dark enough to read on the cell it sits on (terminal.ts, fixContrastFloor). Dark
// mode leaves it at 1, off.
export const LIGHT_MIN_CONTRAST = 4.5;
