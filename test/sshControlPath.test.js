import { beforeEach, expect, test } from 'vitest';
import { createControlPathResolver } from '../src/server/sshControlPath.js';
import { sshRun } from '../src/server/sshRun.js';

// The resolver over a recorded `run`, and once over the real `ssh -G` (local, no connection).

const SSH = { controlDir: '/run/cm', sshConfigFile: '/etc/test-ssh-config' };
const BOX = { id: 'b1', label: 'billing', host: '192.168.1.10', user: 'you', port: 22 };

let calls;
let answer;
beforeEach(() => {
  calls = [];
  answer = () => ({ code: 0, stdout: 'user you\nhostname 192.168.1.10\ncontrolpath /run/cm/abc\nport 22\n', stderr: '' });
});
const run = async (argv, opts) => { calls.push({ argv, opts }); return answer(argv); };
const make = (over = {}) => createControlPathResolver({ run, sshOpts: SSH, ...over });

test('answers the path ssh -G names, and asks ssh for nothing but that', async () => {
  expect(await make()(BOX)).toBe('/run/cm/abc');
  expect(calls).toHaveLength(1);
  expect(calls[0].argv).toContain('-G');
  expect(calls[0].argv).toContain('ControlPath=/run/cm/%C');
  expect(calls[0].argv.at(-1)).toBe('you@192.168.1.10');
  expect(calls[0].opts).toEqual({ timeout: 6000 });
});

test('the timeout is the caller\'s', async () => {
  await make({ timeoutMs: 50 })(BOX);
  expect(calls[0].opts).toEqual({ timeout: 50 });
});

test('the answer is kept per box until a connection field changes', async () => {
  const resolve = make();
  await resolve(BOX);
  await resolve({ ...BOX, label: 'renamed' });
  expect(calls).toHaveLength(1);
  let asked = 1;
  for (const change of [{ host: '192.168.1.11' }, { user: 'root' }, { port: 2222 }, { proxyJump: 'jump.example.com' }]) {
    await resolve({ ...BOX, ...change });
    asked += 1;
    expect(calls).toHaveLength(asked);
  }
  await resolve({ ...BOX, id: 'b2' });
  expect(calls).toHaveLength(asked + 1);
});

test('a failure is null, and is asked again', async () => {
  const resolve = make();
  const good = answer;
  const failures = [
    () => ({ code: 255, stdout: 'controlpath /run/cm/abc\n', stderr: 'Bad configuration option' }),
    () => ({ code: 0, stdout: 'user you\n', stderr: '' }),
    () => ({ code: 0, stdout: 'controlpath none\n', stderr: '' }),
    () => ({ code: 0, stdout: 'controlpath \n', stderr: '' }),
    () => null,
    () => { throw new Error('spawn ssh ENOENT'); },
  ];
  for (const failing of failures) {
    answer = failing;
    expect(await resolve(BOX)).toBeNull();
  }
  expect(calls).toHaveLength(failures.length);
  answer = good;
  expect(await resolve(BOX)).toBe('/run/cm/abc');
});

test('no control folder, or a field ssh must not see: null, and nothing is run', async () => {
  expect(await make({ sshOpts: {} })(BOX)).toBeNull();
  expect(await make()({ ...BOX, host: '-oProxyCommand=id' })).toBeNull();
  expect(calls).toEqual([]);
});

test('the real ssh: one path for two names of one connection, another for another port', async () => {
  const resolve = createControlPathResolver({ run: (argv, opts) => sshRun(argv, opts), sshOpts: { controlDir: '/run/cm', sshConfigFile: '/dev/null' } });
  const first = await resolve(BOX);
  expect(first).toMatch(/^\/run\/cm\/\w+$/);
  expect(await resolve({ ...BOX, id: 'b2', label: 'again' })).toBe(first);
  const other = await resolve({ ...BOX, id: 'b3', port: 2222 });
  expect(other).toMatch(/^\/run\/cm\/\w+$/);
  expect(other).not.toBe(first);
});
