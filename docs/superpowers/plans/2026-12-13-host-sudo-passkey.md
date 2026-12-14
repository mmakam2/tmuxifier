# Passkey approval for `sudo` in the Host Shell — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** In the Host Shell, `sudo` succeeds after one passkey approval in an open Tmuxifier tab, verified by a root-owned helper, and falls back to the password prompt on every failure.

**Architecture:** A `pam_exec` line runs a root-owned, self-contained Node helper. The helper makes a nonce, sends it over a unix socket to a new server module that only relays, a focused browser tab signs it with a passkey, and the helper verifies the signature against root-owned keys. Nothing the server does decides an approval.

**Tech Stack:** Node (built-ins only in the helper), Fastify routes, TypeScript + the existing modal pattern, Vitest with the real-crypto fixture authenticator, Playwright with a CDP virtual authenticator.

**Spec:** `docs/superpowers/specs/2026-12-13-host-sudo-passkey-design.md` — read it first; this plan argues from it (its Measured facts are cited as M1–M11).

## Global Constraints

- Work in a git worktree. Never run `npm run build` in the main checkout (it blanks the live app).
- TDD, real code, no mocks: real unix sockets, real crypto, the real helper process.
- The helper (`deploy/tmuxifier-sudo-helper.mjs`) imports only `node:` built-ins, nothing from the checkout, and stays one file.
- The helper never prints, logs to the terminal or echoes anything it was sent. Any failure is exit code 1. Only a verified approval is exit code 0.
- The server never verifies an assertion and never touches `passkeyStore` for one.
- `/live` keeps its vocabulary: the only message is `{"box":"<id>"}`.
- The three routes are browser-session only: not in `DEVICE_ALLOWED_ROUTES`, not in the MCP `ROUTES` table.
- Text from the host (`command`, `tty`) is rendered with `textContent` only. Every web fetch goes through `http.ts`.
- Fixed values: helper deadline 60 s; socket connect timeout 2 s; claim window 3 s; cooling 30 s after a claimed denial or expiry, 5 min after three in a row, streak reset by a relayed answer or 10 quiet minutes; nonce 32 random bytes; request line ≤ 4096 bytes; answer line ≤ 16384 bytes; `command` ≤ 256 chars, `tty` ≤ 64 chars.
- Committed files carry no real hostnames, domains, IPs or emails (`example.com`, RFC1918 placeholders).
- Each commit updates the `docs/architecture/` entry of the module or route it changes.
- Conventional-commit messages. Commit only inside the worktree branch; do not push, merge, tag or release.

## Review Focus

1. **The server goes away while the helper waits** (restart, crash, stale socket file with no listener): `sudo` must reach the password prompt at once, not after 60 s. → Task 2 tests `peer closes without an answer` and `nothing listens on the socket`.
2. **The operator cancels the system passkey sheet, or the browser has none of the listed keys**: the prompt must come back usable with one line of explanation, not strand or auto-deny. → Task 6 test `a cancelled passkey returns the prompt to ready`.
3. **Two tabs answer the same request** (a laptop and a phone, both focused): the first wins, the second is told it is gone and closes quietly. → Task 5 test `a second answer is 409`, Task 6 test `a 409 closes without an error`.
4. **A hostile or enormous command line** (100 KB of arguments, newlines, escape sequences, bidi controls): capped and stripped by the helper, capped again by the server, never able to break the one-line protocol. → Task 2 test `cleanContext`, Task 4 test `an oversize request line is dropped`.
5. **A passkey that is not ES256** (Ed25519 or RS256, which `webauthn.js` accepts at login): it must enroll and verify, not be silently skipped. → Task 3 test `enrolls an Ed25519 key that then verifies`.

## File Structure

| File | Responsibility |
|---|---|
| `deploy/tmuxifier-sudo-helper.mjs` (new) | The root-run helper: `auth` and `enroll` modes, verification, CBOR→JWK at enrolment. One file, `node:` only. |
| `deploy/tmuxifier-sudo-helper.versions.json` (new) | `{ "<HELPER_VERSION>": "<sha256 of the helper>" }`, the source of the checksum in release notes. |
| `src/server/hostSudo.js` (new) | Factory: the socket listener, the one pending request, the claim window, the limiter. Relays only. |
| `src/server/server.js` | Three routes under `/api/host-sudo`. |
| `src/server/config.js`, `.env.example` | The `hostSudoApproval` knob. |
| `src/server/index.js` | Builds the module, wires `liveHub`, closes it on shutdown. |
| `src/web/hostSudo.ts` (new) | Pure half: types, `canClaim`, request options, the prompt's state machine, the fetch layer. |
| `src/web/hostSudoPrompt.ts` (new) | DOM half: the modal. |
| `src/web/main.ts`, stylesheet | Wiring on `__local__` nudges and on focus; `hsp-*` styles. |
| `test/hostSudoHelperVerify.test.js`, `…Process.test.js`, `…Enroll.test.js`, `test/hostSudo.test.js`, `test/hostSudoRoutes.test.js`, `test/hostSudoWeb.test.js`, `test/e2e/hostSudo.spec.ts` (new) | One test file per unit above. |
| `docs/DEPLOY.md`, `docs/architecture/*.md`, `docs/configuration.md`, `docs/authentication.md`, `CLAUDE.md`, `AGENTS.md` | As the spec's "Docs that change with it". |
| `docs/superpowers/specs/2026-12-13-host-sudo-passkey-build-notes.md` (new) | The rehearsal's measurements (Task 8). |

**The wire protocol** (pinned here because Tasks 2 and 4 implement its two ends). One JSON object and `\n` each way, UTF-8.

