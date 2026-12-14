import { test, expect } from 'vitest';
import { createProxmoxLifecycleManager } from '../src/server/proxmoxLifecycle.js';

const HOST = { id: 'H1', name: 'lab', endpoint: 'pve.example.com:8006', tokenSecret: 'sek' };
const BOX = { id: 'B1', label: 'dev-01', host: '192.168.1.10', proxmox: { hostId: 'H1', node: 'pve', vmid: 131, kind: 'lxc', endpoint: HOST.endpoint } };

function fixture(initialState = 'stopped', overrides = {}) {
  let state = initialState;
  const calls = [];
  const client = {
    startGuest: async (kind) => { calls.push(`start:${kind}`); state = 'running'; return 'UPID:start'; },
    shutdownGuest: async (kind, node, vmid, opts) => { calls.push(`shutdown:${kind}`, opts); state = 'stopped'; return 'UPID:shutdown'; },
    stopGuest: async (kind) => { calls.push(`stop:${kind}`); state = 'stopped'; return 'UPID:stop'; },
    rebootGuest: async (kind) => { calls.push(`reboot:${kind}`); state = 'running'; return 'UPID:reboot'; },
    taskStatus: async () => ({ status: 'stopped', exitstatus: 'OK' }),
    taskLog: async () => [{ n: 1, t: 'task output' }],
  };
  const manager = createProxmoxLifecycleManager({
    boxStore: { getBox: async (id) => id === 'B1' ? BOX : undefined },
    proxmoxStore: { getHost: async () => HOST },
    inventory: { refreshBox: async () => ({ boxId: 'B1', state, node: 'pve', vmid: 131, kind: 'lxc' }) },
    makeClient: () => client,
    load: () => [], save: () => {}, sleep: async () => {}, pollMs: 0,
    now: () => '2026-07-11T00:00:00.000Z', makeId: () => 'J1',
    removeLinkedBox: async () => {}, shutdownTimeoutMs: 600_000,
    ...overrides,
  });
  return { manager, calls, getState: () => state };
}

test.each([
  ['start', 'stopped', 'running'],
  ['shutdown', 'running', 'stopped'],
  ['stop', 'running', 'stopped'],
  ['reboot', 'running', 'running'],
])('%s creates, polls, verifies, and persists a terminal job', async (action, initial, final) => {
  const { manager, calls, getState } = fixture(initial);
  const summary = await manager.createJob({ boxId: 'B1', action });
  expect(summary).toMatchObject({ id: 'J1', action, status: 'running', boxId: 'B1', vmid: 131 });
  await manager._settled(summary.id);
  expect(manager.getJob(summary.id)).toMatchObject({ status: 'done', phase: 'done', error: null });
  expect(calls).toContain(`${action}:lxc`);
  expect(getState()).toBe(final);
});

test.each([
  ['start', 'running'], ['shutdown', 'stopped'], ['stop', 'stopped'], ['reboot', 'stopped'],
])('%s rejects invalid %s transition before creating a job', async (action, state) => {
  const { manager } = fixture(state);
  await expect(manager.createJob({ boxId: 'B1', action })).rejects.toMatchObject({ statusCode: 409 });
  expect(manager.listJobs()).toEqual([]);
});

test('unknown PVE state is a preflight gateway failure and target coordinates are rejected', async () => {
  const { manager } = fixture('unknown');
  await expect(manager.createJob({ boxId: 'B1', action: 'start' })).rejects.toMatchObject({ statusCode: 502 });
  await expect(manager.createJob({ boxId: 'B1', action: 'start', vmid: 999 })).rejects.toMatchObject({ statusCode: 400 });
  expect(manager.listJobs()).toEqual([]);
});

test('one active target rejects a concurrent lifecycle job', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let state = 'stopped';
  const { manager } = fixture('stopped', {
    inventory: { refreshBox: async () => ({ state, node: 'pve', vmid: 131 }) },
    makeClient: () => ({
      startGuest: async () => { state = 'running'; return 'UPID:start'; },
      taskStatus: async () => { await gate; return { status: 'stopped', exitstatus: 'OK' }; },
      taskLog: async () => [],
    }),
  });
  const first = await manager.createJob({ boxId: 'B1', action: 'start' });
  await expect(manager.createJob({ boxId: 'B1', action: 'start' })).rejects.toMatchObject({ statusCode: 409 });
  release();
  await manager._settled(first.id);
});

test('overlapping createJob calls admit only one job per target', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let state = 'stopped';
  let nextId = 0;
  const { manager } = fixture('stopped', {
    inventory: { refreshBox: async () => { await gate; return { boxId: 'B1', state, node: 'pve', vmid: 131 }; } },
    makeClient: () => ({
      startGuest: async () => { state = 'running'; return 'UPID:start'; },
      taskStatus: async () => ({ status: 'stopped', exitstatus: 'OK' }),
      taskLog: async () => [],
    }),
    makeId: () => `J${++nextId}`,
  });
  const attempts = [manager.createJob({ boxId: 'B1', action: 'start' }), manager.createJob({ boxId: 'B1', action: 'start' })];
  release();
  const results = await Promise.allSettled(attempts);
  const fulfilled = results.filter((result) => result.status === 'fulfilled');
  const rejected = results.filter((result) => result.status === 'rejected');
  expect(fulfilled).toHaveLength(1);
  expect(rejected).toHaveLength(1);
  expect(rejected[0].reason).toMatchObject({ statusCode: 409 });
  expect(manager.listJobs().filter((job) => job.status === 'running')).toHaveLength(1);
  await manager._settled(fulfilled[0].value.id);
});

test('task failure is terminal immediately and task logs stay bounded', async () => {
  const { manager } = fixture('stopped', {
    makeClient: () => ({
      startGuest: async () => 'UPID:start',
      taskStatus: async () => ({ status: 'stopped', exitstatus: 'permission denied' }),
      taskLog: async () => [{ n: 1, t: '0123456789abcdef' }],
    }),
    maxLogBytes: 12,
  });
  const job = await manager.createJob({ boxId: 'B1', action: 'start' });
  await manager._settled(job.id);
  expect(manager.getJob(job.id)).toMatchObject({ status: 'error', error: 'task failed: permission denied' });
  expect(manager.getJob(job.id).log.length).toBeLessThanOrEqual(12);
});

test('task polling tolerates a transient status failure', async () => {
  let state = 'stopped';
  let attempts = 0;
  const { manager } = fixture('stopped', {
    inventory: { refreshBox: async () => ({ state, node: 'pve', vmid: 131 }) },
    makeClient: () => ({
      startGuest: async () => { state = 'running'; return 'UPID:start'; },
      taskStatus: async () => { if (++attempts === 1) throw new Error('pveproxy restart'); return { status: 'stopped', exitstatus: 'OK' }; },
      taskLog: async () => [],
    }),
  });
  const job = await manager.createJob({ boxId: 'B1', action: 'start' });
  await manager._settled(job.id);
  expect(manager.getJob(job.id).status).toBe('done');
  expect(attempts).toBe(2);
});

test('routine action revalidates the stored target before mutating PVE', async () => {
  let reads = 0;
  const calls = [];
  const { manager } = fixture('stopped', {
    boxStore: { getBox: async () => ++reads === 1 ? BOX : { ...BOX, proxmox: { ...BOX.proxmox, vmid: 999 } } },
    makeClient: () => ({ startGuest: async () => calls.push('start') }),
  });
  const job = await manager.createJob({ boxId: 'B1', action: 'start' });
  await manager._settled(job.id);
  expect(manager.getJob(job.id).status).toBe('error');
  expect(calls).toEqual([]);
});

test('startup retention keeps only the newest bounded terminal history', () => {
  const { manager } = fixture('running', {
    maxJobs: 2,
    load: () => [
      { id: 'old', action: 'reboot', status: 'done', createdAt: '2026-07-09T00:00:00Z' },
      { id: 'mid', action: 'reboot', status: 'done', createdAt: '2026-07-10T00:00:00Z' },
      { id: 'new', action: 'reboot', status: 'done', createdAt: '2026-07-11T00:00:00Z' },
    ],
  });
  expect(manager.listJobs().map((job) => job.id)).toEqual(['new', 'mid']);
});

test('startup reconciliation interrupts running jobs without replaying them', () => {
  const saved = [];
  const { manager } = fixture('running', {
    load: () => [{ id: 'old', action: 'reboot', status: 'running', phase: 'request', createdAt: 'x' }],
    save: (jobs) => saved.push(jobs),
  });
  expect(manager.getJob('old').status).toBe('interrupted');
  expect(saved[0][0].status).toBe('interrupted');
});

test('deprovision running container gracefully shuts down, destroys, verifies missing, then removes box', async () => {
  let state = 'running';
  const calls = [];
  const { manager } = fixture('running', {
    inventory: { refreshBox: async () => ({ state, node: 'pve', vmid: 131 }) },
    makeClient: () => ({
      shutdownGuest: async () => { calls.push('shutdown'); state = 'stopped'; return 'UPID:shutdown'; },
      destroyGuest: async () => { calls.push('destroy'); state = 'missing'; return 'UPID:destroy'; },
      taskStatus: async () => ({ status: 'stopped', exitstatus: 'OK' }),
      taskLog: async () => [],
    }),
    removeLinkedBox: async (id) => calls.push(`remove:${id}`),
  });
  const job = await manager.createJob({ boxId: 'B1', action: 'deprovision', confirmName: 'dev-01' });
  await manager._settled(job.id);
  expect(calls).toEqual(['shutdown', 'destroy', 'remove:B1']);
  expect(manager.getJob(job.id)).toMatchObject({ status: 'done', phase: 'done' });
});

test('deprovision already-stopped skips shutdown', async () => {
  let state = 'stopped';
  const calls = [];
  const { manager } = fixture('stopped', {
    inventory: { refreshBox: async () => ({ state, node: 'pve', vmid: 131 }) },
    makeClient: () => ({
      destroyGuest: async () => { calls.push('destroy'); state = 'missing'; return 'UPID:destroy'; },
      taskStatus: async () => ({ status: 'stopped', exitstatus: 'OK' }),
      taskLog: async () => [],
    }),
    removeLinkedBox: async (id) => calls.push(`remove:${id}`),
  });
  const job = await manager.createJob({ boxId: 'B1', action: 'deprovision', confirmName: 'dev-01' });
  await manager._settled(job.id);
  expect(calls).not.toContain('shutdown');
  expect(calls).toEqual(['destroy', 'remove:B1']);
});

test('deprovision shutdown failure never escalates to stop or removes the box', async () => {
  const calls = [];
  const { manager } = fixture('running', {
    makeClient: () => ({
      shutdownGuest: async () => { calls.push('shutdown'); throw new Error('guest did not stop'); },
      stopGuest: async () => calls.push('stop'), destroyGuest: async () => calls.push('destroy'),
    }),
    removeLinkedBox: async () => calls.push('remove'),
  });
  const job = await manager.createJob({ boxId: 'B1', action: 'deprovision', confirmName: 'dev-01' });
  await manager._settled(job.id);
  expect(manager.getJob(job.id).status).toBe('error');
  expect(calls).toEqual(['shutdown']);
});

test('missing-container deprovision performs typed-confirmation local cleanup only', async () => {
  const removed = [];
  const { manager } = fixture('missing', { removeLinkedBox: async (id) => removed.push(id) });
  const job = await manager.createJob({ boxId: 'B1', action: 'deprovision', confirmName: 'dev-01' });
  await manager._settled(job.id);
  expect(removed).toEqual(['B1']);
  expect(manager.getJob(job.id).status).toBe('done');
});

test('confirmation mismatch creates no destructive job', async () => {
  const { manager } = fixture('stopped');
  await expect(manager.createJob({ boxId: 'B1', action: 'deprovision', confirmName: 'wrong' }))
    .rejects.toMatchObject({ statusCode: 409 });
  expect(manager.listJobs()).toEqual([]);
});

test('destroy failure preserves the linked box', async () => {
  const calls = [];
  const { manager } = fixture('stopped', {
    makeClient: () => ({ destroyGuest: async () => { calls.push('destroy'); throw new Error('storage busy'); } }),
    removeLinkedBox: async () => calls.push('remove'),
  });
  const job = await manager.createJob({ boxId: 'B1', action: 'deprovision', confirmName: 'dev-01' });
  await manager._settled(job.id);
  expect(manager.getJob(job.id)).toMatchObject({ status: 'error', error: 'storage busy' });
  expect(calls).toEqual(['destroy']);
});

