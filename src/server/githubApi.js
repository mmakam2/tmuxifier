// Repo-scoped GitHub access: the client of GitHub's REST API, as a GitHub App. The one place
// Tmuxifier talks to GitHub.
//
// What must hold:
//
// - Key material and tokens go only into the Authorization header of a request to `baseUrl`.
//   A `GithubError` carries GitHub's own `message` (control bytes removed, at most 200
//   characters) or a short fixed text, never a request, a header, a body or the cause of a
//   network failure. A key that cannot be used is `Error('not a private key')` and nothing more.
// - `status` is the HTTP status, 0 when no answer came.
// - `mintToken` never makes a token that is not narrowed. To GitHub, repository ids left out mean
//   every repo of the installation, and permissions left out every one the App has. So both are
//   checked here before any request, whoever calls: permissions of `APP_PERMISSIONS` alone, none
//   above the App's own level, and at least one repository id. An answer that does not say the token
//   was limited to selected repos is refused, and that token revoked.
// - A repo name is answered only when it passes `isRepoFullName`: names go on to boxes.
// - The one token for every repo of an installation is the one `listInstallationRepos` makes for
//   itself. It asks for `metadata: read` alone, never leaves this file, and is revoked at once, also
//   when the listing fails.
// - Nothing a caller passes is put into a path unencoded, and a manifest code, which comes from
//   a browser, is held to its own pattern first.

import crypto from 'node:crypto';
import { APP_PERMISSIONS, LEVELS, isRepoFullName } from './githubRules.js';

const PER_PAGE = 100;
const MAX_PAGES = 10;
const MESSAGE_CAP = 200;
const CODE_RE = /^[A-Za-z0-9_-]{1,255}$/;
const UNREADABLE = 'unexpected answer from GitHub';
const NOT_NARROWED = 'GitHub did not limit the token to the repos asked for';

export class GithubError extends Error {
  constructor(status, message) {
    super(String(message).replace(/\p{Cc}/gu, '').slice(0, MESSAGE_CAP));
    this.name = 'GithubError';
    this.status = status;
  }
}

const base64url = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

export function signAppJwt({ appId, privateKey }, nowMs) {
  let key;
  try {
    key = crypto.createPrivateKey(privateKey);
  } catch {
    key = null;
  }
  // RS256: a key of another kind would sign something GitHub can only refuse.
  if (key?.asymmetricKeyType !== 'rsa') throw new Error('not a private key');
  const now = Math.floor(nowMs / 1000);
  const body = `${base64url({ alg: 'RS256', typ: 'JWT' })}.${base64url({ iss: String(appId), iat: now - 60, exp: now + 540 })}`;
  return `${body}.${crypto.sign('RSA-SHA256', Buffer.from(body), key).toString('base64url')}`;
}

// What a token may be asked to do, as an object of its own.
function checkedPermissions(permissions) {
  const entries = permissions !== null && typeof permissions === 'object' && !Array.isArray(permissions) ? Object.entries(permissions) : [];
  const ok = entries.length > 0 && entries.every(([name, level]) => Object.hasOwn(APP_PERMISSIONS, name)
    && LEVELS.includes(level) && LEVELS.indexOf(level) <= LEVELS.indexOf(APP_PERMISSIONS[name]));
  if (!ok) throw new Error('invalid token permissions');
  return Object.fromEntries(entries);
}

// The repos a token is for, as a list of its own; the copy also turns a hole into a value to refuse.
function checkedRepositoryIds(repositoryIds) {
  const ids = Array.isArray(repositoryIds) ? [...repositoryIds] : [];
  if (ids.length === 0 || !ids.every((id) => Number.isSafeInteger(id) && id > 0)) throw new Error('invalid repository ids');
  return ids;
}

