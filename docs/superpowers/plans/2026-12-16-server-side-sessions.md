# Server-side Sessions Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A browser session is a random id whose digest the server holds, so `TMUXIFIER_COOKIE_SECRET` alone no longer makes a login; logout ends one browser, "Sign out everywhere" ends all, and a session's sockets end with it.

**Architecture:** A new `sessionStore.js` keeps SHA-256 digests in memory (the authority) and in `data/sessions.json` (its copy). `server.js` issues a token at each of the three logins and checks it synchronously in `sessionOf`/`isAuthed`. A new `sessionSockets.js` registry ties `/term`, `/voice-link` and `/live` sockets to the session that opened them and closes them when it is revoked or expires. The stateless `ok.<issued-at>` value and the logout watermark are removed from the code; `data/auth-state.json` stays on disk untouched.

**Tech Stack:** Node (ESM), Fastify with `@fastify/cookie` and `@fastify/websocket`, `node:crypto`, vitest (`environment: 'node'`, real code, no mocks), TypeScript web client bundled by Vite, Playwright for the one DOM check.

**Spec:** `docs/superpowers/specs/2026-12-15-server-side-sessions-design.md`

## Global Constraints

- `isAuthed(req)` stays **synchronous**. The store answers from memory.
- No fallback to the old value: a correctly signed `ok.<now>` cookie is refused everywhere, from the first release.
- Cookie name and attributes unchanged: `tmuxifier_session`, `signed: true`, `httpOnly`, `sameSite: 'lax'`, `maxAge` 7 days (`SESSION_TTL_SECONDS = 60 * 60 * 24 * 7`), `secure` from `config.secureCookie`.
- Token: 32 random bytes, base64url, exactly 43 characters, `^[A-Za-z0-9_-]{43}$`. Stored: its SHA-256 as 64 lowercase hex.
- A session record holds `digest`, `created`, `expires`, `via` (`password` | `oidc` | `passkey`) and nothing else: no email, address or user agent.
- At most 64 live sessions; the oldest (`created`) goes first.
- `data/sessions.json` is written through `jsonFile.js` (`0o600`, atomic). With no `dataDir` the store writes nothing.
- `data/auth-state.json` is neither read, written nor removed by the new code.
- Factories with injected dependencies; tests use real code, temp dirs, never the runner's `data/`.
- Web: every fetch through `http.ts`; text into the DOM as `textContent` (`el()` children).
- Public repo: placeholders only (`192.168.1.10`, `example.com`).
- Docs may claim only this: making a browser session from the cookie secret, or from anything else read out of the repo folder, is stopped. Code running in the server is not stopped. `data/mcp-token.json`, the fleet key, the sealing key and the Claude OAuth token are unchanged.

## Review Focus

1. **A hand-edited or damaged `sessions.json`** (records without `digest`, a digest that is not 64 hex, `expires` as a string, `sessions` not an array, 10,000 records): each bad record is dropped, the rest load, the cap applies at load, nothing throws. → Task 1.
2. **A logout that lands between a socket's auth check and its registration:** the socket must not survive. `add` refuses and closes when the digest is no longer alive, and each upgrade registers before its first `await`. → Task 3.
3. **Junk in the cookie:** an empty value, a 10 kB value, a 43-character value with `+` or `/`, a correctly signed 44-character value, the cookie sent twice. All are `null` with no throw. → Tasks 1 and 2.
4. **Two logins in the same millisecond:** two different tokens, both alive, both in the file after a reload. → Task 1.
5. **A data directory that cannot be written at login:** the login still answers 200, the session works until restart, one log line. → Tasks 1 and 2.

---

## File Structure

