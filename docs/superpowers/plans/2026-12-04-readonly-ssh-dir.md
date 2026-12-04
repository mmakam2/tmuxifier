# Read-only `~/.ssh` for the sandboxed server: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** In `user-manager` mode the server keeps its host keys in `<dataDir>/known_hosts`, so the shipped unit can bind `~/.ssh` read-only.

**Architecture:** `loadConfig` derives `knownHostsFile` from the mode. The three connecting ssh argv builders add `-o UserKnownHostsFile=<file>` when it is set, `knownHosts.forget` adds `-f <file>`, and a start-up step copies the old file once. `direct` mode gets `undefined` everywhere and is byte for byte unchanged.

**Tech stack:** Node ESM, vitest, OpenSSH client, systemd unit.

**Spec:** `docs/superpowers/specs/2026-12-04-readonly-ssh-dir-design.md`

## Global constraints

- Run git and npm in the worktree as `sudo -u tmuxifier`. Never `git add -A` (a `node_modules` symlink may exist); add files by name.
- Never touch the default tmux server or the runner's `~/.ssh`. Tests use temp directories and `test/helpers/localBox.js`.
- Public repo: placeholders only (`example.com`, `192.168.1.x`).
- `direct` mode: no argv, no file and no behaviour changes. Every existing test passes unedited except `test/deployUnit.test.js`.
- The host-key rules do not change: `forget` keeps its seven call sites and its targets.
- Security wording in docs is stated per case (with the host access block / without it) and never says the sandbox protects the fleet.
- `CLAUDE.md` and `AGENTS.md` receive the same edits.
- Commits are conventional, each ending `Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>`.

## Measured for this plan (OpenSSH 10.2p1, `ssh -G`)

In `-o UserKnownHostsFile=<v>`, ssh expands `%%`, `%h`, `%d`, `${VAR}`, rejects a lone `%`, an unset `${VAR}` and an unbalanced quote, and splits on blanks. So the path is **validated, never escaped**: `KNOWN_HOSTS_PATH_RE = /^\/[A-Za-z0-9_.@+,\/-]+$/`. A path outside it is refused.

## Review focus

1. A repo folder whose path has a blank, `%` or `$` under the sandboxed unit: the server refuses to start with one line naming the path, never passes ssh a mangled option (Task 3).
2. `~/.ssh/known_hosts` exists but cannot be read, or is a directory: start stops with one line naming both paths; nothing half-written is left in `data/` (Task 4).
3. `data/known_hosts` already exists, even empty: never overwritten, the source never read (Task 4).
4. A forget before the file exists (new install, nothing accepted yet): resolves with a non-zero result and never throws (Task 5, integration).
5. A box with `proxyJump`: the option and `-J` are both present and the argv order of everything else is unchanged (Task 1).

---

### Task 1: the option in the ssh argv builders

**Files:** modify `src/server/sshCommand.js`; test `test/sshCommand.test.js`.

**Produces:** `export const KNOWN_HOSTS_PATH_RE`, `export function isKnownHostsPath(p): boolean`; `opts.knownHostsFile` on `buildAttachArgv`, `buildProbeArgv`, `buildSetupArgv`, `buildProvisionArgv`.

- [ ] **Step 1: failing tests** in `test/sshCommand.test.js`:
  - `isKnownHostsPath` is true for `/opt/tmuxifier/data/known_hosts` and `/srv/a_b-c.d@e+f,g/known_hosts`; false for `data/known_hosts`, `~/x`, `/a b/k`, `/a%b/k`, `/a${HOME}/k`, `/a"b/k`, `/a'b/k`, `/a\nb`, `''`, `undefined`, `42`.
  - For each of the three builders: with `knownHostsFile: '/srv/t/data/known_hosts'` the argv equals the argv without it plus the two elements `'-o', 'UserKnownHostsFile=/srv/t/data/known_hosts'` inserted directly after the `StrictHostKeyChecking=…` element (compute the expected array from the no-option argv with `splice`). Run it for a plain box and for `{ host: 'box.example.com', user: 'u', port: 2222, proxyJump: 'jump.example.com' }` with `sshConfigFile` and `controlDir` set.
  - Each builder throws `/unsafe known_hosts path/` for `knownHostsFile: '/a b/k'`.
  - `buildControlExitArgv`, `buildControlCheckArgv`, `buildControlPathArgv`, `buildControlForwardArgv`, `buildControlCancelArgv` given `knownHostsFile` return an argv with no element containing `UserKnownHostsFile`.
- [ ] **Step 2:** `npx vitest run test/sshCommand.test.js` fails on the new tests only.
- [ ] **Step 3: implement.** One private `hostKeyArgs(opts)` returning `['-o', 'StrictHostKeyChecking=<policy>']` plus, when `opts.knownHostsFile` is set (not `undefined`/`null`/`''`), the option after an `isKnownHostsPath` check that throws `unsafe known_hosts path: <json>`. The three builders spread it where their `StrictHostKeyChecking` element is now. Comment: why validated not escaped, and that a `-J` hop never sees the option (spec K1).
- [ ] **Step 4:** the file's tests pass.
- [ ] **Step 5:** commit `feat(ssh): optional UserKnownHostsFile in the connecting argv builders`.

