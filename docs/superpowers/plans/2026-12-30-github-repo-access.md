# Repos on a box and repo-scoped GitHub access: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The operator connects a private GitHub App per GitHub account, gives each box a list of repos at Read or Write, and Tmuxifier keeps short-lived tokens for exactly that list on the box, used by plain `git` and `gh`.

**Architecture:** Server-side factories in `src/server/`: pure rules, a GitHub API client, a sealed account store, an accounts service, a per-box repo store, a push builder and a keeper that runs after each status sweep and writes tokens to boxes over the existing ssh stdin path. Two box-side shell scripts (a git credential helper and a `gh` wrapper) read the pushed files. Web: one Settings tab and one Edit Box section, each a pure half plus a DOM half.

**Tech Stack:** Node ESM (`node:crypto` RS256, global `fetch`), Fastify routes in `server.js`, POSIX sh on the box, TypeScript + Vite web client, vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-30-github-repo-access-design.md` (read it first; section numbers below refer to it).

## Global Constraints

- Work in a worktree on branch `feat/github-repo-access`. Never run `npm run build` in the main checkout. The spec and this plan are untracked in the main checkout: copy both into the worktree and commit them as the branch's first commit.
- The repo is public. Committed files, tests and fixtures use placeholders only: `you`, `your-org`, `you/billing-api`, `you/shared-protos`, app id `123456`, installation id `987654`. No real account, organization, repo, app id, host or email.
- Every new route is browser-session only: `if (req.deviceId) return 403 { error: 'browser session required' }`, absent from `DEVICE_ALLOWED_ROUTES` and from `src/mcp/apiClient.js` `ROUTES`.
- A private key or token never appears in: a route answer, a log line, an error message, ssh argv, or a persisted file other than the sealed account store. Tokens are held in memory only.
- Secrets reach a box on ssh stdin (`boxActions.execScriptStdin`); script text in argv is built from constants only.
- Box output is untrusted: parsed by an allowlisting parser with caps. Names written to a box come from GitHub's answer and pass `isRepoFullName` first.
- Box-side scripts are POSIX `sh` and also run unchanged under zsh (no reliance on word-splitting, no bashisms).
- Names from GitHub and from boxes are rendered with `textContent` only. Every web fetch goes through `http.ts` (`jsonFetch`, `jsonBody`).
- Exact values: at most 5 accounts; at most 50 repos per box; renewal when tokens are 30 minutes old; failure backoff 30 s doubling to 30 min; manifest state single use, 1 hour; levels `read` and `write`.
- App permissions, verbatim: `contents: write`, `pull_requests: write`, `issues: write`, `actions: read`, `checks: read`, `statuses: read`, `metadata: read`. Read token: all seven `read`. Write token: the app's set. Never `workflows`, `administration`, `secrets`.
- Tests use real code: the API client against `test/helpers/fakeGithub.js` (a local HTTP server), box-side work against `test/helpers/localBox.js` with real `git`. Tests that need tmux use `test/helpers/workerBench.js`; none here should.
- Do not edit `agentMailForward.js`.
- Setup's `github-access` phase is best-effort: it records a result and never fails the job; it runs before `ensureSession`.
- Docs change with the code (Task 15). TDD: failing test first. Conventional commits, each ending with the `Co-Authored-By` line the session's instructions give.

## Decisions this plan adds to the spec

The spec leaves these open or states them loosely; they are fixed here.

1. **Expiry by the box's own clock.** The push sends seconds remaining (`ttl`); the box writes `expires = $(date +%s) + ttl`. A box whose clock is wrong still judges freshness correctly.
2. **A refused request stops git, it does not prompt.** For a repo not in the table, or past expiry, the credential helper prints one line on stderr and answers `quit=true`, so git fails at once and never asks for a username on a terminal.
3. **An empty list is truly inert.** Removing a box's last repo deletes the tokens and the table and empties Tmuxifier's git include file (the include line stays). The spec's 6.5 says the pieces are "inert with no table", which the helper reset inside the include would contradict; emptying the file makes it true. The wrapper with no table runs the real `gh` untouched.
4. **`gh` wrapper past expiry** prints the same one line and exits 4, never running `gh` with the box's own login.
5. **`gh auth login|logout|refresh|setup-git|switch`** pass through the wrapper untouched. Everything else gets `GH_TOKEN`.
6. **Git config target** is always `~/.gitconfig` (created when absent): git reads it after the XDG file, so an entry at its end is the last global entry.
7. **"Wrapper on PATH"** is judged by the tagged line `# tmuxifier-local-bin` in `.profile`, `.bashrc` or `.zshrc`, not by starting an interactive shell.
8. **A repo the app no longer sees never sinks its account's token.** Before minting, the keeper drops ids the account's current repo list does not hold; they read "not granted to the app".
9. **ControlPath grouping** gets its own small resolver module; `agentMailForward.js` keeps its private copy.
10. **A removal that could not reach the box is remembered on disk.** An emptied list stays in the store, marked `cleanup`, until the removal push has succeeded, so a restart or an unreachable box cannot leave dead tokens and the helper reset behind.
11. **A repo whose account was disconnected** stays on the list, gets no token, and reads "account not connected".
12. **U1 and U3** (the manifest flow) need a browser signed in to GitHub returning to Tmuxifier's own origin, so they are measured at the first live walk (Task 8), after the accounts half is built. The manifest is one pure function so a correction is one line; the paste path works regardless.

## Review Focus

1. A repo on a box's list was removed from the installation or transferred: the box's other repos of that account must keep working. Pinned in Task 12.
2. `~/.gitconfig` is a symlink (dotfile manager) or not writable: the symlink must survive, and a failed write is reported, not silent. Pinned in Task 11.
3. `gh` argument shapes: `-R o/r`, `-Ro/r`, `--repo=o/r`, `--repo o/r`, a full URL or `github.com/o/r` as the value, flags before the subcommand, an `origin` in ssh form, mixed-case owner. Pinned in Task 10.
4. The app was uninstalled or suspended on an account (installation gone, 404 or 403 at mint): status names the account in GitHub's words, other accounts' tokens still arrive, nothing throws into the sweep. Pinned in Task 12.
5. A pasted private key with CRLF line ends, surrounding whitespace, or not a key at all: the first two connect, the last is refused with a plain message and nothing is stored. Pinned in Task 5.

---

## Milestone A: connecting accounts

### Task 1: Measure U2 and start the facts file

**Files:**
- Create: `docs/superpowers/specs/2026-12-30-github-repo-access-facts.md`

Precondition: the operator has added the second test repo to the test app's installation in GitHub. If not, ask once and go on with Task 2; come back before Task 12.

- [ ] **Step 1:** With the test app's id and key (operator-supplied, never copied into the repo), mint a token narrowed to the first test repo with `{"contents":"read","metadata":"read"}`. `GET /repos/<owner>/<second repo>` with it.
  Expected: 404. Also mint narrowed to both and confirm both read 200.
- [ ] **Step 2:** Revoke both tokens (`DELETE /installation/token`).
- [ ] **Step 3:** Write the facts file: a heading, the date, `U2: measured, <result>` in the spec's F-style with placeholder names only. Leave `U1` and `U3` as "measured in Task 8".
- [ ] **Step 4:** Commit (`docs(github): record the narrowing measurement`), together with the spec and this plan.

### Task 2: Pure rules

**Files:**
- Create: `src/server/githubRules.js`
- Test: `test/githubRules.test.js`

