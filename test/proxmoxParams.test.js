import { test, expect } from 'vitest';
import {
  buildNet0, buildCreateParams, parseNet0, net0Field, describeNet0, buildNet0Readdress, normalizeMac, macOfNet0, cleanGuestName, fingerprintComplete,
  qemuBootDisk, qemuHasCloudInit, qemuCpuType, qemuAgentEnabled, rewriteQemuNet0, buildIpconfig0, parseIpconfig0,
  rewriteIpconfig0, describeQemuNet,
  buildQemuCloneParams, buildQemuConfigParams, agentIpv4ForMac, agentIpv4sForMac, tokenHasRootPrivilege,
} from '../src/server/proxmoxParams.js';

test('buildNet0 dhcp and static (with vlan + override)', () => {
  expect(buildNet0({ bridge: 'vmbr0', ipMode: 'dhcp' })).toBe('name=eth0,bridge=vmbr0,ip=dhcp');
  expect(buildNet0({ bridge: 'vmbr0', vlan: 5, ipMode: 'static', cidr: '192.168.1.50/24', gateway: '192.168.1.1' }))
    .toBe('name=eth0,bridge=vmbr0,tag=5,ip=192.168.1.50/24,gw=192.168.1.1');
  expect(buildNet0({ bridge: 'vmbr0', ipMode: 'static', cidr: '192.168.1.50/24', gateway: '192.168.1.1' }, '192.168.1.99/24'))
    .toContain('ip=192.168.1.99/24');
});

// auto-static presets store no cidr (net.cidr is null); the provision flow
// allocates an address from NetBox and passes it as ipOverride. buildNet0
// must take the same ip/gw branch as static once that override is present.
test('buildNet0 auto-static takes the static ip/gw branch via the allocated ipOverride', () => {
  expect(buildNet0({ bridge: 'vmbr0', vlan: 30, ipMode: 'auto-static', cidr: null, gateway: '192.168.30.1' }, '192.168.30.50/24'))
    .toBe('name=eth0,bridge=vmbr0,tag=30,ip=192.168.30.50/24,gw=192.168.30.1');
});

const PRESET = {
  template: 'local:vztmpl/debian-12-standard_12.7-1_amd64.tar.zst', storage: 'local-lvm',
  diskGiB: 8, cores: 2, memoryMiB: 2048, swapMiB: 512, unprivileged: true,
  features: { nesting: true, keyctl: false }, onboot: false,
  net: { bridge: 'vmbr0', ipMode: 'dhcp' }, dns: { nameserver: '1.1.1.1' },
};

test('buildCreateParams maps a preset to PVE fields', () => {
  const p = buildCreateParams(PRESET, { vmid: 123, hostname: 'dev-01', publicKeys: ['ssh-ed25519 AAA a', 'ssh-ed25519 BBB b'] });
  expect(p).toMatchObject({
    vmid: 123, hostname: 'dev-01',
    ostemplate: 'local:vztmpl/debian-12-standard_12.7-1_amd64.tar.zst',
    rootfs: 'local-lvm:8', cores: 2, memory: 2048, swap: 512,
    unprivileged: 1, onboot: 0, net0: 'name=eth0,bridge=vmbr0,ip=dhcp',
    features: 'nesting=1', nameserver: '1.1.1.1',
  });
  expect(p['ssh-public-keys']).toBe('ssh-ed25519 AAA a\nssh-ed25519 BBB b\n');
  expect(p.password).toBeUndefined();
});

test('buildCreateParams sets password only when provided', () => {
  expect(buildCreateParams(PRESET, { vmid: 1, hostname: 'h', publicKeys: [], password: 'sekret' }).password).toBe('sekret');
  expect(buildCreateParams(PRESET, { vmid: 1, hostname: 'h', publicKeys: [] }).password).toBeUndefined();
});

test('buildCreateParams emits mpN params for additional disk mounts', () => {
  const withMounts = { ...PRESET, mounts: [{ id: 'mp0', storage: 'local-lvm', sizeGiB: 8, path: '/data', backup: true }, { id: 'mp1', storage: 'local', sizeGiB: 4, path: '/extra', backup: false }] };
  const p = buildCreateParams(withMounts, { vmid: 1, hostname: 'h', publicKeys: [] });
  expect(p.mp0).toBe('local-lvm:8,mp=/data,backup=1');
  expect(p.mp1).toBe('local:4,mp=/extra');
  expect(buildCreateParams(PRESET, { vmid: 1, hostname: 'h', publicKeys: [] }).mp0).toBeUndefined();
});

test('auto-static net0 takes both overrides; static keeps its stored gateway', () => {
  const autoNet = { bridge: 'vmbr0', vlan: 3, ipMode: 'auto-static', cidr: null, gateway: null };
  expect(buildNet0(autoNet, '192.168.1.5/24', '192.168.1.1'))
    .toBe('name=eth0,bridge=vmbr0,tag=3,ip=192.168.1.5/24,gw=192.168.1.1');
  const staticNet = { bridge: 'vmbr0', vlan: null, ipMode: 'static', cidr: '192.168.1.50/24', gateway: '192.168.1.1' };
  expect(buildNet0(staticNet, undefined, undefined))
    .toBe('name=eth0,bridge=vmbr0,ip=192.168.1.50/24,gw=192.168.1.1');
});

const LINE = 'name=eth0,bridge=vmbr0,firewall=1,gw=192.168.20.1,hwaddr=BC:24:11:AA:BB:CC,ip=192.168.20.5/24,ip6=fd00::5/64,gw6=fd00::1,tag=20,type=veth';

