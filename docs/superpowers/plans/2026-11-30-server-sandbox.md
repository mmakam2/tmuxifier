# Server Sandbox Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run the Tmuxifier server as a non-root, systemd-sandboxed service whose Host Shell is a non-root shell outside the sandbox, ship that in the repo, and move the operator's instance onto it.

**Architecture:** One config knob (`hostRunner`) selects between today's behaviour (`direct`) and the sandboxed split (`user-manager`). In the split, tmux-socket-only actions stay direct children of the server; everything that must leave the sandbox goes through one new module that builds `systemd-run --user` transient services of the service user's own manager. The unit file sets the knob and carries the sandbox.

**Tech Stack:** Node 26 ESM (plain `.js`), vitest, systemd 259 (`systemd-run --user`, unit sandboxing directives), tmux 3.6, OpenSSH.

**Spec:** `docs/superpowers/specs/2026-11-30-server-sandbox-design.md`. Read it first; F1–F10 and U1–U6 below are its numbering.

## Global Constraints

- `TMUXIFIER_HOST_RUNNER=direct` (the default) must behave exactly as today, including `systemd-run --scope`. Every existing test stays green untouched unless a task names it.
- In `user-manager` mode nothing falls back to a confined Host Shell. A failure is one line that names the manual step.
- The host runner runs fixed argv only: a script the server already builds, or a constant. No request value reaches a `systemd-run` argument.
- `MemoryDenyWriteExecute` is never set (F9). `ReadWritePaths` is exactly `data/` and `vendor/whisper`.
- No passwordless sudo beyond `/usr/bin/systemctl restart tmuxifier`.
- Never touch the default tmux server in a test or a proof: `env -u TMUX -u TMUX_PANE`, a private `-L <name>` socket, and the socket directory created first.
- The repo is public: no real hostnames, IPs, user names or paths from the operator's host in any committed file. Placeholders only (`tmuxifier`, `<uid>`, `/opt/tmuxifier`).
- Factories with injected dependencies, real code in tests, TDD, conventional commits. Commit messages end with `Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>`.
- Never run `npm run build` in the main checkout. Work in a worktree on branch `server-sandbox`.
- No restart of the live service while any setup, provision, lifecycle, fleet, voice-install or apk-build job is `running`.

## Review Focus

1. **Lingering is off or the user manager is down.** Opening the Host Shell must show the one-line reason and close; it must not open a confined shell. Pinned in Task 4.
2. **The host runner times out.** The unit must be stopped, not only the `systemd-run` client. Pinned in Task 3.
3. **A `localShell` already in `config.json` on an upgraded install.** The operator's shell choice must survive with no migration step. Pinned in Task 6.
4. **Voice install on a non-root server with no `cmake`.** The job fails with the command to run; it never calls `apt-get`. Pinned in Task 7.
5. **An unknown `TMUXIFIER_HOST_RUNNER` value.** The server refuses to start, naming the two valid values; it does not silently run `direct`. Pinned in Task 2.

---

## File map

| File | Change | Responsibility |
|---|---|---|
| `docs/superpowers/specs/2026-11-30-server-sandbox-facts.md` | create | U1–U6 results; the final property set |
| `src/server/config.js`, `.env.example`, `docs/configuration.md` | modify | the `hostRunner` knob |
| `src/server/hostRunner.js` | create | the only builder and caller of `systemd-run --user` |
| `src/server/localTmuxScope.js` | modify | create the Host Shell session through the runner in `user-manager` mode |
| `src/server/sessions.js` | modify | `openLocal` attach-only form |
| `src/server/server.js` | modify | `/term` local branch fails closed; `PATCH /api/local-shell` saves through the store |
| `src/server/localShellStore.js` | create | `data/local-shell.json` |
| `src/server/localShellActions.js`, `src/server/localAgent.js` | modify | home-touching transports become injectable |
| `src/server/voiceInstall.js`, `src/server/apkBuild.js` | modify | no apt as non-root; the Gradle run is injectable from the runner |
| `src/server/index.js` | modify | wiring by mode |
| `deploy/tmuxifier.service`, `docs/DEPLOY.md` | rewrite / extend | the shipped sandbox and its guide |
| `test/hostRunner.test.js`, `test/localShellStore.test.js`, `test/deployUnit.test.js` | create | |
| `test/config.test.js`, `test/localTmuxScope.test.js`, `test/sessions.test.js`, `test/server.ws.integration.test.js`, `test/server.test.js`, `test/localShellActions.test.js`, `test/localAgent.test.js`, `test/voiceInstall.test.js`, `test/apkBuild.test.js` | extend | |
| `CLAUDE.md`, `AGENTS.md`, `README.md`, `docs/terminal.md` | modify | module map, rules, Host Shell guide |

---

### Task 1: Prove U1–U6 and fix the property set

Needs root on a host with systemd. Produces facts, no product code. Everything it creates is removed at the end.

**Files:**
- Create: `docs/superpowers/specs/2026-11-30-server-sandbox-facts.md`

**Interfaces:**
- Produces: the final directive list for Task 9 (`AF_NETLINK` yes/no, the minimum manager socket binds, the socket-directory mechanism), the sweep throttle decision for Task 5, and the list of tests that assume root for Task 12.

**Harness** (scratch directory, never the repo). A root script that: creates user `tmxspike` with `useradd -m`; `loginctl enable-linger`; waits for `/run/user/<uid>/bus`; pre-creates `/tmp/tmux-<uid>` (0700, owned by the user) and a data directory; runs each proof with `systemd-run --wait --pipe --collect --quiet <PROPS> -- <command>`; and on exit kills its private tmux servers by `-L` name, disables lingering, `userdel -r`, removes its directories, then prints whether anything is left. `PROPS` is the spec's tested property set plus `-E HOME=/home/tmxspike -E XDG_RUNTIME_DIR=/run/user/<uid>`.

