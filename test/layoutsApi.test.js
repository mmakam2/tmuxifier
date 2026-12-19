import { test, expect, afterEach } from 'vitest';
import { layoutsApi } from '../src/web/layouts.ts';

// The request each call makes, against a recording stand-in for fetch: the layer is a thin map from
// a call to a route, and what it must not get wrong is the path (an id or a slot is encoded), the
// method and the body the routes of server-routes.md read.
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

function stub(body = {}) {
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, opts });
    return { ok: true, status: 200, statusText: 'OK', json: async () => body };
  };
  return calls;
}

const draft = { root: { orientation: 'row', children: ['p1', 'p2'], ratios: [0.5, 0.5] }, focused: 'p1',
  panes: { p1: { box: 'web01', session: 'api' }, p2: { box: '__local__', session: 'local' } } };

test('list reads the layouts', async () => {
  const calls = stub([{ id: 'ly-1' }]);
  await expect(layoutsApi.list()).resolves.toEqual([{ id: 'ly-1' }]);
  expect(calls).toHaveLength(1);
  expect(calls[0].url).toBe('/api/layouts');
  expect(calls[0].opts).toBeUndefined();
});

test('save posts the name beside the draft, and nothing else', async () => {
  const calls = stub({ layout: { id: 'ly-1' }, unread: ['p2'] });
  await expect(layoutsApi.save('Ops', draft)).resolves.toEqual({ layout: { id: 'ly-1' }, unread: ['p2'] });
  expect(calls[0].url).toBe('/api/layouts');
  expect(calls[0].opts.method).toBe('POST');
  expect(calls[0].opts.headers).toEqual({ 'content-type': 'application/json' });
  expect(JSON.parse(calls[0].opts.body)).toEqual({ name: 'Ops', ...draft });
});

test('update patches the layout\'s own path with a rename, a stage or both', async () => {
  const calls = stub({ layout: { id: 'ly-1' }, unread: [] });
  await layoutsApi.update('ly-1', { name: 'Ops 2' });
  await layoutsApi.update('ly-1', { stage: draft });
  expect(calls.map((c) => [c.url, c.opts.method])).toEqual([['/api/layouts/ly-1', 'PATCH'], ['/api/layouts/ly-1', 'PATCH']]);
  expect(JSON.parse(calls[0].opts.body)).toEqual({ name: 'Ops 2' });
  expect(JSON.parse(calls[1].opts.body)).toEqual({ stage: draft });
});

test('remove deletes the layout\'s own path and sends no body', async () => {
  const calls = stub({ ok: true });
  await expect(layoutsApi.remove('ly-1')).resolves.toEqual({ ok: true });
  expect(calls[0].url).toBe('/api/layouts/ly-1');
  expect(calls[0].opts).toEqual({ method: 'DELETE' });
});

test('create posts the kind and the layout\'s stamp to the slot\'s path, and carries no session, window or arrangement', async () => {
  const calls = stub({ ok: true, what: 'window' });
  await expect(layoutsApi.create('ly-1', 'p2', 'window', '2026-12-19T10:00:00.000Z')).resolves.toEqual({ ok: true, what: 'window' });
  expect(calls[0].url).toBe('/api/layouts/ly-1/panes/p2/create');
  expect(calls[0].opts.method).toBe('POST');
  expect(JSON.parse(calls[0].opts.body)).toEqual({ what: 'window', stamp: '2026-12-19T10:00:00.000Z' });
});

test('an id and a slot are encoded into the path, so neither can add a segment or a query', async () => {
  const calls = stub({ ok: true });
  await layoutsApi.remove('a/b?c');
  await layoutsApi.update('a/b?c', { name: 'x' });
  await layoutsApi.create('a/b?c', '../p1#', 'session', '2026-12-19T10:00:00.000Z');
  expect(calls.map((c) => c.url)).toEqual([
    '/api/layouts/a%2Fb%3Fc',
    '/api/layouts/a%2Fb%3Fc',
    '/api/layouts/a%2Fb%3Fc/panes/..%2Fp1%23/create',
  ]);
});

test('a refusal rejects with the server\'s message and its status', async () => {
  globalThis.fetch = async () => ({ ok: false, status: 409, statusText: 'Conflict', json: async () => ({ error: 'a layout named "Ops" already exists' }) });
  const err = await layoutsApi.save('Ops', draft).catch((e) => e);
  expect(err.message).toBe('a layout named "Ops" already exists');
  expect(err.status).toBe(409);
});
