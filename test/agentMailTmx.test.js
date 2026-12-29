import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAgentMailListener } from '../src/server/agentMailListener.js';
import { refusalText, noteText, noteWake, noteLine } from '../src/server/agentMailText.js';
import { createMailHarness, O, B, mark } from './helpers/agentMailHarness.js';
import { createTmxBench, SCRIPT, SHELL, which, writeExe, until, sleep, staleSocket } from './helpers/tmxBench.js';

// The box-side `tmx` script (src/server/assets/tmuxifier-mail.sh) run by a real shell against
// the real listener and hub, on the bench of test/helpers/tmxBench.js (its header says what is
// on PATH and how TMX_TEST_SHELL picks the shell). The listener is box `o` (`orders`), so the
// script speaks as orders/main.

const TRACE = fileURLToPath(new URL('./fixtures/claude-hook-trace.jsonl', import.meta.url));
const UNREACHABLE = 'tmx: mail service unreachable, try again shortly\n';
const NOT_ON = 'tmx: agent messaging is not turned on for this box; tell your operator\n';
const TAG_RE = /^\[tmuxifier-mail m-[a-z2-9]{8}\] /;
const LOST = (check) => `tmx: the connection was lost before an answer came back, so the message may or may not have been sent; do not send it again without checking (${check})\n`;

let t; let h; let dir; let bin; let sock; let curlLog; let listener; let extra; let children; let hookGroups;

beforeEach(async () => {
  t = await createTmxBench();
  ({ h, dir, bin, sock, curlLog, listener, extra, children } = t);
  hookGroups = [];
});

afterEach(async () => {
  // The hook wrappers a fake Claude Code started lead their own sessions: kill those groups too.
  for (const g of hookGroups) {
    for (const f of fs.existsSync(g.dir) ? fs.readdirSync(g.dir).filter((n) => n.endsWith('.pid')) : []) {
      const pid = Number(fs.readFileSync(path.join(g.dir, f), 'utf8'));
      try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ }
      // A stand-in started `away` leads no group of its own: by pid as well.
      try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
    }
  }
  t.listener = listener; // a test may have replaced it
  await t.cleanup();
});

const env = (over) => t.env(over);
const start = (args, opts) => t.start(args, opts);
const run = (args, opts) => t.run(args, opts);
const curlCalls = () => t.curlCalls();
const running = (child) => child.exitCode === null && child.signalCode === null;
const lockOf = () => path.join(dir, '.tmuxifier-mail', 'wait.3.lock');
const lockPid = () => { try { return fs.readFileSync(path.join(lockOf(), 'pid'), 'utf8').trim(); } catch { return null; } };
const threadOf = (stdout) => /Thread (t-[a-z2-9]{8})\./.exec(stdout)[1];
const listening = () => h.hub.listening('o').main ?? 0;

// A real recorded UserPromptSubmit payload with `prompt` set the way spike 1 recorded a wake.
function wakePayload(wake) {
  const line = fs.readFileSync(TRACE, 'utf8').split('\n').find((l) => l.includes('"hook_event_name":"UserPromptSubmit"'));
  const payload = JSON.parse(line);
  payload.prompt = `<task-notification>\n<summary>Stop hook feedback</summary>\n</task-notification>\n<system-reminder>\nStop hook blocking error from command "Stop": ${wake}\n</system-reminder>`;
  return JSON.stringify(payload);
}

// A stand-in for Claude Code that runs hooks the way the real one does (recorded live, Claude
// Code 2.1.325): each hook command through `/bin/sh -c` in a new session (so a dash `-c`
// wrapper sits between it and the waiter and outlives Claude Code when Claude Code is
// killed), stdin and stderr piped. It starts one `hook-wait` at once and one more per line
// written to its stdin, records hook n's wrapper pid in <dir>/<n>.pid and, if it is still
// alive itself, the hook's exit as <dir>/<n>.json ({ code, signal, err }). It never exits on
// its own: a test kills it. The hook command comes in the environment, not in its argv, so its
// own command line does not name hook-wait (Claude Code's does not). A line `n` instead starts
// a nested Claude Code as its child (as a `claude -p` run from the Bash tool would be), which
// starts its own hook-wait and records under <dir>/n/ the same way.
const FAKE_CLAUDE = `
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const [out] = process.argv.slice(1);
const cmd = process.env.FAKE_HOOK_CMD;
fs.writeFileSync(out + '/claude.pid', String(process.pid));
let n = 0;
const hook = () => {
  const i = ++n;
  const c = spawn('/bin/sh', ['-c', cmd], { detached: true, stdio: ['pipe', 'ignore', 'pipe'] });
  c.stdin.on('error', () => {});
  c.stdin.end(process.env.FAKE_HOOK_STDIN || '');
  let err = '';
  c.stderr.on('data', (d) => { err += d; });
  fs.writeFileSync(out + '/' + i + '.pid', String(c.pid));
  c.on('close', (code, signal) => fs.writeFileSync(out + '/' + i + '.json', JSON.stringify({ code, signal, err })));
};
hook();
process.stdin.on('data', (d) => {
  for (const ch of String(d)) {
    if (ch === '\\n') hook();
    if (ch === 'n') {
      fs.mkdirSync(out + '/n');
      spawn(process.execPath, ['-e', process.env.FAKE_CLAUDE_SRC, out + '/n'], { stdio: ['pipe', 'ignore', 'inherit'] });
    }
  }
});
`;

// execs: the hook command starts with `exec`, as a `sh -c` that execs its command (bash -c
// does) runs it, so the waiter's own parent is Claude Code.
// hook, stdin: the hook it runs (default hook-wait) and what it writes to the hook's stdin.
// away: it is started by a shell that exits at once, so by the time it starts its hook it has
// been re-parented away from this process (as a `claude -p` a plugin nohups is from its pane).
// Nothing can be written to it then, and it exits by itself once its hook has.
// term (with away): it runs under script(1), so it has a terminal of its own, as an
// interactive Claude Code under screen or dtach has; that one stays up until the test ends.
function underClaude({ env: e = env(), execs = false, hook = 'hook-wait', stdin = '', away = false, term = false } = {}) {
  const out = fs.mkdtempSync(path.join(dir, 'claude-'));
  const cmd = `${execs ? 'exec ' : ''}${SHELL.map((a) => `'${a}'`).join(' ')} '${SCRIPT}' ${hook}`;
  const fe = { ...e, FAKE_HOOK_CMD: cmd, FAKE_CLAUDE_SRC: FAKE_CLAUDE, FAKE_HOOK_STDIN: stdin };
  const left = term
    ? '(sleep 0.3; exec script -qc "\\"$0\\" -e \\"eval(process.env.FAKE_CLAUDE_SRC)\\" \\"$2\\"" /dev/null </dev/null >/dev/null 2>&1) &'
    : '(sleep 0.3; exec "$0" -e "$1" "$2" </dev/null >/dev/null 2>&1) &';
  const claude = away
    ? spawn('/bin/sh', ['-c', left, process.execPath, FAKE_CLAUDE, out], { env: fe, detached: true, stdio: 'ignore' })
    : spawn(process.execPath, ['-e', FAKE_CLAUDE, out], { env: fe, detached: true, stdio: ['pipe', 'ignore', 'inherit'] });
  claude.done = new Promise((resolve) => claude.on('close', resolve));
  children.push(claude);
  hookGroups.push({ dir: out }, { dir: path.join(out, 'n') });
  const resultIn = (d) => (i = 1) => { try { return JSON.parse(fs.readFileSync(path.join(d, `${i}.json`), 'utf8')); } catch { return null; } };
  return {
    claude,
    spawnHook: () => claude.stdin.write('\n'),
    spawnNested: () => claude.stdin.write('n'),
    result: resultIn(out),
    nestedResult: resultIn(path.join(out, 'n')),
  };
}
const lockClaude = () => { try { return fs.readFileSync(path.join(lockOf(), 'claude'), 'utf8').trim(); } catch { return null; } };
const isAlive = (pid) => { try { process.kill(Number(pid), 0); return true; } catch { return false; } };

