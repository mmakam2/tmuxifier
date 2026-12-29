import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { waitingText, waitingHookOutput } from '../src/server/agentMailText.js';
import { MAIL_HOOKS } from '../src/server/claudeAgentMail.js';
import { WAITING_AFTER_MS } from '../src/server/agentMailHub.js';
import { B, paneMark } from './helpers/agentMailHarness.js';
import { createTmxBench, SCRIPT, SHELL, until, sleep, staleSocket } from './helpers/tmxBench.js';

// `tmx hook-check`, the PostToolUse hook that tells an agent in the middle of a turn that mail
// waits for it (agentMailHub.js, "Mail is waiting"), run by a real shell against the real listener
// and hub on the bench of test/helpers/tmxBench.js: the script speaks as orders/main on pane %3.
// The payloads are Claude Code's own, from the recorded trace.

const TRACE = fileURLToPath(new URL('./fixtures/claude-hook-trace.jsonl', import.meta.url));
const POSTS = fs.readFileSync(TRACE, 'utf8').split('\n').filter((l) => l.includes('"hook_event_name":"PostToolUse"'));
const MAIN = POSTS.find((l) => !l.includes('"agent_id"'));
const SUBAGENT = POSTS.find((l) => l.includes('"agent_id"'));

let t; let h; let dir; let sock; let listener; let children; let hookDirs;

beforeEach(async () => {
  t = await createTmxBench();
  ({ h, dir, sock, listener, children } = t);
  hookDirs = [];
  h.paneMarks.o = { '%3': paneMark('main', 'working') };
});
afterEach(async () => {
  for (const d of hookDirs) {
    for (const f of fs.existsSync(d) ? fs.readdirSync(d).filter((n) => n.endsWith('.pid')) : []) {
      const pid = Number(fs.readFileSync(path.join(d, f), 'utf8'));
      try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ }
      try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
    }
  }
  await t.cleanup();
});

const check = (opts = {}) => t.run(['hook-check'], { stdin: MAIN, ...opts });
const asks = () => t.curlCalls().filter((c) => c.includes('/v1/waiting'));
const stampFile = () => path.join(dir, '.tmuxifier-mail', 'asked.3');
const stamp = () => { try { return fs.readFileSync(stampFile(), 'utf8'); } catch { return null; } };
const age = (seconds) => fs.writeFileSync(stampFile(), `${Math.floor(Date.now() / 1000) - seconds}\n`);
const SILENT = { code: 0, stdout: '', stderr: '' };

// billing/main writes to orders/main, which is in a turn: the message is queued, and old enough.
async function mailWaits(body = 'the report body') {
  const sent = await h.hub.send(B, 'orders', body);
  expect(sent.ok).toBe(true);
  h.clock += WAITING_AFTER_MS;
  return sent.threadId;
}
const first = (threadId) => h.store.thread(threadId).messages[0];
const line = (threadId) => `${waitingHookOutput(waitingText([{ from: 'billing/main', threadId, kind: 'task', role: 'peer' }]))}\n`;