export function createGithubApi({ fetchFn = fetch, baseUrl = 'https://api.github.com', nowMs = Date.now, timeoutMs = 10000 } = {}) {
  const base = baseUrl.replace(/\/+$/, '');

  // Answers { status, data }; data is undefined for a 204.
  async function request(method, path, { auth, body } = {}) {
    let res;
    let text;
    try {
      res = await fetchFn(`${base}${path}`, {
        method,
        headers: {
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'tmuxifier',
          ...(auth ? { Authorization: `Bearer ${auth}` } : {}),
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
      text = await res.text();
    } catch {
      throw new GithubError(0, 'could not reach GitHub');
    }
    if (res.status === 204) return { status: 204 };
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = undefined;
    }
    if (!res.ok) {
      const message = typeof data?.message === 'string' ? data.message : `GitHub answered ${res.status}`;
      throw new GithubError(res.status, message);
    }
    if (data === null || typeof data !== 'object') throw new GithubError(res.status, UNREADABLE);
    return { status: res.status, data };
  }

  const need = (condition, status) => {
    if (!condition) throw new GithubError(status, UNREADABLE);
  };

  const asApp = (creds) => signAppJwt(creds, nowMs());

  const ownerOf = (owner, status) => {
    need(Number.isSafeInteger(owner?.id) && typeof owner.login === 'string', status);
    return { id: owner.id, login: owner.login, type: owner.type };
  };

  const usableRepos = (list) => list.filter((r) => Number.isSafeInteger(r?.id) && isRepoFullName(r.full_name));

  // Every page of a list, up to MAX_PAGES; `truncated` when the last allowed one came back full.
  async function pages(path, auth, pick) {
    const items = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const { status, data } = await request('GET', `${path}?per_page=${PER_PAGE}&page=${page}`, { auth });
      const list = pick(data);
      need(Array.isArray(list), status);
      items.push(...list);
      if (list.length < PER_PAGE) return { items, truncated: false };
    }
    return { items, truncated: true };
  }

  async function getApp(creds) {
    const { status, data } = await request('GET', '/app', { auth: asApp(creds) });
    need(Number.isSafeInteger(data.id) && typeof data.slug === 'string', status);
    return { id: data.id, slug: data.slug, name: data.name, owner: ownerOf(data.owner, status) };
  }

  async function listInstallations(creds) {
    const { items } = await pages('/app/installations', asApp(creds), (data) => data);
    return items.map((i) => {
      need(Number.isSafeInteger(i?.id) && Number.isSafeInteger(i.account?.id), 200);
      return { id: i.id, account: { id: i.account.id, login: i.account.login }, suspended: Boolean(i.suspended_at) };
    });
  }

  // Asks for a token with the body as given. Only the two callers below: one narrows, one is fixed.
  async function requestToken(creds, installationId, body) {
    const { status, data } = await request('POST', `/app/installations/${encodeURIComponent(installationId)}/access_tokens`, {
      auth: asApp(creds), body,
    });
    const expiresAtMs = Date.parse(data.expires_at);
    need(typeof data.token === 'string' && data.token && Number.isFinite(expiresAtMs), status);
    return { status, data, token: data.token, expiresAtMs };
  }

  async function mintToken(creds, installationId, { repositoryIds, permissions } = {}) {
    const body = { permissions: checkedPermissions(permissions), repository_ids: checkedRepositoryIds(repositoryIds) };
    const { status, data, token, expiresAtMs } = await requestToken(creds, installationId, body);
    if (data.repository_selection !== 'selected' || !Array.isArray(data.repositories)) {
      await revokeToken(token);
      throw new GithubError(status, NOT_NARROWED);
    }
    const repositories = usableRepos(data.repositories).map((r) => ({ id: r.id, fullName: r.full_name }));
    return { token, expiresAtMs, repositories };
  }

  async function revokeToken(token) {
    try {
      return (await request('DELETE', '/installation/token', { auth: token })).status === 204;
    } catch {
      return false;
    }
  }

  async function listInstallationRepos(creds, installationId) {
    const { token } = await requestToken(creds, installationId, { permissions: { metadata: 'read' } });
    try {
      const { items, truncated } = await pages('/installation/repositories', token, (data) => data.repositories);
      const repos = usableRepos(items).map((r) => ({ id: r.id, fullName: r.full_name, private: Boolean(r.private) }));
      return { repos, truncated };
    } finally {
      await revokeToken(token);
    }
  }

  async function convertManifest(code) {
    if (typeof code !== 'string' || !CODE_RE.test(code)) throw new GithubError(422, 'not a manifest code');
    const { status, data } = await request('POST', `/app-manifests/${code}/conversions`);
    need(Number.isSafeInteger(data.id) && typeof data.slug === 'string' && typeof data.pem === 'string', status);
    // The answer also holds a client secret and a webhook secret: neither is taken.
    return { appId: data.id, slug: data.slug, name: data.name, privateKey: data.pem, owner: ownerOf(data.owner, status) };
  }

  return { getApp, listInstallations, mintToken, listInstallationRepos, revokeToken, convertManifest };
}
