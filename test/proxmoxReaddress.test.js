import { test, expect } from 'vitest';
import { vlanOptionLabel, currentNetLine, readdressNoun, readdressWarning, readdressSubmitLabel } from '../src/web/proxmoxReaddress.ts';

test('vlanOptionLabel: vid · name · prefix, with the reason when not allocatable and "unnamed" for a blank name', () => {
  expect(vlanOptionLabel({ vid: 30, name: 'servers', prefix: '192.168.30.0/24', allocatable: true })).toBe('30 · servers · 192.168.30.0/24');
  expect(vlanOptionLabel({ vid: 40, name: 'lab', prefix: '192.168.40.0/24', allocatable: false, reason: 'VLAN 40 maps to 2 NetBox prefixes' }))
    .toBe('40 · lab · 192.168.40.0/24 — VLAN 40 maps to 2 NetBox prefixes');
  expect(vlanOptionLabel({ vid: 50, name: '', prefix: '192.168.50.0/24', allocatable: true })).toBe('50 · unnamed · 192.168.50.0/24');
});

test('currentNetLine: bridge · VLAN · ip · gw, with untagged/dhcp stand-ins and no gw segment when absent', () => {
  expect(currentNetLine({ hostname: 'dev-01', bridge: 'vmbr0', vlan: 20, ip: '192.168.20.5/24', gateway: '192.168.20.1' }))
    .toBe('vmbr0 · VLAN 20 · 192.168.20.5/24 · gw 192.168.20.1');
  expect(currentNetLine({ hostname: null, bridge: 'vmbr0', vlan: null, ip: null, gateway: null })).toBe('vmbr0 · untagged · dhcp');
  expect(currentNetLine({ hostname: null, bridge: null, vlan: 5, ip: null, gateway: null })).toBe('? · VLAN 5 · dhcp');
});

test('readdressNoun names the guest the way the dialog speaks of it', () => {
  expect(readdressNoun('qemu')).toBe('VM');
  expect(readdressNoun('lxc')).toBe('container');
});

test('readdressWarning: a running VM restarts and gets new host keys, a stopped one waits for its next start, the container texts are unchanged', () => {
  expect(readdressWarning('qemu', 'running')).toBe(
    'Proxmox restarts this VM to apply the new VLAN tag and address: every tmux session and agent on it ends. It comes back with new SSH host keys, so other machines that connect to it will warn about a changed key. The old address is released to NetBox once the VM is at the new one.');
  expect(readdressWarning('qemu', 'stopped')).toBe(
    'The new VLAN tag and address are written to the VM and take effect at its next start, when it also generates new SSH host keys. The old address is released to NetBox.');
  expect(readdressWarning('lxc', 'running')).toBe(
    'Proxmox re-plugs eth0 live with the new VLAN tag and address. Open terminals on this box drop and reconnect at the new address once SSH answers there. The old address is released to NetBox.');
  expect(readdressWarning('lxc', 'stopped')).toBe(
    'The new VLAN tag and address are written to the container config and take effect at its next start. The old address is released to NetBox.');
});

test('readdressSubmitLabel: only a running VM says it restarts', () => {
  expect(readdressSubmitLabel('qemu', 'running')).toBe('Restart and re-address');
  expect(readdressSubmitLabel('qemu', 'stopped')).toBe('Re-address');
  expect(readdressSubmitLabel('lxc', 'running')).toBe('Re-address');
  expect(readdressSubmitLabel('lxc', 'stopped')).toBe('Re-address');
});