- Create `src/server/sessionStore.js`: the store. Test `test/sessionStore.test.js`.
- Create `src/server/sessionSockets.js`: digest → sockets registry with the expiry sweep. Test `test/sessionSockets.test.js`.
- Create `test/helpers/sessionCookie.js`: makes a cookie header for a session, for tests of servers with no password login.
- Modify `src/server/auth.js`: drop `sessionValue`, `sessionValueValid`, `CLOCK_SKEW_SECONDS`; keep `COOKIE_NAME`, `SESSION_TTL_SECONDS`, `cookieOptions`, the password functions.
- Modify `src/server/server.js`: `sessionStore` parameter, `sessionOf`, `startSession`, the three login sites, logout, `POST /api/logout/all`, the three upgrades.
- Modify `src/server/index.js`: build the store and pass it.
- Create `test/sessionRoutes.test.js` (the check, logins, logout) and `test/sessionSocketRoutes.test.js` (sockets end with their session). Modify `test/auth.test.js`, `test/logout.test.js`, `test/server.test.js`, `test/deviceRoutes.test.js`, `test/server.oidc.test.js`, `test/passkeyRoutes.test.js`.
- Modify `src/web/api.ts` (`logoutAll`), `src/web/settingsPasskeys.ts` (the row); create `src/web/signOutEverywhere.ts` (pure: the row's words per arm state) with `test/signOutEverywhere.test.js`; create `test/e2e/signOutEverywhere.spec.ts`.
- Docs: the files listed in the spec's "Docs in the same change".

---

### Task 1: The session store

**Files:**
- Create: `src/server/sessionStore.js`
- Test: `test/sessionStore.test.js`

**Interfaces:**
- Produces:
  - `export const SESSION_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/`
  - `export const MAX_SESSIONS = 64`
  - `export function createSessionStore({ dataDir, now = () => Date.now(), ttlMs = SESSION_TTL_SECONDS * 1000, log = (msg) => console.error(msg) } = {})` returning:
    - `create({ via }) → string` (the token; throws `TypeError` when `via` is not `password`, `oidc` or `passkey`). Evicting for the cap returns nothing extra; the evicted digests are read with `takeEvicted()`.
    - `find(token) → { digest, created, expires, via } | null`, synchronous.
    - `alive(digest) → boolean`, synchronous.
    - `revoke(token) → string[]` (the digest removed, or `[]`).
    - `revokeAll() → string[]` (every digest that was live).
    - `takeEvicted() → string[]` (digests dropped by the cap since the last call, then cleared).
    - `size() → number` (live sessions).
  - File `<dataDir>/sessions.json`: `{ "version": 1, "sessions": [ { "digest", "created", "expires", "via" } ] }`.

- [ ] **Step 1: Write the failing tests** in `test/sessionStore.test.js`. Each test makes its own temp dir with `fs.mkdtemp(path.join(os.tmpdir(), 'tmuxifier-sess-'))` and removes it. Use a clock `let t = 1_800_000_000_000; const now = () => t;`.

```js
test('create returns a 43-character token and find answers its record', () => {
  const s = createSessionStore({ dataDir: dir, now });
  const token = s.create({ via: 'passkey' });
  expect(token).toMatch(SESSION_TOKEN_RE);
  const rec = s.find(token);
  expect(rec).toEqual({ digest: createHash('sha256').update(token).digest('hex'), created: t, expires: t + 7 * 24 * 3600 * 1000, via: 'passkey' });
  expect(s.alive(rec.digest)).toBe(true);
});
test('the file holds the digest and never the token', () => {
  const s = createSessionStore({ dataDir: dir, now });
  const token = s.create({ via: 'password' });
  const text = readFileSync(path.join(dir, 'sessions.json'), 'utf8');
  expect(text).not.toContain(token);
  expect(JSON.parse(text)).toEqual({ version: 1, sessions: [s.find(token)] });
  expect(statSync(path.join(dir, 'sessions.json')).mode & 0o777).toBe(0o600);
});
test('a session survives a new store on the same directory', () => {
  const token = createSessionStore({ dataDir: dir, now }).create({ via: 'oidc' });
  expect(createSessionStore({ dataDir: dir, now }).find(token)?.via).toBe('oidc');
});
test('a session ends at 7 days, to the millisecond', () => {
  const s = createSessionStore({ dataDir: dir, now });
  const token = s.create({ via: 'password' });
  const { digest } = s.find(token);
  t += 7 * 24 * 3600 * 1000 - 1; expect(s.find(token)).not.toBeNull();
  t += 1; expect(s.find(token)).toBeNull(); expect(s.alive(digest)).toBe(false);
});
test('revoke ends one session and answers its digest; revokeAll ends the rest', () => {
  const s = createSessionStore({ dataDir: dir, now });
  const a = s.create({ via: 'password' }); const b = s.create({ via: 'password' }); const c = s.create({ via: 'password' });
  const da = s.find(a).digest; const db = s.find(b).digest; const dc = s.find(c).digest;
  expect(s.revoke(a)).toEqual([da]);
  expect(s.revoke(a)).toEqual([]);
  expect(s.find(a)).toBeNull(); expect(s.find(b)).not.toBeNull();
  expect(s.revokeAll().sort()).toEqual([db, dc].sort());
  expect(s.size()).toBe(0);
  expect(createSessionStore({ dataDir: dir, now }).size()).toBe(0);
});
test.each(['', 'x', 'a'.repeat(42), 'a'.repeat(44), `${'a'.repeat(42)}+`, `${'a'.repeat(42)}/`, 'a'.repeat(10_000), null, undefined, 42, {}])(
  'find(%j) is null and does not throw', (bad) => {
    const s = createSessionStore({ dataDir: dir, now });
    s.create({ via: 'password' });
    expect(s.find(bad)).toBeNull();
  });
test('a well-formed token the store never issued is null', () => {
  const s = createSessionStore({ dataDir: dir, now });
  expect(s.find(randomBytes(32).toString('base64url'))).toBeNull();
});
test('the 65th session evicts the oldest and reports its digest once', () => {
  const s = createSessionStore({ dataDir: dir, now });
  const first = s.create({ via: 'password' }); const d = s.find(first).digest;
  for (let i = 0; i < 63; i++) { t += 1; s.create({ via: 'password' }); }
  expect(s.takeEvicted()).toEqual([]);
  t += 1; s.create({ via: 'password' });
  expect(s.size()).toBe(64); expect(s.find(first)).toBeNull();
  expect(s.takeEvicted()).toEqual([d]); expect(s.takeEvicted()).toEqual([]);
});
test('expired records are dropped at load and on create', () => { /* write two sessions, advance past expiry, new store: size 0, file rewritten on the next create without them */ });
test('two creates in the same millisecond give two live tokens, both on disk', () => {
  const s = createSessionStore({ dataDir: dir, now });
  const a = s.create({ via: 'password' }); const b = s.create({ via: 'password' });
  expect(a).not.toBe(b);
  const again = createSessionStore({ dataDir: dir, now });
  expect(again.find(a)).not.toBeNull(); expect(again.find(b)).not.toBeNull();
});
test('a damaged file loads what is sound and drops the rest', () => {
  const good = { digest: 'a'.repeat(64), created: t, expires: t + 1000, via: 'password' };
  for (const sessions of [
    [good, { created: t, expires: t + 1000, via: 'password' }],
    [good, { ...good, digest: 'A'.repeat(64) }], [good, { ...good, digest: 'zz' }],
    [good, { ...good, digest: 'b'.repeat(64), expires: 'soon' }], [good, { ...good, digest: 'c'.repeat(64), via: 'root' }],
    [good, null, 7, 'x'],
  ]) {
    writeFileSync(path.join(dir, 'sessions.json'), JSON.stringify({ version: 1, sessions }));
    const s = createSessionStore({ dataDir: dir, now });
    expect(s.size()).toBe(1); expect(s.alive(good.digest)).toBe(true);
  }
  for (const body of ['{"version":1,"sessions":"no"}', '{}', '[]', 'not json']) {
    writeFileSync(path.join(dir, 'sessions.json'), body);
    expect(createSessionStore({ dataDir: dir, now, log: () => {} }).size()).toBe(0);
  }
});
test('10,000 records on disk load as the newest 64', () => { /* build records with created = t + i, distinct hex digests; size() is 64 and the newest is alive, the oldest is not */ });
test('a write that fails keeps the session in memory and logs once', () => {
  const lines = [];
  const s = createSessionStore({ dataDir: path.join(dir, 'missing', 'deeper'), now, log: (m) => lines.push(m) });
  // jsonFile creates parent directories, so make the parent a FILE to force the failure:
  writeFileSync(path.join(dir, 'blocker'), 'x');
  const s2 = createSessionStore({ dataDir: path.join(dir, 'blocker', 'sub'), now, log: (m) => lines.push(m) });
  const token = s2.create({ via: 'password' });
  expect(s2.find(token)).not.toBeNull();
  expect(lines.filter((m) => /sessions\.json/.test(m))).toHaveLength(1);
});
test('with no dataDir nothing is written and sessions still work', () => {
  const before = readdirSync(process.cwd()).includes('sessions.json');
  const s = createSessionStore({ now });
  expect(s.find(s.create({ via: 'password' }))).not.toBeNull();
  expect(readdirSync(process.cwd()).includes('sessions.json')).toBe(before);
});
test('create refuses an unknown via', () => {
  expect(() => createSessionStore({ now }).create({ via: 'root' })).toThrow(TypeError);
});
```

Fill the two commented tests as their comments say. In the failed-write test drop the first, unused store (`s`): only `s2`, under a path whose parent is a file, is the case.

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run test/sessionStore.test.js`
Expected: FAIL, `Cannot find module '../src/server/sessionStore.js'`.

- [ ] **Step 3: Implement `src/server/sessionStore.js`** to the Interfaces block.

Decisions the tests leave open:
- Load with `readJsonSync(file, { fallback: {}, validate, onCorrupt: log })` once in the factory; write with `writeJsonSync(file, …, { mode: 0o600 })` after every change, inside `try/catch` that calls `log` (one line naming `sessions.json` and the error code).
- A record is sound when `digest` matches `/^[0-9a-f]{64}$/`, `created` and `expires` are finite numbers and `via` is one of the three. Unsound records are dropped silently; the file is not rewritten because of them until the next change.
- `find`: `typeof token === 'string' && SESSION_TOKEN_RE.test(token)` before hashing. An expired record found by `find` or `alive` is deleted from the map on the spot (no write).
- Header comment: what the file holds, why a fast digest is right (the same reasoning as `deviceStore.js`: 256 bits of entropy), that memory is the authority, and that `auth-state.json` is the old code's and is left alone.

- [ ] **Step 4: Run the tests and see them pass**

Run: `npx vitest run test/sessionStore.test.js`
Expected: PASS, all tests.

- [ ] **Step 5: Commit**

```bash
git add src/server/sessionStore.js test/sessionStore.test.js
git commit -m "feat(auth): a store of session digests"
```

---

### Task 2: Sessions in the server: issue, check, logout

**Files:**
- Create: `test/helpers/sessionCookie.js`, `test/sessionRoutes.test.js`
- Modify: `src/server/auth.js`, `src/server/server.js` (imports line 8; the three `reply.setCookie(COOKIE_NAME, sessionValue(), …)` sites near 574, 852, 903; the watermark block and `isAuthed` near 688-730; logout near 914-934), `src/server/index.js` (near 491 and the `buildServer` call near 714)
- Modify tests: `test/auth.test.js`, `test/logout.test.js`, `test/server.test.js` (near 1440-1472), `test/deviceRoutes.test.js` (near 252), `test/server.oidc.test.js`, `test/passkeyRoutes.test.js`

**Interfaces:**
- Consumes: Task 1's `createSessionStore`, `SESSION_TOKEN_RE`.
- Produces:
  - `buildServer({ …, sessionStore = createSessionStore({ dataDir: config.dataDir, log }) })`.
  - Inside `buildServer`: `sessionOf(req) → string | null` (the session's digest), `isAuthed(req) → boolean` (`sessionOf(req) !== null`), `startSession(reply, via)` (creates the session, sets the cookie).
  - `POST /api/logout` → `{ ok: true }` always; revokes the caller's own session when the cookie is one.
  - `test/helpers/sessionCookie.js`: `export function sessionCookie(sessionStore, secret, via = 'password') → string`, the `tmuxifier_session=<signed token>` header value, signed with `new Signer([secret])` from `@fastify/cookie` as `deviceRoutes.test.js` already does.
  - `onSessionsEnded(digests)`: a function inside `buildServer`, called with the digests that just ended (revoke, eviction; `revokeAll` in Task 3). In this task its body is empty; Task 3 fills it. Logout in this task therefore closes no socket, and Task 3's tests are what require that.

- [ ] **Step 1: Write the failing tests** in `test/sessionRoutes.test.js`. A `build(dir, extra = {})` helper as in `test/logout.test.js` (password `pw`, `cookieSecret: 'test-secret'`, `dataDir: dir`, `localShell: 'none'`), returning the app; `login(app)` posts `/api/login` and returns `tmuxifier_session=<value>`.

```js
test('a cookie ok.<now> signed with the server secret is refused', async () => {
  const app = await build(dir); await app.ready();
  const signed = app.signCookie(`ok.${Math.floor(Date.now() / 1000)}`);
  const res = await app.inject({ method: 'GET', url: '/api/boxes', headers: { cookie: `tmuxifier_session=${encodeURIComponent(signed)}` } });
  expect(res.statusCode).toBe(401);
});
test('a signed token the store never issued is refused', async () => { /* randomBytes(32).toString('base64url'), signed with app.signCookie → 401 */ });
test.each(['', 'x'.repeat(10_000), `${'a'.repeat(42)}+`, 'a'.repeat(44)])('a signed junk value %# is 401, not 500', async (v) => { /* app.signCookie(v) → 401 */ });
test('the cookie sent twice, junk first, is 401 or 200 and never 500', async () => { /* header `tmuxifier_session=junk; ${goodCookie}` → statusCode is not 500 */ });
test('password login sets a session the store knows, with the unchanged cookie attributes', async () => {
  const sessionStore = createSessionStore({ dataDir: dir });
  const app = await build(dir, { sessionStore });
  const res = await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'pw' } });
  const c = res.cookies.find((x) => x.name === 'tmuxifier_session');
  expect(c).toMatchObject({ httpOnly: true, sameSite: 'Lax', path: '/', maxAge: 604800 });
  const token = app.unsignCookie(c.value).value;
  expect(sessionStore.find(token)?.via).toBe('password');
  expect((await app.inject({ method: 'GET', url: '/api/boxes', headers: { cookie: `${c.name}=${c.value}` } })).statusCode).toBe(200);
});
test('a session survives a rebuild of the server on the same data dir', async () => { /* login on app1, GET /api/boxes on app2 built on dir → 200 */ });
test('a session stops at 7 days', async () => {
  let t = Date.now();
  const sessionStore = createSessionStore({ dataDir: dir, now: () => t });
  const app = await build(dir, { sessionStore });
  const cookie = await login(app);
  t += 7 * 24 * 3600 * 1000;
  expect((await app.inject({ method: 'GET', url: '/api/boxes', headers: { cookie } })).statusCode).toBe(401);
});
test('logout ends the caller\'s session and not another one', async () => {
  const app = await build(dir);
  const a = await login(app); const b = await login(app);
  const out = await app.inject({ method: 'POST', url: '/api/logout', headers: { cookie: a } });
  expect(out.statusCode).toBe(200);
  expect(out.cookies.find((x) => x.name === 'tmuxifier_session')?.value).toBe('');
  expect((await app.inject({ method: 'GET', url: '/api/boxes', headers: { cookie: a } })).statusCode).toBe(401);
  expect((await app.inject({ method: 'GET', url: '/api/boxes', headers: { cookie: b } })).statusCode).toBe(200);
  // and it stays ended across a restart
  expect((await (await build(dir)).inject({ method: 'GET', url: '/api/boxes', headers: { cookie: a } })).statusCode).toBe(401);
});
test('a logout with no cookie, or a junk one, answers 200 and ends nobody', async () => { /* b still 200 after both */ });
test('auth-state.json is byte-identical after boot, login and logout', async () => {
  const file = path.join(dir, 'auth-state.json');
  await fs.writeFile(file, '{"sessionsInvalidBeforeMs":1700000000000}\n');
  const app = await build(dir); const c = await login(app);
  await app.inject({ method: 'POST', url: '/api/logout', headers: { cookie: c } });
  expect(await fs.readFile(file, 'utf8')).toBe('{"sessionsInvalidBeforeMs":1700000000000}\n');
});
test('a login still answers 200 when the data dir cannot be written', async () => {
  await fs.writeFile(path.join(dir, 'blocker'), 'x');
  const lines = [];
  const app = await build(dir, { sessionStore: createSessionStore({ dataDir: path.join(dir, 'blocker', 'sub'), log: (m) => lines.push(m) }) });
  const cookie = await login(app);
  expect((await app.inject({ method: 'GET', url: '/api/boxes', headers: { cookie } })).statusCode).toBe(200);
  expect(lines).toHaveLength(1);
});
```

Also, in this step:
- `test/auth.test.js`: delete the `sessionValue`/`sessionValueValid` tests and their imports; keep the password and `cookieOptions` tests.
- `test/logout.test.js`: delete the two sleeps and every read of `auth-state.json`; the first test becomes "a captured cookie stops working after logout, a fresh login works, and it stays ended after a restart" with no waiting; keep the anonymous-logout test, asserting the other session still answers 200.
- `test/server.test.js` near 1440: replace the three tests with "a legacy constant `ok` cookie is rejected with 401" (kept as is) and delete the expired and the fresh `ok.<now>` ones (the first is Task 1's expiry test and this file's 7-day test; the second is now the headline refusal above).
- `test/deviceRoutes.test.js` near 247: build `const sessionStore = createSessionStore({ dataDir: dir })`, pass it to `buildServer`, and replace the forged cookie with `sessionCookie(sessionStore, 'test-secret')`.
- `test/server.oidc.test.js` and `test/passkeyRoutes.test.js`: in one existing successful sign-in test each, pass a `sessionStore` to `buildServer` and assert `sessionStore.find(app.unsignCookie(cookie.value).value)?.via` is `'oidc'` and `'passkey'`.

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run test/sessionRoutes.test.js test/logout.test.js test/server.test.js test/deviceRoutes.test.js test/server.oidc.test.js test/passkeyRoutes.test.js test/auth.test.js`
Expected: FAIL. The headline test fails with `expected 200 to be 401`; `sessionCookie` and the `sessionStore` option do not exist.