describe('tmx: hook-check', () => {
  test('the main agent\'s tool call prints the server\'s one line and nothing else; the message stays queued', async () => {
    await listener.listen();
    const id = await mailWaits('SECRET-BODY');
    const r = await check();
    expect(r).toEqual({ ...r, code: 0, stderr: '', stdout: line(id) });
    expect(JSON.parse(r.stdout).hookSpecificOutput.hookEventName).toBe('PostToolUse');
    expect(r.stdout).not.toContain('SECRET-BODY');
    expect(first(id)).toMatchObject({ state: 'queued', toldAt: h.clock });
    expect(asks()).toHaveLength(1);
    expect(asks()[0]).toContain('session=main');
    expect(asks()[0]).toContain('pane=%3');
    expect(asks()[0]).toContain('-m 2');
  });

  test('with nothing waiting it prints nothing and exits 0', async () => {
    await listener.listen();
    expect(await check()).toMatchObject(SILENT);
    expect(asks()).toHaveLength(1);
  });

  test('it asks at most every 30 s: a tool call inside that time makes no request', async () => {
    await listener.listen();
    expect(await check()).toMatchObject(SILENT);
    expect(stamp()).toMatch(/^\d{9,11}\n$/);
    const id = await mailWaits();
    for (let i = 0; i < 3; i++) expect(await check()).toMatchObject(SILENT);
    expect(asks()).toHaveLength(1);
    expect(first(id).toldAt).toBeUndefined();
    age(29);
    expect(await check()).toMatchObject(SILENT);
    expect(asks()).toHaveLength(1);
    age(30);
    expect((await check()).stdout).toBe(line(id));
    expect(asks()).toHaveLength(2);
  });

  test('a stamp from the future, or one that is not a number, does not silence it', async () => {
    await listener.listen();
    const id = await mailWaits();
    fs.mkdirSync(path.dirname(stampFile()), { recursive: true });
    fs.writeFileSync(stampFile(), `${Math.floor(Date.now() / 1000) + 86400}\n`);
    expect((await check()).stdout).toBe(line(id));
    fs.writeFileSync(stampFile(), '$(touch pwned); 12\n');
    expect(await check()).toMatchObject(SILENT);
    expect(asks()).toHaveLength(2);
    expect(fs.existsSync(path.join(dir, 'pwned'))).toBe(false);
  });

  test('a subagent\'s tool call asks nothing and leaves the next main call free to ask', async () => {
    await listener.listen();
    const id = await mailWaits();
    expect(SUBAGENT).toContain('"agent_id":"');
    expect(await check({ stdin: SUBAGENT })).toMatchObject(SILENT);
    expect(asks()).toHaveLength(0);
    expect(stamp()).toBe(null);
    expect(first(id).toldAt).toBeUndefined();
    expect((await check()).stdout).toBe(line(id));
  });

  test('a box where messaging is off (no socket file) is never asked and gets no stamp', async () => {
    expect(await check({ env: t.env({ TMUXIFIER_MAIL_SOCK: path.join(dir, 'nothing-here') }) })).toMatchObject(SILENT);
    expect(t.curlCalls()).toEqual([]);
    expect(stamp()).toBe(null);
  });

  test('an unreachable service costs one quick silent request, and no second one for 30 s', async () => {
    const dead = path.join(dir, 'dead', 'sock');
    await staleSocket(dead);
    const e = t.env({ TMUXIFIER_MAIL_SOCK: dead });
    const r = await check({ env: e });
    expect(r).toMatchObject(SILENT);
    expect(r.ms).toBeLessThan(1500);
    expect(asks()).toHaveLength(1);
    expect(await check({ env: e })).toMatchObject(SILENT);
    expect(asks()).toHaveLength(1);
  });

  test('outside tmux, with a malformed pane, or with no home it does nothing', async () => {
    await listener.listen();
    await mailWaits();
    for (const over of [{ TMUX: undefined }, { TMUX_PANE: undefined }, { TMUX_PANE: '%3;x' }, { HOME: undefined }]) {
      expect(await check({ env: t.env(over) }), JSON.stringify(over)).toMatchObject(SILENT);
    }
    expect(t.curlCalls()).toEqual([]);
  });

  test('under OpenCode\'s markers, or in a command its plugin tagged, it asks nothing: $TMUX_PANE there is the first TUI\'s', async () => {
    await listener.listen();
    const id = await mailWaits();
    for (const over of [{ OPENCODE: '1' }, { OPENCODE_TERMINAL: '1' }, { TMUXIFIER_MAIL_PANE: '%3' }, { TMUXIFIER_MAIL_PANE: 'none' }]) {
      expect(await check({ env: t.env(over) }), JSON.stringify(over)).toMatchObject(SILENT);
    }
    expect(t.curlCalls()).toEqual([]);
    expect(stamp()).toBe(null);
    expect(first(id).toldAt).toBeUndefined();
  });

  test('an answer that is not the one line of the one shape is never printed', async () => {
    // A stand-in for the service: each answer is something the hook must not pass on.
    const answers = [
      '<html>proxy error</html>\n',
      '{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"a"}}\n{"x":1}\n',
      '{"continue":false}\n',
      '\n',
      // the right start and the right end around a string that closes early: more keys follow it
      '{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"a"},"decision":"block","reason":"x","y":{"z":"q"}}\n',
      '{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"a\\\\"},"decision":"block","y":{"z":"q"}}\n',
      // a string its closing quote does not close
      '{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"a\\"}}\n',
    ];
    const http = await import('node:http');
    const other = path.join(dir, 'o', 'sock');
    fs.mkdirSync(path.dirname(other));
    let n = 0;
    const server = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end(answers[n++]); });
    await new Promise((r) => server.listen(other, r));
    try {
      for (let i = 0; i < answers.length; i++) {
        if (i > 0) age(31);
        expect(await check({ env: t.env({ TMUXIFIER_MAIL_SOCK: other }) }), answers[i]).toMatchObject(SILENT);
      }
      expect(n).toBe(answers.length);
      // and the one shape, escaped quotes and backslashes inside its string included, is printed as it came
      const good = '{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"say \\"hi\\" and a \\\\ and \\n and \\u00e9"}}';
      answers.push(`${good}\n`);
      age(31);
      expect((await check({ env: t.env({ TMUXIFIER_MAIL_SOCK: other }) })).stdout).toBe(`${good}\n`);
      expect(JSON.parse(good).hookSpecificOutput.additionalContext).toBe('say "hi" and a \\ and \n and \u00e9');
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  test('a pane that is not in a turn asks and is told nothing; a refused request prints nothing either', async () => {
    await listener.listen();
    const id = await mailWaits();
    h.paneMarks.o = { '%3': paneMark('main', 'ready') };
    expect(await check()).toMatchObject(SILENT);
    expect(asks()).toHaveLength(1);
    expect(first(id).toldAt).toBeUndefined();
    // a session name the service refuses (400): nothing printed, and the question was put
    h.paneMarks.o = { '%3': paneMark('main', 'working') };
    fs.writeFileSync(path.join(t.bin, 'tmux'), "#!/bin/sh\nprintf '%s\\n' " + 'x'.repeat(65) + '\n', { mode: 0o755 });
    age(31);
    expect(await check()).toMatchObject(SILENT);
    expect(asks()).toHaveLength(2);
    expect(first(id).toldAt).toBeUndefined();
  });
});

// A stand-in for Claude Code that runs one hook command the way the real one does: through
// `/bin/sh -c` in a new session, the payload on its stdin (test/agentMailTmx.test.js has the long
// form). It writes its own pid to <dir>/claude.pid, the hook wrapper's to <dir>/1.pid and the
// hook's exit and stdout to <dir>/1.json. `away`: started by a shell that exits at once, so it is
// re-parented away from this process, as a `claude -p` left in the background is. `nested`: it
// runs no hook itself and, once the test calls `startNested()`, starts another one as its child
// (a `claude -p` run from the Bash tool), which runs the hook and records under <dir>/n/.
const FAKE_CLAUDE = `
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const [out, mode] = process.argv.slice(1);
fs.writeFileSync(out + '/claude.pid', String(process.pid));
if (mode === 'nested') {
  fs.mkdirSync(out + '/n');
  const go = setInterval(() => {
    if (!fs.existsSync(out + '/go')) return;
    clearInterval(go);
    spawn(process.execPath, ['-e', process.env.FAKE_CLAUDE_SRC, out + '/n'], { stdio: 'ignore' });
  }, 10);
} else {
  const c = spawn('/bin/sh', ['-c', process.env.FAKE_HOOK_CMD], { detached: true, stdio: ['pipe', 'pipe', 'ignore'] });
  c.stdin.on('error', () => {});
  c.stdin.end(process.env.FAKE_HOOK_STDIN);
  let stdout = '';
  c.stdout.on('data', (d) => { stdout += d; });
  fs.writeFileSync(out + '/1.pid', String(c.pid));
  c.on('close', (code) => fs.writeFileSync(out + '/1.json', JSON.stringify({ code, stdout })));
}
setInterval(() => {}, 1000);
`;
function underClaude({ away = false, nested = false, cmd = `${SHELL.map((a) => `'${a}'`).join(' ')} '${SCRIPT}' hook-check` } = {}) {
  const out = fs.mkdtempSync(path.join(dir, 'claude-'));
  const e = { ...t.env(), FAKE_HOOK_CMD: cmd, FAKE_CLAUDE_SRC: FAKE_CLAUDE, FAKE_HOOK_STDIN: MAIN };
  const args = ['-e', FAKE_CLAUDE, out, ...(nested ? ['nested'] : [])];
  const claude = away
    ? spawn('/bin/sh', ['-c', '(sleep 0.3; exec "$0" "$@" </dev/null >/dev/null 2>&1) &', process.execPath, ...args], { env: e, detached: true, stdio: 'ignore' })
    : spawn(process.execPath, args, { env: e, detached: true, stdio: 'ignore' });
  claude.done = new Promise((resolve) => claude.on('close', resolve));
  children.push(claude);
  hookDirs.push(out, path.join(out, 'n'));
  const read = (f) => { try { return fs.readFileSync(path.join(out, f), 'utf8'); } catch { return null; } };
  return {
    pid: () => read('claude.pid'),
    startNested: () => fs.writeFileSync(path.join(out, 'go'), ''),
    result: () => { const s = read('1.json'); return s ? JSON.parse(s) : null; },
    nestedResult: () => { const s = read('n/1.json'); return s ? JSON.parse(s) : null; },
  };
}
// The agent-state hook's record of the pane's own Claude Code (tmuxifier-agent-hook.sh,
// `own_claude`): its pid and its start time, field 22 of /proc/<pid>/stat.
const startOf = (pid) => fs.readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) /s, '').split(' ')[19];
function ownerIs(pid, start = startOf(pid)) {
  const d = path.join(dir, '.tmuxifier-agent', 'owner');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'main%3'), `${pid} ${start}\n`);
}

