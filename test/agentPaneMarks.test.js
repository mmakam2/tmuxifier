import { describe, it, test, expect } from 'vitest';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsePaneMarks, parseTmuxSessions, PROBE_REMOTE, AGENT_REMOTE } from '../src/server/status.js';

// Split panes share a tmux session, so each pane's agent keeps its own marker,
// read per pane (parsePaneMarks below).

const paneRow = (session, pane, cmd = 'claude') => `__PANE__ ${session}:@0:${pane}:1:1:0:${cmd}`;

test('pane rows are not mistaken for tmux session rows', () => {
  expect(parseTmuxSessions(paneRow('web', '%1', 'claude'))).toEqual([]);
  expect(parseTmuxSessions('__PANE__ web:@0:%1:1:1:0:claude')).toEqual([]);
});

test('both probes list panes, capped at the source', () => {
  for (const remote of [PROBE_REMOTE, AGENT_REMOTE]) {
    expect(remote).toContain("tmux list-panes -a -F '__PANE__ #{session_name}:#{window_id}:#{pane_id}:#{pane_index}:#{pane_active}:#{window_zoomed_flag}:#{pane_current_command}' | head -n 400");
  }
});

// The per-pane reading: one entry per pane id, no per-session fold. A session-wide
// marker (four fields, or the legacy three) speaks for every agent pane of its
// session that has no marker of its own.
describe('parsePaneMarks', () => {
  const P = (rows) => rows.map((r) => `__PANE__ ${r}`).join('\n');
  const A = (rows) => rows.map((r) => `__AGENT__ ${r}`).join('\n');

  it('keys a five-field marker by its pane', () => {
    const out = [A(['main:blocked:1700000100:permission:%1', 'main:working:1700000200:prompt:%2']), P(['main:@0:%1:1:1:0:claude', 'main:@0:%2:2:0:0:claude'])].join('\n');
    expect({ ...parsePaneMarks(out) }).toEqual({
      '%1': { session: 'main', state: 'blocked', cause: 'permission', ts: 1700000100 },
      '%2': { session: 'main', state: 'working', cause: 'prompt', ts: 1700000200 },
    });
  });
  it('drops a pane marker whose pane is gone, at a shell, or listed in another session', () => {
    const out = [A(['main:ready:1700000100:stop:%1', 'main:ready:1700000100:stop:%2', 'main:ready:1700000100:stop:%3']), P(['main:@0:%2:1:1:0:zsh', 'other:@1:%3:1:1:0:claude'])].join('\n');
    expect(parsePaneMarks(out)).toBeNull();
  });
  it('applies a session-wide marker to every agent pane of the session with no marker of its own', () => {
    const out = [A(['main:working:1700000300:prompt', 'main:blocked:1700000100:permission:%1']),
      P(['main:@0:%1:1:1:0:claude', 'main:@0:%2:2:0:0:codex', 'main:@1:%3:1:1:0:pi', 'main:@1:%4:2:0:0:zsh', 'other:@2:%5:1:1:0:codex'])].join('\n');
    const m = parsePaneMarks(out);
    expect(Object.keys(m).sort()).toEqual(['%1', '%2', '%3']);
    expect(m['%1'].state).toBe('blocked');
    expect(m['%2']).toEqual({ session: 'main', state: 'working', cause: 'prompt', ts: 1700000300, wide: true });
    expect('wide' in m['%1']).toBe(false); // its own marker
    expect(m['%3']).toEqual(m['%2']);
  });
  it('reads the legacy three-field marker as session-wide', () => {
    const out = [A(['main:waiting:1700000100']), P(['main:@0:%1:1:1:0:claude'])].join('\n');
    expect(parsePaneMarks(out)['%1']).toEqual({ session: 'main', state: 'ready', cause: 'stop', ts: 1700000100, wide: true });
  });
  it('with no trustworthy listing keeps pane markers and applies session-wide ones to nothing', () => {
    const out = A(['main:working:1700000300:prompt', 'main:blocked:1700000100:permission:%1']);
    expect(Object.keys(parsePaneMarks(out))).toEqual(['%1']);
  });
  it('takes the newest when two markers name one pane and both sessions list it', () => {
    const out = [A(['a:ready:1700000100:stop:%1', 'b:working:1700000200:prompt:%1']), P(['a:@0:%1:1:1:0:claude', 'b:@0:%1:1:1:0:claude'])].join('\n');
    expect(parsePaneMarks(out)['%1']).toMatchObject({ session: 'b', state: 'working' });
  });
  it('refuses unknown states, causes, a non-positive ts and a session named __proto__ as an inherited key', () => {
    const out = [A(['main:bogus:1700000100:stop:%1', 'main:ready:0:stop:%1', 'main:ready:1700000100:nope:%1', '__proto__:ready:1700000100:stop:%2']), P(['main:@0:%1:1:1:0:claude', '__proto__:@1:%2:1:1:0:claude'])].join('\n');
    const m = parsePaneMarks(out);
    expect(Object.keys(m)).toEqual(['%2']);
    expect(Object.getPrototypeOf(m)).toBeNull();
  });

  // Beyond the spec's table: the same rules at their edges.
  it('keeps the marker whose session lists the pane when a moved pane left its old file behind', () => {
    const out = [A(['old:working:1700000900:prompt:%1', 'main:ready:1700000100:stop:%1']), P(['main:@0:%1:1:1:0:claude'])].join('\n');
    expect(parsePaneMarks(out)['%1']).toEqual({ session: 'main', state: 'ready', cause: 'stop', ts: 1700000100 });
  });
  it('lets a session-wide marker of a grouped session speak for a shared pane, the newer one when both do', () => {
    const out = [A(['a:ready:1700000100:stop', 'b:working:1700000200:prompt']), P(['a:@0:%1:1:1:0:claude', 'b:@0:%1:1:1:0:claude'])].join('\n');
    expect(parsePaneMarks(out)['%1']).toMatchObject({ session: 'b', state: 'working', ts: 1700000200 });
  });
  it('speaks for a pane whose own marker was dropped as stale', () => {
    // %1's own marker names a session that does not hold it, so %1 has no marker
    // of its own in this read; the listing still says it is an agent pane of
    // `main`. The entry is marked `wide`: the health history refuses it for a pane
    // its own marker spoke for before (a moved pane), and takes it for one whose
    // id merely matches a dead session's leftover file.
    const out = [A(['main:working:1700000300:prompt', 'gone:blocked:1700000100:permission:%1']), P(['main:@0:%1:1:1:0:claude'])].join('\n');
    expect(parsePaneMarks(out)['%1']).toEqual({ session: 'main', state: 'working', cause: 'prompt', ts: 1700000300, wide: true });
  });
  it('treats a capped pane listing as untrustworthy: pane markers survive, session-wide ones apply to nothing', () => {
    const rows = Array.from({ length: 400 }, (_, i) => `main:@0:%${i + 10}:1:0:0:claude`);
    const out = [A(['main:working:1700000300:prompt', 'gone:blocked:1700000100:permission:%1']), P(rows)].join('\n');
    expect(Object.keys(parsePaneMarks(out))).toEqual(['%1']);
  });
  it('is null with no markers, with only unusable ones, and for a malformed pane field', () => {
    expect(parsePaneMarks(P(['main:@0:%1:1:1:0:claude']))).toBeNull();
    expect(parsePaneMarks(A(['main:working:1700000100:prompt:12', 'main:working:1700000100:prompt:%1x', 'main:working:1700000100:prompt:%1:extra', 'main:working']))).toBeNull();
    expect(parsePaneMarks(A(['main:working:1700000100:prompt']))).toBeNull(); // session-wide, no panes to speak for
  });
});