test('deprovision forgets the box host key after destroying the container', async () => {
  let state = 'stopped';
  const calls = [];
  const forgets = [];
  const { manager } = fixture('stopped', {
    inventory: { refreshBox: async () => ({ state, node: 'pve', vmid: 131 }) },
    makeClient: () => ({
      destroyGuest: async () => { calls.push('destroy'); state = 'missing'; return 'UPID:destroy'; },
      taskStatus: async () => ({ status: 'stopped', exitstatus: 'OK' }),
      taskLog: async () => [],
    }),
    removeLinkedBox: async (id) => calls.push(`remove:${id}`),
    knownHosts: { forget: async (host, port) => { forgets.push([host, port]); return []; } },
  });
  const job = await manager.createJob({ boxId: 'B1', action: 'deprovision', confirmName: 'dev-01' });
  await manager._settled(job.id);
  expect(calls).toEqual(['destroy', 'remove:B1']);
  expect(forgets).toEqual([['192.168.1.10', undefined]]);
  expect(manager.getJob(job.id)).toMatchObject({ status: 'done', phase: 'done' });
});

test('missing-container deprovision also forgets the box host key', async () => {
  const removed = [];
  const forgets = [];
  const { manager } = fixture('missing', {
    removeLinkedBox: async (id) => removed.push(id),
    knownHosts: { forget: async (host, port) => { forgets.push([host, port]); return []; } },
  });
  const job = await manager.createJob({ boxId: 'B1', action: 'deprovision', confirmName: 'dev-01' });
  await manager._settled(job.id);
  expect(removed).toEqual(['B1']);
  expect(forgets).toEqual([['192.168.1.10', undefined]]);
  expect(manager.getJob(job.id).status).toBe('done');
});

test('deprovision succeeds even when forgetting the host key rejects', async () => {
  let state = 'stopped';
  const { manager } = fixture('stopped', {
    inventory: { refreshBox: async () => ({ state, node: 'pve', vmid: 131 }) },
    makeClient: () => ({
      destroyGuest: async () => { state = 'missing'; return 'UPID:destroy'; },
      taskStatus: async () => ({ status: 'stopped', exitstatus: 'OK' }),
      taskLog: async () => [],
    }),
    knownHosts: { forget: async () => { throw new Error('ssh-keygen missing'); } },
  });
  const job = await manager.createJob({ boxId: 'B1', action: 'deprovision', confirmName: 'dev-01' });
  await manager._settled(job.id);
  expect(manager.getJob(job.id).status).toBe('done');
});

test('graceful task timeout never calls force stop, destroy, or local removal', async () => {
  const calls = [];
  const { manager } = fixture('running', {
    makeClient: () => ({
      shutdownGuest: async () => { calls.push('shutdown'); return 'UPID:shutdown'; },
      taskStatus: async () => ({ status: 'running' }),
      taskLog: async () => [],
      stopGuest: async () => calls.push('stop'),
      destroyGuest: async () => calls.push('destroy'),
    }),
    removeLinkedBox: async () => calls.push('remove'),
    taskTimeoutMs: -1,
  });
  const job = await manager.createJob({ boxId: 'B1', action: 'deprovision', confirmName: 'dev-01' });
  await manager._settled(job.id);
  expect(manager.getJob(job.id).status).toBe('error');
  expect(calls).toEqual(['shutdown']);
});

test('createJob after an unfollowed migration snapshots the drift-followed node and still runs', async () => {
  // Stored link says pve (stale); the cluster-backed inventory reports pve2 and
  // its pre-check drift write moves the store link — this job does not exist yet,
  // so nothing guards that write. The job must snapshot pve2 or resolveTarget
  // aborts the first lifecycle action after a migration with "link changed".
  let storedBox = BOX; // proxmox.node: 'pve'
  let state = 'stopped';
  const nodesUsed = [];
  const { manager } = fixture('stopped', {
    boxStore: { getBox: async (id) => id === 'B1' ? storedBox : undefined },
    inventory: {
      refreshBox: async (box) => {
        if (box.proxmox.node !== 'pve2') {
          // mimic the inventory's drift write (unguarded: no job registered yet)
          storedBox = { ...storedBox, proxmox: { ...storedBox.proxmox, node: 'pve2' } };
        }
        return { boxId: 'B1', state, node: 'pve2', vmid: 131 };
      },
    },
    makeClient: () => ({
      startGuest: async (kind, node) => { nodesUsed.push(node); state = 'running'; return 'UPID:start'; },
      taskStatus: async () => ({ status: 'stopped', exitstatus: 'OK' }),
      taskLog: async () => [],
    }),
  });
  const job = await manager.createJob({ boxId: 'B1', action: 'start' });
  expect(job.node).toBe('pve2');
  await manager._settled(job.id);
  expect(manager.getJob(job.id)).toMatchObject({ status: 'done', phase: 'done', error: null });
  expect(nodesUsed).toEqual(['pve2']);
});

test('overlapping createJob calls after a migration still admit only one job per container', async () => {
  // Both callers read the stale pve link, then the drift-followed jobs land on
  // pve2 — the post-await idle re-check must assert on the key the job actually
  // occupies, or both jobs would run against the same container.
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let storedBox = BOX; // proxmox.node: 'pve'
  let state = 'stopped';
  let nextId = 0;
  const { manager } = fixture('stopped', {
    boxStore: { getBox: async (id) => id === 'B1' ? storedBox : undefined },
    inventory: { refreshBox: async () => {
      await gate;
      storedBox = { ...storedBox, proxmox: { ...storedBox.proxmox, node: 'pve2' } }; // the drift write
      return { boxId: 'B1', state, node: 'pve2', vmid: 131 };
    } },
    makeClient: () => ({
      startGuest: async () => { state = 'running'; return 'UPID:start'; },
      taskStatus: async () => ({ status: 'stopped', exitstatus: 'OK' }),
      taskLog: async () => [],
    }),
    makeId: () => `J${++nextId}`,
  });
  const attempts = [manager.createJob({ boxId: 'B1', action: 'start' }), manager.createJob({ boxId: 'B1', action: 'start' })];
  release();
  const results = await Promise.allSettled(attempts);
  const fulfilled = results.filter((result) => result.status === 'fulfilled');
  const rejected = results.filter((result) => result.status === 'rejected');
  expect(fulfilled).toHaveLength(1);
  expect(rejected).toHaveLength(1);
  expect(rejected[0].reason).toMatchObject({ statusCode: 409 });
  expect(manager.listJobs().filter((job) => job.status === 'running')).toHaveLength(1);
  await manager._settled(fulfilled[0].value.id);
});

test('failed local cleanup can be retried through the missing-container path', async () => {
  let attempts = 0;
  let sequence = 0;
  const { manager } = fixture('missing', {
    makeId: () => `J${++sequence}`,
    removeLinkedBox: async () => { attempts += 1; if (attempts === 1) throw new Error('disk write failed'); },
  });
  const first = await manager.createJob({ boxId: 'B1', action: 'deprovision', confirmName: 'dev-01' });
  await manager._settled(first.id);
  expect(manager.getJob(first.id).status).toBe('error');
  const retry = await manager.createJob({ boxId: 'B1', action: 'deprovision', confirmName: 'dev-01' });
  await manager._settled(retry.id);
  expect(manager.getJob(retry.id).status).toBe('done');
  expect(attempts).toBe(2);
});

const nbSettings = { url: 'https://netbox.example.com', tlsMode: 'ca', fingerprint256: null, token: 't' };
const BOX_WITH_IP = { ...BOX, proxmox: { ...BOX.proxmox, netboxIpId: 99 } };

test('deprovision releases the NetBox IP after destroy and logs it', async () => {
  let state = 'running';
  const released = [];
  const { manager } = fixture('running', {
    boxStore: { getBox: async (id) => id === 'B1' ? BOX_WITH_IP : undefined },
    inventory: { refreshBox: async () => ({ state, node: 'pve', vmid: 131 }) },
    makeClient: () => ({
      shutdownGuest: async () => { state = 'stopped'; return 'UPID:shutdown'; },
      destroyGuest: async () => { state = 'missing'; return 'UPID:destroy'; },
      taskStatus: async () => ({ status: 'stopped', exitstatus: 'OK' }),
      taskLog: async () => [],
    }),
    netboxStore: { getSettings: async () => nbSettings },
    makeNetboxClient: () => ({ findIpsByAddress: async () => [], releaseIp: async (id) => { released.push(id); } }),
  });
  const job = await manager.createJob({ boxId: 'B1', action: 'deprovision', confirmName: 'dev-01' });
  await manager._settled(job.id);
  const done = manager.getJob(job.id);
  expect(done.status).toBe('done');
  expect(released).toEqual([99]);
  expect(done.log).toContain('released NetBox ip 99');
});

test('deprovision without a netboxIpId or without NetBox configured skips the release silently', async () => {
  let touched = 0;
  const { manager } = fixture('missing', {
    netboxStore: { getSettings: async () => null },
    makeNetboxClient: () => { touched += 1; return {}; },
  });
  const job = await manager.createJob({ boxId: 'B1', action: 'deprovision', confirmName: 'dev-01' });
  await manager._settled(job.id);
  expect(manager.getJob(job.id).status).toBe('done');
  expect(touched).toBe(0);
  expect(manager.getJob(job.id).log).not.toContain('NetBox');
});

test('a failing release never fails the deprovision job', async () => {
  let state = 'running';
  const { manager } = fixture('running', {
    boxStore: { getBox: async (id) => id === 'B1' ? BOX_WITH_IP : undefined },
    inventory: { refreshBox: async () => ({ state, node: 'pve', vmid: 131 }) },
    makeClient: () => ({
      shutdownGuest: async () => { state = 'stopped'; return 'UPID:shutdown'; },
      destroyGuest: async () => { state = 'missing'; return 'UPID:destroy'; },
      taskStatus: async () => ({ status: 'stopped', exitstatus: 'OK' }),
      taskLog: async () => [],
    }),
    netboxStore: { getSettings: async () => nbSettings },
    makeNetboxClient: () => ({ findIpsByAddress: async () => [], releaseIp: async () => { throw new Error('netbox down'); } }),
  });
  const job = await manager.createJob({ boxId: 'B1', action: 'deprovision', confirmName: 'dev-01' });
  await manager._settled(job.id);
  expect(manager.getJob(job.id).status).toBe('done');
  expect(manager.getJob(job.id).log).toContain('could not release NetBox ip 99: netbox down');
});

test('missing-container deprovision also releases the NetBox IP', async () => {
  const removed = [];
  const released = [];
  const { manager } = fixture('missing', {
    boxStore: { getBox: async (id) => id === 'B1' ? BOX_WITH_IP : undefined },
    removeLinkedBox: async (id) => removed.push(id),
    netboxStore: { getSettings: async () => nbSettings },
    makeNetboxClient: () => ({ findIpsByAddress: async () => [], releaseIp: async (id) => { released.push(id); } }),
  });
  const job = await manager.createJob({ boxId: 'B1', action: 'deprovision', confirmName: 'dev-01' });
  await manager._settled(job.id);
  expect(removed).toEqual(['B1']);
  expect(released).toEqual([99]);
  expect(manager.getJob(job.id).status).toBe('done');
  expect(manager.getJob(job.id).log).toContain('released NetBox ip 99');
});

test('deprovision of a manually linked box deletes the NetBox record matching its current IP', async () => {
  const lookups = [];
  const released = [];
  const { manager } = fixture('missing', {
    netboxStore: { getSettings: async () => nbSettings },
    makeNetboxClient: () => ({
      findIpsByAddress: async (ip) => { lookups.push(ip); return [{ id: 42, address: '192.168.1.10/24' }]; },
      releaseIp: async (id) => { released.push(id); },
    }),
  });
  const job = await manager.createJob({ boxId: 'B1', action: 'deprovision', confirmName: 'dev-01' });
  await manager._settled(job.id);
  const done = manager.getJob(job.id);
  expect(done.status).toBe('done');
  expect(lookups).toEqual(['192.168.1.10']);
  expect(released).toEqual([42]);
  expect(done.log).toContain('released NetBox ip 42 (192.168.1.10/24)');
});

test('every record matching the current IP is deleted; one failure does not stop the rest', async () => {
  const released = [];
  const { manager } = fixture('missing', {
    netboxStore: { getSettings: async () => nbSettings },
    makeNetboxClient: () => ({
      findIpsByAddress: async () => [
        { id: 42, address: '192.168.1.10/24' },
        { id: 43, address: '192.168.1.10/32' },
        { id: 44, address: '192.168.1.10/25' },
      ],
      releaseIp: async (id) => { if (id === 43) throw new Error('locked'); released.push(id); },
    }),
  });
  const job = await manager.createJob({ boxId: 'B1', action: 'deprovision', confirmName: 'dev-01' });
  await manager._settled(job.id);
  const done = manager.getJob(job.id);
  expect(done.status).toBe('done');
  expect(released).toEqual([42, 44]);
  expect(done.log).toContain('could not release NetBox ip 43 (192.168.1.10/32): locked');
  expect(done.log).toContain('released NetBox ip 44 (192.168.1.10/25)');
});

