import { test, expect, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createProvisionManager, VM_READY_TIMEOUT_MS } from '../src/server/proxmoxProvision.js';
import { createStore } from '../src/server/store.js';

const PRESET_DHCP = {
  id: 'p1', name: 'dev', hostId: 'h1', node: 'pve', template: 'local:vztmpl/x.tar.zst',
  storage: 'local-lvm', diskGiB: 8, cores: 2, memoryMiB: 2048, swapMiB: 512, unprivileged: true,
  features: {}, net: { bridge: 'vmbr0', ipMode: 'dhcp', cidr: null, gateway: null }, dns: {},
  keyIds: ['k1'], onboot: false, startAfterCreate: true, boxDefaults: { user: 'root', sessionName: 'web', tags: [] },
};
const PRESET_STATIC = { ...PRESET_DHCP, id: 'p2', net: { bridge: 'vmbr0', ipMode: 'static', cidr: '192.168.1.50/24', gateway: '192.168.1.1' } };
const HOST = { id: 'h1', endpoint: 'pve.example.com:8006', tokenId: 'user@pam!t', tokenSecret: 'sek', verifyMode: 'pin', fingerprint256: 'AB' };

function makeStore(preset) {
  return {
    getPreset: async (id) => (id === preset.id ? preset : undefined),
    getHost: async () => HOST,
    listKeys: async () => [{ id: 'k1', publicKey: 'ssh-ed25519 AAA you@example.com' }],
    getRootPassword: async () => null,
  };
}
function fakeBoxStore({ conflict = null } = {}) {
  const added = [];
  const addOptions = [];
  const asked = [];
  return {
    added, addOptions, asked,
    uniquenessConflict: async (candidate) => { asked.push(candidate); return conflict; },
    addBox: async (spec, options) => {
      const box = { id: `box-${added.length + 1}`, ...spec };
      added.push(box); addOptions.push(options); return box;
    },
  };
}
// A client whose task always succeeds immediately; interfaces configurable.
function okClient({ ifaces = [{ name: 'eth0', inet: '192.168.1.77/24' }] } = {}) {
  return {
    nextId: async () => '131',
    createLxc: async () => 'UPID:create',
    startGuest: async () => 'UPID:start',
    taskStatus: async () => ({ status: 'stopped', exitstatus: 'OK' }),
    taskLog: async () => [{ n: 1, t: 'creating...' }],
    lxcInterfaces: async () => ifaces,
  };
}
const base = (over = {}) => ({
  boxStore: fakeBoxStore(), load: () => [], save: () => {},
  now: () => '2026-06-26T00:00:00Z', makeId: (() => { let n = 0; return () => `job-${++n}`; })(),
  sleep: async () => {}, pollMs: 0, leaseTimeoutMs: 1000, ...over,
});

test('injects the default host key + all stored keys + the root password into createLxc', async () => {
  let captured;
  const client = { ...okClient(), createLxc: async (_node, params) => { captured = params; return 'UPID:create'; } };
  const store = {
    getPreset: async () => PRESET_STATIC,
    getHost: async () => HOST,
    listKeys: async () => [{ id: 'k1', publicKey: 'ssh-ed25519 ADDED you@example.com' }],
    getRootPassword: async () => 'sekret12',
  };
  const mgr = createProvisionManager(base({ proxmoxStore: store, makeClient: () => client, defaultPublicKey: () => 'ssh-ed25519 HOSTKEY tmuxifier@host' }));
  await mgr._settled((await mgr.createProvision({ presetId: 'p2', hostname: 'dev-01' })).id);
  expect(captured['ssh-public-keys']).toBe('ssh-ed25519 HOSTKEY tmuxifier@host\nssh-ed25519 ADDED you@example.com\n');
  expect(captured.password).toBe('sekret12');
});

test('static preset: create -> start -> link box from the static IP', async () => {
  const boxStore = fakeBoxStore();
  const mgr = createProvisionManager(base({ proxmoxStore: makeStore(PRESET_STATIC), boxStore, makeClient: () => okClient() }));
  const job = await mgr.createProvision({ presetId: 'p2', hostname: 'dev-01' });
  expect(job.status).toBe('running');
  await mgr._settled(job.id);
  const done = mgr.getProvision(job.id);
  expect(done.status).toBe('done');
  expect(done.vmid).toBe(131);
  expect(boxStore.added[0]).toMatchObject({ host: '192.168.1.50', user: 'root', source: 'proxmox', label: 'dev-01' });
  expect(boxStore.added[0].proxmox).toMatchObject({ node: 'pve', vmid: 131, hostId: 'h1' });
  expect(boxStore.addOptions[0]).toEqual({ trustedProxmox: true });
  expect(done.boxId).toBe('box-1');
});

// A collision was only ever discovered by addBox in the link phase — i.e. after
// Proxmox had already built the container — leaving an orphaned guest behind a
// failed job. The whole point of the pre-check is that nothing is created.
test('a hostname colliding with an existing box is refused before any container exists', async () => {
  const boxStore = fakeBoxStore({ conflict: 'box label already exists' });
  const client = { ...okClient(), createLxc: async () => { throw new Error('createLxc must not run'); } };
  const mgr = createProvisionManager(base({ proxmoxStore: makeStore(PRESET_STATIC), boxStore, makeClient: () => client }));

  await expect(mgr.createProvision({ presetId: 'p2', hostname: 'dev-01' })).rejects.toThrow(/label already exists/);
  expect(mgr.listProvisions()).toHaveLength(0); // no job record either — a 400, not a failed job
});

test('the pre-check asks about the hostname as label and a static preset IP as host', async () => {
  const boxStore = fakeBoxStore();
  const mgr = createProvisionManager(base({ proxmoxStore: makeStore(PRESET_STATIC), boxStore, makeClient: () => okClient() }));
  await mgr._settled((await mgr.createProvision({ presetId: 'p2', hostname: 'dev-01' })).id);
  expect(boxStore.asked).toEqual([{ label: 'dev-01', host: '192.168.1.50' }]);
  expect(boxStore.added[0].host).toBe('192.168.1.50'); // the address the check asked about
});

test('the pre-check has no host to ask about when the address is only knowable later', async () => {
  const dhcp = fakeBoxStore();
  const m1 = createProvisionManager(base({ proxmoxStore: makeStore(PRESET_DHCP), boxStore: dhcp, makeClient: () => okClient() }));
  await m1._settled((await m1.createProvision({ presetId: 'p1', hostname: 'dev-01', ip: '192.168.1.99/24' })).id);
  // dhcp discovers a lease and ignores the ip override, so that override must
  // not become the address the check asks about.
  expect(dhcp.asked).toEqual([{ label: 'dev-01', host: null }]);
});

// The fakes above pin the wiring; this pins the wiring to the REAL rule, so the
// pre-check can never drift from the uniqueness addBox actually enforces.
test('against the real box store, a second provision at the same hostname never reaches Proxmox', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tmuxifier-prov-'));
  const boxStore = createStore({ dataDir: dir });
  const created = [];
  const client = { ...okClient(), createLxc: async (_node, params) => { created.push(params.hostname); return 'UPID:create'; } };
  // dhcp: the first box's address is discovered, so only the LABEL collides.
  const mgr = createProvisionManager(base({ proxmoxStore: makeStore(PRESET_DHCP), boxStore, makeClient: () => client }));

  await mgr._settled((await mgr.createProvision({ presetId: 'p1', hostname: 'dev-01' })).id);
  expect((await boxStore.listBoxes()).map((b) => b.label)).toEqual(['dev-01']);

  await expect(mgr.createProvision({ presetId: 'p1', hostname: 'DEV-01' })).rejects.toThrow(/label already exists — nothing was provisioned/);
  expect(created).toEqual(['dev-01']);
  expect(mgr.listProvisions()).toHaveLength(1);
});

test('provision tags are applied to the linked box; absent tags fall back to preset boxDefaults', async () => {
  const tagged = fakeBoxStore();
  const m1 = createProvisionManager(base({ proxmoxStore: makeStore(PRESET_STATIC), boxStore: tagged, makeClient: () => okClient() }));
  await m1._settled((await m1.createProvision({ presetId: 'p2', hostname: 'dev-01', tags: ['prod'] })).id);
  expect(tagged.added[0].tags).toEqual(['prod']);

  const untagged = fakeBoxStore();
  const m2 = createProvisionManager(base({ proxmoxStore: makeStore(PRESET_STATIC), boxStore: untagged, makeClient: () => okClient() }));
  await m2._settled((await m2.createProvision({ presetId: 'p2', hostname: 'dev-02' })).id);
  expect(untagged.added[0].tags).toEqual([]); // PRESET_STATIC boxDefaults.tags is []
});

test('dhcp preset: discovers the leased IP then links the box', async () => {
  const boxStore = fakeBoxStore();
  const mgr = createProvisionManager(base({ proxmoxStore: makeStore(PRESET_DHCP), boxStore, makeClient: () => okClient() }));
  const job = await mgr.createProvision({ presetId: 'p1', hostname: 'dev-02' });
  await mgr._settled(job.id);
  expect(boxStore.added[0].host).toBe('192.168.1.77');
  expect(mgr.getProvision(job.id).status).toBe('done');
});

test('dhcp lease timeout: job still succeeds but defers the box', async () => {
  const boxStore = fakeBoxStore();
  const client = okClient({ ifaces: [] }); // never reports an inet
  const mgr = createProvisionManager(base({ proxmoxStore: makeStore(PRESET_DHCP), boxStore, makeClient: () => client, leaseTimeoutMs: 0 }));
  const job = await mgr.createProvision({ presetId: 'p1', hostname: 'dev-03' });
  await mgr._settled(job.id);
  const done = mgr.getProvision(job.id);
  expect(done.status).toBe('done');
  expect(done.needsHost).toBe(true);
  expect(done.boxId).toBeNull();
  expect(boxStore.added).toHaveLength(0);
});

