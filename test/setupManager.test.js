import { test, expect } from 'vitest';
import { createSetupManager, sudoPasswordPrompt, sshPasswordDenial } from '../src/server/setupManager.js';

const BOX = { id: 'b1', label: 'web-1', host: '192.168.1.10', user: 'root', sessionName: 'web' };

// Fake sshStream: drives onData with the planned chunks, then resolves the code.
// A pending plan (no code) never resolves — used for dedupe/cancel tests.
function fakeSsh(plan) {
  const calls = [];
  const fn = (argv, { onData } = {}) => {
    calls.push(argv);
    let killed = false;
    const done = plan.pending
      ? new Promise(() => {})
      : (async () => {
          for (const [stream, chunk] of (plan.chunks || [])) onData?.(chunk, stream);
          return { code: killed ? 137 : plan.code };
        })();
    return { done, kill: () => { killed = true; }, _killed: () => killed };
  };
  fn.calls = calls;
  return fn;
}

// Fake sshStream that emits a single sudo-password-prompt phrase on stderr, then
// resolves with the given exit code. Replaces the brief's inline `require` trick.
const sudoSsh = (phrase, code) => (argv, { onData }) => { onData?.(phrase, 'stderr'); return { done: Promise.resolve({ code }), kill() {} }; };

// Polls a predicate instead of counting microtasks: the seed step introduces a
// real await chain, and "await Promise.resolve() three times" would be a guess.
async function waitFor(fn, ms = 1000) {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error('timeout waiting for condition');
    await new Promise((r) => setTimeout(r, 5));
  }
}

function make(overrides = {}) {
  let seq = 0;
  const saved = [];
  return createSetupManager({
    sshStream: fakeSsh({ chunks: [['stdout', 'ok\n']], code: 0 }),
    buildSetupArgv: () => ['argv'],
    buildScript: () => 'SCRIPT',
    load: () => [],
    save: (jobs) => saved.push(jobs),
    now: () => '2026-07-18T00:00:00.000Z',
    makeId: () => `job-${++seq}`,
    sleep: async () => {},
    _saved: saved,
    ...overrides,
  });
}

test('happy path: streams to log and finishes done', async () => {
  const m = make();
  const s = m.start(BOX, { ohMyTmux: true, tools: [] });
  expect(s.status).toBe('running');
  await m._settled(s.id);
  const job = m.getJob(s.id);
  expect(job.status).toBe('done');
  expect(job.log).toContain('ok');
  expect(job.finishedAt).toBeTruthy();
});

test('sudo-password stderr -> needs-interactive', async () => {
  const m = make({ sshStream: sudoSsh('sudo: a terminal is required to read the password; see below\n', 1) });
  const s = m.start(BOX, { tools: [] });
  await m._settled(s.id);
  const job = m.getJob(s.id);
  expect(job.status).toBe('needs-interactive');
  expect(job.needs).toBe('sudo');
});

// sudo-rs (the default sudo from Ubuntu 25.10) words both refusals differently
// from classic sudo. The first stderr is a real setup job's whole log, from an
// Ubuntu 26.04 box running sudo-rs 0.2.13.
test('sudo-rs password stderr -> needs-interactive', async () => {
  const m = make({ sshStream: sudoSsh('sudo: A terminal is required to authenticate\n'.repeat(3), 1) });
  const s = m.start(BOX, { tools: [] });
  await m._settled(s.id);
  const job = m.getJob(s.id);
  expect(job.status).toBe('needs-interactive');
  expect(job.needs).toBe('sudo');
});

test('sudoPasswordPrompt reads sudo-rs wording, only on a sudo: line', () => {
  expect(sudoPasswordPrompt('sudo: A terminal is required to authenticate\n')).toBe(true);
  expect(sudoPasswordPrompt('sudo: interactive authentication is required\n')).toBe(true); // sudo -n
  expect(sudoPasswordPrompt('E: apt failed\nsudo: A terminal is required to authenticate')).toBe(true);
  expect(sudoPasswordPrompt('a terminal is required to authenticate')).toBe(false);
  expect(sudoPasswordPrompt('interactive authentication is required sudo:')).toBe(false);
  expect(sudoPasswordPrompt('sudo: unable to resolve host\ninteractive authentication is required')).toBe(false);
});

// The setup run is BatchMode, so ssh can never answer a password prompt itself.
// When the box's sshd actually offers password auth, the interactive PTY finish
// (buildProvisionArgv: -tt, no BatchMode) CAN answer it — so park the job for
// the user instead of failing it.
test('ssh password denial -> needs-interactive (needs: ssh)', async () => {
  const m = make({ sshStream: sudoSsh('root@192.168.1.10: Permission denied (publickey,password).\n', 255) });
  const s = m.start(BOX, { tools: [] });
  await m._settled(s.id);
  const job = m.getJob(s.id);
  expect(job.status).toBe('needs-interactive');
  expect(job.needs).toBe('ssh');
});

test('ssh keyboard-interactive denial -> needs-interactive (needs: ssh)', async () => {
  const m = make({ sshStream: sudoSsh('root@192.168.1.10: Permission denied (publickey,keyboard-interactive).\n', 255) });
  const s = m.start(BOX, { tools: [] });
  await m._settled(s.id);
  expect(m.getJob(s.id).needs).toBe('ssh');
});

// The guard that protects key-auth boxes: sshd offering ONLY publickey means
// there is no password for the user to type, so an interactive terminal cannot
// rescue it. That stays a hard error exactly as before this change.
test('key-only denial stays error — interactive cannot help', async () => {
  const m = make({ sshStream: sudoSsh('root@192.168.1.10: Permission denied (publickey).\n', 255) });
  const s = m.start(BOX, { tools: [] });
  await m._settled(s.id);
  const job = m.getJob(s.id);
  expect(job.status).toBe('error');
  expect(job.error).toContain('255');
});

test('needs is surfaced on the summary the API serves', async () => {
  const m = make({ sshStream: sudoSsh('root@192.168.1.10: Permission denied (publickey,password).\n', 255) });
  const s = m.start(BOX, { tools: [] });
  await m._settled(s.id);
  expect(m.listJobs().find((x) => x.id === s.id).needs).toBe('ssh');
});

test('a successful run reports no interactive need', async () => {
  const m = make();
  const s = m.start(BOX, { tools: [] });
  await m._settled(s.id);
  expect(m.getJob(s.id).needs).toBe(null);
});

test('hard non-zero exit -> error (box never touched by manager)', async () => {
  const m = make({ sshStream: (argv, { onData }) => { onData?.('nope\n', 'stderr'); return { done: Promise.resolve({ code: 2 }), kill() {} }; } });
  const s = m.start(BOX, { tools: [] });
  await m._settled(s.id);
  const job = m.getJob(s.id);
  expect(job.status).toBe('error');
  expect(job.error).toContain('2');
});

test('timeout code 124 -> error with timeout note', async () => {
  const m = make({ sshStream: () => ({ done: Promise.resolve({ code: 124 }), kill() {} }) });
  const s = m.start(BOX, { tools: [] });
  await m._settled(s.id);
  expect(m.getJob(s.id).error).toMatch(/tim(e|ed) out/i);
});

test('waitForSsh probes until ready, then runs', async () => {
  let n = 0;
  const probe = async () => (++n >= 3);
  const m = make({ probe });
  const s = m.start(BOX, { tools: [] }, { waitForSsh: true });
  await m._settled(s.id);
  expect(n).toBeGreaterThanOrEqual(3);
  expect(m.getJob(s.id).status).toBe('done');
});