test('parseNet0 keeps every pair in order and rejects what PVE never writes', () => {
  expect(parseNet0(LINE).map(([k]) => k)).toEqual(['name', 'bridge', 'firewall', 'gw', 'hwaddr', 'ip', 'ip6', 'gw6', 'tag', 'type']);
  expect(net0Field(parseNet0(LINE), 'hwaddr')).toBe('BC:24:11:AA:BB:CC');
  expect(net0Field(parseNet0(LINE), 'rate')).toBeNull();
  expect(() => parseNet0('')).toThrow(/empty/);
  expect(() => parseNet0('name=eth0,garbage')).toThrow(/unparseable/);
});

test('buildNet0Readdress rewrites only tag/ip/gw, in place, keeping hwaddr and IPv6 verbatim', () => {
  expect(buildNet0Readdress(parseNet0(LINE), { vlan: 30, ip: '192.168.30.7/24', gateway: '192.168.30.1' }))
    .toBe('name=eth0,bridge=vmbr0,firewall=1,gw=192.168.30.1,hwaddr=BC:24:11:AA:BB:CC,ip=192.168.30.7/24,ip6=fd00::5/64,gw6=fd00::1,tag=30,type=veth');
});

test('buildNet0Readdress appends the managed keys an untagged dhcp interface lacks', () => {
  const pairs = parseNet0('name=eth0,bridge=vmbr0,hwaddr=BC:24:11:00:00:01,ip=dhcp,type=veth');
  expect(buildNet0Readdress(pairs, { vlan: 30, ip: '192.168.30.7/24', gateway: '192.168.30.1' }))
    .toBe('name=eth0,bridge=vmbr0,hwaddr=BC:24:11:00:00:01,ip=192.168.30.7/24,type=veth,tag=30,gw=192.168.30.1');
});

test('describeNet0 reads the IPv4 view and nulls dhcp/absent fields', () => {
  expect(describeNet0(parseNet0(LINE))).toEqual({ bridge: 'vmbr0', vlan: 20, ip: '192.168.20.5/24', gateway: '192.168.20.1' });
  expect(describeNet0(parseNet0('name=eth0,bridge=vmbr0,ip=dhcp'))).toEqual({ bridge: 'vmbr0', vlan: null, ip: null, gateway: null });
  expect(describeNet0(parseNet0('name=eth0,bridge=vmbr1,ip=manual,tag=abc,gw=nope'))).toEqual({ bridge: 'vmbr1', vlan: null, ip: null, gateway: null });
});

test('macOfNet0 reads an LXC hwaddr and normalizes its case', () => {
  expect(macOfNet0('lxc', 'name=eth0,bridge=vmbr0,hwaddr=bc:24:11:aa:bb:cc,ip=dhcp')).toBe('BC:24:11:AA:BB:CC');
});

test('macOfNet0 reads a QEMU MAC from the leading NIC-model key, whatever the model', () => {
  for (const model of ['virtio', 'e1000', 'vmxnet3', 'some-future-nic']) {
    expect(macOfNet0('qemu', `${model}=BC:24:11:00:00:01,bridge=vmbr0,firewall=1`)).toBe('BC:24:11:00:00:01');
  }
});

test('macOfNet0 returns null for anything absent or malformed — it never throws', () => {
  expect(macOfNet0('lxc', 'name=eth0,bridge=vmbr0,ip=dhcp')).toBeNull();
  expect(macOfNet0('lxc', '')).toBeNull();
  expect(macOfNet0('lxc', undefined)).toBeNull();
  expect(macOfNet0('lxc', 'garbage')).toBeNull();
  expect(macOfNet0('lxc', 'name=eth0,hwaddr=BC:24:11:AA:BB')).toBeNull();
  expect(macOfNet0('lxc', 'name=eth0,hwaddr=BC:24:11:AA:BB:CC;touch x')).toBeNull();
  expect(macOfNet0('qemu', 'bridge=vmbr0,virtio=BC:24:11:00:00:01')).toBeNull(); // the model key must lead
  expect(macOfNet0('qemu', 'virtio=not-a-mac,bridge=vmbr0')).toBeNull();
  expect(macOfNet0('other', 'hwaddr=BC:24:11:AA:BB:CC')).toBeNull();
});

test('normalizeMac accepts only a six-octet colon MAC', () => {
  expect(normalizeMac(' bc:24:11:aa:bb:cc ')).toBe('BC:24:11:AA:BB:CC');
  expect(normalizeMac('BC-24-11-AA-BB-CC')).toBeNull();
  expect(normalizeMac(42)).toBeNull();
});

test('cleanGuestName allowlists the PVE guest-name shape', () => {
  expect(cleanGuestName('web01')).toBe('web01');
  expect(cleanGuestName('web-01.lab')).toBe('web-01.lab');
  expect(cleanGuestName('web 01')).toBeNull();
  expect(cleanGuestName('-web')).toBeNull();
  expect(cleanGuestName('a'.repeat(64))).toBeNull();
  expect(cleanGuestName(undefined)).toBeNull();
});

test('fingerprintComplete requires both halves, already canonical', () => {
  expect(fingerprintComplete({ name: 'web01', mac: 'BC:24:11:AA:BB:CC' })).toBe(true);
  expect(fingerprintComplete({ name: 'web01', mac: 'bc:24:11:aa:bb:cc' })).toBe(false); // not normalized
  expect(fingerprintComplete({ name: 'web01' })).toBe(false);
  expect(fingerprintComplete({ mac: 'BC:24:11:AA:BB:CC' })).toBe(false);
  expect(fingerprintComplete({ name: 'web 01', mac: 'BC:24:11:AA:BB:CC' })).toBe(false);
  expect(fingerprintComplete(null)).toBe(false);
  expect(fingerprintComplete('web01')).toBe(false);
});

// --- QEMU guests: cloning a template and configuring the clone ---

