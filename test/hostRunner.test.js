import { test, expect, vi, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  APK_HOST_RUNNER_DOWN,
  HOST_RUNNER_DOWN,
  SWEEP_SCRIPT,
  apkRunVia,
  buildHostRunArgv,
  buildHostStopArgv,
  createHostRunner,
  hostWiringFor,
  throttle,
} from '../src/server/hostRunner.js';

afterEach(() => { vi.useRealTimers(); });

// ---------------------------------------------------------------- builders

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

test('buildHostRunArgv: no pipe means no --pipe and no --wait', () => {
  const [, args] = buildHostRunArgv(['tmux'], { unit: 'u' });
  expect(args).not.toContain('--pipe');
  expect(args).not.toContain('--wait');
  expect(args.some((a) => a.startsWith('--working-directory'))).toBe(false);
});

test('buildHostRunArgv: forking and leaveResident map to their properties', () => {
  const [, a] = buildHostRunArgv(['tmux'], { unit: 'u', forking: true });
  expect(a).toContain('Type=forking');
  const [, b] = buildHostRunArgv(['/bin/sh'], { unit: 'u', pipe: true, leaveResident: true });
  expect(b).toContain('KillMode=process');
  expect(a).not.toContain('KillMode=process');
  expect(b).not.toContain('Type=forking');
});

test('buildHostRunArgv: every property travels as a -p, Name=Value pair', () => {
  const [, args] = buildHostRunArgv(['x'], { unit: 'u', forking: true, leaveResident: true, quiet: true });
  for (const prop of ['Type=forking', 'KillMode=process', 'LogLevelMax=notice']) {
    expect(args[args.indexOf(prop) - 1]).toBe('-p');
  }
});

test('buildHostRunArgv: quiet puts LogLevelMax=notice on the unit, the default does not', () => {
  const [, quiet] = buildHostRunArgv(['x'], { unit: 'u', quiet: true });
  expect(quiet).toContain('LogLevelMax=notice');
  const [, plain] = buildHostRunArgv(['x'], { unit: 'u' });
  expect(plain.some((a) => a.includes('LogLevelMax'))).toBe(false);
});

test('buildHostRunArgv: env pairs become --setenv, and a bad name is refused', () => {
  const [, a] = buildHostRunArgv(['x'], { unit: 'u', env: { LANG: 'C.UTF-8' } });
  expect(a).toContain('--setenv=LANG=C.UTF-8');
  expect(() => buildHostRunArgv(['x'], { unit: 'u', env: { 'A B': '1' } })).toThrow('invalid env name');
});

test('buildHostRunArgv: an env value with = or spaces stays one argument, a name that starts with a digit is refused', () => {
  const [, a] = buildHostRunArgv(['x'], { unit: 'u', env: { OPTS: 'a=b c' } });
  expect(a).toContain('--setenv=OPTS=a=b c');
  expect(() => buildHostRunArgv(['x'], { unit: 'u', env: { '1X': '1' } })).toThrow('invalid env name');
  expect(() => buildHostRunArgv(['x'], { unit: 'u', env: { 'A=B': '1' } })).toThrow('invalid env name');
});

test('buildHostRunArgv: a unit name outside [a-z0-9-] is refused', () => {
  expect(() => buildHostRunArgv(['x'], { unit: 'a;b' })).toThrow('invalid unit name');
  expect(() => buildHostRunArgv(['x'], { unit: 'A' })).toThrow('invalid unit name');
  expect(() => buildHostRunArgv(['x'], { unit: '' })).toThrow('invalid unit name');
  expect(() => buildHostRunArgv(['x'], { unit: 'a'.repeat(65) })).toThrow('invalid unit name');
  expect(() => buildHostRunArgv(['x'], { unit: 'a'.repeat(64) })).not.toThrow();
  // A missing unit must not coerce to the string "undefined".
  expect(() => buildHostRunArgv(['x'])).toThrow('invalid unit name');
  expect(() => buildHostRunArgv(['x'], { unit: 42 })).toThrow('invalid unit name');
});

test('buildHostRunArgv: the command must be a non-empty list of strings', () => {
  expect(() => buildHostRunArgv([], { unit: 'u' })).toThrow('invalid argv');
  expect(() => buildHostRunArgv('tmux', { unit: 'u' })).toThrow('invalid argv');
  expect(() => buildHostRunArgv(['tmux', 7], { unit: 'u' })).toThrow('invalid argv');
});

test('buildHostStopArgv: stop takes the cgroup, the resident form only the main process', () => {
  expect(buildHostStopArgv('u')).toEqual(['systemctl', ['--user', 'stop', 'u']]);
  expect(buildHostStopArgv('u', { leaveResident: true })).toEqual(['systemctl', ['--user', 'kill', '--kill-whom=main', 'u']]);
});

test('buildHostStopArgv: refuses a unit name outside [a-z0-9-]', () => {
  expect(() => buildHostStopArgv('a;b')).toThrow('invalid unit name');
  expect(() => buildHostStopArgv(undefined)).toThrow('invalid unit name');
});