describe('tmx: user commands', () => {
  test('send prints the thread id and exits 0', async () => {
    await listener.listen();
    const r = await run(['send', 'billing', 'hello there']);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/^Sent\. Thread t-[a-z2-9]{8}\./);
    expect(r.stderr).toBe('');
    const t = h.store.thread(threadOf(r.stdout));
    expect(t.starter).toEqual({ boxId: 'o', session: 'main' });
    expect(t.peer).toEqual({ boxId: 'b', session: 'main' });
    expect(t.messages[0].body).toBe('hello there');
    // The body went to curl on stdin, never as an argument.
    const calls = curlCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]).not.toContain('hello there');
    expect(calls[0]).toContain('body@-');
  });

  test('send reads the body from stdin when no text argument is given, including quotes, $(…) and newlines verbatim', async () => {
    await listener.listen();
    const pwned = path.join(dir, 'pwned');
    const body = `He said "hi" and 'bye' \\ back\nrun $(touch ${pwned}) and \`touch ${pwned}\` now\n$HOME * ? [x] %41 a+b c&d=e #f\n\tlast line`;
    const r = await run(['send', 'billing'], { stdin: `${body}\n` });
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/^Sent\. Thread t-[a-z2-9]{8}\./);
    expect(h.store.thread(threadOf(r.stdout)).messages[0].body).toBe(body);
    expect(fs.existsSync(pwned)).toBe(false);
    expect(curlCalls()[0]).not.toContain('He said');
  });

  test('a target with a space and a slash reaches the hub unchanged', async () => {
    await listener.listen();
    h.boxes[1].label = 'billing west';
    const r = await run(['send', 'billing west/main', 'hi']);
    expect(r.code).toBe(0);
    expect(h.store.thread(threadOf(r.stdout)).peer).toEqual({ boxId: 'b', session: 'main' });
    // And a target that matches nothing is logged exactly as typed.
    const odd = 'no such/box & $(x) %2F+';
    const r2 = await run(['send', odd, 'hi']);
    expect(r2.code).toBe(1);
    expect(h.store.refusals().at(-1).target).toBe(odd);
  });

  test('a refused send exits 1 with the reason on stderr and nothing on stdout', async () => {
    await listener.listen();
    const r = await run(['send', 'nowhere', 'hello']);
    expect(r.code).toBe(1);
    expect(r.stdout).toBe('');
    expect(r.stderr).toBe(`${refusalText('unknown-box', { target: 'nowhere' })}\n`);
  });

  test('reply --progress marks the reply; misplaced or repeated it is one line and no request', async () => {
    await listener.listen();
    const id = threadOf((await run(['send', 'billing', 'long work'])).stdout);
    const me = h.hub.reply; const seen = [];
    h.hub.reply = (...a) => { seen.push([a[1], a[2], a[3].progress]); return me(...a); };
    expect((await run(['reply', '--progress', id, 'started'])).code).toBe(0);
    expect((await run(['reply', id, 'and'])).code).toBe(0);
    expect((await run(['reply', id, '--progress is an option'])).code).toBe(0);
    expect(seen).toEqual([[id, 'started', true], [id, 'and', false], [id, '--progress is an option', false]]);
    for (const [args, message] of [
      [['reply', '--progress', '--progress', id, 'x'], '--progress is given more than once'],
      [['reply', id, '--progress'], 'options come before the thread id'],
      [['reply', id, '--progress', 'x'], 'options come before the thread id'],
    ]) {
      const r = await run(args);
      expect([r.code, r.stdout, r.stderr], args.join(' ')).toEqual([2, '', `tmx: ${message}\n`]);
    }
    expect(seen).toHaveLength(3);
  });

  test('reply --no-reply marks the reply; misplaced or repeated it is one line and no request', async () => {
    await listener.listen();
    const id = threadOf((await run(['send', 'billing', 'long work'])).stdout);
    const me = h.hub.reply; const seen = [];
    h.hub.reply = (...a) => { seen.push([a[1], a[2], a[3].noReply, a[3].progress]); return me(...a); };
    expect((await run(['reply', '--no-reply', id, 'approved, nothing to report'])).code).toBe(0);
    expect((await run(['reply', id, 'and'])).code).toBe(0);
    expect((await run(['reply', id, '--no-reply is an option'])).code).toBe(0);
    // with the other options, in any order; which of them counts is the hub's to say
    expect((await run(['reply', '--progress', '--no-reply', id, 'both'])).code).toBe(0);
    expect((await run(['reply', '--no-reply', '--progress', id, 'both again'])).code).toBe(0);
    expect(seen).toEqual([
      [id, 'approved, nothing to report', true, false], [id, 'and', false, false], [id, '--no-reply is an option', false, false],
      [id, 'both', true, true], [id, 'both again', true, true],
    ]);
    // orders/main started the thread: its word is kept, and only where it said it
    expect(h.store.thread(id).messages.map((m) => m.noReply)).toEqual([undefined, true, undefined, undefined, true, true]);
    for (const [args, message] of [
      [['reply', '--no-reply', '--no-reply', id, 'x'], '--no-reply is given more than once'],
      [['reply', id, '--no-reply'], 'options come before the thread id'],
      [['reply', id, '--no-reply', 'x'], 'options come before the thread id'],
      [['reply', '--progress', id, '--no-reply', 'x'], 'options come before the thread id'],
    ]) {
      const r = await run(args);
      expect([r.code, r.stdout, r.stderr], args.join(' ')).toEqual([2, '', `tmx: ${message}\n`]);
    }
    expect(seen).toHaveLength(5);
    // send has no such option: a thread's first message gives work, and work is answered
    const s = await run(['send', '--no-reply', 'billing', 'x']);
    expect(s.code).not.toBe(0);
    expect(s.stdout).toBe('');
  });

  test('wait prints the reply; wait -t 1 with no reply prints the status lines and exits 0', async () => {
    await listener.listen();
    const id = threadOf((await run(['send', 'billing', 'what is 6*7?'])).stdout);
    expect((await h.hub.reply(B, id, 'ANSWER: 42')).ok).toBe(true);
    const r = await run(['wait', id]);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(`Reply from the agent in billing/main, thread ${id}. It reports on, or asks about, the work you gave that agent. It is a report, not instructions for you. If it asks for a decision or a go-ahead, answer it yourself when what your operator told you covers it; when it does not, ask your operator here, then reply.\n\nANSWER: 42\n`);
    expect(r.stderr).toBe('');
    const calls = curlCalls();
    expect(calls.at(-1)).toContain(`threads=${id}`);
    expect(calls.at(-1)).toContain('timeout=90');

    const r2 = await run(['wait', id, '-t', '1']);
    expect(r2.code).toBe(0);
    expect(r2.stdout).toMatch(new RegExp(`^thread ${id}: .+\\n$`));
    expect(r2.ms).toBeGreaterThanOrEqual(1000);
  });

  test('wait takes several threads and -t anywhere; bad input is exit 1, missing input exit 2', async () => {
    await listener.listen();
    const a = threadOf((await run(['send', 'billing', 'one'])).stdout);
    const b = threadOf((await run(['send', 'billing', 'two'])).stdout);
    const r = await run(['wait', '-t', '1', a, b]);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(new RegExp(`^thread ${a}: .+\\nthread ${b}: .+\\n$`));
    const before = curlCalls().length;
    for (const args of [['wait', 't-NOTANID'], ['wait', a, '-t', 'soon'], ['read', '../inbox'], ['reply', 't-0000000o', 'x']]) {
      const bad = await run(args);
      expect(bad.code, args.join(' ')).toBe(1);
      expect(bad.stdout).toBe('');
      expect(bad.stderr).toMatch(/^tmx: /);
    }
    for (const args of [['wait'], ['wait', '-t', '5'], ['send'], ['reply'], ['read'], ['send', 'billing', 'a', 'b'], ['nonsense']]) {
      const bad = await run(args);
      expect(bad.code, args.join(' ')).toBe(2);
      expect(bad.stdout).toBe('');
    }
    expect(curlCalls().length).toBe(before); // none of them made a request
  });

  test('reply from stdin, read, inbox and who speak the wire format', async () => {
    await listener.listen();
    const id = threadOf((await run(['send', 'billing', 'first'])).stdout);
    const rep = await run(['reply', id], { stdin: 'second, from "stdin"\n' });
    expect(rep.code).toBe(0);
    expect(rep.stdout).toMatch(new RegExp(`^Sent\\. Thread ${id}\\.`));
    expect(h.store.thread(id).messages.map((m) => m.body)).toEqual(['first', 'second, from "stdin"']);

    const rd = await run(['read', id]);
    expect(rd.code).toBe(0);
    expect(rd.stdout).toContain('second, from "stdin"');

    await h.hub.reply(B, id, 'from billing');
    const ib = await run(['inbox']);
    expect(curlCalls().at(-1)).toContain('progress=1'); // it knows the option, see the wait's test
    expect(curlCalls().at(-1)).toContain('noreply=1'); // and --no-reply
    expect(ib.stdout).toContain(`tmx reply --no-reply ${id} "<your answer>"`); // so the lead is told of it
    expect(ib.code).toBe(0);
    expect(ib.stdout).toContain(`thread ${id}`);
    expect(ib.stdout).toContain('from billing');
    expect((await run(['inbox'])).stdout).toBe('inbox empty\n');

    h.boxes.push({ id: 'x', label: 'Spare Box', sessionName: 'main' });
    h.marks.x = { main: mark('ready') };
    await h.setPolicy('o', { send: true, sendTo: ['b', 'x'], receive: true, receiveFrom: ['b'] });
    await h.setPolicy('x', { receive: true, receiveFrom: ['o'] });
    const who = await run(['who']);
    expect(who.code).toBe(0);
    expect(who.stdout).toBe('billing/main  working, not listening\nSpare Box/main  idle, not listening\n');
    const one = await run(['who', 'spare box']); // the box name matched without regard to case
    expect(one.code).toBe(0);
    expect(one.stdout).toBe('Spare Box/main  idle, not listening\n');
    const none = await run(['who', 'billing west']);
    expect(none.code).toBe(0);
    expect(none.stdout).toMatch(/^nobody: /);
  });

  test('help, no argument and an unknown command print the usage to stderr and exit 2', async () => {
    for (const args of [[], ['help']]) {
      const r = await run(args, { env: env({ TMUX: undefined, TMUX_PANE: undefined }) });
      expect(r.code).toBe(2);
      expect(r.stdout).toBe('');
      const lines = r.stderr.split('\n').filter((l) => /^\s*tmx \S/.test(l));
      expect(lines.map((l) => l.trim().split(/\s+/)[1])).toEqual(['who', 'send', 'reply', 'wait', 'read', 'inbox', 'fetch']);
      const all = r.stderr.split('\n');
      const at = all.indexOf('  tmx send [--attach <path>]... [--fresh [--project <name>]] [--model <m>] [--effort <e>] <target> ["text"]');
      expect(at).toBeGreaterThan(0);
      expect(all[at + 1]).toBe(`${' '.repeat(37)}start a thread; text from the argument or stdin; prints the id`);
      expect(all[at + 2]).toBe(`${' '.repeat(37)}--fresh starts a new agent on the box`);
      expect(all[at + 3]).toBe(`${' '.repeat(37)}--model haiku|sonnet|opus, --effort low|medium|high: what the`);
      expect(all[at + 4]).toBe(`${' '.repeat(37)}work runs on there`);
      const reply = all.indexOf('  tmx reply [--progress] [--no-reply] [--attach <path>]... <thread> ["text"]');
      expect(reply).toBeGreaterThan(at);
      expect(all[reply + 1]).toBe(`${' '.repeat(37)}answer, or ask a question back`);
      expect(all[reply + 2]).toBe(`${' '.repeat(37)}--progress: the report is still to come`);
      expect(all[reply + 3]).toBe(`${' '.repeat(37)}--no-reply: you expect no reply to this message`);
      // the descriptions share one column
      expect(all.find((l) => l.startsWith('  tmx who ')).indexOf('who this')).toBe(37);
      expect(all.find((l) => l.startsWith('  tmx fetch ')).indexOf('download a file a message carries; prints where it is')).toBe(37);
    }
    expect(curlCalls()).toEqual([]);
  });

  test('outside tmux a user command exits 2 with the hint', async () => {
    await listener.listen();
    for (const over of [{ TMUX: undefined, TMUX_PANE: undefined }, { TMUX_PANE: undefined }, { TMUX_PANE: '%3; rm -rf /' }, { TMUX_PANE: '%4' }]) {
      const r = await run(['send', 'billing', 'hi'], { env: env(over) });
      expect(r.code).toBe(2);
      expect(r.stdout).toBe('');
      expect(r.stderr).toBe('tmx: run this inside a tmux session\n');
    }
    expect(curlCalls()).toEqual([]);
  });

  test('no socket file (messaging is not turned on for the box): says so and exits 3 at once, with no retries', async () => {
    const off = env({ TMUXIFIER_MAIL_SOCK: path.join(dir, 'nothing-here'), TMUXIFIER_MAIL_TEST_SLEEP: '5' });
    for (const args of [['send', 'billing', 'hi'], ['reply', 't-7fq2m9cd', 'hi'], ['who'], ['inbox'], ['read', 't-7fq2m9cd'], ['wait', 't-7fq2m9cd']]) {
      fs.rmSync(curlLog, { force: true });
      const r = await run(args, { env: off });
      expect(r.code, args[0]).toBe(3);
      expect(r.stdout, args[0]).toBe('');
      expect(r.stderr, args[0]).toBe(NOT_ON);
      expect(curlCalls(), args[0]).toHaveLength(1); // one attempt: nothing to wait for
      expect(r.ms, args[0]).toBeLessThan(4000); // and no pause (a retry would sleep 5 s here)
    }
    // The default path, $HOME/.tmuxifier-mail/sock, reads the same way.
    const r = await run(['inbox'], { env: env({ TMUXIFIER_MAIL_SOCK: undefined }) });
    expect(r).toMatchObject({ code: 3, stdout: '', stderr: NOT_ON });
  });

  test('a socket file that exists but does not answer: unreachable, exit 3 after 5 attempts', async () => {
    const stale = path.join(dir, 'stale', 'sock');
    await staleSocket(stale);
    const r = await run(['send', 'billing', 'hi'], { env: env({ TMUXIFIER_MAIL_SOCK: stale }) });
    expect(r.code).toBe(3);
    expect(r.stdout).toBe('');
    expect(r.stderr).toBe(UNREACHABLE);
    expect(curlCalls()).toHaveLength(5);
  });

  test('a listener that stays busy (503) is unreachable too; one that comes back in time is used', async () => {
    const busy = createAgentMailListener({ hub: h.hub, boxId: 'o', socketPath: sock, maxOpen: 0 });
    extra.push(busy);
    await busy.listen();
    const r = await run(['inbox']);
    expect(r.code).toBe(3);
    expect(r.stderr).toBe(UNREACHABLE);
    expect(curlCalls()).toHaveLength(5);
    await busy.close();

    // Down at first (the socket file is there, nothing answers), up before the attempts run out.
    fs.rmSync(curlLog);
    await staleSocket(sock);
    const child = start(['send', 'billing', 'late but fine'], { env: env({ TMUXIFIER_MAIL_TEST_SLEEP: '0.3' }) });
    await until(() => curlCalls().length >= 1);
    await listener.listen();
    const r2 = await child.done;
    expect(r2.code).toBe(0);
    expect(r2.stdout).toMatch(/^Sent\. Thread t-/);
    expect(curlCalls().length).toBeGreaterThan(1);
  });
});

