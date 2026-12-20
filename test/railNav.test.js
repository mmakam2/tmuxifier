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
  expect(RAIL_ICON_NAMES).toEqual(['command', 'jobs', 'events', 'mail', 'server', 'layouts', 'panel', 'settings', 'logout', 'plus']);
  for (const name of RAIL_ICON_NAMES) {
    const svg = railIcon(name);
    expect(svg, name).toMatch(/^<svg class="rail-icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false">.+<\/svg>$/);
    expect(svg, name).toMatch(/<(path|rect|circle)\b/);
    expect(svg, name).not.toMatch(/\b(fill|stroke|style|color)=|#[0-9a-f]{3,8}\b|rgb/i);
  }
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
