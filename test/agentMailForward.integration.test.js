import { test, expect, afterEach } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setupLocalBox } from './helpers/localBox.js';
import { createMailHarness, mark } from './helpers/agentMailHarness.js';
import { sshRun, sshRunStdin } from '../src/server/sshRun.js';
import { buildProbeArgv, buildControlCheckArgv, shSingleQuote } from '../src/server/sshCommand.js';
import { createStatusChecker } from '../src/server/status.js';
import { createAgentMailForward } from '../src/server/agentMailForward.js';

// The forward against a real sshd, a real ControlMaster and the box's real login shell, and the
// whole feature end to end through it: tmx on the box -> ~/.tmuxifier-mail/sock -> the master's
// -R forward -> the per-box listener -> the hub, and back to a box-side hook-wait.
//
// tmx finds its session with `tmux display-message -t "$TMUX_PANE"`, so a user command runs over
// ssh with TMUX and TMUX_PANE set to a real pane of the fixture's own tmux server (TMUX_TMPDIR
// is private to the fixture), not typed into a pane with send-keys: that gives each run its own
// exit code, stdout and stderr, exactly, with no prompt or rc file in the loop, while the
// session lookup is still tmux's own answer for a real pane.
//
// The two hooks (hook-wait, hook-ack) cannot run that way: a process outside the pane that only
// carries its TMUX_PANE is exactly what they refuse to act for (a `claude -p` left in the
// background). They run where Claude Code runs them, inside the session, as the one command of
// a new pane of it (`inPane`), with their output and exit code in files of the fixture home.

const ASSET = fileURLToPath(new URL('../src/server/assets/tmuxifier-mail.sh', import.meta.url));

let teardown;
afterEach(async () => { if (teardown) await teardown(); teardown = null; });