// A VM takes longer than a container to accept ssh, so the provision job gives
// the wait a deadline instead of an attempt count. `t` is the injected clock:
// every sleep advances it, so the deadline is reached without real time passing.
test('readyTimeoutMs keeps probing past readyAttempts until the probe succeeds', async () => {
  let t = 0;
  let probes = 0;
  const m = make({
    readyAttempts: 2, readyDelayMs: 3000, nowMs: () => t,
    sleep: async (ms) => { t += ms; },
    probe: async () => ++probes >= 7,
  });
  const s = m.start(BOX, {}, { waitForSsh: true, readyTimeoutMs: 180000 });
  await m._settled(s.id);
  expect(probes).toBe(7);
  expect(m.getJob(s.id).status).toBe('done');
  // The wait budget is a start argument, never part of the persisted job.
  expect(JSON.stringify(m.getJob(s.id))).not.toMatch(/readyTimeout/i);
});

test('readyTimeoutMs gives up at the deadline and still runs the script', async () => {
  let t = 0;
  let probes = 0;
  const ssh = fakeSsh({ chunks: [['stdout', 'ok\n']], code: 0 });
  const m = make({
    sshStream: ssh, readyDelayMs: 3000, nowMs: () => t,
    sleep: async (ms) => { t += ms; },
    probe: async () => { probes++; return false; },
  });
  const s = m.start(BOX, {}, { waitForSsh: true, readyTimeoutMs: 9000 });
  await m._settled(s.id);
  expect(probes).toBe(4); // t = 0, 3000, 6000, 9000: a probe at the deadline still counts
  expect(ssh.calls).toHaveLength(1); // the install run was still attempted
  expect(m.getJob(s.id).status).toBe('done');
});

test('without readyTimeoutMs the attempts rule is unchanged', async () => {
  let t = 0;
  let probes = 0;
  const ssh = fakeSsh({ chunks: [['stdout', 'ok\n']], code: 0 });
  const m = make({
    sshStream: ssh, readyAttempts: 2, readyDelayMs: 3000, nowMs: () => t,
    sleep: async (ms) => { t += ms; },
    probe: async () => { probes++; return false; },
  });
  const s = m.start(BOX, {}, { waitForSsh: true });
  await m._settled(s.id);
  expect(probes).toBe(2);
  expect(ssh.calls).toHaveLength(1);
  expect(m.getJob(s.id).status).toBe('done');
});

test('a cancel during a readyTimeoutMs wait stops the loop and spawns no ssh', async () => {
  let t = 0;
  let probes = 0;
  const ssh = fakeSsh({ chunks: [], code: 0 });
  let m;
  const probe = async () => { probes++; if (probes === 2) m.cancelForBox(BOX.id); return false; };
  m = make({
    sshStream: ssh, readyDelayMs: 3000, nowMs: () => t,
    sleep: async (ms) => { t += ms; }, probe,
  });
  const s = m.start(BOX, {}, { waitForSsh: true, readyTimeoutMs: 180000 });
  await m._settled(s.id);
  expect(probes).toBe(2); // far short of the 60 the deadline would allow
  expect(m.getJob(s.id).status).toBe('error');
  expect(m.getJob(s.id).error).toMatch(/cancel/i);
  expect(ssh.calls).toHaveLength(0);
});

test('one active job per box: second start returns the running job', async () => {
  const m = make({ sshStream: fakeSsh({ pending: true }) });
  const a = m.start(BOX, { tools: [] });
  const b = m.start(BOX, { tools: [] });
  expect(b.id).toBe(a.id);
});

test('markInteractiveResult(0) -> done; non-zero leaves needs-interactive', async () => {
  const m = make({ sshStream: sudoSsh('sudo: a password is required\n', 1) });
  const s = m.start(BOX, { tools: [] });
  await m._settled(s.id);
  expect(m.getJob(s.id).status).toBe('needs-interactive');
  m.markInteractiveResult(BOX.id, 1);
  expect(m.getJob(s.id).status).toBe('needs-interactive');
  m.markInteractiveResult(BOX.id, 0);
  expect(m.getJob(s.id).status).toBe('done');
});

test('reconciles a running job to interrupted on load', () => {
  const m = make({ load: () => [{ id: 'old', boxId: 'b9', status: 'running', phase: 'running', createdAt: '2026-01-01T00:00:00.000Z', log: '' }] });
  expect(m.getJob('old').status).toBe('interrupted');
});

test('caps terminal history at maxJobs, evicting the oldest terminal job', async () => {
  const m = make({ maxJobs: 2 });
  const a = m.start({ ...BOX, id: 'x1' }, { tools: [] });
  const b = m.start({ ...BOX, id: 'x2' }, { tools: [] });
  const c = m.start({ ...BOX, id: 'x3' }, { tools: [] });
  await Promise.all([m._settled(a.id), m._settled(b.id), m._settled(c.id)]);
  expect(m.listJobs().length).toBe(2);       // only newest 2 terminal kept
  expect(m.getJob(a.id)).toBeUndefined();     // oldest evicted
  expect(m.getJob(c.id)).toBeTruthy();        // newest kept
});

test('sudo phrase split across stderr chunks still -> needs-interactive', async () => {
  const m = make({ sshStream: (argv, { onData }) => {
    onData?.('sudo: a terminal is required to ', 'stderr');
    onData?.('read the password; see below\n', 'stderr');
    return { done: Promise.resolve({ code: 1 }), kill() {} };
  } });
  const s = m.start(BOX, { tools: [] });
  await m._settled(s.id);
  expect(m.getJob(s.id).status).toBe('needs-interactive');
});

test('matching text on stdout does NOT trigger needs-interactive (stderr-scoped)', async () => {
  const m = make({ sshStream: (argv, { onData }) => {
    onData?.('installing ssh-askpass helper\n', 'stdout'); // regex-matching text, but on stdout
    onData?.('E: apt failed\n', 'stderr');
    return { done: Promise.resolve({ code: 1 }), kill() {} };
  } });
  const s = m.start(BOX, { tools: [] });
  await m._settled(s.id);
  expect(m.getJob(s.id).status).toBe('error');
});

test('needs-interactive job is NOT reconciled on load', () => {
  const m = make({ load: () => [{ id: 'ni', boxId: 'bni', status: 'needs-interactive', phase: null, createdAt: '2026-01-01T00:00:00.000Z', log: '' }] });
  expect(m.getJob('ni').status).toBe('needs-interactive');
});

test('prune keeps an in-flight running job even when newer terminal jobs arrive', async () => {
  let call = 0;
  const pending = { done: new Promise(() => {}), kill() {} };
  const m = make({ maxJobs: 1, sshStream: () => (call++ === 0 ? pending : { done: Promise.resolve({ code: 0 }), kill() {} }) });
  const a = m.start({ ...BOX, id: 'b1' }, { tools: [] }); // stays running (pending)
  const b = m.start({ ...BOX, id: 'b2' }, { tools: [] }); // completes
  await m._settled(b.id);
  expect(m.getJob(a.id)).toBeTruthy();
  expect(m.getJob(a.id).status).toBe('running');
  expect(m.getJob(b.id)).toBeTruthy();
  expect(m.getJob(b.id).status).toBe('done');
});

test('cancelForBox kills the running job handle', async () => {
  let killed = false;
  const m = make({ sshStream: () => ({ done: new Promise(() => {}), kill: () => { killed = true; } }) });
  m.start(BOX, { tools: [] });
  m.cancelForBox(BOX.id);
  expect(killed).toBe(true);
});

