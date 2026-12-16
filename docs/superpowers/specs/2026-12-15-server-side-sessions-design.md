# Server-side sessions

Date: 2026-12-15. Size: a project. One new store, the session check, three login paths, logout,
the three WebSockets, one Settings control, docs.

## Intent

Someone who can **read the server's files** but cannot run code (a file-read bug in a route, a
copied backup of the repo folder) can today sign in as the operator: `.env` holds
`TMUXIFIER_COOKIE_SECRET`, the session cookie is the value `ok.<issued-at>` signed with that
secret, and nothing is kept server-side. The secret alone makes a valid browser session: every
route, the Host Shell included.

After this change the secret is not a login. A session is a random id the server must also know,
and what the server keeps of it (a digest) is not a login either.

Why now: the server sandbox (v1.24.107) made "a read without code execution" the most likely
shape of a server bug, and the cookie secret is what makes such a read as bad as a full browser
session.

## What was read (2026-12-15)

- `auth.js`: `sessionValue()` is `ok.<seconds>`; `sessionValueValid` checks the age (7 days,
  `SESSION_TTL_SECONDS`) and a watermark. `cookieOptions`: `httpOnly`, `sameSite: 'lax'`,
  `signed: true`, `maxAge` 7 days. The cookie is set at login only; it is never renewed.
- `server.js`: three places set the cookie (passkey sign-in near line 574, `POST /api/login`
  near 852, the OIDC callback near 903). `isAuthed(req)` is **synchronous** and is called from
  `requireAuth`, `/api/logout` and the `/term`, `/voice-link` and `/live` upgrades.
- Logout (`POST /api/logout`): clears the caller's cookie without proof; a caller with a valid
  session advances the watermark (`data/auth-state.json`), which revokes **every** session, and
  closes every `/live` socket. A failed write of the watermark is swallowed, not logged. Open
  `/term` and `/voice-link` sockets are not closed: a terminal opened under a session outlives
  that session's logout until it disconnects.
- `deviceStore.js`: device tokens are 32 random bytes; only their SHA-256 digest is stored. The
  same reasoning (256 bits of entropy, a fast digest is right) applies to a session id.
- Tests: 36 files sign in through `POST /api/login`. Three places forge a cookie by hand
  (`server.test.js` near lines 1447, 1457 and 1467; `deviceRoutes.test.js:252`) and `auth.test.js`
  unit-tests `sessionValue`. `logout.test.js` forges nothing but reads `auth-state.json` and
  sleeps for the watermark's one-second granularity. `voiceRoutes.test.js` and
  `voiceManageRoutes.test.js` build a server with no `dataDir`, whose fallback is `'.'`.

## Goals

1. A request is a browser session only if its cookie carries an id whose digest the server holds
   and which has not expired or been revoked. The cookie secret alone makes nothing.
2. Signing out ends that browser's session. "Sign out everywhere" ends all of them.
3. A session that ends takes its open sockets with it (`/term`, `/voice-link`, `/live`).
4. Day to day the operator notices nothing: same 7-day sign-in, same cookie name and attributes.

## Non-goals

- **The MCP token** (`data/mcp-token.json`, plaintext). It was to move out of the repo folder in
  this project and is deferred: see "Deferred" below. Until then a read of that file is still a
  device token, with a device token's reach.
- A list of signed-in browsers in Settings, per-session revoke, or a sign-in that renews while
  in use. The store makes them possible; none is built here.
- Rotating or replacing `TMUXIFIER_COOKIE_SECRET`. It still signs the cookie and still derives
  the key that opens every sealed secret (`secretBox.js`).
- The fleet SSH key, the sealing key, `TMUXIFIER_CLAUDE_OAUTH_TOKEN`. All stay readable by the
  server, as now.
- Device tokens: unchanged in form, lifetime and reach. The Android app is untouched.

## Anti-goals

- Claiming more than a read of the cookie secret is stopped. A server that runs an attacker's
  code can write itself a session; nothing here changes that, and no doc may say otherwise.
- A lockout lever. An unauthenticated request must not be able to end anyone's session.
- A second place sessions can be valid from. No fallback to the old `ok.<issued-at>` value, not
  even for one release: accepting it at all keeps the secret a login.

## Constraints

- `isAuthed` stays synchronous: the store answers from memory.
- Factories with injected dependencies, real code in tests, `jsonFile.js` for the file (`0o600`,
  atomic, a corrupt file quarantined).
- Rollback is `npm run build` from main plus the old server files (`CLAUDE.md`, Shipping): the
  new code leaves on disk what the old code needs.

## Approaches

**A. A random id whose digest the server stores (chosen).** The cookie carries 32 random bytes;
`data/sessions.json` holds SHA-256 digests with their expiry. Reading the file gives digests,
which are not logins. One small store, a lookup in memory per request.