test('a stamped allocation and a same-IP manual record are both released', async () => {
  const released = [];
  const { manager } = fixture('missing', {
    boxStore: { getBox: async (id) => id === 'B1' ? BOX_WITH_IP : undefined },
    netboxStore: { getSettings: async () => nbSettings },
    makeNetboxClient: () => ({
      findIpsByAddress: async () => [{ id: 42, address: '192.168.1.10/32' }],
      releaseIp: async (id) => { released.push(id); },
    }),
  });
  const job = await manager.createJob({ boxId: 'B1', action: 'deprovision', confirmName: 'dev-01' });
  await manager._settled(job.id);
  expect(released).toEqual([99, 42]);
  const log = manager.getJob(job.id).log;
  expect(log).toContain('released NetBox ip 99');
  expect(log).toContain('released NetBox ip 42 (192.168.1.10/32)');
});

test('no matching record on an unstamped box logs the miss', async () => {
  const released = [];
  const { manager } = fixture('missing', {
    netboxStore: { getSettings: async () => nbSettings },
    makeNetboxClient: () => ({
      findIpsByAddress: async () => [],
      releaseIp: async (id) => { released.push(id); },
    }),
  });
  const job = await manager.createJob({ boxId: 'B1', action: 'deprovision', confirmName: 'dev-01' });
  await manager._settled(job.id);
  expect(released).toEqual([]);
  expect(manager.getJob(job.id).log).toContain('no NetBox ip record matches 192.168.1.10');
});

test('a stamped release followed by an empty sweep does not log a no-match line', async () => {
  const { manager } = fixture('missing', {
    boxStore: { getBox: async (id) => id === 'B1' ? BOX_WITH_IP : undefined },
    netboxStore: { getSettings: async () => nbSettings },
    makeNetboxClient: () => ({ findIpsByAddress: async () => [], releaseIp: async () => {} }),
  });
  const job = await manager.createJob({ boxId: 'B1', action: 'deprovision', confirmName: 'dev-01' });
  await manager._settled(job.id);
  const log = manager.getJob(job.id).log;
  expect(log).toContain('released NetBox ip 99');
  expect(log).not.toContain('no NetBox ip record matches');
});

test('a failing IP lookup never fails the deprovision job', async () => {
  const { manager } = fixture('missing', {
    netboxStore: { getSettings: async () => nbSettings },
    makeNetboxClient: () => ({
      findIpsByAddress: async () => { throw new Error('netbox down'); },
      releaseIp: async () => { throw new Error('releaseIp must not run'); },
    }),
  });
  const job = await manager.createJob({ boxId: 'B1', action: 'deprovision', confirmName: 'dev-01' });
  await manager._settled(job.id);
  expect(manager.getJob(job.id).status).toBe('done');
  expect(manager.getJob(job.id).log).toContain('could not look up NetBox ip records for 192.168.1.10: netbox down');
});

test('a hostname-hosted box without a stamp never touches NetBox', async () => {
  let touched = 0;
  const { manager } = fixture('missing', {
    boxStore: { getBox: async (id) => id === 'B1' ? { ...BOX, host: 'dev-01.lan' } : undefined },
    netboxStore: { getSettings: async () => nbSettings },
    makeNetboxClient: () => { touched += 1; return {}; },
  });
  const job = await manager.createJob({ boxId: 'B1', action: 'deprovision', confirmName: 'dev-01' });
  await manager._settled(job.id);
  expect(manager.getJob(job.id).status).toBe('done');
  expect(touched).toBe(0);
  expect(manager.getJob(job.id).log).not.toContain('NetBox');
});

test('a link with a netboxIpId but no NetBox settings logs the skip instead of failing silently', async () => {
  let touched = 0;
  const { manager } = fixture('missing', {
    boxStore: { getBox: async (id) => id === 'B1' ? BOX_WITH_IP : undefined },
    netboxStore: { getSettings: async () => null },
    makeNetboxClient: () => { touched += 1; return {}; },
  });
  const job = await manager.createJob({ boxId: 'B1', action: 'deprovision', confirmName: 'dev-01' });
  await manager._settled(job.id);
  const done = manager.getJob(job.id);
  expect(done.status).toBe('done');
  expect(done.log).toContain('could not release NetBox ip 99: NetBox integration not configured');
  expect(touched).toBe(0);
});

// --- post-action status fast-track ------------------------------------------
// PVE reporting "running" does not mean the container answers SSH yet, and the
// status snapshot is only refreshed on its own interval — so without this the
// UI keeps showing a just-started box as stopped for up to a full poll cycle
// after it is actually usable.

test('a start job fast-tracks the status poller for that box once PVE reports it running', async () => {
  const tracked = [];
  const { manager } = fixture('stopped', { onContainerUp: (boxId) => { tracked.push(boxId); } });
  const summary = await manager.createJob({ boxId: 'B1', action: 'start' });
  await manager._settled(summary.id);
  expect(manager.getJob(summary.id)).toMatchObject({ status: 'done' });
  expect(tracked).toEqual(['B1']);
});

test('a reboot job fast-tracks too — the box goes away and comes back', async () => {
  const tracked = [];
  const { manager } = fixture('running', { onContainerUp: (boxId) => { tracked.push(boxId); } });
  const summary = await manager.createJob({ boxId: 'B1', action: 'reboot' });
  await manager._settled(summary.id);
  expect(tracked).toEqual(['B1']);
});

test('actions that leave the container down do not fast-track', async () => {
  for (const action of ['shutdown', 'stop']) {
    const tracked = [];
    const { manager } = fixture('running', { onContainerUp: (boxId) => { tracked.push(boxId); } });
    const summary = await manager.createJob({ boxId: 'B1', action });
    await manager._settled(summary.id);
    expect(tracked).toEqual([]);
  }
});

test('a throwing fast-track never fails the job it rode along with', async () => {
  const { manager } = fixture('stopped', { onContainerUp: () => { throw new Error('poller exploded'); } });
  const summary = await manager.createJob({ boxId: 'B1', action: 'start' });
  await manager._settled(summary.id);
  expect(manager.getJob(summary.id)).toMatchObject({ status: 'done', error: null });
});

// B10 (2026-07-29 review): same missing shape guard as the provision manager —
// `[null]` in proxmox-lifecycle-jobs.json crashed the server at boot.
test('a malformed persisted job row is dropped instead of crashing boot', () => {
  const rows = [null, 'nope', 42, { noId: true }, { id: 'l9', status: 'running', createdAt: 'now' }];
  let manager;
  expect(() => { manager = fixture('stopped', { load: () => rows }).manager; }).not.toThrow();
  const kept = manager.listJobs();
  expect(kept.map((j) => j.id)).toEqual(['l9']);
  expect(kept[0].status).toBe('interrupted'); // still reconciled
});

const VM_BOX = { id: 'B1', label: 'vm-01', host: '192.168.1.20', proxmox: { hostId: 'H1', node: 'pve', vmid: 200, kind: 'qemu', endpoint: HOST.endpoint } };

test.each([
  ['start', 'stopped', 'running'],
  ['shutdown', 'running', 'stopped'],
  ['stop', 'running', 'stopped'],
  ['reboot', 'running', 'running'],
])('%s runs against a qemu guest and records the kind on the job', async (action, initial, final) => {
  let state = initial;
  const { manager, calls } = fixture(initial, {
    boxStore: { getBox: async (id) => id === 'B1' ? VM_BOX : undefined },
    inventory: { refreshBox: async () => ({ boxId: 'B1', state, node: 'pve', vmid: 200, kind: 'qemu' }) },
    makeClient: () => ({
      startGuest: async (kind) => { calls.push(`start:${kind}`); state = 'running'; return 'UPID:start'; },
      shutdownGuest: async (kind) => { calls.push(`shutdown:${kind}`); state = 'stopped'; return 'UPID:shutdown'; },
      stopGuest: async (kind) => { calls.push(`stop:${kind}`); state = 'stopped'; return 'UPID:stop'; },
      rebootGuest: async (kind) => { calls.push(`reboot:${kind}`); state = 'running'; return 'UPID:reboot'; },
      taskStatus: async () => ({ status: 'stopped', exitstatus: 'OK' }),
      taskLog: async () => [],
    }),
  });
  const summary = await manager.createJob({ boxId: 'B1', action });
  expect(summary).toMatchObject({ action, kind: 'qemu', vmid: 200 });
  await manager._settled(summary.id);
  expect(manager.getJob(summary.id)).toMatchObject({ status: 'done', error: null });
  expect(calls).toContain(`${action}:qemu`);
  expect(state).toBe(final);
});

test('a kind mismatch refuses every action with a message naming the problem', async () => {
  const { manager } = fixture('running', {
    inventory: { refreshBox: async () => ({
      boxId: 'B1', state: 'mismatch', node: 'pve', vmid: 131, kind: 'qemu',
      error: 'vmid 131 is a qemu guest on this cluster, but this box is linked to a lxc — re-link the box',
    }) },
  });
  await expect(manager.createJob({ boxId: 'B1', action: 'shutdown' }))
    .rejects.toMatchObject({ statusCode: 409, message: /re-link the box/ });
  await expect(manager.createJob({ boxId: 'B1', action: 'deprovision', confirmName: 'dev-01' }))
    .rejects.toMatchObject({ statusCode: 409, message: /re-link the box/ });
  expect(manager.listJobs()).toEqual([]);
});

// A template is checked before the deprovision/REQUIRED branches (same spot
// as the mismatch check above), so it refuses deprovision too — destroying a
// template destroys every future clone's source.
test('a template guest refuses every action, including deprovision', async () => {
  const { manager } = fixture('stopped', {
    inventory: { refreshBox: async () => ({
      boxId: 'B1', state: 'stopped', node: 'pve', vmid: 131, kind: 'lxc', template: true,
    }) },
  });
  await expect(manager.createJob({ boxId: 'B1', action: 'start' }))
    .rejects.toMatchObject({ statusCode: 409, message: /template/ });
  await expect(manager.createJob({ boxId: 'B1', action: 'deprovision', confirmName: 'dev-01' }))
    .rejects.toMatchObject({ statusCode: 409, message: /template/ });
  expect(manager.listJobs()).toEqual([]);
});

test('deprovision hands PVE the grace period and the force-stop flag', async () => {
  let state = 'running';
  const shutdowns = [];
  const calls = [];
  const { manager } = fixture('running', {
    deprovisionGraceSec: 90,
    inventory: { refreshBox: async () => ({ boxId: 'B1', state, node: 'pve', vmid: 131, kind: 'lxc' }) },
    makeClient: () => ({
      shutdownGuest: async (kind, node, vmid, opts) => { shutdowns.push([kind, opts]); state = 'stopped'; return 'UPID:shutdown'; },
      stopGuest: async () => { calls.push('stop'); return 'UPID:stop'; },
      destroyGuest: async (kind) => { calls.push(`destroy:${kind}`); state = 'missing'; return 'UPID:destroy'; },
      taskStatus: async () => ({ status: 'stopped', exitstatus: 'OK' }),
      taskLog: async () => [],
    }),
  });
  const job = await manager.createJob({ boxId: 'B1', action: 'deprovision', confirmName: 'dev-01' });
  await manager._settled(job.id);
  expect(manager.getJob(job.id)).toMatchObject({ status: 'done' });
  expect(shutdowns).toEqual([['lxc', { forceStop: true, timeout: 90 }]]);
  // The escalation is PVE's, not ours: we never issue a separate stop.
  expect(calls).toEqual(['destroy:lxc']);
});