```
helper → server   {"v":1,"nonce":"<b64url, 32 bytes>","rpId":"<host>","credentialIds":["<b64url>",…],"command":"<≤256>","tty":"<≤64>"}
server → helper   {"v":1,"status":"none"}
                  {"v":1,"status":"denied"}
                  {"v":1,"status":"version"}
                  {"v":1,"status":"answer","id":"<credential id b64url>","clientDataJSON":"<b64url>","authenticatorData":"<b64url>","signature":"<b64url>"}
```

**The helper's configuration** (`/etc/tmuxifier-sudo/config.json` on a host; any path in tests):

```json
{ "version": 1, "serviceUser": "tmuxifier", "socketPath": "/opt/tmuxifier/data/host-sudo.sock",
  "rpId": "tmuxifier.example.com", "stateDir": "/var/lib/tmuxifier-sudo",
  "credentials": [ { "id": "<b64url>", "label": "laptop", "alg": -7, "jwk": { "kty": "EC", "crv": "P-256", "x": "…", "y": "…" } } ] }
```

**Installed paths** (documented in Task 9): helper `/usr/local/lib/tmuxifier-sudo/tmuxifier-sudo-helper.mjs`; config above; state `/var/lib/tmuxifier-sudo/`; PAM line
`auth sufficient pam_exec.so quiet seteuid stdout /usr/bin/node /usr/local/lib/tmuxifier-sudo/tmuxifier-sudo-helper.mjs auth --config /etc/tmuxifier-sudo/config.json`.

---

### Task 1: Helper — verification core

**Files:**
- Create: `deploy/tmuxifier-sudo-helper.mjs`
- Test: `test/hostSudoHelperVerify.test.js`

**Interfaces:**
- Produces (all named exports of the helper file):
  - `PROTOCOL_VERSION = 1`, `HELPER_VERSION = 1`
  - `originOk(origin: string, rpId: string): boolean` — exactly `makeOriginCheck`'s rule in `src/server/webauthn.js:158`: hostname equals `rpId` (case-insensitive), scheme `https`, or `http` only when the hostname is `localhost`; port ignored.
  - `verifyApproval({ answer, nonce: Buffer, config, storedSignCount: number }): { credential, signCount: number }` — throws `Error` with a short fixed message on any failure. `answer` is the parsed `status:"answer"` object.
- The file ends with a CLI guard that later tasks fill; importing it from a test runs nothing. **The guard must fail closed**, because under `auth sufficient pam_exec.so` exit code 0 is an approval: it treats the file as the main script when the real path of `import.meta.url` equals the real path of `process.argv[1]` (a plain URL comparison is false through a symlinked path, and the script would then run nothing and exit 0), **or** when `process.argv[2]` is `auth` or `enroll`; and the first statement of the CLI branch is `process.exitCode = 1`, set to 0 only after a verified approval has been recorded (or, for `enroll`, a written config). A process test launches the helper through a symlinked directory and through a symlinked file and expects exit 1.

- [ ] **Step 1: Write the failing tests.** Use `makeAuthenticator`, `makeAssertion`, `FLAG_UP`, `FLAG_UV` from `test/helpers/webauthnFixtures.js`; build `config` with the authenticator's public key exported as JWK.

```js
const RP = 'tmuxifier.example.com', ORIGIN = 'https://tmuxifier.example.com';
const answerOf = (a) => ({ v: 1, status: 'answer', id: a.id, ...a.response });
test('accepts a good assertion and returns the new sign count', () => {
  const r = verifyApproval({ answer: answerOf(makeAssertion({ authenticator, challenge: nonce, origin: ORIGIN, rpId: RP, signCount: 5 })), nonce, config, storedSignCount: 4 });
  expect(r.signCount).toBe(5); expect(r.credential.label).toBe('laptop');
});
test.each([
  ['another nonce',            { challenge: randomBytes(32) }],
  ['another origin',           { origin: 'https://evil.example.com' }],
  ['http on a real hostname',  { origin: 'http://tmuxifier.example.com' }],
  ['another relying party',    { rpId: 'evil.example.com' }],
  ['no user presence',         { flags: FLAG_UV }],
  ['no user verification',     { flags: FLAG_UP }],
  ['a bad signature',          { tamper: 'signature' }],
  ['webauthn.create',          { type: 'webauthn.create' }],
  ['a count that did not rise',{ signCount: 4 }],
])('refuses %s', (_n, over) => {
  expect(() => verifyApproval({ answer: answerOf(makeAssertion({ authenticator, challenge: nonce, origin: ORIGIN, rpId: RP, signCount: 5, ...over })), nonce, config, storedSignCount: 4 })).toThrow();
});
test('refuses a credential that is not enrolled', …);        // answer.id of a second authenticator
test('refuses malformed and oversize fields', …);            // non-string, non-base64url, clientDataJSON > 4096 chars, authenticatorData shorter than 37 bytes or longer than 1024
test('a stored and reported count of 0 passes (synced passkeys)', …);
test('originOk allows http only for localhost', () => {
  expect(originOk('http://localhost:7438', 'localhost')).toBe(true);
  expect(originOk('http://tmuxifier.example.com', 'tmuxifier.example.com')).toBe(false);
  expect(originOk('https://TMUXIFIER.example.com:8443', 'tmuxifier.example.com')).toBe(true);
});
```

- [ ] **Step 2: Run** `npx vitest run test/hostSudoHelperVerify.test.js` — FAIL (module missing).
- [ ] **Step 3: Implement** `originOk` and `verifyApproval`. Order of checks: field shapes and caps → credential lookup by `answer.id` → `clientDataJSON` (`JSON.parse`, object, `type === 'webauthn.get'`, `challenge === nonce.toString('base64url')`, `originOk`) → authenticator data (37 to 1024 bytes, as the login verifier accepts; `sha256(rpId)` at 0–31, flags at 32 with `0x01` and `0x04` set, count at 33; any bytes after 37 are covered by the signature and otherwise ignored) → `crypto.verify(alg === -8 ? null : 'sha256', authData ‖ sha256(clientDataJSON), createPublicKey({ key: jwk, format: 'jwk' }), signature)` → the sign-count rule of `verifyAssertion` (`webauthn.js:314`): refuse when either count is above 0 and the new one is not greater. Error messages are fixed strings; never include received text.
- [ ] **Step 4: Run** the same command — PASS. Run `npm run typecheck` — PASS.
- [ ] **Step 5: Commit** `feat(host-sudo): helper verifies a passkey approval against root-owned keys`.