- [ ] **Step 3: Implement.**

- `auth.js`: remove `sessionValue`, `sessionValueValid`, `CLOCK_SKEW_SECONDS` and their comment; reword the `SESSION_TTL_SECONDS` comment to say the lifetime is shared by the cookie's `maxAge` and `sessionStore.js`.
- `sessionStore.js` imports `SESSION_TTL_SECONDS` from `auth.js` (already so in Task 1).
- `server.js`:
  - `sessionOf(req)`: take the raw value from `req.cookies?.[COOKIE_NAME]`, or from the hand-parsed header as today (keep that fallback and its `decodeURIComponent` guard); `const r = app.unsignCookie(raw)`; return `r.valid ? (sessionStore.find(r.value)?.digest ?? null) : null`. When the header carries the cookie more than once the first one decides, as today.
  - `startSession(reply, via)`: `reply.setCookie(COOKIE_NAME, sessionStore.create({ via }), cookieOptions(config.secureCookie)); onSessionsEnded(sessionStore.takeEvicted());`
  - The three sites call `startSession(reply, 'passkey' | 'password' | 'oidc')`.
  - Delete `authStateFile`, `sessionsInvalidBeforeMs` and their load; drop the now-unused `readJsonSync`/`writeJsonSync` imports only if nothing else in the file uses them.
  - Logout: `reply.clearCookie(COOKIE_NAME, { path: '/' })`; read the raw cookie as `sessionOf` does, unsign, and `onSessionsEnded(sessionStore.revoke(r.value))` when valid. Remove the `liveHub.closeAll` call here (Task 3 closes by session). Rewrite the comment: clearing needs no proof, and the route can end only the session the caller presents, so it is no lever.
  - `function onSessionsEnded(digests) {}` with a one-line comment that Task 3's registry fills it.