// An ip override must never redirect a dhcp container's box link: buildNet0
// ignores overrides for dhcp (net0 stays `ip=dhcp`), so an override address is
// never actually the container's — only the DHCP-leased address is.
test('dhcp + ip override: net0 stays dhcp and the box links from the leased address, not the override', async () => {
  const boxStore = fakeBoxStore();
  let captured;
  const client = { ...okClient(), createLxc: async (_node, params) => { captured = params; return 'UPID:create'; } };
  const mgr = createProvisionManager(base({ proxmoxStore: makeStore(PRESET_DHCP), boxStore, makeClient: () => client }));
  const job = await mgr.createProvision({ presetId: 'p1', hostname: 'dev-10', ip: '192.168.1.99/24' });
  await mgr._settled(job.id);
  const done = mgr.getProvision(job.id);
  expect(done.status).toBe('done');
  expect(captured.net0).toContain('ip=dhcp');
  expect(boxStore.added[0].host).toBe('192.168.1.77');
  expect(boxStore.added[0].host).not.toBe('192.168.1.99');
});

test('a failed create task marks the job error', async () => {
  const client = { ...okClient(), taskStatus: async () => ({ status: 'stopped', exitstatus: 'volume create failed' }) };
  const mgr = createProvisionManager(base({ proxmoxStore: makeStore(PRESET_DHCP), makeClient: () => client }));
  const job = await mgr.createProvision({ presetId: 'p1', hostname: 'dev-04' });
  await mgr._settled(job.id);
  const done = mgr.getProvision(job.id);
  expect(done.status).toBe('error');
  expect(done.error).toMatch(/volume create failed/);
});

test('task log is capped at maxLogBytes', async () => {
  const client = { ...okClient(), taskLog: async () => [{ n: 1, t: 'x'.repeat(100) }] };
  const mgr = createProvisionManager(base({ proxmoxStore: makeStore(PRESET_STATIC), makeClient: () => client, maxLogBytes: 10 }));
  const job = await mgr.createProvision({ presetId: 'p2', hostname: 'dev-06' });
  await mgr._settled(job.id);
  expect(mgr.getProvision(job.id).log.length).toBeLessThanOrEqual(10);
});

test('a legacy persisted cancelled job stays terminal at reconciliation (cancel API removed)', () => {
  const mgr = createProvisionManager(base({
    proxmoxStore: makeStore(PRESET_DHCP),
    load: () => [{ id: 'legacy', status: 'cancelled', phase: 'create', createdAt: '2026-06-25T00:00:00Z' }],
  }));
  expect(mgr.getProvision('legacy').status).toBe('cancelled'); // not flipped to interrupted
});

test('startup reconciliation flips a persisted running job to interrupted', () => {
  const saved = [];
  const mgr = createProvisionManager(base({
    proxmoxStore: makeStore(PRESET_DHCP),
    load: () => [{ id: 'old', status: 'running', phase: 'create', createdAt: '2026-06-25T00:00:00Z' }],
    save: (jobs) => saved.push(jobs),
  }));
  expect(mgr.getProvision('old').status).toBe('interrupted');
  expect(saved[0][0].status).toBe('interrupted');
});

// One network blip or pveproxy restart during the minutes-long create/start
// poll used to throw straight out of pollTask — the job was marked error while
// the LXC kept creating on PVE (orphaned container, misleading outcome). Only
// N consecutive taskStatus failures count as a real outage.
test('transient taskStatus failures during the poll do not fail the job', async () => {
  let calls = 0;
  const client = {
    ...okClient(),
    taskStatus: async () => {
      calls += 1;
      if (calls === 2 || calls === 3) throw new Error('pveproxy restarting');
      return { status: 'stopped', exitstatus: 'OK' };
    },
  };
  const boxStore = fakeBoxStore();
  const mgr = createProvisionManager(base({ proxmoxStore: makeStore(PRESET_STATIC), boxStore, makeClient: () => client }));
  const job = await mgr.createProvision({ presetId: 'p2', hostname: 'dev-07' });
  await mgr._settled(job.id);
  expect(mgr.getProvision(job.id).status).toBe('done');
  expect(boxStore.added).toHaveLength(1); // the box still got linked
});

test('persistent taskStatus failures fail the job once the tolerance is exhausted', async () => {
  let calls = 0;
  const client = { ...okClient(), taskStatus: async () => { calls += 1; throw new Error('connect ECONNREFUSED'); } };
  const mgr = createProvisionManager(base({ proxmoxStore: makeStore(PRESET_STATIC), makeClient: () => client, maxPollFailures: 3 }));
  const job = await mgr.createProvision({ presetId: 'p2', hostname: 'dev-08' });
  await mgr._settled(job.id);
  const done = mgr.getProvision(job.id);
  expect(done.status).toBe('error');
  expect(done.error).toMatch(/ECONNREFUSED/);
  expect(calls).toBe(3); // gave up after exactly the tolerance, not the task timeout
});

test('a success between failures resets the consecutive-failure count', async () => {
  let calls = 0;
  const client = {
    ...okClient(),
    // fail, fail, ok(running), fail, fail, ok(stopped): never 3 consecutive
    taskStatus: async () => {
      calls += 1;
      if ([1, 2, 4, 5].includes(calls)) throw new Error('blip');
      if (calls === 3) return { status: 'running' };
      return { status: 'stopped', exitstatus: 'OK' };
    },
  };
  const mgr = createProvisionManager(base({
    proxmoxStore: makeStore({ ...PRESET_STATIC, startAfterCreate: false }),
    makeClient: () => client, maxPollFailures: 3,
  }));
  const job = await mgr.createProvision({ presetId: 'p2', hostname: 'dev-09' });
  await mgr._settled(job.id);
  expect(mgr.getProvision(job.id).status).toBe('done');
});

// auto-static: allocate-ip phase reserves a NetBox address before create, and
// rolls the reservation back if the container never materializes.
const PRESET_AUTO = { ...PRESET_DHCP, id: 'p3', net: { bridge: 'vmbr0', ipMode: 'auto-static', cidr: null, gateway: null, vlan: 30 } };

function fakeNetbox({ full = false, failRelease = false } = {}) {
  const calls = [];
  const client = {
    findPrefixByVlan: async (vid) => { calls.push(['find', vid]); return { id: 7, prefix: '192.168.30.0/24' }; },
    allocateIp: async (prefix, fields) => {
      calls.push(['allocate', prefix.id, fields]);
      if (full) throw new Error(`prefix ${prefix.prefix} has no available IPs`);
      return { id: 99, address: '192.168.30.50/24', gateway: '192.168.30.1' };
    },
    releaseIp: async (id) => { calls.push(['release', id]); if (failRelease) throw new Error('netbox down'); },
  };
  return { calls, client };
}
const nbStore = { getSettings: async () => ({ url: 'https://netbox.example.com', tlsMode: 'ca', fingerprint256: null, token: 't' }) };

test('auto-static allocates before create, provisions with the allocated CIDR, and stamps netboxIpId on the link', async () => {
  const { calls, client: netbox } = fakeNetbox();
  const boxStore = fakeBoxStore();
  const createCalls = [];
  const client = { ...okClient(), createLxc: async (node, params) => { createCalls.push(params); return 'UPID:create'; } };
  const m = createProvisionManager({
    proxmoxStore: makeStore(PRESET_AUTO), boxStore, makeClient: () => client,
    netboxStore: nbStore, makeNetboxClient: () => netbox,
    load: () => [], save: () => {},
  });
  const j = await m.createProvision({ presetId: 'p3', hostname: 'dev-01' });
  await m._settled(j.id);
  const done = m.getProvision(j.id);
  expect(done.status).toBe('done');
  expect(done.netboxIpId).toBe(99);
  expect(calls[0]).toEqual(['find', 30]);
  expect(calls[1][2]).toEqual({ status: 'active', description: 'tmuxifier: dev-01', dns_name: 'dev-01' });
  expect(createCalls[0].net0).toContain('ip=192.168.30.50/24');
  expect(createCalls[0].net0).toContain('gw=192.168.30.1'); // inferred, not from the preset
  expect(done.gateway).toBe('192.168.30.1');
  expect(done.log).toContain('gw 192.168.30.1');
  expect(boxStore.added[0].host).toBe('192.168.30.50');
  expect(boxStore.added[0].proxmox.netboxIpId).toBe(99);
  expect(calls.some((c) => c[0] === 'release')).toBe(false);
});

test('a configured dnsSuffix lands on the allocated record as hostname.suffix', async () => {
  const { calls, client: netbox } = fakeNetbox();
  const suffixStore = { getSettings: async () => ({ url: 'https://netbox.example.com', tlsMode: 'ca', fingerprint256: null, token: 't', dnsSuffix: 'lan.example.com' }) };
  const m = createProvisionManager({
    proxmoxStore: makeStore(PRESET_AUTO), boxStore: fakeBoxStore(), makeClient: () => okClient(),
    netboxStore: suffixStore, makeNetboxClient: () => netbox,
    load: () => [], save: () => {},
  });
  const j = await m.createProvision({ presetId: 'p3', hostname: 'dev-01' });
  await m._settled(j.id);
  expect(m.getProvision(j.id).status).toBe('done');
  expect(calls[1][2]).toEqual({ status: 'active', description: 'tmuxifier: dev-01', dns_name: 'dev-01.lan.example.com' });
});

// A NetBox-recycled IP may still carry a stale known_hosts entry from
// whatever previously lived at that address. Forgetting it before linking
// the box means Tmuxifier never falsely flags the fresh container as a
// spoofed host.
test('provision forgets any stale host key for the new IP before linking the box', async () => {
  const { client: netbox } = fakeNetbox();
  const boxStore = fakeBoxStore();
  const events = [];
  const trackedStore = { ...boxStore, addBox: async (b, o) => { events.push(['addBox', b.host]); return boxStore.addBox(b, o); } };
  const m = createProvisionManager({
    proxmoxStore: makeStore(PRESET_AUTO), boxStore: trackedStore, makeClient: () => okClient(),
    netboxStore: nbStore, makeNetboxClient: () => netbox,
    knownHosts: { forget: async (host, port) => { events.push(['forget', host, port]); return []; } },
    load: () => [], save: () => {},
  });
  const j = await m.createProvision({ presetId: 'p3', hostname: 'dev-01' });
  await m._settled(j.id);
  expect(m.getProvision(j.id).status).toBe('done');
  expect(events).toEqual([['forget', '192.168.30.50', 22], ['addBox', '192.168.30.50']]);
});