**Interfaces — Produces:**

```js
export const LEVELS;               // frozen ['read', 'write']
export const MAX_ACCOUNTS = 5;
export const MAX_REPOS_PER_BOX = 50;
export const RENEW_AFTER_MS = 30 * 60 * 1000;
export const APP_PERMISSIONS;      // frozen, the seven keys of Global Constraints
export const TOKEN_PERMISSIONS;    // frozen { read: {seven keys: 'read'}, write: APP_PERMISSIONS }
export function isLogin(s);        // GitHub login: 1-39 of [A-Za-z0-9-], no leading/trailing/double hyphen
export function isRepoFullName(s); // '<login>/<name>', name 1-100 of [A-Za-z0-9._-], not '.' or '..'
export function normalizeBoxRepos(raw);
// -> { repos: [{ repoId, accountId, level, fullName }], sshRewrite }   throws Error(message)
export function tokenPlan(repos);  // -> [{ accountId, slot, level, repoIds }]
export function isNarrowing(prev, next); // prev/next: repos arrays
export function buildManifest({ name, origin });
export function manifestAction(org);     // org: null | string
```

- `normalizeBoxRepos`: `raw.repos` must be an array of at most 50; each `repoId` a positive safe integer, unique in the list (`'repo listed twice'`); `accountId` a non-empty string of `[A-Za-z0-9-]{1,64}`; `level` in `LEVELS`; `fullName` passes `isRepoFullName`. `sshRewrite` defaults to `true`; any non-boolean is refused. Unknown keys are dropped.
- `tokenPlan`: accounts take slots `1..n` in order of first appearance. Per account: one `read` plan with every repo id of that account, then one `write` plan with its Write ids when there are any.
- `isNarrowing`: true when `next` lacks a repo id of `prev`, or holds one at `read` that `prev` held at `write`.
- `buildManifest`: `{ name, url: origin, redirect_url: origin + '/', public: false, default_permissions: APP_PERMISSIONS, default_events: [] }`. No webhook keys.
- `manifestAction(null)` is `https://github.com/settings/apps/new`; with an org it is `https://github.com/organizations/<org>/settings/apps/new` and throws unless `isLogin(org)`.

- [ ] **Step 1: Write the failing tests**

```js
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
test('permissions never name workflows, administration or secrets', () => {
  for (const set of [APP_PERMISSIONS, TOKEN_PERMISSIONS.read, TOKEN_PERMISSIONS.write]) {
    expect(Object.keys(set).sort()).toEqual(['actions', 'checks', 'contents', 'issues', 'metadata', 'pull_requests', 'statuses']);
  }
  expect(new Set(Object.values(TOKEN_PERMISSIONS.read))).toEqual(new Set(['read']));
});
test('names', () => {
  for (const ok of ['you/billing-api', 'Your-Org/a.b_c', 'a/b']) expect(isRepoFullName(ok)).toBe(true);
  for (const bad of ['you/..', 'you/.', '-you/x', 'you-/x', 'yo--u/x', 'you/x/y', 'you/x y', 'you/x;rm', '', 'you/', `you/${'x'.repeat(101)}`]) expect(isRepoFullName(bad)).toBe(false);
});
test('normalizeBoxRepos refuses 51 repos, a duplicate id, a third level, a bad name', () => { /* four toThrow cases */ });
test('isNarrowing: a removed repo and a lowered level narrow; an added repo and a raised level do not', () => { /* four cases */ });
test('manifest: private, no webhook, redirect to the origin root', () => {
  const m = buildManifest({ name: 'tmuxifier-ab12cd', origin: 'https://tmuxifier.example.com' });
  expect(m).toEqual({ name: 'tmuxifier-ab12cd', url: 'https://tmuxifier.example.com', redirect_url: 'https://tmuxifier.example.com/', public: false, default_permissions: APP_PERMISSIONS, default_events: [] });
});
test('manifest action', () => {
  expect(manifestAction(null)).toBe('https://github.com/settings/apps/new');
  expect(manifestAction('your-org')).toBe('https://github.com/organizations/your-org/settings/apps/new');
  expect(() => manifestAction('your-org/../x')).toThrow();
});
```

- [ ] **Step 2:** Run `npx vitest run test/githubRules.test.js`. Expected: FAIL, module not found.
- [ ] **Step 3:** Implement `src/server/githubRules.js` to the interface above.
- [ ] **Step 4:** Run the test. Expected: PASS.
- [ ] **Step 5:** Commit (`feat(github): rules for repo lists, token plans and the app manifest`).

### Task 3: GitHub API client and its stand-in server

**Files:**
- Create: `src/server/githubApi.js`, `test/helpers/fakeGithub.js`
- Test: `test/githubApi.test.js`

**Interfaces — Consumes:** `TOKEN_PERMISSIONS` (Task 2).

**Produces:**

```js
export class GithubError extends Error {}   // .status: number (0 = network), .message: GitHub's own `message`, control bytes removed, capped at 200 chars
export function signAppJwt({ appId, privateKey }, nowMs);  // RS256; iss String(appId); iat now-60 s; exp now+540 s
export function createGithubApi({ fetchFn = fetch, baseUrl = 'https://api.github.com', nowMs = Date.now, timeoutMs = 10000 } = {});
// creds = { appId, privateKey }
// getApp(creds)                         -> { id, slug, name, owner: { id, login, type } }
// listInstallations(creds)              -> [{ id, account: { id, login }, suspended: boolean }]
// mintToken(creds, installationId, { repositoryIds, permissions })
//                                       -> { token, expiresAtMs, repositories: [{ id, fullName }] }
//                                          repositoryIds omitted = every repo of the installation
// listInstallationRepos(creds, installationId) -> { repos: [{ id, fullName, private }], truncated }
// revokeToken(token)                    -> boolean (true on 204; false on any failure, never throws)
// convertManifest(code)                 -> { appId, slug, name, privateKey, owner: { id, login, type } }
```

- Every request sends `Accept: application/vnd.github+json`, `X-GitHub-Api-Version: 2022-11-28`, `User-Agent: tmuxifier`, and `AbortSignal.timeout(timeoutMs)`.
- `listInstallationRepos` mints a `{ metadata: 'read' }` token, reads `/installation/repositories?per_page=100&page=n` for at most 10 pages (`truncated` when a tenth full page came back), and revokes that token in a `finally`.
- A repo whose `full_name` fails `isRepoFullName` is left out of every answer.
- `test/helpers/fakeGithub.js`: `startFakeGithub({ apps })` returns `{ url, close, state }`. `apps` maps an app id to `{ publicKey, slug, name, owner, installations: [{ id, account, suspended, repos: [{ id, full_name, private }] }] }`. It **verifies each JWT's RS256 signature with the public key** and its `iss`/`exp`, answers `/app`, `/app/installations`, `POST /app/installations/:id/access_tokens` (422 `{ message: 'There is at least one repository that does not exist or is not accessible to the parent installation.' }` for an unknown id; records each issued token with its repo ids and permissions in `state.tokens`), `/installation/repositories`, `DELETE /installation/token`, `/repos/:owner/:name` (200 only for a token that covers it, else 404), and `POST /app-manifests/:code/conversions` for codes registered in `state.codes`. Answer shapes follow GitHub's documented JSON; field names are GitHub's.
- The test file generates its RSA key pair with `crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })`; no key is committed.

