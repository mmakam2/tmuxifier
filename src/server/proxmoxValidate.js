const SAFE_HOST = /^[A-Za-z0-9_.-]+$/;
const SAFE_USER = /^[A-Za-z0-9_.-]+$/; // mirrors sshCommand.js, which enforces it on the box
const DNS_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i;
const TOKEN_ID = /^[A-Za-z0-9_.+-]+@[A-Za-z0-9_.-]+![A-Za-z0-9_.-]+$/; // user@realm!name
const SAFE_ID = /^[A-Za-z0-9_.:/+-]+$/;                                // storage / bridge / template volid
const MOUNT_ID = /^mp\d+$/;                                            // additional disk mount point id (mp0, mp1, …)
const ABS_PATH = /^\/[A-Za-z0-9._/-]+$/;                               // absolute container mount path
const FINGERPRINT = /^[0-9A-Fa-f:]+$/;
const PUBKEY = /^(ssh-(ed25519|rsa|dss)|ecdsa-sha2-[A-Za-z0-9-]+|sk-(ssh-ed25519|ecdsa-sha2-[A-Za-z0-9-]+)@openssh\.com)\s+[A-Za-z0-9+/=]+(\s+\S+)?$/;
const VERIFY_MODES = ['pin', 'ca', 'insecure'];
// The only two guest types PVE has. Closed allowlist: this value becomes a URL
// path segment in proxmoxApi.js, so nothing outside this list may ever reach it.
export const GUEST_KINDS = Object.freeze(['lxc', 'qemu']);
// LXC feature flags, allowlisted because buildCreateParams composes them as
// `${key}=1` joined by commas — so the KEY is PVE syntax, and an unvalidated one
// such as `mount=nfs;cifs,keyctl` composes into `features=mount=nfs;cifs,keyctl=1`,
// enabling capabilities the UI never offers. `mount` is deliberately absent: it
// takes a filesystem list rather than a boolean, so it cannot be expressed in the
// `key=1` shape this preset model emits.
const FEATURE_KEYS = new Set(['nesting', 'keyctl', 'fuse', 'mknod']);

export function isIp(s) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(s));
  return !!m && m.slice(1).every((o) => Number(o) >= 0 && Number(o) <= 255);
}
export function isCidr(s) {
  const m = /^([^/]+)\/(\d{1,2})$/.exec(String(s));
  return !!m && isIp(m[1]) && Number(m[2]) >= 0 && Number(m[2]) <= 32;
}

// One DNS label (a hostname, no dots) — what provisioning demands of a typed
// hostname and what the re-address job demands of a PVE-reported one before
// it becomes a NetBox dns_name.
export function isDnsLabel(s) { return DNS_LABEL.test(String(s || '')); }

// The shape of a guest name PVE reports (dots allowed, unlike a DNS label), so
// a name read from the cluster can be compared with the one a link recorded.
const GUEST_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9.-]{0,62}$/;
export function isGuestName(s) { return typeof s === 'string' && GUEST_NAME_RE.test(s); }

export function parseEndpoint(value) {
  let s = String(value || '').trim().replace(/^[a-z]+:\/\//i, '').replace(/\/+$/, '');
  if (!s) throw new Error('endpoint is required');
  let host = s;
  let port = 8006;
  const idx = s.lastIndexOf(':');
  if (idx !== -1) {
    host = s.slice(0, idx);
    port = Number(s.slice(idx + 1));
  }
  if (!SAFE_HOST.test(host)) throw new Error(`invalid endpoint host: ${JSON.stringify(host)}`);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`invalid endpoint port: ${JSON.stringify(port)}`);
  return { host, port };
}

function nonEmpty(v) { return typeof v === 'string' && v.trim().length > 0; }
function intInRange(v, lo, hi) { return Number.isInteger(v) && v >= lo && v <= hi; }

export function assertHostInput(spec, { requireSecret = true } = {}) {
  if (!nonEmpty(spec.name)) throw new Error('host name is required');
  parseEndpoint(spec.endpoint);
  if (!TOKEN_ID.test(String(spec.tokenId || ''))) throw new Error('token id must look like user@realm!name');
  if (requireSecret && !nonEmpty(spec.tokenSecret)) throw new Error('token secret is required');
  const mode = spec.verifyMode || 'pin';
  if (!VERIFY_MODES.includes(mode)) throw new Error(`invalid verifyMode: ${JSON.stringify(mode)}`);
  if (mode === 'pin' && !FINGERPRINT.test(String(spec.fingerprint256 || ''))) {
    throw new Error('pin mode requires a fingerprint256');
  }
}

export function assertKeyInput(spec) {
  if (!nonEmpty(spec.name)) throw new Error('key name is required');
  const pk = String(spec.publicKey || '').trim();
  if (/\r?\n/.test(pk)) throw new Error('paste a single public key line');
  if (!PUBKEY.test(pk)) throw new Error('not a valid public key');
}