test('a job loaded from history without a kind reads as lxc', async () => {
  const { manager } = fixture('stopped', {
    load: () => [{ id: 'OLD', action: 'start', boxId: 'B1', status: 'done', phase: 'done', createdAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:00:01.000Z', log: '', error: null }],
  });
  expect(manager.listJobs()[0]).toMatchObject({ id: 'OLD', kind: 'lxc' });
});

test("job.kind is pinned to the link, not the refreshed inventory record", async () => {
  // The link says qemu; the refreshed record disagrees and says lxc, while
  // still reporting an ordinary actionable state ('stopped'). Mismatch
  // *detection* is the inventory's job (the 'mismatch' state, covered
  // elsewhere) — this record is a legal input to the manager, which must
  // still dispatch on the link's kind, not the record's. A "tidy" refactor
  // that sourced kind from `current` alongside `node` would dispatch
  // start:lxc here instead and this test would catch it.
  const calls = [];
  let state = 'stopped';
  const { manager } = fixture('stopped', {
    boxStore: { getBox: async (id) => id === 'B1' ? VM_BOX : undefined },
    inventory: { refreshBox: async () => ({ boxId: 'B1', state, node: 'pve', vmid: 200, kind: 'lxc' }) },
    makeClient: () => ({
      startGuest: async (kind) => { calls.push(`start:${kind}`); state = 'running'; return 'UPID:start'; },
      taskStatus: async () => ({ status: 'stopped', exitstatus: 'OK' }),
      taskLog: async () => [],
    }),
  });
  const job = await manager.createJob({ boxId: 'B1', action: 'start' });
  expect(job.kind).toBe('qemu');
  await manager._settled(job.id);
  expect(manager.getJob(job.id)).toMatchObject({ status: 'done', error: null });
  expect(calls).toEqual(['start:qemu']);
});

// ---------------------------------------------------------------------------
// readdress: move a linked container to a new NetBox-managed VLAN/IP
// ---------------------------------------------------------------------------
const NET0 = 'name=eth0,bridge=vmbr0,firewall=1,gw=192.168.1.1,hwaddr=BC:24:11:AA:BB:CC,ip=192.168.1.10/24,tag=10,type=veth';
const NET0_AFTER = 'name=eth0,bridge=vmbr0,firewall=1,gw=192.168.30.1,hwaddr=BC:24:11:AA:BB:CC,ip=192.168.30.7/24,tag=30,type=veth';

function readdressFixture(state = 'running', overrides = {}, { net0 = NET0, hostname = 'dev-01', netboxIpId = 99, box = BOX } = {}) {
  const calls = [];
  const forgets = [];
  let stored = { ...box, proxmox: { ...box.proxmox, ...(netboxIpId == null ? {} : { netboxIpId }) } };
  const client = {
    guestConfig: async (kind, node, vmid) => { calls.push(`config:${kind}:${node}:${vmid}`); return { hostname, ...(net0 == null ? {} : { net0 }) }; },
    setLxcConfig: async (node, vmid, params) => { calls.push(`set:${node}:${vmid}:${params.net0}`); return null; },
  };
  const netbox = {
    findPrefixByVlan: async (vid) => { calls.push(`prefix:${vid}`); return { id: 7, prefix: '192.168.30.0/24' }; },
    allocateIp: async (prefix, fields) => { calls.push(['allocate', prefix.prefix, fields]); return { id: 120, address: '192.168.30.7/24', gateway: '192.168.30.1' }; },
    findIpsByAddress: async (ip) => { calls.push(`lookup:${ip}`); return []; },
    releaseIp: async (id) => { calls.push(`release:${id}`); },
  };
  const manager = createProxmoxLifecycleManager({
    boxStore: {
      getBox: async (id) => id === 'B1' ? stored : undefined,
      uniquenessConflict: async ({ host }, ignoreId) => { calls.push(`unique:${host}:${ignoreId}`); return null; },
      readdressBox: async (id, { host, netboxIpId: nid }) => { calls.push(`relink:${host}:${nid}`); stored = { ...stored, host, proxmox: { ...stored.proxmox, netboxIpId: nid } }; return stored; },
    },
    proxmoxStore: { getHost: async () => HOST },
    inventory: { refreshBox: async () => ({ boxId: 'B1', state, node: 'pve', vmid: 131, kind: 'lxc' }) },
    makeClient: () => client,
    netboxStore: { getSettings: async () => ({ ...nbSettings, dnsSuffix: 'lan.example.com' }) },
    makeNetboxClient: () => netbox,
    knownHosts: { forget: async (host, port) => { forgets.push([host, port]); return []; } },
    onReaddress: async ({ before, after }) => { calls.push(`hook:${before.host}->${after.host}`); },
    onContainerUp: (boxId) => { calls.push(`up:${boxId}`); },
    load: () => [], save: () => {}, sleep: async () => {}, pollMs: 0,
    now: () => '2026-09-02T00:00:00.000Z', makeId: () => 'J1',
    removeLinkedBox: async () => {},
    ...overrides,
  });
  return { manager, calls, forgets, getStored: () => stored, client, netbox };
}

// BOX as a qemu link. Not VM_BOX above: that one is another guest (vmid 200).
const READDRESS_VM_BOX = { ...BOX, proxmox: { ...BOX.proxmox, kind: 'qemu' } };
const VM_NET0 = 'virtio=BC:24:11:AA:BB:CC,bridge=vmbr0,tag=10';
const VM_CONFIG = { name: 'dev-01', net0: VM_NET0, ipconfig0: 'ip=192.168.1.10/24,gw=192.168.1.1', ide2: 'ceph:vm-131-cloudinit,media=cdrom,size=4M', agent: 'enabled=1' };
// A config write PVE answered with an error status, as the real client throws
// it: a definite refusal, so the read-back decides.
const refusal = (message, pveStatus = 500) => Object.assign(new Error(message), { pveStatus });

// readdressFixture's VM twin. `state` is live: the fake shutdown/start move it
// and inventory.refreshBox reports it. `client`, `boxStore` and `netbox` are
// merged over the fakes; every other key overrides a manager option.
function vmFixture(initial = 'running', { config = VM_CONFIG, agent = () => '192.168.30.7', client: clientOver = {}, boxStore: boxStoreOver = {}, netbox: netboxOver = {}, ...overrides } = {}) {
  let state = initial;
  const calls = [];
  const forgets = [];
  let stored = { ...READDRESS_VM_BOX, proxmox: { ...READDRESS_VM_BOX.proxmox, netboxIpId: 99 } };
  const client = {
    guestConfig: async (kind, node, vmid) => { calls.push(`config:${kind}:${node}:${vmid}`); return config; },
    setQemuConfig: async (node, vmid, params) => { calls.push(['set', params]); return null; },
    shutdownGuest: async (kind, node, vmid, opts) => { calls.push(['shutdown', opts ?? null]); state = 'stopped'; return 'UPID:shutdown'; },
    startGuest: async () => { calls.push('start'); state = 'running'; return 'UPID:start'; },
    taskStatus: async () => ({ status: 'stopped', exitstatus: 'OK' }),
    taskLog: async () => [], // pollPveTask tails the log on every poll
    qemuAgentInterfaces: async () => { calls.push('agent'); return { result: [{ 'hardware-address': 'bc:24:11:aa:bb:cc', 'ip-addresses': [{ 'ip-address-type': 'ipv4', 'ip-address': agent() }] }] }; },
    ...clientOver,
  };
  const netbox = {
    findPrefixByVlan: async (vid) => { calls.push(`prefix:${vid}`); return { id: 7, prefix: '192.168.30.0/24' }; },
    allocateIp: async (prefix, fields) => { calls.push(['allocate', prefix.prefix, fields]); return { id: 120, address: '192.168.30.7/24', gateway: '192.168.30.1' }; },
    findIpsByAddress: async (ip) => { calls.push(`lookup:${ip}`); return []; },
    releaseIp: async (id) => { calls.push(`release:${id}`); },
    ...netboxOver,
  };
  const manager = createProxmoxLifecycleManager({
    boxStore: {
      getBox: async (id) => id === 'B1' ? stored : undefined,
      uniquenessConflict: async ({ host }, ignoreId) => { calls.push(`unique:${host}:${ignoreId}`); return null; },
      readdressBox: async (id, { host, netboxIpId: nid }) => { calls.push(`relink:${host}:${nid}`); stored = { ...stored, host, proxmox: { ...stored.proxmox, netboxIpId: nid } }; return stored; },
      ...boxStoreOver,
    },
    proxmoxStore: { getHost: async () => HOST },
    inventory: { refreshBox: async () => ({ boxId: 'B1', state, node: 'pve', vmid: 131, kind: 'qemu' }) },
    makeClient: () => client,
    netboxStore: { getSettings: async () => ({ ...nbSettings, dnsSuffix: 'lan.example.com' }) },
    makeNetboxClient: () => netbox,
    knownHosts: { forget: async (host, port) => { forgets.push([host, port]); return []; } },
    onReaddress: async ({ before, after }) => { calls.push(`hook:${before.host}->${after.host}`); },
    onContainerUp: (boxId) => { calls.push(`up:${boxId}`); },
    load: () => [], save: () => {}, sleep: async () => {}, pollMs: 0,
    now: () => '2026-12-13T00:00:00.000Z', makeId: () => 'J1',
    removeLinkedBox: async () => {},
    agentConfirmMs: 50,
    ...overrides,
  });
  return { manager, calls, forgets, getStored: () => stored, setState: (s) => { state = s; } };
}

test('readdress on a running container: inspect, allocate, apply, relink, release old, forget both keys, fire hooks — in that order', async () => {
  const { manager, calls, forgets, getStored } = readdressFixture('running');
  const summary = await manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30 });
  expect(summary).toMatchObject({ id: 'J1', action: 'readdress', status: 'running', boxId: 'B1', kind: 'lxc' });
  await manager._settled('J1');
  const job = manager.getJob('J1');
  expect(job).toMatchObject({
    status: 'done', phase: 'done', error: null, vlan: 30,
    oldIp: '192.168.1.10/24', oldVlan: 10, oldNetboxIpId: 99, hostname: 'dev-01',
    ip: '192.168.30.7/24', gateway: '192.168.30.1', netboxIpId: 120,
  });
  expect(calls).toEqual([
    'config:lxc:pve:131',
    'prefix:30',
    ['allocate', '192.168.30.0/24', { status: 'active', description: 'tmuxifier: dev-01', dns_name: 'dev-01.lan.example.com' }],
    'unique:192.168.30.7:B1',
    `set:pve:131:${NET0_AFTER}`,
    'relink:192.168.30.7:120',
    'release:99',
    'lookup:192.168.1.10',
    'hook:192.168.1.10->192.168.30.7',
    'up:B1',
  ]);
  expect(forgets).toEqual([['192.168.30.7', undefined], ['192.168.1.10', undefined]]);
  expect(getStored().host).toBe('192.168.30.7');
  expect(job.log).toContain(`# before: ${NET0}`);
  expect(job.log).toContain('allocated 192.168.30.7/24 from 192.168.30.0/24 (gw 192.168.30.1, NetBox ip 120)');
  expect(job.log).toContain('released NetBox ip 99');
});

test('readdress on a stopped container does the same work but never signals container-up', async () => {
  const { manager, calls } = readdressFixture('stopped');
  await manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30 });
  await manager._settled('J1');
  expect(manager.getJob('J1').status).toBe('done');
  expect(calls).not.toContain('up:B1');
  expect(calls).toContain('hook:192.168.1.10->192.168.30.7');
});

test('readdress of a dhcp, hand-linked container: no old id, old address swept from the box host', async () => {
  const { manager, calls } = readdressFixture('running', {
    makeNetboxClient: () => ({
      findPrefixByVlan: async () => ({ id: 7, prefix: '192.168.30.0/24' }),
      allocateIp: async () => ({ id: 120, address: '192.168.30.7/24', gateway: '192.168.30.1' }),
      findIpsByAddress: async (ip) => { calls.push(`lookup:${ip}`); return [{ id: 42, address: '192.168.1.10/32' }]; },
      releaseIp: async (id) => { calls.push(`release:${id}`); },
    }),
  }, { net0: 'name=eth0,bridge=vmbr0,hwaddr=BC:24:11:00:00:01,ip=dhcp,type=veth', netboxIpId: null });
  await manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30 });
  await manager._settled('J1');
  const job = manager.getJob('J1');
  expect(job).toMatchObject({ status: 'done', oldIp: null, oldVlan: null, oldNetboxIpId: null, netboxIpId: 120 });
  expect(calls).toContain('set:pve:131:name=eth0,bridge=vmbr0,hwaddr=BC:24:11:00:00:01,ip=192.168.30.7/24,type=veth,tag=30,gw=192.168.30.1');
  expect(calls.filter((c) => typeof c === 'string' && c.startsWith('release:'))).toEqual(['release:42']);
  expect(calls).toContain('lookup:192.168.1.10');
});

