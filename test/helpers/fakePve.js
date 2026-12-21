import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// A real HTTPS server standing in for a Proxmox API, so e2e drives the actual add-host,
// test, preset and provision paths (no mocks — the repo convention). Its certificate is
// ephemeral and self-signed, the default-Proxmox shape: Inspect reports it as not
// CA-valid and the UI pins it. close() is how a spec turns a healthy host into one that
// stopped answering.
//
// It answers, in PVE's `{ data }` envelope, the few routes the UI and the VM provision
// job use: /version, /nodes, a node's storages (shared `ceph`, node-local `local-lvm`)
// and bridges (`vmbr0`), /cluster/resources (the nodes, the template VMs given, and
// every clone made), /cluster/nextid, a qemu guest's config (GET and PUT), clone,
// resize, start, the guest agent's interfaces, and a task's status (always finished OK)
// and log, and a node's guest lists (its VMs; it has no containers). A template is
// `{ vmid, name, node, config }`, and `guests` takes plain VMs of the same shape plus a
// `status`; moveGuest() puts one on another node, as a migration leaves it, and
// setGuestStatus() powers one on or off. It also answers
// the token's own privileges on a path (`tokenPrivileges`, Sys.Console by default;
// setTokenPrivileges() changes them) and keeps the HA resources added through
// POST /cluster/ha/resources (haResources() lists them, seedHaResource() defines one
// beforehand): a sid that is not `vm:<vmid>` of a VM it has, or one already defined, is
// refused as PVE refuses it. A clone copies its config with
// a fresh MAC, the cloud-init and disk volumes renamed to the new vmid and no `template`
// line, and its agent reports the address its ipconfig0 was given. Anything else is a
// 501 naming the path, so a route the product starts calling fails loudly instead of
// reading as empty.
//
// `requests` records method, path (no query) and the raw form body of every call. Never
// the headers: the Authorization header carries the API token.
//
// Needs openssl to mint the certificate; a missing one fails loudly rather than skipping.
/**
 * @param {{
 *   version?: string,
 *   nodes?: string[],
 *   templates?: Array<{ vmid: number, name: string, node: string, config: Record<string, string | number | undefined> }>,
 *   guests?: Array<{ vmid: number, name: string, node: string, status?: string, config: Record<string, string | number | undefined> }>,
 *   tokenPrivileges?: Record<string, number>,
 * }} [options]
 */
