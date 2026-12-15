// Pure preset -> Proxmox parameter mapping (`POST /nodes/{node}/lxc`, and the
// QEMU clone/config calls at the end of this file) plus readers for what Proxmox
// answers. No I/O.

import { isCidr, isIp, isGuestName } from './proxmoxValidate.js';

export function buildNet0(net, ipOverride, gwOverride) {
  const parts = ['name=eth0', `bridge=${net.bridge}`];
  if (net.vlan) parts.push(`tag=${net.vlan}`);
  // auto-static stores neither cidr nor gateway — the provision flow allocates
  // an address from NetBox and infers the gateway (prefix's first usable IP),
  // passing both as overrides so it takes the same ip/gw branch as static.
  if (net.ipMode === 'static' || net.ipMode === 'auto-static') {
    parts.push(`ip=${ipOverride || net.cidr}`);
    const gw = gwOverride || net.gateway;
    if (gw) parts.push(`gw=${gw}`);
  } else {
    parts.push('ip=dhcp');
  }
  return parts.join(',');
}

export function buildCreateParams(preset, { vmid, hostname, ip, gateway, publicKeys, password }) {
  const params = {
    vmid,
    hostname,
    ostemplate: preset.template,
    rootfs: `${preset.storage}:${preset.diskGiB}`,
    cores: preset.cores,
    memory: preset.memoryMiB,
    swap: preset.swapMiB,
    unprivileged: preset.unprivileged ? 1 : 0,
    onboot: preset.onboot ? 1 : 0,
    net0: buildNet0(preset.net, ip, gateway),
  };
  const feats = Object.entries(preset.features || {}).filter(([, v]) => v).map(([k]) => `${k}=1`);
  if (feats.length) params.features = feats.join(',');
  if (preset.dns?.nameserver) params.nameserver = preset.dns.nameserver;
  if (preset.dns?.searchdomain) params.searchdomain = preset.dns.searchdomain;
  if (publicKeys && publicKeys.length) params['ssh-public-keys'] = publicKeys.join('\n') + '\n';
  if (password) params.password = password;
  // Additional disks → Proxmox mount points: mpN=<storage>:<sizeGiB>,mp=<path>[,backup=1]
  for (const m of preset.mounts || []) {
    params[m.id] = `${m.storage}:${m.sizeGiB},mp=${m.path}${m.backup ? ',backup=1' : ''}`;
  }
  return params;
}

// --- net0 as PVE reports it (the re-address job's input) ---
// PVE emits `key=value` tokens joined by commas and never quotes a value, so a
// plain split is exact. A token without `=` is not something PVE writes and is
// rejected rather than guessed at. Order is preserved so the rebuilt string
// differs from the original only where this feature means it to.
export function parseNet0(str) {
  const s = String(str || '').trim();
  if (!s) throw new Error('net0 is empty');
  return s.split(',').map((token) => {
    const i = token.indexOf('=');
    if (i <= 0) throw new Error(`unparseable net0 token: ${JSON.stringify(token)}`);
    return [token.slice(0, i), token.slice(i + 1)];
  });
}

export function net0Field(pairs, key) {
  const hit = pairs.find(([k]) => k === key);
  return hit ? hit[1] : null;
}

// Cross-cluster follow fingerprint (spec 2026-10-05). Every input here is
// cluster-supplied config, so each helper returns null rather than throwing,
// and nothing it rejects can ever match.
const MAC_RE = /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/;

export function normalizeMac(value) {
  if (typeof value !== 'string') return null;
  const mac = value.trim().toUpperCase();
  return MAC_RE.test(mac) ? mac : null;
}

// LXC writes the MAC as `hwaddr=`; QEMU writes it as the VALUE of the leading
// NIC-model pair (`virtio=…`, `e1000=…`). Taking the first pair's value rather
// than allowlisting model names keeps a future PVE NIC model working.
export function macOfNet0(kind, net0) {
  let pairs;
  try { pairs = parseNet0(net0); } catch { return null; }
  if (kind === 'lxc') return normalizeMac(net0Field(pairs, 'hwaddr'));
  if (kind === 'qemu') return normalizeMac(pairs[0][1]);
  return null;
}

export function cleanGuestName(value) {
  return isGuestName(value) ? value : null;
}