test('a malformed persisted row (null) is dropped on load, never a boot crash', () => {
  const good = {
    id: 'job-ok', boxId: 'b9', boxLabel: 'ok', status: 'done', phase: null,
    options: { ohMyTmux: false, ohMyZsh: false, ohMyBash: false, tools: [] },
    log: '', error: null, createdAt: '2026-07-18T00:00:00.000Z', finishedAt: '2026-07-18T00:00:01.000Z',
  };
  const m = make({ load: () => [null, 'junk', { noId: true }, good] });
  const listed = m.listJobs();
  expect(listed).toHaveLength(1);
  expect(listed[0].id).toBe('job-ok');
});

test('starting a new setup for a box supersedes its stale needs-interactive job', async () => {
  const m = make({ sshStream: sudoSsh('sudo: a terminal is required to read the password\n', 1) });
  const first = m.start(BOX, {});
  await m._settled(first.id);
  expect(m.getJob(first.id).status).toBe('needs-interactive');

  const second = m.start(BOX, {});
  await m._settled(second.id);
  expect(second.id).not.toBe(first.id);
  const old = m.getJob(first.id);
  expect(old.status).toBe('superseded');
  expect(old.finishedAt).toBeTruthy();
});

test('superseded jobs count as terminal history and are pruned past maxJobs', async () => {
  const m = make({ sshStream: sudoSsh('sudo: a terminal is required to read the password\n', 1), maxJobs: 0 });
  const first = m.start(BOX, {});
  await m._settled(first.id);
  const second = m.start(BOX, {});
  await m._settled(second.id);
  // maxJobs 0 keeps no terminal history: the superseded job is gone, the live
  // needs-interactive one (non-terminal) is retained.
  expect(m.getJob(first.id)).toBeUndefined();
  expect(m.getJob(second.id)).toBeTruthy();
});

test('cancelForBox during the waiting-ssh phase stops the job before any ssh is spawned', async () => {
  const ssh = fakeSsh({ chunks: [], code: 0 });
  let m;
  // The cancel arrives while the readiness probe is still failing.
  const probe = async () => { m.cancelForBox(BOX.id); return false; };
  m = make({ sshStream: ssh, probe, readyAttempts: 5, readyDelayMs: 0 });
  const s = m.start(BOX, {}, { waitForSsh: true });
  await m._settled(s.id);
  const job = m.getJob(s.id);
  expect(job.status).toBe('error');
  expect(job.error).toMatch(/cancel/i);
  expect(ssh.calls).toHaveLength(0);
});

test('streaming output coalesces persistence instead of one full save per chunk', async () => {
  const chunks = Array.from({ length: 100 }, (_, i) => ['stdout', `line-${i}\n`]);
  let saves = 0;
  const m = make({ sshStream: fakeSsh({ chunks, code: 0 }), save: () => { saves += 1; }, nowMs: () => 0 });
  const s = m.start(BOX, {});
  await m._settled(s.id);
  expect(m.getJob(s.id).log).toContain('line-99'); // nothing lost
  expect(m.getJob(s.id).status).toBe('done');
  expect(saves).toBeLessThan(10); // was one save per chunk (~100+)
});

test('a large output burst still persists promptly via the byte threshold', async () => {
  let saves = 0;
  const m = make({ sshStream: fakeSsh({ chunks: [['stdout', 'x'.repeat(9000)]], code: 0 }), save: () => { saves += 1; }, nowMs: () => 0 });
  const baseline = saves;
  const s = m.start(BOX, {});
  await m._settled(s.id);
  expect(m.getJob(s.id).log).toContain('xxx');
  expect(saves).toBeGreaterThan(baseline); // the 9KB chunk itself forced a persist
});

test('seeds before done, records the result, and exposes it on the summary', async () => {
  const seen = [];
  const m = make({ seed: async (box) => { seen.push(box.id); return [{ target: 'claude', ok: true }]; } });
  const s = m.start(BOX, { tools: [], seedAiAuth: true });
  await m._settled(s.id);
  const job = m.getJob(s.id);
  expect(seen).toEqual(['b1']);
  expect(job.seed).toEqual([{ target: 'claude', ok: true }]);
  expect(job.status).toBe('done');
  expect(m.listJobs()[0].seed).toEqual([{ target: 'claude', ok: true }]);
});

test('phase is seeding while the seed is in flight; done only after it settles', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const m = make({ seed: async () => { await gate; return [{ target: 'codex', ok: true }]; } });
  const s = m.start(BOX, { tools: [], seedAiAuth: true });
  await waitFor(() => m.getJob(s.id).phase === 'seeding');
  expect(m.getJob(s.id).status).toBe('running');
  release();
  await m._settled(s.id);
  expect(m.getJob(s.id).status).toBe('done');
  expect(m.getJob(s.id).phase).toBe(null);
});

test('seedAiAuth off: the seed never runs', async () => {
  let calls = 0;
  const m = make({ seed: async () => { calls += 1; return []; } });
  const s = m.start(BOX, { tools: [] });
  await m._settled(s.id);
  expect(calls).toBe(0);
  expect(m.getJob(s.id).seed).toBeUndefined();
  expect(m.getJob(s.id).status).toBe('done');
});

test('no seeder wired: seedAiAuth is skipped rather than failing', async () => {
  const m = make();
  const s = m.start(BOX, { tools: [], seedAiAuth: true });
  await m._settled(s.id);
  expect(m.getJob(s.id).status).toBe('done');
  expect(m.getJob(s.id).seed).toBeUndefined();
});

test('a rejecting seed is recorded but never fails the job', async () => {
  const m = make({ seed: async () => { throw new Error('boom'); } });
  const s = m.start(BOX, { tools: [], seedAiAuth: true });
  await m._settled(s.id);
  const job = m.getJob(s.id);
  expect(job.status).toBe('done');
  expect(job.seed).toEqual([{ target: 'all', ok: false, error: 'seed failed' }]);
  expect(job.error).toBe(null);
  expect(JSON.stringify(job)).not.toContain('boom');
});

test('seed survives save -> load into a fresh manager', async () => {
  const rows = [];
  const m = make({
    save: (jobs) => { rows.length = 0; rows.push(...jobs); },
    seed: async () => [{ target: 'claude', ok: true }],
  });
  const s = m.start(BOX, { tools: [], seedAiAuth: true });
  await m._settled(s.id);
  const m2 = make({ load: () => JSON.parse(JSON.stringify(rows)) });
  expect(m2.getJob(s.id).seed).toEqual([{ target: 'claude', ok: true }]);
});

test('claude tool selected: statusline and agent-hooks both run and land in the summary', async () => {
  const seen = [];
  const m = make({
    pushStatusline: async (box) => { seen.push(`sl:${box.id}`); return { target: 'statusline', ok: true }; },
    pushAgentHooks: async (box) => { seen.push(`ah:${box.id}`); return { target: 'agent-hooks', ok: true }; },
  });
  const s = m.start(BOX, { tools: ['claude'] });
  await m._settled(s.id);
  const job = m.getJob(s.id);
  expect(job.status).toBe('done');
  expect(seen).toEqual([`sl:${BOX.id}`, `ah:${BOX.id}`]);
  expect(job.statusline).toEqual({ target: 'statusline', ok: true });
  expect(job.agentHooks).toEqual({ target: 'agent-hooks', ok: true });
  expect(m.listJobs()[0].agentHooks).toEqual({ target: 'agent-hooks', ok: true });
});