export async function startFakePve({ version = '8.2.4', nodes = ['pve-a'], templates = [], guests: plain = [], tokenPrivileges = { 'Sys.Console': 1 } } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-pve-'));
  const cert = path.join(dir, 'cert.pem');
  const key = path.join(dir, 'key.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-keyout', key, '-out', cert, '-days', '1', '-nodes', '-subj', '/CN=fake-pve'], { stdio: 'ignore' });

  // vmid -> { vmid, name, node, template: 0|1, status, config }
  const guests = new Map();
  for (const t of templates) {
    guests.set(t.vmid, { vmid: t.vmid, name: t.name, node: t.node, template: 1, status: 'stopped', config: { ...t.config } });
  }
  for (const g of plain) {
    guests.set(g.vmid, { vmid: g.vmid, name: g.name, node: g.node, template: 0, status: g.status || 'stopped', config: { ...g.config } });
  }
  const requests = [];
  let privileges = { ...tokenPrivileges };
  // sid -> { sid, state, comment }
  const haResources = new Map();
  let taskSeq = 0;
  let macSeq = 0;

  const upid = (node, type, vmid) => {
    taskSeq += 1;
    return `UPID:${node}:${String(taskSeq).padStart(8, '0')}:00000000:00000000:${type}:${vmid}:root@pam!e2e:`;
  };
  const nextFreeId = () => { let id = 131; while (guests.has(id)) id += 1; return id; };
  const storages = () => [
    { storage: 'ceph', type: 'rbd', content: 'images,rootdir', shared: 1, active: 1 },
    { storage: 'local-lvm', type: 'lvmthin', content: 'images,rootdir', shared: 0, active: 1 },
  ];
  const resourceRows = (type) => [
    ...(type === 'vm' ? [] : nodes.map((n) => ({ id: `node/${n}`, type: 'node', node: n, status: 'online' }))),
    ...(type === 'node' ? [] : [...guests.values()].map((g) => ({
      id: `qemu/${g.vmid}`, type: 'qemu', vmid: g.vmid, name: g.name, node: g.node, template: g.template, status: g.status,
    }))),
  ];

  // The clone's config: the template's, with the clone's own MAC (the value of the
  // NIC-model pair, as PVE writes it), name and volumes.
  function cloneConfig(src, newid, name, storage) {
    const config = {};
    for (const [k, v] of Object.entries(src.config)) {
      if (typeof v !== 'string') { config[k] = v; continue; }
      let value = v.replace(new RegExp(`vm-${src.vmid}-cloudinit`), `vm-${newid}-cloudinit`)
        .replace(new RegExp(`base-${src.vmid}-disk-`), `vm-${newid}-disk-`);
      if (storage && /^(scsi|virtio|sata|ide)\d+$/.test(k) && !value.includes('media=cdrom')) {
        value = value.replace(/^[^:]+:/, `${storage}:`);
      }
      if (k === 'net0') {
        macSeq += 1;
        value = value.replace(/^([a-z0-9]+)=[0-9A-F:]{17}/i, `$1=BC:24:11:AA:BC:${macSeq.toString(16).toUpperCase().padStart(2, '0')}`);
      }
      config[k] = value;
    }
    // A clone is not a template: PVE writes no `template` line into its config.
    delete config.template;
    config.name = name;
    return config;
  }

  function route(method, p, query, form) {
    const seg = p.replace(/^\/api2\/json/, '').split('/').filter(Boolean).map(decodeURIComponent);
    const at = (i) => seg[i];
    const n = seg.length;
    if (method === 'GET' && n === 1 && at(0) === 'version') {
      return { data: { version, release: version.split('.').slice(0, 2).join('.'), repoid: 'fake' } };
    }
    if (method === 'GET' && n === 1 && at(0) === 'nodes') return { data: nodes.map((node) => ({ node, status: 'online' })) };
    if (method === 'GET' && n === 2 && at(0) === 'cluster' && at(1) === 'resources') return { data: resourceRows(query.get('type')) };
    if (method === 'GET' && n === 2 && at(0) === 'cluster' && at(1) === 'nextid') return { data: String(nextFreeId()) };
    // The calling token's own privileges, keyed by the path asked for.
    if (method === 'GET' && n === 2 && at(0) === 'access' && at(1) === 'permissions') {
      return { data: { [query.get('path') || '/']: { ...privileges } } };
    }
    if (method === 'POST' && n === 3 && at(0) === 'cluster' && at(1) === 'ha' && at(2) === 'resources') {
      const sid = form.get('sid') || '';
      const guest = /^vm:\d+$/.test(sid) ? guests.get(Number(sid.slice(3))) : null;
      if (!guest || guest.template) return { status: 500, message: `unable to add HA resource '${sid}': no such guest` };
      if (haResources.has(sid)) return { status: 500, message: `resource ID '${sid}' already defined` };
      haResources.set(sid, { sid, state: form.get('state') || 'started', comment: form.get('comment') || '' });
      return { data: null };
    }
    if (at(0) !== 'nodes' || !nodes.includes(at(1))) return null;
    const node = at(1);
    if (method === 'GET' && n === 3 && at(2) === 'storage') return { data: storages() };
    if (method === 'GET' && n === 3 && at(2) === 'network') return { data: [{ iface: 'vmbr0', type: 'bridge', active: 1 }] };
    if (method === 'GET' && n === 5 && at(2) === 'tasks' && at(4) === 'status') {
      return { data: { upid: at(3), node, status: 'stopped', exitstatus: 'OK' } };
    }
    if (method === 'GET' && n === 5 && at(2) === 'tasks' && at(4) === 'log') {
      return { data: Number(query.get('start') || 0) > 0 ? [] : [{ n: 1, t: 'TASK OK' }] };
    }
    if (method === 'GET' && n === 3 && at(2) === 'lxc') return { data: [] };
    if (method === 'GET' && n === 3 && at(2) === 'qemu') {
      return { data: [...guests.values()].filter((g) => g.node === node).map((g) => ({ vmid: g.vmid, name: g.name, status: g.status, template: g.template })) };
    }
    if (at(2) !== 'qemu' || n < 5) return null;
    const vmid = Number(at(3));
    const guest = guests.get(vmid);
    // PVE answers a guest call on the wrong node as a missing config file.
    if (!guest || guest.node !== node) return { status: 500, message: `Configuration file 'nodes/${node}/qemu-server/${at(3)}.conf' does not exist` };
    const action = seg.slice(4).join('/');
    if (method === 'GET' && action === 'config') return { data: { ...guest.config, digest: 'fake' } };
    if (method === 'PUT' && action === 'config') {
      for (const [k, v] of form) guest.config[k] = v;
      return { data: null };
    }
    if (method === 'POST' && action === 'clone') {
      const newid = Number(form.get('newid'));
      if (!guest.template || !Number.isInteger(newid) || guests.has(newid)) return { status: 500, message: 'clone refused' };
      const target = form.get('target') || node;
      if (!nodes.includes(target)) return { status: 500, message: `no such node '${target}'` };
      const name = form.get('name') || `Copy-of-VM-${guest.name}`;
      guests.set(newid, { vmid: newid, name, node: target, template: 0, status: 'stopped', config: cloneConfig(guest, newid, name, form.get('storage')) });
      return { data: upid(node, 'qmclone', vmid) };
    }
    if (method === 'PUT' && action === 'resize') {
      const disk = form.get('disk');
      const value = disk && guest.config[disk];
      if (typeof value !== 'string') return { status: 500, message: `disk '${disk}' does not exist` };
      guest.config[disk] = value.replace(/size=[^,]+/, `size=${form.get('size')}`);
      return { data: upid(node, 'resize', vmid) };
    }
    if (method === 'POST' && action === 'status/start') {
      guest.status = 'running';
      return { data: upid(node, 'qmstart', vmid) };
    }
    if (method === 'GET' && action === 'agent/network-get-interfaces') {
      const mac = /^[a-z0-9]+=([0-9A-F:]{17})/i.exec(String(guest.config.net0 || ''))?.[1];
      const ip = /(?:^|,)ip=(\d+\.\d+\.\d+\.\d+)\/(\d+)/.exec(String(guest.config.ipconfig0 || ''));
      if (guest.status !== 'running' || !mac || !ip) return { data: { result: [] } };
      return { data: { result: [{ name: 'eth0', 'hardware-address': mac.toLowerCase(), 'ip-addresses': [{ 'ip-address-type': 'ipv4', 'ip-address': ip[1], prefix: Number(ip[2]) }] }] } };
    }
    return null;
  }

  const server = https.createServer({ cert: fs.readFileSync(cert), key: fs.readFileSync(key) }, (req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const url = new URL(req.url, 'https://fake-pve');
      requests.push({ method: req.method, path: url.pathname, body });
      const answer = route(req.method, url.pathname, url.searchParams, new URLSearchParams(body));
      if (!answer) {
        res.writeHead(501, `fake PVE has no route for ${req.method} ${url.pathname}`, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: null, message: `fake PVE has no route for ${req.method} ${url.pathname}` }));
        return;
      }
      if (answer.status) {
        res.writeHead(answer.status, answer.message, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: null, message: answer.message }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  let closed = false;
  return {
    endpoint: `127.0.0.1:${port}`,
    requests,
    // What a finished migration leaves: the same guest, listed on another node.
    moveGuest(vmid, node) {
      const guest = guests.get(vmid);
      if (!guest || !nodes.includes(node)) throw new Error(`fake PVE cannot move ${vmid} to ${node}`);
      guest.node = node;
    },
    /** Powers one guest on or off behind Tmuxifier's back ('running' or 'stopped'). */
    setGuestStatus(vmid, status) {
      const guest = guests.get(vmid);
      if (!guest) throw new Error(`fake PVE has no guest ${vmid}`);
      guest.status = status;
    },
    setTokenPrivileges(next) { privileges = { ...next }; },
    haResources: () => [...haResources.values()],
    // An HA resource the cluster already holds, as a stale entry for a reused vmid is.
    seedHaResource(sid) { haResources.set(sid, { sid, state: 'started', comment: '' }); },
    async close() {
      if (closed) return;
      closed = true;
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