test('a readdress that is handed the box\'s own current address keeps its fresh allocation out of the old-address sweep', async () => {
  const { manager, calls, getStored } = readdressFixture('running', {
    makeNetboxClient: () => ({
      findPrefixByVlan: async () => ({ id: 7, prefix: '192.168.1.0/24' }),
      allocateIp: async () => ({ id: 120, address: '192.168.1.10/24', gateway: '192.168.1.1' }),
      findIpsByAddress: async (ip) => { calls.push(`lookup:${ip}`); return [{ id: 120, address: '192.168.1.10/24' }, { id: 42, address: '192.168.1.10/32' }]; },
      releaseIp: async (id) => { calls.push(`release:${id}`); },
    }),
  }, { net0: 'name=eth0,bridge=vmbr0,hwaddr=BC:24:11:00:00:01,ip=dhcp,type=veth', netboxIpId: null });
  await manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 1 });
  await manager._settled('J1');
  const job = manager.getJob('J1');
  expect(job).toMatchObject({ status: 'done', netboxIpId: 120 });
  expect(getStored().proxmox.netboxIpId).toBe(120);
  expect(calls.filter((c) => typeof c === 'string' && c.startsWith('release:'))).toEqual(['release:42']);
  expect(job.log).toContain('kept NetBox ip 120');
});

test('a hostname-addressed box sweeps and forgets the old IP read from net0, never its own hostname', async () => {
  const { manager, calls, forgets } = readdressFixture('running', {}, {
    net0: NET0,
    box: { ...BOX, host: 'dev-01.lan.example.com' },
  });
  await manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30 });
  await manager._settled('J1');
  const job = manager.getJob('J1');
  expect(job.status).toBe('done');
  expect(calls).toContain('lookup:192.168.1.10');
  expect(calls).toContain('release:99');
  expect(forgets).toEqual([['192.168.30.7', undefined], ['192.168.1.10', undefined]]);
});

test('readdress uses the box label and no dns_name when the PVE hostname is not a DNS label', async () => {
  const { manager, calls } = readdressFixture('running', {}, { hostname: 'bad_host' });
  await manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30 });
  await manager._settled('J1');
  expect(calls).toContainEqual(['allocate', '192.168.30.0/24', { status: 'active', description: 'tmuxifier: dev-01' }]);
});

test('readdress refusals create no job: template, missing state, setup running, bad vlan, vlan on a power action, NetBox unconfigured', async () => {
  const template = readdressFixture('stopped', { inventory: { refreshBox: async () => ({ boxId: 'B1', state: 'stopped', node: 'pve', vmid: 131, kind: 'lxc', template: true }) } });
  await expect(template.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30 })).rejects.toMatchObject({ statusCode: 409 });
  const missing = readdressFixture('missing');
  await expect(missing.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30 })).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/cannot run from missing/) });
  const setup = readdressFixture('running', { setupRunning: () => true });
  await expect(setup.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30 })).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/setup/) });
  const ok = readdressFixture('running');
  for (const vlan of [undefined, 0, 4095, '30', 30.5]) {
    await expect(ok.manager.createJob({ boxId: 'B1', action: 'readdress', vlan })).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/vlan/) });
  }
  await expect(ok.manager.createJob({ boxId: 'B1', action: 'shutdown', vlan: 30 })).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/vlan/) });
  const noNetbox = readdressFixture('running', { netboxStore: null });
  await expect(noNetbox.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30 })).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/NetBox/) });
  const unconfigured = readdressFixture('running', { netboxStore: { getSettings: async () => null } });
  await expect(unconfigured.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30 })).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/NetBox/) });
  for (const f of [template, missing, setup, ok, noNetbox, unconfigured]) expect(f.manager.listJobs()).toEqual([]);
});

test('readdress createJob accepts a VM only with a matching expectState', async () => {
  const f = vmFixture('running');
  await expect(f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30 })).rejects.toMatchObject({ statusCode: 400, message: 'expectState is required to re-address a VM' });
  await expect(f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'stopped' })).rejects.toMatchObject({ statusCode: 409, message: 'guest is now running — refresh the Guests tab, then reopen Re-address' });
  for (const expectState of ['missing', '', 1, null]) {
    await expect(f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState })).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/expectState/) });
  }
  await expect(f.manager.createJob({ boxId: 'B1', action: 'reboot', expectState: 'running' })).rejects.toMatchObject({ statusCode: 400, message: 'expectState applies only to readdress' });
  expect(f.manager.listJobs()).toEqual([]);
  const summary = await f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'running' });
  expect(summary).toMatchObject({ action: 'readdress', kind: 'qemu', status: 'running' });
  expect(f.manager.getJob('J1').expectState).toBe('running');
  await f.manager._settled('J1'); // whatever it does until Task 3, it must not outlive the test
});

test('a container readdress needs no expectState but honours one', async () => {
  const f = readdressFixture('running');
  await expect(f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'stopped' })).rejects.toMatchObject({ statusCode: 409, message: 'guest is now running — refresh the Guests tab, then reopen Re-address' });
  await f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30 });
  await f.manager._settled('J1');
  expect(f.manager.getJob('J1')).toMatchObject({ status: 'done', expectState: null });
});

test('a guest whose state changed between createJob and the run fails with nothing changed', async () => {
  let n = 0; // createJob reads 'stopped'; the job's own read finds 'running'
  const f = readdressFixture('stopped', { inventory: { refreshBox: async () => ({ boxId: 'B1', state: n++ === 0 ? 'stopped' : 'running', node: 'pve', vmid: 131, kind: 'lxc' }) } });
  await f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'stopped' });
  await f.manager._settled('J1');
  expect(f.manager.getJob('J1')).toMatchObject({ status: 'error', error: 'guest is now running, not stopped — nothing was changed' });
  expect(f.calls).toEqual([]);
});

test('readdress fails before any NetBox call when the container has no net0', async () => {
  const { manager, calls } = readdressFixture('running', {}, { net0: null });
  await manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30 });
  await manager._settled('J1');
  expect(manager.getJob('J1')).toMatchObject({ status: 'error', phase: 'inspect', error: expect.stringMatching(/net0/) });
  expect(calls).toEqual(['config:lxc:pve:131']);
});

test('a uniqueness conflict on the new address fails the job and releases the fresh allocation, touching neither PVE nor the old record', async () => {
  const { manager, calls, getStored } = readdressFixture('running', {
    boxStore: {
      getBox: async () => ({ ...BOX, proxmox: { ...BOX.proxmox, netboxIpId: 99 } }),
      uniquenessConflict: async () => 'box host already exists',
      readdressBox: async () => { throw new Error('must not be called'); },
    },
  });
  await manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30 });
  await manager._settled('J1');
  const job = manager.getJob('J1');
  expect(job).toMatchObject({ status: 'error', phase: 'allocate-ip', error: expect.stringMatching(/host already exists/), netboxIpId: null });
  expect(calls.filter((c) => typeof c === 'string' && c.startsWith('set:'))).toEqual([]);
  expect(calls.filter((c) => typeof c === 'string' && c.startsWith('release:'))).toEqual(['release:120']);
  expect(job.log).toContain('released NetBox ip 120 (unused allocation)');
  expect(getStored().host).toBe('192.168.1.10');
});

test('an apply failure releases the fresh allocation and leaves the old record and the box untouched', async () => {
  const { manager, calls, getStored } = readdressFixture('running', {
    makeClient: () => ({
      guestConfig: async () => ({ hostname: 'dev-01', net0: NET0 }),
      setLxcConfig: async () => { throw new Error('hotplug failed'); },
    }),
  });
  await manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30 });
  await manager._settled('J1');
  const job = manager.getJob('J1');
  expect(job).toMatchObject({ status: 'error', phase: 'apply', error: 'hotplug failed', netboxIpId: null });
  expect(calls.filter((c) => typeof c === 'string' && c.startsWith('release:'))).toEqual(['release:120']);
  expect(calls.filter((c) => typeof c === 'string' && c.startsWith('relink:'))).toEqual([]);
  expect(getStored().host).toBe('192.168.1.10');
});

test('a relink failure after the container moved names both addresses and releases nothing', async () => {
  const { manager, calls } = readdressFixture('running', {
    boxStore: {
      getBox: async () => ({ ...BOX, proxmox: { ...BOX.proxmox, netboxIpId: 99 } }),
      uniquenessConflict: async () => null,
      readdressBox: async () => { throw new Error('disk write failed'); },
    },
  });
  await manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30 });
  await manager._settled('J1');
  const job = manager.getJob('J1');
  expect(job.status).toBe('error');
  expect(job.phase).toBe('relink');
  expect(job.error).toContain('192.168.30.7');
  expect(job.error).toContain('192.168.1.10');
  expect(job.error).toContain('disk write failed');
  expect(job.netboxIpId).toBe(120);
  expect(calls.filter((c) => typeof c === 'string' && c.startsWith('release:'))).toEqual([]);
});

test('a failing old-record release or a throwing hook never fails a readdress job', async () => {
  const { manager } = readdressFixture('running', {
    makeNetboxClient: () => ({
      findPrefixByVlan: async () => ({ id: 7, prefix: '192.168.30.0/24' }),
      allocateIp: async () => ({ id: 120, address: '192.168.30.7/24', gateway: '192.168.30.1' }),
      findIpsByAddress: async () => { throw new Error('netbox down'); },
      releaseIp: async () => { throw new Error('netbox down'); },
    }),
    onReaddress: async () => { throw new Error('exitMaster exploded'); },
    knownHosts: { forget: async () => { throw new Error('ssh-keygen missing'); } },
  });
  await manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30 });
  await manager._settled('J1');
  const job = manager.getJob('J1');
  expect(job).toMatchObject({ status: 'done', phase: 'done', netboxIpId: 120 });
  expect(job.log).toContain('could not release NetBox ip 99: netbox down');
});

test('boot reconcile releases an allocation interrupted at allocate-ip and only logs one interrupted at apply or later', async () => {
  const released = [];
  const { manager } = readdressFixture('running', {
    load: () => [
      { id: 'A', action: 'readdress', boxId: 'B1', status: 'running', phase: 'allocate-ip', netboxIpId: 120, log: '', createdAt: '2026-09-01T00:00:00Z' },
      { id: 'B', action: 'readdress', boxId: 'B1', status: 'running', phase: 'apply', netboxIpId: 121, log: '', createdAt: '2026-09-01T00:00:01Z' },
      { id: 'C', action: 'readdress', boxId: 'B1', status: 'running', phase: 'inspect', netboxIpId: null, log: '', createdAt: '2026-09-01T00:00:02Z' },
    ],
    makeNetboxClient: () => ({ releaseIp: async (id) => { released.push(id); } }),
  });
  await manager._reconciled();
  expect(released).toEqual([120]);
  expect(manager.getJob('A')).toMatchObject({ status: 'interrupted', netboxIpId: null });
  expect(manager.getJob('A').log).toContain('released NetBox ip 120');
  expect(manager.getJob('B')).toMatchObject({ status: 'interrupted', netboxIpId: 121 });
  expect(manager.getJob('B').log).toContain('NetBox ip 121 may be in use');
  expect(manager.getJob('C')).toMatchObject({ status: 'interrupted', netboxIpId: null });
});

// ── readdress on a stopped VM: net0 and cloud-init's ipconfig0 in one write ──
test('readdress on a stopped VM: one config write with both keys, relink, release, no power call, no agent call', async () => {
  const f = vmFixture('stopped');
  await f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'stopped' });
  await f.manager._settled('J1');
  expect(f.manager.getJob('J1')).toMatchObject({ status: 'done', phase: 'done', error: null, oldIp: '192.168.1.10/24', oldVlan: 10, oldNetboxIpId: 99, hostname: 'dev-01', ip: '192.168.30.7/24', netboxIpId: 120 });
  expect(f.calls).toEqual([
    'config:qemu:pve:131',
    'prefix:30',
    ['allocate', '192.168.30.0/24', { status: 'active', description: 'tmuxifier: dev-01', dns_name: 'dev-01.lan.example.com' }],
    'unique:192.168.30.7:B1',
    ['set', { net0: 'virtio=BC:24:11:AA:BB:CC,bridge=vmbr0,tag=30', ipconfig0: 'ip=192.168.30.7/24,gw=192.168.30.1' }],
    'relink:192.168.30.7:120',
    'release:99',
    'lookup:192.168.1.10',
    'hook:192.168.1.10->192.168.30.7',
  ]);
  expect(f.forgets).toEqual([['192.168.30.7', undefined], ['192.168.1.10', undefined]]);
});

test('a dhcp VM becomes static and its old address is swept from the box host; IPv6 keys survive', async () => {
  const f = vmFixture('stopped', { config: { ...VM_CONFIG, ipconfig0: 'ip=dhcp,ip6=auto' } });
  await f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'stopped' });
  await f.manager._settled('J1');
  expect(f.manager.getJob('J1')).toMatchObject({ status: 'done', oldIp: null });
  expect(f.calls).toContainEqual(['set', { net0: 'virtio=BC:24:11:AA:BB:CC,bridge=vmbr0,tag=30', ipconfig0: 'ip=192.168.30.7/24,gw=192.168.30.1,ip6=auto' }]);
  expect(f.calls).toContain('lookup:192.168.1.10');
});