// The hook itself, driven per pane.
const HOOK = fileURLToPath(new URL('../src/server/assets/tmuxifier-agent-hook.sh', import.meta.url));

async function box() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentpane-'));
  const bin = path.join(dir, 'bin');
  await fs.mkdir(bin, { recursive: true });
  await fs.writeFile(path.join(bin, 'tmux'), "#!/bin/sh\nprintf '%s\\n' 'web'\n", { mode: 0o755 });
  const envFor = (pane) => {
    const e = { HOME: dir, TMUX: '/tmp/tmux-0/default,123,0', PATH: `${bin}:/usr/bin:/bin` };
    if (pane !== undefined) e.TMUX_PANE = pane;
    return e;
  };
  const run = (arg, pane, stdin = '{}') => new Promise((resolve) => {
    const child = execFile('/bin/sh', [HOOK, arg], { env: envFor(pane) }, (err) => resolve(err ? 1 : 0));
    child.stdin.on('error', () => {});
    child.stdin.end(stdin);
  });
  const read = (name) => fs.readFile(path.join(dir, '.tmuxifier-agent', name), 'utf8').catch(() => '');
  const exists = (rel) => fs.stat(path.join(dir, '.tmuxifier-agent', rel)).then(() => true, () => false);
  return { run, read, exists };
}

test('each pane writes its own marker, carrying its pane id', async () => {
  const b = await box();
  await b.run('prompt', '%1');
  await b.run('stop', '%2');
  expect(await b.read('web%1')).toMatch(/^web:working:\d+:prompt:%1\n$/);
  expect(await b.read('web%2')).toMatch(/^web:ready:\d+:stop:%2\n$/);
  expect(await b.read('web')).toBe('');
});

test('one pane ending leaves the other pane\'s marker alone', async () => {
  const b = await box();
  await b.run('prompt', '%1');
  await b.run('prompt', '%2');
  await b.run('end', '%1');
  expect(await b.read('web%1')).toBe('');
  expect(await b.read('web%2')).toMatch(/:working:/);
});