const TPL = { boot: 'order=ide2;scsi0;net0', ide2: 'ceph:vm-9000-cloudinit,media=cdrom',
  scsi0: 'ceph:base-9000-disk-0,discard=on,size=3584M', net0: 'virtio=BC:24:11:AA:BB:CC,bridge=vmbr0,firewall=1',
  cpu: 'cputype=host,flags=+aes', agent: 'enabled=1,fstrim_cloned_disks=1' };

test('qemuBootDisk skips the cloud-init drive, CD-ROMs and NICs, and converts the size', () => {
  expect(qemuBootDisk(TPL)).toEqual({ key: 'scsi0', storage: 'ceph', sizeGiB: 3.5 });
  expect(qemuBootDisk({ bootdisk: 'virtio0', virtio0: 'local-lvm:vm-1-disk-0,size=1T' })).toEqual({ key: 'virtio0', storage: 'local-lvm', sizeGiB: 1024 });
  expect(qemuBootDisk({ boot: 'order=ide2', ide2: 'ISOs:iso/x.iso,media=cdrom' })).toBeNull();
  expect(qemuBootDisk({ boot: 'order=scsi0', scsi0: 'ceph:vm-1-disk-0' })).toBeNull(); // no size
});

test('qemuBootDisk reads a clone, whose cloud-init drive carries a size, and the legacy boot forms', () => {
  const clone = { boot: 'order=ide2;scsi0', ide2: 'ceph:vm-131-cloudinit,media=cdrom,size=4M', scsi0: 'ceph:vm-131-disk-0,size=3584M' };
  expect(qemuBootDisk(clone)).toEqual({ key: 'scsi0', storage: 'ceph', sizeGiB: 3.5 });
  // `boot: cdn` is the legacy form with no order= list: `bootdisk` names the disk.
  expect(qemuBootDisk({ boot: 'cdn', bootdisk: 'sata1', sata1: 'ceph:vm-1-disk-0,size=8G' })).toEqual({ key: 'sata1', storage: 'ceph', sizeGiB: 8 });
  // an order= list wins over a stale bootdisk
  expect(qemuBootDisk({ boot: 'order=scsi1', bootdisk: 'scsi0', scsi0: 'a:v,size=1G', scsi1: 'b:v,size=2G' })).toEqual({ key: 'scsi1', storage: 'b', sizeGiB: 2 });
  expect(qemuBootDisk({ scsi0: 'ceph:vm-1-disk-0,size=8G' })).toBeNull(); // nothing says which disk boots
});

test('qemuBootDisk units: K M G T and decimals; anything else is not a size', () => {
  const at = (size) => qemuBootDisk({ boot: 'order=scsi0', scsi0: `ceph:vm-1-disk-0,size=${size}` });
  expect(at('1048576K')?.sizeGiB).toBe(1);
  expect(at('512M')?.sizeGiB).toBe(0.5);
  expect(at('1.5G')?.sizeGiB).toBe(1.5);
  expect(at('2T')?.sizeGiB).toBe(2048);
  for (const bad of ['', '12', '12g', '12GB', '-1G', '0G', 'G', '1e3G', '1G;touch x']) expect(at(bad)).toBeNull();
});

test('qemuBootDisk fails closed: the first real boot disk is the one, and it must be readable', () => {
  // a second disk's size is never borrowed for an unreadable first one
  expect(qemuBootDisk({ boot: 'order=scsi0;scsi1', scsi0: 'ceph:vm-1-disk-0', scsi1: 'ceph:vm-1-disk-1,size=8G' })).toBeNull();
  expect(qemuBootDisk({ boot: 'order=scsi0', scsi0: '/dev/sdb,size=8G' })).toBeNull(); // no storage
  expect(qemuBootDisk({ boot: 'order=scsi0', scsi0: 'bad storage:vm-1-disk-0,size=8G' })).toBeNull();
  expect(qemuBootDisk({ boot: 'order=scsi0', scsi0: 42 })).toBeNull();
  expect(qemuBootDisk({ boot: 'order=efidisk0;tpmstate0;net0;;', efidisk0: 'ceph:vm-1-disk-1,size=4M' })).toBeNull(); // not data-disk keys
  expect(qemuBootDisk({ boot: 'order=__proto__;constructor' })).toBeNull();
  for (const c of [null, undefined, 'x', 7, [], {}]) expect(qemuBootDisk(c)).toBeNull();
});

test('template facts read from config', () => {
  expect(qemuHasCloudInit(TPL)).toBe(true);
  expect(qemuHasCloudInit({ scsi0: 'ceph:vm-1-disk-0,size=8G' })).toBe(false);
  expect(qemuCpuType(TPL)).toBe('host');
  expect(qemuCpuType({ cpu: 'x86-64-v2-AES' })).toBe('x86-64-v2-AES');
  expect(qemuCpuType({})).toBeNull();
  expect(qemuAgentEnabled(TPL)).toBe(true);
  expect(qemuAgentEnabled({ agent: '0' })).toBe(false);
});

test('qemuHasCloudInit sees a clone drive (with size=) on any disk key, and only on a drive key', () => {
  expect(qemuHasCloudInit({ ide0: 'ceph:vm-131-cloudinit,media=cdrom,size=4M' })).toBe(true);
  expect(qemuHasCloudInit({ sata3: 'local-lvm:vm-131-cloudinit' })).toBe(true);
  expect(qemuHasCloudInit({ description: 'cloudinit notes', name: 'cloudinit' })).toBe(false);
  expect(qemuHasCloudInit({ ide2: 'ISOs:iso/x.iso,media=cdrom,note=cloudinit' })).toBe(false); // the volume part only
  expect(qemuHasCloudInit({ ide2: 7 })).toBe(false);
  for (const c of [null, undefined, 'x', 7, []]) expect(qemuHasCloudInit(c)).toBe(false);
});