**B. Keep the stateless cookie, sign it with a key the server cannot read back.** There is no
such key: whatever signs must be readable by the process that signs, and a file read reaches it.
A key held by another process would work and is far more machinery than a list.

**C. Keep the stateless cookie, add a per-session entry to a deny list.** Revocation works, but a
forged cookie is by construction not on the list. It does not meet goal 1.

## Design

### The session store (`src/server/sessionStore.js`)

`createSessionStore({ dataDir, now, log })`, file `data/sessions.json`:

```json
{ "version": 1, "sessions": [ { "digest": "<64 hex>", "created": 1797368000000, "expires": 1797972800000, "via": "passkey" } ] }
```

- `create({ via })` → the token: 32 random bytes, base64url (43 characters). Stores its digest.
  `via` is `password`, `oidc` or `passkey`, for the log line and a later list; no email, no
  address, no user agent is stored.
- `find(token)` → the record or `null`, **synchronous**, from a `Map` keyed by hex digest. A
  token that is not exactly 43 base64url characters is `null` before any hashing. Expired
  records answer `null`. `alive(digest)` answers the same question for a digest the registry
  already holds.
- `revoke(token)` and `revokeAll()` → the digests removed, so the caller can close their sockets.
- Loaded once at construction (synchronously, as the watermark is today); expired records are
  dropped at load and on every `create`. At most 64 live sessions: the oldest goes first, and its
  sockets close like any revoked session's.
- Memory is the authority, the file is its copy. A failed write is logged and the session still
  works until the next restart. A corrupt or missing file is an empty list: everybody signs in
  again.
- With no `dataDir` the store is memory-only and writes nothing (the two voice route tests, and
  any embedding that passes none). `server.js` no longer falls back to `'.'` for it.

### The cookie and the check

- Name, attributes and lifetime unchanged (`tmuxifier_session`, signed, `httpOnly`,
  `sameSite: 'lax'`, 7 days). The value is the token. The signature is kept: it costs nothing,
  drops junk before a lookup, and a changed secret still signs everyone out as it does now.
- `sessionOf(req)` replaces the body of `isAuthed`: unsign, then `store.find`. It returns the
  record's digest or `null`; `isAuthed(req)` is `sessionOf(req) !== null`. Both cookie paths
  (the decorated `req.cookies` and the hand-parsed header) go through it.
- The three login paths call one helper that creates the session and sets the cookie.
- `sessionValue`, `sessionValueValid` and `CLOCK_SKEW_SECONDS` go, and the server stops reading
  and writing the watermark. **`data/auth-state.json` is left where it is**: after a rollback the
  old code finds its watermark as it left it, so a cookie a logout had revoked before the upgrade
  stays revoked. A later release removes the file.

### Logout

- `POST /api/logout` clears the caller's cookie, as now with no proof needed, and revokes **that
  cookie's session** if it is one. It can end nobody else's, so it is no lever.
- `POST /api/logout/all` needs a valid browser session (`requireAuth`; not in
  `DEVICE_ALLOWED_ROUTES`) and the same Origin rule as every other state-changing route. It
  revokes every session and clears the caller's cookie.
- Device tokens are untouched by both, as they are by today's watermark.

### Sockets end with their session

A small registry in `server.js` maps a session digest to the sockets accepted under it. `/term`,
`/voice-link` and `/live` add themselves after their auth check and remove themselves on close.
Revoking a session closes its sockets with `1008 'logged out'`; an expired session's sockets are
closed by the next sweep of the registry (one timer, unref'd, every minute, running only while
sockets are registered). Closing a `/term` socket is what a closed tab does: the tmux session on
the box is untouched and the viewer's grace window applies. `liveHub.closeAll` on logout is
replaced by this, since `/live` clients are now closed by session.

A tab whose session was ended elsewhere reaches the sign-in page as it does today, when its next
poll answers 401 (`http.ts`); the socket's close needs no handling of its own.

### The browser

- The header's log-out button is unchanged and now ends only this browser's session.
- Settings → Passkeys gains one row: **Sign out everywhere**, an armed button (`arming.ts`, the
  same two-step press as other destructive controls), with the line "Ends every browser session,
  this one included. Devices and the MCP server stay signed in." It is drawn whether or not the
  passkey list loaded (that section shows only an error and Retry when it did not). On success
  the client tears down as the header button does. The fetch goes through `http.ts`.

## What this does and does not protect (the wording the docs must keep)

- **Stopped:** making a browser session from the cookie secret, or from anything else a read of
  the repo folder gives. The session file holds digests.
- **Not stopped:** code running in the server. It can add a session to the list.
- **Unchanged:** `data/mcp-token.json` is still a device token for whoever reads it (Fleet
  commands, SSH keys onto boxes, provisioning, lifecycle jobs). The fleet SSH key, the key that
  opens sealed secrets and the Claude OAuth token are still readable by the server. A cookie
  stolen from a browser still works until that session is signed out or expires.