test('provision succeeds even when forgetting the host key rejects', async () => {
  const { client: netbox } = fakeNetbox();
  const m = createProvisionManager({
    proxmoxStore: makeStore(PRESET_AUTO), boxStore: fakeBoxStore(), makeClient: () => okClient(),
    netboxStore: nbStore, makeNetboxClient: () => netbox,
    knownHosts: { forget: async () => { throw new Error('boom'); } },
    load: () => [], save: () => {},
  });
  const j = await m.createProvision({ presetId: 'p3', hostname: 'dev-01' });
  await m._settled(j.id);
  expect(m.getProvision(j.id).status).toBe('done');
});

// The DHCP-leased address comes from the PVE API's lxcInterfaces response,
// which isn't otherwise validated until addBox's assertBoxSafe runs. A
// compromised/misbehaving PVE endpoint must not be able to make Tmuxifier
// remove an attacker-chosen known_hosts entry.
test('dhcp discover: a non-IP inet from the PVE API is never passed to known_hosts forget', async () => {
  const boxStore = fakeBoxStore();
  const events = [];
  const client = okClient({ ifaces: [{ name: 'eth0', inet: 'evil.example.com/24' }] });
  const mgr = createProvisionManager(base({
    proxmoxStore: makeStore(PRESET_DHCP), boxStore, makeClient: () => client,
    knownHosts: { forget: async (host, port) => { events.push(['forget', host, port]); return []; } },
  }));
  const job = await mgr.createProvision({ presetId: 'p1', hostname: 'dev-11' });
  await mgr._settled(job.id);
  const done = mgr.getProvision(job.id);
  expect(done.status).toBe('done');
  expect(events).toEqual([]); // never forget based on an unvalidated discovered hostname
  expect(boxStore.added[0].host).toBe('evil.example.com'); // link phase still proceeds unaffected
});

test('a legacy auto-static preset with a stored gateway still uses the inferred one', async () => {
  const { client: netbox } = fakeNetbox();
  const createCalls = [];
  const client = { ...okClient(), createLxc: async (node, params) => { createCalls.push(params); return 'UPID:create'; } };
  const legacy = { ...PRESET_AUTO, net: { ...PRESET_AUTO.net, gateway: '192.168.30.254' } };
  const m = createProvisionManager({
    proxmoxStore: makeStore(legacy), boxStore: fakeBoxStore(), makeClient: () => client,
    netboxStore: nbStore, makeNetboxClient: () => netbox,
    load: () => [], save: () => {},
  });
  const j = await m.createProvision({ presetId: 'p3', hostname: 'dev-01' });
  await m._settled(j.id);
  expect(m.getProvision(j.id).status).toBe('done');
  expect(createCalls[0].net0).toContain('gw=192.168.30.1');       // inferred wins
  expect(createCalls[0].net0).not.toContain('gw=192.168.30.254'); // stored legacy value ignored
});

// Fail fast: an auto-static preset is rejected at createProvision time when
// NetBox is not configured — no job may be created or persisted. The
// allocate-ip phase check stays as a backstop for settings cleared mid-job.
test('auto-static without NetBox settings rejects before a job exists', async () => {
  const saves = [];
  const m = createProvisionManager(base({
    proxmoxStore: makeStore(PRESET_AUTO), makeClient: () => okClient(),
    save: (list) => saves.push(list),
  }));
  await expect(m.createProvision({ presetId: 'p3', hostname: 'dev-01' }))
    .rejects.toThrow(/auto-static requires the NetBox integration/);
  expect(m.listProvisions()).toEqual([]);
  expect(saves.flat()).toEqual([]); // nothing persisted either
});

test('a create failure releases the reserved IP and the job errors', async () => {
  const { calls, client: netbox } = fakeNetbox();
  const client = { ...okClient(), createLxc: async () => { throw new Error('storage full'); } };
  const m = createProvisionManager({
    proxmoxStore: makeStore(PRESET_AUTO), boxStore: fakeBoxStore(), makeClient: () => client,
    netboxStore: nbStore, makeNetboxClient: () => netbox,
    load: () => [], save: () => {},
  });
  const j = await m.createProvision({ presetId: 'p3', hostname: 'dev-01' });
  await m._settled(j.id);
  const done = m.getProvision(j.id);
  expect(done.status).toBe('error');
  expect(calls.at(-1)).toEqual(['release', 99]);
  expect(done.log).toContain('released NetBox ip 99');
});

test('an unusable NetBox address aborts before create and releases the reservation', async () => {
  const calls = [];
  const netbox = {
    findPrefixByVlan: async (vid) => { calls.push(['find', vid]); return { id: 7, prefix: '192.168.30.0/24' }; },
    allocateIp: async (prefix, fields) => { calls.push(['allocate', prefix.id, fields]); return { id: 99, address: 'not-a-cidr' }; },
    releaseIp: async (id) => { calls.push(['release', id]); },
  };
  const createCalls = [];
  const client = { ...okClient(), createLxc: async () => { createCalls.push(1); return 'UPID:create'; } };
  const m = createProvisionManager({
    proxmoxStore: makeStore(PRESET_AUTO), boxStore: fakeBoxStore(), makeClient: () => client,
    netboxStore: nbStore, makeNetboxClient: () => netbox,
    load: () => [], save: () => {},
  });
  const j = await m.createProvision({ presetId: 'p3', hostname: 'dev-01' });
  await m._settled(j.id);
  const done = m.getProvision(j.id);
  expect(done.status).toBe('error');
  expect(done.error).toMatch(/unusable address/);
  expect(createCalls).toHaveLength(0);
  expect(calls.at(-1)).toEqual(['release', 99]);
});

test('a prefix failure aborts before any container is created', async () => {
  const netbox = { findPrefixByVlan: async () => { throw new Error('no NetBox prefix for VLAN 30'); } };
  const createCalls = [];
  const client = { ...okClient(), createLxc: async () => { createCalls.push(1); return 'UPID:create'; } };
  const m = createProvisionManager({
    proxmoxStore: makeStore(PRESET_AUTO), boxStore: fakeBoxStore(), makeClient: () => client,
    netboxStore: nbStore, makeNetboxClient: () => netbox,
    load: () => [], save: () => {},
  });
  const j = await m.createProvision({ presetId: 'p3', hostname: 'dev-01' });
  await m._settled(j.id);
  expect(m.getProvision(j.id).status).toBe('error');
  expect(m.getProvision(j.id).error).toContain('no NetBox prefix');
  expect(createCalls).toHaveLength(0);
});

test('unconfigured NetBox fails fast with the settings-modal message', async () => {
  const m = createProvisionManager({
    proxmoxStore: makeStore(PRESET_AUTO), boxStore: fakeBoxStore(), makeClient: okClient,
    netboxStore: { getSettings: async () => null },
    load: () => [], save: () => {},
  });
  await expect(m.createProvision({ presetId: 'p3', hostname: 'dev-01' }))
    .rejects.toThrow(/configure it in Settings/);
  expect(m.listProvisions()).toEqual([]);
});

// The allocate-ip phase re-checks settings as a backstop: clearing NetBox
// between the accepted request and the phase running errors the job.
test('settings cleared after the request still error in the allocate-ip phase', async () => {
  let calls = 0;
  const m = createProvisionManager({
    proxmoxStore: makeStore(PRESET_AUTO), boxStore: fakeBoxStore(), makeClient: okClient,
    netboxStore: { getSettings: async () => (++calls === 1 ? nbStore.getSettings() : null) },
    makeNetboxClient: () => fakeNetbox().client,
    load: () => [], save: () => {},
  });
  const j = await m.createProvision({ presetId: 'p3', hostname: 'dev-01' });
  await m._settled(j.id);
  expect(m.getProvision(j.id).status).toBe('error');
  expect(m.getProvision(j.id).error).toContain('configure it in Settings');
});

test('dhcp and static presets never touch the NetBox client', async () => {
  let touched = 0;
  const m = createProvisionManager({
    proxmoxStore: makeStore(PRESET_STATIC), boxStore: fakeBoxStore(), makeClient: okClient,
    netboxStore: nbStore, makeNetboxClient: () => { touched += 1; return {}; },
    load: () => [], save: () => {},
  });
  const j = await m.createProvision({ presetId: 'p2', hostname: 'dev-01' });
  await m._settled(j.id);
  expect(m.getProvision(j.id).status).toBe('done');
  expect(touched).toBe(0);
});

test('startSetup is fired on link with the linked box and stored setupOptions', async () => {
  const started = [];
  const boxStore = fakeBoxStore();
  const mgr = createProvisionManager(base({
    proxmoxStore: makeStore(PRESET_STATIC),
    boxStore,
    makeClient: () => okClient(),
    startSetup: (box, options, opts) => started.push({ box, options, opts }),
  }));
  const job = await mgr.createProvision({ presetId: 'p2', hostname: 'dev-01', setupOptions: { ohMyTmux: true, tools: ['git'] } });
  await mgr._settled(job.id);
  expect(started).toHaveLength(1);
  expect(started[0].box).toBe(boxStore.added[0]);         // the just-linked box
  expect(started[0].options).toEqual({ ohMyTmux: true, tools: ['git'] });
  expect(started[0].opts).toEqual({ waitForSsh: true });
});

test('no setupOptions -> startSetup is not called', async () => {
  const started = [];
  const mgr = createProvisionManager(base({
    proxmoxStore: makeStore(PRESET_STATIC), boxStore: fakeBoxStore(),
    makeClient: () => okClient(), startSetup: () => started.push(1),
  }));
  await mgr._settled((await mgr.createProvision({ presetId: 'p2', hostname: 'dev-01' })).id);
  expect(started).toHaveLength(0);
});

