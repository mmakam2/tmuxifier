import { spawn as nodeSpawn } from 'node:child_process';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

// The way out of the server's sandbox.
//
// Under the sandboxed unit a direct child of the server is confined: read-only
// filesystem, no sudo. Some local work must not be (creating the Host Shell's
// tmux session, scripts that write the service user's home, the Android
// build). This module runs those as a TRANSIENT SERVICE of the service user's
// own systemd manager (`systemd-run --user`), which lives outside the sandbox.
// It is the only file that builds `systemd-run --user`, and it runs fixed argv
// only: a script the server already builds, or a constant. No request value
// reaches a systemd-run argument; the unit name and every env name are
// validated here, immediately before they are used.
//
// Never `--scope` (measured fact F4): a scope moves only the cgroup, so what it
// starts keeps the sandbox's mount namespace, NoNewPrivs and read-only home. A
// transient service does not.
//
// Two forms, chosen per call site:
//   - default: the script runs to completion and the unit's cgroup dies with
//     its main process, taking everything the script started with it.
//     Stopping it is `systemctl --user stop <unit>`.
//   - leaveResident (`-p KillMode=process`): a process the script backgrounded
//     survives the unit. Exactly the voice link's installer (its resident
//     silence feeder) and its audio writer (forks its successor) use it.
//     Stopping it is `systemctl --user kill --kill-whom=main <unit>`, which
//     stops only the main process, so a timeout there leaves the resident
//     process alone by design.
//
// A timeout, and pipe().kill(), stop the UNIT, not only the systemd-run client:
// killing the client leaves the unit running. Both then settle at once, as
// runLocalScriptStdin does (waiting for 'close' would hang on a grandchild
// holding the inherited stdout).
//
// Fail closed. When the user manager cannot be reached (lingering not enabled,
// the manager's socket not visible) systemd-run prints "Failed to connect to
// user scope bus ..." and nothing falls back to a direct run: the failure is
// the one HOST_RUNNER_DOWN line, which names the manual step.
//
// start() is bounded too (START_TIMEOUT_MS): on expiry the unit is stopped and
// the client killed, as for run's timeout, and the start rejects.
//
// Every unit that runs a script or command (run, runStdin, exec, pipe) also
// carries LogLevelMax=notice: each call otherwise writes two or three lines to
// the user's journal, and one caller runs every 30 s. start() does not.
// run and exec hand the child an empty stdin (a script that reaches a password
// prompt as a non-root user fails at once instead of blocking); runStdin and
// pipe keep a writable one.

// The restart is part of the step: the unit binds the manager's sockets when it
// starts, and a "-" bind of a socket that was absent then (lingering off, or
// the manager restarted since) stays absent inside until the service restarts.
export const HOST_RUNNER_DOWN =
  'the host runner is not reachable: enable lingering for the service user (loginctl enable-linger), keep the "host access" block in the unit, then restart the service';

const BUS_DOWN_RE = /Failed to connect to (user scope )?bus/;
const UNIT_RE = /^[a-z0-9-]{1,64}$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const SCRIPT_TIMEOUT_MS = 120000; // as localShellActions' SETUP_TIMEOUT_MS
const EXEC_TIMEOUT_MS = 20 * 60 * 1000; // as apkBuild's STEP_TIMEOUT_MS
const SCRIPT_CAPTURE = 1024 * 1024; // as execFile's maxBuffer in runLocalShellScript
const EXEC_CAPTURE = 16 * 1024 * 1024; // as apkBuild's defaultRun
const START_CAPTURE = 64 * 1024;
// A hung user manager must not hold the Host Shell's shared ensure(), and every
// open waiting on it, until systemd's own start timeout.
const START_TIMEOUT_MS = 30000;
const HOST_START_TIMED_OUT = 'the host runner did not start the unit within 30 s';
const PIPE_STDERR_CAP = 4096; // as sshPipe
const ERROR_DETAIL_CHARS = 800; // as apkBuild's defaultRun

// The line an APK build ends with when the user manager cannot be reached. The
// Android build is the one caller that has a manual fallback worth naming: the
// operator can run Gradle by hand, which HOST_RUNNER_DOWN's own wording (about
// lingering) does not say.
export const APK_HOST_RUNNER_DOWN =
  'the APK build needs the unit\'s "host access" block. Build by hand: cd android && ./gradlew --no-daemon assembleRelease';

// The Host Shell's OSC reporter sweep, run through the host runner. A constant:
// no request value reaches it. An `if`, not `[ -f … ] && exec …`: with no reporter
// installed the `&&` list exits 1, and systemd logs every such unit as a failure
// at warning level (which LogLevelMax=notice does not hide), every 30 s forever.
// Nothing to sweep is a success.
export const SWEEP_SCRIPT =
  'if [ -f "$HOME/.tmuxifier-osc/reporter.py" ]; then exec python3 "$HOME/.tmuxifier-osc/reporter.py" sweep; fi';

