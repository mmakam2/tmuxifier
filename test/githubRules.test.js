import { describe, test, expect } from 'vitest';
import {
  LEVELS, MAX_ACCOUNTS, MAX_REPOS_PER_BOX, RENEW_AFTER_MS, APP_PERMISSIONS, TOKEN_PERMISSIONS,
  isLogin, isRepoFullName, normalizeBoxRepos, tokenPlan, isNarrowing, buildManifest, manifestAction,
} from '../src/server/githubRules.js';

const repo = (repoId, level = 'read', extra = {}) => (
  { repoId, accountId: 'a', level, fullName: 'you/billing-api', ...extra }
);

test('the fixed values', () => {
  expect(LEVELS).toEqual(['read', 'write']);
  expect(MAX_ACCOUNTS).toBe(5);
  expect(MAX_REPOS_PER_BOX).toBe(50);
  expect(RENEW_AFTER_MS).toBe(30 * 60 * 1000);
  expect(APP_PERMISSIONS).toEqual({
    contents: 'write', pull_requests: 'write', issues: 'write',
    actions: 'read', checks: 'read', statuses: 'read', metadata: 'read',
  });
  expect(TOKEN_PERMISSIONS.write).toEqual(APP_PERMISSIONS);
  for (const fixed of [LEVELS, APP_PERMISSIONS, TOKEN_PERMISSIONS, TOKEN_PERMISSIONS.read, TOKEN_PERMISSIONS.write]) {
    expect(Object.isFrozen(fixed)).toBe(true);
  }
});

test('token plan: one read token for all, one write token for the Write repos, per account', () => {
  const repos = [
    { repoId: 1, accountId: 'a', level: 'write', fullName: 'you/billing-api' },
    { repoId: 2, accountId: 'a', level: 'read', fullName: 'you/shared-protos' },
    { repoId: 3, accountId: 'b', level: 'read', fullName: 'your-org/ops' },
  ];
  expect(tokenPlan(repos)).toEqual([
    { accountId: 'a', slot: 1, level: 'read', repoIds: [1, 2] },
    { accountId: 'a', slot: 1, level: 'write', repoIds: [1] },
    { accountId: 'b', slot: 2, level: 'read', repoIds: [3] },
  ]);
});

test('token plan: slots follow first appearance when accounts interleave', () => {
  expect(tokenPlan([
    repo(1, 'read', { accountId: 'b' }), repo(2, 'read'), repo(3, 'write', { accountId: 'b' }),
  ])).toEqual([
    { accountId: 'b', slot: 1, level: 'read', repoIds: [1, 3] },
    { accountId: 'b', slot: 1, level: 'write', repoIds: [3] },
    { accountId: 'a', slot: 2, level: 'read', repoIds: [2] },
  ]);
  expect(tokenPlan([])).toEqual([]);
});

test('permissions never name workflows, administration or secrets', () => {
  for (const set of [APP_PERMISSIONS, TOKEN_PERMISSIONS.read, TOKEN_PERMISSIONS.write]) {
    expect(Object.keys(set).sort()).toEqual(['actions', 'checks', 'contents', 'issues', 'metadata', 'pull_requests', 'statuses']);
  }
  expect(new Set(Object.values(TOKEN_PERMISSIONS.read))).toEqual(new Set(['read']));
});

test('logins', () => {
  for (const ok of ['a', 'you', 'Your-Org', 'a-b-c', '1', 'x'.repeat(39)]) expect(isLogin(ok)).toBe(true);
  const bad = ['', '-you', 'you-', 'yo--u', 'a.b', 'a_b', 'a/b', 'a b', 'you\n', 'x'.repeat(40), null, undefined, 7];
  for (const s of bad) expect(isLogin(s)).toBe(false);
});

test('names', () => {
  for (const ok of ['you/billing-api', 'Your-Org/a.b_c', 'a/b']) expect(isRepoFullName(ok)).toBe(true);
  for (const bad of ['you/..', 'you/.', '-you/x', 'you-/x', 'yo--u/x', 'you/x/y', 'you/x y', 'you/x;rm', '', 'you/', `you/${'x'.repeat(101)}`]) expect(isRepoFullName(bad)).toBe(false);
  expect(isRepoFullName(`you/${'x'.repeat(100)}`)).toBe(true);
  for (const bad of ['you', 'you/x\n', null, undefined, ['you/x']]) expect(isRepoFullName(bad)).toBe(false);
});