test('the in-memory job map prunes terminal jobs past maxJobs, like the persisted file', async () => {
  const mgr = createProvisionManager(base({
    proxmoxStore: makeStore(PRESET_STATIC), makeClient: () => okClient(), maxJobs: 2,
  }));
  for (const name of ['dev-01', 'dev-02', 'dev-03']) {
    await mgr._settled((await mgr.createProvision({ presetId: 'p2', hostname: name })).id);
  }
  const listed = mgr.listProvisions();
  expect(listed).toHaveLength(2);
  expect(listed.map((j) => j.hostname)).toEqual(['dev-03', 'dev-02']); // newest kept
});

test('a NetBox settings read/decrypt error surfaces as itself, not as "not configured"', async () => {
  const mgr = createProvisionManager(base({
    proxmoxStore: makeStore(PRESET_AUTO), makeClient: () => okClient(),
    netboxStore: { getSettings: async () => { throw new Error('sealed secret decrypt failed'); } },
  }));
  await expect(mgr.createProvision({ presetId: 'p3', hostname: 'dev-01' }))
    .rejects.toThrow(/decrypt failed/);
  await expect(mgr.createProvision({ presetId: 'p3', hostname: 'dev-02' }))
    .rejects.not.toThrow(/configure it in Settings/);
});

// B10 (2026-07-29 review): the load loop dereferenced j.status with no shape
// guard, and debouncedJsonStore.load() validates only Array.isArray — so a
// provision-jobs.json of `[null]` parses, passes the shape check, is never
// quarantined, and throws a TypeError at module top level. One bad history row
// must never keep the server from booting (fleet.js and setupManager.js both
// carry this guard; the provision manager predated it).
test('a malformed persisted job row is dropped instead of crashing boot', () => {
  const rows = [null, 'nope', 42, { noId: true }, { id: 'p9', status: 'running', createdAt: 'now' }];
  let m;
  expect(() => {
    m = createProvisionManager({
      proxmoxStore: makeStore(PRESET_AUTO), boxStore: fakeBoxStore(), makeClient: () => okClient(),
      load: () => rows, save: () => {},
    });
  }).not.toThrow();
  const kept = m.listProvisions();
  expect(kept.map((j) => j.id)).toEqual(['p9']);
  expect(kept[0].status).toBe('interrupted'); // still reconciled
});

// B3 (2026-07-29 review): the release logic lived only in run()'s catch, so a
// restart between allocate-ip and completion left the address reserved forever —
// no box was linked (deprovision can never reclaim it) and nothing in the UI
// references a leaked netboxIpId. CLAUDE.md promises the reservation is
// "released again on failure or deprovision"; an interrupted job is a failure.
test('startup reconciliation releases the NetBox ip of an interrupted job that never linked a box', async () => {
  const released = [];
  const netbox = { releaseIp: async (id) => { released.push(id); } };
  const nbStore = { getSettings: async () => ({ url: 'https://netbox.example.com', token: 't', tlsMode: 'ca' }) };
  const rows = [{ id: 'p1', status: 'running', createdAt: 'now', netboxIpId: 99, log: '', hostname: 'dev-01' }];

  const m = createProvisionManager({
    proxmoxStore: makeStore(PRESET_AUTO), boxStore: fakeBoxStore(), makeClient: () => okClient(),
    netboxStore: nbStore, makeNetboxClient: () => netbox,
    load: () => rows, save: () => {},
  });
  await m._reconciled();

  expect(released).toEqual([99]);
  const j = m.getProvision('p1');
  expect(j.status).toBe('interrupted');
  expect(j.netboxIpId).toBe(null);
  expect(j.log).toMatch(/released NetBox ip 99/);
});

// A job that got as far as linking a box owns its address through the box: the
// deprovision path releases it, so reconciliation must not pull it out from under
// a container that is now using it.
test('startup reconciliation keeps the NetBox ip of an interrupted job that did link a box', async () => {
  const released = [];
  const netbox = { releaseIp: async (id) => { released.push(id); } };
  const nbStore = { getSettings: async () => ({ url: 'https://netbox.example.com', token: 't', tlsMode: 'ca' }) };
  const rows = [{ id: 'p2', status: 'running', createdAt: 'now', netboxIpId: 77, boxId: 'B1', log: '' }];

  const m = createProvisionManager({
    proxmoxStore: makeStore(PRESET_AUTO), boxStore: fakeBoxStore(), makeClient: () => okClient(),
    netboxStore: nbStore, makeNetboxClient: () => netbox,
    load: () => rows, save: () => {},
  });
  await m._reconciled();

  expect(released).toEqual([]);
  expect(m.getProvision('p2').netboxIpId).toBe(77);
});

// A NetBox that is unreachable at boot must not keep the server from starting.
test('a failing release at reconciliation is logged, never thrown', async () => {
  const netbox = { releaseIp: async () => { throw new Error('netbox down'); } };
  const nbStore = { getSettings: async () => ({ url: 'https://netbox.example.com', token: 't', tlsMode: 'ca' }) };
  const rows = [{ id: 'p3', status: 'running', createdAt: 'now', netboxIpId: 55, log: '' }];

  const m = createProvisionManager({
    proxmoxStore: makeStore(PRESET_AUTO), boxStore: fakeBoxStore(), makeClient: () => okClient(),
    netboxStore: nbStore, makeNetboxClient: () => netbox,
    load: () => rows, save: () => {},
  });
  await expect(m._reconciled()).resolves.toBeUndefined();
  const j = m.getProvision('p3');
  expect(j.netboxIpId).toBe(55); // still recorded, so it can be chased manually
  expect(j.log).toMatch(/could not release NetBox ip 55/);
});

// --- VM presets: clone a template, configure the clone through cloud-init ---

const PRESET_VM = {
  id: 'v1', kind: 'qemu', name: 'ubuntu-vm', hostId: 'h1', node: null, templateVmid: 9000, templateName: 'ubuntu-2604-cloud',
  storage: null, diskGiB: 20, cores: 2, memoryMiB: 2048,
  net: { bridge: 'vmbr0', vlan: 3, ipMode: 'static', cidr: '192.168.1.50/24', gateway: '192.168.1.1' },
  dns: {}, onboot: false, startAfterCreate: true, boxDefaults: { user: 'root', sessionName: 'web', tags: [] },
};
const TEMPLATE_CONFIG = {
  boot: 'order=scsi0', scsi0: 'ceph:base-9000-disk-0,size=4G', ide2: 'ceph:vm-9000-cloudinit,media=cdrom',
  net0: 'virtio=BC:24:11:00:00:01,bridge=vmbr0',
};
const CLONE_CONFIG = {
  net0: 'virtio=BC:24:11:AA:BB:CC,bridge=vmbr9', boot: 'order=scsi0', scsi0: 'ceph:vm-131-disk-0,size=4G',
  ide2: 'ceph:vm-131-cloudinit,media=cdrom',
};
// What the guest agent answers (the Task 4 fixture): the clone's NIC is ens18.
const agentAnswer = (address) => ({ result: [
  { name: 'lo', 'hardware-address': '00:00:00:00:00:00', 'ip-addresses': [{ 'ip-address': '127.0.0.1', 'ip-address-type': 'ipv4' }] },
  { name: 'ens19', 'hardware-address': 'bc:24:11:00:00:01', 'ip-addresses': [{ 'ip-address': '192.168.9.9', 'ip-address-type': 'ipv4' }] },
  { name: 'ens18', 'hardware-address': 'bc:24:11:aa:bb:cc', 'ip-addresses': [
    { 'ip-address': 'fe80::1', 'ip-address-type': 'ipv6' }, { 'ip-address': '169.254.3.4', 'ip-address-type': 'ipv4' },
    { 'ip-address': address, 'ip-address-type': 'ipv4' }] }] });
const AGENT_FIXTURE = agentAnswer('192.168.1.77');

// The writes and the start are recorded in `calls`; the reads in `reads`, and
// every task poll in `polls`, so a test can say on which node each one ran.
// `answers` replaces what a recorded method returns (a function is called, and
// may throw to reject).
function vmClient({ templateNode = 'pve-a', resources, templateConfig = TEMPLATE_CONFIG, cloneConfig = CLONE_CONFIG, answers = {} } = {}) {
  const calls = [];
  const reads = [];
  const polls = [];
  const defaults = { cloneQemu: 'UPID:clone', setQemuConfig: null, resizeQemuDisk: 'UPID:resize', startGuest: 'UPID:start', qemuAgentInterfaces: null, destroyGuest: 'UPID:destroy', addHaResource: null };
  const recorded = Object.fromEntries(Object.keys(defaults).map((name) => [name, async (...args) => {
    calls.push([name, ...args]);
    const answer = Object.hasOwn(answers, name) ? answers[name] : defaults[name];
    return typeof answer === 'function' ? answer(...args) : answer;
  }]));
  const client = {
    ...recorded,
    nextId: async () => '131',
    clusterResources: async () => { reads.push(['clusterResources']); return resources ?? [{ type: 'qemu', vmid: 9000, name: 'ubuntu-2604-cloud', node: templateNode, template: 1 }]; },
    guestConfig: async (kind, node, vmid) => { reads.push(['guestConfig', kind, node, vmid]); return vmid === 9000 ? templateConfig : cloneConfig; },
    // The token's own privileges: Sys.Console on / unless a test answers otherwise.
    tokenPermissions: async (path) => {
      reads.push(['tokenPermissions', path]);
      if (!Object.hasOwn(answers, 'tokenPermissions')) return { '/': { 'Sys.Console': 1 } };
      return typeof answers.tokenPermissions === 'function' ? answers.tokenPermissions(path) : answers.tokenPermissions;
    },
    taskStatus: async (node, upid) => { polls.push([node, upid]); return { status: 'stopped', exitstatus: 'OK' }; },
    taskLog: async () => [],
    createLxc: async () => { calls.push(['createLxc']); return 'UPID:create'; },
    lxcInterfaces: async () => [{ name: 'eth0', inet: '192.168.1.77/24' }],
  };
  return { client, calls, reads, polls };
}
function vmHarness({ preset = PRESET_VM, client: clientOpts = {}, templateNode, resources, ...over } = {}) {
  const { client, calls, reads, polls } = vmClient({ templateNode, resources, ...clientOpts });
  const boxStore = fakeBoxStore();
  const setups = [];
  const mgr = createProvisionManager(base({
    proxmoxStore: makeStore(preset), boxStore, makeClient: () => client,
    startSetup: (...args) => setups.push(args), ...over,
  }));
  return { mgr, client, calls, reads, polls, boxStore, setups };
}
const SETUP = { tools: ['git'] };

