import { test, expect } from 'vitest';
import { vmPresetNotes, presetKindTag, buildVmPresetSpec } from '../src/web/proxmoxPresetView.ts';

const FACTS = { vmid: 9000, name: 'ubuntu-2604-cloud', node: 'pve-a', cpu: 'x86-64-v2-AES', cloudInit: true, agent: true,
  bootDisk: { key: 'scsi0', storage: 'ceph', sizeGiB: 3.5, shared: true } };
const notes = (over) => vmPresetNotes({ facts: FACTS, targetNode: null, storageShared: null, ipMode: 'auto-static', diskGiB: 20, ...over });

test('a clean template has no notes', () => expect(notes({})).toEqual([]));

test('no cloud-init drive blocks saving', () => expect(notes({ facts: { ...FACTS, cloudInit: false } })).toEqual([
  { text: 'This template has no cloud-init drive. A VM cloned from it cannot be given an address or a key.', blocks: true }]));

test('migration notes inform without blocking', () => {
  expect(notes({ facts: { ...FACTS, cpu: 'host' } })).toEqual([{ text: 'CPU type host: live migration only between identical CPUs.', blocks: false }]);
  expect(notes({ storageShared: false })).toEqual([{ text: 'Disk on node-local storage: a live migration copies the disk.', blocks: false }]);
  const local = { ...FACTS, bootDisk: { ...FACTS.bootDisk, shared: false } };
  expect(notes({ facts: local }).map((n) => n.text)).toEqual(['Disk on node-local storage: a live migration copies the disk.']);
  expect(notes({ facts: local, targetNode: 'pve-b', storageShared: true }).map((n) => n.text)).toEqual(['This template can only be cloned onto pve-a.']);
});

test('dhcp without an agent, and a disk smaller than the template', () => {
  expect(notes({ facts: { ...FACTS, agent: false }, ipMode: 'dhcp' })).toEqual([{ text: 'No guest agent: a dhcp address cannot be discovered.', blocks: false }]);
  expect(notes({ diskGiB: 2 })).toEqual([{ text: "The template's disk is 3.5 GiB; the preset cannot be smaller.", blocks: true }]);
});

test('no facts yet means no notes', () => expect(notes({ facts: null })).toEqual([]));

test('a template with no boot disk raises no disk notes', () => {
  expect(notes({ facts: { ...FACTS, bootDisk: null } })).toEqual([]);
  expect(notes({ facts: { ...FACTS, bootDisk: null }, storageShared: false, diskGiB: 1 }).map((n) => n.text))
    .toEqual(['Disk on node-local storage: a live migration copies the disk.']);
});

test('a guest agent with a static address needs no dhcp note', () => {
  expect(notes({ facts: { ...FACTS, agent: false }, ipMode: 'static' })).toEqual([]);
  expect(notes({ facts: { ...FACTS, agent: true }, ipMode: 'dhcp' })).toEqual([]);
});

test('a disk equal to the template is allowed', () => expect(notes({ diskGiB: 3.5 })).toEqual([]));

test('notes come in the spec table order', () => {
  const local = { ...FACTS, cloudInit: false, agent: false, cpu: 'host', bootDisk: { ...FACTS.bootDisk, shared: false } };
  expect(notes({ facts: local, ipMode: 'dhcp', diskGiB: 2 }).map((n) => n.text)).toEqual([
    'This template has no cloud-init drive. A VM cloned from it cannot be given an address or a key.',
    'CPU type host: live migration only between identical CPUs.',
    'Disk on node-local storage: a live migration copies the disk.',
    'No guest agent: a dhcp address cannot be discovered.',
    "The template's disk is 3.5 GiB; the preset cannot be smaller.",
  ]);
});