test('claude tool NOT selected: neither statusline nor agent-hooks runs (strict one-knob)', async () => {
  let calls = 0;
  const m = make({
    pushStatusline: async () => { calls += 1; return { target: 'statusline', ok: true }; },
    pushAgentHooks: async () => { calls += 1; return { target: 'agent-hooks', ok: true }; },
  });
  const s = m.start(BOX, { tools: ['git', 'node'] });
  await m._settled(s.id);
  expect(calls).toBe(0);
  expect(m.getJob(s.id).statusline).toBeUndefined();
  expect(m.getJob(s.id).agentHooks).toBeUndefined();
  expect(m.getJob(s.id).status).toBe('done');
});

test('empty options run neither push — unchecked touches nothing claude-related', async () => {
  let calls = 0;
  const m = make({
    pushStatusline: async () => { calls += 1; return { target: 'statusline', ok: true }; },
    pushAgentHooks: async () => { calls += 1; return { target: 'agent-hooks', ok: true }; },
  });
  const s = m.start(BOX, {});
  await m._settled(s.id);
  expect(calls).toBe(0);
  expect(m.getJob(s.id).status).toBe('done');
});

test('legacy claudeStatusline flag from a stale bundle still runs the whole claude stack', async () => {
  const order = [];
  const m = make({
    pushStatusline: async () => { order.push('statusline'); return { target: 'statusline', ok: true }; },
    pushAgentHooks: async () => { order.push('agent-hooks'); return { target: 'agent-hooks', ok: true }; },
  });
  const s = m.start(BOX, { tools: [], claudeStatusline: true });
  await m._settled(s.id);
  expect(order).toEqual(['statusline', 'agent-hooks']);
});

test('no pushers wired: the claude selection is skipped rather than failing', async () => {
  const m = make();
  const s = m.start(BOX, { tools: ['claude'] });
  await m._settled(s.id);
  expect(m.getJob(s.id).status).toBe('done');
  expect(m.getJob(s.id).statusline).toBeUndefined();
  expect(m.getJob(s.id).agentHooks).toBeUndefined();
});

test('statusline push failure is recorded, never promoted to a job failure', async () => {
  const m = make({ pushStatusline: async () => { throw new Error('boom'); } });
  const s = m.start(BOX, { tools: ['claude'] });
  await m._settled(s.id);
  const job = m.getJob(s.id);
  expect(job.status).toBe('done');
  expect(job.statusline).toEqual({ target: 'statusline', ok: false, error: 'statusline push failed' });
});

test('agent-hooks push failure is recorded, never promoted to a job failure', async () => {
  const m = make({ pushAgentHooks: async () => { throw new Error('boom'); } });
  const s = m.start(BOX, { tools: ['claude'] });
  await m._settled(s.id);
  const job = m.getJob(s.id);
  expect(job.status).toBe('done');
  expect(job.agentHooks).toEqual({ target: 'agent-hooks', ok: false, error: 'agent hooks push failed' });
});

test('claude stack order: statusline, then agent-hooks, then ensureSession', async () => {
  const order = [];
  const m = make({
    pushStatusline: async () => { order.push('statusline'); return { target: 'statusline', ok: true }; },
    pushAgentHooks: async () => { order.push('agent-hooks'); return { target: 'agent-hooks', ok: true }; },
    ensureSession: async () => { order.push('session'); },
  });
  const s = m.start(BOX, { tools: ['claude'] });
  await m._settled(s.id);
  expect(order).toEqual(['statusline', 'agent-hooks', 'session']);
});

// --- opencode-plugin phase ---------------------------------------------------

test('opencode tool selected: the opencode-plugin phase runs after voice-link, before the saved script, and lands on the job', async () => {
  const order = [];
  let phaseSeen = null;
  const m = make({
    pushVoiceLink: async () => { order.push('voice-link'); return { target: 'voice-link', ok: true }; },
    pushOpencodePlugin: async (box) => {
      phaseSeen = m.listJobs()[0].phase;
      order.push(`opencode-plugin:${box.id}`);
      return { target: 'opencode-plugin', ok: true };
    },
    getScript: async (id) => { order.push(`script:${id}`); return SCRIPT_REC; },
    ensureSession: async () => { order.push('session'); },
  });
  const s = m.start(BOX, { tools: ['claude', 'opencode'], scriptId: 'fs-1' });
  await m._settled(s.id);
  const job = m.getJob(s.id);
  expect(job.status).toBe('done');
  expect(order).toEqual(['voice-link', `opencode-plugin:${BOX.id}`, 'script:fs-1', 'session']);
  expect(phaseSeen).toBe('opencode-plugin');
  expect(job.opencodePlugin).toEqual({ target: 'opencode-plugin', ok: true });
  expect(m.listJobs()[0].opencodePlugin).toEqual({ target: 'opencode-plugin', ok: true });
});

test('opencode tool NOT selected: the opencode-plugin phase never runs', async () => {
  let calls = 0;
  const m = make({ pushOpencodePlugin: async () => { calls += 1; return { target: 'opencode-plugin', ok: true }; } });
  const s = m.start(BOX, { tools: ['claude', 'git'] });
  await m._settled(s.id);
  expect(calls).toBe(0);
  expect(m.getJob(s.id).opencodePlugin).toBeUndefined();
  expect(m.listJobs()[0].opencodePlugin).toBe(null);
  expect(m.getJob(s.id).status).toBe('done');
});

test('a throwing opencode-plugin push is recorded, never promoted to a job failure', async () => {
  const m = make({ pushOpencodePlugin: async () => { throw new Error('boom'); } });
  const s = m.start(BOX, { tools: ['opencode'] });
  await m._settled(s.id);
  const job = m.getJob(s.id);
  expect(job.status).toBe('done');
  expect(job.opencodePlugin).toEqual({ target: 'opencode-plugin', ok: false, error: 'opencode plugin push failed' });
});

const SUDO = 'sudo: a terminal is required to read the password; see below\n';

test('interactive finish seeds via getBox, then reaches done', async () => {
  let asked = null;
  const m = make({
    sshStream: sudoSsh(SUDO, 1),
    getBox: async (id) => { asked = id; return BOX; },
    seed: async () => [{ target: 'codex', ok: true }],
  });
  const s = m.start(BOX, { tools: [], seedAiAuth: true });
  await m._settled(s.id);
  expect(m.getJob(s.id).status).toBe('needs-interactive');

  m.markInteractiveResult(BOX.id, 0);
  await m._settled(s.id);
  expect(asked).toBe('b1');
  expect(m.getJob(s.id).seed).toEqual([{ target: 'codex', ok: true }]);
  expect(m.getJob(s.id).status).toBe('done');
});

test('a second interactive result during the seed does not seed twice', async () => {
  let calls = 0;
  let release;
  const gate = new Promise((r) => { release = r; });
  const m = make({
    sshStream: sudoSsh(SUDO, 1),
    getBox: async () => BOX,
    seed: async () => { calls += 1; await gate; return [{ target: 'claude', ok: true }]; },
  });
  const s = m.start(BOX, { tools: [], seedAiAuth: true });
  await m._settled(s.id);

  m.markInteractiveResult(BOX.id, 0);
  m.markInteractiveResult(BOX.id, 0);
  release();
  await m._settled(s.id);
  expect(calls).toBe(1);
  expect(m.getJob(s.id).status).toBe('done');
});

test('box deleted before the interactive finish: done without seeding', async () => {
  let calls = 0;
  const m = make({
    sshStream: sudoSsh(SUDO, 1),
    getBox: async () => null,
    seed: async () => { calls += 1; return []; },
  });
  const s = m.start(BOX, { tools: [], seedAiAuth: true });
  await m._settled(s.id);
  m.markInteractiveResult(BOX.id, 0);
  await m._settled(s.id);
  expect(calls).toBe(0);
  expect(m.getJob(s.id).status).toBe('done');
});