test('VM_READY_TIMEOUT_MS is three minutes', () => {
  expect(VM_READY_TIMEOUT_MS).toBe(180000);
});

test('VM preset: clone on the template node, configure, resize, start, link as qemu', async () => {
  const { mgr, calls, reads, polls, boxStore, setups } = vmHarness({ preset: { ...PRESET_VM, node: 'pve-b', diskGiB: 20 } });
  const job = await mgr.createProvision({ presetId: 'v1', hostname: 'dev-01', setupOptions: SETUP });
  await mgr._settled(job.id);
  expect(calls.map((c) => c[0])).toEqual(['cloneQemu', 'setQemuConfig', 'resizeQemuDisk', 'startGuest']);
  expect(calls[0]).toEqual(['cloneQemu', 'pve-a', 9000, { newid: 131, name: 'dev-01', full: 1, target: 'pve-b' }]);
  expect(calls[1][1]).toBe('pve-b');                      // configure runs on the target node
  expect(calls[1][2]).toBe(131);
  expect(calls[1][3]).toMatchObject({ ciupgrade: 0, ipconfig0: 'ip=192.168.1.50/24,gw=192.168.1.1', net0: 'virtio=BC:24:11:AA:BB:CC,bridge=vmbr0,tag=3' });
  expect(calls[1][3].sshkeys).toBe(encodeURIComponent('ssh-ed25519 AAA you@example.com'));
  expect(calls[2]).toEqual(['resizeQemuDisk', 'pve-b', 131, { disk: 'scsi0', size: '20G' }]);
  expect(calls[3]).toEqual(['startGuest', 'qemu', 'pve-b', 131]);
  // the template is read where the cluster says it is, the clone where it landed
  expect(reads).toEqual([['clusterResources'], ['guestConfig', 'qemu', 'pve-a', 9000], ['guestConfig', 'qemu', 'pve-b', 131]]);
  // the clone task is polled on the template's node, every later task on the target
  expect(polls).toEqual([['pve-a', 'UPID:clone'], ['pve-b', 'UPID:resize'], ['pve-b', 'UPID:start']]);
  expect(boxStore.added[0]).toMatchObject({ host: '192.168.1.50', proxmox: { kind: 'qemu', node: 'pve-b', vmid: 131 } });
  expect(setups[0][0]).toBe(boxStore.added[0]);
  expect(setups[0][1]).toEqual(SETUP);
  expect(setups[0][2]).toEqual({ waitForSsh: true, readyTimeoutMs: 180000 });
  expect(mgr.getProvision(job.id)).toMatchObject({ status: 'done', kind: 'qemu', templateNode: 'pve-a', node: 'pve-b' });
  expect(mgr.listProvisions()[0].kind).toBe('qemu');
});

test('a template that moved is cloned from where it is now; no target when the preset names none', async () => {
  const { mgr, calls, polls } = vmHarness({ preset: { ...PRESET_VM, node: null }, templateNode: 'pve-c' });
  const job = await mgr.createProvision({ presetId: 'v1', hostname: 'dev-01' });
  await mgr._settled(job.id);
  expect(calls[0].slice(0, 3)).toEqual(['cloneQemu', 'pve-c', 9000]);
  expect(calls[0][3]).not.toHaveProperty('target');
  expect(calls[1][1]).toBe('pve-c');
  expect(polls[0]).toEqual(['pve-c', 'UPID:clone']);
  expect(mgr.getProvision(job.id)).toMatchObject({ status: 'done', node: 'pve-c', templateNode: 'pve-c' });
});

test('no resize when the preset disk equals the clone', async () => {
  const { mgr, calls, polls } = vmHarness({ preset: { ...PRESET_VM, diskGiB: 4 } });
  const job = await mgr.createProvision({ presetId: 'v1', hostname: 'dev-01' });
  await mgr._settled(job.id);
  expect(mgr.getProvision(job.id).status).toBe('done');
  expect(calls.map((c) => c[0])).toEqual(['cloneQemu', 'setQemuConfig', 'startGuest']);
  expect(polls.map((p) => p[1])).not.toContain('UPID:resize');
});

test('a config write that answers a UPID is polled; one that answers null is not', async () => {
  const { mgr, polls } = vmHarness({ preset: { ...PRESET_VM, diskGiB: 4 }, client: { answers: { setQemuConfig: 'UPID:config' } } });
  const job = await mgr.createProvision({ presetId: 'v1', hostname: 'dev-01' });
  await mgr._settled(job.id);
  expect(mgr.getProvision(job.id).status).toBe('done');
  expect(polls).toEqual([['pve-a', 'UPID:clone'], ['pve-a', 'UPID:config'], ['pve-a', 'UPID:start']]);
});

test('a VM preset with startAfterCreate off is configured and linked but never started', async () => {
  const { mgr, calls, boxStore } = vmHarness({ preset: { ...PRESET_VM, startAfterCreate: false, diskGiB: 4 } });
  const job = await mgr.createProvision({ presetId: 'v1', hostname: 'dev-01' });
  await mgr._settled(job.id);
  expect(calls.map((c) => c[0])).toEqual(['cloneQemu', 'setQemuConfig']);
  expect(boxStore.added[0].host).toBe('192.168.1.50');
});

test.each([
  ['absent', [], /^template VM 9000 was not found on this cluster — nothing was provisioned$/],
  ['a container', [{ type: 'lxc', vmid: 9000, name: 'ubuntu-2604-cloud', node: 'pve-a', template: 1 }], /^guest 9000 is not a template VM — nothing was provisioned$/],
  ['no longer a template', [{ type: 'qemu', vmid: 9000, name: 'ubuntu-2604-cloud', node: 'pve-a' }], /^guest 9000 is not a template VM — nothing was provisioned$/],
  ['renamed', [{ type: 'qemu', vmid: 9000, name: 'other', node: 'pve-a', template: 1 }], /^template VM 9000 is no longer named "ubuntu-2604-cloud" — nothing was provisioned$/],
  ['on a node of an unusable name', [{ type: 'qemu', vmid: 9000, name: 'ubuntu-2604-cloud', node: 'pve a/..', template: 1 }], /^template VM 9000 was not found on this cluster — nothing was provisioned$/],
])('template %s is refused before a job exists', async (_n, rows, msg) => {
  const saves = [];
  const { mgr, calls } = vmHarness({ resources: rows, save: (list) => saves.push(list) });
  await expect(mgr.createProvision({ presetId: 'v1', hostname: 'dev-01' })).rejects.toThrow(msg);
  expect(mgr.listProvisions()).toHaveLength(0);
  expect(saves.flat()).toEqual([]);
  expect(calls).toHaveLength(0);
});

test('a template whose cluster read fails is refused with the PVE message', async () => {
  const { mgr, client, calls } = vmHarness();
  client.clusterResources = async () => { throw new Error('Proxmox token lacks permission (403)'); };
  await expect(mgr.createProvision({ presetId: 'v1', hostname: 'dev-01' }))
    .rejects.toThrow(/^could not read template VM 9000: Proxmox token lacks permission \(403\) — nothing was provisioned$/);
  client.clusterResources = async () => [{ type: 'qemu', vmid: 9000, name: 'ubuntu-2604-cloud', node: 'pve-a', template: 1 }];
  client.guestConfig = async () => { throw new Error('Proxmox API error 500'); };
  await expect(mgr.createProvision({ presetId: 'v1', hostname: 'dev-01' }))
    .rejects.toThrow(/^could not read template VM 9000: Proxmox API error 500 — nothing was provisioned$/);
  expect(mgr.listProvisions()).toHaveLength(0);
  expect(calls).toHaveLength(0);
});