test('a cloud-init drive is PVE\'s own volume name, not any name that mentions cloudinit', () => {
  for (const drive of ['ceph:vm-9000-cloudinit,media=cdrom', 'ceph:vm-131-cloudinit,media=cdrom,size=4M',
    'local-lvm:vm-9000-cloudinit', 'local:9000/vm-9000-cloudinit.qcow2,media=cdrom']) {
    expect(qemuHasCloudInit({ ide2: drive }), drive).toBe(true);
  }
  for (const drive of ['ISOs:iso/my-cloudinit-tools.iso,media=cdrom', 'ceph:vm-9000-disk-cloudinit-backup,size=8G',
    'ceph:vm-9000-cloudinit-old', 'ceph:vm-9000-cloudinit.iso', 'ceph:base-9000-cloudinit', 'ceph:cloudinit', 'vm-9000-cloudinit']) {
    expect(qemuHasCloudInit({ ide2: drive }), drive).toBe(false);
  }
  // a disk that only mentions cloudinit is a real disk, and the boot disk
  expect(qemuBootDisk({ boot: 'order=scsi0', scsi0: 'ceph:vm-9-cloudinit-data,size=8G' })).toEqual({ key: 'scsi0', storage: 'ceph', sizeGiB: 8 });
  // while the real drive is still skipped, in either spelling of its volume
  expect(qemuBootDisk({ boot: 'order=ide2;scsi0', ide2: 'local:9000/vm-9000-cloudinit.qcow2,size=4M', scsi0: 'ceph:vm-9-disk-0,size=8G' }))
    .toEqual({ key: 'scsi0', storage: 'ceph', sizeGiB: 8 });
});

test('qemuCpuType takes the leading model token and allowlists it', () => {
  expect(qemuCpuType({ cpu: 'host,flags=+aes' })).toBe('host');
  expect(qemuCpuType({ cpu: 'cputype=x86-64-v3' })).toBe('x86-64-v3');
  expect(qemuCpuType({ cpu: 'flags=+aes' })).toBeNull(); // no model leads
  expect(qemuCpuType({ cpu: 'cputype=' })).toBeNull();
  expect(qemuCpuType({ cpu: 'host;touch x' })).toBeNull();
  expect(qemuCpuType({ cpu: 'a'.repeat(65) })).toBeNull();
  expect(qemuCpuType({ cpu: 'a'.repeat(64) })).toBe('a'.repeat(64));
  expect(qemuCpuType({ cpu: 5 })).toBeNull();
  expect(qemuCpuType(null)).toBeNull();
});

test('qemuAgentEnabled reads the three spellings PVE writes, and nothing else', () => {
  for (const on of ['1', '1,fstrim_cloned_disks=1', 'enabled=1', 'fstrim_cloned_disks=1,enabled=1', 1]) {
    expect(qemuAgentEnabled({ agent: on })).toBe(true);
  }
  for (const off of ['0', 'enabled=0', 'enabled=10', '10', '', 'fstrim_cloned_disks=1', 0, null, undefined, {}]) {
    expect(qemuAgentEnabled({ agent: off })).toBe(false);
  }
  expect(qemuAgentEnabled({})).toBe(false);
  expect(qemuAgentEnabled(null)).toBe(false);
});

test('rewriteQemuNet0 changes only bridge and tag', () => {
  const p = (s) => parseNet0(s);
  expect(rewriteQemuNet0(p('virtio=BC:24:11:AA:BB:CC,bridge=vmbr0,firewall=1'), { bridge: 'vmbr1', vlan: 3 }))
    .toBe('virtio=BC:24:11:AA:BB:CC,bridge=vmbr1,firewall=1,tag=3');
  expect(rewriteQemuNet0(p('virtio=BC:24:11:AA:BB:CC,bridge=vmbr0,tag=7,mtu=1400'), { bridge: 'vmbr0', vlan: 3 }))
    .toBe('virtio=BC:24:11:AA:BB:CC,bridge=vmbr0,tag=3,mtu=1400');
  expect(rewriteQemuNet0(p('virtio=BC:24:11:AA:BB:CC,bridge=vmbr0,tag=7'), { bridge: 'vmbr0', vlan: null }))
    .toBe('virtio=BC:24:11:AA:BB:CC,bridge=vmbr0');
});

test('rewriteQemuNet0 keeps the NIC model and MAC first, appends what is absent, never doubles a key', () => {
  const p = (s) => parseNet0(s);
  expect(rewriteQemuNet0(p('e1000=BC:24:11:AA:BB:CC'), { bridge: 'vmbr2', vlan: 5 })).toBe('e1000=BC:24:11:AA:BB:CC,bridge=vmbr2,tag=5');
  expect(rewriteQemuNet0(p('e1000=BC:24:11:AA:BB:CC'), { bridge: 'vmbr2' })).toBe('e1000=BC:24:11:AA:BB:CC,bridge=vmbr2');
  expect(rewriteQemuNet0(p('virtio=BC:24:11:AA:BB:CC,bridge=vmbr0,tag=7,tag=9,bridge=vmbr5'), { bridge: 'vmbr1', vlan: 3 }))
    .toBe('virtio=BC:24:11:AA:BB:CC,bridge=vmbr1,tag=3');
  const pairs = p('virtio=BC:24:11:AA:BB:CC,bridge=vmbr0,tag=7');
  rewriteQemuNet0(pairs, { bridge: 'vmbr1', vlan: 3 });
  expect(pairs).toEqual([['virtio', 'BC:24:11:AA:BB:CC'], ['bridge', 'vmbr0'], ['tag', '7']]); // input untouched
});