const until = async (fn, ms) => {
  const end = Date.now() + ms;
  for (;;) {
    if (await fn()) return true;
    if (Date.now() > end) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
};

// `second`: a second box record for the SAME machine under another ssh name (as the e2e setup's
// aliases are), with both switches on: same HostName, port and user, so one ControlMaster.
// `other`: an ssh name, OTHER_HOST, that reaches the same sshd over a connection of its own: a
// different HostName (`localhost`, IPv4 only, for the fixture's 127.0.0.1), so a different
// ControlPath (%C) and a second ControlMaster. It stands for the machine a box is re-addressed to.
// `fileMax`: the hub's per-file limit (the mail harness's own is 1 MiB), with a files object made
// for it; the listener's is the forward option `maxFileBytes`.
const OTHER_HOST = 'tmuxifierlocal-other';
async function harness(forwardOptions = {}, { second = false, other = false, fileMax = null } = {}) {
  const lb = await setupLocalBox();
  const hostOpts = fs.readFileSync(lb.sshConfigFile, 'utf8').split('\n').filter((l) => l.trim() && !l.startsWith('Host '));
  if (second) fs.appendFileSync(lb.sshConfigFile, `\nHost tmuxifierlocal-b\n${hostOpts.join('\n')}\n`);
  if (other) {
    const opts = hostOpts.map((l) => (/^\s*HostName\s/.test(l) ? '  HostName localhost\n  AddressFamily inet' : l));
    fs.appendFileSync(lb.sshConfigFile, `\nHost ${OTHER_HOST}\n${opts.join('\n')}\n`);
  }
  const controlDir = path.join(lb.tmp, 'cm');
  fs.mkdirSync(controlDir, { mode: 0o700 });
  const sshOpts = { sshConfigFile: lb.sshConfigFile, controlDir, controlPersist: 60 };
  const run = (argv, o = {}) => sshRun(argv, { env: lb.env, ...o });
  const remote = (cmd, timeout = 10000) => run(buildProbeArgv(lb.box, cmd, sshOpts), { timeout });
  const dataDir = fs.mkdtempSync('/tmp/tmx-m-');
  const box = { id: 'b1', label: 'local', host: lb.box.host, sessionName: 'a' };
  const box2 = second ? { id: 'b2', label: 'local-again', host: 'tmuxifierlocal-b', sessionName: 'a' } : null;
  const allBoxes = second ? [box, box2] : [box];

  // tmx installed where setup puts it, and real tmux sessions a and b on the fixture's server.
  const mailDir = path.join(lb.home, '.tmuxifier-mail');
  fs.mkdirSync(mailDir, { recursive: true, mode: 0o700 });
  fs.copyFileSync(ASSET, path.join(mailDir, 'tmx'));
  fs.chmodSync(path.join(mailDir, 'tmx'), 0o755);
  const panes = {};
  let tmuxEnv = null;
  for (const s of ['a', 'b']) {
    expect((await remote(`tmux new-session -d -s ${s}`)).code).toBe(0);
    const out = (await remote(`tmux display-message -p -t '=${s}:' '#{pane_id} #{socket_path},#{pid},0'`)).stdout.trim();
    const [pane, env] = out.split(' ');
    expect(pane).toMatch(/^%\d+$/);
    expect(env).toMatch(/^\/[A-Za-z0-9_./-]+,\d+,0$/);
    panes[s] = pane;
    tmuxEnv = env;
  }

  // The backend's view of the box: reachable while a real status probe over the master answers,
  // and then sessions a and b each run an idle agent in every pane of theirs (the harness's
  // session shorthand, so a hook-wait's own pane is one of them). Agent state is per pane, and
  // the hub hands mail only to a waiter whose own pane reads ready: the probe itself could not
  // say so here, because the panes this fixture makes run a shell or `sh`, which the marker
  // parser never takes for an agent's pane.
  const h = await createMailHarness(
    {},
    { boxes: allBoxes, policies: second ? { b1: { send: true, receive: true }, b2: { send: true, receive: true } } : { b1: { send: true, receive: true } } },
  );
  if (fileMax !== null) {
    h.maxFile = fileMax;
    h.files = h.makeFiles();
    await h.files.init();
    h.hub = h.makeHub();
  }
  const ids = second ? ['b1', 'b2'] : ['b1'];
  for (const id of ids) delete h.marks[id];
  const checker = createStatusChecker({ run: (argv) => run(argv), ...sshOpts });
  const refreshMarks = async () => {
    const r = await checker.checkAgents(box);
    for (const id of ids) {
      if (r) h.marks[id] = { a: mark('ready'), b: mark('ready') };
      else delete h.marks[id];
    }
    h.hub.boxChanged('b1');
    return r;
  };
  expect((await refreshMarks())?.sessions.map((x) => x.name).sort()).toEqual(['a', 'b']);

  const makeForward = (hub = h.hub) => createAgentMailForward({
    run, policyStore: h.policyStore, hub, dataDir, sshOpts, retryBaseMs: 100, retryCapMs: 1000, ...forwardOptions,
  });
  const forwards = [makeForward()];
  const fwd = forwards[0];
  const snapshot = { b1: { reachable: true }, b2: { reachable: true } };
  const sync = (f = fwd) => f.sync(allBoxes, snapshot);

  // A hook, as the one command of a new pane of session `s`: the pane's first process is
  // `sh <home>/run-<n>.sh` (a name that says nothing of the hook, as Claude Code's command line
  // does not) and tmx is its child. Resolves like `run` once the script has written its code.
  let runs = 0;
  const inPane = async (s, args, { timeout = 30000, input = '' } = {}) => {
    const base = path.join(lb.home, `run-${runs += 1}`);
    fs.writeFileSync(`${base}.in`, input);
    fs.writeFileSync(`${base}.sh`, [
      `TMUXIFIER_MAIL_TEST_SLEEP=0.2 TMUXIFIER_MAIL_TEST_MAX_TIME=5 sh "$HOME/.tmuxifier-mail/tmx" ${args.map(shSingleQuote).join(' ')} > '${base}.out' 2> '${base}.err' < '${base}.in'`,
      `echo $? > '${base}.code.tmp'`,
      `mv '${base}.code.tmp' '${base}.code'`,
      '',
    ].join('\n'));
    const made = await remote(`tmux split-window -d -t ${shSingleQuote(panes[s])} ${shSingleQuote(`sh ${base}.sh`)}`);
    if (made.code !== 0) throw new Error(`could not start a pane in session ${s}`);
    if (!(await until(() => fs.existsSync(`${base}.code`), timeout))) throw new Error(`tmx ${args[0]} in session ${s} did not finish in ${timeout} ms`);
    return { code: Number(fs.readFileSync(`${base}.code`, 'utf8')), stdout: fs.readFileSync(`${base}.out`, 'utf8'), stderr: fs.readFileSync(`${base}.err`, 'utf8') };
  };

  // tmx on the box, inside session `s`. Short sleeps and curl times keep the retries quick;
  // `maxTime: null` leaves curl's times as tmx sets them (300 s for an upload or a fetch).
  const tmx = (s, args, { timeout = 30000, input, maxTime = 5 } = {}) => {
    if (args[0] === 'hook-wait' || args[0] === 'hook-ack') return inPane(s, args, { timeout, input });
    const cmd = `TMUX=${shSingleQuote(tmuxEnv)} TMUX_PANE=${shSingleQuote(panes[s])} TMUXIFIER_MAIL_TEST_SLEEP=0.2 `
      + `${maxTime === null ? '' : `TMUXIFIER_MAIL_TEST_MAX_TIME=${maxTime} `}`
      + `sh "$HOME/.tmuxifier-mail/tmx" ${args.map(shSingleQuote).join(' ')}`;
    const argv = buildProbeArgv(lb.box, cmd, sshOpts);
    return input === undefined ? run(argv, { timeout }) : sshRunStdin(argv, input, { env: lb.env, timeout });
  };
  const masterPid = async (b = lb.box) => /pid=(\d+)/.exec((await run(buildControlCheckArgv(b, sshOpts), { timeout: 6000 })).stderr)?.[1] ?? null;
  const boxSock = path.join(mailDir, 'sock');

  teardown = async () => {
    for (const f of forwards) await f.stopAll();
    try { await remote('tmux kill-server', 5000); } catch { /* none */ }
    for (const name of other ? [lb.box.host, OTHER_HOST] : [lb.box.host]) {
      try { await run(['-F', lb.sshConfigFile, '-o', `ControlPath=${path.join(controlDir, '%C')}`, '-O', 'exit', name]); } catch { /* no master */ }
    }
    await lb.cleanup();
    await h.cleanup();
    fs.rmSync(dataDir, { recursive: true, force: true });
  };
  return { lb, h, box, box2, snapshot, fwd, forwards, makeForward, sync, tmx, remote, refreshMarks, masterPid, boxSock, dataDir };
}

test('forward comes up on a live master and a box-side tmx send reaches the hub', async () => {
  const { h, fwd, sync, tmx, boxSock } = await harness();
  await sync();
  expect(fwd.status('b1')).toEqual({ state: 'up', installed: true, listening: 0 });
  expect(fs.lstatSync(boxSock).isSocket()).toBe(true);
  expect(fs.statSync(path.dirname(boxSock)).mode & 0o777).toBe(0o700);

  const sent = await tmx('a', ['send', './b', 'please check the orders table']);
  expect(sent.stderr).toBe('');
  expect(sent.code).toBe(0);
  const id = /Thread (t-[a-z2-9]{8})\./.exec(sent.stdout)?.[1];
  expect(id).toBeTruthy();
  // The listener named the box; the session is tmux's answer for the pane tmx ran in.
  const t = h.store.thread(id);
  expect(t.starter).toEqual({ boxId: 'b1', session: 'a' });
  expect(t.peer).toEqual({ boxId: 'b1', session: 'b' });
  expect(t.messages.map((m) => m.body)).toEqual(['please check the orders table']);
}, 60000);

test('end to end: a box-side hook-wait for session b exits 2 with the tagged text after a send from session a', async () => {
  const { h, fwd, sync, tmx } = await harness();
  await sync();
  const waiting = tmx('b', ['hook-wait'], { timeout: 45000 });
  waiting.catch(() => {}); // awaited below; a failed assertion before that must not leave it unhandled
  // The waiter's held request came through the forward: the backend sees b listening.
  expect(await until(() => fwd.status('b1').listening === 1, 10000)).toBe(true);

  const sent = await tmx('a', ['send', './b', 'run the nightly report']);
  expect(sent.code).toBe(0);
  const woke = await waiting;
  expect(woke.code).toBe(2);
  expect(woke.stdout).toBe('');
  const tag = /^\[tmuxifier-mail (m-[a-z2-9]{8})\]/.exec(woke.stderr);
  expect(tag).toBeTruthy();
  expect(woke.stderr).toContain('run the nightly report');
  const id = /Thread (t-[a-z2-9]{8})\./.exec(sent.stdout)[1];
  expect(h.store.thread(id).messages[0]).toMatchObject({ id: tag[1], state: 'handed' });

  // The prompt hook on b confirms it, through the same socket, and prints nothing.
  const acked = await tmx('b', ['hook-ack'], { input: JSON.stringify({ prompt: woke.stderr }) });
  expect(acked).toMatchObject({ code: 0, stdout: '', stderr: '' });
  expect(h.store.thread(id).messages[0].state).toBe('delivered');
}, 90000);

test('master killed and replaced: the stale socket file is removed and the forward returns', async () => {
  const { fwd, sync, tmx, refreshMarks, masterPid, boxSock } = await harness();
  await sync();
  const pid = await masterPid();
  expect(pid).toMatch(/^\d+$/);
  const before = fs.lstatSync(boxSock).ino;

  process.kill(Number(pid), 'SIGKILL');
  expect(await until(async () => (await masterPid()) === null, 5000)).toBe(true);
  // The file stays behind on the box and leads nowhere.
  expect(fs.lstatSync(boxSock).isSocket()).toBe(true);
  const dead = await tmx('a', ['who']);
  expect(dead.code).toBe(3);

  // The next sweep's probe brings up a new master; the next sync finds its new pid.
  expect(await refreshMarks()).toBeTruthy();
  const pid2 = await masterPid();
  expect(pid2).toMatch(/^\d+$/);
  expect(pid2).not.toBe(pid);
  await sync();
  expect(fwd.status('b1').state).toBe('up');
  expect(fs.lstatSync(boxSock).ino).not.toBe(before);
  const who = await tmx('a', ['who']);
  expect(who.code).toBe(0);
  expect(who.stdout).toMatch(/\bb\b/);
}, 90000);

test('socket file deleted under a live master: the recheck repairs it', async () => {
  const { fwd, sync, tmx, masterPid, boxSock } = await harness({ recheckMs: 0 });
  await sync();
  const pid = await masterPid();
  fs.unlinkSync(boxSock);
  expect((await tmx('a', ['who'])).code).toBe(3);

  await sync();
  expect(await masterPid()).toBe(pid); // same master, repaired in place
  expect(fwd.status('b1').state).toBe('up');
  expect(fs.lstatSync(boxSock).isSocket()).toBe(true);
  expect((await tmx('a', ['who'])).code).toBe(0);
}, 90000);

test('the recheck reads whether tmx is on the box, under the box\'s real login shell', async () => {
  const { lb, fwd, sync } = await harness({ recheckMs: 0 });
  const tmxFile = path.join(lb.home, '.tmuxifier-mail', 'tmx');
  await sync();
  expect(fwd.status('b1')).toEqual({ state: 'up', installed: true, listening: 0 });
  const saved = fs.readFileSync(tmxFile);
  fs.unlinkSync(tmxFile);
  await sync();
  expect(fwd.status('b1')).toEqual({ state: 'up', installed: false, listening: 0 });
  // Setup puts it back: the next recheck sees it, with no new master and no restart.
  fs.writeFileSync(tmxFile, saved, { mode: 0o755 });
  await sync();
  expect(fwd.status('b1')).toEqual({ state: 'up', installed: true, listening: 0 });
  // What setup's own success does at once.
  fs.unlinkSync(tmxFile);
  await sync();
  expect(fwd.status('b1').installed).toBe(false);
  fwd.markInstalled('b1');
  expect(fwd.status('b1').installed).toBe(true);
}, 60000);

test('listener closed and reopened (a Tmuxifier restart): a waiting hook-wait still receives queued mail', async () => {
  const { h, fwd, forwards, makeForward, sync, tmx, masterPid } = await harness();
  await sync();
  const pid = await masterPid();
  const waiting = tmx('b', ['hook-wait'], { timeout: 60000 });
  waiting.catch(() => {}); // awaited below; a failed assertion before that must not leave it unhandled
  expect(await until(() => fwd.status('b1').listening === 1, 10000)).toBe(true);

  // The backend stops: its listener goes, the forward and the master stay.
  await fwd.stopAll();
  // While it is down, mail for b is queued by the next process's hub.
  const hub2 = h.makeHub();
  const sent = await hub2.send({ boxId: 'b1', session: 'a' }, './b', 'sent while you were away');
  expect(sent.ok).toBe(true);
  await new Promise((r) => setTimeout(r, 1000)); // the waiter keeps retrying meanwhile

  // The next process: a new hub, a new listener on the same path, and its first sync, over the
  // master the previous process made the forward on.
  const fwd2 = makeForward(hub2);
  forwards.push(fwd2);
  await sync(fwd2);
  expect(fwd2.status('b1').state).toBe('up');
  expect(await masterPid()).toBe(pid);
  const woke = await waiting;
  expect(woke.code).toBe(2);
  expect(woke.stderr).toMatch(/^\[tmuxifier-mail m-[a-z2-9]{8}\]/);
  expect(woke.stderr).toContain('sent while you were away');
}, 90000);

test('switches off: the socket file is gone from the box', async () => {
  const { h, fwd, sync, tmx, boxSock, dataDir } = await harness();
  await sync();
  expect(fs.existsSync(boxSock)).toBe(true);
  expect(fs.readdirSync(path.join(dataDir, 'mail'))).toHaveLength(1);

  await h.setPolicy('b1', { send: false, receive: false });
  await sync();
  expect(fwd.status('b1')).toEqual({ state: 'off', installed: null, listening: 0 });
  expect(fs.existsSync(boxSock)).toBe(false);
  expect(fs.readdirSync(path.join(dataDir, 'mail'))).toEqual([]);
  expect((await tmx('a', ['who'])).code).toBe(3);
}, 60000);

test('two box records for one machine (two ssh names, one master): the first holds the socket, the second is refused naming it', async () => {
  const { h, fwd, sync, tmx, masterPid, boxSock, dataDir } = await harness({}, { second: true });
  await sync();
  expect(fwd.status('b1')).toEqual({ state: 'up', installed: true, listening: 0 });
  expect(fwd.status('b2')).toEqual({ state: 'error', error: 'shares a connection with local', installed: null, listening: 0 });
  // Really one master for both names (the premise), and only the holder has a listener.
  const pid = await masterPid();
  expect(pid).toMatch(/^\d+$/);
  expect(fs.readdirSync(path.join(dataDir, 'mail'))).toHaveLength(1);

  // A box-side request through the socket is the first box's: a thread started by tmx is b1's.
  const send = async (text) => {
    const sent = await tmx('a', ['send', './b', text]);
    expect(sent.stderr).toBe('');
    expect(sent.code).toBe(0);
    return h.store.thread(/Thread (t-[a-z2-9]{8})\./.exec(sent.stdout)[1]);
  };
  expect((await send('first')).starter).toEqual({ boxId: 'b1', session: 'a' });

  // Three more syncs: still the first box's, still working, the second still refused.
  for (let i = 0; i < 3; i++) await sync();
  expect(fwd.status('b1').state).toBe('up');
  expect(fwd.status('b2')).toMatchObject({ state: 'error', error: 'shares a connection with local' });
  expect(fs.lstatSync(boxSock).isSocket()).toBe(true);
  expect((await send('still there')).starter).toEqual({ boxId: 'b1', session: 'a' });
}, 90000);

test('a restart with the list reordered over the live master: the new first box holds, cancels the old holder\'s stale entry, and its socket works', async () => {
  const { h, box, box2, snapshot, fwd, forwards, makeForward, tmx, masterPid } = await harness({}, { second: true });
  // The previous process: the second record held the master.
  await fwd.sync([box2, box], snapshot);
  expect(fwd.status('b2').state).toBe('up');
  expect(fwd.status('b1')).toMatchObject({ state: 'error', error: 'shares a connection with local-again' });
  const pid = await masterPid();
  await fwd.stopAll(); // a restart: listeners closed, the master and its forward entry live on
  // In the new process the list order is the other way round, so b1 is the first enabled box.

  const fwd2 = makeForward();
  forwards.push(fwd2);
  await fwd2.sync([box, box2], snapshot);
  expect(await masterPid()).toBe(pid);
  expect(fwd2.status('b1')).toEqual({ state: 'up', installed: true, listening: 0 });
  expect(fwd2.status('b2')).toMatchObject({ state: 'error', error: 'shares a connection with local' });
  const sent = await tmx('a', ['send', './b', 'after the restart']);
  expect(sent.code).toBe(0);
  expect(h.store.thread(/Thread (t-[a-z2-9]{8})\./.exec(sent.stdout)[1]).starter).toEqual({ boxId: 'b1', session: 'a' });
}, 90000);

test('two box records for one machine through a master kill and a keeper restart: the first record holds throughout', async () => {
  const { h, fwd, sync, tmx, masterPid, refreshMarks, forwards, makeForward } = await harness({}, { second: true });
  const starterOf = async (text) => {
    const sent = await tmx('a', ['send', './b', text]);
    expect(sent.stderr).toBe('');
    expect(sent.code).toBe(0);
    return h.store.thread(/Thread (t-[a-z2-9]{8})\./.exec(sent.stdout)[1]).starter;
  };
  const holds = (f) => {
    expect(f.status('b1').state).toBe('up');
    expect(f.status('b2')).toMatchObject({ state: 'error', error: 'shares a connection with local' });
  };
  await sync();
  holds(fwd);
  expect(await starterOf('before')).toEqual({ boxId: 'b1', session: 'a' });

  // The master is killed; the next sweep's probe brings up a new one, and the next sync finds it.
  const pid = await masterPid();
  process.kill(Number(pid), 'SIGKILL');
  expect(await until(async () => (await masterPid()) === null, 5000)).toBe(true);
  await sync(); // the master is gone: the holder's ensure brings one up; b2 still runs nothing
  holds(fwd);
  expect(await refreshMarks()).toBeTruthy();
  const pid2 = await masterPid();
  expect(pid2).toMatch(/^\d+$/);
  expect(pid2).not.toBe(pid);
  await sync();
  holds(fwd);
  expect(await starterOf('after the master kill')).toEqual({ boxId: 'b1', session: 'a' });

  // A keeper restart over that live master, same list.
  await fwd.stopAll();
  const fwd2 = makeForward();
  forwards.push(fwd2);
  await sync(fwd2);
  expect(await masterPid()).toBe(pid2);
  holds(fwd2);
  expect(await starterOf('after the restart')).toEqual({ boxId: 'b1', session: 'a' });
}, 120000);

test('a re-addressed box: a request held through the old connection ends at the next sync and gets no mail; the new connection is the box', async () => {
  const { h, box, snapshot, fwd, tmx, remote, masterPid, dataDir } = await harness({}, { other: true });
  await fwd.sync([box], snapshot);
  expect(fwd.status('b1')).toEqual({ state: 'up', installed: true, listening: 0 });
  const [oldSock] = fs.readdirSync(path.join(dataDir, 'mail'));
  const oldPid = await masterPid();
  expect(oldPid).toMatch(/^\d+$/);

  // A waiter of session b on the box, connected through the OLD connection's forward. A bare
  // curl, not tmx hook-wait, so this one connection is what is observed: hook-wait would ask
  // again on a 204, through whatever forward is on the box by then.
  const held = remote(
    'curl -s -m 40 -G --unix-socket "$HOME/.tmuxifier-mail/sock" --data-urlencode session=b '
      + "--data-urlencode 'pane=%1' -w '\\n%{http_code}' http://mail/v1/wait",
    60000,
  );
  expect(await until(() => fwd.status('b1').listening === 1, 10000)).toBe(true);

  // The operator re-addresses the record: the same box id now names another ssh connection.
  const moved = { ...box, host: OTHER_HOST };
  await fwd.sync([moved], snapshot);
  expect(fwd.status('b1')).toEqual({ state: 'up', installed: true, listening: 0 });
  const newPid = await masterPid(moved);
  expect(newPid).toMatch(/^\d+$/);
  expect(newPid).not.toBe(oldPid);
  expect(await masterPid()).toBe(oldPid); // the old master lives on; only its forward is gone

  // The old connection was closed: answered idle (204) or cut (curl reports 000), with no text.
  const ended = await held;
  expect(ended.stdout).toMatch(/^\n(204|000)$/);
  expect(h.hub.listening('b1')).toEqual({});

  // Mail for that session now waits for a listener of the box as it is addressed now.
  const sent = await h.hub.send({ boxId: 'b1', session: 'a' }, './b', 'for the box, not for whoever held the old connection');
  expect(sent.ok, sent.text).toBe(true);
  expect(sent.text).toMatch(/queued: local\/b is not listening$/);
  expect(h.store.thread(sent.threadId).messages.map((m) => m.state)).toEqual(['queued']);

  // The listener moved to a new path (named from the new connection fields); nothing is bound at
  // the old one, so an entry a master might still hold for it would lead nowhere.
  const socks = fs.readdirSync(path.join(dataDir, 'mail'));
  expect(socks).toHaveLength(1);
  expect(socks[0]).not.toBe(oldSock);
  // And the box, reached over its new connection, is the box: tmx on it answers as b1.
  const who = await tmx('a', ['who']);
  expect(who.stderr).toBe('');
  expect(who.code).toBe(0);
  const viaNew = await tmx('a', ['send', './b', 'through the new connection']);
  expect(viaNew.code).toBe(0);
  expect(h.store.thread(/Thread (t-[a-z2-9]{8})\./.exec(viaNew.stdout)[1]).starter).toEqual({ boxId: 'b1', session: 'a' });
}, 120000);

// Attached files through the forward (attachments design 9, M4 and M6; the facts file records the
// runs). The bench has one machine, and only one box record of it can hold the box-side socket at
// a time (see `second` and `other` above), so the receiving side is the other session of the same
// box: two sessions of one box may message each other.
const MiB = 1024 * 1024;
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// The box's curl, as tmx finds it on PATH (the fixture's bin comes first, for ssh commands and
// for the panes of the fixture's tmux alike): a wrapper that runs the real curl and, for an upload
// (`.../v1/files`) or a wait (`.../v1/wait`), logs `start <path>` before it and `exit <path>
// <status>` after it. So a retried upload, a send error, or a wait that ended and was asked again
// shows in the log. Returns a reader of the log's lines.
function logBoxCurl(lb) {
  const realCurl = ['/usr/local/bin', '/usr/bin', '/bin'].map((d) => path.join(d, 'curl')).find((p) => fs.existsSync(p));
  expect(realCurl, 'no curl on the box\'s PATH').toBeTruthy();
  const log = path.join(lb.home, 'curl.log');
  fs.writeFileSync(path.join(lb.home, 'bin', 'curl'), [
    '#!/bin/sh',
    'for last do :; done',
    'case $last in */v1/files) p=/v1/files ;; */v1/wait) p=/v1/wait ;; *) p= ;; esac',
    `[ -z "$p" ] || echo "start $p" >> ${shSingleQuote(log)}`,
    `${shSingleQuote(realCurl)} "$@"`,
    'rc=$?',
    `[ -z "$p" ] || echo "exit $p $rc" >> ${shSingleQuote(log)}`,
    'exit "$rc"',
    '',
  ].join('\n'), { mode: 0o755 });
  return () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);
}

