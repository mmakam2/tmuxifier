import { test, expect, beforeEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildServer } from '../src/server/server.js';
import { createStore } from '../src/server/store.js';
import { createDeviceStore } from '../src/server/deviceStore.js';
import { hashPassword } from '../src/server/auth.js';
import { createProxmoxInventory } from '../src/server/proxmoxInventory.js';

let app, dir, templatesCalls, pveCalls, pve, store;

// What the fake cluster answers. Reset for every test; a test overrides a field
// (or makes a method throw) to shape the cluster it asks about.
function freshPve() {
  return {
    storages: [
      { storage: 'ceph', content: 'images,rootdir', shared: 1 },
      { storage: 'local', content: 'iso,vztmpl' },
    ],
    resources: [{ type: 'qemu', template: 1, vmid: 9000, name: 'ubuntu-2604-cloud', node: 'pve-a' }],
    configs: {
      9000: {
        boot: 'order=scsi0',
        scsi0: 'ceph:base-9000-disk-0,discard=on,size=3584M',
        ide2: 'ceph:vm-9000-cloudinit,media=cdrom',
        net0: 'virtio=BC:24:11:AA:BB:CC,bridge=vmbr0',
        cpu: 'host',
        agent: 'enabled=1',
        efidisk0: 'ceph:base-9000-disk-1,efitype=4m,size=1M',
        tpmstate0: 'ceph:base-9000-disk-2,size=4M,version=v2.0',
      },
    },
    fail: {},
  };
}

async function build(configExtra = {}) {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tmuxifier-pvr-'));
  templatesCalls = [];
  pveCalls = [];
  pve = freshPve();
  const config = {
    bindAddress: '127.0.0.1', port: 0, hostKeyPolicy: 'accept-new', graceSeconds: 45,
    passwordHash: await hashPassword('pw'), cookieSecret: 'test-secret', dataDir: dir,
    localShell: 'none', configPath: path.join(dir, 'config.json'), ...configExtra,
  };
  const sessions = { open() {}, attach() {}, write() {}, resize() {}, detach() {}, close() {}, onExit() {} };
  const statusChecker = { checkBox: async () => ({ reachable: true }), listSessions: async () => ({ reachable: true, sessions: [] }) };
  const host = { id: 'h1', name: 'lab', endpoint: 'pve.example.com:8006', tokenId: 't@pam!x', tokenSecret: 's', verifyMode: 'insecure' };
  const proxmoxStore = {
    getHost: async () => host,
    listHosts: async () => [{ id: host.id, name: host.name, endpoint: host.endpoint }],
  };
  // Every method records its call before it can fail, so a test can assert that
  // PVE was never asked.
  const call = (name, args, answer) => {
    pveCalls.push([name, ...args]);
    if (pve.fail[name]) throw new Error(pve.fail[name]);
    return answer();
  };
  const makeProxmoxClient = () => ({
    templates: async (node, storage) => { templatesCalls.push([node, storage]); return []; },
    storages: async (node) => call('storages', [node], () => pve.storages),
    clusterResources: async () => call('clusterResources', [], () => pve.resources),
    guestConfig: async (kind, node, vmid) => call('guestConfig', [kind, node, vmid], () => pve.configs[vmid] ?? {}),
  });
  store = createStore({ dataDir: dir });
  return buildServer({
    config, store, sessions, statusChecker, proxmoxStore,
    deviceStore: createDeviceStore({ dataDir: dir }),
    makeProxmoxClient,
    // The real inventory over the same fake cluster: the link route's whole point is
    // what it writes to the store.
    proxmoxInventory: createProxmoxInventory({ proxmoxStore, makeClient: makeProxmoxClient, boxStore: store, log: () => {} }),
  });
}

async function authed(a) {
  const res = await a.inject({ method: 'POST', url: '/api/login', payload: { password: 'pw' } });
  const c = res.cookies.find((x) => x.name === 'tmuxifier_session');
  return { cookie: `${c.name}=${c.value}` };
}