test('ipconfig0 builds and parses', () => {
  expect(buildIpconfig0({ ipMode: 'dhcp' })).toBe('ip=dhcp');
  expect(buildIpconfig0({ ipMode: 'auto-static', ip: '192.168.1.50/24', gateway: '192.168.1.1' })).toBe('ip=192.168.1.50/24,gw=192.168.1.1');
  expect(() => buildIpconfig0({ ipMode: 'static', ip: '192.168.1.50,gw=x' })).toThrow();
  expect(parseIpconfig0('ip=192.168.1.50/24,gw=192.168.1.1,ip6=auto')).toEqual({ dhcp: false, ip: '192.168.1.50/24', gateway: '192.168.1.1' });
  expect(parseIpconfig0('ip=dhcp')).toEqual({ dhcp: true, ip: null, gateway: null });
  expect(parseIpconfig0('garbage')).toEqual({ dhcp: false, ip: null, gateway: null });
});

test('buildIpconfig0 refuses what it would have to guess at', () => {
  expect(buildIpconfig0({ ipMode: 'dhcp', ip: 'junk', gateway: 'junk' })).toBe('ip=dhcp'); // dhcp reads neither
  expect(buildIpconfig0({ ipMode: 'static', ip: '192.168.1.50/24' })).toBe('ip=192.168.1.50/24');
  expect(buildIpconfig0({ ipMode: 'static', ip: '192.168.1.50/24', gateway: '' })).toBe('ip=192.168.1.50/24');
  expect(() => buildIpconfig0({ ipMode: 'static' })).toThrow(/CIDR/);
  expect(() => buildIpconfig0({ ipMode: 'static', ip: '192.168.1.50' })).toThrow(/CIDR/);
  expect(() => buildIpconfig0({ ipMode: 'auto-static', ip: '192.168.1.50/33' })).toThrow(/CIDR/);
  expect(() => buildIpconfig0({ ipMode: 'static', ip: '192.168.1.50/24', gateway: '192.168.1.1,ip=dhcp' })).toThrow(/gateway/);
  expect(() => buildIpconfig0({ ipMode: 'static', ip: '192.168.1.50/24', gateway: '192.168.1.0/24' })).toThrow(/gateway/);
  expect(() => buildIpconfig0({ ipMode: 'bogus', ip: '192.168.1.50/24' })).toThrow(/ipMode/);
  expect(() => buildIpconfig0({})).toThrow(/ipMode/);
});

test('parseIpconfig0 never throws and allowlists both addresses', () => {
  expect(parseIpconfig0('ip=manual')).toEqual({ dhcp: false, ip: null, gateway: null });
  expect(parseIpconfig0('ip=999.1.1.1/24,gw=192.168.1.1')).toEqual({ dhcp: false, ip: null, gateway: '192.168.1.1' });
  expect(parseIpconfig0('ip=192.168.1.5/24,gw=192.168.1.1;x')).toEqual({ dhcp: false, ip: '192.168.1.5/24', gateway: null });
  expect(parseIpconfig0('ip=dhcp,ip=192.168.1.5/24')).toEqual({ dhcp: true, ip: null, gateway: null }); // the first ip= wins
  expect(parseIpconfig0('=x,ip6=auto,,')).toEqual({ dhcp: false, ip: null, gateway: null });
  for (const v of [undefined, null, '', 7, {}, ['ip=dhcp']]) expect(parseIpconfig0(v)).toEqual({ dhcp: false, ip: null, gateway: null });
});

test('clone params: full clone, target only when it differs, storage only when set', () => {
  const preset = { node: 'pve-b', storage: null };
  expect(buildQemuCloneParams(preset, { vmid: 131, hostname: 'dev-01', templateNode: 'pve-a' }))
    .toEqual({ newid: 131, name: 'dev-01', full: 1, target: 'pve-b' });
  expect(buildQemuCloneParams({ node: null, storage: 'ceph' }, { vmid: 131, hostname: 'dev-01', templateNode: 'pve-a' }))
    .toEqual({ newid: 131, name: 'dev-01', full: 1, storage: 'ceph' });
});

test('clone params: the template node itself is no target, and both options can combine', () => {
  expect(buildQemuCloneParams({ node: 'pve-a', storage: '' }, { vmid: 131, hostname: 'dev-01', templateNode: 'pve-a' }))
    .toEqual({ newid: 131, name: 'dev-01', full: 1 });
  expect(buildQemuCloneParams({}, { vmid: 131, hostname: 'dev-01', templateNode: 'pve-a' }))
    .toEqual({ newid: 131, name: 'dev-01', full: 1 });
  expect(buildQemuCloneParams({ node: 'pve-b', storage: 'ceph' }, { vmid: 7, hostname: 'x', templateNode: 'pve-a' }))
    .toEqual({ newid: 7, name: 'x', full: 1, target: 'pve-b', storage: 'ceph' });
});

const VM_PRESET = { cores: 2, memoryMiB: 2048, onboot: true, net: { bridge: 'vmbr0', vlan: 3, ipMode: 'auto-static' },
  dns: { nameserver: '192.168.1.1', searchdomain: null }, boxDefaults: { user: 'root' } };
const CLONE_NET0 = 'virtio=BC:24:11:AA:BB:CC,bridge=vmbr9';

test('config params carry cloud-init and never upgrade on first boot', () => {
  const preset = { cores: 2, memoryMiB: 2048, onboot: true, net: { bridge: 'vmbr0', vlan: 3, ipMode: 'auto-static' },
    dns: { nameserver: '192.168.1.1', searchdomain: null }, boxDefaults: { user: 'root' } };
  const out = buildQemuConfigParams(preset, { net0: 'virtio=BC:24:11:AA:BB:CC,bridge=vmbr9', ip: '192.168.1.50/24',
    gateway: '192.168.1.1', publicKeys: ['ssh-ed25519 AAA you@example.com'], password: null });
  expect(out).toEqual({ cores: 2, memory: 2048, onboot: 1, net0: 'virtio=BC:24:11:AA:BB:CC,bridge=vmbr0,tag=3',
    ipconfig0: 'ip=192.168.1.50/24,gw=192.168.1.1', ciuser: 'root', ciupgrade: 0,
    sshkeys: 'ssh-ed25519%20AAA%20you%40example.com', nameserver: '192.168.1.1' });
});