### Task 2: `forget` on a named file

**Files:** modify `src/server/knownHosts.js`; test `test/knownHosts.test.js`.

**Produces:** `createKnownHosts({ run, file })`.

- [ ] **Step 1: failing tests:** with `file: '/srv/t/data/known_hosts'`, `forget('192.168.1.50', 22)` calls `run` with `['-R', '192.168.1.50', '-f', '/srv/t/data/known_hosts']`, and port 2222 with `['-R', '[box.example.com]:2222', '-f', …]`. The existing no-file tests stay as they are.
- [ ] **Step 2:** fails. **Step 3:** implement; update the header comment (the file is the server's own in `user-manager`, `~/.ssh/known_hosts` otherwise; `ssh-keygen` leaves `<file>.old`). **Step 4:** passes.
- [ ] **Step 5:** commit `feat(ssh): forget a host key in a named known_hosts file`.

### Task 3: `config.knownHostsFile`

**Files:** modify `src/server/config.js`; test `test/config.test.js`.

**Consumes:** `isKnownHostsPath` (Task 1). **Produces:** `config.knownHostsFile: string | undefined`.

- [ ] **Step 1: failing tests** (explicit `{ env, cwd }`, as the file's other tests):
  - default (`direct`): `knownHostsFile` is `undefined`.
  - `TMUXIFIER_HOST_RUNNER=user-manager`, `cwd: '/srv/tmuxifier'`: `'/srv/tmuxifier/data/known_hosts'`.
  - with `TMUXIFIER_DATA_DIR=/srv/other`: `'/srv/other/known_hosts'`.
  - `user-manager` with `cwd: '/srv/my repo'`: `loadConfig` throws a message matching `/known_hosts/` that contains the path and the words `blank`; `direct` with the same `cwd` loads.
  - a `knownHostsFile` in `env` (`TMUXIFIER_KNOWN_HOSTS_FILE`) or in overrides for `direct` is ignored: still `undefined` (no knob).
- [ ] **Step 2:** fails.
- [ ] **Step 3: implement** after the `hostRunner` block: set or delete `merged.knownHostsFile`; the refusal text is `the server keeps its known_hosts at <path>, which ssh cannot be given: the folder's path may hold only letters, digits and _ . @ + , - (no blank, % or $)`.
- [ ] **Step 4:** `npx vitest run test/config.test.js test/startupConfig.test.js` passes.
- [ ] **Step 5:** commit `feat(config): the sandboxed server's known_hosts lives under data/`.

### Task 4: the one-time copy

**Files:** create `src/server/knownHostsSeed.js`; test `test/knownHostsSeed.test.js`.

**Produces:** `export function seedKnownHosts({ file, home }): 'none' | 'exists' | 'absent' | 'copied'` (synchronous; throws on a failed copy).

- [ ] **Step 1: failing tests** against `fs.mkdtempSync` directories:
  - `file` undefined → `'none'`, nothing created.
  - `file` exists (even empty) → `'exists'`, content unchanged, source not needed.
  - no `<home>/.ssh/known_hosts` → `'absent'`, `file` not created.
  - source with three lines → `'copied'`; `file` has the same bytes, mode `0o600`; the source is byte-identical and still there; no `*.tmp*` left beside `file`.
  - source is a directory → throws; message contains both paths; `file` does not exist and its folder holds no temp file.
  - `file`'s folder is missing → created (`0o700`) and copied.
- [ ] **Step 2:** fails.
- [ ] **Step 3: implement:** `lstat` for existence of `file` (a dangling symlink counts as existing), read source, write `<file>.tmp-<pid>` with `{ mode: 0o600, flag: 'wx' }`, rename; on any error remove the temp and throw `could not copy <src> to <file>: <reason>. Copy it by hand, or create an empty <file> to start with no known hosts.` Header comment: why a failure stops the start (spec, "The one-time copy").
- [ ] **Step 4:** passes. **Step 5:** commit `feat(ssh): copy the service user's known_hosts into data/ once`.

### Task 5: wire it through

**Files:** modify `src/server/sessions.js`, `src/server/status.js`, `src/server/boxActions.js`, `src/server/setupManager.js`, `src/server/index.js`; tests `test/knownHostsFile.integration.test.js` (new) and one argv assertion each in the existing test files of the four modules.

**Consumes:** Tasks 1-4.

- [ ] **Step 1: failing tests.**
  - In each module's existing test file, using that file's own argv-capturing seam: built with `knownHostsFile: '/srv/t/data/known_hosts'`, an ssh argv it produces contains `'UserKnownHostsFile=/srv/t/data/known_hosts'`; built without, none does. (`sessions`: the injected `spawn`; `status` and `boxActions`: `run`; `setupManager`: `buildSetupArgv` receives the option.)
  - `test/knownHostsFile.integration.test.js`, on `localBox.js`: a `buildProbeArgv` connection with `knownHostsFile` in a temp dir exits 0 and that file then has exactly one line naming the box's `[127.0.0.1]:<port>`; a second connection leaves it at one line; `createKnownHosts({ file }).forget('127.0.0.1', port)` returns code 0 and the file no longer names it; a forget on a file that does not exist resolves (non-zero) and does not throw. The fixture's own known-hosts target is unchanged throughout.
- [ ] **Step 2:** the new tests fail.
- [ ] **Step 3: implement.** Add `knownHostsFile` beside every `sshConfigFile` in the four modules' option lists and in each object they hand a connecting builder. In `index.js`: `seedKnownHosts({ file: config.knownHostsFile, home: os.homedir() })` right after the `controlDir` `mkdirSync`, inside a `try` that prints the error's message as one line and exits 1; `knownHostsFile: config.knownHostsFile` at all seven `sshConfigFile:` sites; `createKnownHosts({ file: config.knownHostsFile })`.
- [ ] **Step 4:** `npx vitest run` on the touched test files passes; `grep -c "sshConfigFile: config.sshConfigFile" src/server/index.js` equals `grep -c "knownHostsFile: config.knownHostsFile" src/server/index.js`.
- [ ] **Step 5:** commit `feat(ssh): the sandboxed server reads and writes host keys in data/known_hosts`.

### Task 6: the unit

**Files:** modify `deploy/tmuxifier.service`, `test/deployUnit.test.js`.

- [ ] **Step 1:** change the test's bind sets: `/home/tmuxifier/.ssh` is in `BindReadOnlyPaths`, `BindPaths` under `/home/` is only `-/home/tmuxifier/.tmuxifier-uploads`; add an assertion that no `BindPaths` or `ReadWritePaths` value contains `.ssh`. **Step 2:** fails.
- [ ] **Step 3:** edit the unit line and its comment (the directory is read-only; the server's `known_hosts` is `data/known_hosts`). **Step 4:** passes.
- [ ] **Step 5:** commit `feat(deploy): bind ~/.ssh read-only in the sandboxed unit`.

### Task 7: docs

**Files:** `docs/DEPLOY.md`, `docs/configuration.md`, `docs/boxes-and-setup.md`, `docs/terminal.md`, `docs/proxmox.md`, `.env.example`, `CLAUDE.md`, `AGENTS.md`.

- [ ] **Step 1:** `docs/DEPLOY.md`, every passage the spec's Docs section lists. Fixed content:
  - table row: `~/.ssh` | read-only | the management key and `config`; the server's own `known_hosts` is `data/known_hosts`.
  - step 4 keeps `DenyUsers`, with the reason rewritten: with the host access block the server can still write `authorized_keys` through the Host Shell; without it the rule is a second lock.
  - "What the unit lets through": `~/.ssh` moves to the read-only list.
  - The second condition under the table and the `~/.ssh` limit: stated per case. With the block: unchanged in effect (the Host Shell can write the folder). Without it: the server cannot write `~/.ssh/config` or `authorized_keys`.
  - "Running without host access": what remains is an account on this host that trusts the fleet key.
  - A short subsection "The server's known_hosts": where it is, the one-time copy and its failure line, by-hand ssh keeps `~/.ssh/known_hosts`, the line `UserKnownHostsFile ~/.ssh/known_hosts /opt/tmuxifier/data/known_hosts` for `~/.ssh/config` to read both, jump hops are pinned by hand in `~/.ssh/known_hosts`, an operator `UserKnownHostsFile` is overridden for boxes, and a root install is unchanged.
  - Updating an existing deployment: this release changes the unit; reinstall it after the code, then restart.
  - Move-from-root step: unchanged command, one sentence that `known_hosts` is copied on first start.
- [ ] **Step 2:** the other guides and `.env.example` where they name `known_hosts` ("shared with your ordinary ssh" becomes true only for a root install).
- [ ] **Step 3:** `CLAUDE.md` and `AGENTS.md`: `data/` table row `known_hosts` (+ `.old`); `sshCommand.js`, `knownHosts.js`, `config.js` entries; a `knownHostsSeed.js` entry; the sandbox paragraph in Security notes (writable list, the `~/.ssh/config` sentence, the `DenyUsers` sentence). `diff <(sed 1,5d CLAUDE.md) <(sed 1,5d AGENTS.md)` shows no new difference against the same diff on `main`.
- [ ] **Step 4:** `grep -rn "known_hosts" docs/*.md README.md .env.example` and read each hit against the new behaviour.
- [ ] **Step 5:** commit `docs: the sandboxed server's known_hosts and read-only ~/.ssh`.

### Task 8: whole-branch check

- [ ] `npm test` (typecheck + vitest) passes; `npm run build` in the worktree succeeds; `npm run test:e2e` matches main's known state (`phone.spec` touch-drag is a known failure).
- [ ] Scan every commit of the branch for real hostnames, domains and addresses before anything is pushed.

Live validation, the installed unit's edit and the release are outside this plan: each needs the operator's word.