const get = async (url) => app.inject({ method: 'GET', url, headers: await authed(app) });

beforeEach(async () => { app = await build(); });

test('templates without ?storage is a 400, not a confusing upstream 502', async () => {
  const h = await authed(app);
  const res = await app.inject({ method: 'GET', url: '/api/proxmox/hosts/h1/nodes/n1/templates', headers: h });
  expect(res.statusCode).toBe(400);
  expect(templatesCalls).toHaveLength(0); // never reaches PVE with /storage/undefined/content
  const ok = await app.inject({ method: 'GET', url: '/api/proxmox/hosts/h1/nodes/n1/templates?storage=local', headers: h });
  expect(ok.statusCode).toBe(200);
  expect(templatesCalls).toEqual([['n1', 'local']]);
});

test('HSTS is sent whenever the session cookie is Secure (local TLS counts), not only for an https publicUrl', async () => {
  const secure = await build({ secureCookie: true });
  const res = await secure.inject({ method: 'GET', url: '/api/status' });
  expect(res.headers['strict-transport-security']).toContain('max-age');

  const plain = await build({ secureCookie: false });
  const res2 = await plain.inject({ method: 'GET', url: '/api/status' });
  expect(res2.headers['strict-transport-security']).toBeUndefined();
});

test('storage groups include images with the shared flag, and keep rootdir and vztmpl', async () => {
  pve.storages = [
    { storage: 'ceph', content: 'images,rootdir', shared: 1 },
    { storage: 'local', content: 'iso,vztmpl' },
    { storage: 'tank', content: 'rootdir' },
    { storage: 'scratch', content: 'backup' },
  ];
  const res = await get('/api/proxmox/hosts/h1/nodes/pve-a/storage');
  expect(res.statusCode).toBe(200);
  expect(res.json()).toEqual({
    rootdir: [{ storage: 'ceph', content: 'images,rootdir', shared: 1 }, { storage: 'tank', content: 'rootdir' }],
    vztmpl: [{ storage: 'local', content: 'iso,vztmpl' }],
    images: [{ storage: 'ceph', content: 'images,rootdir', shared: 1 }],
  });
  expect(pveCalls).toEqual([['storages', 'pve-a']]);
});

test('storage matches the content list exactly, not as a substring', async () => {
  pve.storages = [{ storage: 'odd', content: 'subimages,rootdirs' }, { storage: 'none' }];
  const res = await get('/api/proxmox/hosts/h1/nodes/pve-a/storage');
  expect(res.json()).toEqual({ rootdir: [], vztmpl: [], images: [] });
});

test('vm-templates lists only well-formed qemu templates, ascending by vmid', async () => {
  pve.resources = [
    { type: 'qemu', template: 1, vmid: 9000, name: 'ubuntu-2604-cloud', node: 'pve-a', maxmem: 4294967296, status: 'stopped' },
    { type: 'qemu', template: 1, vmid: 8000, name: 'debian-13-cloud', node: 'pve-b' },
    { type: 'qemu', template: 0, vmid: 101, name: 'plain-vm', node: 'pve-a' },
    { type: 'qemu', vmid: 102, name: 'no-template-field', node: 'pve-a' },
    { type: 'qemu', template: true, vmid: 103, name: 'truthy-not-one', node: 'pve-a' },
    { type: 'lxc', template: 1, vmid: 200, name: 'ct-template', node: 'pve-a' },
    { type: 'qemu', template: 1, vmid: 9001, name: 'bad name;x', node: 'pve-a' },
    { type: 'qemu', template: 1, vmid: 'x', name: 'string-vmid', node: 'pve-a' },
    { type: 'qemu', template: 1, vmid: '9002', name: 'numeric-string-vmid', node: 'pve-a' },
    { type: 'qemu', template: 1, vmid: 99, name: 'below-range', node: 'pve-a' },
    { type: 'qemu', template: 1, vmid: 1000000000, name: 'above-range', node: 'pve-a' },
    { type: 'qemu', template: 1, vmid: 9003.5, name: 'fractional', node: 'pve-a' },
    { type: 'qemu', template: 1, vmid: 9004, name: 'bad-node', node: 'pve a/../x' },
    { type: 'qemu', template: 1, vmid: 9005, name: 'no-node' },
    { type: 'qemu', template: 1, vmid: 9006, node: 'pve-a' },
    null,
    'a string row',
  ];
  const res = await get('/api/proxmox/hosts/h1/vm-templates');
  expect(res.statusCode).toBe(200);
  expect(res.json()).toEqual([
    { vmid: 8000, name: 'debian-13-cloud', node: 'pve-b' },
    { vmid: 9000, name: 'ubuntu-2604-cloud', node: 'pve-a' },
  ]);
  expect(pveCalls).toEqual([['clusterResources']]);
});