test('template without a cloud-init drive, or bigger than the preset, is refused before a job exists', async () => {
  const cases = [
    [{ ...TEMPLATE_CONFIG, ide2: 'ISOs:iso/cloudinit.iso,media=cdrom' }, /^template VM 9000 has no cloud-init drive — nothing was provisioned$/],
    [{ ...TEMPLATE_CONFIG, scsi0: 'ceph:base-9000-disk-0,size=32G' }, /^preset disk 20 GiB is smaller than the template's 32 GiB — nothing was provisioned$/],
    [{ ...TEMPLATE_CONFIG, scsi0: 'ceph:base-9000-disk-0' }, /^template VM 9000 has no readable boot disk — nothing was provisioned$/],
    [{ ...TEMPLATE_CONFIG, boot: 'order=ide2' }, /^template VM 9000 has no readable boot disk — nothing was provisioned$/],
  ];
  for (const [templateConfig, msg] of cases) {
    const { mgr, calls } = vmHarness({ client: { templateConfig } });
    await expect(mgr.createProvision({ presetId: 'v1', hostname: 'dev-01' })).rejects.toThrow(msg);
    expect(mgr.listProvisions()).toHaveLength(0);
    expect(calls).toHaveLength(0);
  }
});

test('a template with no usable network device is refused before a job exists', async () => {
  const { net0: _dropped, ...noNet0 } = TEMPLATE_CONFIG;
  for (const templateConfig of [noNet0, { ...TEMPLATE_CONFIG, net0: 'virtio' }]) {
    const saves = [];
    const { mgr, calls } = vmHarness({ client: { templateConfig }, save: (list) => saves.push(list) });
    await expect(mgr.createProvision({ presetId: 'v1', hostname: 'dev-01' }))
      .rejects.toThrow(/^template VM 9000 has no network device — nothing was provisioned$/);
    expect(mgr.listProvisions()).toHaveLength(0);
    expect(saves.flat()).toEqual([]);
    expect(calls).toHaveLength(0);
  }
});

test('a template exactly the preset size is accepted', async () => {
  const { mgr } = vmHarness({ preset: { ...PRESET_VM, diskGiB: 4 } });
  const job = await mgr.createProvision({ presetId: 'v1', hostname: 'dev-01' });
  await mgr._settled(job.id);
  expect(mgr.getProvision(job.id).status).toBe('done');
});

const PRESET_VM_DHCP = { ...PRESET_VM, net: { bridge: 'vmbr0', vlan: 3, ipMode: 'dhcp', cidr: null, gateway: null } };

test('dhcp VM: address from the guest agent by the clone MAC; unusable answer means needsHost', async () => {
  const found = vmHarness({ preset: PRESET_VM_DHCP, client: { answers: { qemuAgentInterfaces: AGENT_FIXTURE } } });
  const j1 = await found.mgr.createProvision({ presetId: 'v1', hostname: 'dev-01' });
  await found.mgr._settled(j1.id);
  expect(found.calls[1][3].ipconfig0).toBe('ip=dhcp');
  expect(found.calls.find((c) => c[0] === 'qemuAgentInterfaces')).toEqual(['qemuAgentInterfaces', 'pve-a', 131]);
  expect(found.boxStore.added[0]).toMatchObject({ host: '192.168.1.77', proxmox: { kind: 'qemu', vmid: 131 } });
  expect(found.mgr.getProvision(j1.id)).toMatchObject({ status: 'done', needsHost: false });

  for (const answer of [null, () => { throw new Error('QEMU guest agent is not running'); }, agentAnswer('1.2.3.4; rm')]) {
    const lost = vmHarness({ preset: PRESET_VM_DHCP, leaseTimeoutMs: 0, client: { answers: { qemuAgentInterfaces: answer } } });
    const j2 = await lost.mgr.createProvision({ presetId: 'v1', hostname: 'dev-02' });
    await lost.mgr._settled(j2.id);
    expect(lost.mgr.getProvision(j2.id)).toMatchObject({ status: 'done', needsHost: true, boxId: null });
    expect(lost.boxStore.added).toHaveLength(0);
    expect(lost.setups).toHaveLength(0);
  }
});

test('a failing configure releases the NetBox reservation and names the VM in the log', async () => {
  const { calls: netboxCalls, client: netbox } = fakeNetbox();
  const preset = { ...PRESET_VM, net: { bridge: 'vmbr0', vlan: 3, ipMode: 'auto-static', cidr: null, gateway: null } };
  const { mgr, client, calls } = vmHarness({
    preset, netboxStore: nbStore, makeNetboxClient: () => netbox,
    client: { answers: { setQemuConfig: () => { throw new Error('VM is locked (clone)'); } } },
  });
  const job = await mgr.createProvision({ presetId: 'v1', hostname: 'dev-01' });
  await mgr._settled(job.id);
  const done = mgr.getProvision(job.id);
  expect(done.status).toBe('error');
  expect(done.error).toBe('VM is locked (clone)');
  expect(calls[1][3].ipconfig0).toBe('ip=192.168.30.50/24,gw=192.168.30.1'); // the allocation reached the config
  expect(netboxCalls.at(-1)).toEqual(['release', 99]);
  expect(done.netboxIpId).toBeNull();
  expect(done.log).toContain('# VM vmid 131 may exist on node pve-a');
  expect(done.log).toContain('released NetBox ip 99');
  // Tmuxifier never destroys what it could not finish building.
  expect(typeof client.destroyGuest).toBe('function');
  expect(calls.filter((c) => c[0] === 'destroyGuest')).toEqual([]);
  expect(calls.map((c) => c[0])).toEqual(['cloneQemu', 'setQemuConfig']);
});

test('a VM job that fails before the clone was asked for names no VM', async () => {
  const { mgr } = vmHarness({ client: { answers: { cloneQemu: () => { throw new Error('storage full'); } } } });
  const job = await mgr.createProvision({ presetId: 'v1', hostname: 'dev-01' });
  await mgr._settled(job.id);
  const done = mgr.getProvision(job.id);
  expect(done).toMatchObject({ status: 'error', error: 'storage full' });
  expect(done.log).not.toContain('may exist');
});

test('a clone without a net0 fails the job in configure', async () => {
  const { mgr, calls } = vmHarness({ client: { cloneConfig: { ...CLONE_CONFIG, net0: undefined } } });
  const job = await mgr.createProvision({ presetId: 'v1', hostname: 'dev-01' });
  await mgr._settled(job.id);
  const done = mgr.getProvision(job.id);
  expect(done).toMatchObject({ status: 'error', error: 'cloned VM has no net0', phase: 'configure' });
  expect(calls.map((c) => c[0])).toEqual(['cloneQemu']);
  expect(done.log).toContain('# VM vmid 131 may exist on node pve-a');
});

test('a VM job found in configure after a restart is interrupted and its reservation released', async () => {
  const released = [];
  const netbox = { releaseIp: async (id) => { released.push(id); } };
  const rows = [{ id: 'j1', kind: 'qemu', status: 'running', phase: 'configure', netboxIpId: 77, boxId: null, vmid: 131, node: 'pve-a', templateNode: 'pve-a', log: '', createdAt: 'now' }];
  const { mgr } = vmHarness({ load: () => rows, netboxStore: nbStore, makeNetboxClient: () => netbox });
  await mgr._reconciled();
  expect(released).toEqual([77]);
  const j = mgr.getProvision('j1');
  expect(j.status).toBe('interrupted');
  expect(j.netboxIpId).toBeNull();
});

// A restart in a phase that may have left a VM behind names it, as a failure does.
test.each(['create', 'configure', 'start', 'discover', 'link'])('a VM job interrupted in %s names the VM it may have left', (phase) => {
  const rows = [{ id: 'j1', kind: 'qemu', status: 'running', phase, boxId: null, vmid: 131, node: 'pve-b', templateNode: 'pve-a', log: '', createdAt: 'now' }];
  const { mgr } = vmHarness({ load: () => rows });
  const j = mgr.getProvision('j1');
  expect(j.status).toBe('interrupted');
  expect(j.log).toBe('# VM vmid 131 may exist on node pve-b\n');
});

// The address check runs in `link` after addBox: a restart there leaves a VM that is
// already a box, which must never be named as one to remove.
test('a VM job interrupted in link names the VM only when no box was linked', () => {
  const rows = [
    { id: 'linked', kind: 'qemu', status: 'running', phase: 'link', boxId: 'B1', vmid: 131, node: 'pve-a', log: '', createdAt: 'now' },
    { id: 'unlinked', kind: 'qemu', status: 'running', phase: 'link', boxId: null, vmid: 132, node: 'pve-a', log: '', createdAt: 'now' },
  ];
  const { mgr } = vmHarness({ load: () => rows });
  expect(mgr.getProvision('linked')).toMatchObject({ status: 'interrupted', log: '' });
  expect(mgr.getProvision('unlinked').log).toBe('# VM vmid 132 may exist on node pve-a\n');
});

test('a VM job interrupted before create, a finished one, and a container job name no VM', () => {
  const rows = [
    { id: 'a', kind: 'qemu', status: 'running', phase: 'allocate-ip', vmid: 131, node: 'pve-a', log: '', createdAt: 'now' },
    { id: 'b', kind: 'qemu', status: 'error', phase: 'configure', vmid: 132, node: 'pve-a', log: '', createdAt: 'now' },
    { id: 'c', kind: 'lxc', status: 'running', phase: 'create', vmid: 133, node: 'pve-a', log: '', createdAt: 'now' },
    { id: 'd', status: 'running', phase: 'start', vmid: 134, node: 'pve-a', log: '', createdAt: 'now' },
    { id: 'e', kind: 'qemu', status: 'running', phase: 'configure', vmid: null, node: 'pve-a', log: '', createdAt: 'now' },
  ];
  const { mgr } = vmHarness({ load: () => rows });
  for (const id of ['a', 'b', 'c', 'd', 'e']) expect(mgr.getProvision(id).log).toBe('');
});

test('the address check runs after the box is linked and its setup started', async () => {
  const events = [];
  const boxStore = fakeBoxStore();
  const { mgr } = vmHarness({
    boxStore: { ...boxStore, addBox: async (b, o) => { events.push('link'); return boxStore.addBox(b, o); } },
    startSetup: () => events.push('setup'),
    client: { cloneConfig: AGENT_CLONE, answers: { qemuAgentInterfaces: () => { events.push('agent'); return agentAnswer('192.168.1.60'); } } },
  });
  const created = await mgr.createProvision({ presetId: 'v1', hostname: 'dev-01', setupOptions: SETUP });
  await mgr._settled(created.id);
  const job = mgr.getProvision(created.id);
  expect(events).toEqual(['link', 'setup', 'agent']);
  expect(job).toMatchObject({ status: 'done', boxId: 'box-1' });
  expect(job.log).toContain(`${WARNING}\n`);
  expect(boxStore.added[0].host).toBe('192.168.1.50');
});

// A discovered address that already belongs to another box: the link is going to
// fail at addBox, and that box's host key must not be forgotten on the way.
function conflictingBoxStore(takenHost) {
  const added = [];
  const asked = [];
  return {
    added, asked,
    uniquenessConflict: async (candidate) => { asked.push(candidate); return candidate.host === takenHost ? `box host ${takenHost} already exists` : null; },
    addBox: async (spec) => {
      if (spec.host === takenHost) throw new Error(`box host ${takenHost} already exists`);
      const box = { id: `box-${added.length + 1}`, ...spec }; added.push(box); return box;
    },
  };
}

test('a container whose leased address belongs to another box forgets no host key and fails at the link', async () => {
  const forgot = [];
  const boxStore = conflictingBoxStore('192.168.1.77');
  const mgr = createProvisionManager(base({
    proxmoxStore: makeStore(PRESET_DHCP), boxStore, makeClient: () => okClient(),
    knownHosts: { forget: async (host, port) => { forgot.push([host, port]); return []; } },
  }));
  const job = await mgr.createProvision({ presetId: 'p1', hostname: 'dev-12' });
  await mgr._settled(job.id);
  expect(boxStore.asked).toEqual([{ label: 'dev-12', host: null }, { label: 'dev-12', host: '192.168.1.77' }]);
  expect(forgot).toEqual([]);
  expect(mgr.getProvision(job.id)).toMatchObject({ status: 'error', error: 'box host 192.168.1.77 already exists', boxId: null });
});

test('a VM whose agent-reported address belongs to another box forgets no host key and fails at the link', async () => {
  const forgot = [];
  const boxStore = conflictingBoxStore('192.168.1.77');
  const { mgr } = vmHarness({
    preset: PRESET_VM_DHCP, boxStore,
    knownHosts: { forget: async (host, port) => { forgot.push([host, port]); return []; } },
    client: { answers: { qemuAgentInterfaces: AGENT_FIXTURE } },
  });
  const job = await mgr.createProvision({ presetId: 'v1', hostname: 'dev-13' });
  await mgr._settled(job.id);
  expect(forgot).toEqual([]);
  expect(mgr.getProvision(job.id)).toMatchObject({ status: 'error', error: 'box host 192.168.1.77 already exists', boxId: null });
});

test('a free discovered address is still forgotten before the link', async () => {
  const forgot = [];
  const boxStore = conflictingBoxStore('192.168.1.200');
  const mgr = createProvisionManager(base({
    proxmoxStore: makeStore(PRESET_DHCP), boxStore, makeClient: () => okClient(),
    knownHosts: { forget: async (host, port) => { forgot.push([host, port]); return []; } },
  }));
  const job = await mgr.createProvision({ presetId: 'p1', hostname: 'dev-14' });
  await mgr._settled(job.id);
  expect(forgot).toEqual([['192.168.1.77', 22]]);
  expect(mgr.getProvision(job.id)).toMatchObject({ status: 'done', boxId: 'box-1' });
});

test('a container preset still never clones', async () => {
  const { mgr, calls, reads, boxStore, setups } = vmHarness({ preset: PRESET_STATIC });
  const job = await mgr.createProvision({ presetId: 'p2', hostname: 'dev-01', setupOptions: SETUP });
  await mgr._settled(job.id);
  expect(calls.map((c) => c[0])).toEqual(['createLxc', 'startGuest']);
  expect(calls[1]).toEqual(['startGuest', 'lxc', 'pve', 131]);
  expect(reads).toEqual([]); // no template lookup for a container
  expect(boxStore.added[0].proxmox).toMatchObject({ kind: 'lxc', node: 'pve' });
  expect(setups[0][2]).toEqual({ waitForSsh: true });
  const done = mgr.getProvision(job.id);
  expect(done).toMatchObject({ status: 'done', kind: 'lxc' });
  expect(done).not.toHaveProperty('templateNode');
});

test('a persisted job from before VM support lists as a container job', () => {
  const { mgr } = vmHarness({ load: () => [{ id: 'old', status: 'done', phase: 'done', createdAt: '2026-06-25T00:00:00Z' }] });
  expect(mgr.listProvisions()[0].kind).toBe('lxc');
});

// Address check (spec: "A static address is checked against what the VM actually took").
// The clone config in these four carries `agent: 'enabled=1'` unless the test says otherwise.
const AGENT_CLONE = { ...CLONE_CONFIG, agent: 'enabled=1' };
const WARNING = '# WARNING: the VM came up on 192.168.1.60, not the assigned 192.168.1.50. Its template did not apply the cloud-init network config; see "Preparing a VM template" in the Proxmox guide.';

test('static VM that came up on another address: one warning line, job still done, box at the assigned address', async () => {
  const { mgr, calls, boxStore } = vmHarness({ client: { cloneConfig: AGENT_CLONE, answers: { qemuAgentInterfaces: agentAnswer('192.168.1.60') } } });
  const created = await mgr.createProvision({ presetId: 'v1', hostname: 'dev-01' });
  await mgr._settled(created.id);
  const job = mgr.getProvision(created.id);
  expect(job.status).toBe('done');
  expect(boxStore.added[0].host).toBe('192.168.1.50');
  expect(job.log).toContain(`${WARNING}\n`);
  expect(job.log.split('WARNING')).toHaveLength(2); // exactly one line
  expect(calls.filter((c) => c[0] === 'qemuAgentInterfaces')).toEqual([['qemuAgentInterfaces', 'pve-a', 131]]); // stops at the first answer
});

test('static VM on its assigned address: no warning', async () => {
  const { mgr, calls, boxStore } = vmHarness({ client: { cloneConfig: AGENT_CLONE, answers: { qemuAgentInterfaces: agentAnswer('192.168.1.50') } } });
  const created = await mgr.createProvision({ presetId: 'v1', hostname: 'dev-01' });
  await mgr._settled(created.id);
  const job = mgr.getProvision(created.id);
  expect(job.status).toBe('done');
  expect(calls.some((c) => c[0] === 'qemuAgentInterfaces')).toBe(true);
  expect(job.log).not.toContain('WARNING');
  expect(boxStore.added[0].host).toBe('192.168.1.50');
});

test('no agent in the clone config: the agent is never asked', async () => {
  const { mgr, calls } = vmHarness({ client: { answers: { qemuAgentInterfaces: agentAnswer('192.168.1.60') } } });
  const created = await mgr.createProvision({ presetId: 'v1', hostname: 'dev-01' });
  await mgr._settled(created.id);
  const job = mgr.getProvision(created.id);
  expect(job.status).toBe('done');
  expect(calls.some((c) => c[0] === 'qemuAgentInterfaces')).toBe(false);
  expect(job.log).not.toContain('WARNING');
  // nor is it asked about a VM that was never started
  const stopped = vmHarness({ preset: { ...PRESET_VM, startAfterCreate: false }, client: { cloneConfig: AGENT_CLONE, answers: { qemuAgentInterfaces: agentAnswer('192.168.1.60') } } });
  await stopped.mgr._settled((await stopped.mgr.createProvision({ presetId: 'v1', hostname: 'dev-01' })).id);
  expect(stopped.calls.some((c) => c[0] === 'qemuAgentInterfaces')).toBe(false);
});

test('an agent that never answers: no warning, job done once agentCheckMs has passed', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const start = Date.now();
    const { mgr, calls, boxStore } = vmHarness({
      agentCheckMs: 30, pollMs: 10, sleep: async (ms) => { vi.setSystemTime(Date.now() + ms); },
      client: { cloneConfig: AGENT_CLONE, answers: { qemuAgentInterfaces: () => { throw new Error('QEMU guest agent is not running'); } } },
    });
    const created = await mgr.createProvision({ presetId: 'v1', hostname: 'dev-01' });
    await mgr._settled(created.id);
    const job = mgr.getProvision(created.id);
    expect(job.status).toBe('done');
    expect(job.log).not.toContain('WARNING');
    expect(boxStore.added[0].host).toBe('192.168.1.50');
    const asked = calls.filter((c) => c[0] === 'qemuAgentInterfaces').length;
    expect(asked).toBeGreaterThan(1);     // it kept asking ...
    expect(asked).toBeLessThanOrEqual(5); // ... and gave up once agentCheckMs had passed
    expect(Date.now() - start).toBeGreaterThanOrEqual(30);
  } finally {
    vi.useRealTimers();
  }
});