test('M4: a 25 MB file goes up through the forward while one held wait of the box stays open, that wait is answered with it, and the other session fetches it intact', async () => {
  const { lb, h, fwd, sync, tmx } = await harness({ maxFileBytes: 25 * MiB }, { fileMax: 25 * MiB });
  await sync();
  const curlLog = logBoxCurl(lb);
  // b's agent is working, so mail for it queues while its waiter's request is held.
  h.marks.b1 = { a: mark('ready'), b: mark('working') };
  const waiting = tmx('b', ['hook-wait'], { timeout: 110000 });
  waiting.catch(() => {}); // awaited below; a failed assertion before that must not leave it unhandled
  expect(await until(() => fwd.status('b1').listening === 1, 10000)).toBe(true);
  expect(curlLog()).toEqual(['start /v1/wait']);

  // 25 MB of random bytes (exactly the limit), in the fixture home.
  const file = path.join(lb.home, 'orders-export.bin');
  const bytes = crypto.randomBytes(25 * MiB);
  fs.writeFileSync(file, bytes);
  const digest = sha256(bytes);

  // The real tmx, with curl's own times: the upload, then the send naming the file.
  const sent = await tmx('a', ['send', '--attach', file, './b', 'the orders export is attached'], { timeout: 100000, maxTime: null });
  expect(sent.stderr).toBe('');
  expect(sent.code).toBe(0);
  const threadId = /Thread (t-[a-z2-9]{8})\./.exec(sent.stdout)?.[1];
  const fileId = /^attached (f-[a-z2-9]{8}) {2}orders-export\.bin {2}25 MB$/m.exec(sent.stdout)?.[1];
  expect(threadId).toBeTruthy();
  expect(fileId, sent.stdout).toBeTruthy();
  expect(sha256(fs.readFileSync(h.files.pathOf(fileId))), 'the bytes on the host are not the file sent').toBe(digest);
  // Queued for b, whose request is still held through the same master: the listener counts it,
  // and it is still the one request the waiter made before the upload (the waiter asks again
  // within 0.2 s here, so the count alone could not tell a dropped and re-made wait from it).
  expect(h.store.thread(threadId).messages.map((m) => m.state)).toEqual(['queued']);
  expect(fwd.status('b1').listening).toBe(1);
  expect(curlLog()).toEqual(['start /v1/wait', 'start /v1/files', 'exit /v1/files 0']);

  // b's agent finishes its turn: the held wait is handed the message, which lists the file.
  h.marks.b1 = { a: mark('ready'), b: mark('ready') };
  h.hub.boxChanged('b1');
  const woke = await waiting;
  expect(woke.code).toBe(2);
  expect(woke.stdout).toBe('');
  expect(woke.stderr).toMatch(/^\[tmuxifier-mail m-[a-z2-9]{8}\]/);
  expect(woke.stderr).toContain('the orders export is attached');
  expect(woke.stderr).toContain('Files with this message (fetch one with "tmx fetch <id>"):');
  expect(woke.stderr).toContain(`\n  ${fileId}  orders-export.bin  25 MB  `);
  expect(h.store.thread(threadId).messages.map((m) => m.state)).toEqual(['handed']);
  // The wake was the answer to that first request: no other wait was ever made.
  expect(curlLog()).toEqual(['start /v1/wait', 'start /v1/files', 'exit /v1/files 0', 'exit /v1/wait 0']);

  // The receiving session fetches it through the same forward.
  const fetched = await tmx('b', ['fetch', fileId], { timeout: 100000, maxTime: null });
  expect(fetched.stderr).toBe('');
  expect(fetched.code).toBe(0);
  const dest = path.join(lb.home, '.tmuxifier-mail', 'files', fileId, 'orders-export.bin');
  expect(fetched.stdout).toBe(`${dest}\n`);
  expect(sha256(fs.readFileSync(dest)), 'the fetched file is not the file sent').toBe(digest);
  expect(fs.statSync(dest).mode & 0o777).toBe(0o600);
  // The listener saw every byte confirmed, so the fetch was recorded, once, for b.
  expect(h.store.findFile(fileId).file.fetches).toEqual([{ boxId: 'b1', session: 'b', at: expect.any(Number) }]);
}, 120000);

