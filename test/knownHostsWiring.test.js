import { test, expect } from 'vitest';
import fs from 'node:fs';

// The server's own known_hosts (config.knownHostsFile) only works if EVERY ssh that can make a
// connection is given it: one call site left out would record that box's key in ~/.ssh, which
// the sandboxed unit binds read-only, so the key would be accepted again on every connection
// and never pinned. The modules' own tests exercise one path each; this reads the source so a
// call site added later cannot be forgotten.
const dir = new URL('../src/server/', import.meta.url);
const read = (f) => fs.readFileSync(new URL(f, dir), 'utf8');
const CONNECTING = /\b(buildAttachArgv|buildProbeArgv|buildSetupArgv|buildProvisionArgv)\(/;

// Every call of a connecting builder, in every server module. A call must either name
// knownHostsFile in its own options object, or hand on one of the two option objects known to
// carry it: agentMailForward's `sshOpts` (built in index.js, checked below) and, inside
// sshCommand.js, buildSetupArgv's own `opts`. Anything else fails here, a new module included.
test('every call of a connecting ssh argv builder in src/server passes knownHostsFile on', () => {
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.js'));
  const calls = [];
  for (const f of files) {
    const lines = read(f).split('\n');
    lines.forEach((line, i) => {
      if (!CONNECTING.test(line)) return;
      if (/^\s*(import\b|export function\b|\/\/|\*)/.test(line)) return; // imports, definitions, comments
      if (/^\s*buildSetupArgv,?\s*$/.test(line)) return; // the function itself, handed to setupManager
      const call = lines.slice(i, i + 7).join('\n');
      const inline = /knownHostsFile/.test(call);
      const handedOn = (f === 'agentMailForward.js' && /,\s*sshOpts\)/.test(line))
        || (f === 'sshCommand.js' && /return buildProbeArgv\(box, script, opts\);/.test(line));
      calls.push(`${f}:${i + 1}`);
      expect(inline || handedOn, `${f}:${i + 1} ${line.trim()}`).toBe(true);
    });
  }
  // sessions 2, status 2, boxActions 4, setupManager 1, index 1, agentMailForward 3, sshCommand 1.
  expect(calls.length).toBeGreaterThanOrEqual(14);
  for (const f of ['sessions.js', 'status.js', 'boxActions.js', 'setupManager.js', 'index.js', 'agentMailForward.js']) {
    expect(calls.some((c) => c.startsWith(`${f}:`)), f).toBe(true);
  }
});

test('no server module starts ssh except through sshRun.js and the terminal pty', () => {
  const offenders = [];
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.js'))) {
    if (f === 'sshRun.js' || f === 'sessions.js') continue;
    if (/\b(spawn|execFile|exec|spawnSync|execFileSync)\(\s*['"`](ssh|scp|sftp)['"`]/.test(read(f))) offenders.push(f);
  }
  expect(offenders).toEqual([]);
});

test('index.js hands knownHostsFile to every place it hands sshConfigFile, and to the forget', () => {
  const src = read('index.js');
  const count = (re) => (src.match(re) || []).length;
  expect(count(/sshConfigFile: config\.sshConfigFile/g)).toBeGreaterThanOrEqual(6);
  expect(count(/knownHostsFile: config\.knownHostsFile/g)).toBe(count(/sshConfigFile: config\.sshConfigFile/g));
  expect(src).toMatch(/createKnownHosts\(\{ file: config\.knownHostsFile \}\)/);
});

test('index.js seeds the file before anything that can run ssh is built', () => {
  const src = read('index.js');
  const seed = src.indexOf('seedKnownHosts({');
  expect(seed).toBeGreaterThan(0);
  for (const builder of ['createSessionManager(', 'createBoxActions(', 'createStatusChecker(', 'createSetupManager(']) {
    expect(src.indexOf(builder), builder).toBeGreaterThan(seed);
  }
});