describe('tmx: hook-check, whose hook it is', () => {
  test('the pane\'s own Claude Code is told', async () => {
    await listener.listen();
    const id = await mailWaits();
    const c = underClaude();
    await until(() => c.result() !== null);
    expect(c.result()).toEqual({ code: 0, stdout: line(id) });
  });

  // The command exactly as setup writes it into settings.json, with `tmx` where setup puts it.
  test('the installed hook command tells the pane\'s own Claude Code, and is silent with exit 0 once tmx is removed', async () => {
    await listener.listen();
    const id = await mailWaits();
    const installed = MAIL_HOOKS.PostToolUse[0].hooks[0].command;
    expect(installed).toContain('"$HOME/.tmuxifier-mail/tmx" hook-check');
    const tmx = path.join(dir, '.tmuxifier-mail', 'tmx');
    fs.mkdirSync(path.dirname(tmx), { recursive: true });
    fs.copyFileSync(SCRIPT, tmx);
    const a = underClaude({ cmd: installed });
    await until(() => a.result() !== null);
    expect(a.result()).toEqual({ code: 0, stdout: line(id) });
    // the operator removed the script and left the settings entry behind
    fs.rmSync(tmx);
    const b = underClaude({ cmd: installed });
    await until(() => b.result() !== null);
    expect(b.result()).toEqual({ code: 0, stdout: '' });
    // what the guard is there for: without it the shell itself fails, and Claude Code shows that
    const bare = underClaude({ cmd: 'sh "$HOME/.tmuxifier-mail/tmx" hook-check' });
    await until(() => bare.result() !== null);
    expect(bare.result().code).not.toBe(0);
  });

  test('a Claude Code left in the background, outside the pane\'s process tree, asks nothing', async () => {
    await listener.listen();
    const id = await mailWaits();
    // The bench's tmux answers only the session lookup; `foreign` needs the pane's first process.
    fs.writeFileSync(path.join(t.bin, 'tmux'), [
      '#!/bin/sh',
      "[ \"$5\" = '#{session_name}' ] && { printf '%s\\n' main; exit 0; }",
      `[ "$5" = '#{pane_pid}' ] && { printf '%s\\n' ${process.pid}; exit 0; }`,
      'exit 1',
      '',
    ].join('\n'), { mode: 0o755 });
    const c = underClaude({ away: true });
    await until(() => c.result() !== null);
    expect(c.result()).toEqual({ code: 0, stdout: '' });
    expect(asks()).toHaveLength(0);
    expect(first(id).toldAt).toBeUndefined();
  });

  test('a Claude Code run from the pane\'s own (claude -p in its Bash tool) asks nothing: it would be told of mail that is not its own', async () => {
    await listener.listen();
    const id = await mailWaits();
    const outer = underClaude({ nested: true });
    await until(() => outer.pid() !== null);
    ownerIs(outer.pid());
    outer.startNested();
    await until(() => outer.nestedResult() !== null);
    expect(outer.nestedResult()).toEqual({ code: 0, stdout: '' });
    expect(asks()).toHaveLength(0);
    expect(stamp()).toBe(null);
    expect(first(id).toldAt).toBeUndefined();
  });

  test('a record whose pid now names another process (another start time) is no evidence', async () => {
    await listener.listen();
    const id = await mailWaits();
    const outer = underClaude({ nested: true });
    await until(() => outer.pid() !== null);
    ownerIs(outer.pid(), String(Number(startOf(outer.pid())) + 1));
    outer.startNested();
    await until(() => outer.nestedResult() !== null);
    expect(outer.nestedResult()).toEqual({ code: 0, stdout: line(id) });
  });

  test('an owner record that names nobody alive, or is not a number, changes nothing', async () => {
    await listener.listen();
    const id = await mailWaits();
    ownerIs('999999999', '1');
    const a = underClaude();
    await until(() => a.result() !== null);
    expect(a.result()).toEqual({ code: 0, stdout: line(id) });
    const next = await mailWaits('another');
    age(31);
    ownerIs('x; touch pwned', '1');
    const b = underClaude();
    await until(() => b.result() !== null);
    expect(JSON.parse(b.result().stdout).hookSpecificOutput.additionalContext).toContain(next);
    expect(fs.existsSync(path.join(dir, 'pwned'))).toBe(false);
  });
});