test('a VM\'s before line bounds net0 and ipconfig0 to 256 characters each; the write and the read-back use them whole', async () => {
  const net0 = `${VM_NET0},x=${'a'.repeat(400)}`;
  const ipconfig0 = `ip=192.168.1.10/24,gw=192.168.1.1,ip6=${'f'.repeat(400)}`;
  const long = { ...VM_CONFIG, net0, ipconfig0 };
  const f = vmFixture('stopped', { config: long });
  await f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'stopped' });
  await f.manager._settled('J1');
  const job = f.manager.getJob('J1');
  expect(job.status).toBe('done');
  expect(job.log).toContain(`# before: ${net0.slice(0, 256)} | ${ipconfig0.slice(0, 256)}\n`);
  expect(f.calls).toContainEqual(['set', { net0: `virtio=BC:24:11:AA:BB:CC,bridge=vmbr0,tag=30,x=${'a'.repeat(400)}`, ipconfig0: `ip=192.168.30.7/24,gw=192.168.30.1,ip6=${'f'.repeat(400)}` }]);
  // A refused write whose config reads back changed only past character 256 still counts as changed.
  const tail = { ...long, ipconfig0: `${ipconfig0.slice(0, -1)}e` };
  const refused = vmFixture('stopped', { client: { guestConfig: (() => { let n = 0; return async () => (n++ === 0 ? long : tail); })(), setQemuConfig: async () => { throw refusal('config locked'); } } });
  await refused.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'stopped' });
  await refused.manager._settled('J1');
  expect(refused.manager.getJob('J1')).toMatchObject({ status: 'error', phase: 'apply', netboxIpId: 120 });
  expect(refused.calls.filter((c) => typeof c === 'string' && c.startsWith('release:'))).toEqual([]);
});

test('a VM without a cloud-init drive, without net0 or without a bridge fails at inspect with nothing allocated', async () => {
  const { ide2, ...noDrive } = VM_CONFIG;
  const cases = [[noDrive, 'VM has no cloud-init drive — its address cannot be changed from Tmuxifier'],
    [{ ...VM_CONFIG, net0: undefined }, 'VM has no net0 interface'],
    [{ ...VM_CONFIG, net0: 'virtio=BC:24:11:AA:BB:CC,tag=10' }, 'VM net0 has no bridge']];
  for (const [config, error] of cases) {
    const f = vmFixture('stopped', { config });
    await f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'stopped' });
    await f.manager._settled('J1');
    expect(f.manager.getJob('J1')).toMatchObject({ status: 'error', phase: 'inspect', error });
    expect(f.calls).toEqual(['config:qemu:pve:131']);
  }
});

test('a config write that answers with a task id is polled before the box is relinked', async () => {
  const order = [];
  const f = vmFixture('stopped', { client: {
    setQemuConfig: async () => { order.push('set'); return 'UPID:config'; },
    taskStatus: async (node, upid) => { order.push(`task:${upid}`); return { status: 'stopped', exitstatus: 'OK' }; },
  }, boxStore: { readdressBox: async (id, patch) => { order.push('relink'); return { ...READDRESS_VM_BOX, host: patch.host }; } } });
  await f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'stopped' });
  await f.manager._settled('J1');
  expect(order).toEqual(['set', 'task:UPID:config', 'relink']);
});

test('VM apply failure releases the fresh allocation; VM relink failure releases nothing and says VM', async () => {
  const apply = vmFixture('stopped', { client: { setQemuConfig: async () => { throw refusal('config locked'); } } });
  await apply.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'stopped' });
  await apply.manager._settled('J1');
  expect(apply.manager.getJob('J1')).toMatchObject({ status: 'error', phase: 'apply', error: 'config locked', netboxIpId: null });
  expect(apply.calls.filter((c) => typeof c === 'string' && c.startsWith('release:'))).toEqual(['release:120']);
  const relink = vmFixture('stopped', { boxStore: { readdressBox: async () => { throw new Error('disk write failed'); } } });
  await relink.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'stopped' });
  await relink.manager._settled('J1');
  const job = relink.manager.getJob('J1');
  expect(job).toMatchObject({ status: 'error', phase: 'relink', netboxIpId: 120 });
  expect(job.error).toBe('VM is now set to 192.168.30.7 but the box still points at 192.168.1.10 — edit the box host by hand (disk write failed)');
  expect(relink.calls.filter((c) => typeof c === 'string' && c.startsWith('release:'))).toEqual([]);
});

test('a VM handed the address it already has keeps its fresh allocation out of the old-address sweep', async () => {
  const f = vmFixture('stopped', { config: { ...VM_CONFIG, ipconfig0: 'ip=192.168.30.7/24,gw=192.168.30.1' }, netbox: { findIpsByAddress: async () => [{ id: 120, address: '192.168.30.7/24' }, { id: 55, address: '192.168.30.7/32' }] } });
  await f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'stopped' });
  await f.manager._settled('J1');
  expect(f.calls.filter((c) => typeof c === 'string' && c.startsWith('release:'))).toEqual(['release:99', 'release:55']);
  // allocate-ip forgets the new address, verify the old one: ipconfig0's, not the box host's
  expect(f.forgets).toEqual([['192.168.30.7', undefined], ['192.168.30.7', undefined]]);
});

test('a config task that fails ends the job at apply and releases the fresh allocation', async () => {
  const f = vmFixture('stopped', { client: {
    setQemuConfig: async () => 'UPID:config',
    taskStatus: async () => ({ status: 'stopped', exitstatus: 'locked' }),
  } });
  await f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'stopped' });
  await f.manager._settled('J1');
  expect(f.manager.getJob('J1')).toMatchObject({ status: 'error', phase: 'apply', error: 'task failed: locked', netboxIpId: null });
  expect(f.calls.filter((c) => typeof c === 'string' && c.startsWith('release:'))).toEqual(['release:120']);
});

test('a config write that answers anything but a task id is done, never polled', async () => {
  const order = [];
  const f = vmFixture('stopped', { client: {
    setQemuConfig: async () => { order.push('set'); return 'not-a-task'; },
    taskStatus: async (node, upid) => { order.push(`task:${upid}`); return { status: 'stopped', exitstatus: 'OK' }; },
  }, boxStore: { readdressBox: async (id, patch) => { order.push('relink'); return { ...READDRESS_VM_BOX, host: patch.host }; } } });
  await f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'stopped' });
  await f.manager._settled('J1');
  expect(f.manager.getJob('J1').status).toBe('done');
  expect(order).toEqual(['set', 'relink']);
});

// ── readdress on a running VM: shut down, write, start, confirm ─────────────
test('readdress on a running VM: shutdown before the write, start after the relink, agent confirms, then release', async () => {
  const f = vmFixture('running');
  await f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'running' });
  await f.manager._settled('J1');
  expect(f.manager.getJob('J1')).toMatchObject({ status: 'done', phase: 'done', error: null });
  expect(f.calls).toEqual([
    'config:qemu:pve:131', 'prefix:30',
    ['allocate', '192.168.30.0/24', { status: 'active', description: 'tmuxifier: dev-01', dns_name: 'dev-01.lan.example.com' }],
    'unique:192.168.30.7:B1',
    ['shutdown', null],
    ['set', { net0: 'virtio=BC:24:11:AA:BB:CC,bridge=vmbr0,tag=30', ipconfig0: 'ip=192.168.30.7/24,gw=192.168.30.1' }],
    'relink:192.168.30.7:120',
    'start', 'agent',
    'release:99', 'lookup:192.168.1.10',
    'hook:192.168.1.10->192.168.30.7', 'up:B1',
  ]);
  expect(f.manager.getJob('J1').log).toContain('# guest agent confirms 192.168.30.7');
});

test('a VM that will not shut down is left unwritten and the allocation is released', async () => {
  const f = vmFixture('running', { client: { shutdownGuest: async () => { throw new Error('guest agent timeout'); } } });
  await f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'running' });
  await f.manager._settled('J1');
  expect(f.manager.getJob('J1')).toMatchObject({ status: 'error', phase: 'shutdown', error: 'VM was not seen to shut down — nothing was written; it may still stop, check it in the Guests tab (guest agent timeout)', netboxIpId: null });
  expect(f.calls.filter((c) => Array.isArray(c) && c[0] === 'set')).toEqual([]);
  expect(f.calls.filter((c) => typeof c === 'string' && c.startsWith('release:'))).toEqual(['release:120']);
  expect(f.getStored().host).toBe('192.168.1.10');
});

test('a shutdown that failed but left the VM stopped says the VM is now stopped, writes nothing and never starts it', async () => {
  // PVE's shutdown task can fail on its own timeout while the guest powers off
  // afterwards: the fake shutdown stops the VM, its task still ends non-OK.
  const f = vmFixture('running', { client: { taskStatus: async () => ({ status: 'stopped', exitstatus: 'VM quit/powerdown failed' }) } });
  await f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'running' });
  await f.manager._settled('J1');
  const job = f.manager.getJob('J1');
  expect(job).toMatchObject({ status: 'error', phase: 'shutdown', netboxIpId: null,
    error: 'VM shut down but the job stopped there — nothing was written and the VM is now stopped: start it from the Guests tab (task failed: VM quit/powerdown failed)' });
  expect(job.log).toContain('# last seen state: stopped\n');
  expect(f.calls.filter((c) => Array.isArray(c) && c[0] === 'set')).toEqual([]);
  expect(f.calls.filter((c) => typeof c === 'string' && c.startsWith('release:'))).toEqual(['release:120']);
  expect(f.calls).not.toContain('start');
});

test('a failed shutdown whose state cannot be read afterwards says the VM was not seen to shut down', async () => {
  let n = 0; // createJob and the job's first read find it running; the read after the failure throws
  const f = vmFixture('running', {
    client: { shutdownGuest: async () => { throw new Error('guest agent timeout'); } },
    inventory: { refreshBox: async () => { if (n++ < 2) return { boxId: 'B1', state: 'running', node: 'pve', vmid: 131, kind: 'qemu' }; throw new Error('pve unreachable'); } },
  });
  await f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'running' });
  await f.manager._settled('J1');
  const job = f.manager.getJob('J1');
  expect(job).toMatchObject({ status: 'error', phase: 'shutdown', netboxIpId: null,
    error: 'VM was not seen to shut down — nothing was written; it may still stop, check it in the Guests tab (guest agent timeout)' });
  expect(job.log).not.toContain('# last seen state');
  expect(f.calls.filter((c) => typeof c === 'string' && c.startsWith('release:'))).toEqual(['release:120']);
  expect(f.calls).not.toContain('start');
});

test('an apply failure on a VM this job shut down releases the allocation and starts the VM again', async () => {
  const f = vmFixture('running', { client: { setQemuConfig: async () => { throw refusal('config locked'); } } });
  await f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'running' });
  await f.manager._settled('J1');
  expect(f.manager.getJob('J1')).toMatchObject({ status: 'error', phase: 'apply', error: 'config locked — the VM was started again at its old address', netboxIpId: null });
  expect(f.calls).toContain('start');
  expect(f.calls.filter((c) => typeof c === 'string' && c.startsWith('release:'))).toEqual(['release:120']);
  const released = f.calls.indexOf('release:120');
  expect(released).toBeGreaterThan(-1);
  expect(released).toBeLessThan(f.calls.indexOf('start')); // released first, then started
});

// After a failed write, a VM's config is read back: only both keys exactly as
// inspect saw them prove the write did not land.
const VM_CONFIG_WRITTEN = { ...VM_CONFIG, net0: 'virtio=BC:24:11:AA:BB:CC,bridge=vmbr0,tag=30', ipconfig0: 'ip=192.168.30.7/24,gw=192.168.30.1' };
const rereads = (second) => {
  let n = 0;
  return async () => { if (n++ === 0) return VM_CONFIG; return second(); };
};