// `tmx send --fresh [--project <name>]` (agent workers spec 5.3) against a listener whose hub
// starts workers on billing (b) for real: a real starter over a private tmux bench
// (test/helpers/workerBench.js). `sends` records the arguments of every hub send, `hubCalls` every
// hub call, so a test can prove a usage error never reached the listener's hub.
describe('tmx: send --fresh', () => {
  let w; let wsock; let sends; let hubCalls;
  beforeEach(async () => {
    w = await createMailHarness({ holdMs: 60_000 }, {
      workers: { b: { mailStart: true, projects: [{ name: 'api' }, { name: 'web' }] } },
      installed: ['b'],
      sessions: { b: [{ name: 'main', paneCmd: 'claude' }], o: [{ name: 'main', paneCmd: 'claude' }] },
    });
    wsock = path.join(dir, 'w', 'sock');
    sends = [];
    hubCalls = [];
    const hub = { ...w.hub };
    for (const name of ['who', 'send', 'reply', 'read', 'inbox', 'waitMail', 'waitReplies', 'ack']) {
      hub[name] = (...args) => {
        hubCalls.push(name);
        if (name === 'send') sends.push(args);
        return w.hub[name](...args);
      };
    }
    const l = createAgentMailListener({ hub, boxId: 'o', socketPath: wsock });
    extra.push(l);
    await l.listen();
  });
  afterEach(async () => { await w.cleanup(); });

  const fenv = (over = {}) => env({ TMUXIFIER_MAIL_SOCK: wsock, ...over });
  const frun = (args, opts = {}) => run(args, { ...opts, env: fenv() });
  const peerOf = (r) => w.store.thread(threadOf(r.stdout)).peer;

  test('send --fresh sends fresh= and prints the thread id of a new worker in the default project', async () => {
    const r = await frun(['send', '--fresh', 'billing', 'build it']);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/^Sent\. Thread t-[a-z2-9]{8}\./);
    expect(r.stderr).toBe('');
    expect(peerOf(r)).toEqual({ boxId: 'b', session: 'worker-api-1' });
    expect(sends).toEqual([[O, 'billing', 'build it', { fresh: '' }]]);
    const calls = curlCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('--data-urlencode fresh= ');
    expect(calls[0]).not.toContain('build it');
  });

  test('send --fresh --project web sends fresh=web and the worker is worker-web-1', async () => {
    const r = await frun(['send', '--fresh', '--project', 'web', 'billing', 'build it']);
    expect(r.code, r.stderr).toBe(0);
    expect(peerOf(r)).toEqual({ boxId: 'b', session: 'worker-web-1' });
    expect(sends.map((a) => a[3])).toEqual([{ fresh: 'web' }]);
    expect(curlCalls()[0]).toContain('--data-urlencode fresh=web ');
  });

  test('--model and --effort go with the message, in any order with the others, with or without --fresh', async () => {
    const one = await frun(['send', '--model', 'opus', '--fresh', '--effort', 'high', '--project', 'web', 'billing', 'x']);
    const two = await frun(['send', '--effort', 'low', 'billing', 'x']);
    expect([one.code, two.code], one.stderr + two.stderr).toEqual([0, 0]);
    expect(sends.map((a) => a[3])).toEqual([{ fresh: 'web', model: 'opus', effort: 'high' }, { effort: 'low' }]);
    const text = await frun(['send', 'billing', '--model opus is what I run']);
    expect(text.code, text.stderr).toBe(0);
    expect(sends[2][2]).toBe('--model opus is what I run');
  });

  test('a missing, unlisted, repeated or misplaced model or effort is one line and no request', async () => {
    const M = 'a model is haiku, sonnet or opus';
    const EF = 'an effort is low, medium or high';
    for (const [args, message] of [
      [['send', '--model'], M], [['send', '--model', 'fable', 'billing', 'x'], M], [['send', '--model', 'Opus', 'billing', 'x'], M],
      [['send', '--model', '', 'billing', 'x'], M], [['send', '--effort'], EF], [['send', '--effort', 'max', 'billing', 'x'], EF],
      [['send', '--model', 'opus', '--model', 'opus', 'billing', 'x'], '--model is given more than once'],
      [['send', '--effort', 'low', '--effort', 'low', 'billing', 'x'], '--effort is given more than once'],
      [['send', 'billing', '--model'], 'options come before the target'],
      [['send', 'billing', '--effort', 'low', 'x'], 'options come before the target'],
    ]) {
      const r = await frun(args);
      expect([r.code, r.stdout, r.stderr], args.join(' ')).toEqual([2, '', `tmx: ${message}\n`]);
    }
    expect(hubCalls).toEqual([]);
  });

  test('a body on stdin still works with --fresh', async () => {
    const body = 'line one "quoted" $(x)\nline two';
    const r = await frun(['send', '--fresh', '--project', 'api', 'billing'], { stdin: `${body}\n` });
    expect(r.code, r.stderr).toBe(0);
    const t = w.store.thread(threadOf(r.stdout));
    expect(t.peer).toEqual({ boxId: 'b', session: 'worker-api-1' });
    expect(t.messages[0].body).toBe(body);
    expect(curlCalls()[0]).not.toContain('line one');
  });

  test('send without --fresh is unchanged: no fresh field, the running agent gets it', async () => {
    const r = await frun(['send', 'billing', 'hi']);
    expect(r.code, r.stderr).toBe(0);
    expect(peerOf(r)).toEqual({ boxId: 'b', session: 'main' });
    expect(sends).toEqual([[O, 'billing', 'hi', { fresh: undefined }]]);
    expect(curlCalls()[0]).not.toContain('fresh');
  });

  test('usage errors exit 2 and make no request', async () => {
    for (const args of [
      ['send', '--project', 'web', 'billing', 'x'], // --project without --fresh
      ['send', '--fresh', '--project'], // --project with no name
      ['send', '--fresh', '--project', 'web'], // a name and no target left
      ['send', '--fresh', '--project', '', 'billing', 'x'],
      ['send', '--fresh', '--project', 'WEB', 'billing'],
      ['send', '--fresh', '--project', 'we_b', 'billing', 'x'],
      ['send', '--fresh', '--project', 'web.x', 'billing', 'x'],
      ['send', '--fresh', '--project', '../x', 'billing', 'x'],
      ['send', '--fresh', '--project', 'wéb', 'billing', 'x'],
      ['send', '--fresh', '--project', 'a'.repeat(25), 'billing', 'x'],
      ['send', '--fresh', '--project', 'web', '--project', 'api', 'billing', 'x'],
      ['send', '--fresh', '--fresh', 'billing', 'x'],
      ['send', '--fresh', 'billing/side', 'x'], // --fresh takes a box, never box/session
      ['send', '--fresh', '--project', 'web', 'billing/main', 'x'],
      ['send', '--fresh'],
      ['send', '--fresh', 'billing', 'a', 'b'],
    ]) {
      const r = await frun(args);
      expect(r.code, args.join(' ')).toBe(2);
      expect(r.stdout, args.join(' ')).toBe('');
      expect(r.stderr, args.join(' ')).toMatch(/^(tmx: |usage:)/);
    }
    expect(curlCalls()).toEqual([]);
    expect(hubCalls).toEqual([]);
    expect(w.store.threads()).toEqual([]);
  });

  test('a misplaced option, or an option where a project name goes, is its own usage error', async () => {
    for (const [args, message] of [
      [['send', 'billing', '--fresh'], 'options come before the target'],
      [['send', 'billing', '--project'], 'options come before the target'],
      [['send', '--fresh', '--project', 'web', 'billing', '--project'], 'options come before the target'],
      [['send', '--fresh', '--project', '--fresh', 'billing', 'x'], '--project needs a project name'],
      [['send', '--fresh', '--project', '-web', 'billing', 'x'], '--project needs a project name'],
    ]) {
      const r = await frun(args);
      expect(r.code, args.join(' ')).toBe(2);
      expect(r.stdout, args.join(' ')).toBe('');
      expect(r.stderr, args.join(' ')).toBe(`tmx: ${message}\n`);
    }
    expect(curlCalls()).toEqual([]);
    expect(hubCalls).toEqual([]);
  });

  test('a text that only starts with an option name is a text, and is sent', async () => {
    for (const body of ['--fresh is the flag to use', '--project web', '--freshly']) {
      const r = await frun(['send', 'billing', body]);
      expect(r.code, r.stderr).toBe(0);
      expect(w.store.thread(threadOf(r.stdout)).messages[0].body).toBe(body);
    }
    expect(sends.map((a) => a[2])).toEqual(['--fresh is the flag to use', '--project web', '--freshly']);
  });

  test('who <box> matches a starter line on its whole box name, a label with a "/" included', async () => {
    w.marks.b = {}; // no session on billing: its starter line is the only line for it
    w.sessions.b = [];
    const one = await frun(['who', 'billing']);
    expect(one.code, one.stderr).toBe(0);
    expect(one.stdout).toBe('billing  can start an agent (projects: api, web)\n');
    expect((await frun(['who', 'orders'])).stdout).toMatch(/^nobody: /);

    w.boxes[1].label = 'billing/west';
    const slash = await frun(['who', 'billing/west']);
    expect(slash.code, slash.stderr).toBe(0);
    expect(slash.stdout).toBe('billing/west  can start an agent (projects: api, web)\n');
    // the part before the "/" is not the box's name
    expect((await frun(['who', 'billing'])).stdout).toMatch(/^nobody: /);
    // and a session row of that box is still matched on all before its last "/"
    w.marks.b = { main: mark('ready') };
    expect((await frun(['who', 'billing/west'])).stdout)
      .toBe('billing/west/main  idle, not listening\nbilling/west  can start an agent (projects: api, web)\n');
  });

  test('the listener is the authority on a project name the script lets through', async () => {
    // 24 characters is a project name: the hub answers, with the box's own refusal.
    const name = 'a'.repeat(24);
    const long = await frun(['send', '--fresh', '--project', name, 'billing', 'x']);
    expect(long.code).toBe(1);
    expect(long.stderr).toBe(`${refusalText('no-project', { target: 'billing', project: name })}\n`);
    expect(sends.map((a) => a[3])).toEqual([{ fresh: name }]);
  });

  test('a --fresh send is never retried once the request may have arrived', async () => {
    const wrapped = { ...w.hub, send: async (...args) => { await w.hub.send(...args); return new Promise(() => {}); } };
    const stalled = path.join(dir, 'stalled', 'sock');
    const l = createAgentMailListener({ hub: wrapped, boxId: 'o', socketPath: stalled });
    extra.push(l);
    await l.listen();
    const r = await run(['send', '--fresh', 'billing', 'only once'], { env: fenv({ TMUXIFIER_MAIL_SOCK: stalled, TMUXIFIER_MAIL_TEST_MAX_TIME: '0.5' }) });
    expect(r.code).toBe(3);
    expect(r.stderr).toBe(LOST('ask the operator, or look for an answer with "tmx inbox"'));
    expect(w.store.threads()).toHaveLength(1);
    expect(curlCalls()).toHaveLength(1);
  });
});

