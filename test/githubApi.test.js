import { describe, it as test, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import http from 'node:http';
import { GithubError, signAppJwt, createGithubApi } from '../src/server/githubApi.js';
import { TOKEN_PERMISSIONS } from '../src/server/githubRules.js';
import { startFakeGithub } from './helpers/fakeGithub.js';

const pemPair = () => crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
});

const OWNER = { id: 1001, login: 'you', type: 'User' };

let keys;
let otherKeys;
let gh;
let api;
let creds;
let apps;
const servers = [];

beforeAll(() => {
  keys = pemPair();
  otherKeys = pemPair();
});

beforeEach(async () => {
  apps = {
    123456: {
      publicKey: keys.publicKey,
      slug: 'tmuxifier-you',
      name: 'Tmuxifier (you)',
      owner: OWNER,
      installations: [{
        id: 987654,
        account: { id: 1001, login: 'you' },
        suspended: false,
        repos: [
          { id: 1, full_name: 'you/billing-api', private: true },
          { id: 2, full_name: 'you/shared-protos', private: false },
        ],
      }],
    },
  };
  gh = await startFakeGithub({ apps });
  api = createGithubApi({ baseUrl: gh.url });
  creds = { appId: '123456', privateKey: keys.privateKey };
});

afterEach(async () => {
  await gh.close();
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise((resolve) => s.close(resolve));
  }
});

// A server that answers one fixed thing, for answers the stand-in has no way to give.
async function answering(status, body, contentType = 'application/json') {
  const server = http.createServer((req, res) => {
    res.writeHead(status, { 'Content-Type': contentType });
    res.end(body);
  });
  servers.push(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return createGithubApi({ baseUrl: `http://127.0.0.1:${server.address().port}` });
}

const liveTokens = () => [...gh.state.tokens.values()].filter((t) => !t.revoked);
const failure = (promise) => promise.then(() => { throw new Error('expected a failure'); }, (e) => e);
const keyLines = (pem) => pem.split('\n').filter((l) => l && !l.startsWith('-----'));

describe('signAppJwt', () => {
  test('the JWT verifies with the public key and names the app', () => {
    const now = 1_800_000_000_000;
    const jwt = signAppJwt({ appId: 123456, privateKey: keys.privateKey }, now);
    const [header, payload, signature] = jwt.split('.');
    const decode = (part) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    expect(decode(header)).toEqual({ alg: 'RS256', typ: 'JWT' });
    const claims = decode(payload);
    expect(claims.iss).toBe('123456');
    expect(claims.iat).toBe(now / 1000 - 60);
    expect(claims.exp).toBe(now / 1000 + 540);
    expect(claims.exp - claims.iat).toBe(600);
    expect(crypto.verify('RSA-SHA256', Buffer.from(`${header}.${payload}`), keys.publicKey, Buffer.from(signature, 'base64url'))).toBe(true);
  });

  test('a key that cannot be parsed is a plain error that holds none of it', () => {
    const broken = keys.privateKey.slice(0, 200);
    const ed = crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });
    for (const privateKey of [broken, keys.publicKey, ed, 'nonsense', '', undefined]) {
      let caught;
      try { signAppJwt({ appId: '123456', privateKey }, Date.now()); } catch (e) { caught = e; }
      expect(caught?.message).toBe('not a private key');
      expect(caught.cause).toBeUndefined();
      expect(caught.constructor).toBe(Error);
    }
  });
});

describe('the app', () => {
  test('getApp answers id, slug, name and owner', async () => {
    expect(await api.getApp(creds)).toEqual({ id: 123456, slug: 'tmuxifier-you', name: 'Tmuxifier (you)', owner: OWNER });
  });

  test('listInstallations answers account and suspension', async () => {
    apps['123456'].installations.push({ id: 987655, account: { id: 2002, login: 'your-org' }, suspended: true, repos: [] });
    expect(await api.listInstallations(creds)).toEqual([
      { id: 987654, account: { id: 1001, login: 'you' }, suspended: false },
      { id: 987655, account: { id: 2002, login: 'your-org' }, suspended: true },
    ]);
  });

  test('every request carries the fixed headers and a timeout', async () => {
    const seen = [];
    const spy = createGithubApi({ baseUrl: gh.url, fetchFn: (url, opts) => { seen.push(opts); return fetch(url, opts); } });
    const { token } = await spy.mintToken(creds, 987654, { repositoryIds: [1], permissions: TOKEN_PERMISSIONS.read });
    await spy.revokeToken(token);
    expect(seen).toHaveLength(2);
    for (const { headers, signal } of seen) {
      expect(headers).toMatchObject({ Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'tmuxifier' });
      expect(signal).toBeInstanceOf(AbortSignal);
    }
  });
});

