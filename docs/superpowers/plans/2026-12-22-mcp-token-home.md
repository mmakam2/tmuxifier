# MCP Token Out of the Repo Folder: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The MCP server's device token lives in the service user's home, where the sandboxed server cannot see it, and an existing token moves there by itself.

**Architecture:** One new module, `src/mcp/tokenFile.js`, owns the place, the atomic write and the move. `src/mcp/index.js` and `scripts/mcp-enroll.js` call it; `src/mcp/config.js` stays pure and stops naming a file. The Tmuxifier server is not touched (one comment).

**Tech Stack:** Node ESM, `node:` built-ins only, vitest.

**Spec:** `docs/superpowers/specs/2026-12-22-mcp-token-home-design.md`

## Global Constraints

- New place: `~/.config/tmuxifier/<install>/mcp-token.json`; `<install>` = checkout folder name + `-` + first 8 hex digits of the SHA-256 of its real path.
- Folders are created `0700`, the file `0600`. `XDG_CONFIG_HOME` is ignored.
- Content unchanged: `{ id, name, token, url, enrolledAt }`.
- The old file is `data/mcp-token.json`. It is deleted only after the new one is in place.
- The MCP server never stops working because of the move: when the new place cannot be written it uses the old file and says so on stderr.
- No token value in any log line or error. stdout is the protocol stream: diagnostics go through `log`.
- **No test may read or write the runner's `~/.config` or the checkout's own `data/`.** Every call passes its own `home` and `cwd`.
- Never run the worktree's MCP entry point by hand against `/opt/tmuxifier`: it would move the live token.
- Public repo: placeholders only (`example.com`, `/opt/tmuxifier`, `192.168.1.10`).
- Commits end with `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`.

## Decided while planning (not in the spec)

- **`spawnMcp` runs a copy.** Today it starts the real entry point, whose root is the real checkout, so once that entry point moves files `npm test` in an enrolled checkout would take the operator's token into a temp folder. Task 1 fixes this before any moving code exists.
- **Only the file's owner moves it.** On a host where two accounts can read the file (root, say), the one that is not its owner uses it where it is, so neither loses it to the other's home.
- **A fresh enrollment always wins**, whatever the clocks say: `mcp-enroll` drops the old file without comparing dates.

## Review Focus

1. The MCP client starts the process as another account than the file's owner: the file is used in place, not moved (Task 2).
2. Several MCP processes start at the same moment (one per Claude Code session): all get the token, none reports a missing one (Task 2).
3. The new file is cut short or hand-edited into nonsense while the old one is good: the old one is used and replaces it (Task 2).
4. The home cannot be written when enrolling: refused before the single-use code is spent (Task 3).
5. `HOME` differs between the shell that enrolled and the client: the "no token" message says where it looked (Task 3).

---

### Task 1: `spawnMcp` never runs against the real checkout

**Files:**
- Modify: `test/helpers/mcpStdio.js`, `test/mcpStdio.test.js`

**Interfaces:**
- Produces: `spawnMcp({ env, cwd, home, files } = {})`, same return value as now plus `root` and `home` (absolute paths). `files` is `{ '<path relative to root>': string }`, written before the start. `home` defaults to a fresh temp folder and is the child's `HOME`.

- [ ] **Step 1: Write the failing test** in `test/mcpStdio.test.js`

```js
test('spawnMcp runs a copy: its root and its home are never the real ones', async () => {
  const mcp = spawnMcp({
    env: { TMUXIFIER_MCP_URL: 'http://127.0.0.1:1' },
    files: { 'data/mcp-token.json': JSON.stringify({ token: 'copytok' }) },
  });
  try {
    await mcp.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } });
    expect(mcp.stderr()).toContain('token from file');
    expect(path.resolve(mcp.root)).not.toBe(path.resolve(REPO_ROOT));
    expect(path.resolve(mcp.home)).not.toBe(os.homedir());
  } finally { await mcp.close(); }
});
```

- [ ] **Step 2:** Run `npx vitest run test/mcpStdio.test.js`. Expected: this test FAILS (no token, exit 2, or `root` undefined).
- [ ] **Step 3: Implement.** Per call, make a temp root holding copies of `src/mcp`, `src/server` and `package.json` and a symlink to the checkout's `node_modules`; write `files`; spawn `<root>/src/mcp/index.js`. The entry point must be a copy, not a symlink: Node resolves a symlink and `REPO_ROOT` would be the checkout again. Remove the temp root in `close()`. Drop inherited `TMUXIFIER_*` variables from the child's environment before adding `env`.
- [ ] **Step 4:** Rewrite the comment above `without a token it explains itself…`, which says a spawned child reads this repo's `data/`: no longer true.
- [ ] **Step 5:** Run `npx vitest run test/mcpStdio.test.js test/mcp.integration.test.js`. Expected: PASS.
- [ ] **Step 6: Commit** `test(mcp): spawnMcp runs a copy of the source, never the checkout itself`

### Task 2: `src/mcp/tokenFile.js`

**Files:**
- Create: `src/mcp/tokenFile.js`, `test/mcpTokenFile.test.js`

