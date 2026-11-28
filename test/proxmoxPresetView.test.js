import { test, expect } from 'vitest';
import {
  vmPresetNotes, presetKindTag, presetOptionLabel, buildVmPresetSpec,
  vmTemplateOptions, vmTemplateOf, vmFactsMismatch, vmScopeNode, storageSharedOf, templateDiskHint,
  vmSaveBlocked, needsHostText,
} from '../src/web/proxmoxPresetView.ts';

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
    .toEqual(['Disk on node-local storage: a live migration copies the disk.', CROSS_NODE_LOCAL]);
  const local = { ...FACTS, bootDisk: { ...FACTS.bootDisk, shared: false } };
  expect(notes({ facts: local, targetNode: 'pve-a' }).map((n) => n.text))
    .toEqual(['Disk on node-local storage: a live migration copies the disk.']);
});

// PVE 9 refuses a clone onto another node whose chosen storage is node-local.
const CROSS_NODE_LOCAL = 'A clone onto another node needs shared storage; the chosen storage is local to one node.';

test('a clone onto another node with a node-local storage chosen blocks saving', () => {
  expect(notes({ targetNode: 'pve-b', storageShared: false })).toContainEqual({ text: CROSS_NODE_LOCAL, blocks: true });
});

test('the cross-node storage note needs another node, and a chosen storage known to be local', () => {
  const texts = (over) => notes(over).map((n) => n.text);
  expect(texts({ targetNode: null, storageShared: false })).not.toContain(CROSS_NODE_LOCAL);    // same as template
  expect(texts({ targetNode: 'pve-a', storageShared: false })).not.toContain(CROSS_NODE_LOCAL); // the template's own node
  expect(texts({ targetNode: 'pve-b', storageShared: true })).not.toContain(CROSS_NODE_LOCAL);  // shared storage
  // "same as template" storage: the "can only be cloned onto" note covers a node-local template.
  const local = { ...FACTS, bootDisk: { ...FACTS.bootDisk, shared: false } };
  expect(texts({ facts: local, targetNode: 'pve-b', storageShared: null })).toEqual([
    'Disk on node-local storage: a live migration copies the disk.',
    'This template can only be cloned onto pve-a.',
  ]);
});

test('the cross-node storage note comes directly after the "can only be cloned onto" note', () => {
  const local = { ...FACTS, agent: false, bootDisk: { ...FACTS.bootDisk, shared: false } };
  expect(notes({ facts: local, targetNode: 'pve-b', storageShared: false, ipMode: 'dhcp', diskGiB: 2 }).map((n) => n.text)).toEqual([
    'Disk on node-local storage: a live migration copies the disk.',
    'This template can only be cloned onto pve-a.',
    CROSS_NODE_LOCAL,
    'No guest agent: a dhcp address cannot be discovered.',
    "The template's disk is 3.5 GiB; the preset cannot be smaller.",
  ]);
});

test('a template size is rounded up wherever it is shown', () => {
  const odd = { ...FACTS, bootDisk: { ...FACTS.bootDisk, sizeGiB: 3.004 } };
  expect(notes({ facts: odd, diskGiB: 3 })).toEqual([{ text: "The template's disk is 3.01 GiB; the preset cannot be smaller.", blocks: true }]);
  expect(templateDiskHint(odd)).toBe('(template: 3.01 GiB)');
  // No float noise rounds a size up past itself.
  expect(templateDiskHint({ ...FACTS, bootDisk: { ...FACTS.bootDisk, sizeGiB: 1.1 } })).toBe('(template: 1.1 GiB)');
  expect(templateDiskHint({ ...FACTS, bootDisk: { ...FACTS.bootDisk, sizeGiB: 0.29 } })).toBe('(template: 0.29 GiB)');
});

test('vmSaveBlocked: Save waits for a chosen template and its facts, and for no blocking note', () => {
  const ok = { selected: true, factsPending: false, facts: FACTS, notes: [] };
  expect(vmSaveBlocked(ok)).toBe(false);
  expect(vmSaveBlocked({ ...ok, notes: [{ text: 'CPU type host: live migration only between identical CPUs.', blocks: false }] })).toBe(false);
  expect(vmSaveBlocked({ ...ok, selected: false })).toBe(true);                      // no template chosen
  expect(vmSaveBlocked({ ...ok, factsPending: true })).toBe(true);                   // facts still loading
  expect(vmSaveBlocked({ ...ok, factsPending: true, facts: null })).toBe(true);
  expect(vmSaveBlocked({ ...ok, facts: null })).toBe(true);                          // read failed, or the vmid names another guest
  expect(vmSaveBlocked({ ...ok, notes: [{ text: 'x', blocks: true }] })).toBe(true); // a note refuses saving
});

test('needsHostText names the guest kind; a job with no kind is a container', () => {
  expect(needsHostText({ kind: 'qemu', vmid: 131 })).toBe('VM 131 is up but no IP was discovered — add a box manually.');
  expect(needsHostText({ kind: 'lxc', vmid: 132 })).toBe('Container 132 is up but no IP was discovered — add a box manually.');
  expect(needsHostText({ vmid: 133 })).toBe('Container 133 is up but no IP was discovered — add a box manually.');
});

test('presetKindTag', () => { expect(presetKindTag({ kind: 'qemu' })).toBe('VM'); expect(presetKindTag({ kind: 'lxc' })).toBe('CT'); });

