// Repo-scoped GitHub access: the rules every other part of the feature shares. Pure, no I/O.
//
// A box holds a list of up to 50 repos, each at `read` or `write`:
//
//   { repos: [ { repoId, accountId, level, fullName } ], sshRewrite: true }
//
// What must hold:
//
// - The permissions are closed and written here only. `APP_PERMISSIONS` is what a connected App
//   asks for; a Read token asks for the same seven names all at `read`, a Write token for the
//   App's set. `workflows`, `administration` and `secrets` are never named. The sets are frozen.
// - One account's token at `write` covers only that account's Write repos. `tokenPlan` gives each
//   account one `read` token over all its repos and, when it has Write repos, one `write` token
//   over those. Slots number the accounts `1..n` in order of first appearance in the list.
// - Explicit values are validated, never rewritten: a bad repo list is refused, not repaired.
//   Unknown keys are dropped, and `normalizeBoxRepos` returns objects of its own.
// - Names reach a box and a URL, so `isLogin` and `isRepoFullName` are the one definition of a
//   safe one, and both answer false for anything that is not a string.
// - The App manifest is private and carries no webhook keys.

export const LEVELS = Object.freeze(['read', 'write']);
export const MAX_ACCOUNTS = 5;
export const MAX_REPOS_PER_BOX = 50;
export const RENEW_AFTER_MS = 30 * 60 * 1000;

export const APP_PERMISSIONS = Object.freeze({
  contents: 'write',
  pull_requests: 'write',
  issues: 'write',
  actions: 'read',
  checks: 'read',
  statuses: 'read',
  metadata: 'read',
});

export const TOKEN_PERMISSIONS = Object.freeze({
  read: Object.freeze(Object.fromEntries(Object.keys(APP_PERMISSIONS).map((key) => [key, 'read']))),
  write: APP_PERMISSIONS,
});

// 1-39 characters, hyphens only one at a time and between letters or digits.
const LOGIN_RE = /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/;
const REPO_NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;
const ACCOUNT_ID_RE = /^[A-Za-z0-9-]{1,64}$/;

export function isLogin(s) {
  return typeof s === 'string' && s.length <= 39 && LOGIN_RE.test(s);
}

export function isRepoFullName(s) {
  if (typeof s !== 'string') return false;
  const [owner, name, ...rest] = s.split('/');
  return rest.length === 0 && isLogin(owner) && REPO_NAME_RE.test(name ?? '') && name !== '.' && name !== '..';
}

export function normalizeBoxRepos(raw) {
  if (!Array.isArray(raw?.repos)) throw new Error('repos must be a list');
  if (raw.repos.length > MAX_REPOS_PER_BOX) throw new Error(`at most ${MAX_REPOS_PER_BOX} repos per box`);
  const { sshRewrite = true } = raw;
  if (typeof sshRewrite !== 'boolean') throw new Error('sshRewrite must be true or false');
  const seen = new Set();
  const repos = raw.repos.map((entry) => {
    const { repoId, accountId, level, fullName } = entry ?? {};
    if (!Number.isSafeInteger(repoId) || repoId < 1) throw new Error('invalid repo id');
    if (seen.has(repoId)) throw new Error('repo listed twice');
    seen.add(repoId);
    if (typeof accountId !== 'string' || !ACCOUNT_ID_RE.test(accountId)) throw new Error('invalid account id');
    if (!LEVELS.includes(level)) throw new Error('level must be read or write');
    if (!isRepoFullName(fullName)) throw new Error('invalid repo name');
    return { repoId, accountId, level, fullName };
  });
  return { repos, sshRewrite };
}

export function tokenPlan(repos) {
  const accounts = new Map();
  for (const { accountId, repoId, level } of repos) {
    if (!accounts.has(accountId)) accounts.set(accountId, { read: [], write: [] });
    const ids = accounts.get(accountId);
    ids.read.push(repoId);
    if (level === 'write') ids.write.push(repoId);
  }
  return [...accounts].flatMap(([accountId, ids], index) => LEVELS
    .filter((level) => ids[level].length > 0)
    .map((level) => ({ accountId, slot: index + 1, level, repoIds: ids[level] })));
}

// True when a token made for `prev` could do something `next` no longer allows.
export function isNarrowing(prev, next) {
  const levels = new Map(next.map((r) => [r.repoId, r.level]));
  return prev.some((r) => !levels.has(r.repoId) || (r.level === 'write' && levels.get(r.repoId) === 'read'));
}

export function buildManifest({ name, origin }) {
  return {
    name,
    url: origin,
    redirect_url: `${origin}/`,
    public: false,
    default_permissions: APP_PERMISSIONS,
    default_events: [],
  };
}

export function manifestAction(org) {
  if (org === null) return 'https://github.com/settings/apps/new';
  if (!isLogin(org)) throw new Error('invalid organization name');
  return `https://github.com/organizations/${org}/settings/apps/new`;
}