- `index.js`: `const sessionStore = createSessionStore({ dataDir: config.dataDir });` beside `passkeyStore`, and pass it in the `buildServer` call.

- [ ] **Step 4: Run the tests and see them pass**

Run: `npx vitest run test/sessionRoutes.test.js test/logout.test.js test/server.test.js test/deviceRoutes.test.js test/server.oidc.test.js test/passkeyRoutes.test.js test/auth.test.js test/sessionStore.test.js`
Expected: PASS.

- [ ] **Step 5: Run the whole suite**

Run: `npm test`
Expected: typecheck clean, every file passes. A test elsewhere that still imports `sessionValue` fails here: fix it with `sessionCookie` (search `grep -rn "sessionValue\|auth-state" test src`; expect no match in `src`, and in `test` only the byte-identical test above). Confirm `git status --short` shows no `sessions.json` in the worktree root (the two voice route tests build a server with no `dataDir`).

- [ ] **Step 6: Commit**

```bash
git add -A src/server test
git commit -m "feat(auth): sessions the server knows, not a value the secret can sign"
```

---

### Task 3: Sign out everywhere, and sockets that end with their session

**Files:**
- Create: `src/server/sessionSockets.js`, `test/sessionSockets.test.js`, `test/sessionSocketRoutes.test.js`
- Modify: `src/server/server.js` (`onSessionsEnded`; a new route after `/api/logout`; the `/term`, `/voice-link` and `/live` upgrades near 2773, 3025, 3063), `src/server/index.js` (shutdown: stop the sweep)
- Modify tests: `test/sessionRoutes.test.js`, `test/liveRoute.test.js` (its logout expectation, if it has one)

