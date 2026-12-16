import { test, expect } from 'vitest';
import { createSessionSockets } from '../src/server/sessionSockets.js';

// A terminal opened under a session used to outlive that session's logout: the
// socket was checked once, at its upgrade. The registry ties each socket to the
// session that opened it, so ending the session ends the socket.

const sock = () => { const s = { closed: null, close: (c, r) => { s.closed = [c, r]; } }; return s; };
function timers() {
  const t = { set: 0, cleared: 0, fn: null, ms: null, unref: 0 };
  t.setIntervalFn = (fn, ms) => { t.set += 1; t.fn = fn; t.ms = ms; return { unref: () => { t.unref += 1; } }; };
  t.clearIntervalFn = () => { t.cleared += 1; t.fn = null; };
  return t;
}
function make(live = new Set(['a', 'b'])) {
  const t = timers();
  const reg = createSessionSockets({ alive: (d) => live.has(d), setIntervalFn: t.setIntervalFn, clearIntervalFn: t.clearIntervalFn });
  return { reg, live, t };
}

test('end closes the sockets of that session and no other', () => {
  const { reg } = make();
  const a1 = sock(); const a2 = sock(); const b1 = sock();
  reg.add('a', a1); reg.add('a', a2); reg.add('b', b1);
  reg.end(['a']);
  expect(a1.closed).toEqual([1008, 'logged out']);
  expect(a2.closed).toEqual([1008, 'logged out']);
  expect(b1.closed).toBeNull();
  expect(reg.size()).toBe(1);
});

test('end with digests nobody registered, or none at all, does nothing', () => {
  const { reg } = make();
  const b1 = sock();
  reg.add('b', b1);
  reg.end(['zzz']); reg.end([]);
  expect(b1.closed).toBeNull();
  expect(reg.size()).toBe(1);
});

test('add refuses and closes when the session is already gone', () => {
  const { reg, t } = make(new Set());
  const s = sock();
  expect(reg.add('gone', s)).toBeNull();
  expect(s.closed).toEqual([1008, 'logged out']);
  expect(reg.size()).toBe(0);
  expect(t.set).toBe(0);
});

test('the remove function forgets one socket and is safe to call twice', () => {
  const { reg } = make();
  const a1 = sock(); const a2 = sock();
  const forget = reg.add('a', a1); reg.add('a', a2);
  expect(reg.size()).toBe(2);
  forget(); expect(reg.size()).toBe(1);
  forget(); expect(reg.size()).toBe(1);
  reg.end(['a']);
  expect(a1.closed).toBeNull(); // forgotten sockets are not closed again
  expect(a2.closed).toEqual([1008, 'logged out']);
});

test('sweep ends sessions that are no longer alive', () => {
  const { reg, live } = make();
  const a1 = sock(); const b1 = sock();
  reg.add('a', a1); reg.add('b', b1);
  live.delete('a');
  reg.sweep();
  expect(a1.closed).toEqual([1008, 'logged out']);
  expect(b1.closed).toBeNull();
  expect(reg.size()).toBe(1);
});

test('the timer runs only while sockets are registered, every minute, unref\'d, and sweeps', () => {
  const { reg, live, t } = make();
  expect(t.set).toBe(0);
  const a1 = sock();
  const forget = reg.add('a', a1);
  reg.add('b', sock());
  expect(t.set).toBe(1); expect(t.ms).toBe(60_000); expect(t.unref).toBe(1);
  live.delete('a');
  t.fn(); // the timer's own callback
  expect(a1.closed).toEqual([1008, 'logged out']);
  expect(t.cleared).toBe(0); // b is still registered
  reg.end(['b']);
  expect(t.cleared).toBe(1);
  forget(); // already gone: no second clear
  expect(t.cleared).toBe(1);
  live.add('a');
  reg.add('a', sock());
  expect(t.set).toBe(2);
  reg.stop();
  expect(t.cleared).toBe(2);
});

test('a socket whose close throws does not stop the others', () => {
  const { reg } = make();
  const bad = { close: () => { throw new Error('already closed'); } };
  const good = sock();
  reg.add('a', bad); reg.add('a', good);
  expect(() => reg.end(['a'])).not.toThrow();
  expect(good.closed).toEqual([1008, 'logged out']);
  expect(reg.size()).toBe(0);
});