test('HOST_RUNNER_DOWN names the manual step in one line', () => {
  expect(HOST_RUNNER_DOWN).toBe(
    'the host runner is not reachable: enable lingering for the service user (loginctl enable-linger), keep the "host access" block in the unit, then restart the service',
  );
  expect(HOST_RUNNER_DOWN).not.toContain('\n');
});

// ----------------------------------------------------------------- the fake
//
// A scriptable stand-in for node's spawn: the OS is the injected dependency,
// the runner under test is the real code. Every spawn call, the runner's own
// and its stop/kill calls alike, is recorded and answered from a queue of
// behaviours (default: exit 0 with no output).

const BUS_DOWN = 'Failed to connect to user scope bus via local transport: No such file or directory\n';

function fakeSpawn(behaviours = []) {
  const queue = [...behaviours];
  const calls = [];
  const spawn = (cmd, args, opts = {}) => {
    const b = queue.shift() ?? {};
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    const piped = Array.isArray(opts.stdio) && opts.stdio[0] === 'pipe';
    child.stdin = piped
      ? Object.assign(new EventEmitter(), {
        ended: false,
        input: undefined,
        end(d) { this.input = d; this.ended = true; },
      })
      : null;
    child.signals = [];
    child.kill = (sig) => { child.signals.push(sig); return true; };
    const call = { cmd, args, opts, child, pair: [cmd, args] };
    calls.push(call);
    if (b.throws) throw b.throws;
    if (b.hang) return child;
    queueMicrotask(() => {
      if (b.error) { child.emit('error', b.error); return; }
      if (b.stdout !== undefined) child.stdout.emit('data', Buffer.from(b.stdout));
      if (b.stderr !== undefined) child.stderr.emit('data', Buffer.from(b.stderr));
      child.emit('close', b.code ?? 0);
    });
    return child;
  };
  return { spawn, calls };
}

const unitOf = (call) => call.args.find((a) => a.startsWith('--unit=')).slice('--unit='.length);
const propsOf = (call) => call.args.filter((a, i) => call.args[i - 1] === '-p');

function runnerWith(behaviours, extra = {}) {
  const fake = fakeSpawn(behaviours);
  let n = 0;
  const runner = createHostRunner({ spawn: fake.spawn, home: '/home/u', newUnit: () => `tmuxifier-host-t${++n}`, ...extra });
  return { runner, ...fake };
}

// ------------------------------------------------------------------- run

test('run: resolves the script result shape', async () => {
  const { runner, calls } = runnerWith([{ code: 3, stdout: 'o', stderr: 'e' }]);
  const r = await runner.run('echo hi');
  expect(r).toEqual({ code: 3, stdout: 'o', stderr: 'e' });
  expect(calls).toHaveLength(1);
  const [cmd, args] = calls[0].pair;
  expect(cmd).toBe('systemd-run');
  expect(args).not.toContain('--scope');
  expect(args).toContain('--pipe');
  expect(args).toContain('--wait');
  expect(args).toContain('--working-directory=/home/u');
  expect(args.slice(args.indexOf('--') + 1)).toEqual(['/bin/sh', '-c', 'echo hi']);
});

test('run: a unit that exits 0 resolves code 0', async () => {
  const { runner } = runnerWith([{ stdout: 'fine\n' }]);
  expect(await runner.run('true')).toEqual({ code: 0, stdout: 'fine\n', stderr: '' });
});

test('run: gives the child an empty stdin, so a prompt fails at once instead of blocking', async () => {
  const { runner, calls } = runnerWith([{}]);
  await runner.run('chsh');
  expect(calls[0].opts.stdio[0]).toBe('ignore');
  expect(calls[0].opts.stdio.slice(1)).toEqual(['pipe', 'pipe']);
});

test('run: the unit is quiet, and carries KillMode=process only for leaveResident', async () => {
  const { runner, calls } = runnerWith([{}, {}]);
  await runner.run('true');
  await runner.run('true', { leaveResident: true });
  expect(propsOf(calls[0])).toEqual(['LogLevelMax=notice']);
  expect(propsOf(calls[1])).toEqual(['KillMode=process', 'LogLevelMax=notice']);
});

test('run: cwd and env keys a local caller passes do not reach the unit', async () => {
  const { runner, calls } = runnerWith([{}]);
  await runner.run('true', { cwd: '/etc', env: { SECRET: 'x' }, timeout: 5000 });
  expect(calls[0].args).toContain('--working-directory=/home/u');
  expect(calls[0].args.some((a) => a.includes('/etc') || a.startsWith('--setenv'))).toBe(false);
});

test('run: a timeout stops the unit and settles with code 1', async () => {
  vi.useFakeTimers();
  const { runner, calls } = runnerWith([{ hang: true }, {}]);
  let result;
  runner.run('sleep 99', { timeout: 1000 }).then((r) => { result = r; });
  await vi.advanceTimersByTimeAsync(999);
  expect(result).toBeUndefined();
  expect(calls).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(2);
  expect(result).toMatchObject({ code: 1 });
  expect(calls).toHaveLength(2);
  expect(calls[1].pair).toEqual(buildHostStopArgv(unitOf(calls[0])));
  expect(calls[0].child.signals).toEqual(['SIGKILL']);
});