**Interfaces:**
- Consumes: `sessionStore.alive(digest)`, `sessionStore.revokeAll()`, `sessionOf(req)`, `onSessionsEnded(digests)` from Task 2.
- Produces:
  - `export function createSessionSockets({ alive, sweepMs = 60_000, setIntervalFn = setInterval, clearIntervalFn = clearInterval })` returning:
    - `add(digest, socket) → (() => void) | null`. `socket` needs only `close(code, reason)`. When `alive(digest)` is false: calls `socket.close(1008, 'logged out')` and returns `null`. Otherwise registers and returns the remove function.
    - `end(digests)`: closes every socket registered under those digests with `1008 'logged out'` and forgets them.
    - `sweep()`: `end` for every registered digest that is no longer `alive`.
    - `size() → number` (registered sockets), `stop()` (clears the timer).
    - The timer runs only while `size() > 0`, calls `sweep`, and is `unref`'d.
  - `POST /api/logout/all` → `{ ok: true }`; `preHandler: requireAuth`; 403 `browser session required` for a device token (it is not added to `DEVICE_ALLOWED_ROUTES`); clears the caller's cookie.
  - `buildServer({ …, sessionSockets = createSessionSockets({ alive: (d) => sessionStore.alive(d) }) })`.

- [ ] **Step 1: Write the failing registry tests** in `test/sessionSockets.test.js`, with fake sockets `const sock = () => { const s = { closed: null, close: (c, r) => { s.closed = [c, r]; } }; return s; };`, a `Set` of live digests behind `alive`, and a fake timer pair that records the callback.