- [ ] **Step 1: Write the failing tests**

```js
test('the JWT verifies with the public key and names the app', ...);       // verify with crypto.verify; iss '123456'; exp - iat === 600
test('mint narrows to repository ids and the permissions given', async () => {
  const t = await api.mintToken(creds, 987654, { repositoryIds: [1], permissions: TOKEN_PERMISSIONS.read });
  expect(gh.state.tokens.get(t.token)).toMatchObject({ repoIds: [1], permissions: TOKEN_PERMISSIONS.read });
  expect(t.repositories).toEqual([{ id: 1, fullName: 'you/billing-api' }]);
  expect(t.expiresAtMs).toBeGreaterThan(Date.now());
});
test('a repo outside the installation is GitHub\'s 422 in GitHub\'s words', async () => {
  await expect(api.mintToken(creds, 987654, { repositoryIds: [999], permissions: TOKEN_PERMISSIONS.read }))
    .rejects.toMatchObject({ status: 422, message: expect.stringContaining('not accessible') });
});
test('listing repos revokes the token it used', ...);                      // state.tokens has no live token afterwards
test('a repo name that fails the pattern is left out', ...);               // installation holds 'you/bad name'
test('revoke answers false, never throws, when the server is gone', ...);
test('a wrong key is a 401 GithubError whose message holds no key material', ...);
test('convertManifest returns id, slug, pem and owner', ...);
test('an error message is capped at 200 characters and holds no control byte', ...);
```

- [ ] **Step 2:** Run `npx vitest run test/githubApi.test.js`. Expected: FAIL.
- [ ] **Step 3:** Implement the helper server, then the client.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit (`feat(github): API client for app tokens, with a verifying stand-in server`).

### Task 4: Sealed account store

**Files:**
- Create: `src/server/githubAccountStore.js`
- Test: `test/githubAccountStore.test.js`

**Interfaces — Produces:**

```js
export function createGithubAccountStore({ dataDir, secretBox, now = () => new Date().toISOString(), makeId = randomUUID });
// list()                      -> [Account]            (no key)
// get(id, { withSecret })     -> Account | (Account & { privateKey }) | null
// add({ appId, slug, name, privateKey, ownerId, ownerLogin, ownerType }) -> Account
//                                throws Error('already connected') for a known ownerId, Error('account limit') at 5
// setInstallation(id, installationId | null) -> Account | null
// remove(id)                  -> boolean
// Account = { id, appId, slug, name, ownerId, ownerLogin, ownerType, installationId, createdAt }
```

File `data/github-accounts.json`, `{ version: 1, accounts: [...] }`, written with `writeJson` (`0o600`), key sealed with `secretBox.seal`, pattern of `netboxStore.js`. Mutations are serialized on one promise chain (pattern of `agentWorkerStore.js`). `privateKey` is stored trimmed with `\r\n` turned into `\n`.

- [ ] **Step 1: Write the failing tests:** the file on disk holds no `BEGIN` text and is `0600`; `list()` and `get(id)` have no `privateKey` key; `get(id, { withSecret: true })` returns the PEM; a second `add` with the same `ownerId` throws `already connected`; the sixth account throws `account limit`; `remove` then `get` is `null`; a corrupt file reads as no accounts.
- [ ] **Step 2:** Run `npx vitest run test/githubAccountStore.test.js`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit (`feat(github): sealed store for connected accounts`).

### Task 5: Accounts service

**Files:**
- Create: `src/server/githubAccounts.js`
- Test: `test/githubAccounts.test.js` (real store in a temp dir, real client against `fakeGithub`)

**Interfaces — Consumes:** Tasks 2-4.

**Produces:**

```js
export function createGithubAccounts({ store, api, nowMs = Date.now, makeState, makeName, onDisconnected = async () => {} });
// list()   -> [{ id, ownerLogin, ownerType, appName, appSlug, installed, repoCount, ignoredInstallations, error }]
// repos()  -> { accounts: [{ accountId, ownerLogin, error, truncated, repos: [{ repoId, fullName, private }] }] }
// visible(accountId) -> Map<repoId, fullName>      (throws GithubError when GitHub refuses,
//                                                    Error('account not connected') for an unknown or uninstalled account)
// credsFor(accountId) -> { creds, installationId, ownerLogin } | null     (null: unknown account or not installed)
// connectPasted({ appId, privateKey }) -> Account
// beginManifest({ org, origin, session }) -> { action, manifest, state }
// finishManifest({ code, state, session }) -> Account
// disconnect(id) -> boolean
// invalidate()
```

- **The owner's installation only.** An account's installation is the one whose `account.id === ownerId` and that is not suspended. Others count into `ignoredInstallations` and are never used. The id found is saved with `store.setInstallation`.
- `connectPasted` reads `getApp` with the pasted credentials first; a key that is not a private key (no `PRIVATE KEY` header after trimming, or `crypto.createPrivateKey` throws) is `Error('not a private key')` with nothing stored and no request made. `appId` must be digits.
- `beginManifest`: `state` is `'tmxgh-'` + 48 hex; kept in memory with `{ session, expiresAt: now + 1 h }`, at most 20 pending (oldest dropped). `manifest = buildManifest({ name: makeName(), origin })`, default `makeName` gives `tmuxifier-` + 6 hex. `action = manifestAction(org) + '?state=' + state`.
- `finishManifest`: the state must exist, be unexpired and belong to `session`; it is deleted before the exchange (single use). Then `convertManifest`, then `store.add` with only id, slug, name, key and owner. Failures: `Error('bad state')`.
- `list`/`repos`/`visible` share one cache per account, 60 s; `invalidate()` clears it; `connect*` and `disconnect` call it. An account whose read fails keeps its row with `error` set to the `GithubError` message.
- `disconnect`: `await onDisconnected(id)` (the keeper revokes there), then `store.remove(id)`.

- [ ] **Step 1: Write the failing tests**

```js
test('an installation on another account is ignored and its repos never offered', ...);   // public app in the fake: two installations
test('paste: CRLF line ends and surrounding blank lines connect', ...);
test('paste: text that is not a key is refused, nothing stored, no request made', async () => {
  await expect(accounts.connectPasted({ appId: '123456', privateKey: 'hello' })).rejects.toThrow('not a private key');
  expect(await store.list()).toEqual([]);
  expect(gh.state.requests).toBe(0);
});
test('manifest state: single use, bound to the session, gone after an hour', ...);        // three refusals, all 'bad state'
test('finishManifest keeps id, slug, key and owner and nothing else of GitHub\'s answer', ...); // file text has no client_secret, webhook_secret
test('a suspended installation reads as not installed', ...);
test('one account failing does not hide the other in list() and repos()', ...);
test('disconnect calls onDisconnected before the key is deleted', ...);
```

- [ ] **Step 2:** Run `npx vitest run test/githubAccounts.test.js`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit (`feat(github): connect accounts by manifest or pasted key`).

### Task 6: Account routes, the form target, wiring

**Files:**
- Modify: `src/server/server.js` (CSP line 59; `buildServer` gains `githubAccess = null`; new route block beside the NetBox routes), `src/server/index.js` (build store, api, accounts; pass `githubAccess: { accounts, repoStore: null, keeper: null }`)
- Test: `test/githubRoutes.test.js`, `test/server.test.js` (CSP)

