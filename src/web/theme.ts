// src/web/theme.ts
// The DOM half of the themes engine (themes.ts is the pure catalog). Applies
// a theme by stamping data-theme on <html> — :root[data-theme] token blocks
// in themes/*.css do the rest — mirrors the choice into localStorage so
// public/theme-boot.js can paint the login screen pre-auth on the next visit,
// and notifies subscribers (open terminals re-resolve their xterm theme).
//
// Theme CSS side-effect imports live HERE, not in themes.ts: node tests
// import the manifest, and they must never pull CSS through vitest.
import './themes/original.css';
import './themes/vercel.css';
import {
  DEFAULT_THEME_ID, ROOT_THEME_ID, LIGHT_ANSI, LIGHT_MIN_CONTRAST,
  normalizeThemeId, normalizeMode, modeToggleLabel, type ThemeMode,
} from './themes';
import logoDefault from './assets/tmuxifier-logo.png';
import logoOriginal from './assets/tmuxifier-logo-original.png';
import logoVercel from './assets/tmuxifier-logo-vercel.png';

const KEY = 'tmuxifier.theme';
const MODE_KEY = 'tmuxifier.mode';
const listeners = new Set<() => void>();

// The mark is a raster no token can reach, so each theme's variant is a real
// asset — NOT a CSS filter. A filter paints the element's whole box, so the
// hue-rotate that recolored Original's mark rotated the token-colored
// `border: 1px solid var(--border)` with it: navy #202938 came out #352524, a
// warm rim around a cool logo. tmuxifier-logo-original.png is the default mark
// put through that exact matrix once (hue-rotate(134deg) saturate(0.75), via
// Chromium canvas), so the swap is pixel-equivalent to the filter it replaces
// while the chrome around it stays on its tokens. One asset covers the
// on-screen marks and the <link rel=icon> favicon — which a filter could never
// have reached at all — so the tab icon and the login/sidebar marks cannot
// disagree. A theme that wants its own mark drops the asset beside the default
// and registers it here, in theme.ts and not themes.ts, because node tests
// import the manifest and must never pull binary assets through vitest.
// tmuxifier-logo-vercel.png is a per-pixel HSL remap instead (Chromium
// canvas): chromatic pixels — the glyphs — get hue pinned to #0070f3's
// 212.6°, saturation ×1.8, lightness ×0.72, and the neutral chassis passes
// through untouched. The filter-matrix recipe could only reach a pastel
// sky blue from this amber; matching the app's accent needed the exact-hue
// remap.
const LOGOS: Record<string, string> = { original: logoOriginal, vercel: logoVercel };

// Re-points every mark already in the DOM. Render sites that build their own
// <img> read themedLogo() instead, so a live theme switch and a later render
// agree without either half owning the rule.
function applyLogo(id: string): void {
  const href = LOGOS[id] ?? logoDefault;
  const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (link) link.href = href;
  for (const img of document.querySelectorAll<HTMLImageElement>('.login-logo, .brand-home img')) img.src = href;
}

function readMirror(): string {
  try { return localStorage.getItem(KEY) ?? DEFAULT_THEME_ID; } catch { return DEFAULT_THEME_ID; }
}

let current = normalizeThemeId(readMirror());

export function currentTheme(): string { return current; }

// The mark for the theme in force, for render sites building <img> markup.
export function themedLogo(): string { return LOGOS[current] ?? logoDefault; }

export function applyTheme(raw: unknown): void {
  const id = normalizeThemeId(raw);
  // The ROOT theme carries no attribute: :root's own tokens ARE Instrument, so
  // there is no [data-theme="instrument"] block for an attribute to select.
  // Keyed on ROOT_THEME_ID, not DEFAULT_THEME_ID — the two parted ways when
  // Vercel became the default, and the default now needs its attribute like
  // any other scoped theme (theme-boot.js stamps it pre-paint the same way).
  if (id === ROOT_THEME_ID) delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = id;
  // Before the same-id early return, not after: the first applyTheme of a boot
  // is usually a no-op *change* (theme-boot.js already stamped the attribute)
  // but the favicon still starts on the static index.html default.
  applyLogo(id);
  try { localStorage.setItem(KEY, id); } catch { /* private mode: login flash only */ }
  if (id === current) return;
  current = id;
  notify();
}