test('a getBox that throws still lets the job finish', async () => {
  let calls = 0;
  const m = make({
    sshStream: sudoSsh(SUDO, 1),
    getBox: async () => { throw new Error('store offline'); },
    seed: async () => { calls += 1; return []; },
  });
  const s = m.start(BOX, { tools: [], seedAiAuth: true });
  await m._settled(s.id);
  m.markInteractiveResult(BOX.id, 0);
  await m._settled(s.id);
  expect(calls).toBe(0);
  expect(m.getJob(s.id).status).toBe('done');
});

test('cancel arriving after the script exits skips the seed', async () => {
  let calls = 0;
  let finishSsh;
  const ssh = () => ({ done: new Promise((r) => { finishSsh = () => r({ code: 0 }); }), kill() {} });
  const m = make({ sshStream: ssh, seed: async () => { calls += 1; return []; } });
  const s = m.start(BOX, { tools: [], seedAiAuth: true });
  m.cancelForBox(BOX.id);
  finishSsh();
  await m._settled(s.id);
  expect(calls).toBe(0);
  expect(m.getJob(s.id).status).toBe('done');
});

test('a non-zero interactive result still leaves the job needs-interactive', async () => {
  let calls = 0;
  const m = make({
    sshStream: sudoSsh(SUDO, 1),
    getBox: async () => BOX,
    seed: async () => { calls += 1; return []; },
  });
  const s = m.start(BOX, { tools: [], seedAiAuth: true });
  await m._settled(s.id);
  m.markInteractiveResult(BOX.id, 1);
  await m._settled(s.id);
  expect(calls).toBe(0);
  expect(m.getJob(s.id).status).toBe('needs-interactive');
});

test('the tmux session is created after seeding, never before', async () => {
  // The whole point: a session created before the seed holds a shell whose
  // environment predates the token export in the rc files.
  const order = [];
  const m = make({
    seed: async () => { order.push('seed'); return [{ target: 'claude', ok: true }]; },
    ensureSession: async () => { order.push('session'); },
  });
  const s = m.start(BOX, { tools: [], seedAiAuth: true });
  await m._settled(s.id);
  expect(order).toEqual(['seed', 'session']);
  expect(m.getJob(s.id).status).toBe('done');
});

test('the session is still created when nothing is seeded', async () => {
  const seen = [];
  const m = make({ ensureSession: async (box, options) => { seen.push([box.id, options.ohMyZsh]); } });
  const s = m.start(BOX, { tools: [], ohMyZsh: true });
  await m._settled(s.id);
  expect(seen).toEqual([['b1', true]]);
  expect(m.getJob(s.id).status).toBe('done');
});

test('a failing ensureSession never fails the job', async () => {
  // Attaching creates the session anyway (new-session -A), so a failure here
  // costs a convenience, not the box.
  const m = make({ ensureSession: async () => { throw new Error('nope'); } });
  const s = m.start(BOX, { tools: [] });
  await m._settled(s.id);
  expect(m.getJob(s.id).status).toBe('done');
  expect(m.getJob(s.id).error).toBe(null);
});

test('interactive finish also creates the session after seeding', async () => {
  const order = [];
  const m = make({
    sshStream: sudoSsh('sudo: a terminal is required to read the password\n', 1),
    getBox: async () => BOX,
    seed: async () => { order.push('seed'); return []; },
    ensureSession: async () => { order.push('session'); },
  });
  const s = m.start(BOX, { tools: [], seedAiAuth: true });
  await m._settled(s.id);
  m.markInteractiveResult(BOX.id, 0);
  await m._settled(s.id);
  expect(order).toEqual(['seed', 'session']);
});

// --- post-setup saved script -------------------------------------------------

const SCRIPT_REC = { id: 'fs-1', name: 'bootstrap', script: 'echo hi\n', createdAt: 'now', updatedAt: 'now' };

// The whole point of the phase's position: a script that edits .zshrc/.bashrc/
// .tmux.conf must land before the box's tmux session is created, because a
// shell reads its rc files once, at startup.
test('a selected saved script runs after agent-hooks and strictly before ensureSession', async () => {
  const order = [];
  const m = make({
    pushStatusline: async () => { order.push('statusline'); return { target: 'statusline', ok: true }; },
    pushAgentHooks: async () => { order.push('agent-hooks'); return { target: 'agent-hooks', ok: true }; },
    getScript: async (id) => { order.push(`script:${id}`); return SCRIPT_REC; },
    ensureSession: async () => { order.push('session'); },
  });
  const s = m.start(BOX, { tools: ['claude'], scriptId: 'fs-1', scriptName: 'bootstrap' });
  await m._settled(s.id);
  expect(order).toEqual(['statusline', 'agent-hooks', 'script:fs-1', 'session']);
  expect(m.getJob(s.id).postScript).toEqual({ target: 'bootstrap', ok: true });
  expect(m.listJobs()[0].postScript).toEqual({ target: 'bootstrap', ok: true });
});

test('no scriptId: getScript is never called and the summary reports null', async () => {
  let calls = 0;
  const m = make({ getScript: async () => { calls += 1; return SCRIPT_REC; } });
  const s = m.start(BOX, { tools: [] });
  await m._settled(s.id);
  expect(calls).toBe(0);
  expect(m.getJob(s.id).postScript).toBeUndefined();
  expect(m.listJobs()[0].postScript).toBeNull();
});

// An unwired manager skips the phase, which is what every construction above
// this line does — the default is what keeps them all passing untouched.
test('getScript unwired: a scriptId is skipped rather than failing', async () => {
  const m = make();
  const s = m.start(BOX, { tools: [], scriptId: 'fs-1' });
  await m._settled(s.id);
  expect(m.getJob(s.id).status).toBe('done');
  expect(m.getJob(s.id).postScript).toBeUndefined();
});

test('a script deleted between selection and run records a skip and opens no ssh for it', async () => {
  const ssh = fakeSsh({ chunks: [['stdout', 'ok\n']], code: 0 });
  const m = make({ sshStream: ssh, getScript: async () => null });
  const s = m.start(BOX, { tools: [], scriptId: 'fs-gone', scriptName: 'bootstrap' });
  await m._settled(s.id);
  const job = m.getJob(s.id);
  expect(job.status).toBe('done');
  expect(job.postScript).toEqual({ target: 'bootstrap', ok: false, skipped: 'saved script no longer exists' });
  expect(ssh.calls.length).toBe(1); // the setup run only
});

// Setup itself succeeded — tmux and the tools installed and the box is usable.
// Marking it broken over the operator's own script would be wrong, and Retry
// would re-run the ENTIRE setup just to retry one script.
test('a non-zero script exit is recorded, the job still reaches done, and the session is still created', async () => {
  const order = [];
  let call = 0;
  const ssh = (argv, { onData } = {}) => {
    call += 1;
    const code = call === 1 ? 0 : 2; // setup ok, saved script fails
    onData?.(call === 1 ? 'installing\n' : 'boom\n', 'stdout');
    return { done: Promise.resolve({ code }), kill() {} };
  };
  const m = make({ sshStream: ssh, getScript: async () => SCRIPT_REC, ensureSession: async () => { order.push('session'); } });
  const s = m.start(BOX, { tools: [], scriptId: 'fs-1' });
  await m._settled(s.id);
  const job = m.getJob(s.id);
  expect(job.status).toBe('done');
  expect(job.error).toBe(null);
  expect(job.postScript).toEqual({ target: 'bootstrap', ok: false, error: 'exited 2' });
  expect(job.log).toContain('boom'); // output lands in the shared job log
  expect(order).toEqual(['session']);
});