test('run: a client that closes after the timeout does not settle a second time', async () => {
  vi.useFakeTimers();
  const { runner, calls } = runnerWith([{ hang: true }, {}]);
  const p = runner.run('sleep 99', { timeout: 10 });
  await vi.advanceTimersByTimeAsync(11);
  const first = await p;
  calls[0].child.stdout.emit('data', Buffer.from('late'));
  calls[0].child.emit('close', 0);
  expect(first.code).toBe(1);
  expect(first.stdout).toBe('');
});

test('run: leaveResident times out with kill --kill-whom=main, not stop', async () => {
  vi.useFakeTimers();
  const { runner, calls } = runnerWith([{ hang: true }, {}]);
  let result;
  runner.run('ensure.sh', { timeout: 500, leaveResident: true }).then((r) => { result = r; });
  await vi.advanceTimersByTimeAsync(501);
  expect(result).toMatchObject({ code: 1 });
  expect(calls[1].pair).toEqual(['systemctl', ['--user', 'kill', '--kill-whom=main', unitOf(calls[0])]]);
});

test('run: "Failed to connect to user scope bus" becomes HOST_RUNNER_DOWN in stderr, code 1', async () => {
  const { runner } = runnerWith([{ code: 1, stderr: BUS_DOWN }]);
  expect(await runner.run('true')).toEqual({ code: 1, stdout: '', stderr: HOST_RUNNER_DOWN });
});

test('run: the bare "Failed to connect to bus" wording is the same verdict', async () => {
  const { runner } = runnerWith([{ code: 1, stderr: 'Failed to connect to bus: No such file or directory\n' }]);
  expect((await runner.run('true')).stderr).toBe(HOST_RUNNER_DOWN);
});

test('run: a script that exits 0 is never read as the runner being down', async () => {
  const { runner } = runnerWith([{ code: 0, stderr: BUS_DOWN }]);
  expect(await runner.run('true')).toMatchObject({ code: 0, stderr: BUS_DOWN });
});

test('run: never rejects, a spawn that throws is code 1 with the reason', async () => {
  const { runner } = runnerWith([{ throws: new Error('spawn blew up') }]);
  expect(await runner.run('true')).toEqual({ code: 1, stdout: '', stderr: 'spawn blew up' });
});

test('run: never rejects, a spawn error event is code 1', async () => {
  const { runner } = runnerWith([{ error: new Error('spawn systemd-run ENOENT') }]);
  const r = await runner.run('true');
  expect(r.code).toBe(1);
  expect(r.stderr).toContain('ENOENT');
});

test('run: never rejects, a unit name the builder refuses is code 1', async () => {
  const { runner, calls } = runnerWith([], { newUnit: () => 'a;b' });
  const r = await runner.run('true');
  expect(r.code).toBe(1);
  expect(r.stderr).toContain('invalid unit name');
  expect(calls).toHaveLength(0);
});

test('each call gets its own unit name', async () => {
  const { runner, calls } = runnerWith([{}, {}, {}]);
  await runner.run('true');
  await runner.runStdin('cat', 'x');
  await runner.exec('/bin/true', []);
  const units = calls.map(unitOf);
  expect(new Set(units).size).toBe(3);
});

test('the default unit name is tmuxifier-host- plus 8 hex characters, fresh each time', async () => {
  const fake = fakeSpawn([{}, {}]);
  const runner = createHostRunner({ spawn: fake.spawn, home: '/home/u' });
  await runner.run('true');
  await runner.run('true');
  const [a, b] = fake.calls.map(unitOf);
  expect(a).toMatch(/^tmuxifier-host-[0-9a-f]{8}$/);
  expect(b).toMatch(/^tmuxifier-host-[0-9a-f]{8}$/);
  expect(a).not.toBe(b);
});

// -------------------------------------------------------------- runStdin

test('runStdin: writes the input to the child and ends stdin', async () => {
  const { runner, calls } = runnerWith([{ code: 0, stdout: 'ok' }]);
  const input = Buffer.from([1, 2, 3]);
  const r = await runner.runStdin('cat > f', input);
  expect(r).toEqual({ code: 0, stdout: 'ok', stderr: '' });
  expect(calls[0].child.stdin.input).toEqual(input);
  expect(calls[0].child.stdin.ended).toBe(true);
  expect(calls[0].args).toContain('--pipe');
  expect(calls[0].args.slice(calls[0].args.indexOf('--') + 1)).toEqual(['/bin/sh', '-c', 'cat > f']);
});

test('runStdin: keeps a writable stdin, unlike run', async () => {
  const { runner, calls } = runnerWith([{}]);
  await runner.runStdin('cat', 'x');
  expect(calls[0].opts.stdio[0]).toBe('pipe');
});

