import { test, expect } from 'vitest';
import { chooseDuplicateSession, isDuplicateSessionName, sessionAfterReconnect, overrideAfterDefaultChange } from '../src/web/duplicateSession.ts';

test('adopts the first live session no pane shows, in snapshot order', () => {
  expect(chooseDuplicateSession('web', ['web', 'dev', 'ops'], ['web'])).toBe('dev');
  expect(chooseDuplicateSession('web', ['web', 'dev', 'ops'], ['web', 'dev'])).toBe('ops');
});

test('skips unswitchable names instead of dead-ending the attach', () => {
  expect(chooseDuplicateSession('web', ['web', 'my session', 'ops'], ['web'])).toBe('ops');
});

test('creates <configured>-N only when nothing is adoptable', () => {
  expect(chooseDuplicateSession('web', ['web'], ['web'])).toBe('web-2');
  expect(chooseDuplicateSession('web', ['web', 'web-2'], ['web', 'web-2'])).toBe('web-3');
});

test('the shown set guards two quick drops against a stale snapshot', () => {
  // web-2 is not live yet (created lazily by the first duplicate's attach) but
  // a pane already claims it: the second duplicate must not collide.
  expect(chooseDuplicateSession('web', ['web'], ['web', 'web-2'])).toBe('web-3');
});

test('truncates the base so the candidate stays within 64 chars', () => {
  const long = 'a'.repeat(64);
  const out = chooseDuplicateSession(long, [long], [long]);
  expect(out).toBe('a'.repeat(62) + '-2');
  expect(out.length).toBe(64);
});

test('adopting the configured session itself is legal when no pane shows it', () => {
  expect(chooseDuplicateSession('web', ['web', 'dev'], ['dev'])).toBe('web');
});

test('isDuplicateSessionName: `<configured>-N` from 2, as chooseDuplicateSession mints it', () => {
  expect(isDuplicateSessionName('web', 'web-2')).toBe(true);
  expect(isDuplicateSessionName('web', 'web-17')).toBe(true);
  expect(isDuplicateSessionName('web', 'web')).toBe(false);      // the box's own, not a duplicate's
  expect(isDuplicateSessionName('web', 'web-1')).toBe(false);
  expect(isDuplicateSessionName('web', 'web-02')).toBe(false);
  expect(isDuplicateSessionName('web', 'web-2-2')).toBe(false);
  expect(isDuplicateSessionName('web', 'webx-2')).toBe(false);
  expect(isDuplicateSessionName('web', 'worker-site-2')).toBe(false);
  expect(isDuplicateSessionName('worker-site-1', 'worker-site-1-2')).toBe(true);
  expect(isDuplicateSessionName('worker-site-1', 'worker-site-2')).toBe(false);
  const long = 'x'.repeat(64);
  expect(isDuplicateSessionName(long, chooseDuplicateSession(long, [long], [long]))).toBe(true);
});

// Reconnect on a pane that shows another session than the box's own kills that
// session; this is where the pane goes next.
test('sessionAfterReconnect: the pane goes back to the box\'s own session', () => {
  expect(sessionAfterReconnect('web', 'worker-site-1', [])).toBe('web');
  expect(sessionAfterReconnect('web', 'dev', [])).toBe('web');
  // Also when another pane of the box already shows it: the killed session is
  // not the terminal's to bring back.
  expect(sessionAfterReconnect('web', 'worker-site-1', ['web'])).toBe('web');
  // A lone pane left on a duplicate's name goes home too.
  expect(sessionAfterReconnect('web', 'web-2', [])).toBe('web');
  expect(sessionAfterReconnect('web', 'web-3', ['web-2'])).toBe('web');
});

test('sessionAfterReconnect: a duplicate pane beside one on the box\'s own session keeps its name', () => {
  // Two panes on one session would only mirror each other.
  expect(sessionAfterReconnect('web', 'web-2', ['web'])).toBe('web-2');
  expect(sessionAfterReconnect('web', 'web-3', ['web-2', 'web'])).toBe('web-3');
});

// --- the default star: a change of default moves no pane -------------------
test('a default change leaves every pane on the session it showed', () => {
  // No pick of its own: it showed the old default, so it is pinned there.
  expect(overrideAfterDefaultChange('web', 'api', undefined)).toBe('web');
  // It showed the new default: no pin is needed any more.
  expect(overrideAfterDefaultChange('web', 'api', 'api')).toBeUndefined();
  // It showed a third session: untouched.
  expect(overrideAfterDefaultChange('web', 'api', 'scratch')).toBe('scratch');
  // No change of default: nothing moves.
  expect(overrideAfterDefaultChange('web', 'web', undefined)).toBeUndefined();
  expect(overrideAfterDefaultChange('web', 'web', 'api')).toBe('api');
});