```js
test('end closes the sockets of that session and no other', () => {
  const live = new Set(['a', 'b']); const reg = createSessionSockets({ alive: (d) => live.has(d), setIntervalFn: fakeSet, clearIntervalFn: fakeClear });
  const a1 = sock(), a2 = sock(), b1 = sock();
  reg.add('a', a1); reg.add('a', a2); reg.add('b', b1);
  reg.end(['a']);
  expect(a1.closed).toEqual([1008, 'logged out']); expect(a2.closed).toEqual([1008, 'logged out']); expect(b1.closed).toBeNull();
  expect(reg.size()).toBe(1);
});
test('add refuses and closes when the session is already gone', () => {
  const reg = createSessionSockets({ alive: () => false, setIntervalFn: fakeSet, clearIntervalFn: fakeClear });
  const s = sock();
  expect(reg.add('gone', s)).toBeNull(); expect(s.closed).toEqual([1008, 'logged out']); expect(reg.size()).toBe(0);
});
test('the remove function forgets one socket and is safe to call twice', () => { /* size 2 → 1 → 1 */ });
test('sweep ends sessions that are no longer alive', () => { /* live.delete('a'); reg.sweep(); a closed, b open */ });
test('the timer runs only while sockets are registered', () => { /* fakeSet called once on first add, fakeClear when the last is removed, fakeSet again on the next add; the recorded callback calls sweep */ });
test('a socket whose close throws does not stop the others', () => { /* first socket's close throws; the second is still closed */ });
```

- [ ] **Step 2: Run and see them fail**

