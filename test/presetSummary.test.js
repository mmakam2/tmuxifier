import { test, expect } from 'vitest';
import { presetSummary } from '../src/web/presetSummary.ts';

const base = {
  id: 'p1', kind: 'lxc', name: 'debian_vlan3_autostatic', hostId: 'h1', node: null,
  template: 'local:vztmpl/debian-12-standard_12.7-1_amd64.tar.zst',
  storage: 'local-lvm', diskGiB: 8, cores: 2, memoryMiB: 2048, swapMiB: 512,
  unprivileged: true, features: {},
  net: { bridge: 'vmbr0', vlan: 3, ipMode: 'auto-static', cidr: null, gateway: null },
  dns: { nameserver: null, searchdomain: null }, mounts: [], onboot: false,
  startAfterCreate: true, boxDefaults: { user: 'root', sessionName: 'web', tags: [] },
  createdAt: '2026-07-19T00:00:00.000Z',
};

test('full auto-static preset: basename, cores/mem, disk, vlan, ip mode', () => {
  expect(presetSummary(base)).toBe('debian-12-standard_12.7-1_amd64 · 2c / 2 GiB · disk 8 GiB · vlan 3 · IP auto (NetBox)');
});

test('no vlan + dhcp drops the vlan part and says DHCP', () => {
  const p = { ...base, net: { ...base.net, vlan: null, ipMode: 'dhcp' } };
  expect(presetSummary(p)).toBe('debian-12-standard_12.7-1_amd64 · 2c / 2 GiB · disk 8 GiB · DHCP');
});

test('static ip mode and fractional GiB memory', () => {
  const p = { ...base, memoryMiB: 1536, net: { ...base.net, ipMode: 'static' } };
  expect(presetSummary(p)).toBe('debian-12-standard_12.7-1_amd64 · 2c / 1.5 GiB · disk 8 GiB · vlan 3 · static IP');
});

test('a VM preset names its template', () => {
  expect(presetSummary({ kind: 'qemu', templateName: 'ubuntu-2604-cloud', cores: 2, memoryMiB: 2048, diskGiB: 20, net: { vlan: 3, ipMode: 'auto-static' } }))
    .toBe('VM · clone of ubuntu-2604-cloud · 2c / 2 GiB · disk 20 GiB · vlan 3 · IP auto (NetBox)');
});

test('a VM preset with no vlan and dhcp drops the vlan part', () => {
  expect(presetSummary({ kind: 'qemu', templateName: 'ubuntu-2604-cloud', cores: 4, memoryMiB: 1536, diskGiB: 32, net: { vlan: null, ipMode: 'dhcp' } }))
    .toBe('VM · clone of ubuntu-2604-cloud · 4c / 1.5 GiB · disk 32 GiB · DHCP');
});

test('a VM preset that is added to HA says so last', () => {
  const vm = { kind: 'qemu', templateName: 'ubuntu-2604-cloud', cores: 2, memoryMiB: 2048, diskGiB: 20, net: { vlan: 3, ipMode: 'static' } };
  expect(presetSummary({ ...vm, ha: true })).toBe('VM · clone of ubuntu-2604-cloud · 2c / 2 GiB · disk 20 GiB · vlan 3 · static IP · HA');
  expect(presetSummary({ ...vm, ha: false })).toBe('VM · clone of ubuntu-2604-cloud · 2c / 2 GiB · disk 20 GiB · vlan 3 · static IP');
  expect(presetSummary(vm)).toBe('VM · clone of ubuntu-2604-cloud · 2c / 2 GiB · disk 20 GiB · vlan 3 · static IP');
  // only a VM preset: a container record that carried the key says nothing
  expect(presetSummary({ ...base, ha: true })).toBe('debian-12-standard_12.7-1_amd64 · 2c / 2 GiB · disk 8 GiB · vlan 3 · IP auto (NetBox)');
});

test('strips .tar.bz2 template extension', () => {
  const p = { ...base, template: 'local:vztmpl/alpine-3.20-default_20240606_amd64.tar.bz2' };
  expect(presetSummary(p)).toBe('alpine-3.20-default_20240606_amd64 · 2c / 2 GiB · disk 8 GiB · vlan 3 · IP auto (NetBox)');
});