test('runStdin: the unit is quiet, and carries KillMode=process only for leaveResident', async () => {
  const { runner, calls } = runnerWith([{}, {}]);
  await runner.runStdin('cat', 'x');
  await runner.runStdin('cat', 'x', { leaveResident: true });
  expect(propsOf(calls[0])).toEqual(['LogLevelMax=notice']);
  expect(propsOf(calls[1])).toEqual(['KillMode=process', 'LogLevelMax=notice']);
});

test('runStdin: a child that exits before reading does not throw on the stdin error', async () => {
  const { runner, calls } = runnerWith([{ code: 4 }]);
  const p = runner.runStdin('exit 4', 'x');
  calls[0].child.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
  expect((await p).code).toBe(4);
});

test('runStdin: a timeout stops the unit and settles with code 1', async () => {
  vi.useFakeTimers();
  const { runner, calls } = runnerWith([{ hang: true }, {}]);
  let result;
  runner.runStdin('cat', 'x', { timeout: 300 }).then((r) => { result = r; });
  await vi.advanceTimersByTimeAsync(301);
  expect(result).toMatchObject({ code: 1 });
  expect(calls[1].pair).toEqual(buildHostStopArgv(unitOf(calls[0])));
});

test('runStdin: the bus-down line becomes HOST_RUNNER_DOWN', async () => {
  const { runner } = runnerWith([{ code: 1, stderr: BUS_DOWN }]);
  expect(await runner.runStdin('cat', 'x')).toEqual({ code: 1, stdout: '', stderr: HOST_RUNNER_DOWN });
});

test('runStdin: leaveResident times out with kill --kill-whom=main', async () => {
  vi.useFakeTimers();
  const { runner, calls } = runnerWith([{ hang: true }, {}]);
  runner.runStdin('cat', 'x', { timeout: 50, leaveResident: true });
  await vi.advanceTimersByTimeAsync(51);
  expect(calls[1].pair).toEqual(['systemctl', ['--user', 'kill', '--kill-whom=main', unitOf(calls[0])]]);
});

// ------------------------------------------------------------------ start

test('start: runs the command as a transient service, forking when asked, with the env', async () => {
  const { runner, calls } = runnerWith([{}]);
  await expect(runner.start(['tmux', '-u', 'new-session', '-d', '-s', 'local'], { forking: true, env: { LANG: 'C.UTF-8' } })).resolves.toBeUndefined();
  const [cmd, args] = calls[0].pair;
  expect(cmd).toBe('systemd-run');
  expect(args).not.toContain('--scope');
  expect(args).not.toContain('--pipe');
  expect(args).toContain('Type=forking');
  expect(args).toContain('--setenv=LANG=C.UTF-8');
  expect(args.slice(args.indexOf('--') + 1)).toEqual(['tmux', '-u', 'new-session', '-d', '-s', 'local']);
});

test('start: without forking the unit is a plain service', async () => {
  const { runner, calls } = runnerWith([{}]);
  await runner.start(['tmux', 'start-server']);
  expect(calls[0].args).not.toContain('Type=forking');
});

test('start: does not carry the quiet property, the one session creation is worth a journal line', async () => {
  const { runner, calls } = runnerWith([{}, {}]);
  await runner.start(['tmux'], { forking: true });
  await runner.start(['tmux']);
  for (const c of calls) expect(c.args.some((a) => a.includes('LogLevelMax'))).toBe(false);
});

test('start: rejects with HOST_RUNNER_DOWN on the same stderr', async () => {
  const { runner } = runnerWith([{ code: 1, stderr: BUS_DOWN }]);
  await expect(runner.start(['tmux'], { forking: true })).rejects.toThrow(new Error(HOST_RUNNER_DOWN));
});

test('start: any other failure rejects with the tail of stderr', async () => {
  const noise = 'x'.repeat(2000);
  const { runner } = runnerWith([{ code: 1, stderr: `${noise}\nUnit tmuxifier-host-t1.service already exists.\n` }]);
  const err = await runner.start(['tmux']).catch((e) => e);
  expect(err).toBeInstanceOf(Error);
  expect(err.message.length).toBeLessThanOrEqual(800);
  expect(err.message).toMatch(/already exists\.$/);
});

test('start: a failure with no stderr still says what happened', async () => {
  const { runner } = runnerWith([{ code: 7 }]);
  await expect(runner.start(['tmux'])).rejects.toThrow(/exited with code 7/);
});

test('start: a spawn error event rejects', async () => {
  const { runner } = runnerWith([{ error: new Error('spawn systemd-run ENOENT') }]);
  await expect(runner.start(['tmux'])).rejects.toThrow(/ENOENT/);
});