### Task 2: Helper — the `auth` run

**Files:**
- Modify: `deploy/tmuxifier-sudo-helper.mjs`
- Test: `test/hostSudoHelperProcess.test.js`

**Interfaces:**
- Consumes: `verifyApproval`, `PROTOCOL_VERSION` (Task 1); the wire protocol and configuration above.
- Produces:
  - `cleanContext(text: string, max: number): string` — drops C0/C1 controls, DEL and the Unicode bidi and line/paragraph separators (U+2028, U+2029, U+202A–202E, U+2066–2069), then, if the result is longer than `max` characters, cuts it to `max - 1` and appends `…`, so a command line that was cut never reads as complete.
  - `loadConfig(configPath: string, { euid: number }): object` — throws unless the file, its directory and the helper's own file are owned by `euid` and not writable by group or others (`mode & 0o022 === 0`), and the JSON has `version: 1` and every field above with the right type.
  - CLI: `node tmuxifier-sudo-helper.mjs auth --config <path>` → exit 0 or 1.

- [ ] **Step 1: Write the failing tests.** Each spawns the real helper (`process.execPath`, `stdio: ['pipe','pipe','ignore']`, and **`child.stdin.end()` at once**) with `env` exactly the five `PAM_*` variables (M8) and a config in a `0700` temp dir. That is how `pam_exec` runs it (M9): stdin is a pipe whose write end is already closed, so the helper reads EOF on stdin immediately and must not treat that as anything. A `peer(handler)` helper listens on the config's socket path and hands each request object to `handler(req, reply)`. The signer is the fixture authenticator; `serviceUser` is the current user's name. Every test gets a fresh config and state dir: the once-per-`sudo` mark is keyed by the parent, and here every run's parent is the test runner.

```js
test('approves: exit 0, one request, the approval logged', async () => {
  const p = peer((req, reply) => reply(answerFor(req)));         // signs req.nonce for req.rpId
  const r = await runHelper();                                    // { code, stdout }
  expect(r.code).toBe(0);
  expect(p.requests[0]).toMatchObject({ v: 1, rpId: 'localhost', credentialIds: [authenticator.id] });
  expect(Buffer.from(p.requests[0].nonce, 'base64url')).toHaveLength(32);
  expect(fs.readFileSync(path.join(stateDir, 'approvals.log'), 'utf8')).toContain('laptop');
});
test.each([['none'], ['denied'], ['version']])('status %s is exit 1', …);
test('a bad signature is exit 1', …);
test('PAM_USER right but PAM_RUSER wrong: exit 1 and no connection', …);   // p.requests is empty
test('PAM_TYPE other than auth: exit 1 and no connection', …);
test('asks once per parent: the second run under the same parent connects to nothing', …); // first peer answers "denied"
test('peer closes without an answer: exit 1 within 1 s', …);
test('nothing listens on the socket (stale file, and no file): exit 1 within 3 s', …);
test('a silent peer: exit 1 at the deadline', …);                // run with TMUXIFIER_SUDO_TEST_DEADLINE_MS… see Step 3
test('a peer that sends garbage, or more than 16384 bytes with no newline: exit 1', …);
test('stdin at EOF from the start does not end the run', …);     // the default spawn shape above, peer answers after 1.5 s: exit 0
test('exits when its parent goes away (its sudo died)', …);       // spawn it through a small intermediate node process that then exits; the peer sees the socket close within 1.5 s
test('an immediate none prints nothing; a reply after 1 s prints the waiting line', …);
test('a request that would exceed 4096 bytes is not sent: exit 1', …);   // a config with 16 very long credential ids
test('a config writable by group, or a config dir writable by others: exit 1 and no connection', …);
test('corrupt config JSON: exit 1', …);
test('the waiting line is the only thing on stdout', async () => { expect((await runHelper()).stdout).toBe('waiting for approval in Tmuxifier\n'); });   // peer replies after 1 s
test('cleanContext', () => {
  expect(cleanContext('sudo\n -i\x1b[2J‮', 256)).toBe('sudo -i[2J');
  expect(cleanContext('x'.repeat(100000), 256)).toHaveLength(256);
  expect(cleanContext('x'.repeat(100000), 256).endsWith('…')).toBe(true);
  expect(cleanContext('x'.repeat(256), 256)).toBe('x'.repeat(256));
});
```