// The first two things any preset must have.
function assertPresetNameAndHost(spec, hostIds) {
  if (!nonEmpty(spec.name)) throw new Error('preset name is required');
  if (!hostIds.includes(spec.hostId)) throw new Error('preset host is unknown');
}

function assertGuestSizing(spec) {
  if (!intInRange(spec.diskGiB, 1, 8192)) throw new Error('disk must be 1..8192 GiB');
  if (!intInRange(spec.cores, 1, 512)) throw new Error('cores must be 1..512');
  if (!intInRange(spec.memoryMiB, 16, 1048576)) throw new Error('memory must be >= 16 MiB');
}

// The network block of both kinds. A preset's bridge and vlan are interpolated
// into a PVE property string (a container's `net0`, a VM's `net0`), so this is the
// one place that makes that safe: SAFE_ID has no comma, and a vlan is an integer.
function assertPresetNet(specNet) {
  const net = specNet || {};
  if (!SAFE_ID.test(String(net.bridge || ''))) throw new Error('invalid bridge');
  if (net.vlan != null && !intInRange(net.vlan, 1, 4094)) throw new Error('vlan must be 1..4094');
  if (!['dhcp', 'static', 'auto-static'].includes(net.ipMode)) throw new Error('ipMode must be dhcp, static, or auto-static');
  if (net.ipMode === 'static') {
    if (!isCidr(net.cidr)) throw new Error('static network requires a cidr like 192.168.1.50/24');
    if (!isIp(net.gateway)) throw new Error('static network requires a gateway ip');
  }
  if (net.ipMode === 'auto-static') {
    // Gateway is inferred at provision time (the prefix's first usable IP) —
    // a legacy stored gateway is tolerated on input and normalized away.
    if (!intInRange(net.vlan, 1, 4094)) throw new Error('auto-static requires a vlan (1..4094) to find the NetBox prefix');
  }
}

// What only a container preset has: a template volume, swap, additional disks
// and LXC features.
function assertContainerPreset(spec) {
  if (!SAFE_ID.test(String(spec.template || ''))) throw new Error('invalid template');
  if (!SAFE_ID.test(String(spec.storage || ''))) throw new Error('invalid storage');
  assertGuestSizing(spec);
  if (!intInRange(spec.swapMiB, 0, 1048576)) throw new Error('swap must be >= 0 MiB');
  // HA is a VM preset's option. A container preset that asks for it is refused, never
  // saved with the wish silently dropped.
  if (spec.ha != null && spec.ha !== false) throw new Error('a container preset cannot be added to HA');
  assertPresetNet(spec.net);
  // Keys are no longer preset-scoped: provisioning injects the host default key + all stored keys.
  if (spec.mounts != null) {
    if (!Array.isArray(spec.mounts)) throw new Error('mounts must be an array');
    const seen = new Set();
    for (const m of spec.mounts) {
      if (!MOUNT_ID.test(String(m.id || ''))) throw new Error('mount id must be mpN (e.g. mp0)');
      if (seen.has(m.id)) throw new Error(`duplicate mount id: ${m.id}`);
      seen.add(m.id);
      if (!SAFE_ID.test(String(m.storage || ''))) throw new Error('invalid mount storage');
      if (!intInRange(m.sizeGiB, 1, 8192)) throw new Error('mount disk size must be 1..8192 GiB');
      if (!ABS_PATH.test(String(m.path || ''))) throw new Error('mount path must be an absolute path like /data');
    }
  }
  // Everything below reaches the PVE create call or the box record, and none of
  // it used to be checked here.
  if (spec.features != null) {
    if (typeof spec.features !== 'object' || Array.isArray(spec.features)) throw new Error('features must be an object');
    for (const key of Object.keys(spec.features)) {
      if (!FEATURE_KEYS.has(key)) throw new Error(`unknown container feature: ${JSON.stringify(key)}`);
    }
  }
}

// A VM is cloned from a template, so it names that template (by vmid, and by name
// so a renumbered or swapped template is noticed) and has no template volume, no
// swap, no additional disks and no LXC features. The last two are refused, not
// dropped: a VM preset that still lists a data disk would otherwise save and then
// provision without it. (swapMiB and unprivileged are not refused, since a form
// that switched kind may still carry them; the store drops them.) A null storage
// means the template's own.
function assertVmPreset(spec) {
  if (!intInRange(spec.templateVmid, 100, 999999999)) throw new Error('template vmid must be 100..999999999');
  if (!isGuestName(spec.templateName)) throw new Error('invalid template name');
  const storage = spec.storage;
  if (storage != null && storage !== '' && !(typeof storage === 'string' && SAFE_ID.test(storage))) {
    throw new Error('invalid storage');
  }
  assertGuestSizing(spec);
  assertPresetNet(spec.net);
  if (spec.mounts != null && !(Array.isArray(spec.mounts) && spec.mounts.length === 0)) {
    throw new Error('a VM preset cannot have additional disks');
  }
  const f = spec.features;
  if (f != null && !(typeof f === 'object' && !Array.isArray(f) && Object.keys(f).length === 0)) {
    throw new Error('a VM preset cannot have container features');
  }
  // Add to HA: a VM preset's own switch. Absent is off (every preset saved before it).
  if (spec.ha != null && typeof spec.ha !== 'boolean') throw new Error('ha must be true or false');
}

