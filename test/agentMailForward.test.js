import { test, expect, afterEach } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { createAgentMailForward, ENSURE_REMOTE, REMOVE_REMOTE, verifyRemote } from '../src/server/agentMailForward.js';
import { createAgentMailListener } from '../src/server/agentMailListener.js';
import { createMailHarness } from './helpers/agentMailHarness.js';

// The forward keeper against a scripted ssh: `run` answers by argv shape from a small model of
// what OpenSSH was measured to do (spike 2, "The forward's lifecycle"), and records every call.
// The listener and the hub are real, and the verify call is a real HTTP request to the
// listener's socket, made only when the model says the box-side socket leads there.

const SSH = { controlDir: '/run/cm', sshConfigFile: '/etc/test-ssh-config' };

// host -> what is true on that box and its master.
//   pid      the master's pid, null when there is none
//   forwards the master's forward entries for the box path, by local socket path, in the order
//            made; the box path's connections go to the FIRST (`forward` reads and sets it)
//   file     a socket file exists at ~/.tmuxifier-mail/sock on the box
//   linked   that file is the live forward's listener (a deleted-and-recreated or stale file is not)
//   cp       the ControlPath `ssh -G` resolves for it (an alias shares it: one master)
//   cancelDead  `-O cancel` on this master times out and removes nothing
function createWorld() {
  const boxes = new Map();
  const calls = [];
  let nextPid = 4000;
  let gate = null;
  const world = {
    calls,
    add(host, over = {}) {
      const { forward = null, ...rest } = over;
      const b = { pid: nextPid++, home: `/home/${host.split('.')[0]}`, cp: `/run/cm/${host}`, tools: 'yes', forwards: [], file: false, linked: false, curl: true, forwardFails: false, ...rest };
      Object.defineProperty(b, 'forward', {
        enumerable: true,
        get() { return b.forwards[0] ?? null; },
        set(v) { b.forwards = v ? [v] : []; },
      });
      b.forward = forward;
      boxes.set(host, b);
      return b;
    },
    box: (host) => boxes.get(host),
    // Two ssh names for one machine whose ControlPath (%C: HostName, port, user) is the same: one
    // master, one pid, one forward table and one ~/.tmuxifier-mail/sock. Like OpenSSH, a second
    // forward for the same box path on that master leads to the forward already held.
    alias(host, of) { boxes.set(host, boxes.get(of)); },
    newMaster(host) { const b = boxes.get(host); b.pid = nextPid++; b.forward = null; b.linked = false; },
    // Makes every run wait until the returned release() is called.
    hold() { let release; gate = new Promise((r) => { release = r; }); return () => { gate = null; release(); }; },
    throwing: false,
    // Host names whose next `-O check` says nothing useful (a mux timeout on a busy master).
    checkSilent: new Set(),
    // `ssh -G` calls (kept out of `calls`: resolving the ControlPath connects to nothing).
    resolves: [],
    resolveFails: false, // every `ssh -G` fails
    resolveFailing: new Set(), // the host names whose `ssh -G` fails
    // The calls since `from`, as short names.
    ops(from = 0) { return calls.slice(from).map((c) => c.op); },
    async run(argv, opts = {}) {
      if (world.throwing) throw new Error('spawn ssh ENOENT');
      if (gate) await gate;
      if (argv.includes('-G')) {
        const host = argv.at(-1).replace(/^.*@/, '');
        world.resolves.push(host);
        if (world.resolveFails || world.resolveFailing.has(host) || !boxes.get(host)) return { code: 255, stdout: '', stderr: 'ssh: Could not resolve hostname\r\n' };
        expect(argv).toContain('ControlPath=/run/cm/%C');
        return { code: 0, stdout: `user me\nhostname ${host}\ncontrolpath ${boxes.get(host).cp}\nport 22\n`, stderr: '' };
      }
      const o = argv.indexOf('-O');
      if (o !== -1) {
        const op = argv[o + 1];
        const host = argv.at(-1).replace(/^.*@/, '');
        const r = argv.indexOf('-R');
        const spec = r === -1 ? null : argv[r + 1];
        calls.push({ op, host, spec, argv, timeout: opts.timeout });
        const b = boxes.get(host);
        if (!b || !b.pid) return { code: 255, stdout: '', stderr: 'Control socket connect(/run/cm/x): No such file or directory\r\n' };
        if (op === 'check' && world.checkSilent.has(host)) return { code: 124, timedOut: true, stdout: '', stderr: '' };
        if (op === 'check') return { code: 0, stdout: '', stderr: `Master running (pid=${b.pid})\r\n` };
        const [remote, local] = spec.split(':');
        expect(remote).toBe(`${b.home}/.tmuxifier-mail/sock`);
        if (op === 'cancel') {
          // A cancel that does not take effect (a hung master: the mux call times out).
          if (b.cancelDead) return { code: 124, timedOut: true, stdout: '', stderr: '' };
          // Found by the whole spec; the server's listener at the box path closes with it.
          if (!b.forwards.includes(local)) return { code: 255, stdout: '', stderr: 'mux_client_forward: forwarding request failed: port forwarding not found\r\n' };
          b.forwards = b.forwards.filter((x) => x !== local); b.linked = false; // the file stays behind
          return { code: 0, stdout: '', stderr: '' };
        }
        if (op === 'forward') {
          if (b.forwardFails) return { code: 255, stdout: '', stderr: 'mux_client_forward: forwarding request failed\r\n' };
          if (b.forwards.includes(local)) return { code: 0, stdout: '', stderr: '' }; // already held: nothing done
          if (b.file) return { code: 255, stdout: '', stderr: `remote port forwarding failed for listen path ${remote}\r\n` };
          // A second entry for the box path is added, but connections still go to the first.
          b.forwards = [...b.forwards, local]; b.file = true; b.linked = true;
          return { code: 0, stdout: '', stderr: '' };
        }
        throw new Error(`unexpected control command ${op}`);
      }
      const remote = argv.at(-1);
      const host = argv.at(-2).replace(/^.*@/, '');
      const b = boxes.get(host);
      if (remote === ENSURE_REMOTE) {
        calls.push({ op: 'ensure', host, argv, timeout: opts.timeout });
        if (!b.pid) b.pid = nextPid++;
        b.file = false; b.linked = false;
        return { code: 0, stdout: b.ensureOut ?? `motd line\n__MAILHOME__ ${b.home}\n__MAILTOOLS__ ${b.tools}\n`, stderr: '' };
      }
      if (remote === REMOVE_REMOTE) {
        calls.push({ op: 'rm', host, argv, timeout: opts.timeout });
        b.file = false; b.linked = false;
        return { code: 0, stdout: '', stderr: '' };
      }
      const n = /n=([a-f0-9]{16})"$/.exec(remote)?.[1];
      if (n && remote === verifyRemote(n)) {
        calls.push({ op: 'verify', host, nonce: n, argv, timeout: opts.timeout });
        // The tools line is printed before curl runs, whatever curl then does.
        const tools = `__MAILTOOLS__ ${b.tools}\n`;
        if (!b.curl || !b.file || !b.linked || !b.forward) return { code: 7, stdout: tools, stderr: '' };
        const status = await ping(b.forward, n);
        return { code: status ? 0 : 7, stdout: tools + (status === 200 ? 'ok\n' : ''), stderr: '' };
      }
      throw new Error(`unexpected remote command ${remote}`);
    },
  };
  return world;
}

// One GET over a unix socket; the status code, or null when nothing answered.
function ping(socketPath, n) {
  return new Promise((resolve) => {
    const req = http.request({ socketPath, path: `/v1/ping?n=${n}`, method: 'GET' }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', () => resolve(null));
    req.end();
  });
}

// A request made on the box through its ~/.tmuxifier-mail/sock: the status it gets where the
// master's forward leads, or null when the box-side socket leads nowhere or nothing answers.
function viaBoxSocket(world, host) {
  const b = world.box(host);
  return b.file && b.linked && b.forward ? ping(b.forward, 'abcdef0123456789') : Promise.resolve(null);
}

// The bench's box records. A box's local socket is named from its id AND its connection fields
// (host, user, port, proxyJump), so `sockOf` takes the record, or the id of one of these.
const BOXES = {
  o: { id: 'o', label: 'orders', host: 'orders.example.com', user: 'me', sessionName: 'main' },
  b: { id: 'b', label: 'billing', host: 'billing.example.com', sessionName: 'main' },
  c: { id: 'c', label: 'third', host: 'c.example.com', sessionName: 'main' },
};
const sockOf = (dataDir, idOrBox) => {
  const box = typeof idOrBox === 'string' ? BOXES[idOrBox] : idOrBox;
  const sig = JSON.stringify([box.host ?? null, box.user ?? null, box.port ?? null, box.proxyJump ?? null]);
  const name = crypto.createHash('sha256').update(JSON.stringify([box.id, sig])).digest('hex').slice(0, 12);
  return path.join(dataDir, 'mail', `${name}.sock`);
};

// One GET /v1/wait held on a unix socket, as a box-side waiter's connection through a forward is.
// Resolves with { status, body } when it is answered, or { gone: true } when the connection ends
// without an answer.
function holdWait(socketPath, session = 'main') {
  return new Promise((resolve) => {
    const req = http.request({ socketPath, path: `/v1/wait?session=${session}&pane=%251`, method: 'GET' }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
      res.on('error', () => resolve({ gone: true }));
    });
    req.on('error', () => resolve({ gone: true }));
    req.end();
  });
}
const settledWithin = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(() => r('still held'), ms))]);
const until = async (fn, ms = 2000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('condition never held');
    await new Promise((r) => setTimeout(r, 10));
  }
};