describe('normalizeBoxRepos', () => {
  test('refuses 51 repos, a duplicate id, a third level, a bad name', () => {
    const many = (n) => Array.from({ length: n }, (_, i) => repo(i + 1));
    expect(normalizeBoxRepos({ repos: many(50) }).repos).toHaveLength(50);
    expect(() => normalizeBoxRepos({ repos: many(51) })).toThrow();
    expect(() => normalizeBoxRepos({ repos: [repo(1), repo(1, 'write')] })).toThrow('repo listed twice');
    expect(() => normalizeBoxRepos({ repos: [repo(1, 'admin')] })).toThrow();
    expect(() => normalizeBoxRepos({ repos: [repo(1, 'read', { fullName: 'you/x;rm' })] })).toThrow();
  });

  test('refuses a list that is not an array of repo objects', () => {
    for (const raw of [undefined, null, {}, { repos: 'you/billing-api' }, { repos: [null] }, { repos: ['x'] }]) {
      expect(() => normalizeBoxRepos(raw)).toThrow(Error);
      expect(() => normalizeBoxRepos(raw)).not.toThrow(TypeError);
    }
  });

  test('refuses a repoId that is not a positive safe integer', () => {
    for (const repoId of [0, -1, 1.5, '1', NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, undefined]) {
      expect(() => normalizeBoxRepos({ repos: [repo(repoId)] })).toThrow();
    }
  });

  test('refuses an accountId outside its pattern', () => {
    for (const accountId of ['', 'a_b', 'a/b', 'a b', 'a\n', 'x'.repeat(65), 7, undefined]) {
      expect(() => normalizeBoxRepos({ repos: [repo(1, 'read', { accountId })] })).toThrow();
    }
    const accountId = `A-9${'x'.repeat(61)}`;
    expect(normalizeBoxRepos({ repos: [repo(1, 'read', { accountId })] }).repos[0].accountId).toBe(accountId);
  });

  test('sshRewrite defaults to true and a non-boolean is refused', () => {
    expect(normalizeBoxRepos({ repos: [] })).toEqual({ repos: [], sshRewrite: true });
    expect(normalizeBoxRepos({ repos: [], sshRewrite: false }).sshRewrite).toBe(false);
    for (const sshRewrite of [null, 0, 1, 'false', {}]) {
      expect(() => normalizeBoxRepos({ repos: [], sshRewrite })).toThrow();
    }
  });

  test('drops unknown keys and returns fresh objects', () => {
    const given = repo(1, 'write', { token: 'x' });
    const out = normalizeBoxRepos({ repos: [given], extra: 1 });
    expect(out).toStrictEqual({
      repos: [{ repoId: 1, accountId: 'a', level: 'write', fullName: 'you/billing-api' }],
      sshRewrite: true,
    });
    expect(out.repos[0]).not.toBe(given);
  });
});

test('isNarrowing: a removed repo and a lowered level narrow; an added repo and a raised level do not', () => {
  expect(isNarrowing([repo(1), repo(2)], [repo(1)])).toBe(true);
  expect(isNarrowing([repo(1, 'write')], [repo(1, 'read')])).toBe(true);
  expect(isNarrowing([repo(1)], [repo(1), repo(2, 'write')])).toBe(false);
  expect(isNarrowing([repo(1, 'read')], [repo(1, 'write')])).toBe(false);
});

test('manifest: private, no webhook, redirect to the origin root', () => {
  const m = buildManifest({ name: 'tmuxifier-ab12cd', origin: 'https://tmuxifier.example.com' });
  expect(m).toEqual({ name: 'tmuxifier-ab12cd', url: 'https://tmuxifier.example.com', redirect_url: 'https://tmuxifier.example.com/', public: false, default_permissions: APP_PERMISSIONS, default_events: [] });
});

test('manifest action', () => {
  expect(manifestAction(null)).toBe('https://github.com/settings/apps/new');
  expect(manifestAction('your-org')).toBe('https://github.com/organizations/your-org/settings/apps/new');
  expect(() => manifestAction('your-org/../x')).toThrow();
  expect(() => manifestAction('')).toThrow();
});