// Each subscriber is isolated: one pane's failure must not stop the rest of
// the notify pass, or a single stale terminal handle would leave every other
// open pane wearing the previous theme.
function notify(): void {
  for (const fn of [...listeners]) {
    try { fn(); } catch { /* one pane's failure must not stop the rest */ }
  }
}

function readModeMirror(): ThemeMode {
  try { return normalizeMode(localStorage.getItem(MODE_KEY)); } catch { return 'dark'; }
}

let mode: ThemeMode = readModeMirror();

export function currentMode(): ThemeMode { return mode; }

// Light or dark, over whichever theme is on. Every toggle in the DOM is renamed
// here, whoever changed the mode, and open terminals are told like they are of a
// theme: after the attribute, which is what they resolve their colours from.
export function applyMode(raw: unknown): void {
  const was = mode;
  mode = normalizeMode(raw);
  if (mode === 'light') document.documentElement.dataset.mode = 'light';
  else delete document.documentElement.dataset.mode;
  const label = modeToggleLabel(mode);
  for (const btn of document.querySelectorAll<HTMLElement>('.mode-toggle')) {
    btn.title = label;
    btn.setAttribute('aria-label', label);
  }
  try { localStorage.setItem(MODE_KEY, mode); } catch { /* private mode: login flash only */ }
  if (mode !== was) notify();
}

export function onThemeChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

// xterm needs concrete color strings. Reading a raw custom property returns
// its UNRESOLVED text ("color-mix(…)", "var(--x)"), so resolve through a
// probe element instead — computed `color` comes back as usable rgb()/rgba().
// Terminal-facing theme tokens must still be plain literals (see style.css
// --term-sel comment): a color-mix() there can serialize as color(srgb …),
// which xterm's parser refuses — the startsWith guard falls back if so.
// The literals mirror the DEFAULT theme's terminal-facing tokens (themes/
// vercel.css: --screen, --text, --accent, --term-sel), so a probe failure
// leaves a fresh install's terminal on the colors it was meant to have.
const SCREEN_FALLBACK = {
  background: '#000000',
  foreground: '#ededed',
  cursor: '#0070f3',
  cursorAccent: '#000000',
  selectionBackground: 'rgba(0, 112, 243, 0.30)',
};

function resolveColor(varName: string, fallback: string): string {
  try {
    const probe = document.createElement('span');
    probe.style.color = `var(${varName})`;
    document.documentElement.append(probe);
    const v = getComputedStyle(probe).color;
    probe.remove();
    return v && (v.startsWith('rgb') || v.startsWith('#')) ? v : fallback;
  } catch {
    return fallback;
  }
}

// What a terminal wears now, as xterm options: the theme's screen tokens in the
// mode in force, and in light mode the palette and contrast floor of themes.ts.
// Both keys are always present, so assigning them switches back as well.
export function resolveScreenOptions() {
  const background = resolveColor('--screen', SCREEN_FALLBACK.background);
  const light = mode === 'light';
  return {
    theme: {
      background,
      foreground: resolveColor('--text', SCREEN_FALLBACK.foreground),
      cursor: resolveColor('--accent', SCREEN_FALLBACK.cursor),
      cursorAccent: background,
      selectionBackground: resolveColor('--term-sel', SCREEN_FALLBACK.selectionBackground),
      ...(light ? LIGHT_ANSI : {}),
    },
    minimumContrastRatio: light ? LIGHT_MIN_CONTRAST : 1,
  };
}