describe('mintToken', () => {
  test('mint narrows to repository ids and the permissions given', async () => {
    const t = await api.mintToken(creds, 987654, { repositoryIds: [1], permissions: TOKEN_PERMISSIONS.read });
    expect(gh.state.tokens.get(t.token)).toMatchObject({ appId: '123456', installationId: 987654, repoIds: [1], permissions: TOKEN_PERMISSIONS.read, revoked: false });
    expect(t.repositories).toEqual([{ id: 1, fullName: 'you/billing-api' }]);
    expect(t.expiresAtMs).toBeGreaterThan(Date.now());
    expect(t.token).toMatch(/^ghs_[A-Za-z0-9._-]+$/);
    expect(t.token).toContain('.');
    expect(t.token).toContain('-');
  });

  // Left out, either one would mean "everything the app has" to GitHub.
  test.each([
    ['nothing at all', {}],
    ['no permissions', { repositoryIds: [1] }],
    ['null permissions', { repositoryIds: [1], permissions: null }],
    ['empty permissions', { repositoryIds: [1], permissions: {} }],
    ['a permission the app never has', { repositoryIds: [1], permissions: { workflows: 'write' } }],
    ['that one beside a good one', { repositoryIds: [1], permissions: { contents: 'read', administration: 'read' } }],
    ['a name every object inherits', { repositoryIds: [1], permissions: { toString: 'read' } }],
    ['a level that is none', { repositoryIds: [1], permissions: { contents: 'admin' } }],
    ['a level above the app\'s own', { repositoryIds: [1], permissions: { actions: 'write' } }],
    ['permissions as a list', { repositoryIds: [1], permissions: ['contents'] }],
    ['permissions as text', { repositoryIds: [1], permissions: 'read' }],
  ])('permissions are refused before any request: %s', async (_what, narrowing) => {
    await expect(api.mintToken(creds, 987654, narrowing)).rejects.toThrow('invalid token permissions');
    expect(gh.state.requests).toBe(0);
  });

  test.each([
    ['null', null], ['undefined', undefined], ['an empty list', []], ['text', '1'], ['a text in the list', ['1']],
    ['zero', [0]], ['a negative', [1, -2]], ['a fraction', [1.5]], ['beyond the safe integers', [2 ** 53]],
    ['a hole', new Array(1)], ['one null among good ones', [1, null]],
  ])('repository ids are refused before any request, never read as every repo: %s', async (_what, repositoryIds) => {
    await expect(api.mintToken(creds, 987654, { repositoryIds, permissions: TOKEN_PERMISSIONS.read })).rejects.toThrow('invalid repository ids');
    expect(gh.state.requests).toBe(0);
  });

  // GitHub's answer to a narrowed mint changed on the way back: the stand-in itself always narrows.
  test.each([
    ['the selection is all', (answer) => ({ ...answer, repository_selection: 'all' })],
    ['no selection is named', ({ repository_selection: _gone, ...answer }) => answer],
    ['no repos are named', ({ repositories: _gone, ...answer }) => answer],
    ['the repos are no list', (answer) => ({ ...answer, repositories: {} })],
  ])('an answer that does not say it was narrowed is refused and its token revoked: %s', async (_what, change) => {
    const widening = createGithubApi({
      baseUrl: gh.url,
      fetchFn: async (url, opts) => {
        const res = await fetch(url, opts);
        if (!String(url).endsWith('/access_tokens')) return res;
        return new Response(JSON.stringify(change(await res.json())), { status: res.status });
      },
    });
    const err = await failure(widening.mintToken(creds, 987654, { repositoryIds: [1], permissions: TOKEN_PERMISSIONS.read }));
    expect(err).toBeInstanceOf(GithubError);
    expect(err).toMatchObject({ status: 201, message: 'GitHub did not limit the token to the repos asked for' });
    expect(gh.state.tokens.size).toBe(1);
    expect(liveTokens()).toEqual([]);
  });

  test("a repo outside the installation is GitHub's 422 in GitHub's words", async () => {
    await expect(api.mintToken(creds, 987654, { repositoryIds: [999], permissions: TOKEN_PERMISSIONS.read }))
      .rejects.toMatchObject({ status: 422, message: expect.stringContaining('not accessible') });
  });

  test('a permission the app was not made with is a 422', async () => {
    apps['123456'].permissions = { contents: 'read', metadata: 'read' };
    await expect(api.mintToken(creds, 987654, { repositoryIds: [1], permissions: TOKEN_PERMISSIONS.read }))
      .rejects.toMatchObject({ status: 422, message: 'The permissions requested are not granted to this installation.' });
  });

  test('a suspended installation is a 403 and a missing one a 404', async () => {
    apps['123456'].installations[0].suspended = true;
    await expect(api.mintToken(creds, 987654, { repositoryIds: [1], permissions: TOKEN_PERMISSIONS.read })).rejects.toMatchObject({ status: 403 });
    await expect(api.mintToken(creds, 111, { repositoryIds: [1], permissions: TOKEN_PERMISSIONS.read })).rejects.toMatchObject({ status: 404, message: 'Not Found' });
  });

  test('a token reads exactly the repos it covers, until revoked', async () => {
    const { token } = await api.mintToken(creds, 987654, { repositoryIds: [1], permissions: TOKEN_PERMISSIONS.read });
    const get = async (p) => (await fetch(`${gh.url}${p}`, { headers: { Authorization: `Bearer ${token}` } })).status;
    expect(await get('/repos/you/billing-api')).toBe(200);
    expect(await get('/repos/you/shared-protos')).toBe(404);
    expect(await api.revokeToken(token)).toBe(true);
    expect(await get('/repos/you/billing-api')).toBe(401);
    expect(await get('/installation/repositories')).toBe(401);
    expect(await api.revokeToken(token)).toBe(false);
  });
});

