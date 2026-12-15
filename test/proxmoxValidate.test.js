import { test, expect } from 'vitest';
import {
  parseEndpoint, isCidr, isIp, isDnsLabel, isGuestName,
  assertHostInput, assertKeyInput, assertPresetInput, assertProvisionInput, assertRootPassword,
  assertProxmoxLinkInput,
} from '../src/server/proxmoxValidate.js';

test('parseEndpoint accepts host and host:port, strips scheme, defaults 8006', () => {
  expect(parseEndpoint('pve.example.com')).toEqual({ host: 'pve.example.com', port: 8006 });
  expect(parseEndpoint('pve.example.com:8443')).toEqual({ host: 'pve.example.com', port: 8443 });
  expect(parseEndpoint('https://192.168.1.10:8006')).toEqual({ host: '192.168.1.10', port: 8006 });
  expect(() => parseEndpoint('bad host')).toThrow();
  expect(() => parseEndpoint('pve.example.com:70000')).toThrow();
});

test('isCidr / isIp', () => {
  expect(isCidr('192.168.1.10/24')).toBe(true);
  expect(isCidr('192.168.1.10')).toBe(false);
  expect(isIp('192.168.1.1')).toBe(true);
  expect(isIp('192.168.1.1/24')).toBe(false);
});

test('assertHostInput requires name, endpoint, token id pattern, and secret when asked', () => {
  const ok = { name: 'lab', endpoint: 'pve.example.com:8006', tokenId: 'user@pam!tmuxifier', tokenSecret: 'x', verifyMode: 'pin', fingerprint256: 'AB:CD' };
  expect(() => assertHostInput(ok, { requireSecret: true })).not.toThrow();
  expect(() => assertHostInput({ ...ok, name: '' }, { requireSecret: true })).toThrow(/name/);
  expect(() => assertHostInput({ ...ok, tokenId: 'nope' }, { requireSecret: true })).toThrow(/token id/);
  expect(() => assertHostInput({ ...ok, tokenSecret: '' }, { requireSecret: true })).toThrow(/token secret/);
  expect(() => assertHostInput({ ...ok, tokenSecret: '' }, { requireSecret: false })).not.toThrow();
  expect(() => assertHostInput({ ...ok, verifyMode: 'pin', fingerprint256: '' }, { requireSecret: true })).toThrow(/fingerprint/);
  expect(() => assertHostInput({ ...ok, verifyMode: 'bogus' }, { requireSecret: true })).toThrow(/verifyMode/);
});