let cleanups = [];
afterEach(async () => {
  for (const fn of cleanups.reverse()) await fn();
  cleanups = [];
});

// o (orders) sends, b (billing) receives, c has no policy at all.
async function bench(opts = {}) {
  const h = await createMailHarness();
  const dataDir = opts.dataDir ?? fs.mkdtempSync('/tmp/tmx-u-');
  const world = createWorld();
  world.add('orders.example.com');
  world.add('billing.example.com');
  world.add('c.example.com');
  const boxes = [{ ...BOXES.o }, { ...BOXES.b }, { ...BOXES.c }];
  const clock = { t: 1_000_000 };
  const up = { o: { reachable: true }, b: { reachable: true }, c: { reachable: true } };
  const fwd = createAgentMailForward({
    run: world.run,
    policyStore: h.policyStore,
    hub: h.hub,
    dataDir,
    sshOpts: SSH,
    now: () => clock.t,
    retryBaseMs: 1000,
    retryCapMs: 4000,
    ...opts.forward,
  });
  cleanups.push(async () => {
    await fwd.stopAll();
    await h.cleanup();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return { h, dataDir, world, boxes, clock, up, fwd };
}

test('a box with both switches off gets no listener and no ssh call', async () => {
  const { dataDir, world, boxes, fwd } = await bench();
  await fwd.sync([boxes[2]], { c: { reachable: true } });
  expect(world.calls).toEqual([]);
  expect(fwd.status('c')).toEqual({ state: 'off', installed: null, listening: 0 });
  expect(fs.existsSync(path.join(dataDir, 'mail'))).toBe(false);
  expect(fwd.status('nope')).toEqual({ state: 'off', installed: null, listening: 0 });
});

test('first sync on an enabled, reachable box: ensure, forward, verify, state up', async () => {
  const { h, dataDir, world, boxes, fwd } = await bench();
  await fwd.sync([boxes[0]], { o: { reachable: true } });
  expect(world.ops()).toEqual(['check', 'ensure', 'cancel', 'forward', 'verify']);
  const [check, ensure, cancel, forward, verify] = world.calls;
  // Every command goes to the box's own master, through the configured ssh options.
  for (const c of world.calls) {
    expect(c.argv.slice(0, 2)).toEqual(['-F', SSH.sshConfigFile]);
    expect(c.argv).toContain('ControlPath=/run/cm/%C');
  }
  expect(check.argv.at(-1)).toBe('me@orders.example.com');
  expect(check.timeout).toBe(6000);
  expect(ensure.timeout).toBe(10000);
  expect(verify.timeout).toBe(10000);
  expect(ensure.argv.at(-1)).toBe(
    'mkdir -p "$HOME/.tmuxifier-mail" && chmod 700 "$HOME/.tmuxifier-mail" && rm -f "$HOME/.tmuxifier-mail/sock" && printf \'__MAILHOME__ %s\\n\' "$HOME" && if [ -x "$HOME/.tmuxifier-mail/tmx" ]; then echo \'__MAILTOOLS__ yes\'; else echo \'__MAILTOOLS__ no\'; fi',
  );
  const local = sockOf(dataDir, 'o');
  expect(forward.spec).toBe(`/home/orders/.tmuxifier-mail/sock:${local}`);
  expect(cancel.spec).toBe(forward.spec);
  expect(verify.argv.at(-1)).toBe(
    'if [ -x "$HOME/.tmuxifier-mail/tmx" ]; then echo \'__MAILTOOLS__ yes\'; else echo \'__MAILTOOLS__ no\'; fi; '
    + `curl -s -m 3 --unix-socket "$HOME/.tmuxifier-mail/sock" "http://mail/v1/ping?n=${verify.nonce}"`,
  );
  // Constant but for the nonce, which is 16 lowercase hex digits or the command is not built.
  expect(verifyRemote('0123456789abcdef').replace('0123456789abcdef', verify.nonce)).toBe(verify.argv.at(-1));
  for (const bad of ['', 'xyz', '0123456789abcde', '0123456789abcdef0', '0123456789ABCDEF', '$(id)aaaaaaaaaaa', null]) expect(() => verifyRemote(bad)).toThrow();
  expect(fwd.status('o')).toEqual({ state: 'up', installed: true, listening: 0 });
  // The listener is real, on its own 0600 socket in a 0700 directory.
  expect(fs.statSync(path.dirname(local)).mode & 0o777).toBe(0o700);
  expect(fs.statSync(local).mode & 0o777).toBe(0o600);
  expect(await ping(local, 'abcdef0123456789')).toBe(200);
  // listening is the hub's count of connected waiters for that box.
  h.marks.o.main = { state: 'working', cause: 'prompt', ts: 1 };
  const ac = new AbortController();
  const held = h.hub.waitMail({ boxId: 'o', session: 'main' }, '%1', ac.signal);
  expect(fwd.status('o').listening).toBe(1);
  ac.abort();
  expect(await held).toEqual({ idle: true });
  expect(fwd.status('o').listening).toBe(0);
});

test('same master pid on the next sync: no ssh call beyond -O check', async () => {
  const { world, boxes, up, fwd } = await bench();
  await fwd.sync(boxes, up);
  const n = world.calls.length;
  await fwd.sync(boxes, up);
  await fwd.sync(boxes, up);
  expect(world.ops(n)).toEqual(['check', 'check', 'check', 'check']);
  expect(fwd.status('o').state).toBe('up');
  expect(fwd.status('b').state).toBe('up');
});

test('a new master pid runs ensure again', async () => {
  const { world, boxes, fwd } = await bench();
  const snap = { o: { reachable: true } };
  await fwd.sync([boxes[0]], snap);
  // The master is replaced: the old forward is gone and its file stays behind on the box.
  world.newMaster('orders.example.com');
  expect(world.box('orders.example.com').file).toBe(true);
  const n = world.calls.length;
  await fwd.sync([boxes[0]], snap);
  expect(world.ops(n)).toEqual(['check', 'ensure', 'cancel', 'forward', 'verify']);
  expect(fwd.status('o').state).toBe('up');
  const n2 = world.calls.length;
  await fwd.sync([boxes[0]], snap);
  expect(world.ops(n2)).toEqual(['check']);
});

test('a forward the master already holds, with its file deleted (a restart over a live master), still comes up at once', async () => {
  const { world, boxes, dataDir, fwd } = await bench();
  // What a previous Tmuxifier process left: the master forwards the box socket to our path.
  const b = world.box('orders.example.com');
  Object.assign(b, { forward: sockOf(dataDir, 'o'), file: true, linked: true });
  await fwd.sync([boxes[0]], { o: { reachable: true } });
  expect(world.ops()).toEqual(['check', 'ensure', 'cancel', 'forward', 'verify']);
  expect(fwd.status('o').state).toBe('up');
});

test('verification that never reaches the listener: cancel, state error "not verified", retry only after the delay', async () => {
  const { world, boxes, clock, fwd } = await bench();
  const snap = { o: { reachable: true } };
  world.box('orders.example.com').curl = false;
  await fwd.sync([boxes[0]], snap);
  expect(world.ops()).toEqual(['check', 'ensure', 'cancel', 'forward', 'verify', 'cancel']);
  expect(fwd.status('o')).toEqual({ state: 'error', error: 'not verified', installed: true, listening: 0 });
  expect(world.box('orders.example.com').forward).toBe(null);

  let n = world.calls.length;
  clock.t += 999;
  await fwd.sync([boxes[0]], snap);
  expect(world.ops(n)).toEqual([]); // held off: not even a check
  clock.t += 1;
  await fwd.sync([boxes[0]], snap);
  expect(world.ops(n)).toEqual(['check', 'ensure', 'cancel', 'forward', 'verify', 'cancel']);

  // The delay doubles: 2 s now.
  n = world.calls.length;
  clock.t += 1999;
  await fwd.sync([boxes[0]], snap);
  expect(world.ops(n)).toEqual([]);
  clock.t += 1;
  world.box('orders.example.com').curl = true;
  await fwd.sync([boxes[0]], snap);
  expect(fwd.status('o').state).toBe('up');
  expect(fwd.status('o').error).toBeUndefined();

  // Success resets it: the next failures wait 1 s, 2 s, 4 s, and the cap holds at 4 s.
  world.box('orders.example.com').curl = false;
  world.newMaster('orders.example.com');
  for (const delay of [1000, 2000, 4000, 4000]) {
    n = world.calls.length;
    await fwd.sync([boxes[0]], snap);
    expect(world.ops(n)).toEqual(['check', 'ensure', 'cancel', 'forward', 'verify', 'cancel']);
    expect(fwd.status('o').error).toBe('not verified');
    n = world.calls.length;
    clock.t += delay - 1;
    await fwd.sync([boxes[0]], snap);
    expect(world.ops(n)).toEqual([]);
    clock.t += 1;
  }
});

test('a $HOME with a space or ".." is refused as "bad home" and nothing is forwarded', async () => {
  // The last two pass the home rule (at most 81 characters) but make a box path over the
  // forward's 101-character limit, which sshCommand.js refuses.
  for (const home of ['/home/my user', '/home/me/../root', 'relative/home', '/home/me;id', '/home/$(id)', `/${'a'.repeat(81)}`, `/${'a'.repeat(80)}`]) {
    const { world, boxes, fwd } = await bench();
    world.box('orders.example.com').home = home;
    await fwd.sync([boxes[0]], { o: { reachable: true } });
    expect(world.ops()).toEqual(['check', 'ensure']);
    expect(fwd.status('o')).toEqual({ state: 'error', error: 'bad home', installed: true, listening: 0 });
  }
  // The longest home that fits: 80 characters, a 101-character box path.
  const { world, boxes, fwd } = await bench();
  world.box('orders.example.com').home = `/${'a'.repeat(79)}`;
  await fwd.sync([boxes[0]], { o: { reachable: true } });
  expect(fwd.status('o').state).toBe('up');
});

test('a home line that is missing or given twice is "bad home"', async () => {
  const { world, boxes, clock, fwd } = await bench();
  const b = world.box('orders.example.com');
  for (const out of ['motd only\n', '__MAILHOME__ /home/a\n__MAILHOME__ /home/b\n__MAILTOOLS__ no\n', '__MAILHOME__\n']) {
    b.ensureOut = out;
    world.newMaster('orders.example.com');
    const n = world.calls.length;
    await fwd.sync([boxes[0]], { o: { reachable: true } });
    expect(world.ops(n)).toEqual(['check', 'ensure']);
    expect(fwd.status('o')).toMatchObject({ state: 'error', error: 'bad home' });
    clock.t += 10_000; // past the retry delay
  }
});

test('a data directory deep enough to exceed the socket limit: state error "socket path too long", other boxes still come up', async () => {
  // Every box's socket is <dataDir>/mail/<12 hex>.sock, so a deep data directory fails them
  // all the same way: nothing is created on disk, no ssh runs, and sync still resolves.
  const base = fs.mkdtempSync('/tmp/tmx-u-');
  const deep = path.join(base, 'd'.repeat(90));
  const { world, boxes, up, fwd } = await bench({ dataDir: deep });
  cleanups.push(() => fs.rmSync(base, { recursive: true, force: true }));
  await fwd.sync(boxes, up);
  expect(world.calls).toEqual([]);
  expect(fwd.status('o')).toEqual({ state: 'error', error: 'socket path too long', installed: null, listening: 0 });
  expect(fwd.status('b')).toEqual({ state: 'error', error: 'socket path too long', installed: null, listening: 0 });
  expect(fwd.status('c').state).toBe('off');
  expect(fs.existsSync(deep)).toBe(false);

  // One box's listener failing does not hold up another's: here only o's path is too long.
  const w2 = await bench({
    forward: {
      makeListener: (o) => createAgentMailListener({ ...o, socketPath: o.boxId === 'o' ? path.join(deep, 'mail', 'x.sock') : o.socketPath }),
    },
  });
  await w2.fwd.sync(w2.boxes, w2.up);
  expect(w2.fwd.status('o')).toMatchObject({ state: 'error', error: 'socket path too long' });
  expect(w2.fwd.status('b')).toEqual({ state: 'up', installed: true, listening: 0 });
  expect(w2.world.calls.filter((c) => c.host === 'orders.example.com')).toEqual([]);
});

test('switches turned off: cancel, remote rm, listener closed, state off', async () => {
  const { h, dataDir, world, boxes, up, fwd } = await bench();
  await fwd.sync(boxes, up);
  expect(fwd.status('o').state).toBe('up');
  const local = sockOf(dataDir, 'o');
  expect(fs.existsSync(local)).toBe(true);
  await h.setPolicy('o', { send: false });
  const n = world.calls.length;
  await fwd.sync(boxes, up);
  const mine = world.calls.slice(n).filter((c) => c.host === 'orders.example.com');
  expect(mine.map((c) => c.op)).toEqual(['cancel', 'rm']);
  expect(mine[0].spec).toBe(`/home/orders/.tmuxifier-mail/sock:${local}`);
  expect(world.box('orders.example.com')).toMatchObject({ forward: null, file: false });
  expect(fs.existsSync(local)).toBe(false);
  expect(await ping(local, 'abcdef0123456789')).toBe(null);
  expect(fwd.status('o')).toEqual({ state: 'off', installed: null, listening: 0 });
  // Once torn down, nothing more is sent for it.
  const n2 = world.calls.length;
  await fwd.sync(boxes, up);
  expect(world.calls.slice(n2).filter((c) => c.host === 'orders.example.com')).toEqual([]);

});

test('a box removed from the list: its listener is closed and its forward cancelled locally; no remote command is run on it', async () => {
  const { dataDir, world, boxes, up, fwd } = await bench();
  await fwd.sync(boxes, up);
  const local = sockOf(dataDir, 'b');
  expect(await ping(local, 'abcdef0123456789')).toBe(200);
  const n = world.calls.length;
  await fwd.sync([boxes[0], boxes[2]], up);
  const mine = world.calls.slice(n).filter((c) => c.host === 'billing.example.com');
  // `-O cancel` talks to the local master only; an `rm` would open an ssh connection to a box
  // the operator has just removed.
  expect(mine.map((c) => c.op)).toEqual(['cancel']);
  expect(mine[0].spec).toBe(`/home/billing/.tmuxifier-mail/sock:${local}`);
  expect(world.box('billing.example.com').forwards).toEqual([]);
  expect(fwd.status('b')).toEqual({ state: 'off', installed: null, listening: 0 });
  expect(fs.existsSync(local)).toBe(false);
  expect(await ping(local, 'abcdef0123456789')).toBe(null);
  // Once: nothing more is sent for it.
  const n2 = world.calls.length;
  await fwd.sync([boxes[0], boxes[2]], up);
  expect(world.calls.slice(n2).filter((c) => c.host === 'billing.example.com')).toEqual([]);
});

test('an unreachable box keeps its listener and reads down', async () => {
  const { dataDir, world, boxes, fwd } = await bench();
  await fwd.sync([boxes[0]], { o: { reachable: true } });
  const n = world.calls.length;
  await fwd.sync([boxes[0]], { o: { reachable: false } });
  await fwd.sync([boxes[0]], {});
  expect(world.ops(n)).toEqual([]);
  expect(fwd.status('o')).toEqual({ state: 'down', installed: true, listening: 0 });
  expect(await ping(sockOf(dataDir, 'o'), 'abcdef0123456789')).toBe(200);
  // Back on the same master: up again on the check alone.
  await fwd.sync([boxes[0]], { o: { reachable: true } });
  expect(world.ops(n)).toEqual(['check']);
  expect(fwd.status('o').state).toBe('up');
});

test('no master at the check: the ensure brings one up and its pid is recorded', async () => {
  const { world, boxes, fwd } = await bench();
  world.box('orders.example.com').pid = null;
  await fwd.sync([boxes[0]], { o: { reachable: true } });
  expect(world.ops()).toEqual(['check', 'ensure', 'cancel', 'forward', 'verify', 'check']);
  expect(fwd.status('o').state).toBe('up');
  const n = world.calls.length;
  await fwd.sync([boxes[0]], { o: { reachable: true } });
  expect(world.ops(n)).toEqual(['check']);
});

test('__MAILTOOLS__ no reports installed: false', async () => {
  const { world, boxes, fwd } = await bench();
  world.box('orders.example.com').tools = 'no';
  await fwd.sync([boxes[0]], { o: { reachable: true } });
  expect(fwd.status('o')).toEqual({ state: 'up', installed: false, listening: 0 });
});

// ---- the tools line (`installed`) ----

test('markInstalled: setup that installed the tools turns "not installed" into installed at once, with no ssh call', async () => {
  const { world, boxes, fwd } = await bench();
  world.box('orders.example.com').tools = 'no';
  await fwd.sync([boxes[0]], { o: { reachable: true } });
  expect(fwd.status('o')).toEqual({ state: 'up', installed: false, listening: 0 });
  const n = world.calls.length;
  fwd.markInstalled('o');
  expect(fwd.status('o')).toEqual({ state: 'up', installed: true, listening: 0 });
  expect(world.calls.length).toBe(n);
  // A box the keeper holds nothing for (switches off, unknown): nothing happens, nothing throws.
  fwd.markInstalled('c');
  fwd.markInstalled('nope');
  fwd.markInstalled(undefined);
  expect(fwd.status('c')).toEqual({ state: 'off', installed: null, listening: 0 });
  expect(fwd.status('nope')).toEqual({ state: 'off', installed: null, listening: 0 });
});

test('the recheck re-reads the tools marker: installed after the forward came up is seen, and so is removed', async () => {
  const { world, boxes, clock, fwd } = await bench({ forward: { recheckMs: 600000 } });
  const snap = { o: { reachable: true } };
  const b = world.box('orders.example.com');
  b.tools = 'no';
  await fwd.sync([boxes[0]], snap);
  expect(fwd.status('o').installed).toBe(false);
  // Setup run by hand, or by another Tmuxifier: nothing tells this keeper.
  b.tools = 'yes';
  let n = world.calls.length;
  await fwd.sync([boxes[0]], snap);
  expect(world.ops(n)).toEqual(['check']); // not due yet: nothing is read
  expect(fwd.status('o').installed).toBe(false);
  clock.t += 600000;
  n = world.calls.length;
  await fwd.sync([boxes[0]], snap);
  expect(world.ops(n)).toEqual(['check', 'verify']);
  expect(fwd.status('o')).toEqual({ state: 'up', installed: true, listening: 0 });
  // ... and tools removed from the box are noticed the same way.
  b.tools = 'no';
  clock.t += 600000;
  await fwd.sync([boxes[0]], snap);
  expect(fwd.status('o').installed).toBe(false);
  // A verify whose output carries no marker (ssh failed) leaves the reading as it was.
  fwd.markInstalled('o');
  b.curl = false;
  world.throwing = true;
  clock.t += 600000;
  await fwd.sync([boxes[0]], snap);
  expect(fwd.status('o').installed).toBe(true);
});

test('status never reports the tools missing while a session of the box is listening', async () => {
  const { h, world, boxes, fwd } = await bench();
  world.box('orders.example.com').tools = 'no';
  await fwd.sync([boxes[0]], { o: { reachable: true } });
  expect(fwd.status('o')).toEqual({ state: 'up', installed: false, listening: 0 });
  // A waiter is `tmx hook-wait`: the tools are there, whatever the last ensure read.
  const ac = new AbortController();
  const held = h.hub.waitMail({ boxId: 'o', session: 'main' }, '%1', ac.signal);
  expect(fwd.status('o')).toEqual({ state: 'up', installed: true, listening: 1 });
  ac.abort();
  await held;
  // Between two waits of a session (a turn in progress) the line does not flip back.
  expect(fwd.status('o')).toEqual({ state: 'up', installed: true, listening: 0 });
});

test('a recheck runs the nonce call alone, is skipped after traffic, and repairs a failed one with a full ensure', async () => {
  const { dataDir, world, boxes, clock, fwd } = await bench({ forward: { recheckMs: 600000 } });
  const snap = { o: { reachable: true } };
  await fwd.sync([boxes[0]], snap);
  let n = world.calls.length;
  clock.t += 599999;
  await fwd.sync([boxes[0]], snap);
  expect(world.ops(n)).toEqual(['check']);
  clock.t += 1;
  await fwd.sync([boxes[0]], snap);
  expect(world.ops(n + 1)).toEqual(['check', 'verify']);

  // A request from the box since the last check proves the path: no verify, the clock restarts.
  await new Promise((r) => setTimeout(r, 5));
  expect(await ping(sockOf(dataDir, 'o'), 'abcdef0123456789')).toBe(200);
  n = world.calls.length;
  clock.t += 600000;
  await fwd.sync([boxes[0]], snap);
  expect(world.ops(n)).toEqual(['check']);
  clock.t += 599999;
  await fwd.sync([boxes[0]], snap);
  expect(world.ops(n + 1)).toEqual(['check']);

  // The file deleted on the box under the live master: the recheck fails and is repaired.
  Object.assign(world.box('orders.example.com'), { file: false, linked: false });
  n = world.calls.length;
  clock.t += 1;
  await fwd.sync([boxes[0]], snap);
  expect(world.ops(n)).toEqual(['check', 'verify', 'ensure', 'cancel', 'forward', 'verify']);
  expect(fwd.status('o').state).toBe('up');
});

test('changed connection fields are a new master: the old forward is cancelled, the new box ensured', async () => {
  const { world, boxes, dataDir, fwd } = await bench();
  await fwd.sync([boxes[0]], { o: { reachable: true } });
  world.add('orders2.example.com', { home: '/home/orders' });
  const moved = { ...boxes[0], host: 'orders2.example.com' };
  const n = world.calls.length;
  await fwd.sync([moved], { o: { reachable: true } });
  expect(world.calls.slice(n).map((c) => `${c.op}@${c.host}`)).toEqual([
    'cancel@orders.example.com',
    'check@orders2.example.com', 'ensure@orders2.example.com', 'cancel@orders2.example.com',
    'forward@orders2.example.com', 'verify@orders2.example.com',
  ]);
  expect(world.box('orders.example.com').forward).toBe(null);
  // The socket path follows the connection fields: the new machine is forwarded to a new path,
  // and nothing is left at the old one.
  expect(sockOf(dataDir, moved)).not.toBe(sockOf(dataDir, 'o'));
  expect(world.box('orders2.example.com').forward).toBe(sockOf(dataDir, moved));
  expect(world.calls[n].spec).toBe(`/home/orders/.tmuxifier-mail/sock:${sockOf(dataDir, 'o')}`); // the old spec
  expect(fs.existsSync(sockOf(dataDir, 'o'))).toBe(false);
  expect(fs.readdirSync(path.join(dataDir, 'mail'))).toEqual([path.basename(sockOf(dataDir, moved))]);
  expect(fwd.status('o').state).toBe('up');
});

test('a request held through the old machine is ended at the sync after a re-address, and no longer counts as listening', async () => {
  for (const field of ['host', 'user', 'port', 'proxyJump']) {
    const { h, dataDir, world, boxes, fwd } = await bench();
    await fwd.sync([boxes[0]], { o: { reachable: true } });
    // A waiter on the old machine, connected through the old master's forward.
    const held = holdWait(sockOf(dataDir, 'o'));
    await until(() => h.hub.listening('o').main === 1);
    expect(fwd.status('o').listening).toBe(1);
    // The operator re-addresses the box. A new `host` is a machine with a master of its own; a
    // new `user` here reaches the same master (the model keys masters by host name); a new
    // `port` or jump host is made not to resolve. The listener goes before anything else is
    // done for the box in every case, resolved or not.
    const moved = { ...boxes[0], [field]: { host: 'orders2.example.com', user: 'other', port: 2222, proxyJump: 'jump.example.com' }[field] };
    if (field === 'host') world.add('orders2.example.com', { home: '/home/orders' });
    if (field === 'port' || field === 'proxyJump') world.resolveFails = true;
    await fwd.sync([moved], { o: { reachable: true } });
    expect(fwd.status('o').state, field).toBe(field === 'port' || field === 'proxyJump' ? 'error' : 'up');
    // The held request has ended: idle (204, no text) or the connection closed. Never a wake.
    const ended = await settledWithin(held, 500);
    expect(ended, field).not.toBe('still held');
    if (!ended.gone) expect(ended, field).toEqual({ status: 204, body: '' });
    expect(h.hub.listening('o'), field).toEqual({});
    expect(fwd.status('o').listening, field).toBe(0);
    // Nothing of this process is bound at the old path any more.
    expect(fs.existsSync(sockOf(dataDir, 'o')), field).toBe(false);
    expect(await ping(sockOf(dataDir, 'o'), 'abcdef0123456789'), field).toBe(null);
    // Where the move resolved, the box answers again, at the path of its new connection fields.
    if (field === 'host' || field === 'user') {
      const host = field === 'host' ? 'orders2.example.com' : O_HOST;
      expect(world.box(host).forwards, field).toEqual([sockOf(dataDir, moved)]);
      expect(await viaBoxSocket(world, host), field).toBe(200);
    }
  }
});

test('a re-address whose cancel on the old master does not take effect: the old machine\'s surviving forward entry reaches no listener of this process', async () => {
  const { h, dataDir, world, boxes, fwd } = await bench();
  await fwd.sync([boxes[0]], { o: { reachable: true } });
  const oldLocal = sockOf(dataDir, 'o');
  expect(await viaBoxSocket(world, O_HOST)).toBe(200);
  world.add('orders2.example.com', { home: '/home/orders' });
  world.box(O_HOST).cancelDead = true;
  const moved = { ...boxes[0], host: 'orders2.example.com' };
  const n = world.calls.length;
  await fwd.sync([moved], { o: { reachable: true } });
  // The one cancel went out with the old spec and removed nothing: the old master keeps its entry.
  expect(world.calls.slice(n).map((c) => `${c.op}@${c.host.split('.')[0]}`)).toEqual([
    'cancel@orders', 'check@orders2', 'ensure@orders2', 'cancel@orders2', 'forward@orders2', 'verify@orders2',
  ]);
  expect(world.box(O_HOST)).toMatchObject({ forwards: [oldLocal], file: true, linked: true });
  expect(fwd.status('o').state).toBe('up');
  // ... and it leads to a path nothing binds: the old machine cannot speak as this box, on this
  // sync or any later one, for as long as that master lives.
  for (let i = 0; i < 3; i++) {
    expect(await viaBoxSocket(world, O_HOST)).toBe(null);
    expect(await ping(oldLocal, 'abcdef0123456789')).toBe(null);
    expect(fs.existsSync(oldLocal)).toBe(false);
    expect(h.hub.listening('o')).toEqual({});
    const n2 = world.calls.length;
    await fwd.sync([moved], { o: { reachable: true } });
    expect(opsOn(world, O_HOST, n2)).toEqual([]); // the cancel is not sent again
  }
  // The new machine is the box.
  expect(await viaBoxSocket(world, 'orders2.example.com')).toBe(200);
  expect(world.box('orders2.example.com').forwards).toEqual([sockOf(dataDir, moved)]);
});

test('a sync that overlaps a running one is skipped; a throwing run never rejects sync', async () => {
  const { world, boxes, up, fwd } = await bench();
  const release = world.hold();
  const first = fwd.sync(boxes, up);
  const second = fwd.sync(boxes, up);
  await second; // resolves without waiting for the first
  release();
  await first;
  // Exactly one round per enabled box.
  expect(world.calls.filter((c) => c.op === 'check')).toHaveLength(2);
  expect(fwd.status('o').state).toBe('up');

  world.throwing = true;
  world.newMaster('orders.example.com');
  await expect(fwd.sync(boxes, up)).resolves.toBeUndefined();
  expect(fwd.status('o')).toMatchObject({ state: 'error', error: 'forward failed' });
  // A policy store that throws, and garbage input, do not reject either.
  const broken = createAgentMailForward({ run: world.run, policyStore: { all: async () => { throw new Error('disk'); } }, hub: { listening: () => ({}) }, dataDir: '/tmp', sshOpts: SSH });
  await expect(broken.sync(boxes, up)).resolves.toBeUndefined();
  await expect(fwd.sync(null, null)).resolves.toBeUndefined();
});

test('a forward the box refuses is "forward failed"; without a control dir nothing is attempted', async () => {
  const { world, boxes, fwd } = await bench();
  world.box('orders.example.com').forwardFails = true;
  await fwd.sync([boxes[0]], { o: { reachable: true } });
  expect(world.ops()).toEqual(['check', 'ensure', 'cancel', 'forward', 'cancel']);
  expect(fwd.status('o')).toMatchObject({ state: 'error', error: 'forward failed' });

  // No control dir, no ControlPath to group by: it fails closed and runs nothing.
  const w2 = await bench({ forward: { sshOpts: {} } });
  await w2.fwd.sync([w2.boxes[0]], { o: { reachable: true } });
  expect(w2.world.calls).toEqual([]);
  expect(w2.fwd.status('o')).toMatchObject({ state: 'error', error: 'connection not resolved' });
});

test('stopAll closes every listener and cancels nothing; a later sync does nothing', async () => {
  const { dataDir, world, boxes, up, fwd } = await bench();
  await fwd.sync(boxes, up);
  const n = world.calls.length;
  await fwd.stopAll();
  expect(world.calls.length).toBe(n);
  expect(world.box('orders.example.com').forward).toBe(sockOf(dataDir, 'o'));
  expect(fs.existsSync(sockOf(dataDir, 'o'))).toBe(false);
  expect(fs.existsSync(sockOf(dataDir, 'b'))).toBe(false);
  await fwd.sync(boxes, up);
  expect(world.calls.length).toBe(n);
});

// ---- attached files: the per-file limit reaches every listener the forward creates ----
// An upload whose Content-Length is `length`, with a few body bytes, sent as `tmx` would send it on
// a raw connection (the listener answers before it reads the body and then closes). Resolves with
// the status line's code and the text, status null when nothing came back.
function uploadHead(socketPath, length) {
  return new Promise((resolve) => {
    const sock = net.connect(socketPath);
    const chunks = [];
    sock.on('error', () => {});
    sock.on('data', (c) => chunks.push(c));
    sock.on('close', () => {
      const m = /^HTTP\/1\.1 (\d{3}) [^\r]*\r\n[\s\S]*?\r\n\r\n([\s\S]*)$/.exec(Buffer.concat(chunks).toString('latin1'));
      resolve(m ? { status: Number(m[1]), text: m[2] } : { status: null, text: '' });
    });
    sock.write(`POST /v1/files HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nContent-Length: ${length}\r\nX-Mail-Session: main\r\nX-Mail-Name: notes.txt\r\n\r\nabc`);
  });
}
const MIB = 1024 * 1024;

test('the file size limit the forward is given is the one every listener it creates enforces', async () => {
  const { dataDir, boxes, up, fwd } = await bench({ forward: { maxFileBytes: 2 * MIB } });
  await fwd.sync(boxes, up);
  expect(fwd.status('o').state).toBe('up');
  expect(fwd.status('b').state).toBe('up');
  for (const id of ['o', 'b']) {
    const r = await uploadHead(sockOf(dataDir, id), 2 * MIB + 1);
    expect(r, id).toEqual({ status: 413, text: 'too large: a file is at most 2 MB\n' });
  }
});

test('without maxFileBytes the forward\'s listeners keep their own default limit, 25 MB', async () => {
  const { dataDir, boxes, up, fwd } = await bench();
  await fwd.sync([boxes[0]], up);
  expect(fwd.status('o').state).toBe('up');
  expect(await uploadHead(sockOf(dataDir, 'o'), 25 * MIB + 1)).toEqual({ status: 413, text: 'too large: a file is at most 25 MB\n' });
});

// ---- two box entries on one ssh connection (an alias of the same machine) ----
// The holder of a ControlPath is the first enabled box in the list that resolves to it.

const opsOn = (world, host, from = 0) => world.calls.slice(from).filter((c) => c.host === host).map((c) => c.op);
const O_HOST = 'orders.example.com';
const B_HOST = 'billing.example.com';
const SHARES_O = { state: 'error', error: 'shares a connection with orders' };

test('two enabled boxes on one ssh connection: the first in the list holds it, the second is refused and runs nothing', async () => {
  const { dataDir, world, boxes, up, fwd } = await bench();
  world.alias(B_HOST, O_HOST);
  await fwd.sync(boxes, up);
  expect(fwd.status('o')).toEqual({ state: 'up', installed: true, listening: 0 });
  expect(fwd.status('b')).toEqual({ state: 'error', error: 'shares a connection with orders', installed: null, listening: 0 });
  expect(opsOn(world, B_HOST)).toEqual([]);
  // The holder's ensure cancels any entry billing could have left (the first cancel).
  expect(opsOn(world, O_HOST)).toEqual(['check', 'ensure', 'cancel', 'cancel', 'forward', 'verify']);
  expect(world.box(O_HOST)).toMatchObject({ forwards: [sockOf(dataDir, 'o')], file: true, linked: true });
  expect(fs.existsSync(sockOf(dataDir, 'b'))).toBe(false);
  // The ControlPath is resolved once per box per connection fields.
  expect(world.resolves.sort()).toEqual([B_HOST, O_HOST]);
  for (let i = 0; i < 3; i++) {
    const n = world.calls.length;
    await fwd.sync(boxes, up);
    expect(opsOn(world, O_HOST, n)).toEqual(['check']);
    expect(opsOn(world, B_HOST, n)).toEqual([]);
    expect(fwd.status('b')).toMatchObject(SHARES_O);
  }
  expect(world.resolves).toHaveLength(2);
  // The list order is the rule: listed the other way round, billing would hold.
  const w2 = await bench();
  w2.world.alias(B_HOST, O_HOST);
  await w2.fwd.sync([w2.boxes[1], w2.boxes[0]], w2.up);
  expect(w2.fwd.status('b').state).toBe('up');
  expect(w2.fwd.status('o')).toMatchObject({ state: 'error', error: 'shares a connection with billing' });
  expect(opsOn(w2.world, O_HOST)).toEqual([]);
});

// Puts the holder into its retry hold-off: its master is replaced and the new forward never
// verifies (one cancel for the failed forward, one for billing's possible entry, one on failure).
async function holderFailing(t) {
  t.world.alias(B_HOST, O_HOST);
  await t.fwd.sync(t.boxes, t.up);
  t.world.newMaster(O_HOST);
  t.world.box(O_HOST).curl = false;
  const n = t.world.calls.length;
  await t.fwd.sync(t.boxes, t.up);
  expect(opsOn(t.world, O_HOST, n)).toEqual(['check', 'ensure', 'cancel', 'cancel', 'forward', 'verify', 'cancel']);
  expect(t.fwd.status('o')).toMatchObject({ state: 'error', error: 'not verified' });
  expect(opsOn(t.world, B_HOST, n)).toEqual([]);
  expect(t.fwd.status('b')).toMatchObject(SHARES_O);
}

async function holderRecovers(t) {
  t.world.box(O_HOST).curl = true;
  t.clock.t += 10_000; // past the hold-off
  const n = t.world.calls.length;
  await t.fwd.sync(t.boxes, t.up);
  expect(t.fwd.status('o')).toEqual({ state: 'up', installed: true, listening: 0 });
  expect(t.fwd.status('b')).toMatchObject(SHARES_O);
  expect(opsOn(t.world, B_HOST, n)).toEqual([]);
  expect(t.world.box(O_HOST).forward).toBe(sockOf(t.dataDir, 'o'));
}

test('case A: the master is replaced during the holder\'s hold-off: the other box runs nothing and the holder comes back', async () => {
  const t = await bench();
  await holderFailing(t);
  t.world.newMaster(O_HOST);
  const n = t.world.calls.length;
  await t.fwd.sync(t.boxes, t.up);
  expect(opsOn(t.world, O_HOST, n)).toEqual([]); // held off
  expect(opsOn(t.world, B_HOST, n)).toEqual([]);
  expect(t.fwd.status('b')).toMatchObject(SHARES_O);
  await holderRecovers(t);
});

test('case B: the master dies and the holder\'s first ensure on the fresh one fails: the other box runs nothing', async () => {
  const t = await bench();
  t.world.alias(B_HOST, O_HOST);
  await t.fwd.sync(t.boxes, t.up);
  Object.assign(t.world.box(O_HOST), { pid: null, forwards: [], linked: false, curl: false });
  const n = t.world.calls.length;
  await t.fwd.sync(t.boxes, t.up);
  expect(opsOn(t.world, O_HOST, n)).toEqual(['check', 'ensure', 'cancel', 'cancel', 'forward', 'verify', 'cancel']);
  expect(opsOn(t.world, B_HOST, n)).toEqual([]);
  expect(t.fwd.status('o')).toMatchObject({ state: 'error', error: 'not verified' });
  expect(t.fwd.status('b')).toMatchObject(SHARES_O);
  const n2 = t.world.calls.length;
  await t.fwd.sync(t.boxes, t.up);
  expect(opsOn(t.world, B_HOST, n2)).toEqual([]);
  await holderRecovers(t);
});

test('case C: the holder is in its hold-off and the master is gone: the other box runs nothing (no remote rm)', async () => {
  const t = await bench();
  await holderFailing(t);
  Object.assign(t.world.box(O_HOST), { pid: null, forwards: [], linked: false });
  for (let i = 0; i < 2; i++) {
    const n = t.world.calls.length;
    await t.fwd.sync(t.boxes, t.up);
    expect(opsOn(t.world, B_HOST, n)).toEqual([]);
    expect(t.fwd.status('b')).toMatchObject(SHARES_O);
  }
  await holderRecovers(t);
});

test('the holder unreachable: the other box is still refused and silent', async () => {
  const { world, boxes, fwd } = await bench();
  world.alias(B_HOST, O_HOST);
  const snap = { o: { reachable: false }, b: { reachable: true } };
  for (let i = 0; i < 2; i++) await fwd.sync(boxes, snap);
  expect(fwd.status('o').state).toBe('down');
  expect(fwd.status('b')).toMatchObject(SHARES_O);
  expect(world.calls).toEqual([]);
});

test('the operator enables an earlier box while a later one holds: the later one\'s forward is cancelled once, without the rm, then the earlier one comes up', async () => {
  const { h, dataDir, world, boxes, up, fwd } = await bench();
  world.alias(B_HOST, O_HOST);
  await h.setPolicy('o', { send: false });
  await fwd.sync(boxes, up);
  expect(fwd.status('b').state).toBe('up');
  await h.setPolicy('o', { send: true, sendTo: ['b'] });
  const n = world.calls.length;
  await fwd.sync(boxes, up);
  const seq = world.calls.slice(n).map((c) => `${c.op}@${c.host.split('.')[0]}`);
  expect(seq).toEqual([
    'cancel@billing', // billing's own forward, by its own spec, in the teardown phase
    'check@orders', 'ensure@orders', 'cancel@orders', 'cancel@orders', 'forward@orders', 'verify@orders',
  ]);
  expect(world.calls[n].spec).toBe(`/home/orders/.tmuxifier-mail/sock:${sockOf(dataDir, 'b')}`);
  expect(fwd.status('o').state).toBe('up');
  expect(fwd.status('b')).toMatchObject(SHARES_O);
  expect(world.box(O_HOST).forwards).toEqual([sockOf(dataDir, 'o')]);
  const n2 = world.calls.length;
  await fwd.sync(boxes, up);
  expect(opsOn(world, B_HOST, n2)).toEqual([]); // once
});

test('the holder turned off: no remote rm (billing shares the connection), and billing comes up', async () => {
  const { h, dataDir, world, boxes, up, fwd } = await bench();
  world.alias(B_HOST, O_HOST);
  await fwd.sync(boxes, up);
  await h.setPolicy('o', { send: false });
  const n = world.calls.length;
  await fwd.sync(boxes, up);
  expect(world.calls.slice(n).map((c) => `${c.op}@${c.host.split('.')[0]}`)).toEqual([
    'cancel@orders',
    'check@billing', 'ensure@billing', 'cancel@billing', 'forward@billing', 'verify@billing',
  ]);
  expect(fwd.status('o').state).toBe('off');
  expect(fwd.status('b')).toEqual({ state: 'up', installed: true, listening: 0 });
  expect(world.box(B_HOST).forwards).toEqual([sockOf(dataDir, 'b')]);
});

test('the former holder turned off during its hold-off: no cancel, no rm, and the current holder\'s socket still answers', async () => {
  const { h, dataDir, world, boxes, up, fwd } = await bench();
  world.alias(B_HOST, O_HOST);
  await h.setPolicy('o', { send: false });
  await fwd.sync(boxes, up);
  // billing holds, then its repair fails: it is held off with a forward attempt on record.
  world.newMaster(B_HOST);
  world.box(B_HOST).curl = false;
  await fwd.sync(boxes, up);
  expect(fwd.status('b')).toMatchObject({ state: 'error', error: 'not verified' });
  // The operator turns orders back on: it is first, so it holds.
  world.box(B_HOST).curl = true;
  await h.setPolicy('o', { send: true, sendTo: ['b'] });
  await fwd.sync(boxes, up);
  expect(fwd.status('o').state).toBe('up');
  // ... and turns billing off while billing's hold-off would still run.
  await h.setPolicy('b', { receive: false });
  const n = world.calls.length;
  await fwd.sync(boxes, up);
  expect(opsOn(world, B_HOST, n)).toEqual([]);
  expect(fwd.status('b').state).toBe('off');
  expect(world.box(O_HOST)).toMatchObject({ forwards: [sockOf(dataDir, 'o')], file: true, linked: true });
  expect(await ping(sockOf(dataDir, 'o'), 'abcdef0123456789')).toBe(200);
});

test('a keeper restart with the master alive: the same holder as before, its own entry reissued', async () => {
  const { h, dataDir, world, boxes, up, clock, fwd } = await bench();
  world.alias(B_HOST, O_HOST);
  await fwd.sync(boxes, up);
  await fwd.stopAll(); // a restart: listeners closed, nothing cancelled, the master lives on
  const fwd2 = createAgentMailForward({ run: world.run, policyStore: h.policyStore, hub: h.hub, dataDir, sshOpts: SSH, now: () => clock.t, retryBaseMs: 1000, retryCapMs: 4000 });
  cleanups.push(() => fwd2.stopAll());
  const n = world.calls.length;
  await fwd2.sync(boxes, up);
  expect(opsOn(world, O_HOST, n)).toEqual(['check', 'ensure', 'cancel', 'cancel', 'forward', 'verify']);
  expect(opsOn(world, B_HOST, n)).toEqual([]);
  expect(fwd2.status('o').state).toBe('up');
  expect(fwd2.status('b')).toMatchObject(SHARES_O);
  expect(world.box(O_HOST).forwards).toEqual([sockOf(dataDir, 'o')]);
});

test('a restart after the operator enabled an earlier box: the former holder\'s stale entry is cancelled by the new holder', async () => {
  const { h, dataDir, world, boxes, up, clock, fwd } = await bench();
  world.alias(B_HOST, O_HOST);
  await h.setPolicy('o', { send: false });
  await fwd.sync(boxes, up); // billing holds
  await fwd.stopAll();
  await h.setPolicy('o', { send: true, sendTo: ['b'] }); // while the server was down
  const fwd2 = createAgentMailForward({ run: world.run, policyStore: h.policyStore, hub: h.hub, dataDir, sshOpts: SSH, now: () => clock.t, retryBaseMs: 1000, retryCapMs: 4000 });
  cleanups.push(() => fwd2.stopAll());
  const n = world.calls.length;
  await fwd2.sync(boxes, up);
  const mine = world.calls.slice(n).filter((c) => c.host === O_HOST);
  expect(mine.map((c) => c.op)).toEqual(['check', 'ensure', 'cancel', 'cancel', 'forward', 'verify']);
  expect(mine[2].spec).toBe(`/home/orders/.tmuxifier-mail/sock:${sockOf(dataDir, 'b')}`); // billing's stale entry
  expect(opsOn(world, B_HOST, n)).toEqual([]);
  expect(fwd2.status('o').state).toBe('up');
  expect(world.box(O_HOST).forwards).toEqual([sockOf(dataDir, 'o')]);
});

// ---- fail closed on a ControlPath that does not resolve ----

const NOT_RESOLVED = { state: 'error', error: 'connection not resolved' };

test('a box whose ControlPath does not resolve runs nothing; once resolved it is refused, still having run nothing', async () => {
  const { h, dataDir, world, boxes, up, fwd } = await bench();
  world.alias(B_HOST, O_HOST);
  await h.setPolicy('b', { receive: false });
  await fwd.sync(boxes, up);
  expect(fwd.status('o').state).toBe('up');
  // billing is enabled while its `ssh -G` fails.
  world.resolveFailing.add(B_HOST);
  await h.setPolicy('b', { receive: true, receiveFrom: ['o'] });
  const n = world.calls.length;
  await fwd.sync(boxes, up);
  expect(opsOn(world, B_HOST, n)).toEqual([]);
  expect(fwd.status('b')).toMatchObject(NOT_RESOLVED);
  expect(fs.existsSync(sockOf(dataDir, 'b'))).toBe(false); // no listener opened
  // orders has a verified forward: it carries on, untouched.
  expect(opsOn(world, O_HOST, n)).toEqual(['check']);
  expect(fwd.status('o').state).toBe('up');
  expect(world.box(O_HOST)).toMatchObject({ forwards: [sockOf(dataDir, 'o')], file: true, linked: true });
  expect(await ping(sockOf(dataDir, 'o'), 'abcdef0123456789')).toBe(200);
  // Resolves work again: billing is grouped with orders and refused, having run nothing.
  world.resolveFailing.delete(B_HOST);
  const n2 = world.calls.length;
  await fwd.sync(boxes, up);
  expect(opsOn(world, B_HOST, n2)).toEqual([]);
  expect(fwd.status('b')).toMatchObject(SHARES_O);
  expect(fwd.status('o').state).toBe('up');
});

test('a keeper start with one box unresolved: no forward starts; on the next sync the first-listed box comes up alone', async () => {
  const { dataDir, world, boxes, up, fwd } = await bench();
  world.alias(B_HOST, O_HOST);
  world.resolveFailing.add(B_HOST);
  await fwd.sync(boxes, up);
  expect(world.calls).toEqual([]);
  expect(fwd.status('o')).toMatchObject({ state: 'error', error: "waiting for billing's connection to resolve" });
  expect(fwd.status('b')).toMatchObject(NOT_RESOLVED);
  world.resolveFailing.delete(B_HOST);
  await fwd.sync(boxes, up);
  expect(opsOn(world, B_HOST)).toEqual([]);
  expect(fwd.status('o')).toEqual({ state: 'up', installed: true, listening: 0 });
  expect(fwd.status('b')).toMatchObject(SHARES_O);
  expect(world.box(O_HOST).forwards).toEqual([sockOf(dataDir, 'o')]);
});

test('a verified forward keeps its checks and rechecks through a sync in which a different box is unresolved', async () => {
  const { dataDir, world, boxes, up, clock, fwd } = await bench({ forward: { recheckMs: 1000 } });
  // Two machines: orders and billing are not aliases here.
  await fwd.sync(boxes, up);
  expect(fwd.status('o').state).toBe('up');
  expect(fwd.status('b').state).toBe('up');
  world.resolveFailing.add(B_HOST);
  // A changed address for billing is a cache miss, and it does not resolve.
  world.add('billing2.example.com');
  const moved = [boxes[0], { ...boxes[1], host: 'billing2.example.com' }, boxes[2]];
  world.resolveFailing.add('billing2.example.com');
  clock.t += 1000; // orders is due a recheck
  const n = world.calls.length;
  await fwd.sync(moved, up);
  expect(opsOn(world, O_HOST, n)).toEqual(['check', 'verify']);
  expect(fwd.status('o').state).toBe('up');
  expect(fwd.status('b')).toMatchObject(NOT_RESOLVED);
  // billing ran nothing on either machine, so the old master still has its entry; but billing's
  // listener is closed, so the old machine reaches nothing through it.
  expect(opsOn(world, B_HOST, n)).toEqual([]);
  expect(opsOn(world, 'billing2.example.com', n)).toEqual([]);
  expect(world.box(B_HOST)).toMatchObject({ forwards: [sockOf(dataDir, 'b')], file: true, linked: true });
  expect(await viaBoxSocket(world, B_HOST)).toBe(null);
  // orders, on its own connection, keeps working on the next sync too, and still answers.
  const n2 = world.calls.length;
  await fwd.sync(moved, up);
  expect(world.ops(n2)).toEqual(['check']);
  expect(fwd.status('o')).toEqual({ state: 'up', installed: true, listening: 0 });
  expect(await viaBoxSocket(world, O_HOST)).toBe(200);
});

test('a box re-addressed to a connection that does not resolve stops answering at once; the old forward is cancelled once, when the new address resolves', async () => {
  const { dataDir, world, boxes, up, fwd } = await bench();
  await fwd.sync(boxes, up);
  expect(fwd.status('b').state).toBe('up');
  const local = sockOf(dataDir, 'b');
  expect(await viaBoxSocket(world, B_HOST)).toBe(200);
  // The operator edits billing's host to one whose `ssh -G` fails.
  const NEW_HOST = 'billing2.example.com';
  world.add(NEW_HOST);
  world.resolveFailing.add(NEW_HOST);
  const moved = [boxes[0], { ...boxes[1], host: NEW_HOST }, boxes[2]];
  const n = world.calls.length;
  for (let i = 0; i < 2; i++) {
    await fwd.sync(moved, up);
    // No ssh command of any kind for billing, on the old machine or the new one ...
    expect(opsOn(world, B_HOST, n)).toEqual([]);
    expect(opsOn(world, NEW_HOST, n)).toEqual([]);
    expect(fwd.status('b')).toEqual({ state: 'error', error: 'connection not resolved', installed: true, listening: 0 });
    // ... so the old master still forwards the old machine's socket to billing's local path ...
    expect(world.box(B_HOST)).toMatchObject({ forwards: [local], file: true, linked: true });
    // ... but nothing of this process listens there: the old machine cannot speak as billing.
    expect(fs.existsSync(local)).toBe(false);
    expect(await ping(local, 'abcdef0123456789')).toBe(null);
    expect(await viaBoxSocket(world, B_HOST)).toBe(null);
  }
  // The new address resolves: first the one cancel of the old spec on the old connection, in the
  // teardown phase (before any box's work), then the ensure on the new machine.
  world.resolveFailing.delete(NEW_HOST);
  const n2 = world.calls.length;
  await fwd.sync(moved, up);
  expect(world.calls[n2]).toMatchObject({ op: 'cancel', host: B_HOST, spec: `/home/billing/.tmuxifier-mail/sock:${local}` });
  expect(world.calls.slice(n2).filter((c) => c.host !== O_HOST).map((c) => `${c.op}@${c.host.split('.')[0]}`)).toEqual([
    'cancel@billing',
    'check@billing2', 'ensure@billing2', 'cancel@billing2', 'forward@billing2', 'verify@billing2',
  ]);
  expect(world.box(B_HOST).forwards).toEqual([]);
  expect(world.box(NEW_HOST).forwards).toEqual([sockOf(dataDir, moved[1])]);
  expect(sockOf(dataDir, moved[1])).not.toBe(local);
  expect(fs.existsSync(local)).toBe(false);
  expect(fwd.status('b')).toEqual({ state: 'up', installed: true, listening: 0 });
  expect(await viaBoxSocket(world, B_HOST)).toBe(null);
  expect(await viaBoxSocket(world, NEW_HOST)).toBe(200);
  // Once: nothing more goes to the old connection.
  const n3 = world.calls.length;
  await fwd.sync(moved, up);
  expect(opsOn(world, B_HOST, n3)).toEqual([]);
  expect(opsOn(world, NEW_HOST, n3)).toEqual(['check']);
});

test('a box moved to an unresolved connection and then moved back is ensured again on its old machine', async () => {
  const { dataDir, world, boxes, up, fwd } = await bench();
  await fwd.sync(boxes, up);
  world.resolveFailing.add('billing2.example.com');
  await fwd.sync([boxes[0], { ...boxes[1], host: 'billing2.example.com' }, boxes[2]], up);
  expect(fwd.status('b')).toMatchObject(NOT_RESOLVED);
  expect(await viaBoxSocket(world, B_HOST)).toBe(null);
  // Back on its old address it holds no verified forward: the check alone does not bring it up.
  const n = world.calls.length;
  await fwd.sync(boxes, up);
  expect(opsOn(world, B_HOST, n)).toEqual(['check', 'ensure', 'cancel', 'forward', 'verify']);
  expect(fwd.status('b')).toEqual({ state: 'up', installed: true, listening: 0 });
  expect(world.box(B_HOST).forwards).toEqual([sockOf(dataDir, 'b')]);
  expect(await viaBoxSocket(world, B_HOST)).toBe(200);
});

// Enables more boxes of the bench, each on a machine of its own.
async function enable(t, extra) {
  for (const b of extra) {
    if (!t.world.box(b.host)) t.world.add(b.host);
    if (!t.h.boxes.some((x) => x.id === b.id)) t.h.boxes.push({ id: b.id, label: b.label, sessionName: 'main' });
    await t.h.setPolicy(b.id, { send: true });
  }
}

test('the waiting reason names the unresolved boxes: one, two, then the first two and a count', async () => {
  // A label is any printable text and goes out as it is; a box without one is named by its host.
  const d = { id: 'd', label: 'it\'s <b>&"x"', host: 'd.example.com', sessionName: 'main' };
  const e = { id: 'e', host: 'e.example.com', sessionName: 'main' };
  const C_HOST = 'c.example.com';
  // Five enabled boxes, each on a machine of its own. orders always resolves, has no forward yet,
  // and waits. A resolved ControlPath is cached, so each case fails a subset of the one before.
  const start = async () => {
    const t = await bench();
    await enable(t, [t.boxes[2], d, e]);
    const boxes = [...t.boxes, d, e];
    const waiting = async (failing) => {
      t.world.resolveFailing = new Set(failing);
      await t.fwd.sync(boxes, t.up);
      for (const id of ['o', 'b', 'c', 'd', 'e']) {
        const host = boxes.find((x) => x.id === id).host;
        expect(t.fwd.status(id)).toMatchObject(failing.includes(host) ? NOT_RESOLVED : { state: 'error', error: t.fwd.status('o').error });
      }
      expect(t.world.calls).toEqual([]);
      return t.fwd.status('o').error;
    };
    return waiting;
  };
  let waiting = await start();
  expect(await waiting([B_HOST, C_HOST, d.host, e.host])).toBe("waiting for billing, third and 2 more's connections to resolve");
  expect(await waiting([B_HOST, C_HOST, d.host])).toBe("waiting for billing, third and 1 more's connections to resolve");
  expect(await waiting([B_HOST, C_HOST])).toBe("waiting for billing and third's connections to resolve");
  expect(await waiting([B_HOST])).toBe("waiting for billing's connection to resolve");
  waiting = await start();
  expect(await waiting([d.host, e.host])).toBe('waiting for it\'s <b>&"x" and e.example.com\'s connections to resolve');
  expect(await waiting([e.host])).toBe("waiting for e.example.com's connection to resolve");
});

test('a box held off after a failure of its own keeps showing that failure while it waits', async () => {
  for (const [flaw, reason] of [[{ curl: false }, 'not verified'], [{ forwardFails: true }, 'forward failed']]) {
    const t = await bench();
    const { h, world, boxes, up, clock, fwd } = t;
    await h.setPolicy('b', { receive: false });
    Object.assign(world.box(O_HOST), flaw);
    await fwd.sync(boxes, up);
    expect(fwd.status('o')).toMatchObject({ state: 'error', error: reason });
    // billing is enabled while its `ssh -G` fails, and so is a box with no failure of its own.
    world.resolveFailing.add(B_HOST);
    await h.setPolicy('b', { receive: true, receiveFrom: ['o'] });
    await enable(t, [boxes[2]]);
    const n = world.calls.length;
    await fwd.sync(boxes, up); // within orders' hold-off
    clock.t += 10_000; // past it: only the wait holds orders back now
    await fwd.sync(boxes, up);
    expect(world.ops(n)).toEqual([]);
    expect(fwd.status('o')).toMatchObject({ state: 'error', error: reason });
    expect(fwd.status('c')).toMatchObject({ state: 'error', error: "waiting for billing's connection to resolve" });
    expect(fwd.status('b')).toMatchObject(NOT_RESOLVED);
    // Everything resolves and the flaw is gone: orders retries and comes up.
    world.resolveFailing.delete(B_HOST);
    Object.assign(world.box(O_HOST), { curl: true, forwardFails: false });
    await fwd.sync(boxes, up);
    for (const id of ['o', 'b', 'c']) expect(fwd.status(id)).toEqual({ state: 'up', installed: true, listening: 0 });
  }
});

test('a wait that ends inside a box\'s hold-off leaves that box showing its own failure, not the wait', async () => {
  const t = await bench({ forward: { retryBaseMs: 60_000, retryCapMs: 60_000 } });
  const { h, world, boxes, up, fwd } = t;
  await h.setPolicy('b', { receive: false });
  world.box(O_HOST).curl = false;
  await fwd.sync(boxes, up);
  world.resolveFailing.add(B_HOST);
  await h.setPolicy('b', { receive: true, receiveFrom: ['o'] });
  await fwd.sync(boxes, up);
  world.resolveFailing.delete(B_HOST);
  const n = world.calls.length;
  await fwd.sync(boxes, up);
  expect(opsOn(world, O_HOST, n)).toEqual([]); // still held off
  expect(fwd.status('o')).toMatchObject({ state: 'error', error: 'not verified' });
  expect(fwd.status('b').state).toBe('up');
});

test('a single box whose ControlPath fails to resolve once comes up on the next sync', async () => {
  const { world, boxes, fwd } = await bench();
  world.resolveFailing.add(O_HOST);
  await fwd.sync([boxes[0]], { o: { reachable: true } });
  expect(world.calls).toEqual([]);
  expect(fwd.status('o')).toMatchObject(NOT_RESOLVED);
  world.resolveFailing.delete(O_HOST);
  await fwd.sync([boxes[0]], { o: { reachable: true } });
  expect(world.ops()).toEqual(['check', 'ensure', 'cancel', 'forward', 'verify']);
  expect(fwd.status('o').state).toBe('up');
});

test('a box that cancelled its forward on a failure and is then refused sends exactly one cancel in total', async () => {
  const { h, world, boxes, up, fwd } = await bench();
  world.alias(B_HOST, O_HOST);
  await h.setPolicy('o', { send: false });
  await fwd.sync(boxes, up); // billing holds
  world.newMaster(B_HOST);
  world.box(B_HOST).curl = false;
  const n = world.calls.length;
  await fwd.sync(boxes, up); // its repair fails: the failure cancels its forward
  world.box(B_HOST).curl = true;
  await h.setPolicy('o', { send: true, sendTo: ['b'] }); // orders, earlier in the list, now holds
  await fwd.sync(boxes, up);
  await fwd.sync(boxes, up);
  // The forward billing made in the failing sync is cancelled exactly once, by the failure;
  // the refusal sends nothing. (The cancel before `forward` is the ensure's routine one, sent
  // while that forward did not exist yet.)
  const mine = world.calls.slice(n).filter((c) => c.host === B_HOST);
  expect(mine.map((c) => c.op)).toEqual(['check', 'ensure', 'cancel', 'forward', 'verify', 'cancel']);
  const made = mine.findIndex((c) => c.op === 'forward');
  expect(mine.slice(made).filter((c) => c.op === 'cancel')).toHaveLength(1);
  expect(fwd.status('b')).toMatchObject(SHARES_O);
  expect(fwd.status('o').state).toBe('up');
});
