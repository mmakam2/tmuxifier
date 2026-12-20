// test/railNav.test.js
import { test, expect } from 'vitest';
import { railNavHtml, railIcon, RAIL_ICON_NAMES, fleetJobsCount, eventsCount } from '../src/web/railNav.ts';

// Vitest has no DOM here: the markup is read as text, one entry per button.
const rows = (html) => [...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)].map(([, attrs, body]) => ({
  id: /\bid="([^"]+)"/.exec(attrs)?.[1],
  type: /\btype="([^"]+)"/.exec(attrs)?.[1],
  title: /\btitle="([^"]*)"/.exec(attrs)?.[1] ?? '',
  hidden: /\shidden(?=\s|$)/.test(attrs),
  label: /<span class="rail-label">([^<]*)<\/span>/.exec(body)?.[1],
  icons: (body.match(/<svg\b/g) ?? []).length,
}));

test('the ledger lists the destinations top to bottom, Proxmox above Layouts', () => {
  expect(rows(railNavHtml({ agentMail: true })).map((r) => [r.id, r.label])).toEqual([
    ['fleet-toggle', 'Fleet Command'],
    ['fleet-jobs', 'Fleet Jobs'],
    ['events', 'Events'],
    ['messages', 'Messages'],
    ['proxmox', 'Proxmox'],
    ['layouts', 'Layouts'],
  ]);
});

// The Messages drawer exists only while agent messaging is on: a row for it
// with messaging off would be a key that opens nothing.
test('with agent messaging off there is no Messages row', () => {
  expect(rows(railNavHtml({ agentMail: false })).map((r) => r.id)).toEqual(['fleet-toggle', 'fleet-jobs', 'events', 'proxmox', 'layouts']);
});

// main.ts shows the Proxmox row once a host profile exists; until it has
// asked, no row may promise a hub that has nothing to open.
test('only the Proxmox row starts hidden', () => {
  expect(rows(railNavHtml({ agentMail: true })).filter((r) => r.hidden).map((r) => r.id)).toEqual(['proxmox']);
});

// The collapsed rail shows the mark alone, so the hover text is what names it there.
test('every row is a plain button with one mark and a hover text', () => {
  for (const r of rows(railNavHtml({ agentMail: true }))) {
    expect(r.type, r.id).toBe('button');
    expect(r.icons, r.id).toBe(1);
    expect(r.title.length, r.id).toBeGreaterThan(10);
  }
});

test('the counts the page fills in are in the markup, hidden until there is something to count', () => {
  const html = railNavHtml({ agentMail: true });
  const jobs = /<button\b[^>]*\bid="fleet-jobs"[^>]*>([\s\S]*?)<\/button>/.exec(html)[1];
  expect(jobs).toMatch(/<span class="rail-count" hidden><span class="rail-count-n"><\/span><span class="rail-count-unit"> running<\/span><\/span>/);
  const events = /<button\b[^>]*\bid="events"[^>]*>([\s\S]*?)<\/button>/.exec(html)[1];
  expect(events).toMatch(/<span id="events-badge" class="events-badge" hidden><\/span>/);
});

// A mark takes its colour from the key it sits in (so every theme and both
// modes re-ink it), and a screen reader reads the key's name, not the drawing.
test('a mark is a drawing in the key\'s own colour, hidden from a screen reader', () => {
  expect(RAIL_ICON_NAMES).toEqual(['command', 'jobs', 'events', 'mail', 'server', 'layouts', 'collapse', 'settings', 'logout', 'plus']);
  for (const name of RAIL_ICON_NAMES) {
    const svg = railIcon(name);
    expect(svg, name).toMatch(/^<svg class="rail-icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false">.+<\/svg>$/);
    expect(svg, name).toMatch(/<(path|rect|circle)\b/);
    expect(svg, name).not.toMatch(/\b(fill|stroke|style|color)=|#[0-9a-f]{3,8}\b|rgb/i);
  }
});

// The numbers of a mark's one <path>, read as text (no DOM here).
const pathNumbers = (name) => {
  const d = /<path d="([^"]+)"\/>/.exec(railIcon(name))?.[1] ?? '';
  return { d, nums: (d.match(/-?\d*\.?\d+/g) ?? []).map(Number) };
};

