import { test, expect } from 'vitest';
import { createFreshProbe } from '../src/web/freshProbe.ts';

// The pane header's dropdown is reached for with the pointer, so its refresh
// fires on hover AND on the click that follows — and a user worrying it open
// and shut would otherwise spend one SSH round trip per pointer event. This is
// the policy that keeps that to one: single-flight per box, a short freshness
// window, and a cap on how long a caller will wait for an answer.

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function harness({ freshMs = 2000 } = {}) {
  let clock = 1000;
  const calls = [];
  const pending = [];
  const probe = (id) => {
    calls.push(id);
    const d = deferred();
    pending.push(d);
    return d.promise;
  };
  const fp = createFreshProbe({ probe, now: () => clock, freshMs });
  return { fp, calls, pending, tick: (ms) => { clock += ms; }, at: () => clock };
}

test('refresh probes the box and resolves once the probe lands', async () => {
  const h = harness();
  let done = false;
  const p = h.fp.refresh('b1').then(() => { done = true; });
  expect(h.calls).toEqual(['b1']);
  expect(done).toBe(false);
  h.pending[0].resolve();
  await p;
  expect(done).toBe(true);
});

// Two pointer events for one gesture (enter, then down) must not mean two
// probes: the second joins the first rather than queueing behind it.
test('concurrent refreshes of one box share a single probe', async () => {
  const h = harness();
  const a = h.fp.refresh('b1');
  const b = h.fp.refresh('b1');
  expect(h.calls).toEqual(['b1']);
  h.pending[0].resolve();
  await Promise.all([a, b]);
  expect(h.calls).toEqual(['b1']);
});

test('a refresh within the freshness window is a no-op', async () => {
  const h = harness({ freshMs: 2000 });
  const a = h.fp.refresh('b1');
  h.pending[0].resolve();
  await a;
  h.tick(1999);
  await h.fp.refresh('b1');
  expect(h.calls).toEqual(['b1']);
});

test('a refresh after the freshness window probes again', async () => {
  const h = harness({ freshMs: 2000 });
  const a = h.fp.refresh('b1');
  h.pending[0].resolve();
  await a;
  h.tick(2001);
  const b = h.fp.refresh('b1');
  expect(h.calls).toEqual(['b1', 'b1']);
  h.pending[1].resolve();
  await b;
});

// A box that cannot be probed (unreachable, mid-restart) must not leave the
// caller hanging, and must not be recorded as fresh — the next reach for the
// dropdown should try again rather than trusting a probe that never landed.
test('a failed probe resolves the caller and is not recorded as fresh', async () => {
  const h = harness();
  const a = h.fp.refresh('b1');
  h.pending[0].reject(new Error('unreachable'));
  await expect(a).resolves.toBeUndefined();
  const b = h.fp.refresh('b1');
  expect(h.calls).toEqual(['b1', 'b1']);
  h.pending[1].resolve();
  await b;
});

test('boxes are tracked independently', async () => {
  const h = harness();
  const a = h.fp.refresh('b1');
  const b = h.fp.refresh('b2');
  expect(h.calls).toEqual(['b1', 'b2']);
  h.pending[0].resolve();
  h.pending[1].resolve();
  await Promise.all([a, b]);
});

// The click path holds the native picker shut until this resolves, so a box
// that takes six seconds to answer must not mean a six-second dead click. The
// probe itself keeps running; the caller simply stops waiting for it.
test('waitMs caps how long a caller waits, without cancelling the probe', async () => {
  const h = harness();
  let capped = false;
  const p = h.fp.refresh('b1', { waitMs: 5 }).then(() => { capped = true; });
  expect(capped).toBe(false);
  await p;
  expect(capped).toBe(true);
  expect(h.calls).toEqual(['b1']);
  // The abandoned probe still lands, and still counts as fresh afterwards.
  h.pending[0].resolve();
  await Promise.resolve();
  await Promise.resolve();
  await h.fp.refresh('b1');
  expect(h.calls).toEqual(['b1']);
});

// `fresh: true` is for a caller that must judge on a read that began after its call (a layout
// select's check, after a window route of its own may have moved the box): no freshness window,
// and a probe already in flight, which began earlier, is not shared. A new one begins after it.
test('a fresh refresh probes inside the freshness window', async () => {
  const h = harness({ freshMs: 2000 });
  const a = h.fp.refresh('b1');
  h.pending[0].resolve();
  await a;
  h.tick(10);
  let done = false;
  const b = h.fp.refresh('b1', { fresh: true }).then(() => { done = true; });
  expect(h.calls).toEqual(['b1', 'b1']);
  await Promise.resolve();
  expect(done).toBe(false);
  h.pending[1].resolve();
  await b;
  expect(done).toBe(true);
});

