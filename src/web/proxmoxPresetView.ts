// Pure half of the VM side of the Presets tab: which migration notes the form shows
// under the Template field, the CT/VM tag on a master-list row, the Template VM
// select's rows, which node's storages the form offers, and the one body a VM
// preset form sends. proxmoxPresets.ts is the DOM half and only paints what this
// returns (vitest has no DOM, so the logic that can be wrong lives here where it is
// tested). The note table is the design spec's, "Migration notes".
import type { PvePresetNet, PvePreset, PveQemuPreset, PveVmTemplate, PveVmTemplateFacts } from './proxmox';

// `blocks` is a note that refuses Save, not just one that informs.
export type PresetNote = { text: string; blocks: boolean };

export interface VmNoteInput {
  facts: PveVmTemplateFacts | null;
  // The node the operator chose for the clone; null = "same as template".
  targetNode: string | null;
  // Whether the storage the operator chose for the clone's disk is shared; null when
  // the preset keeps the template's own storage (the template's boot disk then says).
  storageShared: boolean | null;
  ipMode: string;
  diskGiB: number;
}

// 3.5 → "3.5", 4 → "4": a size from the server, shown without float noise.
const gib = (n: number) => String(Math.round(n * 100) / 100);

export function vmPresetNotes(i: VmNoteInput): PresetNote[] {
  const { facts } = i;
  // Nothing to compare until a template is chosen and its facts have been read.
  if (!facts) return [];
  const notes: PresetNote[] = [];
  const inform = (text: string) => notes.push({ text, blocks: false });
  const block = (text: string) => notes.push({ text, blocks: true });
  const disk = facts.bootDisk;

  if (!facts.cloudInit) block('This template has no cloud-init drive. A VM cloned from it cannot be given an address or a key.');
  if (facts.cpu === 'host') inform('CPU type host: live migration only between identical CPUs.');
  // A template with no boot disk has no storage to be local or shared: no disk notes.
  const shared = i.storageShared ?? disk?.shared ?? null;
  if (shared === false) inform('Disk on node-local storage: a live migration copies the disk.');
  if (disk && !disk.shared && i.targetNode && i.targetNode !== facts.node) inform(`This template can only be cloned onto ${facts.node}.`);
  if (!facts.agent && i.ipMode === 'dhcp') inform('No guest agent: a dhcp address cannot be discovered.');
  if (disk && i.diskGiB < disk.sizeGiB) block(`The template's disk is ${gib(disk.sizeGiB)} GiB; the preset cannot be smaller.`);
  return notes;
}

export const presetKindTag = (p: Pick<PvePreset, 'kind'>): 'CT' | 'VM' => (p.kind === 'qemu' ? 'VM' : 'CT');

// The template a preset saved: its vmid and the name that is its identity check.
export type SavedTemplate = { vmid: number; name: string };

// The option value of a saved template the cluster no longer lists. A vmid alone is
// not a template's identity (the vmid and the name are), so the saved row cannot
// share a value with a cluster row that has its number.
export const SAVED_TEMPLATE = 'saved';

// The Template VM select's rows, `<vmid> <name> (<node>)` with the vmid as the value,
// and the value to select. A saved template the cluster no longer lists under its
// vmid and name stays, first and selected, as `<vmid> <name> (saved)`: opening a
// preset must never silently repoint it, neither at whatever is first in the list
// nor at another guest that now has its number.
export function vmTemplateOptions(templates: PveVmTemplate[], saved: SavedTemplate | null): { options: { value: string; label: string }[]; selected: string | null } {
  const options = templates.map((t) => ({ value: String(t.vmid), label: `${t.vmid} ${t.name} (${t.node})` }));
  if (!saved) return { options, selected: null };
  if (templates.some((t) => t.vmid === saved.vmid && t.name === saved.name)) return { options, selected: String(saved.vmid) };
  options.unshift({ value: SAVED_TEMPLATE, label: `${saved.vmid} ${saved.name} (saved)` });
  return { options, selected: SAVED_TEMPLATE };
}