describe('listInstallationRepos', () => {
  test('listing repos revokes the token it used', async () => {
    expect(await api.listInstallationRepos(creds, 987654)).toEqual({
      repos: [
        { id: 1, fullName: 'you/billing-api', private: true },
        { id: 2, fullName: 'you/shared-protos', private: false },
      ],
      truncated: false,
    });
    expect(gh.state.tokens.size).toBe(1);
    expect([...gh.state.tokens.values()][0].permissions).toEqual({ metadata: 'read' });
    expect(liveTokens()).toEqual([]);
  });

  test('a listing that fails still revokes the token', async () => {
    const failing = createGithubApi({
      baseUrl: gh.url,
      fetchFn: (url, opts) => (String(url).includes('/installation/repositories') ? Promise.reject(new Error('cut')) : fetch(url, opts)),
    });
    await expect(failing.listInstallationRepos(creds, 987654)).rejects.toMatchObject({ status: 0 });
    expect(gh.state.tokens.size).toBe(1);
    expect(liveTokens()).toEqual([]);
  });

  test('a repo name that fails the pattern is left out', async () => {
    apps['123456'].installations[0].repos.push({ id: 3, full_name: 'you/bad name', private: true });
    const listed = await api.listInstallationRepos(creds, 987654);
    expect(listed.repos.map((r) => r.id)).toEqual([1, 2]);
    const minted = await api.mintToken(creds, 987654, { repositoryIds: [1, 3], permissions: TOKEN_PERMISSIONS.read });
    expect(minted.repositories).toEqual([{ id: 1, fullName: 'you/billing-api' }]);
  });

  const many = (n) => Array.from({ length: n }, (_, i) => ({ id: i + 1, full_name: `you/repo-${i + 1}`, private: true }));
  const pagesRead = () => gh.state.log.filter((e) => e.path === '/installation/repositories').length;

  test('pages are followed until a short one', async () => {
    apps['123456'].installations[0].repos = many(150);
    const listed = await api.listInstallationRepos(creds, 987654);
    expect(listed.repos).toHaveLength(150);
    expect(listed.truncated).toBe(false);
    expect(pagesRead()).toBe(2);
  });

  test('a tenth full page stops the listing and says truncated', async () => {
    apps['123456'].installations[0].repos = many(1001);
    const listed = await api.listInstallationRepos(creds, 987654);
    expect(listed.repos).toHaveLength(1000);
    expect(listed.truncated).toBe(true);
    expect(pagesRead()).toBe(10);
  });
});