test('vm-templates answers an empty list for a cluster with no template, and a non-array answer', async () => {
  pve.resources = [{ type: 'qemu', template: 0, vmid: 101, name: 'plain-vm', node: 'pve-a' }];
  expect((await get('/api/proxmox/hosts/h1/vm-templates')).json()).toEqual([]);
  pve.resources = { not: 'an array' };
  const res = await get('/api/proxmox/hosts/h1/vm-templates');
  expect(res.statusCode).toBe(200);
  expect(res.json()).toEqual([]);
});

test('vm-templates: a failing cluster read is a 502 carrying the error', async () => {
  pve.fail.clusterResources = 'connect ECONNREFUSED';
  const res = await get('/api/proxmox/hosts/h1/vm-templates');
  expect(res.statusCode).toBe(502);
  expect(res.json()).toEqual({ error: 'connect ECONNREFUSED' });
});

test('vm-template facts: allowlisted values only, the boot disk with its storage shared flag', async () => {
  pve.resources[0].maxmem = 4294967296; // cluster fields outside the allowlist never ship
  const res = await get('/api/proxmox/hosts/h1/vm-templates/9000');
  expect(res.statusCode).toBe(200);
  expect(res.json()).toEqual({
    vmid: 9000, name: 'ubuntu-2604-cloud', node: 'pve-a', cpu: 'host', cloudInit: true, agent: true,
    bootDisk: { key: 'scsi0', storage: 'ceph', sizeGiB: 3.5, shared: true },
  });
  // The config is read on the template's own node, with a numeric vmid.
  expect(pveCalls).toEqual([['clusterResources'], ['guestConfig', 'qemu', 'pve-a', 9000], ['storages', 'pve-a']]);
});

test('vm-template facts: a boot disk on node-local storage is not shared', async () => {
  pve.configs[9000].scsi0 = 'local-lvm:base-9000-disk-0,size=32G';
  pve.storages = [{ storage: 'local-lvm', content: 'images,rootdir' }, { storage: 'ceph', content: 'images', shared: 1 }];
  const res = await get('/api/proxmox/hosts/h1/vm-templates/9000');
  expect(res.json().bootDisk).toEqual({ key: 'scsi0', storage: 'local-lvm', sizeGiB: 32, shared: false });
});

test('vm-template facts: a boot disk whose storage the node does not list is not shared', async () => {
  pve.storages = [{ storage: 'local', content: 'iso,vztmpl' }];
  const res = await get('/api/proxmox/hosts/h1/vm-templates/9000');
  expect(res.statusCode).toBe(200);
  expect(res.json().bootDisk).toEqual({ key: 'scsi0', storage: 'ceph', sizeGiB: 3.5, shared: false });
});

test('vm-template facts: a bare template reads cpu null, no cloud-init, no agent, no boot disk', async () => {
  pve.configs[9000] = { name: 'x', memory: 2048, boot: 'order=net0', net0: 'virtio=BC:24:11:AA:BB:CC,bridge=vmbr0' };
  const res = await get('/api/proxmox/hosts/h1/vm-templates/9000');
  expect(res.statusCode).toBe(200);
  expect(res.json()).toEqual({
    vmid: 9000, name: 'ubuntu-2604-cloud', node: 'pve-a', cpu: null, cloudInit: false, agent: false, bootDisk: null,
  });
  // Nothing to look the storage up for, so the node's storages are never read.
  expect(pveCalls.map((c) => c[0])).toEqual(['clusterResources', 'guestConfig']);
});

