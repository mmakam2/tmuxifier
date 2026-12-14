import https from 'node:https';
import { tlsProbe, pinnedConnectionFactory, normFp } from './tlsPin.js';
import { parseEndpoint, isGuestName } from './proxmoxValidate.js';

function httpsRequest({ url, method = 'GET', headers = {}, body, timeoutMs = 15000, tls: tlsOpts = {} }) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    // Send a fixed Content-Length. Without it, req.write() makes Node use chunked
    // transfer-encoding, which PVE's pveproxy rejects with "501 chunked transfer encoding
    // not supported" — so every POST with a body (e.g. createLxc) would fail.
    const reqHeaders = body == null ? headers : { ...headers, 'Content-Length': Buffer.byteLength(body) };
    const req = https.request({ hostname: u.hostname, port: u.port || 8006, path: u.pathname + u.search, method, headers: reqHeaders, timeout: timeoutMs,
      ...(tlsOpts.pin ? {
        createConnection: pinnedConnectionFactory({ host: u.hostname, port: Number(u.port) || 8006, fingerprint256: tlsOpts.pin, timeoutMs }),
      } : { rejectUnauthorized: tlsOpts.rejectUnauthorized !== false }),
    }, (res) => { let data = ''; res.on('data', (c) => { data += c; }); res.on('end', () => { let json = null; try { json = data ? JSON.parse(data) : null; } catch {} resolve({ status: res.statusCode, statusMessage: res.statusMessage, json, text: data }); }); });
    req.on('timeout', () => req.destroy(new Error('Proxmox request timed out')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}
function cleanParams(params) { const out = {}; for (const [k, v] of Object.entries(params || {})) { if (v === undefined || v === null) continue; out[k] = typeof v === 'boolean' ? (v ? 1 : 0) : v; } return out; }

// PVE has exactly two guest types. This value becomes a URL path segment, so it
// is re-checked here rather than trusting that every caller validated it — the
// same chokepoint discipline voiceCatalog.js and iconCatalog.js apply.
const GUEST_KINDS = new Set(['lxc', 'qemu']);
const guestKind = (kind) => {
  if (!GUEST_KINDS.has(kind)) throw new Error(`invalid proxmox guest kind: ${JSON.stringify(kind)}`);
  return kind;
};

// The qemu methods below put a vmid in a URL path and a disk key and size in a
// form body. PVE's own bounds (vmids run 100..999999999) are re-checked here,
// right before interpolation, rather than trusting that every caller validated
// — the same chokepoint discipline as guestKind() above. Each guard returns the
// value it checked so the call site can use it inline.
const vmidSeg = (vmid) => {
  if (!Number.isInteger(vmid) || vmid < 100 || vmid > 999999999) throw new Error(`invalid proxmox vmid: ${JSON.stringify(vmid)}`);
  return vmid;
};
const QEMU_DISK_RE = /^(scsi|virtio|sata|ide)\d{1,2}$/;
const qemuDisk = (disk) => {
  if (typeof disk !== 'string' || !QEMU_DISK_RE.test(disk)) throw new Error(`invalid proxmox disk: ${JSON.stringify(disk)}`);
  return disk;
};
// An absolute size in GiB ("20G"). PVE reads a leading "+" as a delta, which
// this client never sends.
const QEMU_SIZE_RE = /^\d{1,5}G$/;
const qemuSize = (size) => {
  if (typeof size !== 'string' || !QEMU_SIZE_RE.test(size)) throw new Error(`invalid proxmox disk size: ${JSON.stringify(size)}`);
  return size;
};
// An HA resource is asked for in one of two states and no other (PVE knows more:
// ignored, disabled, enabled). Its comment is a guest's hostname or absent. Both
// are re-checked here, right before they go into the form body.
const HA_STATES = new Set(['started', 'stopped']);
const haState = (state) => {
  if (!HA_STATES.has(state)) throw new Error(`invalid proxmox HA state: ${JSON.stringify(state)}`);
  return state;
};
const haComment = (comment) => {
  if (comment == null) return undefined;
  if (!isGuestName(comment)) throw new Error(`invalid proxmox HA comment: ${JSON.stringify(comment)}`);
  return comment;
};

export function createProxmoxClient({ host, request = httpsRequest, connect = tlsProbe, timeoutMs = 15000 }) {
  const base = `https://${host.endpoint}/api2/json`;
  const { host: hostName, port } = parseEndpoint(host.endpoint);
  let tlsPromise = null;
  function resolveTls() {
    if (tlsPromise) return tlsPromise;
    tlsPromise = (async () => {
      if (host.verifyMode === 'ca') return { rejectUnauthorized: true };
      if (host.verifyMode === 'insecure') return { rejectUnauthorized: false };
      const want = normFp(host.fingerprint256);
      const probe = await connect({ host: hostName, port, timeoutMs });
      if (!want || normFp(probe.fingerprint256) !== want) throw new Error('TLS fingerprint mismatch — the Proxmox host certificate changed; re-add the host to accept the new certificate');
      // The pin is the trust anchor: the transport re-verifies it on the
      // actual request connection (pinnedSocket). Rebuilding a CA store from
      // the probed chain can never verify a chain that doesn't end in a
      // self-signed cert (e.g. an internal CA that serves leaf+intermediate).
      return { pin: host.fingerprint256 };
    })().catch((e) => { tlsPromise = null; throw e; });
    return tlsPromise;
  }
  async function call(method, p, params) {
    const tlsOpts = await resolveTls();
    const opts = { url: `${base}${p}`, method, headers: { Authorization: `PVEAPIToken=${host.tokenId}=${host.tokenSecret}` }, timeoutMs, tls: tlsOpts };
    if (params) {
      const encoded = new URLSearchParams(cleanParams(params)).toString();
      // PVE takes GET/DELETE parameters in the query string; pveproxy rejects
      // any DELETE that carries a body with 501 "Unexpected content for
      // method 'DELETE'" (bit the destroy path in production). POST keeps the
      // form-encoded body (with its fixed Content-Length — see httpsRequest).
      if (method === 'GET' || method === 'DELETE') {
        if (encoded) opts.url += (opts.url.includes('?') ? '&' : '?') + encoded;
      } else {
        opts.body = encoded;
        opts.headers['Content-Type'] = 'application/x-www-form-urlencoded';
      }
    }
    const res = await request(opts);
    if (res.status >= 400) {
      // PVE puts the real reason in the HTTP status message (and sometimes the body);
      // surface it so errors like 501 aren't opaque ("Proxmox API error 501" alone is useless).
      const detail = res.statusMessage
        || (res.json && (res.json.message || (res.json.errors && JSON.stringify(res.json.errors))))
        || (res.text || '').trim().slice(0, 300);
      const base = res.status === 401 ? 'Proxmox token rejected (401)'
        : res.status === 403 ? 'Proxmox token lacks permission (403)'
        : `Proxmox API error ${res.status}`;
      // pveStatus tells an answer from no answer: a throw from request() itself
      // (a timeout, a dropped socket) carries none, so a caller that must know
      // whether PVE refused a write reads this, never the message.
      throw Object.assign(new Error(detail ? `${base}: ${detail}` : base), { pveStatus: res.status });
    }
    return res.json ? res.json.data : null;
  }
  const enc = encodeURIComponent;
  return {
    version: () => call('GET', '/version'),
    nodes: () => call('GET', '/nodes'),
    storages: (node) => call('GET', `/nodes/${enc(node)}/storage`),
    templates: (node, storage) => call('GET', `/nodes/${enc(node)}/storage/${enc(storage)}/content?content=vztmpl`),
    bridges: (node) => call('GET', `/nodes/${enc(node)}/network?type=bridge`),
    nextId: () => call('GET', '/cluster/nextid'),
    clusterResources: () => call('GET', '/cluster/resources?type=vm'),
    clusterNodes: () => call('GET', '/cluster/resources?type=node'),
    createLxc: (node, params) => call('POST', `/nodes/${enc(node)}/lxc`, params),
    // These six are `async` (unlike every other method here) so that an invalid
    // kind — checked synchronously by guestKind() before call() ever runs —
    // surfaces as a rejected promise instead of a synchronous throw. Callers
    // otherwise always await a guest action; a throw at call time rather than
    // at await time would be a surprising exception to the calling convention.
    startGuest: async (kind, node, vmid) => call('POST', `/nodes/${enc(node)}/${guestKind(kind)}/${enc(vmid)}/status/start`, {}),
    listGuests: async (kind, node) => call('GET', `/nodes/${enc(node)}/${guestKind(kind)}`),
    // forceStop + timeout let PVE do the escalation server-side: one task, no
    // window where we and PVE disagree about what is running, and the escalation
    // lands in the task log the operator already reads. Graceful shutdown passes
    // neither, so a graceful shutdown that fails, fails.
    shutdownGuest: async (kind, node, vmid, { forceStop = false, timeout = null } = {}) => call(
      'POST', `/nodes/${enc(node)}/${guestKind(kind)}/${enc(vmid)}/status/shutdown`,
      { forceStop, ...(timeout == null ? {} : { timeout }) },
    ),
    stopGuest: async (kind, node, vmid) => call('POST', `/nodes/${enc(node)}/${guestKind(kind)}/${enc(vmid)}/status/stop`, {}),
    rebootGuest: async (kind, node, vmid) => call('POST', `/nodes/${enc(node)}/${guestKind(kind)}/${enc(vmid)}/status/reboot`, {}),
    destroyGuest: async (kind, node, vmid) => call('DELETE', `/nodes/${enc(node)}/${guestKind(kind)}/${enc(vmid)}`, {
      purge: true,
      'destroy-unreferenced-disks': true,
    }),
    taskStatus: (node, upid) => call('GET', `/nodes/${enc(node)}/tasks/${enc(upid)}/status`),
    taskLog: (node, upid, start = 0) => call('GET', `/nodes/${enc(node)}/tasks/${enc(upid)}/log?start=${enc(start)}&limit=500`),
    lxcInterfaces: (node, vmid) => call('GET', `/nodes/${enc(node)}/lxc/${enc(vmid)}/interfaces`),
    // The guest's config as PVE holds it — for a container, the `net0` line is
    // the only record of which VLAN/address it is on (boxes.json stores
    // neither). Kind is a URL segment, so it is re-validated here like every
    // other kind-parameterized method; async for the same reason they are.
    guestConfig: async (kind, node, vmid) => call('GET', `/nodes/${enc(node)}/${guestKind(kind)}/${enc(vmid)}/config`),
    // PUT config is synchronous for containers (no UPID comes back) and PVE
    // hot-applies a net change to a running guest. LXC-only like createLxc: a
    // VM's config, its cloud-init address included, is written by setQemuConfig.
    setLxcConfig: (node, vmid, params) => call('PUT', `/nodes/${enc(node)}/lxc/${enc(vmid)}/config`, params),
    // The four qemu methods are `async` for the same reason as the kind-qualified
    // ones above: a bad vmid/disk/size is caught synchronously by its guard, and
    // async turns that into a rejection instead of a throw at call time.
    // cloneQemu runs on the TEMPLATE's node (`params.target` names where the clone
    // lands) and answers the UPID of the clone task.
    cloneQemu: async (node, vmid, params) => call('POST', `/nodes/${enc(node)}/qemu/${vmidSeg(vmid)}/clone`, params),
    setQemuConfig: async (node, vmid, params) => call('PUT', `/nodes/${enc(node)}/qemu/${vmidSeg(vmid)}/config`, params),
    // Arguments evaluate left to right, so the vmid is checked before disk and size.
    resizeQemuDisk: async (node, vmid, { disk, size } = {}) => call(
      'PUT', `/nodes/${enc(node)}/qemu/${vmidSeg(vmid)}/resize`, { disk: qemuDisk(disk), size: qemuSize(size) },
    ),
    // The guest agent's view of the VM's NICs: what `lxcInterfaces` is for a container.
    qemuAgentInterfaces: async (node, vmid) => call('GET', `/nodes/${enc(node)}/qemu/${vmidSeg(vmid)}/agent/network-get-interfaces`),
    // The calling token's own privileges on a path, as { "<path>": { "<Privilege>": 1 } }.
    // Cluster output: read it with tokenHasRootPrivilege (proxmoxParams.js), never by hand.
    tokenPermissions: (path = '/') => call('GET', '/access/permissions', { path }),
    // Registers a VM as a plain HA resource: sid, state and comment are all that is
    // sent, so every other setting is the cluster's default and no rule names it.
    // VM only: the `vm:` prefix is a constant. PVE asks Sys.Console on / for this.
    // `async` for the same reason as the qemu methods: a guard's throw is a rejection.
    addHaResource: async ({ vmid, state, comment } = {}) => call('POST', '/cluster/ha/resources', {
      sid: `vm:${vmidSeg(vmid)}`, state: haState(state), comment: haComment(comment),
    }),
  };
}
export async function inspectEndpoint(endpoint, { connect = tlsProbe, timeoutMs = 8000 } = {}) {
  const { host, port } = parseEndpoint(endpoint);
  let probe; try { probe = await connect({ host, port, timeoutMs }); } catch (e) { return { reachable: false, error: e.message }; }
  return { reachable: true, fingerprint256: probe.fingerprint256 || null, subject: probe.subject ? probe.subject.CN || '' : '', issuer: probe.issuer ? probe.issuer.CN || '' : '', validTo: probe.valid_to || null, caValid: probe.authorized === true };
}
