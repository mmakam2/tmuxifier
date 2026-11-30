import { test, expect } from 'vitest';
import { loadConfig, loadStartupConfig, reportConfig } from '../src/server/config.js';

test('OIDC warnings print before the fatal error is returned', () => {
  const lines = [];
  const err = reportConfig({ authMode: 'oidc', oidcProviders: [], oidcConfigWarnings: ['bad thing'], cookieSecret: '' }, (l) => lines.push(l));
  expect(err).toBeTruthy();
  expect(lines[0]).toBe('OIDC config: bad thing');
  expect(lines).toHaveLength(1);
});

// The entrypoint's load. index.js is never imported by a test (importing it boots the server), so
// the clean-failure rule lives in config.js and is pinned here with an injected `load` and `log`.
test('a config that loads is returned as it is, and nothing is printed', () => {
  const lines = [];
  const cfg = loadStartupConfig({
    load: () => loadConfig({}, { env: { TMUXIFIER_HOST_RUNNER: 'user-manager' }, cwd: '/app' }),
    log: (l) => lines.push(l),
  });
  expect(cfg.hostRunner).toBe('user-manager');
  expect(lines).toEqual([]);
});

test('an unknown TMUXIFIER_HOST_RUNNER prints its message on one line and returns null', () => {
  const lines = [];
  const cfg = loadStartupConfig({
    load: () => loadConfig({}, { env: { TMUXIFIER_HOST_RUNNER: 'bogus' }, cwd: '/app' }),
    log: (l) => lines.push(l),
  });
  expect(cfg).toBeNull();
  expect(lines).toEqual(['TMUXIFIER_HOST_RUNNER must be "direct" or "user-manager"']);
  expect(lines[0]).not.toMatch(/\n|\bat .*\.js/);
});

test('any other thing the load throws is also one line, never the stack', () => {
  const lines = [];
  const boom = new Error('Invalid JSON in /app/config.json: Unexpected token');
  expect(loadStartupConfig({ load: () => { throw boom; }, log: (l) => lines.push(l) })).toBeNull();
  expect(lines).toEqual([boom.message]);
  expect(lines[0]).not.toContain(boom.stack.split('\n')[1]);
});

test('a thrown non-Error still prints something', () => {
  const lines = [];
  expect(loadStartupConfig({ load: () => { throw 'plain string'; }, log: (l) => lines.push(l) })).toBeNull();
  expect(lines).toEqual(['plain string']);
});