**Interfaces:**
- Produces:
  - `OLD_TOKEN_FILE = 'data/mcp-token.json'`
  - `tokenFilePath({ root, home = os.homedir() }) -> string`
  - `writeTokenRecord(file, record) -> void`: creates folders `0700`, writes `0600` through a temp file and rename, removes the temp file on failure, throws on failure. Adds nothing to `record`.
  - `settleTokenFile({ root, home = os.homedir(), uid = process.getuid?.(), justEnrolled = false, log }) -> { record, file }`: makes the move and returns what to use; `record` is `null` when there is no token, and `file` is then the new place.

A record is **usable** when it parses to an object whose `token` is a non-empty string.

- [ ] **Step 1: Write the failing tests.** Fixtures: temp `root` and `home`; `put(file, rec)`; `NEW = tokenFilePath({ root, home })`; `OLD = path.join(root, OLD_TOKEN_FILE)`; `logs` collects `log`.

```js
test('the place is per checkout, under ~/.config, whatever XDG says')
  // path.relative(home, NEW) matches /^\.config\/tmuxifier\/<basename(root)>-[0-9a-f]{8}\/mcp-token\.json$/
  // a symlink to root gives the same path; a second root with the same basename gives another
  // the same with a trailing slash on root; process.env.XDG_CONFIG_HOME set changes nothing
test('a write is 0600 in 0700 folders and leaves no temp file')
  // modes of NEW, dirname(NEW) and home/.config; readdir(dirname(NEW)) equals ['mcp-token.json']
test('nothing anywhere: no record, and the new place is named')
  // → { record: null, file: NEW }, logs is []
test('an old file moves, contents unchanged')
  // OLD { id, name, token: 'a', url, enrolledAt } → record toEqual it, file NEW, NEW holds it, OLD gone
  // one log line naming OLD_TOKEN_FILE and NEW, and not containing the token
test('two usable files: the later enrolledAt is kept and the old file goes')
  // old later → 'old' ; new later → 'new' ; same date → 'new' ; date missing on either → 'new' ; OLD gone in all
test('an unusable old file is left alone, with one line')
  // '{"tok', '[]', '{"token":""}' → OLD still there byte for byte; record is the new file's, or null
test('an unusable new file is replaced by a usable old one')
test('a new place that cannot be written: the old file is used and stays')
  // home is a regular file → record is the old one, file OLD, OLD still there, one line, no throw
test('a file owned by another account is used where it is')
  // uid: process.getuid() + 1 → record is the old one, file OLD, NEW not created
  // the same with a usable NEW present → record is the new one, OLD untouched
test('justEnrolled: the new file wins even against a later date, and the old file goes')
test('processes starting together all get the token')
  // 8 child processes (execFile node -e, importing the module) on one root and home, all started before
  // any is awaited → every one prints token 'a'; NEW holds it; OLD gone
```

- [ ] **Step 2:** Run `npx vitest run test/mcpTokenFile.test.js`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement.** Read the old file **before** the new one: a process that finds no old file then knows the move is finished and the new one is there. A missing file is silent, `ENOENT` on delete is not an error, and any other failure to delete is one line telling the operator to delete `data/mcp-token.json` by hand. The header comment states why the file is not in the repo folder (the sandboxed server reads all of it; `ProtectHome=tmpfs` hides the home), why `XDG_CONFIG_HOME` is ignored, and the read order.
- [ ] **Step 4:** Run the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(mcp): a place for the token outside the repo folder, and the move to it`

### Task 3: The MCP server and `mcp-enroll` use it

**Files:**
- Modify: `src/mcp/config.js`, `src/mcp/index.js`, `scripts/mcp-enroll.js`
- Test: `test/mcpConfig.test.js`, `test/mcpStdio.test.js`, `test/mcpEnroll.test.js`

**Interfaces:**
- Consumes: everything Task 2 produces; `spawnMcp`'s `files`, `home`, `root` from Task 1.
- Produces: `main({ env, cwd, home, stdin, stdout, log })` in `src/mcp/index.js`; `main({ cwd, home, argv, log })` in `scripts/mcp-enroll.js`, now exported, `home` defaulting to `os.homedir()` in both. `TOKEN_FILE` is gone from `config.js`. `writeTokenFile(file, record)` in the enroll script stays (it stamps `enrolledAt`) and writes through `writeTokenRecord`.

- [ ] **Step 1: Make the existing tests hermetic.** In `test/mcpStdio.test.js`, `withMain` and `runMain` pass `home`, a fresh temp folder unless given. Delete `the token file path is the documented one` from `test/mcpConfig.test.js`.
- [ ] **Step 2: Write the failing tests**

```js
// mcpStdio.test.js, real child process, against the same small http server the first test uses
test('an enrolled checkout moves its token at start and answers with it')
  // files: data/mcp-token.json { token: 'tok', url }, no TMUXIFIER_MCP_TOKEN
  // call('list_boxes') → 'no boxes'; tokenFilePath({ root: mcp.root, home: mcp.home }) exists; root/data/mcp-token.json gone