- [ ] **Step 1: U1, the stdin/stdout/exit transport.** Inside the sandbox run `printf payload | systemd-run --user --pipe --wait --collect --quiet -- /bin/sh -c 'cat > "$HOME/u1.out"; echo out; echo err >&2; exit 7'`. Pass: stdout `out`, stderr `err`, exit status 7, and from outside `~/u1.out` holds `payload`. Record which of `bus` and `systemd/private` must be bound by rerunning with each alone.
- [ ] **Step 2: U5, a resident left behind.** Inside the sandbox run the same form with `-p KillMode=process` and the script `setsid sleep 300 >/dev/null 2>&1 & echo started`. Pass: `started` returns promptly and, after the unit is gone, `pgrep -u tmxspike -x sleep` still finds it. Run it once without `KillMode=process` and record that the sleep is killed (this is the hazard the second form exists for).
- [ ] **Step 3: U3, the socket directory.** Remove `/tmp/tmux-<uid>` and start a sandboxed unit three ways: `BindPaths=/tmp/tmux-<uid>` (expect the unit to fail), `BindPaths=-/tmp/tmux-<uid>` (expect it to start with no socket directory inside), and with `ExecStartPre=+/usr/bin/install -d -m 700 -o tmxspike -g tmxspike /tmp/tmux-<uid>` ahead of the plain bind. Pass for the mechanism to ship: the unit starts and a tmux server started afterwards through the user manager is reachable from inside. If `ExecStartPre=+` does not do it, test a `tmpfiles.d` entry (`d /tmp/tmux-<uid> 0700 tmxspike tmxspike -`) applied with `systemd-tmpfiles --create`. Record the one that works.
- [ ] **Step 4: U2, the real server in the sandbox.** Copy the worktree to a directory the test user can read, and start `node src/server/index.js` as a sandboxed transient unit with `TMUXIFIER_DATA_DIR`, `TMUXIFIER_PORT=7442`, `TMUXIFIER_BIND=127.0.0.1`, a password hash and cookie secret made for the test, `TMUXIFIER_SSH_CONFIG` pointing at one `setupLocalBox()` box from `test/helpers/localBox.js` (owned by the test user), and the FCM, OIDC and base-URL keys blank. Do not run a setup job against the local box: it installs packages on the host. Check and record each: login; `/api/status` shows the box up (ssh ControlMaster under the sandbox); a `/term` WebSocket to the box echoes a typed command; `/live` connects; a file created from outside in the bound `~/.tmuxifier-agent` triggers the local mark watch (a log line or a `/live` message); `node -e "console.log(Object.keys(require('os').networkInterfaces()))"` under the same properties, with and without `AF_NETLINK`; the mail forward (`PUT /api/boxes/:id/mail` enabling send and receive, then the Edit Box status line reads forwarded). Whisper: only if `vendor/whisper` exists in the copy; otherwise record "not tested".
- [ ] **Step 4b: A bound directory replaced from outside.** With the U2 server running, `rm -rf` and recreate `~/.tmuxifier-agent` from outside, then write a marker file into the new one. Record what the sandboxed server sees (the old directory, an empty one, or the new file) and whether `createLocalMarkWatch`'s replaced-directory path fires. Task 8 Step 1b relies on this.
- [ ] **Step 5: U6, the sweep's cost.** Time 20 runs of `systemd-run --user --pipe --wait --collect --quiet -- /bin/sh -c '[ -f "$HOME/.tmuxifier-osc/reporter.py" ] && echo y'` from inside the sandbox; record mean and worst wall time and how many lines each run adds to `journalctl --user`. Decision rule: the sweep is throttled to at most once per 30 s in `user-manager` mode regardless (the box probe's own cadence); if the mean is above 250 ms, record that as a reason not to raise the rate later.
- [ ] **Step 6: U4, the suites as a non-root user.** As the test user, in its copy: `npm ci` (or reuse a readable `node_modules`), `npm test`, then `npm run test:e2e`. Record every failure with its first error line and sort them: assumes root, assumes `/root`, unrelated (compare with `e2e-known-failures` on main run as root).
- [ ] **Step 7: Write the facts file.** One section per U, each with the command, the observed output, and the consequence for the plan. End with the final property set. No real host names or paths.
- [ ] **Step 8: Confirm cleanup and commit.**

```bash
getent passwd tmxspike; ls -d /home/tmxspike /tmp/tmux-* 2>/dev/null   # expect: nothing for tmxspike
git add docs/superpowers/specs/2026-11-30-server-sandbox-facts.md
git commit -m "docs(spec): server sandbox, measured facts U1-U6"
```

**Stop here and report** if U1, U2's ControlMaster or U3 fails: the design depends on them.

---

### Task 2: The `hostRunner` config knob

**Files:**
- Modify: `src/server/config.js` (defaults near line 13, env map near 215, normalisation near 386), `.env.example`, `docs/configuration.md`
- Test: `test/config.test.js`

**Interfaces:**
- Produces: `config.hostRunner: 'direct' | 'user-manager'`; env `TMUXIFIER_HOST_RUNNER`; `config.json` key `hostRunner`.

- [ ] **Step 1: Write the failing tests** in `test/config.test.js`:

```js
test('hostRunner defaults to direct', () => {
  expect(loadConfig({}, { env: {}, cwd }).hostRunner).toBe('direct');
});
test('TMUXIFIER_HOST_RUNNER=user-manager is accepted', () => {
  expect(loadConfig({}, { env: { TMUXIFIER_HOST_RUNNER: 'user-manager' }, cwd }).hostRunner).toBe('user-manager');
});
test('an unknown hostRunner refuses to load, naming both values', () => {
  expect(() => loadConfig({}, { env: { TMUXIFIER_HOST_RUNNER: 'sandbox' }, cwd }))
    .toThrow('TMUXIFIER_HOST_RUNNER must be "direct" or "user-manager"');
});
```

Use the file's existing `cwd` fixture helper.

- [ ] **Step 2: Run** `npx vitest run test/config.test.js -t hostRunner`. Expected: FAIL (undefined / no throw).
- [ ] **Step 3: Implement.** Default `hostRunner: 'direct'`; map `e.TMUXIFIER_HOST_RUNNER`; trim and lower-case; an empty value is the default; any other value throws the exact message above. It throws, unlike `localShell`'s coercion, because a typo here must not silently run unsandboxed-style behaviour under a sandboxing unit.
- [ ] **Step 4: Run** `npx vitest run test/config.test.js`. Expected: PASS.
- [ ] **Step 5: Document.** `.env.example`: a commented `#TMUXIFIER_HOST_RUNNER=direct` with two lines saying the shipped unit sets `user-manager` and that it belongs in the unit, not here. `docs/configuration.md`: one row in the knob table.
- [ ] **Step 6: Commit** `feat(config): hostRunner knob selects direct or user-manager local execution`.

---

### Task 3: `hostRunner.js`

**Files:**
- Create: `src/server/hostRunner.js`
- Test: `test/hostRunner.test.js`

**Interfaces:**
- Produces:

```js
export const HOST_RUNNER_DOWN =
  'the host runner is not reachable: enable lingering for the service user (loginctl enable-linger) and keep the "host access" block in the unit';
export function buildHostRunArgv(argv, { unit, pipe = false, forking = false, leaveResident = false, cwd, env = {} } = {})
  // -> ['systemd-run', string[]]
export function buildHostStopArgv(unit, { leaveResident = false } = {})
  // -> ['systemctl', ['--user', 'stop', unit]]  |  ['systemctl', ['--user', 'kill', '--kill-whom=main', unit]]
export function createHostRunner({ spawn = nodeSpawn, home = os.homedir(), newUnit = defaultUnitName } = {})
  // -> { start(argv, { forking, env }) -> Promise<void>            rejects Error(HOST_RUNNER_DOWN) or Error(stderr tail)
  //      run(script, { timeout, leaveResident })      -> Promise<{ code, stdout, stderr }>   never rejects
  //      runStdin(script, input, { timeout, leaveResident }) -> Promise<{ code, stdout, stderr }>   never rejects
  //      exec(cmd, args, { cwd, timeoutMs })          -> Promise<{ code: 0, stdout }>        rejects Error like apkBuild's defaultRun
  //      pipe(script, { leaveResident })              -> the same object sshPipe returns }
```

`run`/`runStdin` mirror `runLocalShellScript`/`runLocalScriptStdin` in `localShellActions.js` (same result shape, same "kill and settle" on timeout). `pipe` mirrors `sshPipe(['-c', script], { cmd: '/bin/sh' })` in `sshRun.js`: read that function and return the same shape.

- [ ] **Step 1: Write the failing builder tests:**

```js
test('buildHostRunArgv: a transient service of the user manager, never a scope', () => {
  const [cmd, args] = buildHostRunArgv(['/bin/sh', '-c', 'true'], { unit: 'tmuxifier-host-ab12', pipe: true, cwd: '/home/u' });
  expect(cmd).toBe('systemd-run');
  expect(args).not.toContain('--scope');
  expect(args.slice(0, 4)).toEqual(['--user', '--collect', '--quiet', '--unit=tmuxifier-host-ab12']);
  expect(args).toContain('--pipe');
  expect(args).toContain('--wait');
  expect(args).toContain('--working-directory=/home/u');
  expect(args.slice(args.indexOf('--') + 1)).toEqual(['/bin/sh', '-c', 'true']);
});
test('buildHostRunArgv: forking and leaveResident map to their properties', () => {
  const [, a] = buildHostRunArgv(['tmux'], { unit: 'u', forking: true });
  expect(a).toContain('Type=forking');
  const [, b] = buildHostRunArgv(['/bin/sh'], { unit: 'u', pipe: true, leaveResident: true });
  expect(b).toContain('KillMode=process');
  expect(a).not.toContain('KillMode=process');
});
test('buildHostRunArgv: env pairs become --setenv, and a bad name is refused', () => {
  const [, a] = buildHostRunArgv(['x'], { unit: 'u', env: { LANG: 'C.UTF-8' } });
  expect(a).toContain('--setenv=LANG=C.UTF-8');
  expect(() => buildHostRunArgv(['x'], { unit: 'u', env: { 'A B': '1' } })).toThrow('invalid env name');
});
test('buildHostRunArgv: a unit name outside [a-z0-9-] is refused', () => {
  expect(() => buildHostRunArgv(['x'], { unit: 'a;b' })).toThrow('invalid unit name');
});
test('buildHostStopArgv: stop takes the cgroup, the resident form only the main process', () => {
  expect(buildHostStopArgv('u')).toEqual(['systemctl', ['--user', 'stop', 'u']]);
  expect(buildHostStopArgv('u', { leaveResident: true })).toEqual(['systemctl', ['--user', 'kill', '--kill-whom=main', 'u']]);
});
```

Properties are passed as `-p`, `<Name=Value>` pairs. Env names must match `/^[A-Za-z_][A-Za-z0-9_]*$/`; unit names `/^[a-z0-9-]{1,64}$/`.