test('a script that times out says so rather than reporting a bare exit code', async () => {
  let call = 0;
  const ssh = () => { call += 1; return { done: Promise.resolve({ code: call === 1 ? 0 : 124 }), kill() {} }; };
  const m = make({ sshStream: ssh, getScript: async () => SCRIPT_REC });
  const s = m.start(BOX, { tools: [], scriptId: 'fs-1' });
  await m._settled(s.id);
  expect(m.getJob(s.id).postScript).toEqual({ target: 'bootstrap', ok: false, error: 'script timed out' });
});

test('a getScript that throws is recorded, never promoted', async () => {
  const m = make({ getScript: async () => { throw new Error('disk'); } });
  const s = m.start(BOX, { tools: [], scriptId: 'fs-1', scriptName: 'bootstrap' });
  await m._settled(s.id);
  const job = m.getJob(s.id);
  expect(job.status).toBe('done');
  expect(job.postScript).toEqual({ target: 'bootstrap', ok: false, error: 'saved script could not be read' });
});

// The resolved record's own name wins over the frozen label: the label exists
// for the window before resolution (and for a script that has since vanished).
test('the result is labelled with the resolved name, not the frozen one', async () => {
  const m = make({ getScript: async () => ({ ...SCRIPT_REC, name: 'renamed' }) });
  const s = m.start(BOX, { tools: [], scriptId: 'fs-1', scriptName: 'bootstrap' });
  await m._settled(s.id);
  expect(m.getJob(s.id).postScript).toEqual({ target: 'renamed', ok: true });
});

test('the interactive finish also runs the saved script, before the session', async () => {
  const order = [];
  const m = make({
    sshStream: sudoSsh(SUDO, 1),
    getBox: async () => BOX,
    getScript: async () => { order.push('script'); return SCRIPT_REC; },
    ensureSession: async () => { order.push('session'); },
  });
  const s = m.start(BOX, { tools: [], scriptId: 'fs-1' });
  await m._settled(s.id);
  m.markInteractiveResult(BOX.id, 0);
  await m._settled(s.id);
  expect(order).toEqual(['script', 'session']);
});

test('cancelling during the script phase kills its ssh handle', async () => {
  let killed = false;
  let call = 0;
  const ssh = () => {
    call += 1;
    if (call === 1) return { done: Promise.resolve({ code: 0 }), kill() {} };
    return { done: new Promise(() => {}), kill: () => { killed = true; } };
  };
  const m = make({ sshStream: ssh, getScript: async () => SCRIPT_REC });
  const s = m.start(BOX, { tools: [], scriptId: 'fs-1' });
  await waitFor(() => m.getJob(s.id).phase === 'script');
  m.cancelForBox(BOX.id);
  expect(killed).toBe(true);
});

// The id is what selects; the name only labels. A name with no id would be a
// label for nothing, and is dropped rather than persisted as a half-selection.
test('options normalize the selection: id trimmed, blank or orphan name dropped', async () => {
  const m = make({ getScript: async () => SCRIPT_REC });
  const a = m.start(BOX, { tools: [], scriptId: '  fs-1  ', scriptName: '   ' });
  expect(a.options.scriptId).toBe('fs-1');
  expect(a.options.scriptName).toBe(null);
  await m._settled(a.id);

  const m2 = make();
  const b = m2.start(BOX, { tools: [], scriptName: 'bootstrap' });
  expect(b.options.scriptId).toBe(null);
  expect(b.options.scriptName).toBe(null);
  await m2._settled(b.id);
});

test('claude tool selected: the voice-link phase runs after agent-hooks and lands on the job and the summary', async () => {
  const seen = [];
  const m = make({
    pushStatusline: async () => { seen.push('sl'); return { target: 'statusline', ok: true }; },
    pushAgentHooks: async () => { seen.push('ah'); return { target: 'agent-hooks', ok: true }; },
    pushVoiceLink: async (box) => { seen.push(`vl:${box.id}`); return { target: 'voice-link', ok: true, settings: 'applied' }; },
  });
  const s = m.start(BOX, { tools: ['claude'] });
  await m._settled(s.id);
  const job = m.getJob(s.id);
  expect(job.status).toBe('done');
  expect(seen).toEqual(['sl', 'ah', `vl:${BOX.id}`]);
  expect(job.voiceLink).toEqual({ target: 'voice-link', ok: true, settings: 'applied' });
  expect(m.listJobs()[0].voiceLink).toEqual({ target: 'voice-link', ok: true, settings: 'applied' });
});

test('no claude tool: the voice-link phase is skipped entirely', async () => {
  let called = 0;
  const m = make({ pushVoiceLink: async () => { called++; return { target: 'voice-link', ok: true }; } });
  const s = m.start(BOX, { tools: ['git'] });
  await m._settled(s.id);
  expect(called).toBe(0);
  expect(m.getJob(s.id).voiceLink).toBeUndefined();
});

test('a failing voice-link push is recorded, never promoted', async () => {
  const m = make({ pushVoiceLink: async () => { throw new Error('boom'); } });
  const s = m.start(BOX, { tools: ['claude'] });
  await m._settled(s.id);
  const job = m.getJob(s.id);
  expect(job.status).toBe('done');
  expect(job.voiceLink).toEqual({ target: 'voice-link', ok: false, error: 'voice link push failed' });
});

test('voice-link runs before the saved script and before the session is created', async () => {
  const order = [];
  const m = make({
    pushVoiceLink: async () => { order.push('voice-link'); return { target: 'voice-link', ok: true }; },
    getScript: async (id) => { order.push(`script:${id}`); return SCRIPT_REC; },
    ensureSession: async () => { order.push('session'); },
  });
  const s = m.start(BOX, { tools: ['claude'], scriptId: 'fs-1' });
  await m._settled(s.id);
  expect(order).toEqual(['voice-link', 'script:fs-1', 'session']);
});

// The setup run's stderr is written by the box (sshd banners, login-shell and
// script output), and the prompt sniffers run on every chunk. The regexes they
// replace backtracked per start position (`sudo:[^\n]*…`, `\([^)]*…[^)]*\)`), so
// a line of repeated `sudo:` or an unclosed `Permission denied (` was quadratic.
const LEGACY_SUDO_PW_RE = /a terminal is required to read the password|sudo:[^\n]*password is required|askpass/i;
const LEGACY_SSH_PW_RE = /Permission denied \([^)]*(?:password|keyboard-interactive)[^)]*\)/i;

test('sudoPasswordPrompt and sshPasswordDenial agree with the regexes they replaced', () => {
  const samples = [
    'sudo: a terminal is required to read the password; either use the -S option',
    'sudo: a password is required',
    'SUDO: A PASSWORD IS REQUIRED',
    'sudo: no askpass program specified, try setting SUDO_ASKPASS',
    'sudo: some other failure\npassword is required',
    'password is required sudo:',
    'root@192.168.1.10: Permission denied (publickey,password).',
    'Permission denied (publickey,keyboard-interactive).',
    'permission denied (PUBLICKEY,PASSWORD)',
    'Permission denied (publickey).',
    'Permission denied (publickey,password',
    'Permission denied (x) Permission denied (password)',
    'Permission denied (Permission denied (password)',
    'Permission denied (\npassword)',
    'Permission denied  (password)',
    '',
  ];
  const alphabet = ['sudo:', ' password is required', 'askpass', 'Permission denied (', 'password', 'keyboard-interactive', ')', '\n', 'x', ' ', 'a terminal is required to read the password', 'PASSWORD'];
  let seed = 7;
  const rand = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  for (let i = 0; i < 20000; i++) {
    let s = '';
    for (let k = rand(8); k > 0; k--) s += alphabet[rand(alphabet.length)];
    samples.push(s);
  }
  for (const s of samples) {
    expect(sudoPasswordPrompt(s), JSON.stringify(s)).toBe(LEGACY_SUDO_PW_RE.test(s));
    expect(sshPasswordDenial(s), JSON.stringify(s)).toBe(LEGACY_SSH_PW_RE.test(s));
  }
});

