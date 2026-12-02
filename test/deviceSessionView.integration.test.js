import { test, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setupLocalBox } from './helpers/localBox.js';
import { buildServer } from '../src/server/server.js';
import { createStore } from '../src/server/store.js';
import { createDeviceStore } from '../src/server/deviceStore.js';
import { createPasskeyStore } from '../src/server/passkeyStore.js';
import { createBoxActions } from '../src/server/boxActions.js';
import { createStatusChecker } from '../src/server/status.js';
import { createSessionManager } from '../src/server/sessions.js';
import { sshRun, sshRunStdin } from '../src/server/sshRun.js';
import { hashPassword } from '../src/server/auth.js';

// test/deviceSessionView.test.js with nothing faked between the route and tmux:
// a real sshd, a real (private) tmux server, the real capture, send-keys, status
// probe and the real sizing client. The box holds its own session and a worker's.

const WORKER = 'worker-site-1';
let lb, app, dir, store, box, boxActions, checker, mgr, deviceStore, snapshot = {};

const tmux = (cmd) => boxActions.execCommand(box, cmd);
const hasSession = async (name) => (await tmux(`tmux has-session -t '=${name}' 2>/dev/null && echo yes || echo no`)).stdout.trim();
async function readBox() { snapshot = { [box.id]: await checker.checkBox(box) }; }

beforeAll(async () => {
  lb = await setupLocalBox();
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tmuxifier-viewint-'));
  store = createStore({ dataDir: dir });
  box = await store.addBox({ host: lb.box.host, label: 'local', sessionName: lb.session });
  const run = (argv, opts) => sshRun(argv, { ...opts, env: lb.env });
  boxActions = createBoxActions({
    run, runStdin: (argv, input, opts) => sshRunStdin(argv, input, { ...opts, env: lb.env }),
    hostKeyPolicy: 'accept-new', sshConfigFile: lb.sshConfigFile,
  });
  checker = createStatusChecker({ run: (argv) => sshRun(argv, { env: lb.env }), sshConfigFile: lb.sshConfigFile });
  mgr = createSessionManager({ sshConfigFile: lb.sshConfigFile, spawnEnv: lb.env, graceSeconds: 1 });
  // Each session's pane says which one it is, and `cat` echoes what is typed into it.
  for (const name of [lb.session, WORKER]) {
    const mk = await tmux(`tmux new-session -d -s ${name} 'echo screen-of-${name}; exec cat'`);
    expect(mk.code).toBe(0);
  }
  deviceStore = createDeviceStore({ dataDir: dir });
  app = buildServer({
    config: {
      bindAddress: '127.0.0.1', port: 0, hostKeyPolicy: 'accept-new', graceSeconds: 45,
      passwordHash: await hashPassword('pw'), cookieSecret: 'test-secret', dataDir: dir,
      localShell: 'none', configPath: path.join(dir, 'config.json'),
    },
    store, sessions: mgr, boxActions, deviceStore, statusChecker: checker,
    statusPoller: { getSnapshot: () => snapshot },
    setupManager: { currentForBox: () => null },
    passkeyStore: createPasskeyStore({ dataDir: dir }),
  });
}, 90_000);

afterAll(async () => {
  try { mgr?.closeGroup(box.id); } catch {}
  try { if (app) await app.close(); }
  finally {
    try {
      if (boxActions && lb) for (const name of [lb.session, WORKER]) await tmux(`tmux kill-session -t '=${name}'`).catch(() => {});
    } finally { if (lb) await lb.cleanup(); }
  }
});

async function browser() {
  const res = await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'pw' } });
  const c = res.cookies.find((x) => x.name === 'tmuxifier_session');
  return { cookie: `${c.name}=${c.value}` };
}
const pane = (h, q = '') => app.inject({ method: 'GET', url: `/api/boxes/${box.id}/pane${q}`, headers: h });

test('a phone that opens a worker\'s session reads and types there, the box keeps its default, and the worker\'s end brings the phone back', async () => {
  const enrolled = (await app.inject({ method: 'POST', url: '/api/devices/enroll', payload: { password: 'pw', name: 'Fold' } })).json();
  const phone = { authorization: `Bearer ${enrolled.token}` };
  const b = await browser();

  // The app's jump to a worker's agent: its first step is this PATCH.
  const sw = await app.inject({ method: 'PATCH', url: `/api/boxes/${box.id}`, headers: phone, payload: { sessionName: WORKER } });
  expect(sw.statusCode).toBe(200);
  expect(sw.json().sessionName).toBe(WORKER);
  expect((await store.getBox(box.id)).sessionName).toBe(lb.session);

  // Sized, as the app asks: the real invisible client attaches to the worker's session.
  const mine = await pane(phone, '?cols=60&rows=30');
  expect(mine.statusCode).toBe(200);
  expect(mine.json().sessionName).toBe(WORKER);
  expect(mine.json().content).toContain(`screen-of-${WORKER}`);
  const theirs = await pane(b);
  expect(theirs.json().sessionName).toBe(lb.session);
  expect(theirs.json().content).toContain(`screen-of-${lb.session}`);
  expect(theirs.json().content).not.toContain(WORKER);

  // What the phone types lands in the worker's pane, and only there.
  const sent = await app.inject({ method: 'POST', url: `/api/boxes/${box.id}/keys`, headers: phone, payload: { text: 'typed-from-the-phone' } });
  expect(sent.statusCode).toBe(200);
  await app.inject({ method: 'POST', url: `/api/boxes/${box.id}/keys`, headers: phone, payload: { key: 'Enter' } });
  await expect.poll(async () => (await pane(phone)).json().content, { timeout: 10000 }).toContain('typed-from-the-phone');
  expect((await pane(b)).json().content).not.toContain('typed-from-the-phone');

  // The worker ends. Until the box has been read again nothing is concluded.
  expect((await tmux(`tmux kill-session -t '=${WORKER}'`)).code).toBe(0);
  expect((await pane(phone)).statusCode).toBe(502);
  expect({ ...(await deviceStore.views(enrolled.id)) }).toEqual({ [box.id]: WORKER });
  await readBox();
  const back = await pane(phone, '?cols=60&rows=30');
  expect(back.statusCode).toBe(200);
  expect(back.json().sessionName).toBe(lb.session);
  expect(back.json().content).toContain(`screen-of-${lb.session}`);
  expect(await deviceStore.views(enrolled.id)).toEqual({});

  // And neither the read, the sizing client nor the keys put the ended session back.
  await new Promise((r) => setTimeout(r, 2500));
  expect(await hasSession(WORKER)).toBe('no');
  expect(await hasSession(lb.session)).toBe('yes');
  expect((await store.getBox(box.id)).sessionName).toBe(lb.session);
}, 60_000);
