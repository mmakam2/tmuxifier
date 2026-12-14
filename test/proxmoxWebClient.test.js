import { test, expect, afterEach } from 'vitest';
import { pve } from '../src/web/proxmox.ts';

// proxmox.ts calls the global fetch; stub it with a fake Response and restore after each test.
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

function stubFetch(response) {
  const calls = [];
  globalThis.fetch = async (url, opts) => { calls.push({ url, opts }); return response; };
  return calls;
}

test('pve.inspect resolves the parsed JSON body (jr must await the fetch promise)', async () => {
  const body = { reachable: true, fingerprint256: 'AB:CD', subject: 'pve', issuer: 'pve', validTo: 'x', caValid: false };
  const calls = stubFetch({ ok: true, status: 200, statusText: 'OK', json: async () => body });
  const r = await pve.inspect('pve.example.com:8006');
  expect(r).toEqual(body);
  expect(calls[0].url).toBe('/api/proxmox/inspect');
  expect(calls[0].opts.method).toBe('POST');
  expect(JSON.parse(calls[0].opts.body)).toEqual({ endpoint: 'pve.example.com:8006' });
});

test('pve.hosts resolves a GET JSON body', async () => {
  const hosts = [{ id: 'h1', name: 'lab', hasToken: true }];
  stubFetch({ ok: true, status: 200, statusText: 'OK', json: async () => hosts });
  expect(await pve.hosts()).toEqual(hosts);
});

test('a non-ok response rejects with the server error message', async () => {
  stubFetch({ ok: false, status: 400, statusText: 'Bad Request', json: async () => ({ error: 'invalid endpoint' }) });
  await expect(pve.inspect('bad host')).rejects.toThrow(/invalid endpoint/);
});

test('pve.updatePreset sends the full spec as JSON with PUT', async () => {
  const updated = { id: 'P1', name: 'production', cores: 4 };
  const calls = stubFetch({ ok: true, status: 200, statusText: 'OK', json: async () => updated });
  const spec = { name: 'production', cores: 4 };

  expect(await pve.updatePreset('P1', spec)).toEqual(updated);
  expect(calls[0].url).toBe('/api/proxmox/presets/P1');
  expect(calls[0].opts).toMatchObject({
    method: 'PUT', headers: { 'content-type': 'application/json' },
  });
  expect(JSON.parse(calls[0].opts.body)).toEqual(spec);
});

test('lifecycle and guest fetch methods use exact routes and bodies', async () => {
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, opts });
    return { ok: true, status: 200, statusText: 'OK', json: async () => [] };
  };
  await pve.linkedGuests();
  await pve.nodeGuests('H1', 'pve/a');
  await pve.createLifecycleJob({ boxId: 'B1', action: 'deprovision', confirmName: 'dev-01' });
  await pve.lifecycleJobs();
  await pve.lifecycleJob('L1');
  expect(calls.map((call) => call.url)).toEqual([
    '/api/proxmox/guests',
    '/api/proxmox/hosts/H1/nodes/pve%2Fa/guests',
    '/api/proxmox/lifecycle-jobs',
    '/api/proxmox/lifecycle-jobs',
    expect.stringMatching(/^\/api\/proxmox\/lifecycle-jobs\/L1\?t=/),
  ]);
  expect(calls[2].opts.method).toBe('POST');
  expect(JSON.parse(calls[2].opts.body)).toEqual({ boxId: 'B1', action: 'deprovision', confirmName: 'dev-01' });
});

test('VM template fetchers use exact routes', async () => {
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, opts });
    return { ok: true, status: 200, statusText: 'OK', json: async () => [] };
  };
  await pve.vmTemplates('H1');
  await pve.vmTemplateFacts('H1', 9000);
  expect(calls.map((call) => call.url)).toEqual([
    '/api/proxmox/hosts/H1/vm-templates',
    '/api/proxmox/hosts/H1/vm-templates/9000',
  ]);
  expect(calls.every((call) => call.opts === undefined)).toBe(true);
});

test('pve.guestNet GETs the box net route and createLifecycleJob carries vlan', async () => {
  const net = { hostname: 'dev-01', bridge: 'vmbr0', vlan: 20, ip: '192.168.20.5/24', gateway: '192.168.20.1' };
  const calls = stubFetch({ ok: true, status: 200, statusText: 'OK', json: async () => net });
  expect(await pve.guestNet('B1')).toEqual(net);
  expect(calls[0].url).toBe('/api/boxes/B1/proxmox/net');
  const calls2 = stubFetch({ ok: true, status: 201, statusText: 'Created', json: async () => ({ id: 'L1' }) });
  await pve.createLifecycleJob({ boxId: 'B1', action: 'readdress', vlan: 30 });
  expect(calls2[0].url).toBe('/api/proxmox/lifecycle-jobs');
  expect(JSON.parse(calls2[0].opts.body)).toEqual({ boxId: 'B1', action: 'readdress', vlan: 30 });
  const calls3 = stubFetch({ ok: true, status: 201, statusText: 'Created', json: async () => ({ id: 'L2' }) });
  await pve.createLifecycleJob({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'running' });
  expect(JSON.parse(calls3[0].opts.body)).toEqual({ boxId: 'B1', action: 'readdress', vlan: 30, expectState: 'running' });
});