test('presetOptionLabel puts the kind tag, a middle dot and the name in the Provision list', () => {
  expect(presetOptionLabel({ kind: 'qemu', name: 'ubuntu-vm' })).toBe('VM · ubuntu-vm');
  expect(presetOptionLabel({ kind: 'lxc', name: 'debian_static' })).toBe('CT · debian_static');
  // A preset stored before VM support has no kind: it is a container's.
  expect(presetOptionLabel({ name: 'old' })).toBe('CT · old');
});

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

const TEMPLATES = [{ vmid: 9000, name: 'ubuntu-2604-cloud', node: 'pve-a' }, { vmid: 9001, name: 'debian-13-cloud', node: 'pve-b' }];

test('vmTemplateOptions labels each template with its node, value the vmid', () => {
  expect(vmTemplateOptions(TEMPLATES, null)).toEqual({
    options: [
      { value: '9000', label: '9000 ubuntu-2604-cloud (pve-a)' },
      { value: '9001', label: '9001 debian-13-cloud (pve-b)' },
    ],
    selected: null,
  });
});

test('a saved template the cluster no longer lists stays first, labelled (saved), and is selected', () => {
  expect(vmTemplateOptions(TEMPLATES, { vmid: 9100, name: 'old-cloud' })).toEqual({
    options: [
      { value: 'saved', label: '9100 old-cloud (saved)' },
      { value: '9000', label: '9000 ubuntu-2604-cloud (pve-a)' },
      { value: '9001', label: '9001 debian-13-cloud (pve-b)' },
    ],
    selected: 'saved',
  });
  expect(vmTemplateOptions([], { vmid: 9100, name: 'old-cloud' }).options).toEqual([{ value: 'saved', label: '9100 old-cloud (saved)' }]);
});

test('a saved template still listed is selected as its cluster row, not added twice', () => {
  const { options, selected } = vmTemplateOptions(TEMPLATES, { vmid: 9000, name: 'ubuntu-2604-cloud' });
  expect(options).toHaveLength(2);
  expect(selected).toBe('9000');
});

test('a saved vmid now listed under another name is not the saved template: both rows, the saved one selected', () => {
  // Never auto-correct a possible identity change: the same number may name another guest.
  expect(vmTemplateOptions(TEMPLATES, { vmid: 9000, name: 'old-cloud' })).toEqual({
    options: [
      { value: 'saved', label: '9000 old-cloud (saved)' },
      { value: '9000', label: '9000 ubuntu-2604-cloud (pve-a)' },
      { value: '9001', label: '9001 debian-13-cloud (pve-b)' },
    ],
    selected: 'saved',
  });
});

test('vmTemplateOf names the selected template: a cluster row by vmid, the saved one by its own row', () => {
  expect(vmTemplateOf(TEMPLATES, null, '9001')).toEqual({ vmid: 9001, name: 'debian-13-cloud', node: 'pve-b' });
  expect(vmTemplateOf(TEMPLATES, { vmid: 9000, name: 'old-cloud' }, 'saved')).toEqual({ vmid: 9000, name: 'old-cloud', node: null });
  expect(vmTemplateOf(TEMPLATES, null, 'saved')).toBeNull();
  expect(vmTemplateOf(TEMPLATES, null, '')).toBeNull();
  expect(vmTemplateOf(TEMPLATES, null, '42')).toBeNull();
});

test('vmFactsMismatch: facts that name another guest are not the template', () => {
  const chosen = { vmid: 9000, name: 'old-cloud' };
  expect(vmFactsMismatch(chosen, FACTS)).toBe('VM 9000 is now ubuntu-2604-cloud, not old-cloud. Pick a template.');
  expect(vmFactsMismatch({ vmid: 9000, name: 'ubuntu-2604-cloud' }, FACTS)).toBeNull();
});

test("vmScopeNode: the target node, else the template's node when the target is the template's", () => {
  expect(vmScopeNode('pve-b', 'pve-a')).toBe('pve-b');
  expect(vmScopeNode('', 'pve-a')).toBe('pve-a');
  expect(vmScopeNode('', null)).toBeNull();
});

test('storageSharedOf reads the chosen storage row, null for the template storage or an unlisted one', () => {
  const rows = [{ storage: 'ceph', shared: 1 }, { storage: 'local-lvm', shared: 0 }, { storage: 'local-zfs' }];
  expect(storageSharedOf(rows, 'ceph')).toBe(true);
  expect(storageSharedOf(rows, 'local-lvm')).toBe(false);
  expect(storageSharedOf(rows, 'local-zfs')).toBe(false);
  expect(storageSharedOf(rows, '')).toBeNull();
  expect(storageSharedOf(rows, 'gone')).toBeNull();
  // Cluster output: only a literal 1 (or true) reads as shared.
  expect(storageSharedOf([{ storage: 'odd', shared: '1' }], 'odd')).toBe(false);
});

test('templateDiskHint shows the template disk once the facts are known', () => {
  expect(templateDiskHint(FACTS)).toBe('(template: 3.5 GiB)');
  expect(templateDiskHint({ ...FACTS, bootDisk: { ...FACTS.bootDisk, sizeGiB: 4 } })).toBe('(template: 4 GiB)');
  expect(templateDiskHint({ ...FACTS, bootDisk: null })).toBe('');
  expect(templateDiskHint(null)).toBe('');
});