- [ ] **Step 2: Run** `npx vitest run test/hostSudoHelperProcess.test.js` — FAIL.
- [ ] **Step 3: Implement** the `auth` run, in the spec's order ("The helper", steps 1–9):
  - When `process.geteuid() === 0`: `setgroups([0])`, `setgid(0)` (M7). Always: `umask(0o077)`, `chdir('/')`.
  - `loadConfig(path, { euid: process.geteuid() })`. Using the helper's own euid as the required owner is what lets the same rule mean "root-owned" under PAM and "mine" in tests, with no test switch.
  - Caller check: `PAM_TYPE === 'auth'` and `PAM_USER === PAM_RUSER === config.serviceUser`.
  - Once per `sudo`: the mark is the file `<stateDir>/asked/<ppid>-<starttime>`, `starttime` being field 22 of `/proc/<ppid>/stat` (parse after the last `)`). Present → exit 1. Written whenever a run ends without approval. Marks older than 10 minutes are removed at the start of each run. (Task 8 confirms the parent pid is stable across retries; if it is not, that task changes the key.)
  - Display context: `command` = `/proc/<ppid>/cmdline` with NULs as spaces through `cleanContext(…, 256)`; `tty` = `cleanContext(PAM_TTY, 64)`.
  - Print `waiting for approval in Tmuxifier` to stdout only if no answer has arrived 400 ms after the request was written, so a `none` that comes back at once (no browser open) goes straight to the password prompt with no extra line.
  - If the serialized request line would exceed 4096 bytes, exit 1 without connecting.
  - **Connect as the service user, not as root.** The socket path lies in a directory the service user owns, so it can be a symlink to any socket on the host. When `process.geteuid() === 0`, the helper remembers the gid and supplementary groups it was started with (the caller's, M7) before it sets its own to root's, and around the `net.connect` call (Node issues the `connect()` for a path synchronously) it does `setgroups(callerGroups)`, `setegid(callerGid)`, `seteuid(config.serviceUser)`, then restores `seteuid(0)`, `setegid(0)`, `setgroups([0])` at once; a failed restore ends the run with exit 1. The kernel then checks the socket's permissions as the service user. Not testable without root: Task 8 measures it.
  - One read loop with a 16384-byte cap; deadline 60 s; connect timeout 2 s. The deadline is a module constant, overridable only by the unexported-to-PAM argv flag `--deadline-ms <n>` that the tests pass (the PAM line never carries it, and argv comes from a root-owned file).
  - Parent gone: a 500 ms check that `process.ppid` is still the pid read at start; a change ends the run with exit 1. **Never use stdin for this**: under `pam_exec` stdin is at EOF from the first read (M9).
  - On success write the new sign count to `<stateDir>/counters.json` (atomic rename), append one line to `<stateDir>/approvals.log` (ISO time, credential label, tty, command), exit 0.
- [ ] **Step 4: Run** the test file — PASS.
- [ ] **Step 5: Commit** `feat(host-sudo): helper's auth run over the approval socket`.

### Task 3: Helper — `enroll`, and the version pin

**Files:**
- Modify: `deploy/tmuxifier-sudo-helper.mjs`
- Create: `deploy/tmuxifier-sudo-helper.versions.json`
- Test: `test/hostSudoHelperEnroll.test.js`

**Interfaces:**
- Consumes: `data/passkeys.json` as `passkeyStore.js` writes it: `{ rpId, credentials: [{ id, label, publicKey: <COSE, base64url>, alg, created, … }] }`.
- Produces: CLI `enroll --passkeys <file> --service-user <name> --socket <path> --config <path> [--state-dir <dir>] (--all | --pick <n,n>)`; with neither flag and a terminal on stdin it lists and asks. With `--all` or `--pick` and a terminal on stdin it prints the lines it is about to write, from the same read of the file, and asks `Write these N passkeys? [y/N]`; only `y` or `yes` writes. With no terminal on stdin (a script, a test) the flags write without asking. Exit 0 on a written config. `coseToJwk(bytes: Buffer): { alg: number, jwk: object }` exported for the test.

- [ ] **Step 1: Write the failing tests.**

```js
test('--all writes a config the auth run accepts', …);          // enroll, then Task 2's approve flow: exit 0
test('lists date added, fingerprint and label, one line per passkey', …);   // stdout matches /^ 1\. \d{4}-\d{2}-\d{2}  SHA256:[A-Za-z0-9+/]{43}  "laptop"$/m — the label is last and quoted: it is text from a file the service user writes, and must not be able to sit where the fingerprint is read
test('a label that imitates a fingerprint or ends in wide blanks cannot move the real date and fingerprint', …);
test('--all and --pick on a terminal ask before writing; anything but y or yes writes nothing', …);
test('--pick 2 keeps only the second', …);
test('enrolls an Ed25519 key that then verifies', …);           // COSE OKP map {1:1, 3:-8, -1:6, -2:x}; sign with node:crypto ed25519; verifyApproval accepts
test('enrolls an RS256 key', …);                                 // COSE RSA map {1:3, 3:-257, -1:n, -2:e}
test('enrolling again replaces the list', …);
test('refuses a passkeys file with no rpId or no credentials, and writes nothing', …);
test('refuses a selection of more than 16 passkeys (the relay accepts at most 16 ids), and writes nothing', …);
test('the written config and state dir are 0644 / 0700 and owned by the caller', …);
test('the helper file matches the checksum recorded for its HELPER_VERSION', () => {
  const sha = createHash('sha256').update(fs.readFileSync('deploy/tmuxifier-sudo-helper.mjs')).digest('hex');
  expect(versions[String(HELPER_VERSION)], 'the helper changed: bump HELPER_VERSION and add its sha256 to deploy/tmuxifier-sudo-helper.versions.json; never edit an older entry').toBe(sha);
});
```

- [ ] **Step 2: Run** `npx vitest run test/hostSudoHelperEnroll.test.js` — FAIL.
- [ ] **Step 3: Implement** `enroll`. `coseToJwk` carries its own minimal CBOR reader (unsigned and negative ints, byte and text strings, maps; depth cap 8; anything else throws), covering EC2 P-256 (`alg -7`), OKP Ed25519 (`-8`) and RSA (`-257`). Fingerprint: `SHA256:` + base64 (no padding) of the sha256 of the key's SPKI DER. The config is written by atomic rename; the state dir is created `0700`. Nothing here runs in the `auth` path.
- [ ] **Step 4:** Record the helper's sha256 under `"1"` in the versions file **as the last edit of this task**, then run the test file — PASS. (Any later edit to the helper in Tasks 7–8 updates this entry again while `HELPER_VERSION` is still unreleased; after the first release an edit bumps the version instead.)
- [ ] **Step 5: Commit** `feat(host-sudo): helper enrolment from the passkey store, and a pinned helper checksum`.

### Task 4: Server module `hostSudo.js`

**Files:**
- Create: `src/server/hostSudo.js`
- Modify: `docs/architecture/server-core.md`, `docs/architecture/data-files.md`
- Test: `test/hostSudo.test.js`

**Interfaces:**
- Produces:

```js
export function createHostSudo({ socketPath, liveClients, publish, now = () => Date.now(),
  setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout, log = (m) => console.error(m),
  claimMs = 3000, deadlineMs = 60000, coolMs = 30000, longCoolMs = 300000, streak = 3, quietMs = 600000 })
// → { listen(): Promise<void>, close(): Promise<void>,
//     pending(): null | { id, challenge, rpId, credentialIds, command, tty, expiresInMs },
//     claim(id): boolean, answer(id, { credentialId, clientDataJSON, authenticatorData, signature }): boolean, deny(id): boolean }
```
  `liveClients: () => number` is `liveHub.size`; `publish: () => void` nudges `__local__`. `claim`/`answer`/`deny` return `false` when `id` is not the pending request.

- [ ] **Step 1: Write the failing tests** (real socket in a temp dir, injected `now` and timers; `ask(obj)` connects, writes one line and resolves with the parsed answer line or `'closed'`).

```js
test('nobody connected to /live: answered none at once, nothing published', …);
test('published, unclaimed for 3 s: answered none', …);
test('claimed then answered: the helper gets the answer verbatim and pending() is null', …);
test('claimed then denied: the helper gets denied', …);
test('pending() carries challenge = the nonce, the ids, command, tty and a falling expiresInMs', …);
test('a second request while one is pending is answered none', …);
test('the helper hangs up: pending() becomes null and a late answer() is false', …);
test('its own deadline: a claimed request is ended with none after 60 s', …);
test('cooling: after a claimed denial, a request within 30 s is none without a publish', …);
test('a hang-up after a claim cools like an expiry; a hang-up before any claim does not', …);
test('three claimed denials or expiries in a row cool for 5 min; a relayed answer or 10 quiet minutes resets', …);
test('unclaimed requests never start a cooling period', …);
test('a request with another v is answered {"status":"version"} and logs one line', …);
test('an oversize request line (> 4096 bytes) is dropped: socket closed, nothing pending', …);
test('command and tty are capped to 256 / 64 and stripped of control characters again', …);
test('malformed requests (bad JSON, nonce not 32 bytes, rpId not a string, > 16 credential ids) close the socket', …);
test('answer() refuses fields that are not base64url or exceed 4096 chars, and the request stays pending', …);
test('the socket is 0600, a stale socket file is replaced, close() removes only the file it bound', …);
```

- [ ] **Step 2: Run** `npx vitest run test/hostSudo.test.js` — FAIL.
- [ ] **Step 3: Implement.** Socket handling follows `agentMailListener.js` `listen()`/`close()` (lines 498–540): path-length check, unlink a stale non-directory, `chmod 0600`, remember `dev`/`ino`, unlink on close only when they still match. State is `idle | pending`. The request id is 16 random bytes, base64url. Decided here, as a tightening of the spec: a claimed request that ends with the asker hanging up counts toward cooling exactly like a denial or an expiry, because otherwise a process could connect, flash a prompt, hang up and repeat without ever cooling. The module's header comment states: it relays and never verifies; nothing here is part of the argument that an approval is genuine; the limiter is its one protection, against a flood, and only while the server is intact; the socket is reachable by anything running as the service user, so `command` and `tty` are forgeable.
- [ ] **Step 4: Run** the test file — PASS.
- [ ] **Step 5:** Add the module's entry to `docs/architecture/server-core.md` and the socket's row to `data-files.md` (`data/host-sudo.sock`, no secret, created at runtime).
- [ ] **Step 6: Commit** `feat(host-sudo): approval relay over a unix socket, with the prompt limiter`.

### Task 5: The knob, the routes, the wiring

**Files:**
- Modify: `src/server/config.js` (defaults near `:41`, env map near `:226`, normalisation near `:301`), `.env.example`, `src/server/server.js` (signature at `:186`, routes beside the passkey block at `:253`), `src/server/index.js` (near `:590` and the shutdown list at `:729`), `docs/configuration.md`, `docs/architecture/server-routes.md`
- Test: `test/config.test.js`, `test/hostSudoRoutes.test.js`

**Interfaces:**
- Consumes: `createHostSudo` (Task 4), `liveHub.size`/`liveHub.publish`, `LOCAL_BOX_ID`.
- Produces:
  - `config.hostSudoApproval: boolean`, default `false`; env `TMUXIFIER_HOST_SUDO_APPROVAL` (`on|true|1|yes`, case-insensitive, is true; anything else false); `config.json` key `hostSudoApproval`.
  - `buildServer({ …, hostSudo = null })`.
  - `GET /api/host-sudo` → `200 { pending: null | {…} }`; `404` when `hostSudo` is null.
  - `POST /api/host-sudo/claim` `{ id }` → `200 { ok: true }` | `409 { error: 'gone' }`.
  - `POST /api/host-sudo/answer` `{ id, deny: true }` or `{ id, credentialId, response: { clientDataJSON, authenticatorData, signature } }` → `200 { ok: true }` | `409 { error: 'gone' }` | `400`.
  - All three: `preHandler: requireAuth`, then `if (req.deviceId) return reply.code(403).send({ error: 'browser session required' })` (the existing pattern at `server.js:368`).

- [ ] **Step 1: Write the failing tests.**

```js
// test/config.test.js
test('hostSudoApproval is off by default and on only for on/true/1/yes', …);
// test/hostSudoRoutes.test.js — buildServer with a real createHostSudo on a temp socket
test('404 on all three routes when the feature is not built', …);
test('GET returns { pending: null } when idle and the request when one is pending', …);
test('claim then answer relays to the helper and returns 200', …);
test('deny relays denied', …);
test('a second answer is 409', …);
test('an unknown id is 409 on claim and on answer', …);
test('a device token gets 403 on all three', …);
test('unauthenticated gets 401 on all three', …);
test('the three routes are absent from DEVICE_ALLOWED_ROUTES and from src/mcp/apiClient.js ROUTES', …);
test('a POST from an untrusted Origin is refused 403', …);
```

- [ ] **Step 2: Run** `npx vitest run test/config.test.js test/hostSudoRoutes.test.js` — FAIL.
- [ ] **Step 3: Implement.** In `index.js`: build `hostSudo` only when `config.hostSudoApproval && config.rpId`, with `socketPath: path.join(config.dataDir, 'host-sudo.sock')`, `liveClients: () => liveHub.size()`, `publish: () => liveHub.publish(LOCAL_BOX_ID)`; `await hostSudo.listen()` inside a try that logs one line and leaves the feature off on failure (the server still starts); add `hostSudo?.close()` to the shutdown list. When the knob is on but `config.rpId` is null, log one line saying passkeys need a domain name.
- [ ] **Step 4: Run** the two files, then `npm test` — PASS.
- [ ] **Step 5:** `.env.example` gains `#TMUXIFIER_HOST_SUDO_APPROVAL=off` with a two-line comment pointing at the DEPLOY section; `docs/configuration.md` gains its row; `server-routes.md` gains the route group with its gates and status codes.
- [ ] **Step 6: Commit** `feat(host-sudo): the approval routes and the off-by-default knob`.

### Task 6: The browser prompt

**Files:**
- Create: `src/web/hostSudo.ts`, `src/web/hostSudoPrompt.ts`
- Modify: `src/web/main.ts` (`liveRefresh` near `:1040`, `startLive`/`stopLive` near `:1066`), the Instrument stylesheet, `docs/architecture/web-client.md`
- Test: `test/hostSudoWeb.test.js`

**Interfaces:**
- Consumes: the routes (Task 5); `jsonFetch`, `jsonBody`, `statusOf` from `http.ts`; `getPasskey`-style access to `navigator.credentials`, `serializeAssertion` and `b64uToBytes` from `passkeys.ts`; `registerModal` from `modalRegistry.ts`.
- Produces, in `hostSudo.ts`:

```ts
export interface SudoPending { id: string; challenge: string; rpId: string; credentialIds: string[]; command: string; tty: string; expiresInMs: number }
export function canClaim(doc: { visibilityState: string; hasFocus(): boolean }): boolean   // visible AND focused
export function sudoRequestOptions(p: SudoPending): PublicKeyCredentialRequestOptions      // allowCredentials from ids, userVerification 'required', timeout = min(expiresInMs, 60000)
export type PromptState = { kind: 'closed' } | { kind: 'ready'; pending: SudoPending; note: string } | { kind: 'approving'; pending: SudoPending }
export type PromptEvent = { type: 'pending'; pending: SudoPending | null } | { type: 'approve' } | { type: 'cancelled' } | { type: 'answered' } | { type: 'gone' } | { type: 'deny' }
export function nextPromptState(s: PromptState, e: PromptEvent): PromptState
export const hostSudoApi: { pending(): Promise<SudoPending | null>; claim(id: string): Promise<boolean>; answer(id: string, a: SerializedAssertion): Promise<boolean>; deny(id: string): Promise<boolean> }
```
  `claim`/`answer`/`deny` resolve `false` on 409. `pending()` rejects with the `HttpError` on 404 so the caller can stop asking.
- Produces, in `hostSudoPrompt.ts`: `createHostSudoPrompt(deps): { check(): Promise<void>; close(): void }`.

- [ ] **Step 1: Write the failing tests** (pure half only; Vitest has no DOM).

```ts
test('canClaim needs visible and focused', () => {
  expect(canClaim({ visibilityState: 'visible', hasFocus: () => true })).toBe(true);
  expect(canClaim({ visibilityState: 'visible', hasFocus: () => false })).toBe(false);
  expect(canClaim({ visibilityState: 'hidden', hasFocus: () => true })).toBe(false);
});
test('sudoRequestOptions lists exactly the given credentials and requires verification', …);
test('a pending request opens the prompt ready, with an empty note', …);
test('approve moves ready → approving', …);
test('a cancelled passkey returns the prompt to ready', () => {
  const s = nextPromptState({ kind: 'approving', pending }, { type: 'cancelled' });
  expect(s).toEqual({ kind: 'ready', pending, note: 'No passkey was used. Try again, or deny to get the password prompt.' });
});
test('a 409 closes without an error', () => expect(nextPromptState({ kind: 'approving', pending }, { type: 'gone' })).toEqual({ kind: 'closed' }));
test('pending:null closes an open prompt; a different id replaces it', …);
test('answered and deny close', …);
test('hostSudoApi maps 409 to false and lets a 404 through', …);   // against a stub fetch installed on globalThis
```

- [ ] **Step 2: Run** `npx vitest run test/hostSudoWeb.test.js` — FAIL.
- [ ] **Step 3: Implement the pure half.** `test/webHttp.test.js` forbids hand-rolled `res.ok` checks: go through `jsonFetch`.
- [ ] **Step 4: Implement the DOM half and the wiring.**
  - `check()`: when the feature answered 404 once this session, do nothing. Otherwise fetch `pending()`; if one exists, `canClaim(document)` and `claim(id)` succeed, render; while open, re-check every 2 s and feed the result in as a `pending` event so an ended request closes the prompt.
  - Markup follows the existing body-mounted modal pattern and registers with `registerModal`. Read `DESIGN.md` before styling; classes are `hsp-*`. Heading `Approve sudo on this host?`, the command, a line `asked from <tty>`, buttons `Deny` and `Approve with passkey`, and the state's `note`.
  - `command`, `tty` and `note` are set with `textContent`.
  - Initial focus goes to the dialog panel itself, never to a button: the prompt appears while the operator is typing in a terminal, and a browser clicks a focused button on Enter or Space. Escape and backdrop clicks do nothing. A button is activated only by a pointer click, or by Enter/Space whose non-repeat keydown began on that same button, and by neither during the first 700 ms after the prompt opens or returns to `ready`.
  - Approve: `navigator.credentials.get({ publicKey: sudoRequestOptions(pending) })` → `serializeAssertion` → `hostSudoApi.answer`. A rejection or a null credential is the `cancelled` event.
  - `main.ts`: create the prompt once after login; in `liveRefresh(ids)` call `void prompt.check()` when `ids === null || ids.includes('__local__')`; also on the window `focus` event; `prompt.close()` in the logout teardown beside `stopLive()`.
- [ ] **Step 5: Run** `npx vitest run test/hostSudoWeb.test.js test/webHttp.test.js` and `npm run typecheck` — PASS.
- [ ] **Step 6:** Add `hostSudo.ts` / `hostSudoPrompt.ts` to `docs/architecture/web-client.md`.
- [ ] **Step 7: Commit** `feat(host-sudo): the approval prompt in a focused tab`.

### Task 7: End to end in a browser

**Files:**
- Create: `test/e2e/hostSudo.spec.ts`
- Modify: `test/e2e/global-setup.js` (server env near `:97`; export the data dir beside `E2E_BOX_HOME` at `:30`)

**Interfaces:**
- Consumes: everything above. The e2e server is plain HTTP with an empty external URL, so its relying party id is `localhost` (`config.js:139`).

- [ ] **Step 1:** In `global-setup.js` add `TMUXIFIER_HOST_SUDO_APPROVAL: 'on'` to the server env and `process.env.E2E_DATA_DIR = dataDir`.
- [ ] **Step 2: Write the spec.** It browses `http://localhost:7438` (an IP address cannot be a relying party), not the config's `baseURL`. In `beforeAll`: log in; attach a CDP session and add a virtual authenticator (`WebAuthn.enable`, then `WebAuthn.addVirtualAuthenticator` with `{ protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true }`); enroll a passkey through Settings → Passkeys; run the helper's `enroll --all` against `$E2E_DATA_DIR/passkeys.json` into a temp config with `--service-user` the current user and `--socket $E2E_DATA_DIR/host-sudo.sock`. `startHelper()` spawns the real helper's `auth` run with the five `PAM_*` variables and returns a promise of its exit code.

```ts
test('approving in the prompt makes the helper exit 0', async ({ page }) => {
  const exit = startHelper();
  await expect(page.getByRole('heading', { name: 'Approve sudo on this host?' })).toBeVisible();
  await page.getByRole('button', { name: 'Approve with passkey' }).click();
  expect(await exit).toBe(0);
  await expect(page.getByRole('heading', { name: 'Approve sudo on this host?' })).toBeHidden();
});
test('denying makes the helper exit 1 and closes the prompt', …);
test('the helper going away closes the prompt', …);                 // kill the helper; the prompt hides within 5 s
test('the command is shown as text, not markup', …);                // helper started under a parent whose argv holds <img src=x onerror=…>; assert the literal text is visible and no img exists
```
  Playwright emulates focus on every page, so "an unfocused tab does not claim" is proven by `canClaim`'s unit test and the server's unclaimed test, not here.
  Two things about running the helper repeatedly from one spec: `startHelper()` enrolls into a fresh config and state dir each time (the once-per-`sudo` mark is keyed by the parent, which is the Playwright worker every time); and a denial or a hang-up starts the server's 30 s cooling period, so order the tests approve → text (approved) → deny → helper-gone, and let the last one wait 31 s first (`test.setTimeout(90_000)`).
- [ ] **Step 3: Run** `npx playwright test test/e2e/hostSudo.spec.ts --project=desktop` — PASS. Then `npm run test:e2e` once, to see the new env var broke nothing else.
- [ ] **Step 4: Commit** `test(host-sudo): the approval chain in a real browser with a virtual authenticator`.

### Task 8: Rehearsal with the real `sudo`

This is the only proof of the PAM half. It runs on a throwaway Ubuntu 26.04 guest where the builder is root, never on the Tmuxifier host and never on a fleet box. The operator has one kept for this (shut down; ask them to name it and start it). It needs Node on a root-owned path (`start_setup` with the `node` tool).

**Files:**
- Create: `docs/superpowers/specs/2026-12-13-host-sudo-passkey-build-notes.md`
- Modify: `deploy/tmuxifier-sudo-helper.mjs` and its tests, only where a measurement requires it

**Interfaces:**
- Consumes: the helper. In place of the server and browser, a stand-in peer: a small Node script (kept in the notes, not in the repo's source) that listens on the socket and answers each request by signing with a P-256 key whose public half was enrolled into the helper's config. Its mode is a file: `approve`, `deny`, `none`, `silent`.

- [ ] **Step 1:** On the guest: create a test user in the `sudo` group with a password; install the helper root-owned at the path above; write the config (root-owned) for that user and the stand-in's key; add the PAM line to `/etc/pam.d/sudo` and `/etc/pam.d/sudo-i` above `@include common-auth`, keeping originals.
- [ ] **Step 2: Run and record each case** (drive `sudo` under a pty as the test user; record the outcome and how long it took):

| Case | Expected |
|---|---|
| peer `approve`: `sudo true`, `sudo -i true`, no terminal | root, no password prompt; `approvals.log` gains a line each |
| peer `deny`, then the right password | password prompt at once; succeeds |
| peer `none` | password prompt at once |
| no peer listening; socket file absent | password prompt within 3 s |
| helper file removed | password prompt (M3) |
| three wrong passwords, peer `deny` | the peer saw **one** request |
| peer `silent`, wait it out | password prompt at 60 s; `sudo` did not give up first |
| peer `silent`, Ctrl-C after 5 s | record exactly what `sudo` does; the helper is gone within 1 s and the peer saw the socket close |
| `sudo -n true` | refused as before; the peer saw nothing (M6) |
| another user's `sudo true` | the peer saw nothing; their password prompt is normal |
| the config's socket path replaced by a symlink to a socket only root may connect to (a `0600` root-owned listener that records what it receives) | the listener received nothing; password prompt at once |
| ownership of what the helper wrote in the state dir after an approval | `root:root`, modes `0600` / `0700` |
| root's `sudo -u <test user> true` | the peer saw nothing |
| the waiting line | record whether `[sudo] waiting for approval in Tmuxifier` appears before or only after the helper exits |
| `Defaults:<test user> timestamp_timeout=0` via `visudo -cf` | record whether this `sudo` accepts it; if not, find and record the form that passes; with it in place two `sudo true` in a row each reach the peer |

- [ ] **Step 3:** Where a result differs from what the helper assumes (the once-per-`sudo` key, the deadline, the Ctrl-C path), write the failing process test first, fix the helper, update the versions file, and rerun the affected cases.
- [ ] **Step 4:** If a guest with classic `sudo` 1.9 can be had, repeat the approve, deny, wrong-password and `sudo -n` cases there; otherwise the notes say it is unmeasured.
- [ ] **Step 5:** Restore the guest: original PAM files (`dpkg --verify` on the owning package reports nothing), test user and files removed. Write the build notes: the table with results, anything that changed in the helper, and the exact wording now allowed about Ctrl-C.
- [ ] **Step 6: Commit** `docs(host-sudo): rehearsal with the real sudo, and what it changed`.

### Task 9: The guides and the rules

**Files:**
- Modify: `docs/DEPLOY.md` (new section after "What the sandbox protects"; the paragraph at "Give the user a `sudo` password and keep it that way"; "Limits to know"; "Updating an existing deployment"), `docs/architecture/security.md` (the Host Shell paragraph near line 95), `docs/authentication.md`, `README.md` (one line under passkeys), `CLAUDE.md` and `AGENTS.md` (kept in sync)
- Test: `test/deployUnit.test.js` must still pass unchanged (the unit file does not change)

**Interfaces:**
- Consumes: Task 8's notes for every claim about `sudo`'s behaviour.

- [ ] **Step 1: `docs/DEPLOY.md`, section "Passkey approval for sudo (optional)".** In the spec's order ("Install, rehearse, remove"): keep a root shell open; check `node` is root-owned on a root-owned path (give the `stat` commands; a `node` under a home directory is refused); copy the helper with `install -o root -g root -m 0755` and compare `sha256sum` with the release notes; `enroll`; set the knob and restart; the PAM line in both files, staged with a kept original; the three verifications. Then: removing it (delete the two lines); the package-upgrade prompt for the edited PAM files; the optional `timestamp_timeout=0` line in the form Task 8 recorded; re-enrolling after adding or removing a passkey; copying the helper again when release notes say it changed.
- [ ] **Step 2: The limits, in the spec's words** ("What this does and does not protect"), plus two the review added: the text in the prompt can be forged by anything running as the service user, so approve only a prompt you just caused; and installing the helper trusts the checkout at that moment, as installing the unit file does. No sentence may claim more than the spec's "no worse than typing the password through the server, and better in that nothing reusable crosses it".
- [ ] **Step 3: `security.md`.** The three routes to root: the password-capture route gains "unless approvals are used for it"; add the borrowed tap; state that the server never decides an approval.
- [ ] **Step 4: `CLAUDE.md` and `AGENTS.md`.** The architecture map gains `hostSudo.js` under Core, the two web files under a "Host sudo approval" bullet, and the helper under Docs/deploy. The self-contained principle gains its exception (the helper, its configuration and its state are root-owned and so cannot live in the repo folder). The Shipping section gains: when `deploy/tmuxifier-sudo-helper.mjs` changed since the previous tag, the notes' Upgrading section says so and gives the sha256 from `deploy/tmuxifier-sudo-helper.versions.json`. One load-bearing rule: **The server never decides a sudo approval.** The helper verifies against root-owned keys, trusts nothing it reads from the socket, and any failure is the password prompt; the server relays and limits prompts, and its limiter protects only while the server is intact.
- [ ] **Step 5:** Scrub every changed file for real hostnames, domains, IPs and emails. Run `npm test` — PASS.
- [ ] **Step 6: Commit** `docs(host-sudo): install guide, limits, and the rule that the server never decides`.

### Task 10: Validate on the live host

Per the repo's shipping rule, a feature is validated on the live app before it merges. This task needs the operator: the root steps are theirs to run, and the tap is theirs to make.

- [ ] **Step 1:** Check no setup, provision, lifecycle, fleet, voice-install or apk-build job is `running`. Build in the worktree; `rsync -a --delete <worktree>/dist/ ./dist/`; copy the changed server files; `sudo systemctl restart tmuxifier`; retry the health check until 200 and fetch one hashed asset to confirm its content type.
- [ ] **Step 2:** Hand the operator the DEPLOY section's steps exactly as written, with the helper taken from the worktree. They run them as root, keeping a root shell open.
- [ ] **Step 3:** With the operator, in the Host Shell: `sudo -k; sudo -i` approved with their real passkey; a denial followed by the password; a second tab on another device answering late; a `sudo` typed while the tab is not focused (password prompt within about 3 s). Record what they saw in the build notes.
- [ ] **Step 4:** Stop here and report. Merging, the version bump, the tag and the release notes are the operator's call and follow `CLAUDE.md`'s Shipping section.
