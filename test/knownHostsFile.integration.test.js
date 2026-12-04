import { test, expect, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { setupLocalBox } from './helpers/localBox.js';
import { sshRun } from '../src/server/sshRun.js';
import { buildProbeArgv, isKnownHostsPath } from '../src/server/sshCommand.js';
import { createKnownHosts, runSshKeygen } from '../src/server/knownHosts.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

// The server's own known_hosts against a real ssh, a real sshd and a real ssh-keygen: the
// command-line option is what ssh obeys, over the fixture config's own
// `UserKnownHostsFile /dev/null`, exactly as it overrides an operator's config; the key is
// recorded once; and the forget reaches the same file.

let teardown;
afterEach(async () => { if (teardown) await teardown(); teardown = null; });

const linesOf = async (file) => (await fs.readFile(file, 'utf8')).split('\n').filter(Boolean);

// The real ssh-keygen, but only ever on the test's own file: a forget that lost its `-f <file>`
// would otherwise run against the developer's own ~/.ssh/known_hosts. The guard is also the
// assertion that the wiring holds.
const forgetIn = (file) => createKnownHosts({
  file,
  run: (args) => {
    if (args.length !== 4 || args[2] !== '-f' || args[3] !== file) throw new Error(`refusing ssh-keygen ${JSON.stringify(args)}`);
    return runSshKeygen(args);
  },
});

test('a connection records the box key in the given file, once, and the forget removes it there', async () => {
  const lb = await setupLocalBox();
  teardown = lb.cleanup;
  const file = path.join(lb.tmp, 'server-data', 'known_hosts');
  await fs.mkdir(path.dirname(file), { mode: 0o700 });
  expect(isKnownHostsPath(file)).toBe(true);
  const name = `[127.0.0.1]:${lb.port}`;
  const connect = () => sshRun(
    buildProbeArgv(lb.box, 'printf ok', { sshConfigFile: lb.sshConfigFile, knownHostsFile: file }),
    { env: lb.env },
  );

  const first = await connect();
  expect(first.code).toBe(0);
  expect(first.stdout).toBe('ok');
  let lines = await linesOf(file);
  expect(lines).toHaveLength(1);
  expect(lines[0].startsWith(`${name} `)).toBe(true);

  // A second connection finds the key: nothing is added.
  expect((await connect()).code).toBe(0);
  expect(await linesOf(file)).toEqual(lines);

  // Another address's forget leaves the entry; the box's own removes it.
  const kh = forgetIn(file);
  await kh.forget('127.0.0.1', lb.port + 1);
  expect(await linesOf(file)).toEqual(lines);
  const res = await kh.forget('127.0.0.1', lb.port);
  expect(res).toHaveLength(1);
  expect(res[0].code).toBe(0);
  expect(await linesOf(file)).toEqual([]);

  // And the next connection pins it again (accept-new on an unknown host).
  expect((await connect()).code).toBe(0);
  lines = await linesOf(file);
  expect(lines).toHaveLength(1);
  expect(lines[0].startsWith(`${name} `)).toBe(true);
});

test('a changed key in the given file is refused: the file moved, the rule did not', async () => {
  const lb = await setupLocalBox();
  teardown = lb.cleanup;
  const file = path.join(lb.tmp, 'server-data', 'known_hosts');
  await fs.mkdir(path.dirname(file), { mode: 0o700 });
  // Another machine's key under this box's name. A real key: ssh skips a line it cannot parse,
  // and the box would then be unknown, not changed.
  const other = path.join(lb.tmp, 'server-data', 'other_host_key');
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', '', '-f', other]);
  const [type, blob] = (await fs.readFile(`${other}.pub`, 'utf8')).trim().split(' ');
  await fs.writeFile(file, `[127.0.0.1]:${lb.port} ${type} ${blob}\n`, { mode: 0o600 });
  const before = await fs.readFile(file, 'utf8');
  const res = await sshRun(
    buildProbeArgv(lb.box, 'printf ok', { sshConfigFile: lb.sshConfigFile, knownHostsFile: file }),
    { env: lb.env },
  );
  expect(res.code).not.toBe(0);
  expect(res.stdout).not.toBe('ok');
  expect(res.stderr).toMatch(/REMOTE HOST IDENTIFICATION HAS CHANGED/);
  expect(await fs.readFile(file, 'utf8')).toBe(before);
});

test('a forget before the file exists resolves with a failure and creates nothing', async () => {
  const lb = await setupLocalBox();
  teardown = lb.cleanup;
  const file = path.join(lb.tmp, 'server-data', 'known_hosts');
  await fs.mkdir(path.dirname(file), { mode: 0o700 });
  const res = await forgetIn(file).forget('box.invalid', 22);
  expect(res).toHaveLength(1);
  expect(res[0].code).not.toBe(0);
  // ssh-keygen was looking at the given file, not at a default one.
  expect(res[0].stderr).toContain(file);
  await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
});

// Giving ssh a known-hosts file turns its UpdateHostKeys default OFF (it is on only for the
// default file; `ssh -G` shows the flip), and with it off a box's other host keys are never
// recorded. They always were: a fleet's ~/.ssh/known_hosts holds an ecdsa and an rsa line
// beside most ed25519 ones. So the builders ask for it by name, and a box with two host keys
// is pinned on both, as it is under the default file.
test('a box with two host keys has both recorded in the given file', async () => {
  const lb = await setupLocalBox({ extraHostKeyTypes: ['ecdsa'] });
  teardown = lb.cleanup;
  const file = path.join(lb.tmp, 'server-data', 'known_hosts');
  await fs.mkdir(path.dirname(file), { mode: 0o700 });
  const connect = () => sshRun(
    buildProbeArgv(lb.box, 'printf ok', { sshConfigFile: lb.sshConfigFile, knownHostsFile: file }),
    { env: lb.env },
  );
  const typesOf = async () => (await linesOf(file)).map((l) => l.split(' ')[1]).sort();
  // The first contact records only the key ssh checked: it never takes more keys from a host
  // it has just met ("hostkey not known or explicitly trusted: disabling UpdateHostkeys").
  expect((await connect()).code).toBe(0);
  expect(await typesOf()).toEqual(['ssh-ed25519']);
  // The next connection, to a host it now knows, takes the rest.
  expect((await connect()).code).toBe(0);
  expect(await typesOf()).toEqual(['ecdsa-sha2-nistp256', 'ssh-ed25519']);
  for (const line of await linesOf(file)) expect(line.startsWith(`[127.0.0.1]:${lb.port} `)).toBe(true);
});

// KNOWN_HOSTS_PATH_RE against the real parser: every character the rule lets through reaches
// ssh as one literal file name (`ssh -G` prints the configuration it would use and connects to
// nothing), and the two host-key options read back as given.
test('ssh reads a path the rule allows as one literal file, with UpdateHostKeys on', async () => {
  const file = '/srv/a_b-c.d@e+f,g/Known_Hosts0';
  expect(isKnownHostsPath(file)).toBe(true);
  const argv = buildProbeArgv({ host: 'box.invalid' }, 'true', { sshConfigFile: '/dev/null', knownHostsFile: file });
  const { stdout } = await promisify(execFile)('ssh', ['-G', ...argv]);
  const get = (key) => stdout.split('\n').filter((l) => l.startsWith(`${key} `)).map((l) => l.slice(key.length + 1));
  expect(get('userknownhostsfile')).toEqual([file]);
  expect(get('updatehostkeys')).toEqual(['true']);
  expect(get('stricthostkeychecking')).toEqual(['accept-new']);
});