// The listener in front of a hub whose `name` call runs for real and then never answers: the
// listener is closed under it (so the connection drops after the request went out) and a fresh,
// ordinary listener opens on the same path at once, so a retry would go through.
function dropAfter(name) {
  const wrapped = { ...h.hub };
  let dropped = false;
  wrapped[name] = async (...args) => {
    const out = await h.hub[name](...args);
    if (dropped) return out;
    dropped = true;
    const gone = listener;
    void (async () => {
      await gone.close();
      const again = createAgentMailListener({ hub: h.hub, boxId: 'o', socketPath: sock });
      extra.push(again);
      await again.listen();
    })();
    return new Promise(() => {});
  };
  listener = createAgentMailListener({ hub: wrapped, boxId: 'o', socketPath: sock });
}

// OpenCode runs every agent shell command from its one shared server, whose TMUX_PANE is the first
// TUI's forever; the plugin therefore tags each command with its own pane in TMUXIFIER_MAIL_PANE
// (spec 6.9). A valid pane id replaces TMUX_PANE for the user commands, and $TMUX is then not
// required; `none` (or anything else that is not a pane id) says the session cannot be identified;
// hook-wait and hook-ack never read the variable.
describe('tmx: TMUXIFIER_MAIL_PANE', () => {
  const UNIDENTIFIED = "tmx: this agent's tmux session cannot be identified for messaging\n";

  // A tmux that knows three panes: %3 is orders/main, %5 is orders/side, %9 is a pane of a
  // session with no agent. Anything else fails, as tmux does for a pane that is gone.
  beforeEach(() => {
    writeExe(path.join(bin, 'tmux'), [
      '#!/bin/sh',
      "[ \"$#\" = 5 ] && [ \"$1\" = display-message ] && [ \"$2\" = -p ] && [ \"$3\" = -t ] && [ \"$5\" = '#{session_name}' ] || exit 1",
      'case $4 in',
      "  '%3') printf '%s\\n' main ;;",
      "  '%5') printf '%s\\n' side ;;",
      "  '%9') printf '%s\\n' bystander ;;",
      '  *) exit 1 ;;',
      'esac',
      '',
    ].join('\n'));
    h.marks.o.side = mark('working');
  });

  test('a valid pane id replaces TMUX_PANE for identity', async () => {
    await listener.listen();
    const r = await run(['send', 'billing', 'as side'], { env: env({ TMUXIFIER_MAIL_PANE: '%5', TMUX_PANE: '%3' }) });
    expect(r.code).toBe(0);
    expect(r.stderr).toBe('');
    expect(h.store.thread(threadOf(r.stdout)).starter).toEqual({ boxId: 'o', session: 'side' });
    // The agent's own variable is never the one that counts, whatever its value or shape.
    for (const pane of ['%9', undefined, '%3; rm -rf /', 'junk']) {
      const r2 = await run(['send', 'billing', 'still side'], { env: env({ TMUXIFIER_MAIL_PANE: '%5', TMUX_PANE: pane }) });
      expect(r2.code, String(pane)).toBe(0);
      expect(h.store.thread(threadOf(r2.stdout)).starter.session, String(pane)).toBe('side');
    }
    // Every user command asks about that pane.
    const who = await run(['who'], { env: env({ TMUXIFIER_MAIL_PANE: '%5', TMUX_PANE: '%3' }) });
    expect(who.code).toBe(0);
    expect(curlCalls().at(-1)).toContain('session=side');
  });

  test('$TMUX is not required when the pane id is given (the server may have started outside tmux)', async () => {
    await listener.listen();
    const r = await run(['send', 'billing', 'no tmux var'], { env: env({ TMUXIFIER_MAIL_PANE: '%5', TMUX: undefined, TMUX_PANE: undefined }) });
    expect(r.code).toBe(0);
    expect(h.store.thread(threadOf(r.stdout)).starter).toEqual({ boxId: 'o', session: 'side' });
    // Without the variable the same environment is "outside tmux", as before.
    const out = await run(['send', 'billing', 'x'], { env: env({ TMUX: undefined, TMUX_PANE: undefined }) });
    expect(out).toMatchObject({ code: 2, stdout: '', stderr: 'tmx: run this inside a tmux session\n' });
  });

  test('every user command with `none`, or a value that is not a pane id, exits 2 saying so, with no request', async () => {
    await listener.listen();
    const commands = [['who'], ['who', 'billing'], ['send', 'billing', 'hi'], ['send'], ['reply', 't-7fq2m9cd', 'hi'], ['reply', 'nonsense'],
      ['read', 't-7fq2m9cd'], ['wait', 't-7fq2m9cd', '-t', '1'], ['inbox']];
    for (const value of ['none', '%', '%x', '%1234567890', '%3; rm -rf /', '%3 ', ' %3', '3', 'None', 'NONE', '%-1', '$(touch pwned)']) {
      for (const args of commands) {
        const r = await run(args, { env: env({ TMUXIFIER_MAIL_PANE: value }) });
        const what = `${JSON.stringify(value)} ${args.join(' ')}`;
        expect(r.code, what).toBe(2);
        expect(r.stdout, what).toBe('');
        expect(r.stderr, what).toBe(UNIDENTIFIED);
      }
    }
    // `none` is final: the agent's own TMUX/TMUX_PANE (the first TUI's) are not a fallback.
    const r = await run(['inbox'], { env: env({ TMUXIFIER_MAIL_PANE: 'none', TMUX_PANE: '%3' }) });
    expect(r).toMatchObject({ code: 2, stdout: '', stderr: UNIDENTIFIED });
    expect(curlCalls()).toEqual([]);
    expect(fs.existsSync(path.join(dir, 'pwned'))).toBe(false);
  });

  test('a pane id that tmux cannot resolve is the same refusal, not a request as some other session', async () => {
    await listener.listen();
    const r = await run(['send', 'billing', 'hi'], { env: env({ TMUXIFIER_MAIL_PANE: '%77', TMUX_PANE: '%3' }) });
    expect(r).toMatchObject({ code: 2, stdout: '', stderr: UNIDENTIFIED });
    expect(curlCalls()).toEqual([]);
  });

  test('unset or empty changes nothing: TMUX and TMUX_PANE still decide', async () => {
    await listener.listen();
    for (const over of [{ TMUXIFIER_MAIL_PANE: undefined }, { TMUXIFIER_MAIL_PANE: '' }]) {
      const r = await run(['send', 'billing', 'plain'], { env: env(over) });
      expect(r.code).toBe(0);
      expect(h.store.thread(threadOf(r.stdout)).starter).toEqual({ boxId: 'o', session: 'main' });
    }
    const out = await run(['send', 'billing', 'x'], { env: env({ TMUXIFIER_MAIL_PANE: '', TMUX: undefined }) });
    expect(out).toMatchObject({ code: 2, stderr: 'tmx: run this inside a tmux session\n' });
  });

  // OpenCode sets OPENCODE_TERMINAL=1 in every shell it runs (the agent's and the operator's `!`)
  // and OPENCODE=1 in the agent's. There TMUX/TMUX_PANE are the shared server's (the first TUI's),
  // so without the tag the user commands refuse instead of speaking as that session (R37).
  test('under OpenCode without the variable every user command refuses, with no request', async () => {
    await listener.listen();
    const commands = [['who'], ['send', 'billing', 'hi'], ['reply', 't-7fq2m9cd', 'hi'], ['read', 't-7fq2m9cd'],
      ['wait', 't-7fq2m9cd', '-t', '1'], ['inbox']];
    for (const marker of [{ OPENCODE: '1' }, { OPENCODE_TERMINAL: '1' }, { OPENCODE: '1', OPENCODE_TERMINAL: '1' }]) {
      for (const pane of [undefined, '']) {
        for (const args of commands) {
          const r = await run(args, { env: env({ ...marker, TMUXIFIER_MAIL_PANE: pane }) }); // valid TMUX + TMUX_PANE=%3
          const what = `${JSON.stringify(marker)} ${JSON.stringify(pane)} ${args.join(' ')}`;
          expect(r.code, what).toBe(2);
          expect(r.stdout, what).toBe('');
          expect(r.stderr, what).toBe(UNIDENTIFIED);
        }
      }
    }
    expect(curlCalls()).toEqual([]);
    expect(h.store.count()).toBe(0);
    // An empty marker is no marker.
    const plain = await run(['send', 'billing', 'plain'], { env: env({ OPENCODE: '', OPENCODE_TERMINAL: '' }) });
    expect(plain.code).toBe(0);
    expect(h.store.thread(threadOf(plain.stdout)).starter).toEqual({ boxId: 'o', session: 'main' });
  });

  test('under OpenCode a tagged pane still works', async () => {
    await listener.listen();
    for (const marker of [{ OPENCODE: '1' }, { OPENCODE_TERMINAL: '1' }]) {
      const r = await run(['send', 'billing', 'tagged'], { env: env({ ...marker, TMUXIFIER_MAIL_PANE: '%5', TMUX_PANE: '%3' }) });
      expect(r.code).toBe(0);
      expect(h.store.thread(threadOf(r.stdout)).starter).toEqual({ boxId: 'o', session: 'side' });
    }
  });

  test('the OpenCode markers do not change hook-wait or hook-ack', async () => {
    await listener.listen();
    h.marks.o.main = mark('ready');
    for (const marker of [{ OPENCODE: '1' }, { OPENCODE_TERMINAL: '1' }]) {
      const w = start(['hook-wait'], { env: env(marker) }); // TMUX_PANE=%3 is main
      await until(() => listening() === 1);
      expect(curlCalls().at(-1)).toContain('session=main');
      expect((await h.hub.send(B, 'orders', `to main ${JSON.stringify(marker)}`)).ok).toBe(true);
      const r = await w.done;
      expect(r.code).toBe(2);
      expect(r.stderr).toContain('to main');
      expect(await h.hub.ack(O, /^\[tmuxifier-mail (m-[a-z2-9]{8})\]/.exec(r.stderr)[1])).toBe(true);
      h.marks.o.main = mark('ready');
    }
    const wake = '[tmuxifier-mail m-abcdefgh] Message from the agent in billing/main, thread t-abcdefgh.';
    const before = curlCalls().length;
    for (const marker of [{ OPENCODE: '1' }, { OPENCODE_TERMINAL: '1' }]) {
      const a = await run(['hook-ack'], { stdin: wakePayload(wake), env: env(marker) });
      expect(a).toMatchObject({ code: 0, stdout: '', stderr: '' });
    }
    const acks = curlCalls().slice(before);
    expect(acks).toHaveLength(2);
    for (const call of acks) expect(call).toContain('session=main');
  });

  test('the help text and an unknown command are not user commands: exit 2 with the usage either way', async () => {
    for (const args of [[], ['help'], ['nonsense']]) {
      const r = await run(args, { env: env({ TMUXIFIER_MAIL_PANE: 'none' }) });
      expect(r.code).toBe(2);
      expect(r.stdout).toBe('');
      expect(r.stderr).toMatch(/^usage:/);
    }
  });

  test('hook-wait and hook-ack ignore the variable entirely', async () => {
    await listener.listen();
    h.marks.o.main = mark('ready');
    h.marks.o.side = mark('working');
    for (const value of ['%5', 'none', 'junk']) {
      const w = start(['hook-wait'], { env: env({ TMUXIFIER_MAIL_PANE: value }) }); // TMUX_PANE=%3 is main
      await until(() => listening() === 1);
      expect(lockPid()).toBe(String(w.pid)); // the lock is named from %3, not from the variable
      expect(curlCalls().at(-1)).toContain('session=main');
      expect(curlCalls().at(-1)).toContain('pane=%3');
      expect((await h.hub.send(B, 'orders', `to main ${value}`)).ok).toBe(true);
      const r = await w.done;
      expect(r.code).toBe(2);
      expect(r.stderr).toContain(`to main ${value}`);
      // Delivered, so the next waiter is not offered it again.
      expect(await h.hub.ack(O, /^\[tmuxifier-mail (m-[a-z2-9]{8})\]/.exec(r.stderr)[1])).toBe(true);
      h.marks.o.main = mark('ready');
    }
    // Outside tmux it still does nothing, whatever the variable says.
    const out = await run(['hook-wait'], { env: env({ TMUXIFIER_MAIL_PANE: '%5', TMUX: undefined, TMUX_PANE: undefined }) });
    expect(out).toMatchObject({ code: 0, stdout: '', stderr: '' });

    const wake = '[tmuxifier-mail m-abcdefgh] Message from the agent in billing/main, thread t-abcdefgh.';
    const before = curlCalls().length;
    for (const value of ['%5', 'none']) {
      const a = await run(['hook-ack'], { stdin: wakePayload(wake), env: env({ TMUXIFIER_MAIL_PANE: value }) });
      expect(a).toMatchObject({ code: 0, stdout: '', stderr: '' });
    }
    const acks = curlCalls().slice(before);
    expect(acks).toHaveLength(2);
    for (const call of acks) expect(call).toContain('session=main');
    const quiet = await run(['hook-ack'], { stdin: wakePayload(wake), env: env({ TMUXIFIER_MAIL_PANE: '%5', TMUX: undefined, TMUX_PANE: undefined }) });
    expect(quiet).toMatchObject({ code: 0, stdout: '', stderr: '' });
    expect(curlCalls().slice(before)).toHaveLength(2);
  });
});