export function fingerprintComplete(fp) {
  return !!fp && typeof fp === 'object'
    && cleanGuestName(fp.name) === fp.name
    && normalizeMac(fp.mac) === fp.mac;
}

// The IPv4 view the dialog shows and the job records. `ip=dhcp`/`ip=manual`
// read as null: the interface has no static address for the job to "move".
export function describeNet0(pairs) {
  const ip = net0Field(pairs, 'ip');
  const gw = net0Field(pairs, 'gw');
  const tag = net0Field(pairs, 'tag');
  return {
    // PVE-side content served straight to the readdress dialog — bounded like
    // the job's own hostname field, so a mangled config can't inflate the response.
    bridge: (net0Field(pairs, 'bridge') ?? '').slice(0, 64) || null,
    vlan: tag != null && /^\d{1,4}$/.test(tag) ? Number(tag) : null,
    ip: ip && isCidr(ip) ? ip : null,
    gateway: gw && isIp(gw) ? gw : null,
  };
}

// Rewrite only tag/ip/gw; every other pair keeps its position and value
// (hwaddr, bridge, firewall, mtu, rate, ip6, gw6, …), so the MAC and bridge
// never change and IPv6 is untouched. A managed key that is absent is
// appended, so a previously untagged interface gains its tag.
export function buildNet0Readdress(pairs, { vlan, ip, gateway }) {
  const managed = new Map([['tag', String(vlan)], ['ip', ip], ['gw', gateway]]);
  const out = [];
  for (const [k, v] of pairs) {
    if (managed.has(k)) { out.push(`${k}=${managed.get(k)}`); managed.delete(k); }
    else out.push(`${k}=${v}`);
  }
  for (const [k, v] of managed) out.push(`${k}=${v}`);
  return out.join(',');
}

// --- QEMU guests (VM provisioning): read a template's config, build the clone
// and config calls, read the guest agent ---
// Everything these READERS take comes from PVE or from inside the guest, so each
// allowlists what it returns and answers null/false for the rest: nothing is
// rewritten to fit and nothing throws. The BUILDERS take values the preset
// validators already passed; `buildIpconfig0` re-checks its two addresses
// because they become one comma-joined PVE property string.

const QEMU_DISK_KEY_RE = /^(scsi|virtio|sata|ide)\d{1,2}$/;
const STORAGE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const DISK_SIZE_RE = /^(\d{1,12}(?:\.\d{1,6})?)([KMGT])$/;
const CPU_TYPE_RE = /^[A-Za-z0-9_.+-]{1,64}$/;
// Powers of two, so a size PVE writes in M or K converts exactly (3584M = 3.5).
const GIB_PER_UNIT = { K: 1 / 1048576, M: 1 / 1024, G: 1, T: 1024 };

// A config value that is a string, else null. `Object.hasOwn` keeps a key such
// as `constructor` from reading off the prototype.
function configString(config, key) {
  if (!config || typeof config !== 'object' || !Object.hasOwn(config, key)) return null;
  return typeof config[key] === 'string' ? config[key] : null;
}

// A drive value is `<volume>[,<option>=<value>…]`. A clone's cloud-init drive
// carries `size=4M`, a template's does not, and neither is a boot disk. The
// drive is PVE's own volume name (`<storage>:vm-<id>-cloudinit`, or a file
// `<id>/vm-<id>-cloudinit.<format>`): a disk or ISO that merely mentions
// cloudinit is neither, and must not pass a template as having one.
const CLOUDINIT_VOLUME_RE = /[:/]vm-\d+-cloudinit(\.(qcow2|raw|vmdk))?$/;
const isCloudInitDrive = (value) => CLOUDINIT_VOLUME_RE.test(value.split(',')[0]);
const isCdrom = (value) => value.split(',').slice(1).includes('media=cdrom');

// The disks that may boot, in order: the `order=` list of `boot`, else the
// legacy `bootdisk` (`boot: cdn` carries no list).
function bootOrder(config) {
  const boot = configString(config, 'boot');
  const list = boot === null ? undefined : boot.split(',').find((t) => t.startsWith('order='));
  if (list) return list.slice('order='.length).split(';');
  const legacy = configString(config, 'bootdisk');
  return legacy === null ? [] : [legacy];
}