// A hung user manager must not hold the Host Shell's shared ensure() (and every open behind it)
// until systemd's own start timeout.
test('start: a unit that has not started within 30 s is stopped, its client killed, and the start rejects', async () => {
  vi.useFakeTimers();
  const { runner, calls } = runnerWith([{ hang: true }, {}]);
  let err;
  runner.start(['tmux', '-u', 'new-session', '-d', '-s', 'local'], { forking: true }).catch((e) => { err = e; });
  await vi.advanceTimersByTimeAsync(29999);
  expect(err).toBeUndefined();
  expect(calls).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(2);
  expect(err).toBeInstanceOf(Error);
  expect(err.message).toBe('the host runner did not start the unit within 30 s');
  expect(calls).toHaveLength(2);
  expect(calls[1].pair).toEqual(buildHostStopArgv(unitOf(calls[0])));
  expect(calls[1].pair).toEqual(['systemctl', ['--user', 'stop', unitOf(calls[0])]]);
  expect(calls[0].child.signals).toEqual(['SIGKILL']);
});

test('start: a normal start leaves no timer armed', async () => {
  vi.useFakeTimers();
  const { runner } = runnerWith([{}]);
  await runner.start(['tmux', '-u', 'new-session', '-d', '-s', 'local'], { forking: true });
  expect(vi.getTimerCount()).toBe(0);
});

test('start: a failed start leaves no timer armed either', async () => {
  vi.useFakeTimers();
  const { runner } = runnerWith([{ code: 1, stderr: 'boom' }]);
  await expect(runner.start(['tmux'])).rejects.toThrow('boom');
  expect(vi.getTimerCount()).toBe(0);
});

// ------------------------------------------------------------------- exec

test('exec: resolves { code: 0, stdout } with stderr appended', async () => {
  const { runner, calls } = runnerWith([{ code: 0, stdout: 'built\n', stderr: 'warning\n' }]);
  const r = await runner.exec('/repo/android/gradlew', ['--no-daemon', 'assembleDebug'], { cwd: '/repo/android', timeoutMs: 60000 });
  expect(r).toEqual({ code: 0, stdout: 'built\nwarning\n' });
  const [cmd, args] = calls[0].pair;
  expect(cmd).toBe('systemd-run');
  expect(args).toContain('--working-directory=/repo/android');
  expect(args.slice(args.indexOf('--') + 1)).toEqual(['/repo/android/gradlew', '--no-daemon', 'assembleDebug']);
});

test('exec: gives the child an empty stdin and a quiet unit', async () => {
  const { runner, calls } = runnerWith([{}]);
  await runner.exec('/bin/true', []);
  expect(calls[0].opts.stdio[0]).toBe('ignore');
  expect(propsOf(calls[0])).toEqual(['LogLevelMax=notice']);
});

test('exec: runs in the home directory when no cwd is given', async () => {
  const { runner, calls } = runnerWith([{}]);
  await runner.exec('/bin/true', []);
  expect(calls[0].args).toContain('--working-directory=/home/u');
});

test('exec: rejects "<basename> failed: timed out after N min" on timeout', async () => {
  vi.useFakeTimers();
  const { runner, calls } = runnerWith([{ hang: true }, {}]);
  let err;
  runner.exec('/repo/android/gradlew', ['assembleDebug'], { timeoutMs: 3 * 60000 }).catch((e) => { err = e; });
  await vi.advanceTimersByTimeAsync(3 * 60000 + 1);
  expect(err).toBeInstanceOf(Error);
  expect(err.message).toBe('gradlew failed: timed out after 3 min');
  expect(calls[1].pair).toEqual(buildHostStopArgv(unitOf(calls[0])));
});

test('exec: rejects "<basename> failed: <stderr>" on a non-zero exit, capped at 800 characters', async () => {
  const { runner } = runnerWith([{ code: 1, stderr: `BUILD FAILED ${'y'.repeat(2000)}` }]);
  const err = await runner.exec('/repo/android/gradlew', ['x']).catch((e) => e);
  expect(err.message.startsWith('gradlew failed: BUILD FAILED')).toBe(true);
  expect(err.message.length).toBe('gradlew failed: '.length + 800);
});

test('exec: a failure with no stderr still says what happened', async () => {
  const { runner } = runnerWith([{ code: 2 }]);
  await expect(runner.exec('/bin/false', [])).rejects.toThrow('false failed: exited with code 2');
});

test('exec: rejects with HOST_RUNNER_DOWN itself when the user manager is unreachable', async () => {
  const { runner } = runnerWith([{ code: 1, stderr: BUS_DOWN }]);
  await expect(runner.exec('/repo/android/gradlew', [])).rejects.toThrow(new Error(HOST_RUNNER_DOWN));
});

// ------------------------------------------------------------------- pipe

test('pipe: returns the object sshPipe returns, over a writable stdin and a discarded stdout', async () => {
  const { runner, calls } = runnerWith([{ code: 5, stderr: 'writer refused' }]);
  const h = runner.pipe('exec writer');
  expect(Object.keys(h).sort()).toEqual(['done', 'kill', 'stdin']);
  expect(h.stdin).toBe(calls[0].child.stdin);
  expect(calls[0].opts.stdio).toEqual(['pipe', 'ignore', 'pipe']);
  expect(calls[0].args).toContain('--pipe');
  expect(calls[0].args.slice(calls[0].args.indexOf('--') + 1)).toEqual(['/bin/sh', '-c', 'exec writer']);
  expect(await h.done).toEqual({ code: 5, stderr: 'writer refused' });
});