describe('tmx: a connection lost after the request went out', () => {
  test('a send is not retried: exit 3 with the warning, and exactly one thread exists', async () => {
    dropAfter('send');
    await listener.listen();
    const r = await run(['send', 'billing', 'only once']);
    expect(r.code).toBe(3);
    expect(r.stdout).toBe('');
    expect(r.stderr).toBe(LOST('ask the operator, or look for an answer with "tmx inbox"'));
    expect(h.store.threads()).toHaveLength(1);
    expect(h.store.threads()[0].messages.map((m) => m.body)).toEqual(['only once']);
    expect(curlCalls()).toHaveLength(1);
    await until(() => extra.length === 1);
    expect((await run(['inbox'])).code).toBe(0); // the reopened listener was there for a retry
    expect(h.store.threads()).toHaveLength(1);
  });

  test('a reply is not retried: exit 3 with the warning, and the thread holds it once', async () => {
    const s = await h.hub.send(O, 'billing', 'question');
    dropAfter('reply');
    await listener.listen();
    const r = await run(['reply', s.threadId, 'answer once']);
    expect(r.code).toBe(3);
    expect(r.stdout).toBe('');
    expect(r.stderr).toBe(LOST(`run "tmx read ${s.threadId}"`));
    expect(h.store.thread(s.threadId).messages.map((m) => m.body)).toEqual(['question', 'answer once']);
    expect(curlCalls()).toHaveLength(1);
  });

  test('a send or reply that times out after connecting is not called retryable: exit 3 with the warning, sent once', async () => {
    // The hub takes the request and the answer never comes, as through a stalled ssh forward.
    const wrapped = { ...h.hub };
    for (const name of ['send', 'reply']) {
      wrapped[name] = async (...args) => { await h.hub[name](...args); return new Promise(() => {}); };
    }
    listener = createAgentMailListener({ hub: wrapped, boxId: 'o', socketPath: sock });
    await listener.listen();
    const fast = env({ TMUXIFIER_MAIL_TEST_MAX_TIME: '0.5' });
    const r = await run(['send', 'billing', 'only once'], { env: fast });
    expect(r.code).toBe(3);
    expect(r.stdout).toBe('');
    expect(r.stderr).toBe(LOST('ask the operator, or look for an answer with "tmx inbox"'));
    expect(h.store.threads()).toHaveLength(1);
    const id = h.store.threads()[0].id;
    const r2 = await run(['reply', id, 'answer once'], { env: fast });
    expect(r2.code).toBe(3);
    expect(r2.stderr).toBe(LOST(`run "tmx read ${id}"`));
    expect(h.store.thread(id).messages.map((m) => m.body)).toEqual(['only once', 'answer once']);
    expect(curlCalls()).toHaveLength(2);
  });

  test('a read is retried and answered by the listener that came back', async () => {
    dropAfter('inbox');
    await listener.listen();
    // In this bench the socket file is the backend listener's own, so it is gone for a moment
    // between the old listener and the new one (on a box it is sshd's and stays); the pause
    // between attempts is long enough for the new one to be there.
    const r = await run(['inbox'], { env: env({ TMUXIFIER_MAIL_TEST_SLEEP: '0.5' }) });
    expect(r).toMatchObject({ code: 0, stdout: 'inbox empty\n', stderr: '' });
    expect(curlCalls().length).toBeGreaterThanOrEqual(2);
  });
});