// The first real disk in the boot order is THE boot disk. Entries that are not
// disk keys, keys with no string value, the cloud-init drive and CD-ROMs are
// skipped; the first entry left decides. If its storage or size cannot be read
// the answer is null, never a later disk: the job resizes whatever this names.
export function qemuBootDisk(config) {
  for (const key of bootOrder(config)) {
    if (!QEMU_DISK_KEY_RE.test(key)) continue; // net0, efidisk0, an empty entry
    const value = configString(config, key);
    if (value === null || isCloudInitDrive(value) || isCdrom(value)) continue;
    const [volume, ...options] = value.split(',');
    const colon = volume.indexOf(':');
    const storage = colon > 0 ? volume.slice(0, colon) : '';
    if (!STORAGE_ID_RE.test(storage)) return null;
    const sizeOption = options.find((o) => o.startsWith('size='));
    const size = sizeOption === undefined ? null : DISK_SIZE_RE.exec(sizeOption.slice('size='.length));
    if (!size) return null;
    const sizeGiB = Number(size[1]) * GIB_PER_UNIT[size[2]];
    return sizeGiB > 0 ? { key, storage, sizeGiB } : null;
  }
  return null;
}

export function qemuHasCloudInit(config) {
  if (!config || typeof config !== 'object') return false;
  return Object.keys(config).some((key) => QEMU_DISK_KEY_RE.test(key)
    && typeof config[key] === 'string' && isCloudInitDrive(config[key]));
}

// `cpu` is a property string whose default key is `cputype`: `host,flags=+aes`
// and `cputype=host,flags=+aes` name the same model.
export function qemuCpuType(config) {
  const cpu = configString(config, 'cpu');
  if (cpu === null) return null;
  let model = cpu.split(',')[0];
  if (model.startsWith('cputype=')) model = model.slice('cputype='.length);
  return CPU_TYPE_RE.test(model) ? model : null;
}

// `agent` is `1`, `1,<options>` or `enabled=1[,<options>]`. A bare number is
// read as its digits, in case the API hands one back.
export function qemuAgentEnabled(config) {
  const raw = config && typeof config === 'object' && Object.hasOwn(config, 'agent') ? config.agent : null;
  const agent = typeof raw === 'number' ? String(raw) : raw;
  if (typeof agent !== 'string') return false;
  const tokens = agent.split(',');
  return tokens[0] === '1' || tokens.includes('enabled=1');
}

// The clone keeps the template's NIC model and MAC position; only `bridge` and
// `tag` follow the preset. The MAC is the clone's own (PVE mints it on clone).
// A bridge or tag the template lacks is appended, a tag the preset has no VLAN
// for is dropped, and a repeated key never doubles.
export function rewriteQemuNet0(pairs, { bridge, vlan }) {
  const wanted = new Map([['bridge', String(bridge)]]);
  if (vlan) wanted.set('tag', String(vlan));
  const out = [];
  const seen = new Set();
  for (const [k, v] of pairs) {
    if (k !== 'bridge' && k !== 'tag') out.push(`${k}=${v}`);
    else if (!seen.has(k) && wanted.has(k)) out.push(`${k}=${wanted.get(k)}`);
    seen.add(k);
  }
  for (const [k, v] of wanted) if (!seen.has(k)) out.push(`${k}=${v}`);
  return out.join(',');
}

// cloud-init's `ipconfig0`. `static` and `auto-static` both need a CIDR (the
// caller passes the allocation, or the preset's, as buildNet0's overrides do);
// the gateway is optional but must be an address when given. Anything that
// would have to be guessed at throws, as a typed `,gw=x` must not become a key.
export function buildIpconfig0({ ipMode, ip, gateway }) {
  if (ipMode === 'dhcp') return 'ip=dhcp';
  if (ipMode !== 'static' && ipMode !== 'auto-static') throw new Error(`unknown ipMode: ${JSON.stringify(ipMode)}`);
  if (!isCidr(ip)) throw new Error(`ipconfig0 needs a CIDR address, got ${JSON.stringify(ip)}`);
  if (gateway && !isIp(gateway)) throw new Error(`ipconfig0 gateway is not an IPv4 address: ${JSON.stringify(gateway)}`);
  return gateway ? `ip=${ip},gw=${gateway}` : `ip=${ip}`;
}