test('the prompt sniffers stay linear on hostile stderr', () => {
  for (const s of ['sudo:'.repeat(100_000), 'Permission denied ('.repeat(20_000), `Permission denied (${'x'.repeat(400_000)}`]) {
    const t0 = performance.now();
    expect(sudoPasswordPrompt(s)).toBe(false);
    expect(sshPasswordDenial(s)).toBe(false);
    expect(performance.now() - t0).toBeLessThan(250);
  }
});

// --- osc-reporter phase ------------------------------------------------------

test('osc-reporter phase runs after opencode-plugin and before the saved script, with no tools selected, and lands on the job', async () => {
  const order = [];
  let phaseSeen = null;
  const m = make({
    pushOpencodePlugin: async () => { order.push('opencode-plugin'); return { target: 'opencode-plugin', ok: true }; },
    pushOscReporter: async (box) => {
      phaseSeen = m.listJobs()[0].phase;
      order.push(`osc-reporter:${box.id}`);
      return { target: 'osc-reporter', ok: true };
    },
    getScript: async (id) => { order.push(`script:${id}`); return SCRIPT_REC; },
    ensureSession: async () => { order.push('session'); },
  });
  const s = m.start(BOX, { tools: ['claude', 'opencode'], scriptId: 'fs-1' });
  await m._settled(s.id);
  const job = m.getJob(s.id);
  expect(job.status).toBe('done');
  expect(order).toEqual(['opencode-plugin', `osc-reporter:${BOX.id}`, 'script:fs-1', 'session']);
  expect(phaseSeen).toBe('osc-reporter');
  expect(job.oscReporter).toEqual({ target: 'osc-reporter', ok: true });
  expect(m.listJobs()[0].oscReporter).toEqual({ target: 'osc-reporter', ok: true });

  let calls = 0;
  const m2 = make({ pushOscReporter: async () => { calls += 1; return { target: 'osc-reporter', ok: true }; } });
  const s2 = m2.start(BOX, { tools: [] });
  await m2._settled(s2.id);
  expect(calls).toBe(1);
});

test('osc-reporter unwired: the job field is absent and listJobs reports null', async () => {
  const m = make({});
  const s = m.start(BOX, { tools: ['git'] });
  await m._settled(s.id);
  expect(m.getJob(s.id).oscReporter).toBeUndefined();
  expect(m.listJobs()[0].oscReporter).toBe(null);
  expect(m.getJob(s.id).status).toBe('done');
});

test('a throwing osc-reporter push is recorded, never promoted to a job failure', async () => {
  const m = make({ pushOscReporter: async () => { throw new Error('boom'); } });
  const s = m.start(BOX, { tools: [] });
  await m._settled(s.id);
  const job = m.getJob(s.id);
  expect(job.status).toBe('done');
  expect(job.oscReporter).toEqual({ target: 'osc-reporter', ok: false, error: 'osc reporter push failed' });
});

// --- github-access phase -----------------------------------------------------

test('github-access runs between osc-reporter and the saved script, for a box that wants it, and lands on the job', async () => {
  const order = [];
  let phaseSeen = null;
  const m = make({
    pushOscReporter: async () => { order.push('osc-reporter'); return { target: 'osc-reporter', ok: true }; },
    wantsGithubAccess: async (boxId) => { order.push(`wants:${boxId}`); return true; },
    pushGithubAccess: async (box) => {
      phaseSeen = m.listJobs()[0].phase;
      order.push(`github-access:${box.id}`);
      return { target: 'github-access', ok: true };
    },
    getScript: async (id) => { order.push(`script:${id}`); return SCRIPT_REC; },
    ensureSession: async () => { order.push('session'); },
  });
  const s = m.start(BOX, { tools: [], scriptId: 'fs-1' });
  await m._settled(s.id);
  expect(m.getJob(s.id).status).toBe('done');
  expect(order).toEqual(['osc-reporter', `wants:${BOX.id}`, `github-access:${BOX.id}`, 'script:fs-1', 'session']);
  expect(phaseSeen).toBe('github-access');
  expect(m.getJob(s.id).githubAccess).toEqual({ target: 'github-access', ok: true });
  expect(m.listJobs()[0].githubAccess).toEqual({ target: 'github-access', ok: true });
});

test('github-access is skipped when the box does not want it, when that cannot be told, and when half wired', async () => {
  let calls = 0;
  const pushGithubAccess = async () => { calls += 1; return { target: 'github-access', ok: true }; };
  for (const parts of [
    {},
    { pushGithubAccess },
    { wantsGithubAccess: async () => true },
    { pushGithubAccess, wantsGithubAccess: async () => false },
    { pushGithubAccess, wantsGithubAccess: async () => { throw new Error('boom'); } },
    { pushGithubAccess, wantsGithubAccess: () => { throw new Error('boom'); } },
  ]) {
    let sessions = 0;
    const m = make({ ...parts, ensureSession: async () => { sessions += 1; } });
    const s = m.start(BOX, { tools: [] });
    await m._settled(s.id);
    expect(m.getJob(s.id)).toMatchObject({ status: 'done', error: null });
    expect(m.getJob(s.id).githubAccess).toBeUndefined();
    expect(m.listJobs()[0].githubAccess).toBe(null);
    expect(sessions).toBe(1);
  }
  expect(calls).toBe(0);
});

test('a failing github-access push is recorded, never promoted to a job failure', async () => {
  const failed = { target: 'github-access', ok: false, error: 'could not reach GitHub' };
  for (const [pushGithubAccess, result] of [
    [async () => failed, failed],
    [async () => { throw new Error('ghs_secret'); }, { target: 'github-access', ok: false, error: 'github access push failed' }],
  ]) {
    const m = make({ wantsGithubAccess: async () => true, pushGithubAccess });
    const s = m.start(BOX, { tools: [] });
    await m._settled(s.id);
    expect(m.getJob(s.id)).toMatchObject({ status: 'done', error: null });
    expect(m.getJob(s.id).githubAccess).toEqual(result);
  }
});

test('a job cancelled while github-access is asked about pushes nothing', async () => {
  let calls = 0;
  const m = make({
    wantsGithubAccess: async () => { m.cancelForBox(BOX.id); return true; },
    pushGithubAccess: async () => { calls += 1; return { target: 'github-access', ok: true }; },
  });
  await m._settled(m.start(BOX, { tools: [] }).id);
  expect(calls).toBe(0);
});

// --- agent-mail phase --------------------------------------------------------