// --- Add to HA: a VM preset's option. The VM is registered as a plain HA resource
// once it is started and linked; a failed add never fails the job. ---

const PRESET_VM_HA = { ...PRESET_VM, ha: true };
const HA_INTERRUPTED = '# interrupted before the VM was confirmed in HA: check it in Proxmox (Datacenter → HA)\n';

test('an HA preset: the VM is added to HA after the box is linked, before the address check', async () => {
  let boxesAtAdd = null;
  let setupsAtAdd = null;
  const h = vmHarness({ preset: PRESET_VM_HA, agentCheckMs: 0, client: {
    cloneConfig: AGENT_CLONE,
    answers: { addHaResource: () => { boxesAtAdd = h.boxStore.added.length; setupsAtAdd = h.setups.length; return null; } } } });
  const job = await h.mgr.createProvision({ presetId: 'v1', hostname: 'dev-01', setupOptions: SETUP });
  await h.mgr._settled(job.id);
  const names = h.calls.map((c) => c[0]);
  expect(h.calls.filter((c) => c[0] === 'addHaResource')).toEqual([['addHaResource', { vmid: 131, state: 'started', comment: 'dev-01' }]]);
  expect(names.indexOf('addHaResource')).toBeGreaterThan(names.indexOf('startGuest'));
  expect(names).toContain('qemuAgentInterfaces');
  expect(names.indexOf('addHaResource')).toBeLessThan(names.indexOf('qemuAgentInterfaces'));
  expect(boxesAtAdd).toBe(1);
  expect(setupsAtAdd).toBe(1);
  expect(h.reads).toContainEqual(['tokenPermissions', '/']);
  expect(h.mgr.getProvision(job.id)).toMatchObject({ status: 'done', phase: 'done', boxId: 'box-1', ha: true, haAdded: true, haFailed: false });
  expect(h.mgr.getProvision(job.id).log).toContain('# added to HA as vm:131 (started)\n');
  expect(h.mgr.listProvisions()[0].haFailed).toBe(false);
});

test('the job is in phase ha while the HA call is out', async () => {
  let phaseAtAdd = null;
  const h = vmHarness({ preset: PRESET_VM_HA, client: { answers: {
    addHaResource: () => { phaseAtAdd = h.mgr.listProvisions()[0].phase; return null; } } } });
  const job = await h.mgr.createProvision({ presetId: 'v1', hostname: 'dev-01' });
  await h.mgr._settled(job.id);
  expect(phaseAtAdd).toBe('ha');
});