**Interfaces — Consumes:** Task 5. `sessionOf(req)` (the session's digest) and `allowedOrigins(req)`, both already in `server.js`.

**Produces (HTTP):**

| Route | Answer |
|---|---|
| `GET /api/github/accounts` | `{ accounts: [...list()], max: 5 }` |
| `POST /api/github/accounts/manifest` `{ org? }` | `{ action, manifest, state }`; 400 `invalid organization name`; 400 `origin required` when the `Origin` header is absent or not in `allowedOrigins(req)` |
| `POST /api/github/accounts/convert` `{ code, state }` | 201 `{ account }`; 400 `bad state`; 409 `already connected` / `account limit`; 502 `{ error: <GitHub's words> }` |
| `POST /api/github/accounts` `{ appId, privateKey }` | 201 `{ account }`; 400 `not a private key`; 409 as above; 502 as above |
| `DELETE /api/github/accounts/:id` | `{ ok: true }`; 404 |
| `GET /api/github/repos` | `repos()` |

All: 403 for a device token, 503 `GitHub access is unavailable` when `githubAccess` is null. `code` is at most 100 chars of `[A-Za-z0-9_-]`. The CSP's `form-action 'self'` becomes `form-action 'self' https://github.com`.

- [ ] **Step 1: Write the failing tests:** each route answers a device bearer token 403 (pattern of `test/agentWorkerRoutes.test.js`); the manifest route binds the state to the caller's session (a second session's convert is 400); no answer body of any route contains `PRIVATE KEY`; no entry of `ROUTES` in `src/mcp/apiClient.js` names a path containing `/github` or ending `/repos`; `test/server.test.js` expects the CSP to contain `form-action 'self' https://github.com` and no other occurrence of `github.com`.
- [ ] **Step 2:** Run `npx vitest run test/githubRoutes.test.js test/server.test.js`. Expected: FAIL.
- [ ] **Step 3:** Implement routes and wiring. In `index.js` the account store uses the existing `secretBox`; `baseUrl` is never read from config.
- [ ] **Step 4:** Run both. Expected: PASS.
- [ ] **Step 5:** Commit (`feat(github): account routes; allow the app manifest form to post to github.com`).

### Task 7: Settings → GitHub tab

**Files:**
- Create: `src/web/github.ts` (fetch layer and types), `src/web/githubView.ts` (pure), `src/web/settingsGithub.ts` (DOM)
- Modify: `src/web/settingsUi.ts` (tab `github`, label `GitHub`, after `netbox`), `src/web/main.ts` (boot: the return from GitHub), `src/web/style.css`
- Test: `test/githubView.test.js`, `test/e2e/settingsGithub.spec.ts`

**Interfaces — Produces:**

```ts
// github.ts
export interface GithubAccount { id: string; ownerLogin: string; ownerType: 'User' | 'Organization'; appName: string; appSlug: string; installed: boolean; repoCount: number | null; ignoredInstallations: number; error: string | null }
export interface GithubRepos { accounts: { accountId: string; ownerLogin: string; error: string | null; truncated: boolean; repos: { repoId: number; fullName: string; private: boolean }[] }[] }
export const ghApi: {
  accounts(): Promise<{ accounts: GithubAccount[]; max: number }>;
  manifest(org: string | null): Promise<{ action: string; manifest: unknown; state: string }>;
  convert(code: string, state: string): Promise<{ account: GithubAccount }>;
  paste(appId: string, privateKey: string): Promise<{ account: GithubAccount }>;
  disconnect(id: string): Promise<{ ok: boolean }>;
  repos(): Promise<GithubRepos>;
  // boxRepos / saveBoxRepos are added in Task 14
};
// githubView.ts
export function connectReturn(search: string): { code: string; state: string } | null; // only when state starts with 'tmxgh-'
export function orgProblem(text: string): string | null;         // null when empty (own account) or a valid login
export function accountLine(a: GithubAccount): { text: string; tone: 'ok' | 'warn' | 'bad' };
export function installUrl(a: GithubAccount): string;            // https://github.com/apps/<slug>/installations/new
```

- `accountLine`: an error is `bad` with GitHub's words; not installed is `warn`, "App created. Install it on <owner> and choose its repos."; otherwise `ok`, "<n> repos" (and ", <k> other installations ignored" when `k > 0`).
- The tab: the account list (owner, app name, line, a link to `installUrl`, "Disconnect" behind the two-step arming the Devices tab uses), "Connect an account" (radio "My own account" / "An organization" with a name field, one button), a disclosure "Paste an app's id and private key instead", the outer-limit sentence of spec 6.1, and the three steps of spec 8. At 5 accounts the connect controls are disabled with the reason.
- The button builds `<form method="post" action=…>` with one hidden `manifest` input (the JSON text) and submits it; the page leaves for GitHub.
- Boot, in `main.ts` after login is established: `connectReturn(location.search)`; when set, `history.replaceState` to the bare path first, then `ghApi.convert`, then open Settings on `github` with the result (or the error) shown.
- Read `DESIGN.md` before styling; reuse the `pve-` settings classes; no new colour.

- [ ] **Step 1: Write the failing pure tests:** `connectReturn('?code=abc&state=tmxgh-…')` parses; a `state` without the prefix, a missing `code`, and an OIDC-style query are `null`; `orgProblem('your-org')` null and `orgProblem('a/b')` a message; the three `accountLine` tones with their exact text.
- [ ] **Step 2:** Run `npx vitest run test/githubView.test.js`. Expected: FAIL. Implement `githubView.ts`; PASS.
- [ ] **Step 3: Write the failing e2e spec** with `page.route('**/api/github/**')` answering fixtures (the server's own GitHub host is fixed, so the browser's API calls are the seam): the tab lists two accounts with their lines; "Connect" with an organization name navigates to `https://github.com/organizations/your-org/settings/apps/new?state=…` carrying a `manifest` field (intercept with `page.route('https://github.com/**')` and assert `postData`); loading `/?code=abc&state=tmxgh-x` calls `convert` once, leaves a clean address bar and shows the GitHub tab; an account name containing `<img onerror>` renders as text.
- [ ] **Step 4:** Run `npx playwright test test/e2e/settingsGithub.spec.ts`. Expected: FAIL. Implement the tab and boot handling.
- [ ] **Step 5:** Run `npm run typecheck`, the vitest file and the spec. Expected: PASS.
- [ ] **Step 6:** Commit (`feat(ui): Settings → GitHub, connect an account`).

### Task 8: Live walk A (with the operator)

**Files:**
- Modify: `docs/superpowers/specs/2026-12-30-github-repo-access-facts.md`; `src/server/githubRules.js` only if the manifest needs a correction

Needs the operator at a browser. Follow CLAUDE.md "Shipping": build in the worktree, wait until no setup, provision, lifecycle, fleet, voice-install or apk-build job is running, `rsync -a --delete <worktree>/dist/ ./dist/` plus the changed server files, restart, fetch one hashed asset and check its content type.

- [ ] **Step 1:** Deploy the candidate.
- [ ] **Step 2 (U1):** The operator clicks "Connect an account" for their own account. Record: whether GitHub accepted a manifest with no webhook, whether the return landed and converted, which fields the conversion returned.
- [ ] **Step 3 (U3):** The same for their organization. Record whether the form's organization address works for an owner and whether the name can be edited on GitHub's page.
- [ ] **Step 4:** If GitHub refused the manifest, correct `buildManifest` (test first), redeploy, repeat.
- [ ] **Step 5:** The operator installs each app on its account with two or three repos; the tab shows the counts.
- [ ] **Step 6:** Write U1 and U3 into the facts file, placeholders only. Commit (`docs(github): record the manifest flow measurements`).