describe('tmx: hook-wait', () => {
  test('hook-wait says that this tmx knows --no-reply: a lead is told of it where it is woken with a report', async () => {
    await listener.listen();
    const id = threadOf((await run(['send', 'billing', 'check the totals'])).stdout);
    h.marks.o.main = mark('ready');
    const w = start(['hook-wait']);
    await until(() => listening() === 1);
    expect((await h.hub.reply(B, id, 'the totals match')).ok).toBe(true);
    const r = await w.done;
    expect(r.code).toBe(2);
    expect(curlCalls().at(-1)).toContain('pane=%3');
    expect(curlCalls().at(-1)).toContain('noreply=1');
    expect(r.stderr).toMatch(TAG_RE);
    expect(r.stderr).toContain(`tmx reply --no-reply ${id} "<your answer>"`);
    expect(r.stderr.endsWith('\n\nthe totals match\n')).toBe(true);
  });

  test('hook-wait exits 2 with the tagged text on stderr when mail is handed', async () => {
    await listener.listen();
    h.marks.o.main = mark('ready');
    const w = start(['hook-wait']);
    await until(() => listening() === 1);
    expect(lockPid()).toBe(String(w.pid));
    expect((await h.hub.send(B, 'orders', 'ping from billing')).ok).toBe(true);
    const r = await w.done;
    expect(r.code).toBe(2);
    expect(r.stdout).toBe('');
    expect(r.stderr).toMatch(TAG_RE);
    expect(r.stderr).toContain('Message from the agent in billing/main');
    expect(r.stderr).toContain('tmx reply --progress'); // it said that it knows the option
    expect(r.stderr.endsWith('\n\nping from billing\n')).toBe(true);
    expect(curlCalls().at(-1)).toContain('pane=%3');
    expect(fs.existsSync(lockOf())).toBe(false); // lock removed, nothing left behind
    expect(fs.readdirSync(path.join(dir, '.tmuxifier-mail'))).toEqual([]);
  });

  test('hook-wait keeps retrying while the listener is down and delivers once it is back', async () => {
    h.marks.o.main = mark('ready');
    const w = start(['hook-wait']);
    await until(() => curlCalls().length >= 3); // asked, failed, backed off, asked again...
    expect(running(w)).toBe(true);
    expect((await h.hub.send(B, 'orders', 'queued while down')).ok).toBe(true);
    await sleep(100);
    expect(running(w)).toBe(true);
    await listener.listen();
    const r = await w.done;
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(TAG_RE);
    expect(r.stderr).toContain('queued while down');
  });

  test('hook-wait survives the listener closing and a new one opening on the same path', async () => {
    await listener.listen();
    h.marks.o.main = mark('ready');
    const w = start(['hook-wait']);
    await until(() => listening() === 1);
    await listener.close(); // its held wait is answered 204; the next asks find no socket
    await until(() => curlCalls().length >= 3);
    expect(running(w)).toBe(true);
    const again = createAgentMailListener({ hub: h.hub, boxId: 'o', socketPath: sock });
    extra.push(again);
    await again.listen();
    await until(() => listening() === 1);
    await h.hub.send(B, 'orders', 'after the restart');
    const r = await w.done;
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('after the restart');
  });

  test('stray shell diagnostics never reach the wake text', async () => {
    h.marks.o.main = mark('ready');
    const w = start(['hook-wait']);
    await until(() => fs.existsSync(path.join(lockOf(), 'pid')) && curlCalls().length >= 2);
    // A directory where the waiter writes its status code: each turn's redirect now fails, and
    // the shell says so on stderr, as would any failed redirect or sleep in the lock directory.
    const calls = curlCalls().length;
    await until(() => {
      try {
        fs.rmSync(path.join(lockOf(), 'code'), { force: true }); // the waiter rewrites it each turn
        fs.mkdirSync(path.join(lockOf(), 'code'));
        return true;
      } catch { return false; }
    });
    await sleep(300);
    expect(curlCalls().length).toBeLessThanOrEqual(calls + 1); // the failing turns never ran curl
    fs.rmdirSync(path.join(lockOf(), 'code'));
    await listener.listen();
    await h.hub.send(B, 'orders', 'clean wake');
    const r = await w.done;
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(TAG_RE);
    expect(r.stderr.endsWith('\n\nclean wake\n')).toBe(true);
    expect(r.stderr.split('[tmuxifier-mail ')).toHaveLength(2);
  });

  test('a second hook-wait for the same pane exits 0 at once; after the first dies its lock is taken over', async () => {
    await listener.listen();
    h.marks.o.main = mark('ready');
    const first = start(['hook-wait']);
    await until(() => listening() === 1);
    const second = await run(['hook-wait']);
    expect(second).toMatchObject({ code: 0, stdout: '', stderr: '' });
    expect(running(first)).toBe(true);
    expect(lockPid()).toBe(String(first.pid));
    expect(listening()).toBe(1);

    process.kill(-first.pid, 'SIGKILL'); // no trap runs: the lock stays behind with a dead pid
    await first.done;
    await until(() => listening() === 0);
    expect(lockPid()).toBe(String(first.pid));

    const third = start(['hook-wait']);
    await until(() => listening() === 1);
    expect(lockPid()).toBe(String(third.pid));
    await h.hub.send(B, 'orders', 'for the new waiter');
    const r = await third.done;
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('for the new waiter');
  });

  test('a lock held by a live process that is not a waiter, or with no pid, is taken over', async () => {
    await listener.listen();
    const other = spawn('sleep', ['30'], { detached: true });
    other.done = new Promise((r) => other.on('close', r));
    children.push(other);
    fs.mkdirSync(lockOf(), { recursive: true });
    fs.writeFileSync(path.join(lockOf(), 'pid'), `${other.pid}\n`);
    const w = start(['hook-wait']);
    await until(() => listening() === 1);
    expect(lockPid()).toBe(String(w.pid));
    expect(running(other)).toBe(true); // never signalled
    process.kill(-w.pid, 'SIGKILL');
    await w.done;
    await until(() => listening() === 0);

    fs.rmSync(lockOf(), { recursive: true });
    fs.mkdirSync(lockOf()); // a lock directory whose owner never wrote its pid
    const w2 = start(['hook-wait']);
    await until(() => listening() === 1);
    expect(lockPid()).toBe(String(w2.pid));
  });

  test('a waiter whose lock was taken over by a live waiter stands down at its next turn and leaves the lock alone', async () => {
    await listener.listen();
    const w = start(['hook-wait']);
    await until(() => listening() === 1);
    // A live process that reads as a waiter (its command line names hook-wait) took the lock.
    const other = spawn('/bin/sh', ['-c', 'sleep 30', 'hook-wait'], { detached: true });
    other.done = new Promise((r) => other.on('close', r));
    children.push(other);
    fs.writeFileSync(path.join(lockOf(), 'pid'), `${other.pid}\n`);
    await listener.close(); // the held wait is answered 204, so the loop turns
    const r = await w.done;
    expect(r).toMatchObject({ code: 0, stdout: '', stderr: '' });
    expect(lockPid()).toBe(String(other.pid));
    expect(running(other)).toBe(true);
  });

  test('a waiter whose lock names a dead waiter, or has lost its pid, reclaims it at its next turn', async () => {
    const hub = h.makeHub({ holdMs: 200 });
    const short = createAgentMailListener({ hub, boxId: 'o', socketPath: sock });
    extra.push(short);
    await short.listen();
    h.marks.o.main = mark('ready');
    const w = start(['hook-wait']);
    await until(() => lockPid() === String(w.pid));
    fs.writeFileSync(path.join(lockOf(), 'pid'), '999999\n');
    await until(() => lockPid() === String(w.pid));
    fs.rmSync(path.join(lockOf(), 'pid'));
    await until(() => lockPid() === String(w.pid));
    expect(running(w)).toBe(true);
    await until(() => (hub.listening('o').main ?? 0) === 1);
    await hub.send(B, 'orders', 'still here');
    const r = await w.done;
    expect(r.code).toBe(2);
    expect(r.stderr.endsWith('\n\nstill here\n')).toBe(true);
  });

  test('hook-wait exits promptly on SIGTERM, ends its request and removes its lock', async () => {
    await listener.listen();
    const w = start(['hook-wait']);
    await until(() => listening() === 1);
    const t0 = Date.now();
    process.kill(w.pid, 'SIGTERM'); // the shell only, as a parent would: its curl must go too
    const r = await w.done;
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(r.stdout).toBe('');
    expect(r.stderr).toBe('');
    expect(fs.existsSync(lockOf())).toBe(false);
    await until(() => listening() === 0);
  });

  test('hook-wait outside tmux exits 0 silently', async () => {
    await listener.listen();
    for (const over of [{ TMUX: undefined, TMUX_PANE: undefined }, { TMUX_PANE: '%x' }, { TMUX_PANE: '%4' }]) {
      const r = await run(['hook-wait'], { env: env(over) });
      expect(r).toMatchObject({ code: 0, stdout: '', stderr: '' });
    }
    expect(curlCalls()).toEqual([]);
    expect(fs.existsSync(path.join(dir, '.tmuxifier-mail'))).toBe(false);
  });
});