test('vm-template facts: a cpu or agent value outside the allowlist reads as absent, never echoed', async () => {
  pve.configs[9000].cpu = 'host;rm -rf /';
  pve.configs[9000].agent = '0';
  const body = (await get('/api/proxmox/hosts/h1/vm-templates/9000')).json();
  expect(body.cpu).toBeNull();
  expect(body.agent).toBe(false);
  expect(JSON.stringify(body)).not.toContain('rm -rf');
});

test('vm-template facts: a non-numeric or out-of-range vmid is a 400 before PVE is asked', async () => {
  for (const vmid of ['9000%2F..', 'abc', '12', '1234567890', '99a', '000', '099', '9000.5']) {
    const res = await get(`/api/proxmox/hosts/h1/vm-templates/${vmid}`);
    expect(res.statusCode, vmid).toBe(400);
  }
  expect(pveCalls).toHaveLength(0);
});

test('vm-template facts: a vmid that is not a template of this cluster is a 404 and its config is never read', async () => {
  pve.resources = [
    { type: 'qemu', template: 1, vmid: 9000, name: 'ubuntu-2604-cloud', node: 'pve-a' },
    { type: 'qemu', template: 0, vmid: 101, name: 'plain-vm', node: 'pve-a' },
    { type: 'lxc', template: 1, vmid: 200, name: 'ct-template', node: 'pve-a' },
    { type: 'qemu', template: 1, vmid: 9001, name: 'bad name;x', node: 'pve-a' },
    { type: 'qemu', template: 1, vmid: 9004, name: 'bad-node', node: 'pve a/../x' },
  ];
  for (const vmid of [101, 200, 9001, 9004, 777]) {
    const res = await get(`/api/proxmox/hosts/h1/vm-templates/${vmid}`);
    expect(res.statusCode, String(vmid)).toBe(404);
  }
  expect(pveCalls.map((c) => c[0])).toEqual(Array(5).fill('clusterResources'));
});

test('vm-template facts: a failing config or storage read is a 502', async () => {
  pve.fail.guestConfig = 'no such guest';
  const config = await get('/api/proxmox/hosts/h1/vm-templates/9000');
  expect(config.statusCode).toBe(502);
  expect(config.json()).toEqual({ error: 'no such guest' });

  pve.fail = { storages: 'storage offline' };
  const storage = await get('/api/proxmox/hosts/h1/vm-templates/9000');
  expect(storage.statusCode).toBe(502);
  expect(storage.json()).toEqual({ error: 'storage offline' });
});

// A box linked to VM 131, which the store believes is on pve-a.
async function linkedBox({ node = 'pve-a' } = {}) {
  const box = await store.addBox({ label: 'vm1', host: '192.168.1.10' });
  await store.setProxmoxLink(box.id, { hostId: 'h1', node, vmid: 131, kind: 'qemu', endpoint: 'pve.example.com:8006' });
  pve.configs[131] = { net0: 'virtio=BC:24:11:00:00:01,bridge=vmbr0' };
  return box;
}
const vm131 = (fields) => ({ type: 'qemu', vmid: 131, name: 'vm1', node: 'pve-a', status: 'running', ...fields });

test('a box link read follows a migrated guest at once, before any sweep has', async () => {
  const box = await linkedBox();
  pve.resources = [vm131({ node: 'pve-b' })];
  // Nothing has swept: the box list still names the node the guest left.
  expect((await store.getBox(box.id)).proxmox.node).toBe('pve-a');

  const res = await get(`/api/boxes/${box.id}/proxmox`);
  expect(res.statusCode).toBe(200);
  expect(res.json().link).toMatchObject({ hostId: 'h1', node: 'pve-b', vmid: 131, kind: 'qemu' });
  expect(res.json().guest).toMatchObject({
    boxId: box.id, hostId: 'h1', hostName: 'lab', node: 'pve-b', vmid: 131, kind: 'qemu',
    containerName: 'vm1', state: 'running', error: null,
  });
  expect((await store.getBox(box.id)).proxmox.node).toBe('pve-b');
});