## Milestone B: access on a box

### Task 9: Per-box repo store

**Files:**
- Create: `src/server/githubBoxRepoStore.js`
- Test: `test/githubBoxRepoStore.test.js`

**Interfaces — Produces:**

```js
export function createGithubBoxRepoStore({ dataDir });
// get(boxId) -> { repos, sshRewrite, cleanup }   ({ repos: [], sshRewrite: true, cleanup: false } when absent)
// set(boxId, raw) -> { repos, sshRewrite, cleanup } (normalizeBoxRepos; `cleanup` is the store's own, never read from raw)
// cleaned(boxId) -> void                           (drops an entry whose list is empty; a no-op otherwise)
// removeBox(boxId) -> void
// all() -> { [boxId]: { repos, sshRewrite, cleanup } }
```

File `data/github-box-repos.json`, `{ version: 1, boxes: {} }`, pattern of `agentWorkerStore.js`: lazy load, one mutation chain, an entry that no longer passes the rules is absent and logged, box ids as own data properties of a null-prototype map. `set` with an empty list on a box that had repos keeps the entry with `cleanup: true`; on a box with no entry it stores nothing. `set` with repos clears `cleanup`.

- [ ] **Step 1: Write the failing tests:** round trip; a refused record leaves file and memory unchanged; a hand-edited bad entry reads as empty; `removeBox`; a box id of `__proto__` is stored as data; file mode `0600`; emptying a list keeps the entry with `cleanup: true` across a reload and `cleaned` drops it; `cleaned` on a box with repos changes nothing; `cleanup` in the body of `set` is ignored.
- [ ] **Step 2:** Run `npx vitest run test/githubBoxRepoStore.test.js`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit (`feat(github): per-box repo lists`).

### Task 10: Box-side scripts

**Files:**
- Create: `src/server/assets/tmuxifier-git-credential.sh`, `src/server/assets/tmuxifier-gh-wrapper.sh`
- Test: `test/githubBoxScripts.integration.test.js`

Both read only `$HOME/.tmuxifier-auth/github/`: `repos` (lines `<level> <slot> <owner>/<name>`), `token-<slot>-read`, `token-<slot>-write`, `expires` (epoch seconds). Both start with `#!/bin/sh`, use no bashism, and never print a token except the helper's one `password=` line on stdout.

**The credential helper.** Runs only for `get` (other operations exit 0 silently). Reads git's `key=value` lines from stdin; requires `protocol=https`, `host=github.com`; takes `path`, strips a trailing `.git`, compares case-insensitively with the table.
- Match and not expired: prints `username=x-access-token` and `password=<that slot's token for the level>`.
- No table file: prints nothing (inert).
- Table present and the repo is not in it: stderr `tmuxifier: this box has no access to <owner>/<name>; add it in Tmuxifier (Edit Box → Agents → Repos)`, stdout `quit=true`.
- Past `expires`, or `expires` missing or not a number: stderr `tmuxifier: this box's GitHub access was not renewed; check the box in Tmuxifier`, stdout `quit=true`.

**The `gh` wrapper.** Finds the real `gh`: the first `gh` on `PATH` whose resolved directory is not the wrapper's own; none means `tmuxifier: gh is not installed` and exit 127.
- No table file, or the arguments are `auth` followed by `login|logout|refresh|setup-git|switch`: `exec` the real `gh` untouched.
- Past expiry: the not-renewed line on stderr, exit 4.
- The repo of the call, first hit wins: the value of `-R`/`--repo` in any of its four spellings, anywhere in the arguments; else `$GH_REPO`; else for `gh api`, the first argument that begins `repos/` or `/repos/`; else `git -C . config --get remote.origin.url`. A value may be `o/r`, `github.com/o/r`, `https://github.com/o/r(.git)`, `git@github.com:o/r(.git)` or `ssh://git@github.com/o/r(.git)`.
- In the table: `GH_TOKEN` = that slot's write token for a Write repo, read token for a Read repo. Not in the table, or no repo found: the read token of the slot of the table's first line.
- Then `GH_TOKEN=<token> exec <real gh> "$@"`. `GH_TOKEN` is set for that one process only.

- [ ] **Step 1: Write the failing tests.** Each test makes a temp `HOME` with the files, a stand-in `gh` on `PATH` that prints `GH_TOKEN=$GH_TOKEN` and its arguments, and runs the real scripts with `spawnSync` under an explicit `env` (never `process.env`). Run every case under `sh` and, when `zsh` is installed, under `zsh` as well.

```js
// helper, through real git:
//   git -c credential.helper= -c credential.helper=<script> -c credential.useHttpPath=true credential fill
test('a Write repo gets the write token, a Read repo the read token, of its own slot', ...);  // two slots
test('owner and name compare without case, with or without .git', ...);
test('a repo not in the table: git exits non-zero, asks nothing, and the reason is on stderr', ...); // GIT_TERMINAL_PROMPT unset, stdin not a tty
test('past expiry nothing is answered for any repo', ...);
test('no table: the helper prints nothing and exits 0', ...);
test('another host or protocol is not ours: nothing printed', ...);
// wrapper, table-driven:
const cases = [
  [['pr', 'list', '-R', 'you/billing-api'], 'W1'], [['pr', 'list', '-Ryou/billing-api'], 'W1'],
  [['pr', 'list', '--repo=you/billing-api'], 'W1'], [['--repo', 'You/Billing-API', 'pr', 'list'], 'W1'],
  [['pr', 'list', '-R', 'https://github.com/you/shared-protos'], 'R1'], [['pr', 'list', '-R', 'github.com/your-org/ops'], 'R2'],
  [['api', 'repos/you/billing-api/pulls'], 'W1'], [['api', '/repos/your-org/ops/issues'], 'R2'],
  [['api', 'rate_limit'], 'R1'], [['pr', 'list', '-R', 'stranger/thing'], 'R1'],
];
test.each(cases)('gh %j uses %s', ...);
test('GH_REPO is used when no -R is given; -R wins over GH_REPO', ...);
test('inside a clone whose origin is git@github.com:you/billing-api.git the write token is used', ...);
test('auth login passes through with no GH_TOKEN; auth status gets one', ...);
test('past expiry: exit 4, the real gh is not run', ...);
test('no table: the real gh runs with the environment it was given', ...);
test('the wrapper never runs itself when it is first on PATH twice', ...);  // its dir listed twice and via a symlink
```

- [ ] **Step 2:** Run `npx vitest run test/githubBoxScripts.integration.test.js`. Expected: FAIL.
- [ ] **Step 3:** Write the two scripts.
- [ ] **Step 4:** Run. Expected: PASS under both shells.
- [ ] **Step 5:** Commit (`feat(github): box-side git credential helper and gh wrapper`).

### Task 11: The push

**Files:**
- Create: `src/server/githubBoxPush.js`
- Modify: `src/server/boxActions.js` (export `binPathBlock`, no other change)
- Test: `test/githubBoxPush.test.js`, `test/githubBoxPush.integration.test.js`

**Interfaces — Consumes:** `isRepoFullName`; the two assets of Task 10; `binPathBlock`.

**Produces:**