test('config params: optional fields appear only when set, and keys are one encoded newline-joined value', () => {
  const out = buildQemuConfigParams({ ...VM_PRESET, onboot: false, dns: { nameserver: '192.168.1.1 192.168.1.2', searchdomain: 'lab.example.com' },
    boxDefaults: { user: 'dev' } }, { net0: CLONE_NET0, ip: '192.168.1.50/24', gateway: '192.168.1.1',
    publicKeys: ['ssh-ed25519 AAA a@example.com', 'ssh-rsa BBB b@example.com'], password: 's3cret pw' });
  expect(out).toMatchObject({ onboot: 0, ciuser: 'dev', cipassword: 's3cret pw', searchdomain: 'lab.example.com',
    nameserver: '192.168.1.1 192.168.1.2' });
  expect(decodeURIComponent(out.sshkeys)).toBe('ssh-ed25519 AAA a@example.com\nssh-rsa BBB b@example.com');
  expect(out.sshkeys).toBe('ssh-ed25519%20AAA%20a%40example.com%0Assh-rsa%20BBB%20b%40example.com');

  const bare = buildQemuConfigParams({ ...VM_PRESET, dns: undefined, boxDefaults: undefined }, { net0: CLONE_NET0, ip: '192.168.1.50/24', publicKeys: [] });
  expect(Object.keys(bare).sort()).toEqual(['ciupgrade', 'ciuser', 'cores', 'ipconfig0', 'memory', 'net0', 'onboot']);
  expect(bare.ciuser).toBe('root'); // as containers: a preset with no user logs in as root
  expect(bare.ipconfig0).toBe('ip=192.168.1.50/24');
});

test('config params: dhcp, and static falling back to the preset address as buildNet0 does', () => {
  const dhcp = buildQemuConfigParams({ ...VM_PRESET, net: { bridge: 'vmbr0', vlan: null, ipMode: 'dhcp' } },
    { net0: CLONE_NET0, ip: '192.168.1.50/24', gateway: '192.168.1.1' });
  expect(dhcp.ipconfig0).toBe('ip=dhcp');
  expect(dhcp.net0).toBe('virtio=BC:24:11:AA:BB:CC,bridge=vmbr0');

  const stat = { ...VM_PRESET, net: { bridge: 'vmbr0', vlan: 3, ipMode: 'static', cidr: '192.168.1.60/24', gateway: '192.168.1.1' } };
  expect(buildQemuConfigParams(stat, { net0: CLONE_NET0 }).ipconfig0).toBe('ip=192.168.1.60/24,gw=192.168.1.1');
  expect(buildQemuConfigParams(stat, { net0: CLONE_NET0, ip: '192.168.1.61/24', gateway: '192.168.1.2' }).ipconfig0)
    .toBe('ip=192.168.1.61/24,gw=192.168.1.2');
});

test('config params refuse what they cannot place: no address for a static VM, an unreadable net0', () => {
  expect(() => buildQemuConfigParams(VM_PRESET, { net0: CLONE_NET0 })).toThrow(/CIDR/); // auto-static with no allocation
  expect(() => buildQemuConfigParams(VM_PRESET, { net0: '', ip: '192.168.1.50/24' })).toThrow(/net0/);
  expect(() => buildQemuConfigParams(VM_PRESET, { net0: 'garbage', ip: '192.168.1.50/24' })).toThrow(/net0/);
});

test('agentIpv4ForMac takes the first usable IPv4 of the matching NIC', () => {
  const data = { result: [
    { name: 'lo', 'hardware-address': '00:00:00:00:00:00', 'ip-addresses': [{ 'ip-address': '127.0.0.1', 'ip-address-type': 'ipv4' }] },
    { name: 'ens19', 'hardware-address': 'bc:24:11:00:00:01', 'ip-addresses': [{ 'ip-address': '192.168.9.9', 'ip-address-type': 'ipv4' }] },
    { name: 'ens18', 'hardware-address': 'bc:24:11:aa:bb:cc', 'ip-addresses': [
      { 'ip-address': 'fe80::1', 'ip-address-type': 'ipv6' }, { 'ip-address': '169.254.3.4', 'ip-address-type': 'ipv4' },
      { 'ip-address': '192.168.1.77', 'ip-address-type': 'ipv4' }] }] };
  expect(agentIpv4ForMac(data, 'BC:24:11:AA:BB:CC')).toBe('192.168.1.77');
  expect(agentIpv4ForMac(data, 'BC:24:11:FF:FF:FF')).toBeNull();
  expect(agentIpv4ForMac({ result: [{ 'hardware-address': 'bc:24:11:aa:bb:cc', 'ip-addresses': [{ 'ip-address': '1.2.3.4; rm', 'ip-address-type': 'ipv4' }] }] }, 'BC:24:11:AA:BB:CC')).toBeNull();
  expect(agentIpv4ForMac(null, 'BC:24:11:AA:BB:CC')).toBeNull();
});