test('a box link read with nothing moved answers the stored link and the guest as the cluster has it', async () => {
  const box = await linkedBox();
  pve.resources = [vm131({ status: 'stopped' })];
  const res = await get(`/api/boxes/${box.id}/proxmox`);
  expect(res.statusCode).toBe(200);
  expect(res.json().link).toMatchObject({ hostId: 'h1', node: 'pve-a', vmid: 131, kind: 'qemu' });
  expect(res.json().guest).toMatchObject({ node: 'pve-a', state: 'stopped', containerName: 'vm1' });
});

test('a box link read never follows a vmid that changed type: mismatch, and the link is left alone', async () => {
  const box = await linkedBox();
  pve.resources = [{ type: 'lxc', vmid: 131, name: 'stranger', node: 'pve-b', status: 'running' }];
  const res = await get(`/api/boxes/${box.id}/proxmox`);
  expect(res.statusCode).toBe(200);
  expect(res.json().guest.state).toBe('mismatch');
  expect(res.json().link).toMatchObject({ node: 'pve-a', kind: 'qemu' });
  expect((await store.getBox(box.id)).proxmox.node).toBe('pve-a');
});

test('a box link read against a cluster that does not answer keeps the link and says why', async () => {
  const box = await linkedBox();
  pve.fail.clusterResources = 'connect ETIMEDOUT';
  const res = await get(`/api/boxes/${box.id}/proxmox`);
  expect(res.statusCode).toBe(200);
  expect(res.json().link).toMatchObject({ node: 'pve-a' });
  expect(res.json().guest).toMatchObject({ state: 'unknown', error: 'connect ETIMEDOUT' });
});

test('a box link read: an unknown box is a 404, an unlinked one a 409, and PVE is never asked', async () => {
  const plain = await store.addBox({ label: 'plain', host: '192.168.1.11' });
  expect((await get('/api/boxes/nope/proxmox')).statusCode).toBe(404);
  const res = await get(`/api/boxes/${plain.id}/proxmox`);
  expect(res.statusCode).toBe(409);
  expect(res.json()).toEqual({ error: 'box is not linked to Proxmox' });
  expect(pveCalls).toHaveLength(0);
});

test('the new routes need a session: 401 without one', async () => {
  for (const url of ['/api/proxmox/hosts/h1/vm-templates', '/api/proxmox/hosts/h1/vm-templates/9000', '/api/boxes/b1/proxmox']) {
    expect((await app.inject({ method: 'GET', url })).statusCode, url).toBe(401);
  }
  expect(pveCalls).toHaveLength(0);
});

test('a device token cannot read vm-templates or a node\'s storages: browser session only', async () => {
  const enrolled = await app.inject({ method: 'POST', url: '/api/devices/enroll', payload: { password: 'pw', name: 'MCP' } });
  expect(enrolled.statusCode).toBe(200);
  const bearer = { authorization: `Bearer ${enrolled.json().token}` };
  // The token is good: an allowlisted route answers it, so the 403s below are the allowlist.
  expect((await app.inject({ method: 'GET', url: '/api/me', headers: bearer })).statusCode).toBe(200);
  for (const url of ['/api/proxmox/hosts/h1/vm-templates', '/api/proxmox/hosts/h1/vm-templates/9000', '/api/proxmox/hosts/h1/nodes/pve-a/storage', '/api/boxes/b1/proxmox']) {
    const res = await app.inject({ method: 'GET', url, headers: bearer });
    expect(res.statusCode, url).toBe(403);
    expect(res.json()).toEqual({ error: 'browser session required' });
  }
  expect(pveCalls).toHaveLength(0);
});