// `fn` at most once per `ms`, measured from the start of the last call that was
// let through; any call inside the window resolves at once, with undefined,
// without calling. A call still in flight does not reopen the window, and a
// failed one has used it up. The clock is injectable.
export function throttle(fn, ms, now = Date.now) {
  let last = null;
  return async (...args) => {
    const t = now();
    if (last !== null && t - last < ms) return undefined;
    last = t;
    return fn(...args);
  };
}

// apkBuild.js's `run(cmd, args, { cwd, env, timeoutMs })` over the host runner.
// The runner's `exec` takes no env (the unit gets the user manager's own), so
// it is not forwarded. An unreachable user manager becomes the one line that
// names the manual step; any other rejection is exec's own and passes through.
export function apkRunVia(hostRunner) {
  return async (cmd, args, { cwd, timeoutMs } = {}) => {
    try {
      return await hostRunner.exec(cmd, args, { cwd, timeoutMs });
    } catch (err) {
      if (err?.message === HOST_RUNNER_DOWN) throw new Error(APK_HOST_RUNNER_DOWN);
      throw err;
    }
  };
}

// What index.js hands each construction site, decided once from config.hostRunner.
// 'direct' (the default): nothing, so every site is built exactly as before and a
// runner, if passed, is ignored. 'user-manager': the host runner reaches the Host
// Shell's tmux scope, localShellActions' home transports, the local sampler (the
// constant SWEEP_SCRIPT, at most once per 30 s) and the APK build. A pure
// function, so the one security-relevant wiring block is tested without booting
// the server. The clock is injectable for the sweep's throttle.
export function hostWiringFor({ mode, hostRunner, now = Date.now } = {}) {
  if (mode !== 'user-manager') return {};
  if (!hostRunner) throw new Error('user-manager mode needs a host runner');
  return {
    tmuxScope: { mode, hostRunner },
    shellActions: { homeRun: hostRunner.run, homeRunStdin: hostRunner.runStdin, homePipe: hostRunner.pipe },
    sampler: {
      hasReporter: () => true,
      runSweep: throttle(() => hostRunner.run(SWEEP_SCRIPT, { timeout: 5000 }), 30000, now),
    },
    apkBuild: { run: apkRunVia(hostRunner) },
  };
}

const defaultUnitName = () => `tmuxifier-host-${crypto.randomBytes(4).toString('hex')}`;

function assertUnit(unit) {
  if (typeof unit !== 'string' || !UNIT_RE.test(unit)) throw new Error('invalid unit name');
}

export function buildHostRunArgv(argv, { unit, pipe = false, forking = false, leaveResident = false, quiet = false, cwd, env = {} } = {}) {
  assertUnit(unit);
  if (!Array.isArray(argv) || argv.length === 0 || !argv.every((a) => typeof a === 'string')) throw new Error('invalid argv');
  const envArgs = [];
  for (const [name, value] of Object.entries(env)) {
    if (!ENV_NAME_RE.test(name)) throw new Error('invalid env name');
    envArgs.push(`--setenv=${name}=${value}`);
  }
  const props = [];
  if (forking) props.push('Type=forking');
  if (leaveResident) props.push('KillMode=process');
  if (quiet) props.push('LogLevelMax=notice');
  return ['systemd-run', [
    '--user', '--collect', '--quiet', `--unit=${unit}`,
    ...(pipe ? ['--pipe', '--wait'] : []),
    ...(cwd ? [`--working-directory=${cwd}`] : []),
    ...envArgs,
    ...props.flatMap((p) => ['-p', p]),
    '--',
    ...argv,
  ]];
}

export function buildHostStopArgv(unit, { leaveResident = false } = {}) {
  assertUnit(unit);
  return leaveResident
    ? ['systemctl', ['--user', 'kill', '--kill-whom=main', unit]]
    : ['systemctl', ['--user', 'stop', unit]];
}

const isDown = ({ code, stderr }) => code !== 0 && BUS_DOWN_RE.test(stderr);

