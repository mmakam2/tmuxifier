// The rail's head, as text: the drawn marks of its keys and the ledger of
// destinations under the nameplate. Pure (no DOM), so the order, the names and
// the counts are unit-tested; main.ts puts the markup in the sidebar and wires
// the keys by the ids given here.
//
// Marks are drawn, never typed. A typed glyph takes its shape from whatever
// face answers for the codepoint (an emoji on some systems) and its ink varies
// with the face; these are one set, on one 16-unit grid, in one stroke, so a
// row of them holds together in every theme. style.css (`.rail-icon`) gives
// them the stroke and the colour of the key they sit in: nothing here names a
// colour.

const ICONS = {
  // One prompt feeding three rows: a command that goes to several boxes.
  command: '<path d="M2.5 5 5.5 8 2.5 11M8.5 4.5H13.5M8.5 8H13.5M8.5 11.5H13.5"/>',
  jobs: '<path d="M2.5 4.6l1.2 1.2 2.1-2.4M8.5 4.5h5M2.5 10.6l1.2 1.2 2.1-2.4M8.5 10.5h5"/>',
  events: '<path d="M1.5 8.5h2.7l1.8-5 3.2 9 1.9-4h3.4"/>',
  mail: '<rect x="2" y="3.5" width="12" height="9" rx="1.5"/><path d="M2.6 5 8 9l5.4-4"/>',
  server: '<rect x="2.5" y="2.5" width="11" height="4.5" rx="1"/><rect x="2.5" y="9" width="11" height="4.5" rx="1"/><path d="M5 4.75h.01M5 11.25h.01"/>',
  layouts: '<rect x="2" y="2.5" width="12" height="11" rx="1.5"/><path d="M8 2.5v11M8 8h6"/>',
  // The collapse key's arrow, pointing where the sidebar goes. It is centred on
  // the grid's middle column: style.css mirrors it while the sidebar is
  // collapsed, and a mirrored chevron then sits exactly where this one sat.
  collapse: '<path d="M10 4 6 8 10 12"/>',
  // A gear: eight teeth (tips on a 6.5 circle, rim on a 4.9 one) round a hub.
  settings: '<path d="M7.07 3.19L7.21 1.55A6.5 6.5 0 0 1 8.79 1.55L8.93 3.19A4.9 4.9 0 0 1 10.74 3.94L12 2.88A6.5 6.5 0 0 1 13.12 4L12.06 5.26A4.9 4.9 0 0 1 12.81 7.07L14.45 7.21A6.5 6.5 0 0 1 14.45 8.79L12.81 8.93A4.9 4.9 0 0 1 12.06 10.74L13.12 12A6.5 6.5 0 0 1 12 13.12L10.74 12.06A4.9 4.9 0 0 1 8.93 12.81L8.79 14.45A6.5 6.5 0 0 1 7.21 14.45L7.07 12.81A4.9 4.9 0 0 1 5.26 12.06L4 13.12A6.5 6.5 0 0 1 2.88 12L3.94 10.74A4.9 4.9 0 0 1 3.19 8.93L1.55 8.79A6.5 6.5 0 0 1 1.55 7.21L3.19 7.07A4.9 4.9 0 0 1 3.94 5.26L2.88 4A6.5 6.5 0 0 1 4 2.88L5.26 3.94A4.9 4.9 0 0 1 7.07 3.19Z"/><circle cx="8" cy="8" r="2"/>',
  logout: '<path d="M6.5 2.5H4A1.5 1.5 0 0 0 2.5 4v8A1.5 1.5 0 0 0 4 13.5h2.5M10.5 5l3 3-3 3M13.5 8h-7"/>',
  plus: '<path d="M8 3.5v9M3.5 8h9"/>',
} as const;

export type RailIconName = keyof typeof ICONS;
export const RAIL_ICON_NAMES = Object.keys(ICONS) as RailIconName[];

// A closed set: a name that is not in it throws, so a typo fails a test
// instead of shipping a key with nothing drawn on it.
export function railIcon(name: RailIconName): string {
  if (!Object.hasOwn(ICONS, name)) throw new Error(`unknown rail icon: ${String(name)}`);
  return `<svg class="rail-icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false">${ICONS[name]}</svg>`;
}

interface RailRow {
  id: string;
  cls: string;
  icon: RailIconName;
  label: string;
  title: string;
  hidden?: boolean;
  // What follows the label, at the row's right edge. main.ts fills it in.
  meta?: string;
}

// Top to bottom. Each id and class is the one main.ts, phoneMode.ts and the
// e2e suite already know the key by.
const ROWS: RailRow[] = [
  { id: 'fleet-toggle', cls: 'fleet-toggle', icon: 'command', label: 'Fleet Command', title: 'Run a command on several boxes at once' },
  {
    id: 'fleet-jobs', cls: 'fleet-jobs-btn', icon: 'jobs', label: 'Fleet Jobs', title: 'Fleet job history',
    meta: '<span class="rail-count" hidden><span class="rail-count-n"></span><span class="rail-count-unit"> running</span></span>',
  },
  {
    id: 'events', cls: 'events-btn', icon: 'events', label: 'Events', title: 'Box health events (down/up/needs login/thresholds)',
    meta: '<span id="events-badge" class="events-badge" hidden></span>',
  },
  { id: 'messages', cls: 'messages-btn', icon: 'mail', label: 'Messages', title: 'Agent messages between boxes' },
  // Hidden until main.ts finds a Proxmox host profile (syncProxmoxButton).
  { id: 'proxmox', cls: 'proxmox-btn', icon: 'server', label: 'Proxmox', title: 'Provision Proxmox containers and VMs', hidden: true },
  { id: 'layouts', cls: 'layouts-btn', icon: 'layouts', label: 'Layouts', title: 'Saved layouts of the stage' },
];

// The Messages row exists only while agent messaging is on: with it off the
// server has no drawer to open.
export function railNavHtml({ agentMail }: { agentMail: boolean }): string {
  const rows = ROWS.filter((r) => r.id !== 'messages' || agentMail)
    .map((r) => `<button id="${r.id}" type="button" class="rail-row ${r.cls}" title="${r.title}"${r.hidden ? ' hidden' : ''}>${railIcon(r.icon)}<span class="rail-label">${r.label}</span>${r.meta ?? ''}</button>`);
  return `<div class="rail-nav" role="group" aria-label="Fleet tools">${rows.join('')}</div>`;
}

// What the Fleet Jobs row shows for `n` running jobs. `name` is the key's
// accessible name: the collapsed rail keeps only the number on screen, so the
// unit has to be in the name.
export function fleetJobsCount(n: number): { hidden: boolean; count: string; title: string; name: string } {
  if (!(n > 0)) return { hidden: true, count: '', title: 'Fleet job history', name: 'Fleet Jobs' };
  return { hidden: false, count: String(n), title: `Fleet job history, ${n} running`, name: `Fleet Jobs, ${n} running` };
}

// What the Events row shows for `n` unseen events. The pill stops at "99+";
// the name says the count and what it counts (a pill's bare number, read after
// the label, is "Events3").
export function eventsCount(n: number): { hidden: boolean; count: string; name: string } {
  if (!(n > 0)) return { hidden: true, count: '', name: 'Events' };
  return { hidden: false, count: n > 99 ? '99+' : String(n), name: `Events, ${n} unseen` };
}