Run: `npx vitest run test/sessionSockets.test.js`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement `src/server/sessionSockets.js`** to the Interfaces block: a `Map<string, Set<socket>>`; every `close` in `try/catch`. Header comment: why it exists (a terminal used to outlive its session's logout), and that closing a `/term` socket is what a closed tab does.

- [ ] **Step 4: Run and see them pass**

Run: `npx vitest run test/sessionSockets.test.js`
Expected: PASS.

- [ ] **Step 5: Write the failing route tests.**

In `test/sessionRoutes.test.js`:

```js
test('logout/all ends every session and clears the caller\'s cookie', async () => {
  const app = await build(dir);
  const a = await login(app); const b = await login(app);
  const out = await app.inject({ method: 'POST', url: '/api/logout/all', headers: { cookie: a } });
  expect(out.statusCode).toBe(200);
  expect(out.cookies.find((x) => x.name === 'tmuxifier_session')?.value).toBe('');
  for (const c of [a, b]) expect((await app.inject({ method: 'GET', url: '/api/boxes', headers: { cookie: c } })).statusCode).toBe(401);
});
test('logout/all with no session is 401 and ends nobody', async () => { /* 401; b still 200 */ });
test('logout/all refuses a device token with 403', async () => { /* enroll a device as test/deviceRoutes.test.js does, Bearer token → 403 { error: 'browser session required' }; the browser session still 200 */ });
test('logout/all refuses a foreign Origin', async () => { /* headers { cookie: a, origin: 'https://evil.example.com' } → the status the Origin hook gives other POST routes (403); a still 200 */ });
```

In `test/sessionSocketRoutes.test.js`, one fixture per socket, copied from the file that already tests it: `/live` from `test/liveRoute.test.js` (`fixture`, `closeOf`), `/voice-link` from `test/voiceLinkRoute.test.js` (`fakeLinks`), `/term` from `test/server.ws.integration.test.js` (the plain attach near line 41 with its fake `sessions`). Each fixture logs in twice (`a`, `b`). For each of the three sockets:

```js
test('/live closes 1008 "logged out" when its session logs out, and the other session\'s stays open', async () => {
  const f = await fixture();
  const wa = open(f.port, '/live', f.a); const wb = open(f.port, '/live', f.b);
  await Promise.all([opened(wa), opened(wb)]);
  const closed = closeOf(wa);
  await f.app.inject({ method: 'POST', url: '/api/logout', headers: { cookie: f.a } });
  expect(await closed).toEqual({ code: 1008, reason: 'logged out' });
  expect(wb.readyState).toBe(WebSocket.OPEN);
});
test('/live closes for every session on logout/all', async () => { /* both closed 1008 */ });
test('/live with a signed ok.<now> cookie closes 1008 "unauthorized"', async () => { /* the headline, on the socket */ });
```

The same three for `/voice-link` and `/term` (nine tests). Plus:

```js
test('a session evicted by the 65th login loses its /live socket', async () => { /* inject a sessionStore; open /live under the first login; log in 64 more times; closed 1008 */ });
test('an expired session\'s socket closes at the next sweep', async () => { /* inject sessionStore with a clock and sessionSockets built with a fake timer; advance 7 days; call the recorded callback; closed 1008 */ });
```

- [ ] **Step 6: Run and see them fail**

Run: `npx vitest run test/sessionRoutes.test.js test/sessionSocketRoutes.test.js`
Expected: FAIL: `/api/logout/all` is 404, and sockets stay open after logout.

- [ ] **Step 7: Implement in `server.js`.**

- `onSessionsEnded(digests)`: `if (digests.length) sessionSockets.end(digests);`
- `app.post('/api/logout/all', { preHandler: requireAuth }, …)`: `if (req.deviceId) return reply.code(403).send({ error: 'browser session required' });` then `reply.clearCookie(COOKIE_NAME, { path: '/' }); onSessionsEnded(sessionStore.revokeAll()); return { ok: true };`
- In each of the three upgrades, replace `if (!isAuthed(req)) { socket.close(1008, 'unauthorized'); return; }` with:

```js
const sessionDigest = sessionOf(req);
if (!sessionDigest) { socket.close(1008, 'unauthorized'); return; }
const forget = sessionSockets.add(sessionDigest, socket);
if (!forget) return;
socket.once('close', forget);
```

  It stays the second statement of the handler, before any `await`. In `/term` and `/voice-link` put `socket.once('close', forget)` before the existing `socket.once('close', markClosed)` lines so nothing reorders their close handling.
- `/live`: unchanged otherwise; `liveHub.closeAll` is no longer called from logout.
- `app.addHook('onClose', () => sessionSockets.stop())`.
- `index.js`: nothing to add beyond Task 2 (the default registry is built inside `buildServer`).

- [ ] **Step 8: Run and see them pass**

Run: `npx vitest run test/sessionRoutes.test.js test/sessionSocketRoutes.test.js test/sessionSockets.test.js test/liveRoute.test.js test/voiceLinkRoute.test.js test/server.ws.integration.test.js test/logout.test.js`
Expected: PASS. If `test/liveRoute.test.js` asserted that logout closes every `/live` client, change it to "closes the caller's".

- [ ] **Step 9: Commit**

```bash
git add -A src/server test
git commit -m "feat(auth): sign out everywhere, and sockets that end with their session"
```

---

### Task 4: The Settings row

**Files:**
- Create: `src/web/signOutEverywhere.ts`, `test/signOutEverywhere.test.js`, `test/e2e/signOutEverywhere.spec.ts`
- Modify: `src/web/api.ts` (beside `logout`, line 297), `src/web/settingsPasskeys.ts` (`renderPasskeysSection`)

**Interfaces:**
- Consumes: `POST /api/logout/all` (Task 3); `armReduce`, `IDLE`, `ARM_MS` from `arming.ts`; `SIGNED_OUT_KEY` from `loginRoute.ts`; `jsonFetch` from `http.ts`.
- Produces:
  - `api.logoutAll(): Promise<void>`, `jsonFetch('/api/logout/all', { method: 'POST' })`.
  - `src/web/signOutEverywhere.ts`: `export const SIGN_OUT_ALL_NOTE = 'Ends every browser session, this one included. Devices and the MCP server stay signed in.'`; `export function signOutAllLabel(armed: boolean): string` → `'Sign out everywhere'` / `'Press again to sign out everywhere'`.
  - `renderSignOutEverywhere(content: HTMLElement): void` in `settingsPasskeys.ts`, appended by `renderPasskeysSection` on **every** path, the error-and-Retry one included.

- [ ] **Step 1: Write the failing unit test** `test/signOutEverywhere.test.js`:

```js
test('the row says what it ends and what it leaves', () => {
  expect(SIGN_OUT_ALL_NOTE).toBe('Ends every browser session, this one included. Devices and the MCP server stay signed in.');
  expect(signOutAllLabel(false)).toBe('Sign out everywhere');
  expect(signOutAllLabel(true)).toBe('Press again to sign out everywhere');
});
```

- [ ] **Step 2: Run and see it fail**

Run: `npx vitest run test/signOutEverywhere.test.js`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement.**

- `signOutEverywhere.ts` as above.
- `api.ts`: `async logoutAll() { await jsonFetch('/api/logout/all', { method: 'POST' }); }` (check how neighbours import `jsonFetch`; `logout` itself stays a bare `fetch` as it is today and as `test/webHttp.test.js` already allows).
- `settingsPasskeys.ts`: `renderSignOutEverywhere` builds a block with an `h3` "Sessions", a `p.pve-sub` holding `SIGN_OUT_ALL_NOTE`, and a `button.danger#sign-out-everywhere` driven by `armReduce` exactly as `settingsDevices.ts` drives its revoke button (first press arms and starts the `ARM_MS` timer, a second press within it fires, the timeout disarms). On fire: `await api.logoutAll()`, then `try { localStorage.setItem(SIGNED_OUT_KEY, '1'); } catch {}` and `window.location.reload()`. A failed call shows its message in a `p.error` under the button and disarms.
- Call it at the end of `renderPasskeysSection`, and also on the early return that draws the load error.

- [ ] **Step 4: Run unit tests and the typecheck**

Run: `npx vitest run test/signOutEverywhere.test.js test/webHttp.test.js && npm run typecheck`
Expected: PASS, no type errors.

- [ ] **Step 5: Write the browser spec** `test/e2e/signOutEverywhere.spec.ts`, following `test/e2e/oidcLogin.spec.ts`/`health.spec.ts` for sign-in (`page.request.post('/api/login', { data: { password: 'e2e' } })`):

```ts
test('Sign out everywhere ends this browser and another one', async ({ browser }) => {
  const one = await browser.newContext(); const two = await browser.newContext();
  const a = await one.newPage(); const b = await two.newPage();
  for (const p of [a, b]) { await p.request.post('/api/login', { data: { password: 'e2e' } }); await p.goto('/'); await expect(p.locator('#logout')).toBeVisible(); }
  // open Settings → Passkeys on a (use the same steps the settings specs use to open a tab)
  const button = a.locator('#sign-out-everywhere');
  await expect(button).toHaveText('Sign out everywhere');
  await button.click();
  await expect(button).toHaveText('Press again to sign out everywhere');
  expect((await b.request.get('/api/me')).status()).toBe(200); // one press ends nothing
  await button.click();
  await expect(a.locator('#logout')).toHaveCount(0); // a is on the sign-in page
  expect((await b.request.get('/api/me')).status()).toBe(401);
  expect((await a.request.get('/api/me')).status()).toBe(401);
});
test('the header log-out ends only this browser', async ({ browser }) => { /* two contexts; a clicks #logout; b's /api/me is 200, a's is 401 */ });
```

- [ ] **Step 6: Build and run the browser spec**

Run: `npm run build && npx playwright test test/e2e/signOutEverywhere.spec.ts`
Expected: 2 passed. (The worktree's build does not touch the live app.)

- [ ] **Step 7: Commit**

```bash
git add src/web test/signOutEverywhere.test.js test/e2e/signOutEverywhere.spec.ts
git commit -m "feat(ui): sign out everywhere, in Settings → Passkeys"
```

---

### Task 5: Docs

**Files:**
- Modify: `docs/architecture/security.md`, `docs/architecture/server-core.md`, `docs/architecture/server-routes.md`, `docs/architecture/data-files.md`, `docs/authentication.md`, `docs/DEPLOY.md`, `CLAUDE.md`, `AGENTS.md`

**Interfaces:**
- Consumes: the behaviour of Tasks 1-4. Produces nothing code reads.

- [ ] **Step 1: Find every statement to change**

Run: `grep -n -i "watermark\|auth-state\|ok\.<\|logout\|log out\|sign.out\|cookie secret\|COOKIE_SECRET\|signed cookie\|stateless" docs/*.md docs/architecture/*.md README.md CLAUDE.md AGENTS.md .env.example`
Expected: a list; every hit is read and either rewritten or left because it is still true.

- [ ] **Step 2: Write the changes.** What each file must say:

- `data-files.md`: `sessions.json` — browser sessions: digest, created, expires, how the sign-in was made; SHA-256 digests only. `auth-state.json` — the old logout record; unused since this release, left in place for a rollback.
- `server-core.md`: entries for `sessionStore.js` (the interface, memory is the authority, the cap, expiry, no `dataDir`) and `sessionSockets.js`; `auth.js` no longer described as signing session values.
- `server-routes.md`: `POST /api/logout` ends the presented session only; `POST /api/logout/all` (browser session, 403 for a device, clears the cookie); the three WebSockets register with their session and close `1008 'logged out'`; the tests that pin each.
- `security.md`: the login paths paragraph says a session is a random id held as a digest and that the cookie secret alone makes none; the sandbox paragraph's list of what a reader gets is corrected (`.env` no longer gives a session; `data/mcp-token.json` still gives a device token). Keep the spec's "What this does and does not protect" wording: stopped, not stopped, unchanged.
- `authentication.md` (operator guide): signing out ends this browser; "Sign out everywhere" in Settings → Passkeys; a terminal open in another browser closes when its session ends; sessions last 7 days from sign-in.
- `DEPLOY.md`: in "What it protects against" and the sandbox's limits, what a read of `.env` gives now (the key that opens sealed secrets and the Claude OAuth token, not a browser session) and that `data/mcp-token.json` is still a device token for its reader. Do not touch the `/proc` section's claims.
- `CLAUDE.md` and `AGENTS.md`, identically: `sessionStore.js` and `sessionSockets.js` in the Auth line of the architecture map; in Security notes, the `.env` bullet no longer implies the cookie secret is a login ("`.env` holds the password hash, the cookie secret (which signs the session cookie and derives the key for sealed secrets; it does not make a session by itself), …").

- [ ] **Step 3: Check the guides agree and nothing private went in**

Run: `diff <(sed -n '/^## Architecture map/,/^## Conventions/p' CLAUDE.md) <(sed -n '/^## Architecture map/,/^## Conventions/p' AGENTS.md) && npm test`
Expected: no diff output; the suite passes (several tests read these files).

Run: `git diff main --stat && git diff main | grep '^+' | grep -ciE '[0-9]{1,3}(\.[0-9]{1,3}){3}|@[a-z0-9-]+\.[a-z]{2,}'`
Expected: the count is 0, or every hit is `127.0.0.1`, an RFC1918 placeholder or `example.com`.

- [ ] **Step 4: Commit**

```bash
git add docs CLAUDE.md AGENTS.md
git commit -m "docs(auth): sessions are held by the server; what a read of .env no longer gives"
```

---

### After the tasks (not a task: the project's own gates)

- `npm test` and `npm run test:e2e` on the branch, results reported as they are (`e2e` has one known failure on main, `phone.spec` touch-drag).
- Live validation before merge, per `CLAUDE.md` Shipping: no job running, copy the changed `src/server` files and the worktree's `dist/` into the live checkout, restart, fetch a hashed asset, then the operator signs in again (every browser is signed out by design) and tries log-out, "Sign out everywhere" and a terminal in a second browser. Rollback is the old files plus `npm run build` from main; `auth-state.json` is still there for the old code.
- Merge, version bump and release only on the operator's word.

## Self-Review Notes

- Spec coverage: goals 1-4 → Tasks 2, 2-3, 3, 2 (attributes test); the store → 1; cookie and check → 2; logout → 2-3; sockets → 3; browser → 4; docs → 5; `auth-state.json` left in place → 2 (byte-identical test); no-`dataDir` → 1 and 2 step 5; tests listed in the spec are each named above.
- Review Focus lines 1-5 are tested in Task 1 (1, 3, 4, 5), Task 2 (3, 5) and Task 3 (2).