- [ ] **Step 2: Write the failing runner tests** with a fake `spawn` that records `[cmd, args]` and returns a scriptable child (stdout, stderr, exit code, never-exits):

```js
test('run: resolves the script result shape', …)            // { code: 3, stdout: 'o', stderr: 'e' }
test('runStdin: writes the input to the child and ends stdin', …)
test('run: a timeout stops the unit and settles with code 1', …)
  // after the timer: a second spawn call equal to buildHostStopArgv(<the unit of the first call>), and the promise is settled
test('run: leaveResident times out with kill --kill-whom=main, not stop', …)
test('run: "Failed to connect to user scope bus" becomes HOST_RUNNER_DOWN in stderr, code 1', …)
test('start: rejects with HOST_RUNNER_DOWN on the same stderr', …)
test('exec: rejects "<basename> failed: timed out after N min" on timeout, resolves { code: 0, stdout } with stderr appended', …)
test('each call gets its own unit name', …)
```

- [ ] **Step 3: Run** `npx vitest run test/hostRunner.test.js`. Expected: FAIL, module not found.
- [ ] **Step 4: Implement.** `defaultUnitName` is `tmuxifier-host-` plus 8 hex chars from `crypto.randomBytes`. The bus-down match is `/Failed to connect to (user scope )?bus/`. The module's header comment states the two forms, why a scope is never used (F4), and that this is the only file that builds `systemd-run --user`.
- [ ] **Step 5: Run** `npx vitest run test/hostRunner.test.js`. Expected: PASS.
- [ ] **Step 6: Commit** `feat(host-runner): transient user-manager services as the way out of the sandbox`.

---

### Task 4: The Host Shell is created outside and attached only

**Files:**
- Modify: `src/server/localTmuxScope.js`, `src/server/sessions.js:157-170`, `src/server/server.js` (`/term` local branch near 2575-2590)
- Test: `test/localTmuxScope.test.js`, `test/sessions.test.js`, `test/server.ws.integration.test.js`

**Interfaces:**
- Consumes: `createHostRunner().start(argv, { forking })`, `HOST_RUNNER_DOWN` (Task 3).
- Produces:

```js
export function buildNewSessionArgv(session, shell)      // ['tmux', ['-u','new-session','-d','-s',session, …'exec zsh'|'exec bash']]
export function createLocalTmuxScope({ session = 'local', exec, env, log, mode = 'direct', hostRunner = null })
  // ensure(shell) -> Promise<{ created: boolean, error?: string }>     error only in user-manager mode
sessions.openLocal({ key, shell, size, attachOnly = false })
```

- [ ] **Step 1: Failing tests, `test/localTmuxScope.test.js`:**

```js
test('user-manager: a missing session is created through the host runner as a forking service', async () => {
  const started = [];
  const scope = createLocalTmuxScope({
    mode: 'user-manager',
    exec: async () => { throw new Error('no session'); },
    hostRunner: { start: async (argv, opts) => { started.push([argv, opts]); } },
  });
  expect(await scope.ensure('omz')).toEqual({ created: true });
  expect(started).toEqual([[['tmux', '-u', 'new-session', '-d', '-s', 'local', 'exec zsh'], { forking: true }]]);
});
test('user-manager: a runner failure is reported, never swallowed, and systemd-run --scope is never tried', async () => {
  const calls = [];
  const scope = createLocalTmuxScope({
    mode: 'user-manager',
    exec: async (cmd, args) => { calls.push(cmd); throw new Error('no session'); },
    hostRunner: { start: async () => { throw new Error(HOST_RUNNER_DOWN); } },
  });
  expect(await scope.ensure('none')).toEqual({ created: false, error: HOST_RUNNER_DOWN });
  expect(calls).toEqual(['tmux']);
});
test('user-manager: an existing session needs no runner', …)   // { created: false }, start not called
test('direct: unchanged', …)   // the file's existing ensure tests still pass with no mode argument
```

- [ ] **Step 2: Failing test, `test/sessions.test.js`:** with the injected `spawn`, `openLocal({ key, shell: 'omz', size, attachOnly: true })` spawns `tmux` with exactly `['-u', 'attach-session', '-t', '=local']` (no `new-session`, no shell command); without `attachOnly` the argv is today's `['-u', 'new-session', '-A', '-s', 'local', 'exec zsh']`.
- [ ] **Step 3: Failing test, `test/server.ws.integration.test.js`:** build the server with `config.hostRunner = 'user-manager'` and a `localTmuxScope` whose `ensure` resolves `{ created: false, error: HOST_RUNNER_DOWN }`; open `/term?box=__local__`. Expect one text message equal to `HOST_RUNNER_DOWN` followed by close code `1008` with reason `host shell unavailable`, and `sessions.openLocal` never called. Follow the file's existing `setting up` refusal test for the harness.
- [ ] **Step 4: Run the three files.** Expected: the new tests FAIL.
- [ ] **Step 5: Implement.** In `localTmuxScope.js`, `direct` mode keeps `buildScopedNewSessionArgv` and its catch-and-log exactly; `user-manager` mode calls `hostRunner.start(['tmux', ...buildNewSessionArgv(...)[1]], { forking: true })`, and on rejection returns the error's message. Update the header comment: the scope is the root form, the transient service is the sandboxed form, and why (F4, F5). In `server.js`: when `config.hostRunner === 'user-manager'`, an `ensure` result with `error` sends the line and closes `1008 'host shell unavailable'`; otherwise `openLocal` gets `attachOnly: true`. The `direct` path is untouched.
- [ ] **Step 6: Run** `npx vitest run test/localTmuxScope.test.js test/sessions.test.js test/server.ws.integration.test.js`. Expected: PASS.
- [ ] **Step 7: Commit** `feat(host-shell): create the session through the host runner and attach only, in user-manager mode`.