test('agentIpv4ForMac compares MACs normalized, skips every usable-looking dud, and ignores wrong shapes', () => {
  const nic = (mac, ...addrs) => ({ 'hardware-address': mac, 'ip-addresses': addrs.map(([a, t]) => ({ 'ip-address': a, 'ip-address-type': t })) });
  // upper-case and lower-case agree; a second NIC with the same MAC is searched too
  expect(agentIpv4ForMac({ result: [nic('BC:24:11:AA:BB:CC', ['127.0.0.2', 'ipv4']), nic('bc:24:11:aa:bb:cc', ['10.0.0.8', 'ipv4'])] }, 'bc:24:11:aa:bb:cc')).toBe('10.0.0.8');
  // only loopback, link-local, unspecified and IPv6 are on the NIC: nothing usable
  expect(agentIpv4ForMac({ result: [nic('bc:24:11:aa:bb:cc', ['127.0.0.1', 'ipv4'], ['169.254.1.1', 'ipv4'], ['0.0.0.0', 'ipv4'], ['192.168.1.5', 'ipv6'])] }, 'BC:24:11:AA:BB:CC')).toBeNull();
  // a type that says ipv6 is not an IPv4 whatever the string looks like; an ipv4 that is not dotted-quad is dropped
  expect(agentIpv4ForMac({ result: [nic('bc:24:11:aa:bb:cc', ['192.168.1.5', 'ipv6'], ['::1', 'ipv4'], ['192.168.1.6', 'ipv4'])] }, 'BC:24:11:AA:BB:CC')).toBe('192.168.1.6');
  // a mac that is not one matches nothing, not even a NIC with no hardware address
  expect(agentIpv4ForMac({ result: [{ 'ip-addresses': [{ 'ip-address': '10.0.0.8', 'ip-address-type': 'ipv4' }] }] }, 'not-a-mac')).toBeNull();
  expect(agentIpv4ForMac({ result: [{ 'ip-addresses': [{ 'ip-address': '10.0.0.8', 'ip-address-type': 'ipv4' }] }] }, undefined)).toBeNull();
  // junk at any depth is skipped
  const junk = { result: [null, 7, 'x', [], { 'hardware-address': 'bc:24:11:aa:bb:cc', 'ip-addresses': 'x' },
    { 'hardware-address': 'bc:24:11:aa:bb:cc', 'ip-addresses': [null, 5, { 'ip-address': 9, 'ip-address-type': 'ipv4' }, { 'ip-address': '10.0.0.9', 'ip-address-type': 'ipv4' }] }] };
  expect(agentIpv4ForMac(junk, 'BC:24:11:AA:BB:CC')).toBe('10.0.0.9');
  for (const d of [undefined, 'x', 7, [], {}, { result: null }, { result: 'x' }, { result: {} }]) expect(agentIpv4ForMac(d, 'BC:24:11:AA:BB:CC')).toBeNull();
});

test('agentIpv4sForMac lists every usable IPv4 of the matching NIC, filtered as agentIpv4ForMac filters, first answer first', () => {
  const nic = (mac, ...addrs) => ({ 'hardware-address': mac, 'ip-addresses': addrs.map(([a, t]) => ({ 'ip-address': a, 'ip-address-type': t })) });
  const data = { result: [
    nic('00:00:00:00:00:00', ['127.0.0.1', 'ipv4']),
    nic('bc:24:11:aa:bb:cc', ['192.168.1.10', 'ipv4'], ['fe80::1', 'ipv6'], ['169.254.3.4', 'ipv4'], ['192.168.30.7', 'ipv4'], ['1.2.3.4; rm', 'ipv4'], ['0.0.0.0', 'ipv4']),
    nic('BC:24:11:AA:BB:CC', ['10.0.0.8', 'ipv4']), // a second NIC with the same MAC is searched too, as agentIpv4ForMac searches it
    nic('bc:24:11:00:00:01', ['192.168.9.9', 'ipv4']),
  ] };
  expect(agentIpv4sForMac(data, 'BC:24:11:AA:BB:CC')).toEqual(['192.168.1.10', '192.168.30.7', '10.0.0.8']);
  expect(agentIpv4sForMac(data, 'bc:24:11:aa:bb:cc')[0]).toBe(agentIpv4ForMac(data, 'BC:24:11:AA:BB:CC'));
  expect(agentIpv4sForMac(data, 'BC:24:11:FF:FF:FF')).toEqual([]);
  expect(agentIpv4sForMac(data, 'not-a-mac')).toEqual([]);
});

test('agentIpv4sForMac answers at most 16 addresses, and [] for a malformed answer', () => {
  const many = Array.from({ length: 20 }, (_, i) => ({ 'ip-address': `10.0.1.${i + 1}`, 'ip-address-type': 'ipv4' }));
  const twenty = { result: [{ 'hardware-address': 'bc:24:11:aa:bb:cc', 'ip-addresses': many }] };
  expect(agentIpv4sForMac(twenty, 'BC:24:11:AA:BB:CC')).toEqual(Array.from({ length: 16 }, (_, i) => `10.0.1.${i + 1}`));
  // the cap holds across two NICs with the same MAC
  const split = { result: [{ 'hardware-address': 'bc:24:11:aa:bb:cc', 'ip-addresses': many.slice(0, 10) }, { 'hardware-address': 'bc:24:11:aa:bb:cc', 'ip-addresses': many.slice(10) }] };
  expect(agentIpv4sForMac(split, 'BC:24:11:AA:BB:CC')).toHaveLength(16);
  const junk = [undefined, null, 'x', 7, [], {}, { result: null }, { result: 'x' }, { result: {} },
    { result: [null, 7, 'x', [], { 'hardware-address': 'bc:24:11:aa:bb:cc', 'ip-addresses': 'x' }, { 'hardware-address': 'bc:24:11:aa:bb:cc', 'ip-addresses': [null, 5, { 'ip-address': 9, 'ip-address-type': 'ipv4' }] }] }];
  for (const d of junk) expect(agentIpv4sForMac(d, 'BC:24:11:AA:BB:CC')).toEqual([]);
});