// The IPv4 view of a clone's `ipconfig0`, read back from PVE. The first of a
// repeated key wins; an address that is not one reads as null.
export function parseIpconfig0(str) {
  const out = { dhcp: false, ip: null, gateway: null };
  if (typeof str !== 'string') return out;
  const seen = new Set();
  for (const token of str.split(',')) {
    const i = token.indexOf('=');
    if (i <= 0) continue;
    const key = token.slice(0, i);
    const value = token.slice(i + 1);
    if (seen.has(key)) continue;
    seen.add(key);
    if (key === 'ip') {
      if (value === 'dhcp') out.dhcp = true;
      else if (isCidr(value)) out.ip = value;
    } else if (key === 'gw' && isIp(value)) {
      out.gateway = value;
    }
  }
  return out;
}

// A re-address moves a VM by rewriting only `ip` and `gw` of its `ipconfig0`;
// every other key (ip6, gw6, a key a later PVE adds) keeps its place, so only
// the IPv4 pair changes. The pair lands where the first `ip=` was, else at the
// front, and a repeated or stray `ip=`/`gw=` never survives to double a key.
// Unlike `buildIpconfig0` the gateway is required: a VM moved to another
// network with no gateway would be unreachable, and nothing here guesses one.
export function rewriteIpconfig0(str, { ip, gateway } = {}) {
  if (!isCidr(ip)) throw new Error(`ipconfig0 needs a CIDR address, got ${JSON.stringify(ip)}`);
  if (!isIp(gateway)) throw new Error(`ipconfig0 gateway is not an IPv4 address: ${JSON.stringify(gateway)}`);
  const pair = `ip=${ip},gw=${gateway}`;
  const out = [];
  let placed = false;
  for (const token of typeof str === 'string' ? str.split(',') : []) {
    if (token === '') continue;
    if (token.startsWith('ip=') && !placed) { out.push(pair); placed = true; }
    else if (!token.startsWith('ip=') && !token.startsWith('gw=')) out.push(token);
  }
  if (!placed) out.unshift(pair);
  return out.join(',');
}

// Said whenever a VM has no cloud-init drive: nothing applies `ipconfig0`,
// so rewriting it would change the config and leave the guest on its old address.
export const QEMU_NO_CLOUDINIT = 'VM has no cloud-init drive — its address cannot be changed from Tmuxifier';

// The network view of a VM's config, the QEMU counterpart of `describeNet0`:
// the interface (bridge, tag) is `net0`'s, the address is cloud-init's
// `ipconfig0`, since a VM's `net0` carries none. A DHCP or missing ipconfig0
// reads as no static address. Config values are PVE-side content, so the
// hostname is bounded like the job's own field before it can reach a response.
export function describeQemuNet(config) {
  const net0 = configString(config, 'net0');
  if (net0 === null) throw new Error('VM has no net0 interface');
  const { bridge, vlan } = describeNet0(parseNet0(net0));
  const { ip, gateway } = parseIpconfig0(configString(config, 'ipconfig0'));
  const name = configString(config, 'name');
  return { hostname: name === null ? null : name.slice(0, 255), bridge, vlan, ip, gateway };
}

// A full clone: the clone's disk is its own, and survives the template. `target`
// only when the preset names another node than the template's; `storage` only
// when the preset sets one (otherwise PVE keeps each disk where it was).
export function buildQemuCloneParams(preset, { vmid, hostname, templateNode }) {
  const params = { newid: vmid, name: hostname, full: 1 };
  if (preset.node && preset.node !== templateNode) params.target = preset.node;
  if (preset.storage) params.storage = preset.storage;
  return params;
}