// The outcome below is a race by nature: the listener answers and closes while curl is still
// sending, and curl must read the answer before the close reaches it as a send error. A failure
// here on a loaded machine is the signal for the listener's fallback (drain the body before
// closing, attachments design 9, M6), not a reason to loosen these assertions.
test('M6 through the forward: a file over the listener\'s limit is refused before its body is read, and tmx prints that answer from its first attempt', async () => {
  const { lb, h, sync, tmx } = await harness({ maxFileBytes: 1 * MiB });
  await sync();
  const curlLog = logBoxCurl(lb);

  // 25 MB against a 1 MB limit, as M6 measured with curl straight on a socket.
  const file = path.join(lb.home, 'orders-export.bin');
  fs.writeFileSync(file, crypto.randomBytes(25 * MiB));
  // Any curl that hung instead of reading the answer ends in 30 s (exit 28 in the log).
  const sent = await tmx('a', ['send', '--attach', file, './b', 'the orders export is attached'], { timeout: 60000, maxTime: 30 });
  expect(sent).toEqual({ code: 1, stdout: '', stderr: `tmx: nothing was sent; ${file}: too large: a file is at most 1 MB\n` });
  // One upload, and curl read the answer: exit 0, no send error, no second attempt.
  expect(curlLog()).toEqual(['start /v1/files', 'exit /v1/files 0']);
  // Nothing was staged or sent.
  expect(h.store.threads()).toEqual([]);
  expect(h.files.stagedBytes()).toBe(0);
  expect(fs.readdirSync(path.join(h.dir, 'agent-mail', 'files'))).toEqual([]);
}, 120000);