test('the file moves even when the environment supplies the token')
  // runMain with TMUXIFIER_MCP_TOKEN → log says 'token from env', the old file is gone, the new one there
test('without a token the message says where it looked')
  // runMain → code 2, log contains 'no MCP token' and tokenFilePath({ root: cwd, home })

// mcpEnroll.test.js, main() against the suite's real server, code minted by a browser session
test('enrolling writes the token to the home and drops an old file')
  // data/mcp-token.json { token: 'old', enrolledAt: '2099-01-01T00:00:00.000Z' } beforehand
  // main → 0; the new file's token authenticates GET /api/boxes; the old file is gone; log contains the full new path
test('a home that cannot be written is refused before the code is spent')
  // home is a regular file → main rejects /cannot write/; no device in GET /api/devices;
  // the same code then enrolls with a good home
test('a write that fails after enrolling names the device to revoke')
  // a directory at the final path → main rejects with the device name, its id and 'Settings → Devices'; message has no token
```

- [ ] **Step 3:** Run `npx vitest run test/mcpStdio.test.js test/mcpEnroll.test.js test/mcpConfig.test.js`. Expected: the new tests FAIL.
- [ ] **Step 4: Implement.** `index.js` calls `settleTokenFile` before `resolveMcpConfig` and passes its `record` as `tokenFile`; on exit 2 it adds one line, `looked for a token in <file>`. `mcp-enroll` proves it can write (creates the folder, writes and removes a probe file next to the final path) before it prompts for a password or sends anything, and after the write calls `settleTokenFile({ …, justEnrolled: true })`. Its success line prints the full path in place of `TOKEN_FILE`. Update both files' header comments.
- [ ] **Step 5:** Run the same command, then `npx vitest run test/mcp`. Expected: PASS.
- [ ] **Step 6: Commit** `feat(mcp): the token lives in the service user's home, not in the repo folder`

### Task 4: Documentation

**Files:**
- Modify: `CLAUDE.md`, `AGENTS.md`, `docs/mcp.md`, `docs/DEPLOY.md`, `.env.example`, `docs/architecture/data-files.md`, `docs/architecture/security.md`, `docs/architecture/android-mcp.md`, `src/server/server.js` (the comment above `DEVICE_ALLOWED_ROUTES`)

- [ ] **Step 1: Update each place** `git grep -n "mcp-token" -- ':!docs/superpowers' ':!docs/*-review-*'` lists. What must be said:
  - `CLAUDE.md` / `AGENTS.md`, self-contained principle: "The one exception is root-owned" becomes two exceptions. The second: the MCP server's token is in `~/.config/tmuxifier/<install>/`, because the sandboxed server reads the whole repo folder and has no use for it. Command list: the new path. Both files get the same text.
  - `docs/mcp.md`: the path; that an older `data/mcp-token.json` moves at the next start; enroll again once and revoke the old device, since backups of `data/` still hold it; a moved checkout or another host needs a new enrollment; what a rollback needs.
  - `docs/DEPLOY.md` and `security.md`: a read of the repo folder, or of any path the unit shows, no longer gives a device token, with `PrivateUsers=true` in the unit. Say what is not covered: code running in the server with the host access block, a token put in `.env` as `TMUXIFIER_MCP_TOKEN`, a digest written into `devices.json`, an old file not yet moved, an install without the sandbox. The fleet key is still readable.
  - `data-files.md`: the row goes; one line under the table says where the token is.
  - `android-mcp.md`: `tokenFile.js` and its rules, `spawnMcp`'s copy.
  - `.env.example`: the path, and that a token set there is readable by the server.
- [ ] **Step 2:** Run the `git grep` again. Expected: only `OLD_TOKEN_FILE`, its tests and sentences about the old place. Run `diff CLAUDE.md AGENTS.md`. Expected: the same three differences as before (title, first line, the entry naming the other file).
- [ ] **Step 3:** Run `npm test`. Expected: PASS.
- [ ] **Step 4: Commit** `docs(mcp): where the token lives now, and what that does and does not stop`

### Task 5: On the host, before the merge

Done by the main session with the operator, not by a subagent.

- [ ] **Step 1:** The operator makes a pairing code (Settings → Devices). In the worktree, run `npm run mcp-enroll -- --url <live base URL> --code <code> --name "MCP token test"`. The worktree has a name of its own under `~/.config/tmuxifier/`, so the live token is not touched.
- [ ] **Step 2:** Drive the worktree's MCP server over stdio: `initialize`, then `list_boxes`. Expected: the fleet.
- [ ] **Step 3:** Put that file back at the worktree's `data/mcp-token.json`, start again. Expected: the "moved" line on stderr, the fleet again, the old file gone.
- [ ] **Step 4:** The operator revokes "MCP token test"; delete the worktree's folder under `~/.config/tmuxifier/`.
- [ ] **Step 5:** Merge and release by `CLAUDE.md`'s Shipping section, at the operator's word. Afterwards a new Claude Code session's MCP server moves the live token; check that `/opt/tmuxifier/data/mcp-token.json` is gone. MCP processes already running keep the token in memory and are not disturbed.