// The one config write after a clone. `net0` is the CLONE's (it has the MAC PVE
// minted). `ciupgrade: 0` always: a first boot that upgrades packages holds the
// apt lock while setup tries to install. `sshkeys` is one value, the keys joined
// by newlines and URL-encoded; the client form-encodes it once more (measured on
// PVE 9, docs/superpowers/specs/2026-11-28-proxmox-vm-provisioning-facts.md).
export function buildQemuConfigParams(preset, { net0, ip, gateway, publicKeys, password }) {
  const net = preset.net;
  const params = {
    cores: preset.cores,
    memory: preset.memoryMiB,
    onboot: preset.onboot ? 1 : 0,
    net0: rewriteQemuNet0(parseNet0(net0), { bridge: net.bridge, vlan: net.vlan }),
    ipconfig0: buildIpconfig0({ ipMode: net.ipMode, ip: ip || net.cidr, gateway: gateway || net.gateway }),
    ciuser: preset.boxDefaults?.user || 'root',
    ciupgrade: 0,
  };
  if (publicKeys && publicKeys.length) params.sshkeys = encodeURIComponent(publicKeys.join('\n'));
  if (password) params.cipassword = password;
  if (preset.dns?.nameserver) params.nameserver = preset.dns.nameserver;
  if (preset.dns?.searchdomain) params.searchdomain = preset.dns.searchdomain;
  return params;
}

// An address the guest could be reached at: not unspecified, loopback or link-local.
const usableIpv4 = (s) => isIp(s) && !/^(0|127)\./.test(s) && !s.startsWith('169.254.');

// `network-get-interfaces` -> the first usable IPv4 of the NIC whose hardware
// address is `mac`. The agent writes the MAC lower case and net0 upper case, so
// both are normalized. This is guest-supplied: an entry of the wrong shape is
// skipped, and an address that is not a plain dotted quad is never returned.
export function agentIpv4ForMac(agentData, mac) {
  const want = normalizeMac(mac);
  const nics = agentData && typeof agentData === 'object' ? agentData.result : null;
  if (!want || !Array.isArray(nics)) return null;
  for (const nic of nics) {
    if (!nic || typeof nic !== 'object' || normalizeMac(nic['hardware-address']) !== want) continue;
    if (!Array.isArray(nic['ip-addresses'])) continue;
    for (const entry of nic['ip-addresses']) {
      if (!entry || typeof entry !== 'object' || entry['ip-address-type'] !== 'ipv4') continue;
      const address = entry['ip-address'];
      if (typeof address === 'string' && usableIpv4(address)) return address;
    }
  }
  return null;
}

const AGENT_IPV4_CAP = 16;

// Every usable IPv4 of that NIC, in the agent's order and at most
// AGENT_IPV4_CAP of them, with exactly agentIpv4ForMac's filtering (its answer
// is this list's first). A NIC may carry a second address beside the one a
// re-address is waiting for. Guest-supplied: a malformed answer is [].
export function agentIpv4sForMac(agentData, mac) {
  const want = normalizeMac(mac);
  const nics = agentData && typeof agentData === 'object' ? agentData.result : null;
  const out = [];
  if (!want || !Array.isArray(nics)) return out;
  for (const nic of nics) {
    if (!nic || typeof nic !== 'object' || normalizeMac(nic['hardware-address']) !== want) continue;
    if (!Array.isArray(nic['ip-addresses'])) continue;
    for (const entry of nic['ip-addresses']) {
      if (!entry || typeof entry !== 'object' || entry['ip-address-type'] !== 'ipv4') continue;
      const address = entry['ip-address'];
      if (typeof address === 'string' && usableIpv4(address)) {
        out.push(address);
        if (out.length === AGENT_IPV4_CAP) return out;
      }
    }
  }
  return out;
}

// Whether GET /access/permissions?path=/ says the token holds `privilege` on "/".
// The answer is { "/": { "<Privilege>": <propagate>, … } }: a privilege the token holds
// on the path is a key, and its value is PVE's propagate flag, not "has it". One granted
// without Propagate is listed with 0 and is still held on "/" itself (PVE's own check is
// whether the key is defined), so 0 counts: reading it as absent refused a token PVE
// would have accepted. It is cluster output: one own key is read at each level, and any
// other shape (null, an array, a value that is no flag, such as "1" or null) is
// "absent", never a throw. Nothing else in the answer is used.
const plainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
export function tokenHasRootPrivilege(permissions, privilege) {
  if (typeof privilege !== 'string' || !plainObject(permissions) || !Object.hasOwn(permissions, '/')) return false;
  const root = permissions['/'];
  if (!plainObject(root) || !Object.hasOwn(root, privilege)) return false;
  const flag = root[privilege];
  return flag === 0 || flag === 1 || flag === false || flag === true;
}
