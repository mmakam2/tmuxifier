import { test, expect, beforeAll, afterAll } from 'vitest';
import { createWorkerBench } from './helpers/workerBench.js';
import { buildSendWheelRemote } from '../src/server/tmuxInject.js';

// The wheel script runs on the BOX, under whatever login shell ssh lands in —
// the fleet's provisioned boxes run zsh, where an unquoted $var does NOT
// word-split. The first version used `set -- $flags` and its mouse gate read
// one giant field, refusing every pane (found live: a claude pane with
// mouse_any=1/sgr=1 got 409). So this suite executes the REAL script under
// each shell against a real, isolated tmux server. zsh is required here the
// way sshd is in localBox.js: skipping silently would restore the coupling
// this suite exists to prevent.
//
// The server is the bench's (workerBench.js): its own socket, HOME and environment, nothing of
// the runner's (#64). `bench` is unset when its set-up failed, so the teardown can reach no tmux.
let bench;

// Condition-based wait: the mouse pane's printf must have been processed by
// tmux before the flags read 1.
async function waitMouseFlags(session, want, ms = 5000) {
  const until = Date.now() + ms;
  for (;;) {
    const got = bench.tmux('display-message', '-p', '-t', `=${session}:`, '#{mouse_any_flag} #{mouse_sgr_flag}').trim();
    if (got === want) return;
    if (Date.now() > until) throw new Error(`mouse flags never became "${want}" (last: "${got}")`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

beforeAll(async () => {
  bench = createWorkerBench({ defaultShell: 'sh' });
  // A pane that turns on button tracking + SGR encoding, then reads forever —
  // the terminal state a Claude Code pane is in.
  bench.tmux('new-session', '-d', '-s', 'mousey', 'printf \'\\033[?1002h\\033[?1006h\'; exec cat');
  bench.tmux('new-session', '-d', '-s', 'plain', 'exec cat');
  await waitMouseFlags('mousey', '1 1');
}, 30_000);

afterAll(() => bench?.cleanup());

for (const shell of ['sh', 'bash', 'zsh']) {
  test(`wheel script under ${shell}: delivers to a mouse pane, exit 93 on a plain one`, () => {
    expect(bench.run(shell, buildSendWheelRemote('mousey', 'up', 2)).code).toBe(0);
    expect(bench.run(shell, buildSendWheelRemote('plain', 'up', 2)).code).toBe(93);
  });
}