test('pipe: the unit is quiet, and carries KillMode=process only for leaveResident', async () => {
  const { runner, calls } = runnerWith([{}, {}]);
  await runner.pipe('x').done;
  await runner.pipe('x', { leaveResident: true }).done;
  expect(propsOf(calls[0])).toEqual(['LogLevelMax=notice']);
  expect(propsOf(calls[1])).toEqual(['KillMode=process', 'LogLevelMax=notice']);
});

test('pipe: the bus-down line becomes HOST_RUNNER_DOWN in done', async () => {
  const { runner } = runnerWith([{ code: 1, stderr: BUS_DOWN }]);
  expect(await runner.pipe('x').done).toEqual({ code: 1, stderr: HOST_RUNNER_DOWN });
});

test('pipe: stops keeping stderr once it holds 4096 characters, as sshPipe does', async () => {
  const { runner, calls } = runnerWith([{ hang: true }]);
  const h = runner.pipe('x');
  for (let i = 0; i < 20; i += 1) calls[0].child.stderr.emit('data', Buffer.from('z'.repeat(1000)));
  calls[0].child.emit('close', 1);
  const { stderr } = await h.done;
  expect(stderr.length).toBeGreaterThanOrEqual(4096);
  expect(stderr.length).toBeLessThan(4096 + 1000);
});

test('pipe: a spawn error settles done with code 1, and a stdin error does not throw', async () => {
  const { runner, calls } = runnerWith([{ error: new Error('spawn systemd-run ENOENT') }]);
  const h = runner.pipe('x');
  calls[0].child.stdin.emit('error', new Error('write EPIPE'));
  expect((await h.done).code).toBe(1);
});

test('pipe: kill stops the unit as well as the client', async () => {
  const { runner, calls } = runnerWith([{ hang: true }, {}]);
  const h = runner.pipe('x');
  h.kill();
  expect(calls[0].child.signals).toEqual(['SIGKILL']);
  expect(calls[1].pair).toEqual(buildHostStopArgv(unitOf(calls[0])));
});

test('pipe: kill of a leaveResident pipe takes only the main process', async () => {
  const { runner, calls } = runnerWith([{ hang: true }, {}]);
  runner.pipe('x', { leaveResident: true }).kill();
  expect(calls[1].pair).toEqual(['systemctl', ['--user', 'kill', '--kill-whom=main', unitOf(calls[0])]]);
});

// index.js hands `hostRunner.run`, `.runStdin`, `.pipe` and `.start` on as bare functions
// (the Host Shell's transports), so none of them may depend on being called as a method.
test('the transports index.js hands on work without their object', async () => {
  const { runner, calls } = runnerWith([{ stdout: 'a' }, {}, { hang: true }, {}]);
  const { run, runStdin, pipe, start } = runner;
  expect(await run('true')).toEqual({ code: 0, stdout: 'a', stderr: '' });
  expect((await runStdin('cat', 'x')).code).toBe(0);
  const h = pipe('cat');
  expect(typeof h.kill).toBe('function');
  await start(['tmux', 'new-session', '-d'], { forking: true });
  expect(calls).toHaveLength(4);
});

// ---------------------------------------------------------------- throttle

test('throttle: the first call goes through, with its arguments and its result', async () => {
  const seen = [];
  const t = throttle(async (...a) => { seen.push(a); return 'ran'; }, 30000, () => 1000);
  expect(await t('/home/u')).toBe('ran');
  expect(seen).toEqual([['/home/u']]);
});

test('throttle: a call inside the window resolves at once without calling', async () => {
  let clock = 1000;
  let calls = 0;
  const t = throttle(async () => { calls += 1; }, 30000, () => clock);
  await t();
  clock += 29999;
  expect(await t()).toBeUndefined();
  expect(calls).toBe(1);
});

test('throttle: once the window has passed the next call goes through again', async () => {
  let clock = 1000;
  let calls = 0;
  const t = throttle(async () => { calls += 1; }, 30000, () => clock);
  await t();
  clock += 30000;
  await t();
  expect(calls).toBe(2);
  clock += 29999;
  await t();
  expect(calls).toBe(2);
  clock += 1;
  await t();
  expect(calls).toBe(3);
});

test('throttle: a call still in flight does not open the window to a second one', async () => {
  let clock = 1000;
  let calls = 0;
  let release;
  const gate = new Promise((r) => { release = r; });
  const t = throttle(async () => { calls += 1; await gate; }, 30000, () => clock);
  const first = t();
  clock += 5000;
  await t();
  expect(calls).toBe(1);
  release();
  await first;
});