// dns, node and boxDefaults: the same for both kinds.
function assertPresetPlacement(spec) {
  if (spec.dns != null) {
    if (typeof spec.dns !== 'object' || Array.isArray(spec.dns)) throw new Error('dns must be an object');
    const ns = spec.dns.nameserver;
    if (ns != null && String(ns).trim() !== '') {
      // PVE takes one or more nameservers, space separated.
      const parts = String(ns).trim().split(/\s+/);
      if (!parts.every(isIp)) throw new Error('dns nameserver must be one or more space-separated IPv4 addresses');
    }
    const sd = spec.dns.searchdomain;
    if (sd != null && String(sd).trim() !== '') {
      const labels = String(sd).trim().split('.');
      if (!labels.every((l) => DNS_LABEL.test(l))) throw new Error('dns searchdomain must be a valid domain name');
    }
  }
  // Optional: null/'' means "let the host pick". Same rule the box-level proxmox
  // link applies to a node name.
  if (spec.node != null && String(spec.node) !== '' && !SAFE_HOST.test(String(spec.node))) {
    throw new Error(`invalid proxmox node: ${JSON.stringify(spec.node)}`);
  }
  if (spec.boxDefaults != null) {
    const bd = spec.boxDefaults;
    if (typeof bd !== 'object' || Array.isArray(bd)) throw new Error('boxDefaults must be an object');
    // `user` ends up in ssh argv, where assertBoxSafe rejects it — but that check
    // runs at the LINK phase, i.e. after the container has been built. Rejecting
    // it here turns a failed job (which, for an auto-static preset, also released
    // a NetBox address the new container was already using) into a form error.
    if (bd.user != null && String(bd.user) !== '' && !SAFE_USER.test(String(bd.user))) {
      throw new Error(`invalid boxDefaults user: ${JSON.stringify(bd.user)}`);
    }
    // sessionName needs no rejection — store.js sanitizes it — but a bounded
    // length keeps a nonsense value out of the record.
    if (bd.sessionName != null && String(bd.sessionName).length > 64) {
      throw new Error('boxDefaults sessionName must be at most 64 characters');
    }
    if (bd.tags != null) {
      if (!Array.isArray(bd.tags)) throw new Error('boxDefaults tags must be an array');
      if (!bd.tags.every((t) => typeof t === 'string' && t.length <= 64)) {
        throw new Error('boxDefaults tags must be strings of at most 64 characters');
      }
    }
  }
}

// A preset describes a container (`lxc`, which is also what no kind means: every
// preset written before VM support is one) or a VM (`qemu`). Validated, never
// rewritten: any other kind is refused. The container order of checks is the one
// this function always had.
export function assertPresetInput(spec, { hostIds = [] } = {}) {
  const kind = spec.kind ?? 'lxc';
  if (!GUEST_KINDS.includes(kind)) throw new Error(`invalid preset kind: ${JSON.stringify(spec.kind)}`);
  assertPresetNameAndHost(spec, hostIds);
  if (kind === 'qemu') assertVmPreset(spec);
  else assertContainerPreset(spec);
  assertPresetPlacement(spec);
}

export function assertRootPassword(pw) {
  if (typeof pw !== 'string' || pw.length < 5) throw new Error('root password must be at least 5 characters');
}

export function assertProxmoxLinkInput(spec, { hostIds = [] } = {}) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new Error('proxmox link is required');
  if (!nonEmpty(spec.hostId)) throw new Error('proxmox host is required');
  if (!hostIds.includes(spec.hostId)) throw new Error('proxmox host is unknown');
  if (!/^[A-Za-z0-9_.-]+$/.test(String(spec.node || ''))) throw new Error('invalid proxmox node');
  if (!intInRange(spec.vmid, 100, 999999999)) throw new Error('vmid must be 100..999999999');
  // Absent is accepted and defaults to 'lxc' in store.js — every link written
  // before VM support omits it, and every one of those is a container.
  if (spec.kind != null && !GUEST_KINDS.includes(spec.kind)) {
    throw new Error(`invalid proxmox guest kind: ${JSON.stringify(spec.kind)}`);
  }
}

export function assertProvisionInput(spec) {
  if (!DNS_LABEL.test(String(spec.hostname || ''))) throw new Error('hostname must be a DNS label');
  if (spec.vmid != null && !intInRange(Number(spec.vmid), 100, 999999999)) throw new Error('vmid must be 100..999999999');
  if (spec.ip != null && spec.ip !== '' && !isCidr(spec.ip)) throw new Error('ip must be a CIDR like 192.168.1.50/24');
  if (spec.tags != null && (!Array.isArray(spec.tags) || spec.tags.some((t) => typeof t !== 'string'))) throw new Error('tags must be an array of strings');
}