describe('convertManifest', () => {
  test('convertManifest returns id, slug, pem and owner', async () => {
    gh.state.codes.set('abc123', { appId: '123456', pem: keys.privateKey });
    const app = await api.convertManifest('abc123');
    expect(app).toEqual({ appId: 123456, slug: 'tmuxifier-you', name: 'Tmuxifier (you)', privateKey: keys.privateKey, owner: OWNER });
  });

  test('an unknown code is a 404', async () => {
    await expect(api.convertManifest('nothing')).rejects.toMatchObject({ status: 404, message: 'Not Found' });
  });

  test('a code that could change the path is refused before any request', async () => {
    for (const code of ['..', 'a/b', 'a?b', '', undefined]) {
      await expect(api.convertManifest(code)).rejects.toBeInstanceOf(GithubError);
    }
    expect(gh.state.requests).toBe(0);
  });
});

describe('the stand-in', () => {
  // As GitHub: `exp` is at most ten minutes ahead of its own clock.
  test('refuses a JWT that ends more than 600 s from now', async () => {
    const ahead = (ms) => createGithubApi({ baseUrl: gh.url, nowMs: () => Date.now() + ms });
    await expect(ahead(50_000).getApp(creds)).resolves.toMatchObject({ id: 123456 });
    // Its iat, 60 s back, is not ahead of the server: only the end is out of bounds.
    await expect(ahead(70_000).getApp(creds)).rejects.toMatchObject({ status: 401 });
  });
});

describe('failures', () => {
  test('revoke answers false, never throws, when the server is gone', async () => {
    const { token } = await api.mintToken(creds, 987654, { repositoryIds: [1], permissions: TOKEN_PERMISSIONS.read });
    await gh.close();
    expect(await api.revokeToken(token)).toBe(false);
    const err = await failure(api.getApp(creds));
    expect(err).toBeInstanceOf(GithubError);
    expect(err).toMatchObject({ status: 0, message: 'could not reach GitHub' });
  });

  test('a request that never answers ends at the timeout', async () => {
    const server = http.createServer(() => {});
    servers.push(server);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const slow = createGithubApi({ baseUrl: `http://127.0.0.1:${server.address().port}`, timeoutMs: 50 });
    await expect(slow.getApp(creds)).rejects.toMatchObject({ status: 0, message: 'could not reach GitHub' });
  });

  test('a wrong key is a 401 GithubError whose message holds no key material', async () => {
    const err = await failure(api.getApp({ appId: '123456', privateKey: otherKeys.privateKey }));
    expect(err).toBeInstanceOf(GithubError);
    expect(err.status).toBe(401);
    expect(err.message).toBe('A JSON web token could not be decoded');
    for (const line of keyLines(otherKeys.privateKey)) expect(`${err.message}\n${err.stack}`).not.toContain(line);
  });

  test('an error message is capped at 200 characters and holds no control byte', async () => {
    const bad = await answering(500, JSON.stringify({ message: `a\u0000b\u001b[31m\r\nc\u007f\u009b${'x'.repeat(400)}` }));
    const err = await failure(bad.getApp(creds));
    expect(err.status).toBe(500);
    expect(err.message).toHaveLength(200);
    expect(err.message.startsWith('ab[31mcx')).toBe(true);
    expect(err.message).not.toMatch(/\p{Cc}/u);
  });

  test('an answer that is not JSON is a short fixed text', async () => {
    const bad = await answering(502, '<html>Bad gateway</html>', 'text/html');
    await expect(bad.getApp(creds)).rejects.toMatchObject({ status: 502, message: 'GitHub answered 502' });
    const odd = await answering(200, '<html>hello</html>', 'text/html');
    await expect(odd.getApp(creds)).rejects.toMatchObject({ status: 200, message: 'unexpected answer from GitHub' });
  });

  test('a success of the wrong shape is a GithubError', async () => {
    const odd = await answering(200, '{}');
    for (const call of [
      odd.getApp(creds),
      odd.listInstallations(creds),
      odd.mintToken(creds, 987654, { repositoryIds: [1], permissions: TOKEN_PERMISSIONS.read }),
    ]) {
      await expect(call).rejects.toMatchObject({ status: 200, message: 'unexpected answer from GitHub' });
    }
  });
});