test('an apply failure whose write may have landed keeps the fresh allocation and leaves the VM stopped', async () => {
  for (const second of [() => VM_CONFIG_WRITTEN, () => { throw new Error('pveproxy restarting'); }]) {
    const f = vmFixture('running', { client: { guestConfig: rereads(second), setQemuConfig: async () => { throw refusal('config locked'); } } });
    await f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'running' });
    await f.manager._settled('J1');
    const job = f.manager.getJob('J1');
    expect(job).toMatchObject({ status: 'error', phase: 'apply', netboxIpId: 120,
      error: 'config locked — the config write may have landed: NetBox ip 120 (192.168.30.7/24) was kept and the VM is stopped; check its network in Proxmox before starting it' });
    expect(job.log).toContain('# the config write may have landed: NetBox ip 120 (192.168.30.7/24) was kept and the VM is stopped; check its network in Proxmox before starting it');
    expect(f.calls.filter((c) => typeof c === 'string' && c.startsWith('release:'))).toEqual([]);
    expect(f.calls).not.toContain('start');
    expect(f.getStored().host).toBe('192.168.1.10');
  }
  const stopped = vmFixture('stopped', { client: { guestConfig: rereads(() => VM_CONFIG_WRITTEN), setQemuConfig: async () => { throw refusal('config locked'); } } });
  await stopped.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'stopped' });
  await stopped.manager._settled('J1');
  expect(stopped.manager.getJob('J1')).toMatchObject({ status: 'error', phase: 'apply', netboxIpId: 120,
    error: 'config locked — the config write may have landed: NetBox ip 120 (192.168.30.7/24) was kept; check its network in Proxmox' });
  expect(stopped.calls.filter((c) => typeof c === 'string' && c.startsWith('release:'))).toEqual([]);
});

test('a config task the job never saw end counts as a write that may have landed, whatever the read-back shows', async () => {
  // Only UPID:config misbehaves; the shutdown task answers as usual. guestConfig
  // keeps reading back the original config, so the read-back alone would release.
  const cases = [
    [{ taskStatus: async (node, upid) => { if (upid === 'UPID:config') throw new Error('pveproxy restarting'); return { status: 'stopped', exitstatus: 'OK' }; } }, {}, 'pveproxy restarting'],
    [{ taskStatus: async (node, upid) => (upid === 'UPID:config' ? { status: 'running' } : { status: 'stopped', exitstatus: 'OK' }) }, { taskTimeoutMs: 20 }, 'task timed out'],
  ];
  for (const [client, options, cause] of cases) {
    const f = vmFixture('running', { client: { setQemuConfig: async () => 'UPID:config', ...client }, ...options });
    await f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'running' });
    await f.manager._settled('J1');
    expect(f.manager.getJob('J1')).toMatchObject({ status: 'error', phase: 'apply', netboxIpId: 120,
      error: `${cause} — the config write may have landed: NetBox ip 120 (192.168.30.7/24) was kept and the VM is stopped; check its network in Proxmox before starting it` });
    expect(f.calls.filter((c) => typeof c === 'string' && c.startsWith('release:'))).toEqual([]);
    expect(f.calls).not.toContain('start');
  }
});

test('a config write PVE never answered, or answered with a pveproxy pseudo-status, may have landed and is never read back', async () => {
  // guestConfig keeps reading back the ORIGINAL config: a read-back made while
  // PVE is still inside the write would see it unchanged and release.
  const cases = [
    [() => new Error('Proxmox request timed out'), 'Proxmox request timed out'],
    [() => refusal('Proxmox API error 596: Connection timed out', 596), 'Proxmox API error 596: Connection timed out'],
  ];
  for (const [error, cause] of cases) {
    const f = vmFixture('running', { client: { setQemuConfig: async () => { throw error(); } } });
    await f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'running' });
    await f.manager._settled('J1');
    const job = f.manager.getJob('J1');
    expect(job).toMatchObject({ status: 'error', phase: 'apply', netboxIpId: 120,
      error: `${cause} — the config write may have landed: NetBox ip 120 (192.168.30.7/24) was kept and the VM is stopped; check its network in Proxmox before starting it` });
    expect(job.log).toContain('# the config write may have landed: NetBox ip 120 (192.168.30.7/24) was kept and the VM is stopped; check its network in Proxmox before starting it\n');
    expect(f.calls.filter((c) => typeof c === 'string' && c.startsWith('release:'))).toEqual([]);
    expect(f.calls).not.toContain('start');
    expect(f.calls.filter((c) => c === 'config:qemu:pve:131')).toHaveLength(1); // inspect's read only
    expect(f.getStored().host).toBe('192.168.1.10');
  }
});

test('a stopped VM found running or unreadable just before the write is not written and its allocation is released', async () => {
  for (const [late, error] of [
    [{ state: 'running' }, 'guest is now running, not stopped — nothing was changed'],
    [{ state: 'unknown', error: 'pve unreachable' }, 'guest is now unknown, not stopped — nothing was changed (pve unreachable)'],
  ]) {
    let n = 0; // createJob and the job's first read find it stopped; the read before the write does not
    const f = vmFixture('stopped', { inventory: { refreshBox: async () => ({ boxId: 'B1', node: 'pve', vmid: 131, kind: 'qemu', ...(n++ < 2 ? { state: 'stopped' } : late) }) } });
    await f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'stopped' });
    await f.manager._settled('J1');
    expect(f.manager.getJob('J1')).toMatchObject({ status: 'error', error, netboxIpId: null });
    expect(f.calls.filter((c) => Array.isArray(c) && c[0] === 'set')).toEqual([]);
    expect(f.calls.filter((c) => typeof c === 'string' && c.startsWith('release:'))).toEqual(['release:120']);
    expect(f.getStored().host).toBe('192.168.1.10');
  }
});

test('a relink failure leaves the VM stopped', async () => {
  const f = vmFixture('running', { boxStore: { readdressBox: async () => { throw new Error('disk write failed'); } } });
  await f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'running' });
  await f.manager._settled('J1');
  expect(f.manager.getJob('J1').error).toBe('VM is now set to 192.168.30.7 but the box still points at 192.168.1.10 — edit the box host by hand (disk write failed) — the VM is stopped');
  expect(f.calls).not.toContain('start');
});

test('a VM that does not start keeps both records with the box at the new address', async () => {
  const f = vmFixture('running', { client: { startGuest: async () => { throw new Error('storage offline'); } } });
  await f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'running' });
  await f.manager._settled('J1');
  const job = f.manager.getJob('J1');
  expect(job).toMatchObject({ status: 'error', phase: 'start', netboxIpId: 120 });
  expect(job.error).toBe('the new address is written and the box points at 192.168.30.7, but the VM did not start: start it from the Guests tab (storage offline)');
  expect(f.calls.filter((c) => typeof c === 'string' && c.startsWith('release:'))).toEqual([]);
  expect(job.log).toContain('# kept NetBox ip 99 (192.168.1.10/24): the move was not confirmed');
  expect(f.getStored().host).toBe('192.168.30.7');
});

test('a start task that ends non-OK, or one that ends OK but never reads running, fails at start and releases nothing', async () => {
  const cases = [
    // Only the start task fails; the shutdown task answers OK.
    [{ taskStatus: async (node, upid) => (upid === 'UPID:start' ? { status: 'stopped', exitstatus: 'storage offline' } : { status: 'stopped', exitstatus: 'OK' }) }, {}, 'task failed: storage offline'],
    // The start task ends OK, but PVE keeps reporting the VM stopped.
    [{ startGuest: async () => 'UPID:start' }, { taskTimeoutMs: 20 }, 'timed out waiting for running'],
  ];
  for (const [client, options, cause] of cases) {
    const f = vmFixture('running', { client, ...options });
    await f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'running' });
    await f.manager._settled('J1');
    const job = f.manager.getJob('J1');
    expect(job).toMatchObject({ status: 'error', phase: 'start', netboxIpId: 120,
      error: `the new address is written and the box points at 192.168.30.7, but the VM did not start: start it from the Guests tab (${cause})` });
    expect(job.log).toContain('# kept NetBox ip 99 (192.168.1.10/24): the move was not confirmed\n');
    expect(f.calls.filter((c) => typeof c === 'string' && c.startsWith('release:'))).toEqual([]);
    expect(f.calls).not.toContain('agent');
    expect(f.calls.filter((c) => typeof c === 'string' && c.startsWith('hook:'))).toEqual([]); // onReaddress is not run on a failed start
    expect(f.getStored().host).toBe('192.168.30.7');
  }
});

test('a shutdown task that ends OK but never reads stopped is not written and its allocation is released', async () => {
  // The shutdown task ends OK, but PVE keeps reporting the VM running.
  const f = vmFixture('running', { client: { shutdownGuest: async () => 'UPID:shutdown' }, shutdownTimeoutMs: 20 });
  await f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'running' });
  await f.manager._settled('J1');
  const job = f.manager.getJob('J1');
  expect(job).toMatchObject({ status: 'error', phase: 'shutdown', netboxIpId: null,
    error: 'VM was not seen to shut down — nothing was written; it may still stop, check it in the Guests tab (timed out waiting for stopped)' });
  expect(job.log).toContain('# last seen state: running\n');
  expect(f.calls.filter((c) => Array.isArray(c) && c[0] === 'set')).toEqual([]);
  expect(f.calls.filter((c) => typeof c === 'string' && c.startsWith('release:'))).toEqual(['release:120']);
  expect(f.calls).not.toContain('start');
});

test('agent answers: another address when time is up fails and releases nothing; a late new address succeeds', async () => {
  const stuck = vmFixture('running', { agent: () => '192.168.1.10' });
  await stuck.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'running' });
  await stuck.manager._settled('J1');
  expect(stuck.manager.getJob('J1')).toMatchObject({ status: 'error', phase: 'start',
    error: 'VM started but answers at 192.168.1.10, not 192.168.30.7 — its image did not apply the new cloud-init network config; it is on VLAN 30 and the box points at 192.168.30.7' });
  expect(stuck.calls.filter((c) => typeof c === 'string' && c.startsWith('release:'))).toEqual([]);
  let n = 0;
  const late = vmFixture('running', { agent: () => (n++ < 2 ? '192.168.1.10' : '192.168.30.7') });
  await late.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'running' });
  await late.manager._settled('J1');
  expect(late.manager.getJob('J1').status).toBe('done');
});

test('agent silent, unusable or absent: the job goes on, says so, and a disabled agent is never asked', async () => {
  for (const agent of [() => '127.0.0.1', () => '169.254.3.4', () => { throw new Error('QEMU guest agent is not running'); }]) {
    const f = vmFixture('running', { agent });
    await f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'running' });
    await f.manager._settled('J1');
    const job = f.manager.getJob('J1');
    expect(job.status).toBe('done');
    expect(job.log).toContain('guest agent did not confirm the move');
    expect(f.calls).toContain('release:99');
  }
  const wrongNic = vmFixture('running', { client: { qemuAgentInterfaces: async () => ({ result: [{ 'hardware-address': '00:11:22:33:44:55', 'ip-addresses': [{ 'ip-address-type': 'ipv4', 'ip-address': '192.168.1.10' }] }] }) } });
  await wrongNic.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'running' });
  await wrongNic.manager._settled('J1');
  expect(wrongNic.manager.getJob('J1').status).toBe('done');
  const off = vmFixture('running', { config: { ...VM_CONFIG, agent: '0' } });
  await off.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'running' });
  await off.manager._settled('J1');
  expect(off.manager.getJob('J1').status).toBe('done');
  expect(off.manager.getJob('J1').log).toContain('# guest agent is not enabled for this VM — releasing the old address without confirming the move\n');
  expect(off.calls).not.toContain('agent');
});

test('a guest agent naming the new address beside another on the same NIC confirms the move', async () => {
  const nic = { 'hardware-address': 'bc:24:11:aa:bb:cc', 'ip-addresses': [
    { 'ip-address-type': 'ipv4', 'ip-address': '192.168.1.10' }, { 'ip-address-type': 'ipv4', 'ip-address': '192.168.30.7' }] };
  const f = vmFixture('running', { client: { qemuAgentInterfaces: async () => ({ result: [nic] }) } });
  await f.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'running' });
  await f.manager._settled('J1');
  const job = f.manager.getJob('J1');
  expect(job).toMatchObject({ status: 'done', phase: 'done', error: null });
  expect(job.log).toContain('# guest agent confirms 192.168.30.7\n');
  expect(f.calls).toContain('release:99');
});

test('boot reconcile: a VM readdress interrupted at shutdown is released, at start it is only logged, and nothing is powered', async () => {
  const base = { action: 'readdress', boxId: 'B1', hostId: 'H1', node: 'pve', vmid: 131, kind: 'qemu', status: 'running', log: '', createdAt: '2026-12-13T00:00:00.000Z' };
  const f = vmFixture('stopped', { load: () => [{ ...base, id: 'S', phase: 'shutdown', netboxIpId: 130 }, { ...base, id: 'T', phase: 'start', netboxIpId: 131 }] });
  await f.manager._reconciled();
  expect(f.manager.getJob('S')).toMatchObject({ status: 'interrupted', netboxIpId: null });
  expect(f.manager.getJob('S').log).toContain('# interrupted at shutdown: the VM may have been shut down — nothing was written');
  expect(f.manager.getJob('T')).toMatchObject({ status: 'interrupted', netboxIpId: 131 });
  expect(f.calls.filter((c) => c === 'start' || (Array.isArray(c) && c[0] === 'shutdown'))).toEqual([]);
});