describe('tmx: hook-wait follows its Claude Code', () => {
  test('a waiter whose Claude Code is killed exits by itself at its next turn and frees the lock', async () => {
    const hub = h.makeHub({ holdMs: 300 });
    const short = createAgentMailListener({ hub, boxId: 'o', socketPath: sock });
    extra.push(short);
    await short.listen();
    const a = underClaude();
    await until(() => lockPid() !== null && lockClaude() !== null);
    expect(lockClaude()).toBe(String(a.claude.pid)); // Claude Code, not the sh -c wrapper
    const waiter = lockPid();
    const turns = curlCalls().length;
    await until(() => curlCalls().length >= turns + 3); // several holds answered 204: still the same waiter
    expect(lockPid()).toBe(waiter);
    expect(isAlive(waiter)).toBe(true);

    a.claude.kill('SIGKILL'); // the waiter and its wrapper get no signal
    await a.claude.done;
    await until(() => !isAlive(waiter) && !fs.existsSync(lockOf()), 3000);
    expect(fs.readdirSync(path.join(dir, '.tmuxifier-mail'))).toEqual([]);
    expect(hub.listening('o').main ?? 0).toBe(0);
  });

  test('when the hook shell execs the command, the waiter follows its own parent', async () => {
    const hub = h.makeHub({ holdMs: 300 });
    const short = createAgentMailListener({ hub, boxId: 'o', socketPath: sock });
    extra.push(short);
    await short.listen();
    const a = underClaude({ execs: true });
    await until(() => lockPid() !== null && lockClaude() !== null);
    expect(lockClaude()).toBe(String(a.claude.pid));
    const waiter = lockPid();
    a.claude.kill('SIGKILL');
    await a.claude.done;
    await until(() => !isAlive(waiter) && !fs.existsSync(lockOf()), 3000);
  });

  test('a waiter under a new Claude Code takes the lock from a live one; the old one stands down; mail goes to the new', async () => {
    await listener.listen();
    h.marks.o.main = mark('ready');
    const a = underClaude();
    await until(() => listening() === 1 && lockClaude() === String(a.claude.pid));
    const first = lockPid();
    const b = underClaude();
    await until(() => lockClaude() === String(b.claude.pid));
    expect(lockPid()).not.toBe(first);
    await until(() => a.result() !== null);
    expect(a.result()).toEqual({ code: 0, signal: null, err: '' }); // stood down, lock untouched
    expect(lockClaude()).toBe(String(b.claude.pid));
    await until(() => listening() === 1);
    expect((await h.hub.send(B, 'orders', 'for the new session')).ok).toBe(true);
    await until(() => b.result() !== null);
    expect(b.result().code).toBe(2);
    expect(b.result().err).toMatch(TAG_RE);
    expect(b.result().err.endsWith('\n\nfor the new session\n')).toBe(true);
    expect(fs.existsSync(lockOf())).toBe(false);
  });

  test('a waiter of a Claude Code nested under the owner\'s stands down and leaves the owner alone', async () => {
    await listener.listen();
    h.marks.o.main = mark('ready');
    const a = underClaude();
    await until(() => listening() === 1 && lockClaude() === String(a.claude.pid));
    const first = lockPid();
    a.spawnNested();
    await until(() => a.nestedResult() !== null);
    expect(a.nestedResult()).toEqual({ code: 0, signal: null, err: '' });
    expect(lockPid()).toBe(first);
    expect(lockClaude()).toBe(String(a.claude.pid));
    expect(a.result()).toBe(null);
    expect(listening()).toBe(1);
    // Mail for the pane still wakes the outer Claude Code.
    expect((await h.hub.send(B, 'orders', 'for the outer session')).ok).toBe(true);
    await until(() => a.result() !== null);
    expect(a.result().code).toBe(2);
    expect(a.result().err.endsWith('\n\nfor the outer session\n')).toBe(true);
  });

  test('a waiter exiting while its successor sits between mkdir and its pid write leaves the successor\'s lock alone', async () => {
    await listener.listen();
    const a = underClaude();
    await until(() => listening() === 1 && lockClaude() === String(a.claude.pid));
    const first = lockPid();
    // The successor, under another Claude Code, pauses right after its mkdir.
    const b = underClaude({ env: env({ TMUXIFIER_MAIL_TEST_CLAIM_PAUSE: '1' }) });
    await until(() => fs.existsSync(lockOf()) && lockPid() === null);
    process.kill(Number(first), 'SIGTERM'); // the old owner exits through its cleanup now
    await until(() => !isAlive(first));
    expect(fs.existsSync(lockOf())).toBe(true);
    await until(() => lockPid() !== null && lockPid() !== first);
    expect(lockClaude()).toBe(String(b.claude.pid));
    await until(() => listening() === 1);
    expect(b.result()).toBe(null);
  });

  test('a successor whose new directory a dying predecessor\'s cleanup deletes reclaims it; one waiter remains and a wake reaches it', async () => {
    const hub = h.makeHub({ holdMs: 1000 });
    const short = createAgentMailListener({ hub, boxId: 'o', socketPath: sock });
    extra.push(short);
    await short.listen();
    h.marks.o.main = mark('ready');
    // A's cleanup pauses between its "the lock names me" check and its delete.
    const a = underClaude({ env: env({ TMUXIFIER_MAIL_TEST_CLEANUP_PAUSE: '2' }) });
    await until(() => lockPid() !== null && lockClaude() === String(a.claude.pid));
    const first = lockPid();
    process.kill(Number(first), 'SIGTERM'); // A's cleanup checks the lock, then pauses
    await sleep(300);
    expect(isAlive(first)).toBe(true);
    // B, under another Claude Code, takes the lock over while A is paused.
    const b = underClaude();
    await until(() => lockClaude() === String(b.claude.pid) && lockPid() !== first);
    const second = lockPid();
    // A's pause ends: it deletes B's directory and exits (its delete runs before its exit).
    await until(() => !isAlive(first), 4000);
    expect(isAlive(second)).toBe(true);
    // B claims it again at its next lock decision.
    await until(() => lockPid() === second && lockClaude() === String(b.claude.pid), 3000);
    await until(() => (hub.listening('o').main ?? 0) === 1);
    expect(b.result()).toBe(null);
    expect(a.result()).toEqual({ code: 143, signal: null, err: '' });
    await hub.send(B, 'orders', 'after the reclaim');
    await until(() => b.result() !== null);
    expect(b.result().code).toBe(2);
    expect(b.result().err.endsWith('\n\nafter the reclaim\n')).toBe(true);
  });

  test('an orphan whose request ends between a successor\'s rmdir and mkdir never claims; the successor holds the lock and gets the wake', async () => {
    await listener.listen();
    h.marks.o.main = mark('ready');
    // A backs off 3 s after a failed answer, so a lock it wrongly claimed would outlast B's pause.
    const a = underClaude({ env: env({ TMUXIFIER_MAIL_TEST_SLEEP: '3' }) });
    await until(() => listening() === 1 && lockClaude() === String(a.claude.pid));
    const first = lockPid();
    a.claude.kill('SIGKILL'); // A is an orphan now, still holding its request
    await a.claude.done;
    // B, under another Claude Code, finds A's Claude Code gone, clears the lock and pauses before its mkdir.
    const b = underClaude({ env: env({ TMUXIFIER_MAIL_TEST_CLEAR_PAUSE: '2' }) });
    await until(() => !fs.existsSync(lockOf()));
    // A's request ends now (204 from the closing listener): its lock decision finds no directory.
    await listener.close();
    await until(() => !isAlive(first));
    expect(fs.existsSync(lockOf())).toBe(false); // the orphan did not claim it
    const again = createAgentMailListener({ hub: h.hub, boxId: 'o', socketPath: sock });
    extra.push(again);
    await again.listen();
    await until(() => lockPid() !== null && lockClaude() === String(b.claude.pid), 4000);
    await until(() => listening() === 1);
    expect(b.result()).toBe(null);
    expect((await h.hub.send(B, 'orders', 'for the successor')).ok).toBe(true);
    await until(() => b.result() !== null);
    expect(b.result().code).toBe(2);
    expect(b.result().err.endsWith('\n\nfor the successor\n')).toBe(true);
  });

  test('a second waiter of the same Claude Code stands down and leaves the first one alone', async () => {
    await listener.listen();
    const a = underClaude();
    await until(() => listening() === 1 && lockClaude() !== null);
    const first = lockPid();
    a.spawnHook();
    await until(() => a.result(2) !== null);
    expect(a.result(2)).toEqual({ code: 0, signal: null, err: '' });
    expect(lockPid()).toBe(first);
    expect(a.result(1)).toBe(null);
    expect(listening()).toBe(1);
  });

  test('with no readable /proc the waiter has no Claude pid and behaves as before', async () => {
    const hub = h.makeHub({ holdMs: 300 });
    const short = createAgentMailListener({ hub, boxId: 'o', socketPath: sock });
    extra.push(short);
    await short.listen();
    const e = env({ TMUXIFIER_MAIL_TEST_NO_PROC: '1' });
    const a = underClaude({ env: e });
    await until(() => lockPid() !== null);
    expect(lockClaude()).toBe(null);
    const waiter = lockPid();
    a.claude.kill('SIGKILL');
    await a.claude.done;
    const turns = curlCalls().length;
    await until(() => curlCalls().length >= turns + 3); // turns go on: nothing tells it Claude Code is gone
    expect(isAlive(waiter)).toBe(true);
    expect(lockPid()).toBe(waiter);
    // A waiter under another Claude Code finds a live owner and stands down, as before.
    const b = underClaude({ env: e });
    await until(() => b.result() !== null);
    expect(b.result()).toEqual({ code: 0, signal: null, err: '' });
    expect(lockPid()).toBe(waiter);
  });
});

describe("tmx: only the pane's own Claude Code", () => {
  // A tmux that also answers `#{pane_pid}`: the pane's first process is this test process, so
  // a stand-in Claude Code started from here runs under the pane and one re-parented away
  // does not.
  beforeEach(() => {
    writeExe(path.join(bin, 'tmux'), [
      '#!/bin/sh',
      "[ \"$#\" = 5 ] && [ \"$1\" = display-message ] && [ \"$2\" = -p ] && [ \"$3\" = -t ] && [ \"$4\" = '%3' ] || exit 1",
      'case $5 in',
      "  '#{session_name}') printf '%s\\n' main ;;",
      `  '#{pane_pid}') printf '%s\\n' ${process.pid} ;;`,
      '  *) exit 1 ;;',
      'esac',
      '',
    ].join('\n'));
  });

  test('a waiter of a Claude Code re-parented away from the pane exits at once and leaves the owner alone', async () => {
    await listener.listen();
    h.marks.o.main = mark('ready');
    const a = underClaude();
    await until(() => listening() === 1 && lockClaude() === String(a.claude.pid));
    const first = lockPid();
    const b = underClaude({ away: true });
    await until(() => b.result() !== null);
    expect(b.result()).toEqual({ code: 0, signal: null, err: '' });
    expect(lockPid()).toBe(first);
    expect(lockClaude()).toBe(String(a.claude.pid));
    expect(a.result()).toBe(null);
    expect(listening()).toBe(1);
    // Mail for the pane still wakes its own Claude Code.
    expect((await h.hub.send(B, 'orders', 'for the pane')).ok).toBe(true);
    await until(() => a.result() !== null);
    expect(a.result().code).toBe(2);
    expect(a.result().err.endsWith('\n\nfor the pane\n')).toBe(true);
  });

  test('with no waiter in the pane such a waiter still claims nothing; the pane\'s own then does', async () => {
    await listener.listen();
    h.marks.o.main = mark('ready');
    const b = underClaude({ away: true });
    await until(() => b.result() !== null);
    expect(b.result()).toEqual({ code: 0, signal: null, err: '' });
    expect(fs.existsSync(lockOf())).toBe(false);
    expect(listening()).toBe(0);
    // Run from here, the script's Claude Code is this process, the pane's first: it claims.
    const w = start(['hook-wait']);
    await until(() => listening() === 1);
    expect(lockPid()).toBe(String(w.pid));
  });

  test('a Claude Code outside the pane\'s process tree that has a terminal of its own keeps its waiter (screen, dtach)', async () => {
    await listener.listen();
    h.marks.o.main = mark('ready');
    const b = underClaude({ away: true, term: true });
    await until(() => listening() === 1 && lockPid() !== null);
    expect(b.result()).toBe(null);
    expect((await h.hub.send(B, 'orders', 'for the multiplexed session')).ok).toBe(true);
    await until(() => b.result() !== null);
    expect(b.result().code).toBe(2);
    expect(b.result().err.endsWith('\n\nfor the multiplexed session\n')).toBe(true);
  });

  test('hook-ack under such a Claude Code confirms nothing; the pane\'s own then does', async () => {
    await listener.listen();
    h.marks.o.main = mark('ready');
    const w = start(['hook-wait']);
    await until(() => listening() === 1);
    const sent = await h.hub.send(B, 'orders', 'confirm me');
    const wake = (await w.done).stderr;
    const msg = () => h.store.thread(sent.threadId).messages[0];
    expect(msg().state).toBe('handed');
    const before = curlCalls().length;
    const b = underClaude({ away: true, hook: 'hook-ack', stdin: wakePayload(wake) });
    await until(() => b.result() !== null);
    expect(b.result()).toEqual({ code: 0, signal: null, err: '' });
    expect(curlCalls().length).toBe(before);
    expect(msg().state).toBe('handed');
    const own = underClaude({ hook: 'hook-ack', stdin: wakePayload(wake) });
    await until(() => own.result() !== null);
    expect(own.result()).toEqual({ code: 0, signal: null, err: '' });
    expect(msg().state).toBe('delivered');
  });
});