```js
export const GH_DIR = '.tmuxifier-auth/github';
export const INCLUDE_TAG = '# tmuxifier-github';
export function buildPushScript({ helper, wrapper, rc = false }); // string for ssh argv; helper/wrapper are the asset texts
export function encodePushInput({ ttlSec, sshRewrite, tokens, table }); // Buffer for stdin
//   tokens: [{ slot, level, token }]   table: [{ level, slot, fullName }]
//   throws when a token has a char outside [A-Za-z0-9_], a slot is not 1-5, a level is unknown,
//   a name fails isRepoFullName, or ttlSec is not an integer in 1..3600
export function parsePushReport(stdout);
// -> { gh: boolean, git: boolean, wrapper: 'installed'|'foreign'|'none', pathLine: boolean, ownLogin: boolean, include: 'ok'|'moved'|'failed' } | null
```

- **Stdin** is lines only: `ttl <n>`, `rewrite <0|1>`, `token <slot> <level> <token>`, `repo <level> <slot> <owner>/<name>`, `end`. A script that never reads `end` writes nothing (a cut-off stream changes no file).
- **The script** (`set -eu`, `umask 077`): reads stdin into variables; makes `~/.tmuxifier-auth` and `~/.tmuxifier-auth/github` `0700`; writes each token file, `repos` and `expires` (`$(date +%s) + ttl`) by temp file and `mv -f`; removes token files of slots not sent. It writes the helper as `git-credential` and, only when a real `gh` exists and `~/.local/bin/gh` is absent or carries the line `# tmuxifier-gh-wrapper`, the wrapper as `~/.local/bin/gh` (both `0700`, from quoted heredocs in the script text, written only when the bytes differ).
- **The include file** `~/.tmuxifier-auth/github/gitconfig` holds, for `https://github.com`: an empty `helper`, then our helper, then `useHttpPath = true`; and, when `rewrite 1`, `insteadOf` for `git@github.com:` and `ssh://git@github.com/` under `[url "https://github.com/"]`.
- **The include entry** in `~/.gitconfig`: two lines, `[include] # tmuxifier-github` and `path = ~/.tmuxifier-auth/github/gitconfig # tmuxifier-github`. When those two are already the file's last non-blank lines: `include=ok`. Otherwise every tagged line is dropped and the two appended (`include=moved`), by writing the new content to a temp file and then `cat temp > ~/.gitconfig`, so a symlink and the file's mode survive; a failed write is `include=failed` and the script still exits 0.
- **Zero `repo` lines** is the removal: token files, `repos` and `expires` are deleted, the include file is emptied, the include entry and the scripts stay.
- With `rc: true` (setup only) the script also runs `binPathBlock('$HOME/.local/bin', 'tmuxifier-local-bin')`.
- Last line printed: `__GHACCESS__ gh=<0|1> git=<0|1> wrapper=<installed|foreign|none> path=<0|1> login=<0|1> include=<ok|moved|failed>`. `login=1` when `${GH_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/gh}/hosts.yml` has a line beginning `github.com:`. `path=1` when a line ending `# tmuxifier-local-bin` is in `.profile`, `.bashrc` or `.zshrc`.
- `parsePushReport` reads only the last line beginning `__GHACCESS__ `, at most 200 chars, accepts exactly those six keys with exactly those values, and is `null` otherwise.

- [ ] **Step 1: Write the failing unit tests:** the script text contains neither a token passed to `encodePushInput` nor any stdin content; `encodePushInput` refuses a token with a quote or newline, slot 6, a name `you/x;rm`, `ttlSec` 0 and 3601; `parsePushReport` accepts the documented line, and returns `null` for an unknown key, an unknown value, a 300-character line, and a line with a control byte.
- [ ] **Step 2: Write the failing integration tests** (isolated sshd box, real `git`, `boxActions.execScriptStdin`, pattern of `test/aiAuthSeed.integration.test.js`):

```js
test('after a push, git credential fill on the box answers with the pushed token', ...);
test('files are 0600, the directory 0700, and no token is in any rc file or in ~/.gitconfig', ...);
test('a gh credential block written after our include is overtaken at the next push (include=moved)', ...);
  // append gh's two helper lines for https://github.com after the include, push again,
  // expect our helper answers and the operator's lines are still in the file
test('a symlinked ~/.gitconfig stays a symlink and its target gains the include', ...);
test('a read-only ~/.gitconfig reports include=failed and the push still succeeds', ...);
test('git@github.com: remotes are rewritten only with rewrite on', ...);   // git ls-remote --get-url
test('an empty push removes tokens and table, empties the include file, and the operator\'s own helper answers again', ...);
test('a foreign ~/.local/bin/gh is left alone (wrapper=foreign)', ...);
test('a stream cut before "end" changes no file', ...);
test('expires is the box\'s own clock plus ttl', ...);
```

- [ ] **Step 3:** Run both files. Expected: FAIL.
- [ ] **Step 4:** Implement.
- [ ] **Step 5:** Run both. Expected: PASS.
- [ ] **Step 6:** Commit (`feat(github): push tokens and the box-side pieces over ssh stdin`).

### Task 12: The keeper

**Files:**
- Create: `src/server/sshControlPath.js`, `src/server/githubKeeper.js`
- Test: `test/sshControlPath.test.js`, `test/githubKeeper.test.js`, `test/githubKeeper.integration.test.js`

**Interfaces — Consumes:** Tasks 2, 3, 5, 9, 11; `buildControlPathArgv` from `sshCommand.js`; `mapWithConcurrency`.

**Produces:**

```js
// sshControlPath.js
export function createControlPathResolver({ run, sshOpts, timeoutMs = 6000 });
// controlPathOf(box) -> Promise<string | null>   cached per box id + host/user/port/proxyJump; a failure is not cached

// githubKeeper.js
export function createGithubKeeper({ repoStore, accounts, api, runStdin, controlPathOf, setupRunning, readAssets, nowMs = Date.now, log = console.error, concurrency = 4 });
// sync(boxes, snapshot) -> Promise<void>     never throws; a second call while one runs is dropped
// kick(box) -> Promise<void>                 renews this box now, as if due
// status(boxId) -> { state, renewedAt, reason, account, notGranted, notConnected, report }
//    state: 'off' | 'fresh' | 'stale' | 'failing' | 'shared'
//    notGranted, notConnected: repoId[]    report: parsePushReport's value | null
// wants(boxId) -> Promise<boolean>           the box has repos and an account is connected
// pushForSetup(box) -> { target: 'github-access', ok: true } | { target: 'github-access', ok: false, error }
// boxRemoved(boxId) -> Promise<void>         revokes what is remembered; runs nothing on the box
// accountRemoved(accountId) -> Promise<void> revokes every remembered token of the account
```

Rules, each from spec 6.4 unless marked:

- A box is served only when its repo list is non-empty or marked `cleanup`, `snapshot[box.id].reachable === true`, `setupRunning(box.id)` is false, its ControlPath resolves, and it is the first box in list order with repos among those sharing that ControlPath. The others read `shared` with `shares a connection with <label>`; an unresolved one reads `failing`, `connection not resolved`.
- Due: no remembered tokens; `nowMs() - mintedAt >= RENEW_AFTER_MS`; the signature changed (a hash of the normalized list, `sshRewrite`, each used account's app id and installation id, and the box's host, user, port and proxyJump).
- Renewal: for each account in `tokenPlan`, a repo whose account is not connected goes to `notConnected`; drop repo ids not in `accounts.visible(accountId)` (they go to `notGranted`), mint each plan with `TOKEN_PERMISSIONS[level]`, build the table from the **mint answers'** names, push with `ttlSec` = seconds until the earliest expiry minus 60.
- Narrowing (`isNarrowing(previous list, current list)`), a connection-field change, an emptied list, `boxRemoved`, `accountRemoved`: revoke the remembered tokens first. An emptied list (`cleanup`) reads `off`; the removal is pushed when the box is next served, and only its success calls `repoStore.cleaned(box.id)`, so it is retried across failures and restarts.
- Accounts are independent: one account's failure leaves its repos out of the table, sets `state: 'failing'` with `account` and GitHub's words as `reason`, and the other accounts' tokens are still pushed.
- A failure backs off 30 s doubling to 30 min per box; success resets it. `kick` ignores the backoff.
- A box that is not reachable and holds remembered tokens reads `stale`. After a restart nothing is remembered: every box is due.
- One renewal per box at a time (`kick` during a `sync` renewal waits for it, then runs).
- `pushForSetup` is a renewal with `rc: true` that ignores `setupRunning` and the backoff.
- Nothing here writes a token or key to `log`.

- [ ] **Step 1: Write the failing unit tests** (real rules, store and accounts service; the real client against `fakeGithub`; `runStdin` a function that records its input and answers a report line; `nowMs` injected):

```js
test('a due box gets a read token for all its repos and a write token for its Write repos', ...);  // asserts fake state.tokens and the stdin lines
test('nothing is minted for a box renewed 29 minutes ago; it is at 30', ...);
test('removing a repo revokes the old tokens before the new push', ...);    // order of fake requests
test('a repo no longer in the installation is left out; the others still get tokens', async () => {
  gh.state.apps['123456'].installations[0].repos = [{ id: 1, full_name: 'you/billing-api', private: true }]; // id 2 gone
  accounts.invalidate();
  await keeper.kick(box);
  expect(keeper.status(box.id)).toMatchObject({ state: 'fresh', notGranted: [2] });
  expect(lastStdin()).toContain('repo write 1 you/billing-api');
  expect(lastStdin()).not.toContain('shared-protos');
});
test('an uninstalled account fails alone: its words in the status, the other account\'s tokens pushed', ...);
test('a suspended installation reads as GitHub\'s refusal and never throws into sync', ...);
test('GitHub unreachable: failing, backoff 30 s then 60 s, capped at 30 min, reset by a success', ...);
test('two boxes on one ControlPath: the first with repos is served, the second reads shared', ...);
test('a box whose setup job runs is skipped, then served at the next sync', ...);
test('an unreachable box with tokens reads stale and is renewed when reached', ...);
test('changing the box\'s host revokes and renews', ...);
test('emptying the list revokes, pushes the removal once, reads off', ...);
test('a removal that could not reach the box is pushed after a restart, then the entry is dropped', ...);  // new keeper over the same store
test('a repo of a disconnected account is left out and listed in notConnected', ...);
test('boxRemoved revokes and runs nothing on the box', ...);
test('accountRemoved revokes only that account\'s tokens', ...);
test('no token or key reaches the log', ...);   // log spy across a failing run
test('a kick during a sync renewal does not mint twice at once', ...);
```

- [ ] **Step 2: Write the failing integration test:** fake GitHub plus the isolated sshd box end to end: `sync` once, then on the box `git credential fill` for a Write repo returns a token the fake issued with write permissions for exactly that repo; `git ls-remote` is not run (no real GitHub).
- [ ] **Step 3:** Run the three files. Expected: FAIL.
- [ ] **Step 4:** Implement the resolver (same logic as `controlPathOf` in `agentMailForward.js:315`), then the keeper.
- [ ] **Step 5:** Run. Expected: PASS.
- [ ] **Step 6:** Commit (`feat(github): keep each box's tokens fresh after the status sweep`).

### Task 13: Box routes, setup phase, wiring

**Files:**
- Modify: `src/server/server.js`, `src/server/index.js`, `src/server/setupManager.js`, `src/web/api.ts` (the setup job type)
- Test: `test/githubRoutes.test.js`, `test/setupManager.test.js`

**Interfaces — Consumes:** Tasks 9, 12.

**Produces (HTTP):**

| Route | Answer |
|---|---|
| `GET /api/boxes/:id/repos` | `{ repos, sshRewrite, status }` (`status` = `keeper.status(id)`) |
| `PUT /api/boxes/:id/repos` `{ repos: [{ repoId, accountId, level }], sshRewrite }` | the same shape; 400 with the rule's message; 400 `repo not granted to the app` |

- The GET answers each repo's name from `accounts.visible(accountId)` when that answers (a renamed repo shows its new name), and the stored name otherwise. It never fails because GitHub does.
- The PUT takes `fullName` from `accounts.visible(accountId)`, never from the body. A repo already stored for the box keeps its entry when GitHub is unreachable; a new one needs GitHub's answer (502 with GitHub's words). After a successful write it calls `keeper.kick(box)` without awaiting it.
- `setupManager.js`: new options `wantsGithubAccess = null`, `pushGithubAccess = null`; phase `'github-access'` after `osc-reporter` and before `script`, run when both are wired and `await wantsGithubAccess(box.id)`; result in `j.githubAccess`, a throw becomes `{ target: 'github-access', ok: false, error: 'github access push failed' }`; `summary` carries `githubAccess`. Follow the `oscReporter` lines exactly.
- `index.js`: build the repo store, resolver and keeper; `onCycle` calls `void keeper.sync(boxes, snapshot).catch(() => {})` in its own `try`; `createBoxRemoval`'s `onRemoved` calls `repoStore.removeBox` and `keeper.boxRemoved`, each in its own `try`; `createGithubAccounts({ onDisconnected: (id) => keeper.accountRemoved(id) })`; `setupRunning` as at `index.js:316`; `readAssets` reads the two asset files; the setup manager gets `wantsGithubAccess` and `pushGithubAccess`.
- A box PATCH that changes a connection field needs no call: the next sync sees the changed signature.

- [ ] **Step 1: Write the failing tests:** both routes answer a device token 403 and an unknown box 404; a PUT with a `fullName` in the body stores GitHub's name, not the body's; a repo id GitHub does not list is 400; a 51st repo is 400; a GET shows a renamed repo's new name and still answers with GitHub down; the setup manager runs `github-access` between `osc-reporter` and `script`, records a failure without failing the job, and skips the phase when `wantsGithubAccess` answers false.
- [ ] **Step 2:** Run `npx vitest run test/githubRoutes.test.js test/setupManager.test.js`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the two files, then `npm test` whole. Expected: PASS.
- [ ] **Step 5:** Commit (`feat(github): box repo routes, the github-access setup phase, wiring`).

### Task 14: Edit Box → Agents → Repos