test('a target node other than the template node says so, whatever the storage', () => {
  expect(notes({ targetNode: 'pve-b' }).map((n) => n.text)).toEqual([]);
  expect(notes({ targetNode: 'pve-b', storageShared: false }).map((n) => n.text))
    .toEqual(['Disk on node-local storage: a live migration copies the disk.']);
  const local = { ...FACTS, bootDisk: { ...FACTS.bootDisk, shared: false } };
  expect(notes({ facts: local, targetNode: 'pve-a' }).map((n) => n.text))
    .toEqual(['Disk on node-local storage: a live migration copies the disk.']);
});

test('presetKindTag', () => { expect(presetKindTag({ kind: 'qemu' })).toBe('VM'); expect(presetKindTag({ kind: 'lxc' })).toBe('CT'); });

test('buildVmPresetSpec sends only VM fields and keeps what the form does not show', () => {
  const spec = buildVmPresetSpec({ name: ' vm ', hostId: 'h1', node: '', templateVmid: 9000, templateName: 'ubuntu-2604-cloud', storage: '',
    diskGiB: 20, cores: 2, memoryMiB: 2048, net: { bridge: 'vmbr0', vlan: 3, ipMode: 'auto-static', cidr: null, gateway: null },
    editing: { onboot: true, startAfterCreate: true, dns: { nameserver: '192.168.1.1', searchdomain: null }, boxDefaults: { user: 'root', sessionName: 'web', tags: ['x'] } } });
  expect(spec).toEqual({ kind: 'qemu', name: 'vm', hostId: 'h1', node: null, templateVmid: 9000, templateName: 'ubuntu-2604-cloud', storage: null,
    diskGiB: 20, cores: 2, memoryMiB: 2048, net: { bridge: 'vmbr0', vlan: 3, ipMode: 'auto-static', cidr: null, gateway: null },
    dns: { nameserver: '192.168.1.1', searchdomain: null }, onboot: true, startAfterCreate: true, boxDefaults: { user: 'root', sessionName: 'web', tags: ['x'] } });
});

test('a new VM preset gets the spec defaults', () => {
  const spec = buildVmPresetSpec({ name: 'vm', hostId: 'h1', node: 'pve-a', templateVmid: 9000, templateName: 'ubuntu-2604-cloud', storage: 'ceph',
    diskGiB: 20, cores: 2, memoryMiB: 2048, net: { bridge: 'vmbr0', vlan: null, ipMode: 'dhcp', cidr: null, gateway: null }, editing: null });
  expect(spec).toMatchObject({
    node: 'pve-a', storage: 'ceph',
    dns: { nameserver: null, searchdomain: null }, onboot: false, startAfterCreate: true,
    boxDefaults: { user: 'root', sessionName: 'web', tags: [] },
  });
  expect(spec.kind).toBe('qemu');
});

test('buildVmPresetSpec copies what it keeps, so the edited preset is never aliased', () => {
  const editing = { onboot: false, startAfterCreate: false, dns: { nameserver: null, searchdomain: 'example.com' }, boxDefaults: { user: 'root', sessionName: 'web', tags: ['x'] } };
  const spec = buildVmPresetSpec({ name: 'vm', hostId: 'h1', node: '', templateVmid: 9000, templateName: 't', storage: '',
    diskGiB: 20, cores: 2, memoryMiB: 2048, net: { bridge: 'vmbr0', vlan: null, ipMode: 'dhcp', cidr: null, gateway: null }, editing });
  spec.boxDefaults.tags.push('y');
  spec.dns.nameserver = '192.168.1.1';
  expect(editing.boxDefaults.tags).toEqual(['x']);
  expect(editing.dns.nameserver).toBeNull();
});

test('buildVmPresetSpec sends no container-only field', () => {
  const spec = buildVmPresetSpec({ name: 'vm', hostId: 'h1', node: '', templateVmid: 9000, templateName: 't', storage: '',
    diskGiB: 20, cores: 2, memoryMiB: 2048, net: { bridge: 'vmbr0', vlan: null, ipMode: 'dhcp', cidr: null, gateway: null }, editing: null });
  for (const k of ['template', 'swapMiB', 'unprivileged', 'features', 'mounts']) expect(spec).not.toHaveProperty(k);
});