---

### Task 5: Home-touching local transports

**Files:**
- Modify: `src/server/localShellActions.js` (`createLocalShellActions`, line 94 on), `src/server/localAgent.js:95-116`
- Test: `test/localShellActions.test.js`, `test/localAgent.test.js`

**Interfaces:**
- Consumes: `hostRunner.run`, `.runStdin`, `.pipe` (Task 3).
- Produces: `createLocalShellActions({ …, homeRun = run, homeRunStdin = runStdin, homePipe })` and `createLocalAgentSampler({ home, runTmux, runSweep, hasReporter = (home) => fs.existsSync(<reporter path>) })`. `homePipe` defaults to today's `pipe(['-c', script], { cmd: '/bin/sh', env })`, re-expressed as `(script, opts) => …`.

Which transport each action uses:

| Action | Transport | `leaveResident` |
|---|---|---|
| `paneSnapshot`, `selectWindow` | `run` (unchanged) | |
| `ensureReady` | `homeRun` | no |
| hooks, OpenCode plugin, OSC reporter pushers | `homeRunStdin` | no |
| voice-link pusher | `homeRunStdin` | **yes** |
| `openAudioSink` | `homePipe` | **yes** |

- [ ] **Step 1: Failing tests, `test/localShellActions.test.js`:** construct with four recording fakes (`run`, `runStdin`, `homeRun`, `homeRunStdin`) and a recording `homePipe`. Assert: `paneSnapshot()` and `selectWindow()` call only `run`; `ensureReady('omz')` calls only `homeRun`; `installAgentHooks()`, `installOpencodePlugin()`, `installOscReporter()` call only `homeRunStdin` with an options object whose `leaveResident` is not `true`; `installVoiceLink()` calls `homeRunStdin` with `leaveResident: true`; `openAudioSink()` calls `homePipe(buildVoiceWriterRemote(), { leaveResident: true })`. One more: with no `home*` arguments, the home actions use `run`/`runStdin` (today's behaviour).
- [ ] **Step 2: Failing tests, `test/localAgent.test.js`:** `hasReporter: () => false` means `runSweep` is never called; `hasReporter: () => true` means it is called once per `sample()`; the default still reads the file from `home` (existing tests stay green).
- [ ] **Step 2b: Failing test, `test/server.test.js`:** with `config.hostRunner = 'user-manager'` and a `localShellActions.ensureReady` that throws `Error('zsh: not found')`, `PATCH /api/local-shell { shell: 'omz' }` answers 400 with `error` equal to `zsh: not found. The Host Shell user is not root: install the missing package as root (zsh, git, curl), then retry.` In `direct` mode the same failure answers 400 `zsh: not found`, as today.
- [ ] **Step 3: Run the files.** Expected: new tests FAIL.
- [ ] **Step 4: Implement.** No behaviour change when the new arguments are absent; the appended sentence lives in the route's existing catch (`server.js:2509-2512`).
- [ ] **Step 5: Run** `npx vitest run test/localShellActions.test.js test/localAgent.test.js test/localShellPane.test.js test/server.test.js`. Expected: PASS.
- [ ] **Step 6: Commit** `refactor(host-shell): home-touching local actions take their own transport`.

---

### Task 6: The shell choice leaves `config.json`

**Files:**
- Create: `src/server/localShellStore.js`
- Modify: `src/server/server.js:2502-2518` (drop the `upsertConfigFile` import if nothing else uses it), `src/server/index.js`
- Test: `test/localShellStore.test.js`, `test/server.test.js`

**Interfaces:**
- Produces:

```js
export function createLocalShellStore({ dataDir })
  // read()  -> 'none' | 'omz' | 'omb' | null     sync; null when the file is absent, corrupt, or holds anything else
  // write(shell) -> void                         sync; throws on a value outside the three; atomic, 0o600 via jsonFile.js
```

File: `data/local-shell.json`, content `{ "shell": "omz" }`. `buildServer` gains `localShellStore`. Also `export function initialShell(store, configured)`: the store's value, else `configured`.

- [ ] **Step 1: Failing tests, `test/localShellStore.test.js`** (temp dir): `initialShell` returns `'omz'` for an empty store and `configured = 'omz'` (an upgraded install whose choice is still in `config.json`), and the store's `'omb'` over `configured = 'omz'` once one was written; absent file reads `null`; `write('omz')` then `read()` is `'omz'` and the file mode is `0o600`; a file holding `{ "shell": "fish" }` reads `null`; `write('fish')` throws `invalid shell`; a corrupt file reads `null` and is quarantined (`local-shell.json.corrupt-*` exists).
- [ ] **Step 2: Failing tests, `test/server.test.js`:** `PATCH /api/local-shell { shell: 'omb' }` with an injected store calls `write('omb')`, sets `config.localShell`, and leaves `config.configPath` untouched (assert the file does not exist afterwards); a store whose `write` throws answers 500 `could not save config`. Replace the file's existing assertion that the route writes `config.json`.
- [ ] **Step 3: Run both.** Expected: FAIL.
- [ ] **Step 4: Implement.** In `index.js`, right after the store is built: `config.localShell = initialShell(localShellStore, config.localShell)` (so a `localShell` in `config.json` or the default stays the fallback), and pass the store to `buildServer`. Not debounced, so no shutdown wiring.
- [ ] **Step 5: Run** `npx vitest run test/localShellStore.test.js test/server.test.js test/configFile.test.js`. Expected: PASS (`configFile.test.js` untouched: `upsertConfigFile` stays exported).
- [ ] **Step 6: Commit** `feat(host-shell): the shell choice is stored under data/, the server no longer writes config.json`.

---

### Task 7: Voice install never runs apt as a non-root user

**Files:**
- Modify: `src/server/voiceInstall.js:104-116` and `createVoiceInstallManager`'s parameters
- Test: `test/voiceInstall.test.js`

**Interfaces:**
- Produces: `createVoiceInstallManager({ …, isRoot = () => process.getuid?.() === 0 })`.

- [ ] **Step 1: Failing tests:** with `isRoot: () => false` and a `run` whose `cmake --version` rejects, the job ends `error` with exactly `cmake is not installed. Install it as root, then retry: apt-get install -y cmake`, and `run` was never called with `apt-get`. With `isRoot: () => true` the existing apt test is unchanged. With `cmake` present, `isRoot` is irrelevant.
- [ ] **Step 2: Run** `npx vitest run test/voiceInstall.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement**, and add one sentence to the file's SECURITY header.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `fix(voice): the install job no longer runs apt-get unless the server is root`.

---

### Task 8: Wiring by mode, and the APK build

**Files:**
- Modify: `src/server/index.js` (lines 86-125, 370-374, 544), `src/server/apkBuild.js` (header comment only)
- Test: `test/apkBuild.test.js`, `test/startupConfig.test.js`

**Interfaces:**
- Consumes: everything from Tasks 2–6.
- Produces: in `index.js`, one block:

```js
const hostRunner = config.hostRunner === 'user-manager' ? createHostRunner() : null;
```

and, when it is non-null: `createLocalTmuxScope({ mode: 'user-manager', hostRunner })`; `createLocalShellActions({ homeRun: hostRunner.run, homeRunStdin: hostRunner.runStdin, homePipe: hostRunner.pipe })`; `createLocalAgentSampler({ hasReporter: () => true, runSweep: throttled })` where `throttled` runs `hostRunner.run('[ -f "$HOME/.tmuxifier-osc/reporter.py" ] && exec python3 "$HOME/.tmuxifier-osc/reporter.py" sweep', { timeout: 5000 })` at most once per 30 000 ms and resolves at once otherwise; `createApkBuildManager({ …, run: apkRun })` where `apkRun` calls `hostRunner.exec` and rewrites a `HOST_RUNNER_DOWN` rejection to `the APK build needs the unit's "host access" block. Build by hand: cd android && ./gradlew --no-daemon assembleRelease`.

- [ ] **Step 1: Extract two small pure helpers** so the wiring is testable without booting the server, in `hostRunner.js`: `throttle(fn, ms, now = Date.now)` and `apkRunVia(hostRunner)`. Failing tests in `test/hostRunner.test.js`: `throttle` calls through on the first call, resolves without calling within the window, calls again after it (injected clock); `apkRunVia` forwards `(cmd, args, { cwd, timeoutMs })` to `exec` and maps `HOST_RUNNER_DOWN` to the exact line above while passing any other rejection through.
- [ ] **Step 1b: The replaced marker directory.** `createLocalMarkWatch` (`src/server/agentWatch.js:282`) already detects a removed-and-recreated directory through its held fd. Give it an optional `onReplaced` callback called at that point, at most once per watch. Failing test in the file that already tests this watch: the callback fires once when the directory is replaced twice, and never when it is absent from the arguments. `index.js` passes it only in `user-manager` mode, logging `[tmuxifier] ~/.tmuxifier-agent was replaced; under the sandbox the server keeps reading the old one until it is restarted`. If Task 1 Step 4b showed the sandboxed server never sees the replacement at all, keep the callback and add the limit to the module header and to `docs/terminal.md` instead of expecting the log.
- [ ] **Step 2: Failing test, `test/apkBuild.test.js`:** a manager whose `run` rejects with that line ends the job `error` with that line in `error` (the manager already records `err.message`; this pins it).
- [ ] **Step 3: Run.** Expected: FAIL for the helpers.
- [ ] **Step 4: Implement the helpers and the `index.js` block.** `direct` mode constructs everything exactly as today (no new arguments passed).
- [ ] **Step 5: Run** `npx vitest run test/hostRunner.test.js test/apkBuild.test.js test/startupConfig.test.js`, then `npm test`. Expected: PASS, full suite green.
- [ ] **Step 6: Boot check in both modes** from the worktree, on a spare port with a temp data dir (never the live port):

```bash
TMUXIFIER_PORT=7443 TMUXIFIER_DATA_DIR=$(mktemp -d) TMUXIFIER_AGENT_MAIL=off env -u TMUX -u TMUX_PANE node src/server/index.js &   # direct
# expect: listens; GET / answers 200; kill it by its pid
TMUXIFIER_HOST_RUNNER=bogus node src/server/index.js   # expect: exits non-zero with the Task 2 message
```

- [ ] **Step 7: Commit** `feat(server): wire the host runner by mode; the APK build runs outside the sandbox`.

---

### Task 9: The shipped unit

**Files:**
- Rewrite: `deploy/tmuxifier.service`
- Test: `test/deployUnit.test.js`

**Interfaces:**
- Consumes: Task 1's facts file (the lines marked ◆ below are set from it).

The unit, with `tmuxifier`, `1001` and `/opt/tmuxifier` as the placeholders the install steps substitute:

```ini
[Service]
Type=simple
User=tmuxifier
WorkingDirectory=/opt/tmuxifier
Environment=HOME=/home/tmuxifier
Environment=TMUXIFIER_HOST_RUNNER=user-manager
ExecStart=/usr/bin/node /opt/tmuxifier/src/server/index.js
Restart=on-failure
RestartSec=2
UMask=0077

# --- sandbox ---
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/opt/tmuxifier/data
ReadWritePaths=-/opt/tmuxifier/vendor/whisper
ProtectHome=tmpfs
BindPaths=/home/tmuxifier/.ssh
BindPaths=-/home/tmuxifier/.tmuxifier-uploads
BindReadOnlyPaths=-/home/tmuxifier/.tmuxifier-agent
BindReadOnlyPaths=-/home/tmuxifier/.codex/auth.json
PrivateTmp=true
PrivateDevices=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectKernelLogs=true
ProtectControlGroups=true
ProtectClock=true
ProtectHostname=true
RestrictSUIDSGID=true
LockPersonality=true
RestrictRealtime=true
RestrictNamespaces=true
CapabilityBoundingSet=
AmbientCapabilities=
SystemCallFilter=@system-service
SystemCallErrorNumber=EPERM
SystemCallArchitectures=native
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK        # ◆ AF_NETLINK only if U2 needs it
ProtectProc=invisible
# MemoryDenyWriteExecute is deliberately absent: it kills Node's JIT.

# --- host access: BEGIN (delete through END for a server with no way out; the Host Shell and the APK build stop working) ---
Environment=XDG_RUNTIME_DIR=/run/user/1001
BindReadOnlyPaths=/run/user/1001/systemd/private                    # ◆ plus /run/user/1001/bus if U1 needs both
BindPaths=/tmp/tmux-1001                                            # ◆ with the U3 mechanism on the line above it
# --- host access: END ---
```

Keep the `[Unit]` and `[Install]` sections and the header's install comment; systemd does not allow trailing comments on a directive line, so the ◆ notes become comment lines above.

- [ ] **Step 1: Write the failing test, `test/deployUnit.test.js`.** Parse the file into `[name, value]` pairs under `[Service]` (ignore comments and blank lines). Assert: `User` is not `root`; `NoNewPrivileges=true`; `ProtectSystem=strict`; `ProtectHome=tmpfs`; the set of `ReadWritePaths` values is exactly `{'/opt/tmuxifier/data', '-/opt/tmuxifier/vendor/whisper'}`; no directive named `MemoryDenyWriteExecute`; `CapabilityBoundingSet` is empty; `Environment` contains `TMUXIFIER_HOST_RUNNER=user-manager`; the file contains the `host access: BEGIN` and `host access: END` marker lines in that order; every directive naming `/run/user/` or `/tmp/tmux-` lies between the markers; no line outside a comment contains a `#` after a value.
- [ ] **Step 2: Run** `npx vitest run test/deployUnit.test.js`. Expected: FAIL (the current unit is `User=root`).
- [ ] **Step 3: Write the unit.**
- [ ] **Step 4: Verify the file parses as systemd reads it:** `systemd-analyze verify deploy/tmuxifier.service` (it will warn that the user and paths do not exist; it must not report an unknown directive or a syntax error).
- [ ] **Step 5: Run the test.** Expected: PASS.
- [ ] **Step 6: Commit** `feat(deploy): the sample unit runs the server as a non-root, sandboxed service`.

---

### Task 10: Documentation

**Files:**
- Modify: `docs/DEPLOY.md` ("What lives where", "SSH access to your boxes", "Install the service", "Updating an existing deployment"), `docs/terminal.md` (Host Shell), `docs/configuration.md`, `README.md`, `CLAUDE.md`, `AGENTS.md`

- [ ] **Step 1: `docs/DEPLOY.md`.** New section "Install the service" in this order: create the user (`useradd -m -s /bin/bash tmuxifier`, a password, `usermod -aG sudo`); `loginctl enable-linger tmuxifier`; `install -d -m 700 -o tmuxifier -g tmuxifier` for `~/.ssh`, `~/.tmuxifier-agent`, `~/.tmuxifier-uploads`; the sshd rule (`DenyUsers tmuxifier`, reload sshd) and why; ownership of the checkout; substitute the user, uid (`id -u tmuxifier`) and path in the unit; install, enable, start. Then "What the sandbox protects" with the spec's table, word for word in meaning. Then "Verify":

```bash
P=$(systemctl show tmuxifier -p MainPID --value)
grep -E 'Uid|NoNewPrivs|CapBnd|Seccomp:' /proc/$P/status   # Uid not 0, NoNewPrivs 1, CapBnd 0…0, Seccomp 2
systemd-analyze security tmuxifier | tail -1                # about 1.5
```

Then "Running without host access" (delete the marked block; what stops working; `npm run setup-voice` and `gradlew` by hand). Then "Moving a root install" (copy the key and `known_hosts`, files `.env` names by path move into the repo folder, chown, swap the unit; keep the old unit for rollback). State the rule: a config value that names a file must name one inside the repo folder. Change the `scp … root@<tmuxifier-host>` example to the service user's home. Note that an existing root install needs none of this to keep working.
- [ ] **Step 2: `docs/terminal.md`.** The Host Shell is the service user's shell; `sudo -i` for root; why the password matters; the line shown when it cannot start.
- [ ] **Step 3: `CLAUDE.md` and `AGENTS.md`** (kept in sync). Data table: `local-shell.json`. Core: `hostRunner.js` (the only builder of `systemd-run --user`; two forms; fail closed), `localShellStore.js`. Update the `localTmuxScope.js`, `localShellActions.js`, `sessions.js` `openLocal`, `voiceInstall.js`, `apkBuild.js` entries. One new load-bearing rule: **"What leaves the sandbox goes through `hostRunner.js`, and nothing falls back."** with the F4/F5 reason and the two `leaveResident` call sites. Security notes: the sandbox paragraph and its limits. Commands/Shipping: the restart line stays `sudo systemctl restart tmuxifier`.
- [ ] **Step 4: `README.md`.** Two sentences in the security section, linking to DEPLOY.
- [ ] **Step 5: PII check and commit.** `git diff --cached` read for real host names, IPs, user names; then `docs: the sandboxed service, its limits, and how to move a root install`.

---

### Task 11: Candidate on the live app, still as root

The code must be proven harmless under the old unit before the unit changes. Follows the repo's "validated on live before merge" flow.

- [ ] **Step 1:** `npm test` and `npm run test:e2e` in the worktree. Expected: green apart from the known e2e failure on main.
- [ ] **Step 2:** Confirm no job is `running` (setup, provision, lifecycle, fleet, voice-install, apk-build) and that no peer session has a candidate on live.
- [ ] **Step 3:** `npm run build` in the worktree; `rsync -a --delete <worktree>/dist/ /opt/tmuxifier/dist/` and the changed `src/server/` files; restart in the same command; wait for 200 with a real retry loop; fetch one hashed asset and check its content type.
- [ ] **Step 4: Regression walk in `direct` mode:** Host Shell opens and survives a restart; change the Host Shell's shell in Settings and confirm `data/local-shell.json` appears and `config.json` is unchanged; a box terminal; agent state on the Host Shell row.
- [ ] **Step 5:** Report to the operator and wait for their go-ahead before Task 12.

---

### Task 12: Move the operator's instance

Root steps, run from the current (root) session. Every step that changes the host is announced first; steps marked **operator** need the operator's hands.

- [ ] **Step 1: Inventory, not memory.** List what in `/root` the Host Shell and Claude sessions use, and write the list into the facts file's "migration inventory" section (no real names in the committed text; categories and counts): agent config and credentials (`.claude/`, `.claude.json`, `.codex/`, `.config/opencode`, `.config/gh`, `.gitconfig`, git credentials), shell files (`.zshrc`, `.bashrc`, `.profile`, the framework directory, `.tmux.conf`), `~/.local/bin` and any npm global prefix, the Gradle cache, the `.tmuxifier-*` directories, project directories outside `/opt`. Then `grep -rIl '/root' <each config file>` to find absolute paths that must change. Also list every `.env` value that is a path under `/root`.
- [ ] **Step 2: Create the user.** `useradd -m -s <root's current shell> tmuxifier`; `usermod -aG sudo tmuxifier`; `loginctl enable-linger tmuxifier`. **operator:** `! passwd tmuxifier`.
- [ ] **Step 3: sudo and sshd.** `/etc/sudoers.d/tmuxifier-restart` containing exactly `tmuxifier ALL=(root) NOPASSWD: /usr/bin/systemctl restart tmuxifier` (mode 0440, checked with `visudo -cf`). `DenyUsers tmuxifier` in an sshd drop-in, `sshd -t`, reload. Confirm an admin login still works before closing anything.
- [ ] **Step 4: Copy, never move.** The SSH key pair, `known_hosts` and `config` into `/home/tmuxifier/.ssh` (0700/0600, owned by the user). The inventory from Step 1 into the new home, then fix the `/root` paths found. The `.env`-named files into the repo folder (gitignored) with `.env` updated. Create `~/.tmuxifier-agent` and `~/.tmuxifier-uploads`.
- [ ] **Step 5: Ownership and suites.** `chown -R tmuxifier: /opt/tmuxifier`. As the user: `npm test`. Fix what Task 1's U4 list predicted; anything new stops the migration.
- [ ] **Step 6: Prove the user reaches the fleet** before touching the service: as the user, `ssh -o BatchMode=yes <one box> true` for three boxes.
- [ ] **Step 7: Swap the unit.** No job running. `cp /etc/systemd/system/tmuxifier.service /etc/systemd/system/tmuxifier.service.root-bak`; install the new unit with the real uid and paths; `systemctl daemon-reload && systemctl restart tmuxifier`; wait for 200 with a retry loop; run DEPLOY's Verify block.
- [ ] **Step 8: Live walk (operator in the browser, executor watching logs).** Sign in by each method in use; a box terminal; the Host Shell is `tmuxifier`, `sudo -i` asks for the password and works, `sudo -n true` is refused, the session survives `sudo systemctl restart tmuxifier`; a setup job on the test box; a fleet command; an upload pasted into a box and into the Host Shell; dictation; agent state for a Claude session started in the new Host Shell, and a mail thread between two boxes; a Proxmox status read; the MCP server from a Claude session in the new Host Shell, including `add_box` then removing that box in the browser; the phone app and one push; change the Host Shell's shell in Settings. Record each as pass or fail in the facts file's "live walk" section.
- [ ] **Step 9: Rollback, if any walk item fails and is not fixed on the branch:** `cp tmuxifier.service.root-bak tmuxifier.service && systemctl daemon-reload && systemctl restart tmuxifier`. Root reads everything the user owns; root's SSH files were never removed.
- [ ] **Step 10: Tell the operator what is left as root.** The old Host Shell's tmux server and the sessions in it (including the one doing this migration) keep running as root and are reachable only from a root shell until closed. After a week without rollback, and only on the operator's word: remove root's copy of the key and the agent logins, and the `.root-bak` unit.

---

### Task 13: Merge and ship

- [ ] **Step 1:** Whole-branch review (superpowers:requesting-code-review), fix what it finds, rerun `npm test`.
- [ ] **Step 2:** Merge to main and run the shipping checklist in `CLAUDE.md` (version bump, build, restart as the checklist says, health check gated on 200, PII scrub of the staged diff, tag, push, release). The restart is now `sudo systemctl restart tmuxifier` from a non-root session, which is the sudoers line from Task 12.
- [ ] **Step 3:** Update the memory notes: the service user and its home, that sessions are no longer root, the rollback unit's location, and what remains for the operator.