## Upgrading (what the release notes will say)

- Every browser is signed out once and signs in again. Phones and the MCP server are not.
- Logging out now ends only the browser you are in; "Sign out everywhere" is in Settings →
  Passkeys. A terminal left open in another browser closes when its session ends.
- `data/sessions.json` appears. `data/auth-state.json` is no longer used and is left in place.
- No box setup to rerun, no unit to reinstall, no helper change, no app release.

## Tests (written first)

- `sessionStore`: create/find/revoke/revokeAll, expiry, the 64 cap, load drops expired, survives
  a restart from the file, corrupt file is empty, a failed write keeps the session in memory,
  malformed tokens are `null`, no `dataDir` writes nothing.
- The headline: a cookie `ok.<now>` **correctly signed with the server's secret** is refused on a
  route and on each of the three WebSockets; so is a correctly signed random token the store
  never issued.
- Each login path (password, OIDC, passkey) yields a session that works, survives a rebuild of
  the server on the same data dir, and stops at 7 days.
- Logout ends the caller's session and not another's; an unauthenticated logout ends nothing;
  `/api/logout/all` ends all, refuses a device token and a request with no session.
- Sockets: a `/term`, `/voice-link` and `/live` socket closes `1008` when its session is revoked
  and stays open when another session is.
- `auth-state.json` present before the first boot is byte-identical after it.
- The hand-forged cookies in `server.test.js` and `deviceRoutes.test.js` and the `sessionValue`
  tests in `auth.test.js` are rewritten against the store; `logout.test.js` loses its sleeps and
  its reads of the watermark. The e2e suites sign in through `/api/login` and share one cookie
  jar, and need no change.

## Docs in the same change

`docs/architecture/security.md` (login paths, the limits above), `server-core.md` (the store),
`server-routes.md` (logout, the socket rule), `data-files.md` (`sessions.json` in,
`auth-state.json` marked unused), `docs/authentication.md`, `docs/DEPLOY.md` (the sandbox's
limits: what a read of `.env` no longer gives, and what `data/mcp-token.json` still gives),
`CLAUDE.md` and `AGENTS.md` (the store in the architecture map).

## Deferred: the MCP token, and why

The first draft moved the token to `~/.config/tmuxifier/`, on the reading that `ProtectHome=tmpfs`
hides the service user's home from the server. Measured on the live host, from outside the unit:

- the server and a process outside the sandbox share a user namespace and a PID namespace and
  differ only in mount namespace; both run as the service user with no capabilities;
  `PrivateUsers=no`; the unit's `/proc` is mounted `hidepid=invisible`, which hides other users'
  processes only; AppArmor is unconfined;
- from outside, `/proc/<server pid>/root/` opens and shows the server's own view of the home
  (the four binds, nothing else).

Then measured from inside, by the operator as root on 2026-12-16: a process entered into the
unit's mount namespace (`nsenter -t <server pid> -m`) and dropped to the service user with no
capabilities and `no-new-privs` listed `/proc/<pid>/root/home/<user>` of the Host Shell's tmux
server and got the real home, 39 entries, the same count as from outside the sandbox. The same
listing against the user manager fails for every process of that user, inside or out: it holds a
capability (`CAP_WAKE_ALARM`) the caller lacks, so the kernel refuses. Any ordinary process of the
service user outside the sandbox is a way in; the unit's seccomp filter was not part of the test
and does not filter opening a path. A file was then created in the real home the same way. The
commands and answers are in `2026-12-16-sandbox-proc-route-facts.md`, and v1.24.136 corrected
the deploy guide.

So a file in the home is out of reach of a copied backup and of a read confined to the repo
folder, and within reach of a read that can name any path. Where the token should live then
depends on how that route is closed (a user or PID namespace for the unit, or a credential kept by
another user), which is the same question the fleet SSH key raises. The two are taken together in
the next project, measured first.

Settled for when it is taken up: the token file is named per install (from the repo's real path),
so two checkouts under one account never share one; when an old and a new file both exist the
later `enrolledAt` wins and the old file is removed; `src/mcp/` and `scripts/mcp-enroll.js` are
held out of a live-validation copy, because a rollback would leave the old MCP server without its
file.

## Left to the builder

- Whether the store's writes are synchronous (login and logout are rare; simplest) or chained.
- The registry's exact shape and where the sweep timer lives.
- The pure/DOM split of the Settings row, following `settingsPasskeys.ts`.

## Calls made here that the operator did not state

1. Logout ends this browser only, with "Sign out everywhere" in Settings → Passkeys.
2. A session's open terminals close when it ends (today they outlive a logout).
3. The MCP token is deferred to the next project (the operator had leaned to doing both).
4. The cookie keeps its signature.
5. No fallback to old cookies, 7-day fixed lifetime kept, 64 sessions at most, nothing about the
   browser stored with a session.
6. `auth-state.json` is left in place for rollback.