export function createHostRunner({ spawn = nodeSpawn, home = os.homedir(), newUnit = defaultUnitName } = {}) {
  // Best effort: the unit may already be gone, and the caller has settled
  // either way.
  function stopUnit(unit, leaveResident) {
    try {
      const [cmd, args] = buildHostStopArgv(unit, { leaveResident });
      spawn(cmd, args, { stdio: 'ignore' }).on('error', () => {});
    } catch { /* nothing more to do */ }
  }

  // Runs one unit to completion and never rejects. `input === undefined`
  // means an empty stdin; otherwise stdin is written and ended. `timeout: 0`
  // means no timer. Resolves { code, stdout, stderr, timedOut }.
  function collect({ argv, pipe = false, forking = false, leaveResident = false, quiet = false, cwd = home, env }, { input, timeout, cap }) {
    return new Promise((resolve) => {
      let unit;
      let child;
      try {
        unit = newUnit();
        const [cmd, args] = buildHostRunArgv(argv, { unit, pipe, forking, leaveResident, quiet, cwd, env });
        child = spawn(cmd, args, { stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
      } catch (e) {
        resolve({ code: 1, stdout: '', stderr: String(e && e.message || e), timedOut: false });
        return;
      }
      let stdout = '';
      let stderr = '';
      let settled = false;
      let timer = null;
      const finish = (code, timedOut = false) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ code, stdout, stderr, timedOut });
      };
      if (timeout > 0) {
        timer = setTimeout(() => {
          stopUnit(unit, leaveResident);
          try { child.kill('SIGKILL'); } catch { /* already gone */ }
          finish(1, true);
        }, timeout);
      }
      const outDec = new StringDecoder('utf8');
      const errDec = new StringDecoder('utf8');
      child.stdout.on('data', (d) => { if (stdout.length < cap) stdout += outDec.write(d); });
      child.stderr.on('data', (d) => { if (stderr.length < cap) stderr += errDec.write(d); });
      child.on('error', (e) => { if (!stderr) stderr = String(e && e.message || e); finish(1); });
      child.on('close', (code) => finish(typeof code === 'number' ? code : 1));
      if (input !== undefined) {
        // A child that exits before reading must not become an unhandled EPIPE.
        child.stdin.on('error', () => {});
        child.stdin.end(input);
      }
    });
  }

  const scriptResult = (r) => ({
    code: isDown(r) ? 1 : r.code,
    stdout: r.stdout,
    stderr: isDown(r) ? HOST_RUNNER_DOWN : r.stderr,
  });

  const scriptSpec = (script, leaveResident) => ({ argv: ['/bin/sh', '-c', script], pipe: true, leaveResident, quiet: true });

  return {
    async start(argv, { forking = false, env } = {}) {
      const r = await collect({ argv, forking, env }, { timeout: START_TIMEOUT_MS, cap: START_CAPTURE });
      if (r.timedOut) throw new Error(HOST_START_TIMED_OUT);
      if (isDown(r)) throw new Error(HOST_RUNNER_DOWN);
      if (r.code !== 0) throw new Error(r.stderr.trim().slice(-ERROR_DETAIL_CHARS) || `systemd-run exited with code ${r.code}`);
    },

    async run(script, { timeout = SCRIPT_TIMEOUT_MS, leaveResident = false } = {}) {
      return scriptResult(await collect(scriptSpec(script, leaveResident), { timeout, cap: SCRIPT_CAPTURE }));
    },

    async runStdin(script, input, { timeout = SCRIPT_TIMEOUT_MS, leaveResident = false } = {}) {
      return scriptResult(await collect(scriptSpec(script, leaveResident), { input, timeout, cap: SCRIPT_CAPTURE }));
    },

    async exec(cmd, args = [], { cwd = home, timeoutMs = EXEC_TIMEOUT_MS } = {}) {
      const r = await collect({ argv: [cmd, ...args], pipe: true, quiet: true, cwd }, { timeout: timeoutMs, cap: EXEC_CAPTURE });
      if (isDown(r)) throw new Error(HOST_RUNNER_DOWN);
      const base = path.basename(String(cmd));
      if (r.timedOut) throw new Error(`${base} failed: timed out after ${Math.round(timeoutMs / 60000)} min`);
      if (r.code !== 0) throw new Error(`${base} failed: ${String(r.stderr || `exited with code ${r.code}`).slice(0, ERROR_DETAIL_CHARS)}`);
      return { code: 0, stdout: r.stdout + r.stderr };
    },

    // The object sshPipe returns: the caller writes to `stdin` for as long as it
    // likes, `done` resolves { code, stderr } when the client exits, and kill()
    // force-stops it. stdout is discarded.
    pipe(script, { leaveResident = false } = {}) {
      const unit = newUnit();
      const [cmd, args] = buildHostRunArgv(['/bin/sh', '-c', script], { unit, pipe: true, leaveResident, quiet: true, cwd: home });
      const child = spawn(cmd, args, { stdio: ['pipe', 'ignore', 'pipe'] });
      let stderr = '';
      const errDec = new StringDecoder('utf8');
      child.stderr.on('data', (d) => { if (stderr.length < PIPE_STDERR_CAP) stderr += errDec.write(d); });
      let settled = false;
      let settle;
      const done = new Promise((resolve) => { settle = resolve; });
      const finish = (code) => {
        if (settled) return;
        settled = true;
        settle({ code, stderr: isDown({ code, stderr }) ? HOST_RUNNER_DOWN : stderr });
      };
      child.on('error', (e) => { if (!stderr) stderr = String(e && e.message || e); finish(1); });
      child.on('close', (code) => finish(typeof code === 'number' ? code : 1));
      child.stdin.on('error', () => {});
      return {
        stdin: child.stdin,
        done,
        kill: () => {
          stopUnit(unit, leaveResident);
          try { child.kill('SIGKILL'); } catch { /* already gone */ }
        },
      };
    },
  };
}