test('throttle: a call that fails still uses up the window, and the failure reaches the caller', async () => {
  let clock = 1000;
  let calls = 0;
  const t = throttle(async () => { calls += 1; throw new Error('boom'); }, 30000, () => clock);
  await expect(t()).rejects.toThrow('boom');
  clock += 1000;
  expect(await t()).toBeUndefined();
  expect(calls).toBe(1);
});

test('throttle: a synchronous throw is a rejection, not a throw', async () => {
  const t = throttle(() => { throw new Error('sync'); }, 30000, () => 1000);
  await expect(t()).rejects.toThrow('sync');
});

test('throttle: reads Date.now when no clock is given', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
  let calls = 0;
  const t = throttle(async () => { calls += 1; }, 30000);
  await t();
  await t();
  expect(calls).toBe(1);
  vi.setSystemTime(new Date('2026-01-01T00:00:31Z'));
  await t();
  expect(calls).toBe(2);
});

// -------------------------------------------------------------- apkRunVia

const APK_NEEDS_HOST_ACCESS =
  'the APK build needs the unit\'s "host access" block. Build by hand: cd android && ./gradlew --no-daemon assembleRelease';

test('apkRunVia: forwards the command, arguments, cwd and timeout to exec and returns its result', async () => {
  const seen = [];
  const run = apkRunVia({ exec: async (...a) => { seen.push(a); return { code: 0, stdout: 'BUILD SUCCESSFUL\n' }; } });
  const r = await run('/repo/android/gradlew', ['--no-daemon', 'assembleRelease'], { cwd: '/repo/android', env: { A: 'b' }, timeoutMs: 5000 });
  expect(r).toEqual({ code: 0, stdout: 'BUILD SUCCESSFUL\n' });
  expect(seen).toEqual([['/repo/android/gradlew', ['--no-daemon', 'assembleRelease'], { cwd: '/repo/android', timeoutMs: 5000 }]]);
});

test('apkRunVia: an omitted cwd or timeout is left for exec to default', async () => {
  const seen = [];
  const run = apkRunVia({ exec: async (...a) => { seen.push(a); return { code: 0, stdout: '' }; } });
  await run('gradlew', ['x']);
  expect(seen[0][2]).toEqual({ cwd: undefined, timeoutMs: undefined });
});

test('apkRunVia: an unreachable user manager becomes the one line that names the manual step', async () => {
  const run = apkRunVia({ exec: async () => { throw new Error(HOST_RUNNER_DOWN); } });
  const err = await run('gradlew', []).catch((e) => e);
  expect(err).toBeInstanceOf(Error);
  expect(err.message).toBe(APK_NEEDS_HOST_ACCESS);
});

test('apkRunVia: any other rejection passes through untouched', async () => {
  const failure = new Error('gradlew failed: compileReleaseKotlin FAILED');
  const run = apkRunVia({ exec: async () => { throw failure; } });
  await expect(run('gradlew', [])).rejects.toBe(failure);
});

// ---------------------------------------------------------- hostWiringFor
//
// The mode block index.js runs at boot: what each construction site is handed. A fake host
// runner records every call, so each slice is shown to reach the runner method it should.

function fakeHostRunner({ execThrows } = {}) {
  const calls = [];
  const record = (name, result) => async (...args) => { calls.push([name, ...args]); return result; };
  return {
    calls,
    start: record('start'),
    run: record('run', { code: 0, stdout: '', stderr: '' }),
    runStdin: record('runStdin', { code: 0, stdout: '', stderr: '' }),
    exec: async (...args) => {
      calls.push(['exec', ...args]);
      if (execThrows) throw execThrows;
      return { code: 0, stdout: 'ok' };
    },
    pipe: (...args) => { calls.push(['pipe', ...args]); return { stdin: null, done: Promise.resolve({ code: 0, stderr: '' }), kill() {} }; },
  };
}

test('hostWiringFor: direct hands no construction site anything, and ignores a runner', () => {
  const fake = fakeHostRunner();
  expect(hostWiringFor({ mode: 'direct', hostRunner: fake })).toEqual({});
  expect(Object.keys(hostWiringFor({ mode: 'direct', hostRunner: fake }))).toHaveLength(0);
  expect(hostWiringFor({ mode: 'direct', hostRunner: null })).toEqual({});
  expect(fake.calls).toEqual([]);
});

test('hostWiringFor: user-manager yields the four slices', () => {
  const w = hostWiringFor({ mode: 'user-manager', hostRunner: fakeHostRunner() });
  expect(Object.keys(w).sort()).toEqual(['apkBuild', 'sampler', 'shellActions', 'tmuxScope']);
  expect(Object.keys(w.shellActions).sort()).toEqual(['homePipe', 'homeRun', 'homeRunStdin']);
  expect(Object.keys(w.sampler).sort()).toEqual(['hasReporter', 'runSweep']);
  expect(Object.keys(w.apkBuild)).toEqual(['run']);
});