test('assertKeyInput requires a name and a single valid public-key line', () => {
  expect(() => assertKeyInput({ name: 'mgmt', publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1 you@example.com' })).not.toThrow();
  expect(() => assertKeyInput({ name: '', publicKey: 'ssh-ed25519 AAAA' })).toThrow(/name/);
  expect(() => assertKeyInput({ name: 'k', publicKey: 'not a key' })).toThrow(/public key/);
  expect(() => assertKeyInput({ name: 'k', publicKey: 'ssh-ed25519 AAAA\nssh-ed25519 BBBB' })).toThrow(/single/);
});

test('link kind is optional but must be a known guest kind when present', () => {
  const opts = { hostIds: ['H1'] };
  const base = { hostId: 'H1', node: 'pve', vmid: 131 };
  // Absent kind is accepted — every link written before VM support omits it.
  expect(() => assertProxmoxLinkInput(base, opts)).not.toThrow();
  expect(() => assertProxmoxLinkInput({ ...base, kind: 'lxc' }, opts)).not.toThrow();
  expect(() => assertProxmoxLinkInput({ ...base, kind: 'qemu' }, opts)).not.toThrow();
  expect(() => assertProxmoxLinkInput({ ...base, kind: 'vm' }, opts)).toThrow(/guest kind/);
  expect(() => assertProxmoxLinkInput({ ...base, kind: '../qemu' }, opts)).toThrow(/guest kind/);
});

const PRESET = {
  name: 'dev', hostId: 'h1', template: 'local:vztmpl/debian-12-standard_12.7-1_amd64.tar.zst',
  storage: 'local-lvm', diskGiB: 8, cores: 2, memoryMiB: 2048, swapMiB: 512,
  unprivileged: true, features: { nesting: true },
  net: { bridge: 'vmbr0', vlan: null, ipMode: 'dhcp', cidr: null, gateway: null },
  dns: {}, keyIds: ['k1'], onboot: false, startAfterCreate: true,
};

test('assertPresetInput validates ranges, refs, and static-network completeness', () => {
  const ctx = { hostIds: ['h1'] }; // keyIds ctx removed with the dead param
  expect(() => assertPresetInput(PRESET, ctx)).not.toThrow();
  expect(() => assertPresetInput({ ...PRESET, cores: 0 }, ctx)).toThrow(/cores/);
  expect(() => assertPresetInput({ ...PRESET, diskGiB: 0 }, ctx)).toThrow(/disk/);
  expect(() => assertPresetInput({ ...PRESET, keyIds: [] }, ctx)).not.toThrow(); // keys are no longer preset-scoped
  expect(() => assertPresetInput({ ...PRESET, hostId: 'nope' }, ctx)).toThrow(/host/);
  const staticNet = { ...PRESET, net: { bridge: 'vmbr0', vlan: 5, ipMode: 'static', cidr: '192.168.1.50/24', gateway: '192.168.1.1' } };
  expect(() => assertPresetInput(staticNet, ctx)).not.toThrow();
  expect(() => assertPresetInput({ ...staticNet, net: { ...staticNet.net, cidr: 'bad' } }, ctx)).toThrow(/cidr/);
  expect(() => assertPresetInput({ ...staticNet, net: { ...staticNet.net, gateway: 'nope' } }, ctx)).toThrow(/gateway/);
  expect(() => assertPresetInput({ ...PRESET, net: { ...PRESET.net, bridge: 'no spaces!' } }, ctx)).toThrow(/bridge/);
});

test('assertPresetInput validates additional disk mounts', () => {
  const ctx = { hostIds: ['h1'] };
  const ok = { ...PRESET, mounts: [{ id: 'mp0', storage: 'local-lvm', sizeGiB: 8, path: '/data', backup: true }] };
  expect(() => assertPresetInput(ok, ctx)).not.toThrow();
  expect(() => assertPresetInput({ ...ok, mounts: [{ id: 'bad', storage: 'local-lvm', sizeGiB: 8, path: '/data' }] }, ctx)).toThrow(/mount id/);
  expect(() => assertPresetInput({ ...ok, mounts: [{ id: 'mp0', storage: 'local-lvm', sizeGiB: 8, path: 'relative' }] }, ctx)).toThrow(/path/);
  expect(() => assertPresetInput({ ...ok, mounts: [{ id: 'mp0', storage: 'local-lvm', sizeGiB: 0, path: '/data' }] }, ctx)).toThrow(/size/);
  expect(() => assertPresetInput({ ...ok, mounts: [{ id: 'mp0', storage: 'x', sizeGiB: 8, path: '/a' }, { id: 'mp0', storage: 'x', sizeGiB: 8, path: '/b' }] }, ctx)).toThrow(/duplicate/);
});

test('assertProvisionInput validates hostname, vmid, and ip', () => {
  expect(() => assertProvisionInput({ hostname: 'dev-01' })).not.toThrow();
  expect(() => assertProvisionInput({ hostname: 'Bad_Host' })).toThrow(/hostname/);
  expect(() => assertProvisionInput({ hostname: 'ok', vmid: 50 })).toThrow(/vmid/);
  expect(() => assertProvisionInput({ hostname: 'ok', vmid: 150 })).not.toThrow();
  expect(() => assertProvisionInput({ hostname: 'ok', ip: 'bad' })).toThrow(/ip/);
  expect(() => assertProvisionInput({ hostname: 'ok', tags: ['prod'] })).not.toThrow();
  expect(() => assertProvisionInput({ hostname: 'ok', tags: 'prod' })).toThrow(/tags/);
  expect(() => assertProvisionInput({ hostname: 'ok', tags: [1] })).toThrow(/tags/);
});

test('assertRootPassword requires at least 5 characters', () => {
  expect(() => assertRootPassword('hunter2')).not.toThrow();
  expect(() => assertRootPassword('1234')).toThrow(/5 characters/);
  expect(() => assertRootPassword('')).toThrow(/5 characters/);
  expect(() => assertRootPassword(undefined)).toThrow(/5 characters/);
});

test('assertProxmoxLinkInput accepts a configured host, safe node, and VMID', () => {
  expect(() => assertProxmoxLinkInput(
    { hostId: 'H1', node: 'pve-a', vmid: 131 },
    { hostIds: ['H1'] },
  )).not.toThrow();
});

test.each([
  [{ hostId: 'NOPE', node: 'pve', vmid: 131 }, /host/],
  [{ hostId: 'H1', node: '../pve', vmid: 131 }, /node/],
  [{ hostId: 'H1', node: 'pve', vmid: 99 }, /vmid/],
  [{ hostId: 'H1', node: 'pve', vmid: 1.5 }, /vmid/],
])('assertProxmoxLinkInput rejects unsafe linkage %#', (input, message) => {
  expect(() => assertProxmoxLinkInput(input, { hostIds: ['H1'] })).toThrow(message);
});

test('auto-static requires only a vlan; gateway and cidr are inferred/ignored', () => {
  const auto = (net) => ({ ...PRESET, net: { bridge: 'vmbr0', ipMode: 'auto-static', cidr: null, gateway: null, vlan: null, ...net } });
  expect(() => assertPresetInput(auto({ vlan: 30 }), { hostIds: ['h1'] })).not.toThrow();
  expect(() => assertPresetInput(auto({ vlan: 30, gateway: '192.168.30.1' }), { hostIds: ['h1'] })).not.toThrow(); // legacy stored gateway tolerated
  expect(() => assertPresetInput(auto({ gateway: '192.168.30.1' }), { hostIds: ['h1'] })).toThrow(/vlan/);
  expect(() => assertPresetInput({ ...PRESET, net: { bridge: 'vmbr0', ipMode: 'yolo' } }, { hostIds: ['h1'] })).toThrow(/ipMode must be dhcp, static, or auto-static/);
});

// S2 (2026-07-29 review): assertPresetInput never checked spec.features,
// spec.dns, spec.node or spec.boxDefaults, and normalizePreset stored them raw —
// contradicting the documented invariant that all provision input is validated
// before reaching the API.
const ctx2 = { hostIds: ['h1'] };

// buildCreateParams composes features as `map(([k]) => `${k}=1`).join(',')`, so a
// crafted KEY becomes PVE syntax. `mount=nfs;cifs,keyctl` as a key composes to
// `features=mount=nfs;cifs,keyctl=1`, enabling mount and keyctl — capabilities the
// UI never offers, on a container the operator believes is plain nesting.
test('assertPresetInput allowlists feature keys', () => {
  for (const key of ['nesting', 'keyctl', 'fuse', 'mknod']) {
    expect(() => assertPresetInput({ ...PRESET, features: { [key]: true } }, ctx2)).not.toThrow();
  }
  expect(() => assertPresetInput({ ...PRESET, features: {} }, ctx2)).not.toThrow();
  expect(() => assertPresetInput({ ...PRESET, features: undefined }, ctx2)).not.toThrow();

  for (const bad of ['mount=nfs;cifs,keyctl', 'nesting=1,mount=nfs', 'nesting ', 'NESTING', 'mount', '', 'a,b']) {
    expect(() => assertPresetInput({ ...PRESET, features: { [bad]: true } }, ctx2)).toThrow(/feature/i);
  }
  expect(() => assertPresetInput({ ...PRESET, features: 'nesting' }, ctx2)).toThrow(/feature/i);
  expect(() => assertPresetInput({ ...PRESET, features: [] }, ctx2)).toThrow(/feature/i);
});

test('assertPresetInput validates dns nameserver and searchdomain', () => {
  expect(() => assertPresetInput({ ...PRESET, dns: { nameserver: '192.168.1.1' } }, ctx2)).not.toThrow();
  // PVE accepts several, space separated.
  expect(() => assertPresetInput({ ...PRESET, dns: { nameserver: '192.168.1.1 1.1.1.1' } }, ctx2)).not.toThrow();
  expect(() => assertPresetInput({ ...PRESET, dns: { searchdomain: 'lan.example.com' } }, ctx2)).not.toThrow();
  expect(() => assertPresetInput({ ...PRESET, dns: { nameserver: null, searchdomain: null } }, ctx2)).not.toThrow();

  expect(() => assertPresetInput({ ...PRESET, dns: { nameserver: 'not-an-ip' } }, ctx2)).toThrow(/nameserver/i);
  expect(() => assertPresetInput({ ...PRESET, dns: { nameserver: '192.168.1.1,evil' } }, ctx2)).toThrow(/nameserver/i);
  expect(() => assertPresetInput({ ...PRESET, dns: { searchdomain: 'bad domain' } }, ctx2)).toThrow(/searchdomain/i);
  expect(() => assertPresetInput({ ...PRESET, dns: { searchdomain: 'a..b' } }, ctx2)).toThrow(/searchdomain/i);
});

test('assertPresetInput validates the optional node', () => {
  expect(() => assertPresetInput({ ...PRESET, node: 'pve1' }, ctx2)).not.toThrow();
  expect(() => assertPresetInput({ ...PRESET, node: null }, ctx2)).not.toThrow();
  expect(() => assertPresetInput({ ...PRESET, node: '' }, ctx2)).not.toThrow();
  expect(() => assertPresetInput({ ...PRESET, node: 'pve 1' }, ctx2)).toThrow(/node/i);
  expect(() => assertPresetInput({ ...PRESET, node: 'pve;reboot' }, ctx2)).toThrow(/node/i);
});

// boxDefaults.user reaches assertBoxSafe at the LINK phase — after the container
// exists. Validating at save time turns a late job failure (which also released a
// NetBox address a live container was using) into an immediate form error.
test('assertPresetInput validates boxDefaults', () => {
  expect(() => assertPresetInput({ ...PRESET, boxDefaults: { user: 'root' } }, ctx2)).not.toThrow();
  expect(() => assertPresetInput({ ...PRESET, boxDefaults: {} }, ctx2)).not.toThrow();
  expect(() => assertPresetInput({ ...PRESET, boxDefaults: undefined }, ctx2)).not.toThrow();
  expect(() => assertPresetInput({ ...PRESET, boxDefaults: { user: 'dev-1', sessionName: 'web', tags: ['Prod'] } }, ctx2)).not.toThrow();

  expect(() => assertPresetInput({ ...PRESET, boxDefaults: { user: 'ro ot' } }, ctx2)).toThrow(/user/i);
  expect(() => assertPresetInput({ ...PRESET, boxDefaults: { user: '-oProxyCommand=x' } }, ctx2)).toThrow(/user/i);
  expect(() => assertPresetInput({ ...PRESET, boxDefaults: { tags: 'Prod' } }, ctx2)).toThrow(/tags/i);
  expect(() => assertPresetInput({ ...PRESET, boxDefaults: { tags: [1] } }, ctx2)).toThrow(/tags/i);
});

test('isDnsLabel accepts a hostname label and rejects underscores, dots, and blanks', () => {
  expect(isDnsLabel('dev-01')).toBe(true);
  expect(isDnsLabel('DEV01')).toBe(true);
  expect(isDnsLabel('dev_01')).toBe(false);
  expect(isDnsLabel('dev.example')).toBe(false);
  expect(isDnsLabel('')).toBe(false);
  expect(isDnsLabel(null)).toBe(false);
});

test('isGuestName accepts the PVE guest-name shape: dots allowed, 63 characters, a letter or digit first', () => {
  expect(isGuestName('web01')).toBe(true);
  expect(isGuestName('web-01.lab')).toBe(true);
  expect(isGuestName('a'.repeat(63))).toBe(true);
  expect(isGuestName('a'.repeat(64))).toBe(false);
  expect(isGuestName('-web')).toBe(false);
  expect(isGuestName('.web')).toBe(false);
  expect(isGuestName('web 01')).toBe(false);
  expect(isGuestName('web_01')).toBe(false);
  expect(isGuestName('web01\n')).toBe(false);
  expect(isGuestName('')).toBe(false);
  expect(isGuestName(undefined)).toBe(false);
  expect(isGuestName(null)).toBe(false);
  expect(isGuestName(42)).toBe(false);
});

// A preset has a kind: a container (the default, and what every preset written
// before VM support is) or a VM cloned from a template.
const VM_PRESET = {
  kind: 'qemu', name: 'ubuntu-vm', hostId: 'h1', node: null, templateVmid: 9000, templateName: 'ubuntu-2604-cloud',
  storage: null, diskGiB: 20, cores: 2, memoryMiB: 2048, net: { bridge: 'vmbr0', vlan: 3, ipMode: 'auto-static' },
};
const okVm = (over) => () => assertPresetInput({ ...VM_PRESET, ...over }, { hostIds: ['h1'] });

test('a VM preset validates its own fields', () => {
  expect(okVm({})).not.toThrow();
  expect(okVm({ storage: 'ceph' })).not.toThrow();
  expect(okVm({ storage: '' })).not.toThrow();      // an empty form field means the template's storage
  expect(okVm({ storage: undefined })).not.toThrow();
  expect(okVm({ templateVmid: 99 })).toThrow(/template vmid must be 100\.\.999999999/);
  expect(okVm({ templateVmid: 1000000000 })).toThrow(/template vmid/);
  expect(okVm({ templateVmid: 9000.5 })).toThrow(/template vmid/);
  expect(okVm({ templateVmid: '9000' })).toThrow(/template vmid/);
  expect(okVm({ templateVmid: undefined })).toThrow(/template vmid/);
  expect(okVm({ templateName: 'bad name;x' })).toThrow(/invalid template name/);
  expect(okVm({ templateName: undefined })).toThrow(/invalid template name/);
  expect(okVm({ templateName: '' })).toThrow(/invalid template name/);
  expect(okVm({ storage: 'a b' })).toThrow(/invalid storage/);
  expect(okVm({ storage: ' ' })).toThrow(/invalid storage/);
  expect(okVm({ storage: 5 })).toThrow(/invalid storage/);
  expect(okVm({ storage: 'a,b' })).toThrow(/invalid storage/);
  expect(okVm({ diskGiB: 0 })).toThrow(/disk/);
  expect(okVm({ cores: 0 })).toThrow(/cores/);
  expect(okVm({ memoryMiB: 8 })).toThrow(/memory/);
  expect(okVm({ name: ' ' })).toThrow(/name/);
  expect(okVm({ hostId: 'nope' })).toThrow(/host/);
  expect(okVm({ net: { bridge: 'vmbr0', ipMode: 'auto-static' } })).toThrow(/auto-static requires a vlan/);
});

test('a VM preset takes ha as a boolean or not at all', () => {
  for (const ha of [true, false, undefined, null]) expect(okVm({ ha })).not.toThrow();
  for (const ha of ['yes', 1, 0, {}]) expect(okVm({ ha })).toThrow('ha must be true or false');
});

test('a container preset cannot be added to HA', () => {
  const okCt = (ha) => () => assertPresetInput({ ...PRESET, ha }, { hostIds: ['h1'] });
  for (const ha of [false, undefined, null]) expect(okCt(ha)).not.toThrow();
  for (const ha of [true, 'yes', 1]) expect(okCt(ha)).toThrow('a container preset cannot be added to HA');
});

test('a VM preset ignores the container settings that are not its own', () => {
  expect(okVm({ swapMiB: 512, unprivileged: true, template: 'local:vztmpl/x.tar.zst' })).not.toThrow();
  expect(okVm({ swapMiB: -1 })).not.toThrow(); // not a VM setting, never read
});

test('a VM preset shares the container rules for net, dns, node and boxDefaults', () => {
  // bridge and vlan are interpolated into a PVE property string, so these rules are the guard.
  expect(okVm({ net: { bridge: 'vmbr0,firewall=0', vlan: 3, ipMode: 'dhcp' } })).toThrow(/bridge/);
  expect(okVm({ net: { bridge: 'vmbr0', vlan: '3', ipMode: 'dhcp' } })).toThrow(/vlan/);
  expect(okVm({ net: { bridge: 'vmbr0', vlan: 5000, ipMode: 'dhcp' } })).toThrow(/vlan/);
  expect(okVm({ net: { bridge: 'vmbr0', vlan: null, ipMode: 'dhcp' } })).not.toThrow();
  expect(okVm({ net: { bridge: 'vmbr0', ipMode: 'yolo' } })).toThrow(/ipMode must be dhcp, static, or auto-static/);
  expect(okVm({ net: { bridge: 'vmbr0', ipMode: 'static', cidr: 'bad', gateway: '192.168.1.1' } })).toThrow(/cidr/);
  expect(okVm({ net: { bridge: 'vmbr0', ipMode: 'static', cidr: '192.168.1.50/24', gateway: 'nope' } })).toThrow(/gateway/);
  expect(okVm({ dns: { nameserver: 'not-an-ip' } })).toThrow(/nameserver/);
  expect(okVm({ dns: { nameserver: '192.168.1.1', searchdomain: 'lan.example.com' } })).not.toThrow();
  expect(okVm({ node: 'pve 1' })).toThrow(/node/);
  expect(okVm({ node: 'pve1' })).not.toThrow();
  expect(okVm({ boxDefaults: { user: '-oProxyCommand=x' } })).toThrow(/user/);
  expect(okVm({ boxDefaults: { tags: 'Prod' } })).toThrow(/tags/);
});

test('a VM preset refuses container-only settings instead of dropping them', () => {
  expect(okVm({ mounts: [{ id: 'mp0', storage: 'local', sizeGiB: 8, path: '/data' }] })).toThrow(/a VM preset cannot have additional disks/);
  expect(okVm({ mounts: 'mp0' })).toThrow(/a VM preset cannot have additional disks/);
  expect(okVm({ features: { nesting: true } })).toThrow(/a VM preset cannot have container features/);
  expect(okVm({ features: 'nesting' })).toThrow(/a VM preset cannot have container features/);
  expect(okVm({ mounts: [], features: {} })).not.toThrow();
  expect(okVm({ mounts: null, features: null })).not.toThrow();
});

test('an unknown kind is refused; no kind is a container preset', () => {
  const ctx = { hostIds: ['h1'] };
  expect(okVm({ kind: 'docker' })).toThrow(/invalid preset kind: "docker"/);
  expect(okVm({ kind: '' })).toThrow(/invalid preset kind: ""/);
  expect(okVm({ kind: 7 })).toThrow(/invalid preset kind: 7/);
  expect(() => assertPresetInput({ ...PRESET, kind: 'docker' }, ctx)).toThrow(/invalid preset kind/);
  expect(() => assertPresetInput({ ...PRESET }, ctx)).not.toThrow();                // no kind
  expect(() => assertPresetInput({ ...PRESET, kind: 'lxc' }, ctx)).not.toThrow();    // what a read hands back
  expect(() => assertPresetInput({ ...PRESET, kind: null }, ctx)).not.toThrow();
});

test('a container preset keeps its own rules whatever the kind field says', () => {
  const ctx = { hostIds: ['h1'] };
  const lxc = { ...PRESET, kind: 'lxc' };
  expect(() => assertPresetInput({ ...lxc, template: 'a b' }, ctx)).toThrow(/invalid template/);
  expect(() => assertPresetInput({ ...lxc, storage: null }, ctx)).toThrow(/invalid storage/);
  expect(() => assertPresetInput({ ...lxc, swapMiB: -1 }, ctx)).toThrow(/swap/);
});