// Fleet Command sends one command to several boxes, and its mark says so: a
// prompt on the left, pointing at three rows, level with the middle one.
test('the Fleet Command mark is a prompt feeding three rows', () => {
  const { d } = pathNumbers('command');
  const [prompt, ...lines] = d.split('M').filter(Boolean);
  expect(prompt).toMatch(/^[\d. ]+$/); // one open stroke of straight lines, absolute points
  const [x1, y1, x2, y2, x3, y3] = prompt.trim().split(/ +/).map(Number);
  expect(x2).toBeGreaterThan(x1); // the prompt's point is on the right
  expect(x3).toBe(x1);
  expect([y1 + y3, y2]).toEqual([16, 8]); // and on the grid's middle row
  // Each row is one level line: "x y H x2".
  const rows = lines.map((l) => /^([\d.]+) ([\d.]+)H([\d.]+)$/.exec(l)?.slice(1).map(Number));
  expect(rows).toHaveLength(3);
  expect(rows.every(Boolean)).toBe(true);
  const [top, mid, low] = rows;
  expect(new Set(rows.map(([from]) => from)).size).toBe(1); // the rows start in one column
  expect(new Set(rows.map(([, , to]) => to)).size).toBe(1); // and end in one
  expect(top[0] - x2).toBeGreaterThanOrEqual(2.5); // clear of the prompt's point, stroke included
  expect(top[2] - top[0]).toBeGreaterThanOrEqual(4); // a row is a line, not a dot
  expect(mid[1]).toBe(y2); // the prompt points at the middle row
  expect(mid[1] - top[1]).toBe(low[1] - mid[1]); // evenly spaced
  expect(mid[1] - top[1]).toBeGreaterThanOrEqual(3); // and apart enough to stay three at 16 px
  // The whole mark stays inside the grid with its stroke.
  for (const n of [x1, y1, y3, top[1], low[1], top[2]]) {
    expect(n).toBeGreaterThanOrEqual(1.5);
    expect(n).toBeLessThanOrEqual(14.5);
  }
});

// The collapse key is an arrow: a chevron whose point is on the left, toward
// where the sidebar goes. style.css mirrors it while the sidebar is collapsed
// (the browser's half: test/e2e/rail.spec.ts), so it is centred on the grid's
// middle column and a mirrored chevron sits where this one sat.
test('the collapse mark is a chevron pointing left, centred so that its mirror image stays in place', () => {
  const { d, nums } = pathNumbers('collapse');
  expect(d).toMatch(/^M[\d. ]+$/); // one open stroke of straight lines, absolute points
  expect(nums).toHaveLength(6);
  const [x1, y1, x2, y2, x3, y3] = nums;
  expect(x2).toBeLessThan(x1); // the point is left of both ends
  expect(x3).toBe(x1);
  expect((x1 + x2) / 2).toBe(8);
  expect([y1 + y3, y2]).toEqual([16, 8]); // and it is symmetric about the middle row
});

// Settings is a gear: a wheel whose outline runs out to a tooth and back to
// the rim eight times round the centre, with a hub in the middle.
test('the settings mark is a gear: eight teeth round a hub', () => {
  const svg = railIcon('settings');
  expect(svg).toMatch(/<circle cx="8" cy="8" r="[\d.]+"\/>/); // the hub
  const { d } = pathNumbers('settings');
  expect(d).toMatch(/Z$/); // a closed outline
  // Each corner of the outline is where a line or an arc ends: its last two numbers.
  const corners = [...d.matchAll(/[LA]([^LAZ]+)/g)].map(([, args]) => args.trim().split(/[ ,]+/).map(Number).slice(-2));
  const radius = ([x, y]) => Math.round(Math.hypot(x - 8, y - 8) * 10) / 10;
  const radii = corners.map(radius);
  const [rim, tip] = [Math.min(...radii), Math.max(...radii)];
  expect(tip - rim).toBeGreaterThan(1); // teeth that stand out of the rim
  expect(tip).toBeLessThanOrEqual(6.5); // and stay inside the grid with their stroke
  expect(radii.filter((r) => r === tip)).toHaveLength(16); // two corners to a tooth
  expect(radii.filter((r) => r === rim)).toHaveLength(16); // two to each gap
  // Out and back in turn: tip, tip, rim, rim, eight times.
  expect(radii.map((r) => (r === tip ? 't' : 'r')).join('')).toBe('ttrr'.repeat(8));
});

test('an unknown mark is refused, never drawn as an empty key', () => {
  expect(() => railIcon('gear')).toThrow(/unknown rail icon/);
  expect(() => railIcon('constructor')).toThrow(/unknown rail icon/);
});

test('the Fleet Jobs row counts running jobs and says nothing at zero', () => {
  expect(fleetJobsCount(0)).toEqual({ hidden: true, count: '', title: 'Fleet job history', name: 'Fleet Jobs' });
  expect(fleetJobsCount(1)).toEqual({ hidden: false, count: '1', title: 'Fleet job history, 1 running', name: 'Fleet Jobs, 1 running' });
  expect(fleetJobsCount(12)).toEqual({ hidden: false, count: '12', title: 'Fleet job history, 12 running', name: 'Fleet Jobs, 12 running' });
});

// The pill shows at most "99+"; the key's name says the count and what it counts,
// so a screen reader does not hear "Events3".
test('the Events row counts unseen events, caps the pill at 99+ and names the count', () => {
  expect(eventsCount(0)).toEqual({ hidden: true, count: '', name: 'Events' });
  expect(eventsCount(1)).toEqual({ hidden: false, count: '1', name: 'Events, 1 unseen' });
  expect(eventsCount(99)).toEqual({ hidden: false, count: '99', name: 'Events, 99 unseen' });
  expect(eventsCount(100)).toEqual({ hidden: false, count: '99+', name: 'Events, 100 unseen' });
});