test('running-VM failure logs: the state last seen after a failed shutdown, a restart that also fails, the record kept on a wrong answer', async () => {
  const late = vmFixture('running', { client: { shutdownGuest: async () => 'UPID:shutdown', taskStatus: async () => ({ status: 'stopped', exitstatus: 'timeout' }) } });
  await late.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'running' });
  await late.manager._settled('J1');
  expect(late.manager.getJob('J1')).toMatchObject({ phase: 'shutdown', error: 'VM was not seen to shut down — nothing was written; it may still stop, check it in the Guests tab (task failed: timeout)' });
  expect(late.manager.getJob('J1').log).toContain('# last seen state: running');
  const down = vmFixture('running', { client: {
    setQemuConfig: async () => { throw refusal('config locked'); },
    startGuest: async () => { throw new Error('storage offline'); },
  } });
  await down.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'running' });
  await down.manager._settled('J1');
  expect(down.manager.getJob('J1')).toMatchObject({ phase: 'apply', error: 'config locked — the VM is stopped: start it from the Guests tab', netboxIpId: null });
  expect(down.manager.getJob('J1').log).toContain('# could not start the VM again: storage offline');
  const wrong = vmFixture('running', { agent: () => '192.168.1.10' });
  await wrong.manager.createJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'running' });
  await wrong.manager._settled('J1');
  expect(wrong.manager.getJob('J1').log).toContain('# kept NetBox ip 99 (192.168.1.10/24): the move was not confirmed');
  expect(wrong.forgets).toEqual([['192.168.30.7', undefined]]); // the old address's key stays
});

test('a VM readdress interrupted at apply or later is chaseable and its reconcile line says VM', async () => {
  const f = vmFixture('stopped', { load: () => [{ id: 'V', action: 'readdress', boxId: 'B1', hostId: 'H1', node: 'pve', vmid: 131, kind: 'qemu', status: 'running', phase: 'apply', netboxIpId: 121, log: '', createdAt: '2026-12-13T00:00:00.000Z' }] });
  await f.manager._reconciled();
  expect(f.manager.getJob('V')).toMatchObject({ status: 'interrupted', netboxIpId: 121 });
  expect(f.manager.getJob('V').log).toContain('# interrupted at apply: NetBox ip 121 may be in use by the VM — check it by hand');
});

test('a VM readdress interrupted after its shutdown says the VM may be stopped, and at start names the kept old record; a container says neither', async () => {
  const base = { action: 'readdress', boxId: 'B1', hostId: 'H1', node: 'pve', vmid: 131, status: 'running', log: '', createdAt: '2026-12-13T00:00:00.000Z', expectState: 'running', oldNetboxIpId: 99, oldIp: '192.168.1.10/24' };
  const f = vmFixture('stopped', { load: () => [
    { ...base, id: 'S', kind: 'qemu', phase: 'start', netboxIpId: 120 },
    { ...base, id: 'R', kind: 'qemu', phase: 'relink', netboxIpId: 121 },
    { ...base, id: 'L', kind: 'lxc', phase: 'apply', netboxIpId: 122 },
    { ...base, id: 'A', kind: 'qemu', phase: 'apply', netboxIpId: 123, expectState: 'stopped' },
    { ...base, id: 'M', kind: 'lxc', phase: 'relink', netboxIpId: 124 },
  ] });
  await f.manager._reconciled();
  const stopped = '# the VM may be stopped: start it from the Guests tab once its network is checked';
  const kept = '# kept NetBox ip 99 (192.168.1.10/24): the move was not confirmed';
  const boxLine = "# the box may still point at the old address: check the box host against the VM's network";
  expect(f.manager.getJob('S').log).toContain(stopped);
  expect(f.manager.getJob('S').log).toContain(kept);
  expect(f.manager.getJob('S').log).not.toContain(boxLine); // relinked by the time start runs
  expect(f.manager.getJob('R').log).toContain(stopped);
  expect(f.manager.getJob('R').log).not.toContain(kept);
  expect(f.manager.getJob('R').log).toContain(`${boxLine}\n`);
  // a VM that was stopped: the box line, never the stopped line
  expect(f.manager.getJob('A').log).toBe(`# interrupted at apply: NetBox ip 123 may be in use by the VM — check it by hand\n${boxLine}\n`);
  expect(f.manager.getJob('L').log).toBe('# interrupted at apply: NetBox ip 122 may be in use by the container — check it by hand\n');
  expect(f.manager.getJob('M').log).toBe('# interrupted at relink: NetBox ip 124 may be in use by the container — check it by hand\n');
  expect(f.calls.filter((c) => c === 'start' || (Array.isArray(c) && c[0] === 'shutdown'))).toEqual([]);
});

// ── Deprovision guard (cross-cluster follow, spec 2026-10-05) ──────────────
const FP_BOX = { ...BOX, proxmox: { ...BOX.proxmox, fp: { name: 'dev-01', mac: 'BC:24:11:AA:BB:CC' } } };

function guardFixture(searches, extra = {}) {
  const searched = [];
  const refreshArgs = [];
  const removed = [];
  const forgotten = [];
  const queue = [...searches];
  const { manager } = fixture('missing', {
    boxStore: { getBox: async (id) => (id === 'B1' ? (extra.box || FP_BOX) : undefined) },
    inventory: {
      refreshBox: async (box, opts) => { refreshArgs.push(opts); return { boxId: 'B1', state: 'missing', node: 'pve', vmid: 131, kind: 'lxc' }; },
      findFollowCandidates: async (box) => { searched.push(box.id); return queue.length > 1 ? queue.shift() : queue[0]; },
    },
    removeLinkedBox: async (id) => removed.push(id),
    knownHosts: { forget: async (host) => forgotten.push(host) },
  });
  return { manager, searched, refreshArgs, removed, forgotten };
}
const NONE = { found: [], unreachable: [] };
const ONE = { found: [{ hostId: 'H2', hostName: 'cluster-b', vmid: 305, node: 'b1n' }], unreachable: [] };

test('deprovision from missing is refused while the guest is found on another cluster', async () => {
  const { manager } = guardFixture([ONE]);
  await expect(manager.createJob({ boxId: 'B1', action: 'deprovision', confirmName: 'dev-01' }))
    .rejects.toMatchObject({ statusCode: 409, message: 'guest found on cluster-b as vmid 305 — Tmuxifier will re-link it on the next poll' });
  expect(manager.listJobs()).toEqual([]);
});

test('deprovision from missing is refused when several guests match', async () => {
  const two = { found: [ONE.found[0], { hostId: 'H3', hostName: 'cluster-c', vmid: 410, node: 'c1n' }], unreachable: [] };
  const { manager } = guardFixture([two]);
  await expect(manager.createJob({ boxId: 'B1', action: 'deprovision', confirmName: 'dev-01' }))
    .rejects.toMatchObject({ statusCode: 409, message: "2 guests match this box's fingerprint — re-link it with Edit link" });
});

test('deprovision from missing is refused when a cluster cannot be read', async () => {
  const { manager } = guardFixture([{ found: [], unreachable: ['cluster-b', 'cluster-c'] }]);
  await expect(manager.createJob({ boxId: 'B1', action: 'deprovision', confirmName: 'dev-01' }))
    .rejects.toMatchObject({ statusCode: 409, message: 'cannot rule out that this guest moved: cluster-b, cluster-c unreachable — retry, or remove the box instead' });
});

test('deprovision from missing proceeds when the fingerprint is found nowhere', async () => {
  const { manager, removed } = guardFixture([NONE]);
  const job = await manager.createJob({ boxId: 'B1', action: 'deprovision', confirmName: 'dev-01' });
  await manager._settled(job.id);
  expect(manager.getJob(job.id).status).toBe('done');
  expect(removed).toEqual(['B1']);
});

test('a link without a fingerprint never searches — today\'s missing-deprovision path, unchanged', async () => {
  const { manager, searched, removed } = guardFixture([ONE], { box: BOX });
  const job = await manager.createJob({ boxId: 'B1', action: 'deprovision', confirmName: 'dev-01' });
  await manager._settled(job.id);
  expect(searched).toEqual([]);
  expect(removed).toEqual(['B1']);
});

test('a guest that appears elsewhere after createJob fails the job before any cleanup', async () => {
  const { manager, removed, forgotten } = guardFixture([NONE, ONE]);
  const job = await manager.createJob({ boxId: 'B1', action: 'deprovision', confirmName: 'dev-01' });
  await manager._settled(job.id);
  expect(manager.getJob(job.id)).toMatchObject({ status: 'error', error: 'guest found on cluster-b as vmid 305 — Tmuxifier will re-link it on the next poll' });
  expect(removed).toEqual([]);
  expect(forgotten).toEqual([]);
});

test('createJob refreshes with follow:false so its pre-check can never re-home the link', async () => {
  const { manager, refreshArgs } = guardFixture([NONE]);
  const job = await manager.createJob({ boxId: 'B1', action: 'deprovision', confirmName: 'dev-01' });
  await manager._settled(job.id);
  expect(refreshArgs[0]).toEqual({ follow: false }); // createJob's pre-check; the running job's own refreshes come later
});

test('deprovision from missing is refused while another box carries the same fingerprint', async () => {
  const { manager, removed } = guardFixture([{ found: [], unreachable: [], locked: [], twins: ['web01', 'web02'] }]);
  await expect(manager.createJob({ boxId: 'B1', action: 'deprovision', confirmName: 'dev-01' }))
    .rejects.toMatchObject({ statusCode: 409, message: 'box web01 carries the same fingerprint — re-link or remove one of them first' });
  expect(removed).toEqual([]);
});

test('deprovision from missing is refused while a same-name guest is locked mid-migration', async () => {
  const { manager, removed } = guardFixture([{ found: [], unreachable: [], locked: [{ hostId: 'H2', hostName: 'cluster-b', vmid: 305 }], twins: [] }]);
  await expect(manager.createJob({ boxId: 'B1', action: 'deprovision', confirmName: 'dev-01' }))
    .rejects.toMatchObject({ statusCode: 409, message: 'guest may be mid-migration: cluster-b vmid 305 is locked — retry shortly, or remove the box instead' });
  expect(removed).toEqual([]);
});

test('a locked guest appearing after createJob fails the job before any cleanup', async () => {
  const { manager, removed, forgotten } = guardFixture([NONE, { found: [], unreachable: [], locked: [{ hostId: 'H2', hostName: 'cluster-b', vmid: 305 }], twins: [] }]);
  const job = await manager.createJob({ boxId: 'B1', action: 'deprovision', confirmName: 'dev-01' });
  await manager._settled(job.id);
  expect(manager.getJob(job.id)).toMatchObject({ status: 'error', error: 'guest may be mid-migration: cluster-b vmid 305 is locked — retry shortly, or remove the box instead' });
  expect(removed).toEqual([]);
  expect(forgotten).toEqual([]);
});

test.each([
  ['a match outranks a twin', { found: ONE.found, unreachable: [], locked: [], twins: ['web01'] }, 'guest found on cluster-b as vmid 305 — Tmuxifier will re-link it on the next poll'],
  ['a twin outranks an unreadable cluster', { found: [], unreachable: ['cluster-c'], locked: [], twins: ['web01'] }, 'box web01 carries the same fingerprint — re-link or remove one of them first'],
  ['an unreadable cluster outranks a locked guest', { found: [], unreachable: ['cluster-c'], locked: [{ hostId: 'H2', hostName: 'cluster-b', vmid: 305 }], twins: [] }, 'cannot rule out that this guest moved: cluster-c unreachable — retry, or remove the box instead'],
  ['a locked guest falls back to its host id', { found: [], unreachable: [], locked: [{ hostId: 'H2', hostName: null, vmid: 305 }], twins: [] }, 'guest may be mid-migration: H2 vmid 305 is locked — retry shortly, or remove the box instead'],
])('refusal precedence: %s', async (_label, search, message) => {
  const { manager } = guardFixture([search]);
  await expect(manager.createJob({ boxId: 'B1', action: 'deprovision', confirmName: 'dev-01' }))
    .rejects.toMatchObject({ statusCode: 409, message });
});