test('rewriteIpconfig0 replaces only ip and gw, keeps every other key in place, and never doubles a key', () => {
  const to = { ip: '192.168.30.7/24', gateway: '192.168.30.1' };
  expect(rewriteIpconfig0('ip=192.168.1.10/24,gw=192.168.1.1', to)).toBe('ip=192.168.30.7/24,gw=192.168.30.1');
  expect(rewriteIpconfig0('ip=dhcp', to)).toBe('ip=192.168.30.7/24,gw=192.168.30.1');
  expect(rewriteIpconfig0(undefined, to)).toBe('ip=192.168.30.7/24,gw=192.168.30.1');
  expect(rewriteIpconfig0('', to)).toBe('ip=192.168.30.7/24,gw=192.168.30.1');
  expect(rewriteIpconfig0('ip6=auto,ip=dhcp', to)).toBe('ip6=auto,ip=192.168.30.7/24,gw=192.168.30.1');
  expect(rewriteIpconfig0('gw=192.168.1.1,ip=192.168.1.10/24,ip6=2001:db8::5/64,gw6=2001:db8::1', to))
    .toBe('ip=192.168.30.7/24,gw=192.168.30.1,ip6=2001:db8::5/64,gw6=2001:db8::1');
  expect(rewriteIpconfig0('ip=192.168.1.10/24,ip=192.168.1.11/24,gw=192.168.1.1,gw=192.168.1.2', to)).toBe('ip=192.168.30.7/24,gw=192.168.30.1');
  expect(rewriteIpconfig0('ip6=auto', to)).toBe('ip=192.168.30.7/24,gw=192.168.30.1,ip6=auto');
});

test('rewriteIpconfig0 throws on an address or gateway it would have to guess at', () => {
  expect(() => rewriteIpconfig0('ip=dhcp', { ip: '192.168.30.7', gateway: '192.168.30.1' })).toThrow(/CIDR/);
  expect(() => rewriteIpconfig0('ip=dhcp', { ip: '192.168.30.7/24', gateway: 'gw,ip6=auto' })).toThrow(/gateway/);
  expect(() => rewriteIpconfig0('ip=dhcp', { ip: '192.168.30.7/24' })).toThrow(/gateway/);
});

test('describeQemuNet reads name, bridge, tag and the static IPv4 of ipconfig0; dhcp and a missing ipconfig0 read as null', () => {
  const net0 = 'virtio=BC:24:11:AA:BB:CC,bridge=vmbr0,tag=10';
  expect(describeQemuNet({ name: 'vm-01', net0, ipconfig0: 'ip=192.168.1.10/24,gw=192.168.1.1' }))
    .toEqual({ hostname: 'vm-01', bridge: 'vmbr0', vlan: 10, ip: '192.168.1.10/24', gateway: '192.168.1.1' });
  expect(describeQemuNet({ name: 'vm-01', net0, ipconfig0: 'ip=dhcp' })).toEqual({ hostname: 'vm-01', bridge: 'vmbr0', vlan: 10, ip: null, gateway: null });
  expect(describeQemuNet({ net0: 'virtio=BC:24:11:AA:BB:CC,bridge=vmbr0' })).toEqual({ hostname: null, bridge: 'vmbr0', vlan: null, ip: null, gateway: null });
  expect(describeQemuNet({ name: 'x'.repeat(400), net0 }).hostname).toHaveLength(255);
  expect(() => describeQemuNet({ name: 'vm-01' })).toThrow('VM has no net0 interface');
});

// The answer of GET /access/permissions is cluster output: one privilege is read
// by own key on the path "/", and any other shape is "absent".
test('tokenHasRootPrivilege reads one privilege on "/" and nothing else', () => {
  expect(tokenHasRootPrivilege({ '/': { 'Sys.Console': 1 } }, 'Sys.Console')).toBe(true);
  expect(tokenHasRootPrivilege({ '/': { 'Sys.Console': true } }, 'Sys.Console')).toBe(true);
  expect(tokenHasRootPrivilege({ '/': { 'Sys.Console': 1, 'VM.Audit': 1 }, '/vms': { 'VM.Audit': 1 } }, 'Sys.Console')).toBe(true);
  // The value is PVE's propagate flag, not "has it": a privilege granted on "/" without
  // Propagate is listed with 0, and PVE accepts a call that asks for it on "/".
  expect(tokenHasRootPrivilege({ '/': { 'Sys.Console': 0 } }, 'Sys.Console')).toBe(true);
  expect(tokenHasRootPrivilege({ '/': { 'Sys.Console': false } }, 'Sys.Console')).toBe(true);
  for (const answer of [null, undefined, 'x', 5, [], {}, { '/': null }, { '/': [] }, { '/': 'Sys.Console' },
    { '/': { 'Sys.Console': '1' } }, { '/': { 'Sys.Console': '0' } }, { '/': { 'Sys.Console': null } },
    { '/': { 'Sys.Console': 2 } }, { '/': { 'Sys.Console': {} } },
    { '/': { 'VM.Audit': 1 } }, { '/vms': { 'Sys.Console': 1 } }, [{ '/': { 'Sys.Console': 1 } }],
    Object.create({ '/': { 'Sys.Console': 1 } })]) expect(tokenHasRootPrivilege(answer, 'Sys.Console')).toBe(false);
  expect(tokenHasRootPrivilege({ '/': Object.create({ 'Sys.Console': 1 }) }, 'Sys.Console')).toBe(false);
  expect(tokenHasRootPrivilege({ '/': { 'Sys.Console': 1 } }, 'toString')).toBe(false);
  expect(tokenHasRootPrivilege({ '/': { 'Sys.Console': 1 } }, undefined)).toBe(false);
});