test('one pane\'s operator prompt does not clear the other pane\'s background work', async () => {
  const b = await box();
  await b.run('subagent-start', '%1', '{"agent_id":"a1"}');
  await b.run('prompt', '%2', '{"prompt":"hi"}');
  await b.run('stop', '%1');
  expect(await b.read('web%1')).toMatch(/^web:working:\d+:delegated:%1\n$/);
});

test('one pane\'s tool call does not clear the other pane\'s block', async () => {
  const b = await box();
  await b.run('permission', '%1', '{"tool_name":"Bash"}');
  await b.run('prompt', '%2', '{"prompt":"hi"}');
  await b.run('unblock', '%2', '{}');
  expect(await b.read('web%1')).toMatch(/:blocked:/);
  expect(await b.exists('blocked/web%1')).toBe(true);
});

test('without a usable TMUX_PANE the hook falls back to the session-wide marker', async () => {
  for (const pane of [undefined, '', 'bogus', '%', '%1;rm']) {
    const b = await box();
    await b.run('prompt', pane);
    expect(await b.read('web'), String(pane)).toMatch(/^web:working:\d+:prompt\n$/);
  }
});

describe('a turn that ended with work still running', () => {
  const RESUME = '{"prompt":"<task-notification>\\n<task-id>x</task-id>"}';
  const ask = (id) => JSON.stringify({ tool_name: 'Bash', ...(id ? { agent_id: id } : {}) });
  const by = (id) => JSON.stringify({ agent_id: id });
  const rows = [
    ['a subagent runs', [['subagent-start', by('A')], ['stop']], 'working/delegated'],
    ['a background shell runs', [['pretool', '{"tool_input":{"run_in_background":true}}'], ['stop']], 'working/delegated'],
    ['nothing runs', [['prompt'], ['stop']], 'ready/stop'],
    ['the subagent\'s completion starts a turn', [['subagent-start', by('A')], ['stop'], ['prompt', RESUME]], 'working/resume'],
    ['a subagent\'s block outlives the main turn', [['subagent-start', by('A')], ['permission', ask('A')], ['stop']], 'blocked/permission'],
    ['... and clears to delegated', [['subagent-start', by('A')], ['permission', ask('A')], ['stop'], ['unblock', by('A')]], 'working/delegated'],
    ['a block raised after the turn clears to delegated', [['subagent-start', by('A')], ['stop'], ['permission', ask('A')], ['unblock', by('A')]], 'working/delegated'],
    ['a second block of the same subagent does too', [['subagent-start', by('A')], ['stop'], ['permission', ask('A')], ['permission', ask('A')], ['unblock', by('A')]], 'working/delegated'],
    ['a block cleared mid-turn is a running turn', [['subagent-start', by('A')], ['permission', ask('A')], ['unblock', by('A')]], 'working/unblock'],
    ['another subagent does not clear it', [['subagent-start', by('A')], ['subagent-start', by('B')], ['permission', ask('A')], ['stop'], ['unblock', by('B')], ['subagent-stop', by('B')]], 'blocked/permission'],
    ['the main agent\'s own block ends with its turn', [['subagent-start', by('A')], ['permission', ask()], ['stop']], 'working/delegated'],
    ['a block whose subagent is gone ends with the turn', [['subagent-start', by('A')], ['permission', ask('A')], ['subagent-stop', by('A')], ['stop']], 'ready/stop'],
    ['a sibling\'s completion does not hide a waiting subagent', [['subagent-start', by('A')], ['subagent-start', by('B')], ['stop'], ['permission', ask('A')], ['subagent-stop', by('B')], ['prompt', RESUME]], 'blocked/permission'],
    ['... and the turn it started is a running one', [['subagent-start', by('A')], ['subagent-start', by('B')], ['stop'], ['permission', ask('A')], ['subagent-stop', by('B')], ['prompt', RESUME], ['unblock', by('A')]], 'working/unblock'],
    ['a subagent that ended unanswered blocks nothing', [['subagent-start', by('A')], ['stop'], ['permission', ask('A')], ['subagent-stop', by('A')], ['prompt', RESUME]], 'working/resume'],
    ['a new turn forgets that the last one was over', [['subagent-start', by('A')], ['stop'], ['permission', ask('A')], ['unblock', by('A')], ['prompt', RESUME], ['permission', ask('A')], ['unblock', by('A')]], 'working/unblock'],
  ];
  test.each(rows)('%s', async (_name, events, want) => {
    const b = await box();
    for (const [event, json] of events) await b.run(event, '%1', json);
    expect((await b.read('web%1')).trim().replace(/^web:(\w+):\d+:(\w+):%1$/, '$1/$2')).toBe(want);
  });

  it('is a cause the server reads', () => {
    const out = `${paneRow('main', '%1')}\n__AGENT__ main:working:1700000100:delegated:%1`;
    expect(parsePaneMarks(out)['%1']).toEqual({ session: 'main', state: 'working', cause: 'delegated', ts: 1700000100 });
  });
});