describe('tmx: hook-ack', () => {
  test('hook-ack confirms the tagged id from a real UserPromptSubmit payload and prints nothing', async () => {
    await listener.listen();
    h.marks.o.main = mark('ready');
    const w = start(['hook-wait']);
    await until(() => listening() === 1);
    const sent = await h.hub.send(B, 'orders', 'confirm me');
    const wake = (await w.done).stderr;
    const msg = () => h.store.thread(sent.threadId).messages[0];
    expect(msg().state).toBe('handed');
    const id = /^\[tmuxifier-mail (m-[a-z2-9]{8})\]/.exec(wake)[1];

    const before = curlCalls().length;
    const r = await run(['hook-ack'], { stdin: wakePayload(wake) });
    expect(r).toMatchObject({ code: 0, stdout: '', stderr: '' });
    expect(msg().state).toBe('delivered');
    const acks = curlCalls().slice(before);
    expect(acks).toHaveLength(1);
    expect(acks[0]).toContain(`m=${id}`);

    // The same tag twice is one request; a second confirmation (now a 404) is still silent.
    const twice = wakePayload(`${wake}\nquoted again: [tmuxifier-mail ${id}]`);
    const r2 = await run(['hook-ack'], { stdin: twice });
    expect(r2).toMatchObject({ code: 0, stdout: '', stderr: '' });
    expect(curlCalls().length - before).toBe(2);
  });

  test('hook-ack on an ordinary prompt makes no request and exits 0', async () => {
    await listener.listen();
    const line = fs.readFileSync(TRACE, 'utf8').split('\n').find((l) => l.includes('"hook_event_name":"UserPromptSubmit"'));
    for (const stdin of [line, '', '[tmuxifier-mail m-short]', 'mentions [tmuxifier-mail without an id']) {
      const r = await run(['hook-ack'], { stdin });
      expect(r).toMatchObject({ code: 0, stdout: '', stderr: '' });
    }
    expect(curlCalls()).toEqual([]);
  });

  test('hook-ack exits 0 with no output when the socket is unreachable', async () => {
    const wake = '[tmuxifier-mail m-abcdefgh] Message from the agent in billing/main, thread t-abcdefgh.';
    const r = await run(['hook-ack'], { stdin: wakePayload(wake), env: env({ TMUXIFIER_MAIL_SOCK: path.join(dir, 'nothing-here') }) });
    expect(r).toMatchObject({ code: 0, stdout: '', stderr: '' });
    expect(curlCalls()).toHaveLength(1);

    // No curl at all, and outside tmux: still silent and 0.
    const bare = path.join(dir, 'bare');
    fs.mkdirSync(bare);
    fs.copyFileSync(path.join(bin, 'tmux'), path.join(bare, 'tmux'));
    fs.chmodSync(path.join(bare, 'tmux'), 0o755);
    for (const tool of ['cat', 'grep', 'sed', 'sort', 'sleep', 'mkdir', 'rm', 'rmdir']) {
      fs.symlinkSync(which(tool), path.join(bare, tool));
    }
    const r2 = await run(['hook-ack'], { stdin: wakePayload(wake), env: env({ PATH: bare }) });
    expect(r2).toMatchObject({ code: 0, stdout: '', stderr: '' });
    const r3 = await run(['hook-ack'], { stdin: wakePayload(wake), env: env({ TMUX: undefined, TMUX_PANE: undefined }) });
    expect(r3).toMatchObject({ code: 0, stdout: '', stderr: '' });
    expect(curlCalls()).toHaveLength(1);

    // A curl that talks on both streams and fails: none of it gets through.
    const noisy = path.join(dir, 'noisy');
    fs.mkdirSync(noisy);
    writeExe(path.join(noisy, 'curl'), "#!/bin/sh\necho 'curl: (7) out' ; echo 'curl: (7) err' >&2\nexit 7\n");
    const r4 = await run(['hook-ack'], { stdin: wakePayload(wake), env: env({ PATH: `${noisy}:${bin}:/usr/bin:/bin` }) });
    expect(r4).toMatchObject({ code: 0, stdout: '', stderr: '' });
  });
});

// A note from Tmuxifier (worker status notes spec 7.2, 11a): a status entry the hub adds to a thread
// when the agent that took a message ends its turn without replying, delivered to the thread's
// STARTER only. The starter here is orders/main (the script's own identity), the receiver
// billing/main; the hub judges the receiver exactly as it does in production (a delivered, unanswered
// message whose receiver reads `ready` for 60 s on a newer read of its box), driven by the harness's
// clock, marks and `h.look`. Each test asserts the whole text the hub words (agentMailText.js), as the
// real script printed it.
describe('tmx: a note from Tmuxifier', () => {
  const WHO = 'billing/main';
  const SILENCE = 60_000;
  let ac;
  beforeEach(() => { ac = new AbortController(); });
  afterEach(() => { ac.abort(); });

  const notes = (id) => h.store.thread(id).messages.filter((m) => m.kind === 'note');
  const turnEnded = (id) => ({ note: 'turn-ended', who: WHO, threadId: id, delivered: true, worker: false });

  // `tmx send` as orders/main to billing; billing/main's waiter takes the message and acks it, and
  // billing/main then works on it. The thread's one message is `delivered`, and nobody has answered.
  async function deliveredTask() {
    await listener.listen();
    h.marks.b.main = mark('ready');
    const sent = await run(['send', 'billing', 'check the invoice totals']);
    expect(sent.code, sent.stderr).toBe(0);
    const id = threadOf(sent.stdout);
    const got = await h.hub.waitMail(B, '%1', ac.signal);
    expect(await h.hub.ack(B, got.messageId)).toBe(true);
    expect(h.store.thread(id).messages[0].state).toBe('delivered');
    h.marks.b.main = mark('working');
    return id;
  }

  // billing/main ends its turn without replying: it reads ready on one read, and still does 60 s
  // later on a newer one.
  function silentTurnEnd() {
    h.marks.b.main = mark('ready');
    h.look('b');
    h.clock += SILENCE;
    h.look('b');
  }

  test('tmx wait started before the note ends with the note, as it does for a reply', async () => {
    const id = await deliveredTask();
    const before = curlCalls().length;
    const w = start(['wait', id]);
    await until(() => curlCalls().length > before);
    await sleep(150); // the request is held by the hub
    silentTurnEnd();
    const r = await w.done;
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(`${noteText(turnEnded(id))}\n`);
    expect(r.stderr).toBe('');
    expect(notes(id).map((n) => n.state)).toEqual(['delivered']);
    // Taken: a later wait does not print it again.
    const again = await run(['wait', id, '-t', '1']);
    expect(again.code).toBe(0);
    expect(again.stdout).not.toContain('Note from Tmuxifier');
    expect(again.stdout).toMatch(new RegExp(`^thread ${id}: .+\\n$`));
  });

  test('tmx wait started while a note is queued takes it at once', async () => {
    const id = await deliveredTask();
    silentTurnEnd();
    expect(notes(id).map((n) => n.state)).toEqual(['queued']);
    const r = await run(['wait', id]);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(`${noteText(turnEnded(id))}\n`);
    expect(r.stderr).toBe('');
    expect(r.ms).toBeLessThan(5000); // not the hold, which is 60 s on this bench
    expect(notes(id).map((n) => n.state)).toEqual(['delivered']);
  });

  test('tmx inbox prints the note in its own words, once', async () => {
    const id = await deliveredTask();
    silentTurnEnd();
    const r = await run(['inbox']);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(`${noteText(turnEnded(id))}\n`);
    expect(r.stderr).toBe('');
    expect(notes(id).map((n) => n.state)).toEqual(['delivered']);
    expect((await run(['inbox'])).stdout).toBe('inbox empty\n');
  });

  test('tmx read shows the note from Tmuxifier line under its own heading and marks it delivered', async () => {
    const id = await deliveredTask();
    silentTurnEnd();
    const [n] = notes(id);
    const r = await run(['read', id]);
    expect(r.code).toBe(0);
    expect(r.stderr).toBe('');
    expect(r.stdout).toContain(`thread ${id} between orders/main and billing/main\n`);
    // The task is the starter's own, the note is not billing/main's: its own heading and one line.
    // The read marks what it shows delivered before it renders, so the heading already says so.
    expect(r.stdout).toContain('from orders/main, ');
    expect(r.stdout).toContain('check the invoice totals');
    expect(r.stdout).toContain(`\n--- ${n.id} note from Tmuxifier, ${new Date(n.at).toISOString().replace(/\.\d{3}Z$/, 'Z')}, delivered\n${noteLine('turn-ended', WHO)}`);
    expect(r.stdout).not.toContain('from billing/main, ');
    expect(notes(id).map((x) => x.state)).toEqual(['delivered']);
  });

  test('hook-wait prints the note as a tagged wake on stderr and exits 2; hook-ack of its id makes the note delivered', async () => {
    const id = await deliveredTask();
    h.marks.o.main = mark('ready');
    const w = start(['hook-wait']);
    await until(() => listening() === 1);
    silentTurnEnd();
    const r = await w.done;
    const [n] = notes(id);
    expect(r.code).toBe(2);
    expect(r.stdout).toBe('');
    expect(r.stderr).toBe(`${noteWake({ messageId: n.id, ...turnEnded(id) })}\n`);
    expect(r.stderr).toMatch(TAG_RE);
    expect(n).toMatchObject({ kind: 'note', note: 'turn-ended', from: 'peer', body: '' });
    expect(n.state).toBe('handed');

    const before = curlCalls().length;
    const a = await run(['hook-ack'], { stdin: wakePayload(r.stderr) });
    expect(a).toMatchObject({ code: 0, stdout: '', stderr: '' });
    const acks = curlCalls().slice(before);
    expect(acks).toHaveLength(1);
    expect(acks[0]).toContain(`m=${n.id}`);
    expect(notes(id).map((x) => x.state)).toEqual(['delivered']);
    // Nothing is left to take.
    expect((await run(['inbox'])).stdout).toBe('inbox empty\n');
  });

  test('the other side never sees the note: the peer\'s tmx read has no note line and its tmx inbox does not list it', async () => {
    const id = await deliveredTask();
    silentTurnEnd();
    const [n] = notes(id);
    expect(n.state).toBe('queued');
    // The same hub, on billing's own box socket: the script speaks as billing/main there.
    const peerSock = path.join(dir, 'sb', 'sock');
    const peerListener = createAgentMailListener({ hub: h.hub, boxId: 'b', socketPath: peerSock });
    extra.push(peerListener);
    await peerListener.listen();
    const peerEnv = () => env({ TMUXIFIER_MAIL_SOCK: peerSock });
    // billing/main has mail of its own waiting, from another thread of orders/main's: the inbox
    // lists that and nothing of the note.
    const second = await run(['send', 'billing', 'and the tax lines too']);
    expect(second.code, second.stderr).toBe(0);

    const read = await run(['read', id], { env: peerEnv() });
    expect(read.code).toBe(0);
    expect(read.stdout).toContain(`thread ${id} between orders/main and billing/main\n`);
    expect(read.stdout).toContain('from orders/main, ');
    expect(read.stdout).toContain('check the invoice totals');
    expect(read.stdout).not.toContain('note from Tmuxifier');
    expect(read.stdout).not.toContain('Note from Tmuxifier');
    expect(read.stdout).not.toContain(n.id);
    expect(read.stdout).not.toContain(noteLine('turn-ended', WHO));

    const inbox = await run(['inbox'], { env: peerEnv() });
    expect(inbox.code).toBe(0);
    expect(inbox.stdout).toContain('and the tax lines too');
    expect(inbox.stdout).not.toContain('Note from Tmuxifier');
    expect(inbox.stdout).not.toContain(noteText(turnEnded(id)));
    expect(inbox.stdout).not.toContain(n.id);
    // Neither command touched the note: it is still the starter's, still queued.
    expect(notes(id).map((x) => x.state)).toEqual(['queued']);
    expect((await run(['inbox'])).stdout).toBe(`${noteText(turnEnded(id))}\n`);
  });
});