test('an HA preset that does not start its VM adds it as stopped', async () => {
  const h = vmHarness({ preset: { ...PRESET_VM_HA, startAfterCreate: false, diskGiB: 4 } });
  const job = await h.mgr.createProvision({ presetId: 'v1', hostname: 'dev-01' });
  await h.mgr._settled(job.id);
  expect(h.calls.map((c) => c[0])).toEqual(['cloneQemu', 'setQemuConfig', 'addHaResource']);
  expect(h.calls.at(-1)).toEqual(['addHaResource', { vmid: 131, state: 'stopped', comment: 'dev-01' }]);
  expect(h.mgr.getProvision(job.id)).toMatchObject({ status: 'done', haAdded: true });
  expect(h.mgr.getProvision(job.id).log).toContain('# added to HA as vm:131 (stopped)\n');
});

test('a preset without ha never asks about HA', async () => {
  const h = vmHarness({ preset: { ...PRESET_VM, diskGiB: 4 } });
  const job = await h.mgr.createProvision({ presetId: 'v1', hostname: 'dev-01' });
  await h.mgr._settled(job.id);
  expect(h.calls.map((c) => c[0])).not.toContain('addHaResource');
  expect(h.reads).not.toContainEqual(['tokenPermissions', '/']);
  const done = h.mgr.getProvision(job.id);
  expect(done.status).toBe('done');
  for (const key of ['ha', 'haAdded', 'haFailed']) expect(Object.hasOwn(done, key)).toBe(false);
  expect(done.log).not.toContain('HA');
  expect(h.mgr.listProvisions()[0].haFailed).toBe(false);
});

// A record the validator never saw (a hand-edited data file): only a VM preset whose
// ha is exactly true is acted on.
test('only a VM preset whose ha is exactly true is added to HA', async () => {
  const vm = vmHarness({ preset: { ...PRESET_VM, ha: 'yes', diskGiB: 4 } });
  const j1 = await vm.mgr.createProvision({ presetId: 'v1', hostname: 'dev-01' });
  await vm.mgr._settled(j1.id);
  expect(vm.mgr.getProvision(j1.id).status).toBe('done');
  expect(vm.calls.map((c) => c[0])).not.toContain('addHaResource');
  expect(vm.reads).not.toContainEqual(['tokenPermissions', '/']);
  expect(Object.hasOwn(vm.mgr.getProvision(j1.id), 'ha')).toBe(false);

  const asked = [];
  const client = { ...okClient(), tokenPermissions: async () => { asked.push('tokenPermissions'); return {}; }, addHaResource: async () => { asked.push('addHaResource'); return null; } };
  const ct = createProvisionManager(base({ proxmoxStore: makeStore({ ...PRESET_STATIC, ha: true }), makeClient: () => client }));
  const j2 = await ct.createProvision({ presetId: 'p2', hostname: 'dev-02' });
  await ct._settled(j2.id);
  expect(ct.getProvision(j2.id).status).toBe('done');
  expect(asked).toEqual([]);
  expect(Object.hasOwn(ct.getProvision(j2.id), 'ha')).toBe(false);
});

test('a failed HA add warns, sets haFailed and leaves a finished job and a linked box', async () => {
  const h = vmHarness({ preset: PRESET_VM_HA, client: { answers: {
    addHaResource: () => { throw new Error("Proxmox API error 500: resource ID 'vm:131'\nalready defined"); } } } });
  const job = await h.mgr.createProvision({ presetId: 'v1', hostname: 'dev-01', setupOptions: SETUP });
  await h.mgr._settled(job.id);
  const done = h.mgr.getProvision(job.id);
  expect(done).toMatchObject({ status: 'done', phase: 'done', error: null, haAdded: false, haFailed: true, boxId: 'box-1' });
  expect(done.log).toContain("# WARNING: the VM was not added to HA: Proxmox API error 500: resource ID 'vm:131' already defined. Add it in Proxmox (Datacenter → HA).\n");
  expect(done.log).not.toContain('may exist');
  expect(h.boxStore.added).toHaveLength(1);
  expect(h.setups).toHaveLength(1);
  expect(h.mgr.listProvisions()[0].haFailed).toBe(true);
});

test('the HA warning bounds a long cause to 300 characters, and names a cause that is no Error', async () => {
  const long = vmHarness({ preset: PRESET_VM_HA, client: { answers: { addHaResource: () => { throw new Error('x'.repeat(1000)); } } } });
  const j1 = await long.mgr.createProvision({ presetId: 'v1', hostname: 'dev-01' });
  await long.mgr._settled(j1.id);
  expect(long.mgr.getProvision(j1.id).log).toContain(`# WARNING: the VM was not added to HA: ${'x'.repeat(300)}. Add it in Proxmox (Datacenter → HA).\n`);

  const odd = vmHarness({ preset: PRESET_VM_HA, client: { answers: { addHaResource: () => { throw undefined; } } } }); // eslint-disable-line no-throw-literal
  const j2 = await odd.mgr.createProvision({ presetId: 'v1', hostname: 'dev-02' });
  await odd.mgr._settled(j2.id);
  expect(odd.mgr.getProvision(j2.id)).toMatchObject({ status: 'done', haFailed: true });
  expect(odd.mgr.getProvision(j2.id).log).toContain('# WARNING: the VM was not added to HA: undefined. Add it in Proxmox (Datacenter → HA).\n');
});

test('a VM that linked no box is still added to HA', async () => {
  const h = vmHarness({ preset: { ...PRESET_VM_DHCP, ha: true }, leaseTimeoutMs: 0 });
  const job = await h.mgr.createProvision({ presetId: 'v1', hostname: 'dev-01' });
  await h.mgr._settled(job.id);
  expect(h.mgr.getProvision(job.id)).toMatchObject({ status: 'done', needsHost: true, boxId: null, haAdded: true, haFailed: false });
  expect(h.calls.filter((c) => c[0] === 'addHaResource')).toEqual([['addHaResource', { vmid: 131, state: 'started', comment: 'dev-01' }]]);
  expect(h.boxStore.added).toHaveLength(0);
});

test.each([
  ['lacks Sys.Console', () => ({ '/': { 'VM.Audit': 1 } }),
    /^this preset adds the VM to HA, which needs Sys\.Console on \/ for the API token — nothing was provisioned$/],
  ['answers nothing usable', () => null,
    /^this preset adds the VM to HA, which needs Sys\.Console on \/ for the API token — nothing was provisioned$/],
  ['cannot be read', () => { throw new Error('Proxmox token lacks permission (403)'); },
    /^could not read the API token's permissions: Proxmox token lacks permission \(403\) — nothing was provisioned$/],
])('an HA preset is refused before anything is built when the token %s', async (_name, tokenPermissions, message) => {
  const saves = [];
  const h = vmHarness({ preset: PRESET_VM_HA, save: (list) => saves.push(list), client: { answers: { tokenPermissions } } });
  await expect(h.mgr.createProvision({ presetId: 'v1', hostname: 'dev-01' })).rejects.toThrow(message);
  expect(h.reads).toContainEqual(['tokenPermissions', '/']);
  expect(h.calls).toEqual([]);
  expect(h.mgr.listProvisions()).toEqual([]);
  expect(saves.flat()).toEqual([]);
});

// PVE lists a privilege granted without Propagate with the value 0: it is held on "/",
// which is all the HA call asks for.
test('an HA preset is accepted with Sys.Console granted on / without Propagate', async () => {
  const h = vmHarness({ preset: PRESET_VM_HA, client: { answers: { tokenPermissions: () => ({ '/': { 'Sys.Console': 0 } }) } } });
  const job = await h.mgr.createProvision({ presetId: 'v1', hostname: 'dev-01' });
  await h.mgr._settled(job.id);
  expect(h.mgr.getProvision(job.id)).toMatchObject({ status: 'done', haAdded: true });
});

test('the template is checked before the token: a renamed template is what the refusal names', async () => {
  const h = vmHarness({ preset: PRESET_VM_HA, resources: [{ type: 'qemu', vmid: 9000, name: 'other', node: 'pve-a', template: 1 }],
    client: { answers: { tokenPermissions: () => ({}) } } });
  await expect(h.mgr.createProvision({ presetId: 'v1', hostname: 'dev-01' }))
    .rejects.toThrow(/^template VM 9000 is no longer named "ubuntu-2604-cloud" — nothing was provisioned$/);
  expect(h.reads).not.toContainEqual(['tokenPermissions', '/']);
});

test.each([
  ['in ha with no box', { phase: 'ha', boxId: null, ha: true }, `# VM vmid 131 may exist on node pve-b\n${HA_INTERRUPTED}`],
  ['in ha with a box', { phase: 'ha', boxId: 'B1', ha: true }, HA_INTERRUPTED],
  ['in link with a box', { phase: 'link', boxId: 'B1', ha: true }, HA_INTERRUPTED],
  ['in link with no box', { phase: 'link', boxId: null, ha: true }, '# VM vmid 131 may exist on node pve-b\n'],
  ['after the add was recorded', { phase: 'ha', boxId: 'B1', ha: true, haAdded: true }, ''],
  ['after the add failed', { phase: 'ha', boxId: 'B1', ha: true, haFailed: true }, ''],
  ['with no ha asked', { phase: 'link', boxId: 'B1' }, ''],
  ['with an ha that is not true', { phase: 'ha', boxId: 'B1', ha: 'yes' }, ''],
])('an HA job interrupted %s', (_name, fields, log) => {
  const rows = [{ id: 'j1', kind: 'qemu', status: 'running', vmid: 131, node: 'pve-b', templateNode: 'pve-a', log: '', createdAt: 'now', ...fields }];
  const { mgr } = vmHarness({ load: () => rows });
  expect(mgr.getProvision('j1').status).toBe('interrupted');
  expect(mgr.getProvision('j1').log).toBe(log);
});

test('a finished HA job and a container job are never called interrupted before HA', () => {
  const rows = [
    { id: 'a', kind: 'qemu', status: 'done', phase: 'done', boxId: 'B1', ha: true, haAdded: false, vmid: 131, node: 'pve-a', log: '', createdAt: 'now' },
    { id: 'b', kind: 'lxc', status: 'running', phase: 'link', boxId: 'B2', ha: true, vmid: 132, node: 'pve-a', log: '', createdAt: 'now' },
  ];
  const { mgr } = vmHarness({ load: () => rows });
  for (const id of ['a', 'b']) expect(mgr.getProvision(id).log).toBe('');
});