**Files:**
- Create: `src/web/githubReposSection.ts`
- Modify: `src/web/github.ts`, `src/web/githubView.ts`, `src/web/main.ts` (mount in the `agents` panel after the workers section; `agentsEdited`; `commit` after `workersSection`; the setup job's `githubAccess` line beside `oscReporter` at `main.ts:4185`), `src/web/style.css`
- Test: `test/githubView.test.js`, `test/e2e/boxRepos.spec.ts`

**Interfaces — Produces:**

```ts
// github.ts
export interface BoxRepo { repoId: number; accountId: string; level: 'read' | 'write'; fullName: string }
export interface RepoStatus { state: 'off' | 'fresh' | 'stale' | 'failing' | 'shared'; renewedAt: number | null; reason: string | null; account: string | null; notGranted: number[]; notConnected: number[]; report: PushReport | null }
// ghApi.boxRepos(boxId) / ghApi.saveBoxRepos(boxId, { repos, sshRewrite })
// githubView.ts
export function statusLine(s: RepoStatus, nowMs: number, hasAccounts: boolean): { text: string; tone: 'ok' | 'warn' | 'bad' | 'off' };
export function statusNotes(s: RepoStatus, repos: BoxRepo[]): string[];
export function pickerGroups(available: GithubRepos, chosen: BoxRepo[]): { ownerLogin: string; error: string | null; repos: { repoId: number; accountId: string; fullName: string }[] }[];
export function reposChanged(a: { repos: BoxRepo[]; sshRewrite: boolean }, b: { repos: BoxRepo[]; sshRewrite: boolean }): boolean;
// githubReposSection.ts — the contract of agentWorkersSection.ts
export function createGithubReposSection(box: Box): { element: HTMLElement; changed(): boolean; commit(boxId: string): Promise<void> };
```

- `statusLine` text, exactly: `fresh` → `Access fresh, renewed <n> min ago` (`just now` under one minute); `stale` → `Stale: the box has not been reached since <n> min ago`; `failing` → `Failing: <reason>` with ` (<account>)` when set; `shared` → the reason; `off` → `No repos` or, with no account connected, `No GitHub account connected (Settings → GitHub)`.
- `statusNotes`: `wrapper === 'foreign'` → `Another gh sits at ~/.local/bin/gh; the scoped gh was not installed.`; `gh` present and `pathLine` false → `Rerun setup to put the scoped gh on PATH.`; `ownLogin` → `This box still has its own GitHub login.` (the section adds a link to the guide's removal steps); `include === 'failed'` → `~/.gitconfig could not be written; git is not using this access.`; one note per `notGranted` repo: `<name>: not granted to the app`; one per `notConnected` repo: `<name>: account not connected`.
- `pickerGroups` leaves out chosen repos and keeps an account that failed as a group with its error and no repos.
- The section: the list (name, a Read/Write select, remove), "Add repo" opening the grouped picker with a filter field, the tick `Use this access for git@github.com remotes`, the status line and notes. At 50 repos "Add repo" is disabled with the reason. Until the load finished `commit` does nothing; it PUTs only when `changed()`; a refusal throws behind the `Box saved, but…` prefix the other sections use.

- [ ] **Step 1: Write the failing pure tests:** each `statusLine` text above, the six `statusNotes`, `pickerGroups` with a chosen repo and a failed account, `reposChanged` for an added repo, a changed level, a toggled tick and an unchanged reordering-free copy.
- [ ] **Step 2:** Run `npx vitest run test/githubView.test.js`. FAIL, implement, PASS.
- [ ] **Step 3: Write the failing e2e spec** (`page.route` for `/api/github/repos` and `/api/boxes/*/repos`): adding a repo marks the Agents tab `edited` and Save sends one PUT with `{ repoId, accountId, level }` and no name; a level change is sent; an unchanged section sends no PUT; a refused PUT keeps the modal open on the Agents tab with the message; a repo name with markup renders as text; the status line and the own-login note show.
- [ ] **Step 4:** Run `npx playwright test test/e2e/boxRepos.spec.ts`. FAIL, implement, PASS. Then `npm run typecheck` and `npx playwright test test/e2e/boxModalTabs.spec.ts test/e2e/agentWorkers.spec.ts` (the neighbours). Expected: PASS.
- [ ] **Step 5:** Commit (`feat(ui): repos on a box in Edit Box → Agents`).

### Task 15: Docs

**Files:**
- Create: `docs/github-access.md`, `docs/architecture/github-access.md`
- Modify: `README.md`, `docs/boxes-and-setup.md`, `docs/architecture/README.md`, `docs/architecture/data-files.md`, `docs/architecture/security.md`, `docs/architecture/server-routes.md`, `docs/architecture/setup-and-agent-stacks.md`, `docs/architecture/web-client.md`, `docs/mcp.md` (only if it lists what the MCP server cannot do), `CLAUDE.md`, `AGENTS.md`

- [ ] **Step 1:** `docs/github-access.md`, for the operator: what it is; connecting an account (button and paste, with the app settings to choose by hand: private, no webhook, the seven permissions); installing the app and choosing repos; repos on a box and the two levels; what `git` and `gh` do on the box, including that a box with repos reaches only its listed repos on `github.com`; the three removal steps of spec 8 with the commands; every limit of spec 9 in plain words, including branch protection and its plan requirement; the two lines that remove the box-side pieces by hand; troubleshooting by status line.
- [ ] **Step 2:** `docs/architecture/github-access.md`: one entry per module of Tasks 2-5, 9-12 (routes, fields, limits, the tests that pin it), in the style of `agent-mail-and-workers.md`. `data-files.md`: two rows (`github-accounts.json` sealed key; `github-box-repos.json` plaintext by design, repo names). `security.md`: the new stored secret, the `form-action` change and why, the limits.
- [ ] **Step 3:** `CLAUDE.md` and `AGENTS.md`, identically: a map heading "GitHub repo access — `github-access.md`" with the modules, and one load-bearing rule:
  > **A box gets GitHub tokens only for its own list, and only from Tmuxifier's push.** Tokens are minted per account for the repo ids of the box's list at the list's level, the names written to the box are the mint answer's, and they travel on ssh stdin into `~/.tmuxifier-auth/github/`. A narrowed list, a removed box, a disconnected account and a re-addressed box revoke first. The app key never leaves the sealed store; no token is persisted, logged or sent to a browser. Tmuxifier's git include is the last entry of `~/.gitconfig` and the operator's own entries are never edited.
- [ ] **Step 4:** Check every doc for real names: `git diff --cached | grep -nE '<the operator's real account, org, app and repo names>'` prints nothing. Commit (`docs(github): guide, architecture entries and the load-bearing rule`).

### Task 16: Live walk B and hand-off

Needs the operator. Deploy the candidate as in Task 8.

- [ ] **Step 1:** On the test box only: give it one Write repo and one Read repo of the personal account and one repo of the organization. Rerun setup (the wrapper's PATH line). Status reads fresh.
- [ ] **Step 2:** On the box, through the real path, repeat spec facts F1 to F9: clone, fetch, push a branch, `gh pr create`, `gh pr list`, push to the Read repo refused, a repo not on the list refused at once with Tmuxifier's line, a workflow-file push refused, `gh api rate_limit` works.
- [ ] **Step 3:** Remove the Write repo in Tmuxifier: within one sweep its push is refused. Disconnect the organization: its repo stops; the personal ones still work.
- [ ] **Step 4:** Stop the service for the check only if the operator agrees; otherwise note that "access lapses within the hour" was not walked.
- [ ] **Step 5:** Run `npm test` and `npx playwright test` in the worktree. Expected: PASS, or only the failures the baseline `main` also shows (name them).
- [ ] **Step 6:** Report to the operator: what was walked, what was not, the facts file. Merging, the release and its notes (with the Upgrading steps: rerun setup on boxes that get repos, remove each box's own `gh` login) follow CLAUDE.md "Shipping" when the operator asks. Remind them the test app, the two test repos and the uploaded key can now be deleted.
