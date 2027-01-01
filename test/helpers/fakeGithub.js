import http from 'node:http';
import crypto from 'node:crypto';
import { APP_PERMISSIONS } from '../../src/server/githubRules.js';

// A real HTTP server standing in for api.github.com, so the client and everything built on it
// is tested without mocks. It holds only the routes the feature uses, in GitHub's field names:
// GET /app, GET /app/installations, POST /app/installations/:id/access_tokens,
// GET /installation/repositories, DELETE /installation/token, GET /repos/:owner/:name and
// POST /app-manifests/:code/conversions. Anything else is a 501 naming the path.
//
// `apps` is the caller's own object, keyed by app id as a string, and is read on every request,
// so a test changes what GitHub "knows" by mutating it:
//
//   { publicKey, slug, name, owner: { id, login, type }, permissions?,
//     installations: [{ id, account: { id, login }, suspended, repos: [{ id, full_name, private }] }] }
//
// An app route verifies the JWT's RS256 signature against `publicKey`, and its `iss`, `iat` and
// `exp` (at most 600 s from now).
// `permissions` is what the app was made with (default: all seven of githubRules.js).
//
// `state`: `apps`; `tokens` (token -> { appId, installationId, repoIds, permissions, revoked });
// `codes` (manifest code -> { appId, pem, slug?, name?, owner? }, each used once); `requests`
// (every request received); `log` ({ method, path }, in arrival order).

const RANK = { read: 1, write: 2 };

// Shaped like the real ones: `ghs_`, about 390 characters, with `.` and `-` inside.
function newToken() {
  const part = () => crypto.randomBytes(96).toString('base64url');
  return `ghs_${part()}.${part()}-${part()}`;
}

export async function startFakeGithub({ apps }) {
  const state = { apps, tokens: new Map(), codes: new Map(), requests: 0, log: [] };

  const bearer = (req) => /^(?:Bearer|token) (.+)$/i.exec(req.headers.authorization || '')?.[1] ?? '';

  // The app the request's JWT proves, as [appId, app], or null.
  function appOf(req) {
    const [header, payload, signature] = bearer(req).split('.');
    if (!signature) return null;
    try {
      const decode = (part) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
      const { iss, iat, exp } = decode(payload);
      const app = state.apps[iss];
      const now = Math.floor(Date.now() / 1000);
      if (!app || decode(header).alg !== 'RS256') return null;
      if (!(exp > now && exp <= now + 600 && iat <= now + 60 && exp - iat <= 600)) return null;
      const signed = Buffer.from(`${header}.${payload}`);
      return crypto.verify('RSA-SHA256', signed, app.publicKey, Buffer.from(signature, 'base64url')) ? [iss, app] : null;
    } catch {
      return null;
    }
  }

  // The live installation token of the request, with its installation as it is now, or null.
  function grantOf(req) {
    const grant = state.tokens.get(bearer(req));
    if (!grant || grant.revoked) return null;
    const installation = state.apps[grant.appId]?.installations.find((i) => i.id === grant.installationId);
    if (!installation) return null;
    const repos = installation.repos.filter((r) => grant.repoIds === null || grant.repoIds.includes(r.id));
    return { grant, repos };
  }

  function paged(url, list) {
    const perPage = Math.min(Number(url.searchParams.get('per_page')) || 30, 100);
    const page = Number(url.searchParams.get('page')) || 1;
    return list.slice((page - 1) * perPage, page * perPage);
  }

  function mint([appId, app], installationId, body) {
    const installation = app.installations.find((i) => i.id === installationId);
    if (!installation) return [404, { message: 'Not Found' }];
    if (installation.suspended) return [403, { message: 'This installation has been suspended' }];
    const granted = app.permissions ?? APP_PERMISSIONS;
    const permissions = body.permissions ?? granted;
    if (Object.entries(permissions).some(([name, level]) => !(RANK[level] <= RANK[granted[name]]))) {
      return [422, { message: 'The permissions requested are not granted to this installation.' }];
    }
    const repoIds = body.repository_ids ?? null;
    if (repoIds && repoIds.some((id) => !installation.repos.some((r) => r.id === id))) {
      return [422, { message: 'There is at least one repository that does not exist or is not accessible to the parent installation.' }];
    }
    const token = newToken();
    state.tokens.set(token, { appId, installationId, repoIds, permissions, revoked: false });
    return [201, {
      token,
      expires_at: new Date(Date.now() + 3600_000).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      permissions,
      repository_selection: repoIds ? 'selected' : 'all',
      ...(repoIds ? { repositories: installation.repos.filter((r) => repoIds.includes(r.id)) } : {}),
    }];
  }

  function route(method, url, req, body) {
    const path = url.pathname;
    let m;

    if ((m = /^\/app-manifests\/([^/]+)\/conversions$/.exec(path)) && method === 'POST') {
      const code = decodeURIComponent(m[1]);
      const entry = state.codes.get(code);
      if (!entry) return [404, { message: 'Not Found' }];
      state.codes.delete(code);
      const app = state.apps[entry.appId];
      return [201, {
        id: Number(entry.appId),
        slug: entry.slug ?? app?.slug,
        name: entry.name ?? app?.name,
        owner: entry.owner ?? app?.owner,
        pem: entry.pem,
        client_id: 'Iv1.fake',
        client_secret: 'fake-client-secret',
        webhook_secret: 'fake-webhook-secret',
      }];
    }

    if (path === '/app' || path.startsWith('/app/')) {
      const found = appOf(req);
      if (!found) return [401, { message: 'A JSON web token could not be decoded' }];
      const [appId, app] = found;
      if (path === '/app' && method === 'GET') {
        return [200, { id: Number(appId), slug: app.slug, name: app.name, owner: app.owner }];
      }
      if (path === '/app/installations' && method === 'GET') {
        return [200, paged(url, app.installations).map((i) => ({
          id: i.id,
          account: i.account,
          suspended_at: i.suspended ? '2026-01-01T00:00:00Z' : null,
        }))];
      }
      if ((m = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(path)) && method === 'POST') {
        return mint(found, Number(m[1]), body);
      }
    }

    const repoPath = /^\/repos\/([^/]+)\/([^/]+)$/.exec(path);
    if (path.startsWith('/installation/') || repoPath) {
      const found = grantOf(req);
      if (!found) return [401, { message: 'Bad credentials' }];
      if (path === '/installation/repositories' && method === 'GET') {
        return [200, {
          total_count: found.repos.length,
          repository_selection: found.grant.repoIds ? 'selected' : 'all',
          repositories: paged(url, found.repos),
        }];
      }
      if (path === '/installation/token' && method === 'DELETE') {
        found.grant.revoked = true;
        return [204];
      }
      if (repoPath && method === 'GET') {
        const wanted = `${repoPath[1]}/${repoPath[2]}`.toLowerCase();
        const repo = found.repos.find((r) => r.full_name.toLowerCase() === wanted);
        return repo ? [200, repo] : [404, { message: 'Not Found' }];
      }
    }

    return [501, { message: `the stand-in has no ${method} ${path}` }];
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://stand-in');
    state.requests += 1;
    state.log.push({ method: req.method, path: url.pathname });
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      let status;
      let answer;
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        [status, answer] = route(req.method, url, req, text ? JSON.parse(text) : {});
      } catch (e) {
        [status, answer] = [500, { message: `stand-in failure: ${e.message}` }];
      }
      res.writeHead(status, answer === undefined ? {} : { 'Content-Type': 'application/json' });
      res.end(answer === undefined ? undefined : JSON.stringify(answer));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  let closed;
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    state,
    close() {
      closed ??= new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      return closed;
    },
  };
}
