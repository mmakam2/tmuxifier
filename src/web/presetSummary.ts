import type { PvePreset } from './proxmox';

// One-line description of what a preset provisions, shown live under the
// preset select in the hub's Provision tab. Pure — node tests import this
// without a DOM.
export function presetSummary(p: PvePreset): string {
  const gib = p.memoryMiB / 1024;
  const mem = Number.isInteger(gib) ? `${gib}` : gib.toFixed(1);
  // A container names its OS image; a VM names the template it is cloned from.
  const what = p.kind === 'qemu'
    ? ['VM', `clone of ${p.templateName}`]
    : [(p.template.split('/').pop() ?? p.template).replace(/\.tar\.(gz|xz|zst|bz2)$/, '')];
  const parts = [...what, `${p.cores}c / ${mem} GiB`, `disk ${p.diskGiB} GiB`];
  if (p.net.vlan != null) parts.push(`vlan ${p.net.vlan}`);
  parts.push(p.net.ipMode === 'auto-static' ? 'IP auto (NetBox)' : p.net.ipMode === 'static' ? 'static IP' : 'DHCP');
  // A VM preset that registers its VMs with Proxmox HA says so last.
  if (p.kind === 'qemu' && p.ha === true) parts.push('HA');
  return parts.join(' · ');
}