test('hostWiringFor: the tmux scope slice carries the mode and the runner itself', () => {
  const fake = fakeHostRunner();
  const w = hostWiringFor({ mode: 'user-manager', hostRunner: fake });
  expect(w.tmuxScope).toEqual({ mode: 'user-manager', hostRunner: fake });
  expect(w.tmuxScope.hostRunner).toBe(fake);
});

test('hostWiringFor: the shell actions slice reaches run, runStdin and pipe', async () => {
  const fake = fakeHostRunner();
  const { shellActions } = hostWiringFor({ mode: 'user-manager', hostRunner: fake });
  await shellActions.homeRun('script-a', { timeout: 1000 });
  await shellActions.homeRunStdin('script-b', 'input', { leaveResident: true });
  shellActions.homePipe('script-c', { leaveResident: true });
  expect(fake.calls).toEqual([
    ['run', 'script-a', { timeout: 1000 }],
    ['runStdin', 'script-b', 'input', { leaveResident: true }],
    ['pipe', 'script-c', { leaveResident: true }],
  ]);
});

test('hostWiringFor: the sampler slice always has a reporter and sweeps SWEEP_SCRIPT through run, at most once per 30 s', async () => {
  const fake = fakeHostRunner();
  let clock = 1000;
  const { sampler } = hostWiringFor({ mode: 'user-manager', hostRunner: fake, now: () => clock });
  expect(sampler.hasReporter()).toBe(true);
  await sampler.runSweep();
  expect(fake.calls).toEqual([['run', SWEEP_SCRIPT, { timeout: 5000 }]]);
  clock += 29999;
  expect(await sampler.runSweep()).toBeUndefined();
  expect(fake.calls).toHaveLength(1);
  clock += 1;
  await sampler.runSweep();
  expect(fake.calls).toEqual([['run', SWEEP_SCRIPT, { timeout: 5000 }], ['run', SWEEP_SCRIPT, { timeout: 5000 }]]);
});

test('hostWiringFor: the APK slice reaches exec', async () => {
  const fake = fakeHostRunner();
  const { apkBuild } = hostWiringFor({ mode: 'user-manager', hostRunner: fake });
  expect(await apkBuild.run('/repo/android/gradlew', ['assembleRelease'], { cwd: '/repo/android', timeoutMs: 5000 })).toEqual({ code: 0, stdout: 'ok' });
  expect(fake.calls).toEqual([['exec', '/repo/android/gradlew', ['assembleRelease'], { cwd: '/repo/android', timeoutMs: 5000 }]]);
});

test('hostWiringFor: the APK slice turns an unreachable user manager into the line that names the manual build', async () => {
  const fake = fakeHostRunner({ execThrows: new Error(HOST_RUNNER_DOWN) });
  const { apkBuild } = hostWiringFor({ mode: 'user-manager', hostRunner: fake });
  const err = await apkBuild.run('gradlew', []).catch((e) => e);
  expect(err).toBeInstanceOf(Error);
  expect(err.message).toBe(APK_HOST_RUNNER_DOWN);
});

test('hostWiringFor: user-manager without a runner refuses to wire anything', () => {
  expect(() => hostWiringFor({ mode: 'user-manager', hostRunner: null })).toThrow(/host runner/);
  expect(() => hostWiringFor({ mode: 'user-manager' })).toThrow(/host runner/);
});

// ------------------------------------------------------------ SWEEP_SCRIPT

// The one test here that runs a real shell, on the real script. It touches nothing of the
// machine: HOME is a fresh temp directory, `python3` is a stub in a temp bin directory that
// only records its arguments, and the environment is HOME and PATH alone.
function runSweepScript({ reporter }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tmx-sweep-'));
  try {
    const home = path.join(root, 'home');
    const bin = path.join(root, 'bin');
    const record = path.join(root, 'python3-args');
    fs.mkdirSync(home);
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'python3'), `#!/bin/sh\nprintf '%s\\n' "$@" > '${record}'\nexit 0\n`, { mode: 0o755 });
    if (reporter) {
      fs.mkdirSync(path.join(home, '.tmuxifier-osc'));
      fs.writeFileSync(path.join(home, '.tmuxifier-osc', 'reporter.py'), '');
    }
    const r = spawnSync('/bin/sh', ['-c', SWEEP_SCRIPT], {
      env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` },
      encoding: 'utf8',
      timeout: 10000,
    });
    return {
      status: r.status,
      stderr: r.stderr,
      home,
      args: fs.existsSync(record) ? fs.readFileSync(record, 'utf8').split('\n').filter(Boolean) : null,
    };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('SWEEP_SCRIPT: with no reporter installed it exits 0 and runs nothing', () => {
  const r = runSweepScript({ reporter: false });
  expect(r.status).toBe(0);
  expect(r.args).toBeNull();
});

test('SWEEP_SCRIPT: with the reporter installed it runs `python3 <reporter> sweep` and exits 0', () => {
  const r = runSweepScript({ reporter: true });
  expect(r.status).toBe(0);
  expect(r.args).toEqual([path.join(r.home, '.tmuxifier-osc', 'reporter.py'), 'sweep']);
});