test('a fresh refresh does not share a probe in flight: its own begins once that one lands', async () => {
  const h = harness();
  let plainDone = false;
  let freshDone = false;
  const a = h.fp.refresh('b1').then(() => { plainDone = true; });
  const b = h.fp.refresh('b1', { fresh: true }).then(() => { freshDone = true; });
  expect(h.calls).toEqual(['b1']);
  h.pending[0].resolve();
  await a;
  await Promise.resolve();
  expect(h.calls).toEqual(['b1', 'b1']);
  expect(freshDone).toBe(false);
  h.pending[1].resolve();
  await b;
  expect(plainDone && freshDone).toBe(true);
  expect(h.calls).toEqual(['b1', 'b1']);
});

test('a fresh refresh begins after a failed probe in flight too', async () => {
  const h = harness();
  const a = h.fp.refresh('b1');
  const b = h.fp.refresh('b1', { fresh: true });
  h.pending[0].reject(new Error('unreachable'));
  await a;
  await Promise.resolve();
  expect(h.calls).toEqual(['b1', 'b1']);
  h.pending[1].resolve();
  await expect(b).resolves.toBe(true);
});

// Two fresh callers while a probe is in flight: the probe waiting to begin has begun after both
// calls, so both take it, and only one more probe is made.
test('fresh refreshes made while one waits to begin share the probe that waits', async () => {
  const h = harness();
  const a = h.fp.refresh('b1');
  const b = h.fp.refresh('b1', { fresh: true });
  const c = h.fp.refresh('b1', { fresh: true });
  h.pending[0].resolve();
  await a;
  await Promise.resolve();
  expect(h.calls).toEqual(['b1', 'b1']);
  h.pending[1].resolve();
  await Promise.all([b, c]);
  expect(h.calls).toEqual(['b1', 'b1']);
});

// Everyone else keeps the old rules: while a fresh probe waits to begin, a plain refresh joins
// the probe in flight; once the fresh one is in flight, a plain refresh joins it; and a fresh
// probe that landed counts as fresh for a plain refresh.
test('a plain refresh beside a fresh one keeps single-flight and the freshness window', async () => {
  const h = harness({ freshMs: 2000 });
  const first = h.fp.refresh('b1');
  const fresh = h.fp.refresh('b1', { fresh: true });
  let plainDone = false;
  const plain = h.fp.refresh('b1').then(() => { plainDone = true; });
  expect(h.calls).toEqual(['b1']);
  h.pending[0].resolve();
  await Promise.all([first, plain]);
  expect(plainDone).toBe(true);
  await Promise.resolve();
  expect(h.calls).toEqual(['b1', 'b1']);
  const joined = h.fp.refresh('b1');
  expect(h.calls).toEqual(['b1', 'b1']);
  h.pending[1].resolve();
  await Promise.all([fresh, joined]);
  h.tick(1999);
  await h.fp.refresh('b1');
  expect(h.calls).toEqual(['b1', 'b1']);
});

test('a fresh refresh still honours waitMs, without cancelling its probe', async () => {
  const h = harness();
  const a = h.fp.refresh('b1');
  let capped = false;
  const b = h.fp.refresh('b1', { fresh: true, waitMs: 5 }).then(() => { capped = true; });
  await b;
  expect(capped).toBe(true);
  h.pending[0].resolve();
  await a;
  await Promise.resolve();
  expect(h.calls).toEqual(['b1', 'b1']);
  h.pending[1].resolve();
});

// A fresh caller judges on its read only if that read applied something, so the fresh path says
// whether its own probe landed: true, or false for a failed probe or a wait the cap cut short. A
// failure of a probe it did not take (the one in flight before it) says nothing about its own.
test('a fresh refresh resolves true when its own probe landed and false when it failed', async () => {
  const h = harness();
  const ok = h.fp.refresh('b1', { fresh: true });
  h.pending[0].resolve();
  await expect(ok).resolves.toBe(true);
  const failed = h.fp.refresh('b1', { fresh: true });
  h.pending[1].reject(new Error('unreachable'));
  await expect(failed).resolves.toBe(false);
  h.tick(5000);
  const before = h.fp.refresh('b1');
  const after = h.fp.refresh('b1', { fresh: true });
  h.pending[2].reject(new Error('unreachable'));
  await before;
  await Promise.resolve();
  h.pending[3].resolve();
  await expect(after).resolves.toBe(true);
});

test('a fresh refresh cut short by waitMs resolves false, and a plain one still resolves nothing', async () => {
  const h = harness();
  await expect(h.fp.refresh('b1', { fresh: true, waitMs: 5 })).resolves.toBe(false);
  h.pending[0].resolve();
  await Promise.resolve();
  await Promise.resolve();
  h.tick(5000);
  const plain = h.fp.refresh('b1');
  h.pending[1].resolve();
  await expect(plain).resolves.toBeUndefined();
});