test('agent-mail runs after agent-hooks and before voice-link, only with the claude selection', async () => {
  const order = [];
  let phaseSeen = null;
  const m = make({
    pushAgentHooks: async () => { order.push('agent-hooks'); return { target: 'agent-hooks', ok: true }; },
    pushAgentMail: async (box) => {
      phaseSeen = m.listJobs()[0].phase;
      order.push(`agent-mail:${box.id}`);
      return { target: 'agent-mail', ok: true };
    },
    pushVoiceLink: async () => { order.push('voice-link'); return { target: 'voice-link', ok: true }; },
  });
  const s = m.start(BOX, { tools: ['claude'] });
  await m._settled(s.id);
  const job = m.getJob(s.id);
  expect(job.status).toBe('done');
  expect(order).toEqual(['agent-hooks', `agent-mail:${BOX.id}`, 'voice-link']);
  expect(phaseSeen).toBe('agent-mail');
  expect(job.agentMail).toEqual({ target: 'agent-mail', ok: true });
  expect(m.listJobs()[0].agentMail).toEqual({ target: 'agent-mail', ok: true });

  // The legacy statusline flag still asks for the Claude stack.
  let calls = 0;
  const m2 = make({ pushAgentMail: async () => { calls += 1; return { target: 'agent-mail', ok: true }; } });
  await m2._settled(m2.start(BOX, { tools: [], claudeStatusline: true }).id);
  expect(calls).toBe(1);
  // Without the claude or opencode selection no agent mail runs.
  const m3 = make({ pushAgentMail: async () => { calls += 1; return { target: 'agent-mail', ok: true }; } });
  const s3 = m3.start(BOX, { tools: ['git', 'tmux'] });
  await m3._settled(s3.id);
  expect(calls).toBe(1);
  expect(m3.getJob(s3.id).agentMail).toBeUndefined();
  expect(m3.listJobs()[0].agentMail).toBe(null);
});

test('agent-mail also runs for the opencode selection alone, before opencode-plugin, and moves no other Claude phase', async () => {
  const order = [];
  let phaseSeen = null;
  const m = make({
    pushStatusline: async () => { order.push('statusline'); return { target: 'statusline', ok: true }; },
    pushAgentHooks: async () => { order.push('agent-hooks'); return { target: 'agent-hooks', ok: true }; },
    pushAgentMail: async (box) => {
      phaseSeen = m.listJobs()[0].phase;
      order.push(`agent-mail:${box.id}`);
      return { target: 'agent-mail', ok: true, note: "OpenCode's part arrives with the OpenCode plugin" };
    },
    pushVoiceLink: async () => { order.push('voice-link'); return { target: 'voice-link', ok: true }; },
    pushOpencodePlugin: async () => { order.push('opencode-plugin'); return { target: 'opencode-plugin', ok: true }; },
  });
  const s = m.start(BOX, { tools: ['opencode'] });
  await m._settled(s.id);
  const job = m.getJob(s.id);
  expect(job.status).toBe('done');
  // The Claude-only phases stay behind the claude selection.
  expect(order).toEqual([`agent-mail:${BOX.id}`, 'opencode-plugin']);
  expect(phaseSeen).toBe('agent-mail');
  expect(job.agentMail).toEqual({ target: 'agent-mail', ok: true, note: "OpenCode's part arrives with the OpenCode plugin" });
  expect(job.statusline).toBeUndefined();
  expect(job.agentHooks).toBeUndefined();
  expect(job.voiceLink).toBeUndefined();

  // Both selections: the one agent-mail run, then the rest in their usual order.
  const both = [];
  const m2 = make({
    pushStatusline: async () => { both.push('statusline'); return { target: 'statusline', ok: true }; },
    pushAgentHooks: async () => { both.push('agent-hooks'); return { target: 'agent-hooks', ok: true }; },
    pushAgentMail: async () => { both.push('agent-mail'); return { target: 'agent-mail', ok: true }; },
    pushVoiceLink: async () => { both.push('voice-link'); return { target: 'voice-link', ok: true }; },
    pushOpencodePlugin: async () => { both.push('opencode-plugin'); return { target: 'opencode-plugin', ok: true }; },
  });
  await m2._settled(m2.start(BOX, { tools: ['claude', 'opencode'] }).id);
  expect(both).toEqual(['statusline', 'agent-hooks', 'agent-mail', 'voice-link', 'opencode-plugin']);
});

// The phase acts on the ticked selection (the operator's "unticked touches nothing" rule), so
// the manager hands it over: the legacy statusline flag counts as claude.
test('agent-mail is handed the ticked selection', async () => {
  const cases = [
    [{ tools: ['claude'] }, { claude: true, opencode: false }],
    [{ tools: ['opencode'] }, { claude: false, opencode: true }],
    [{ tools: ['claude', 'opencode', 'git'] }, { claude: true, opencode: true }],
    [{ tools: ['opencode'], claudeStatusline: true }, { claude: true, opencode: true }],
    [{ tools: [], claudeStatusline: true }, { claude: true, opencode: false }],
  ];
  for (const [options, want] of cases) {
    const seen = [];
    const m = make({ pushAgentMail: async (box, w) => { seen.push(w); return { target: 'agent-mail', ok: true }; } });
    await m._settled(m.start(BOX, options).id);
    expect(seen, JSON.stringify(options)).toEqual([want]);
  }
});

test('a throwing pushAgentMail is recorded and never fails the job; unwired, listJobs reports null', async () => {
  const order = [];
  const m = make({
    pushAgentMail: async () => { throw new Error('boom'); },
    pushVoiceLink: async () => { order.push('voice-link'); return { target: 'voice-link', ok: true }; },
  });
  const s = m.start(BOX, { tools: ['claude'] });
  await m._settled(s.id);
  const job = m.getJob(s.id);
  expect(job.status).toBe('done');
  expect(job.agentMail).toEqual({ target: 'agent-mail', ok: false, error: 'agent mail push failed' });
  expect(order).toEqual(['voice-link']);

  const u = make({});
  const su = u.start(BOX, { tools: ['claude'] });
  await u._settled(su.id);
  expect(u.getJob(su.id).status).toBe('done');
  expect(u.getJob(su.id).agentMail).toBeUndefined();
  expect(u.listJobs()[0].agentMail).toBe(null);
});

// index.js passes `pushAgentMail: null` when TMUXIFIER_AGENT_MAIL=off: the wiring is the switch.
test('pushAgentMail passed as null (messaging off): no agent-mail phase is entered, the rest of the claude stack still runs', async () => {
  const phases = [];
  const m = make({
    pushAgentMail: null,
    pushAgentHooks: async () => { phases.push(m.listJobs()[0].phase); return { target: 'agent-hooks', ok: true }; },
    pushVoiceLink: async () => { phases.push(m.listJobs()[0].phase); return { target: 'voice-link', ok: true }; },
  });
  const s = m.start(BOX, { tools: ['claude'] });
  await m._settled(s.id);
  const job = m.getJob(s.id);
  expect(job.status).toBe('done');
  expect(phases).toEqual(['agent-hooks', 'voice-link']);
  expect(job.agentMail).toBeUndefined();
  expect(m.listJobs()[0].agentMail).toBe(null);
  expect(job.agentHooks).toEqual({ target: 'agent-hooks', ok: true });
});

test('knownHostsFile is handed to buildSetupArgv; without it the option is unset', async () => {
  const optsSeen = async (overrides) => {
    const seen = [];
    const m = make({ buildSetupArgv: (_box, _script, opts) => { seen.push(opts); return ['argv']; }, ...overrides });
    const s = m.start(BOX, { tools: [] });
    await m._settled(s.id);
    return seen;
  };
  const withFile = await optsSeen({ knownHostsFile: '/srv/t/data/known_hosts' });
  expect(withFile.length).toBeGreaterThanOrEqual(1);
  for (const o of withFile) expect(o.knownHostsFile).toBe('/srv/t/data/known_hosts');
  const without = await optsSeen({});
  expect(without.length).toBeGreaterThanOrEqual(1);
  for (const o of without) expect(o.knownHostsFile).toBeUndefined();
});