// The template the select names: the saved one for its own row (its node unknown),
// else the cluster's row for that vmid, else none.
export function vmTemplateOf(templates: PveVmTemplate[], saved: SavedTemplate | null, value: string): { vmid: number; name: string; node: string | null } | null {
  if (value === SAVED_TEMPLATE) return saved ? { vmid: saved.vmid, name: saved.name, node: null } : null;
  const row = templates.find((t) => String(t.vmid) === value);
  return row ? { vmid: row.vmid, name: row.name, node: row.node } : null;
}

// Facts read for a vmid describe whatever guest has that number now. When it is not
// the template the form names, the facts are not used and this line says why.
export function vmFactsMismatch(chosen: SavedTemplate, facts: PveVmTemplateFacts): string | null {
  return facts.name === chosen.name ? null : `VM ${chosen.vmid} is now ${facts.name}, not ${chosen.name}. Pick a template.`;
}

// The node whose storages and bridges the VM form offers: the target node, or the
// template's own node when the target is "same as template" ('').
export const vmScopeNode = (targetNode: string, templateNode: string | null): string | null => targetNode || templateNode || null;

// Whether the storage chosen for the clone's disk is shared, as vmPresetNotes takes it:
// null for "same as template" ('') and for a storage the node does not list (nothing is
// known about it). Cluster output: only a literal 1 (or true) is shared.
export function storageSharedOf(rows: { storage: string; shared?: unknown }[], storage: string): boolean | null {
  if (!storage) return null;
  const row = rows.find((r) => r.storage === storage);
  return row ? row.shared === 1 || row.shared === true : null;
}

// The `(template: N GiB)` beside Disk GiB; empty until the facts name a boot disk.
export const templateDiskHint = (facts: PveVmTemplateFacts | null): string => (facts?.bootDisk ? `(template: ${gib(facts.bootDisk.sizeGiB)} GiB)` : '');

export interface VmPresetForm {
  name: string; hostId: string;
  // '' = "same as template" / "same storage as the template".
  node: string; templateVmid: number; templateName: string; storage: string;
  diskGiB: number; cores: number; memoryMiB: number; net: PvePresetNet;
  // The preset being edited; its fields the form does not show are carried over.
  editing: Pick<PveQemuPreset, 'onboot' | 'startAfterCreate' | 'dns' | 'boxDefaults'> | null;
}

export interface VmPresetSpec {
  kind: 'qemu'; name: string; hostId: string; node: string | null;
  templateVmid: number; templateName: string; storage: string | null;
  diskGiB: number; cores: number; memoryMiB: number; net: PvePresetNet;
  dns: PveQemuPreset['dns']; onboot: boolean; startAfterCreate: boolean; boxDefaults: PveQemuPreset['boxDefaults'];
}

// The body a VM preset save sends: the VM fields only (a container preset's template,
// swap, unprivileged, features and mounts have no meaning here), the form's blanks as
// null, and what the form has no field for — DNS, onboot, start-after-create, box
// defaults — kept from the preset being edited, else the spec's defaults. The server
// validates; nothing here rewrites a value the operator typed beyond the name's trim.
export function buildVmPresetSpec(f: VmPresetForm): VmPresetSpec {
  const e = f.editing;
  return {
    kind: 'qemu',
    name: f.name.trim(),
    hostId: f.hostId,
    node: f.node || null,
    templateVmid: f.templateVmid,
    templateName: f.templateName,
    storage: f.storage || null,
    diskGiB: f.diskGiB,
    cores: f.cores,
    memoryMiB: f.memoryMiB,
    net: { ...f.net },
    dns: e ? { ...e.dns } : { nameserver: null, searchdomain: null },
    onboot: e ? e.onboot : false,
    startAfterCreate: e ? e.startAfterCreate : true,
    boxDefaults: e ? { ...e.boxDefaults, tags: [...e.boxDefaults.tags] } : { user: 'root', sessionName: 'web', tags: [] },
  };
}
