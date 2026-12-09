import { test, expect, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildEnsureTmuxRemote } from '../src/server/boxActions.js';

// The config line the Oh My Tmux step writes, against a REAL tmux server: a
// program in a pane prints an OSC 52 and tmux takes it (a paste buffer appears,
// which is the step that also forwards it to the attached terminal). The unit
// tests only prove the line is in the file; this proves tmux reads it and that
// it is the line that makes the difference (the same config without it takes
// nothing).
//
// Isolation, same posture as test/osc7501Tmux.integration.test.js: a private
// server on its own socket name (-L) under a private TMUX_TMPDIR and HOME, and
// a child environment built from scratch, so $TMUX can never point a command at
// the operator's server. A missing tmux fails the suite; it does not skip.

function requireBinary(name) {
  const r = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' });
  const found = (r.stdout || '').trim();
  if (r.status !== 0 || !found) throw new Error(`${name} is not installed; test/tmuxClipboardDefault.integration.test.js needs a real ${name}`);
  return found;
}

const cleanups = [];
afterEach(() => { for (const c of cleanups.splice(0)) c(); });

// A box home after setup's Oh My Tmux step ran over `localConf`.
function homeAfterSetup(localConf) {
  const dir = mkdtempSync(path.join(tmpdir(), 'tmuxifier-clip-'));
  const bin = path.join(dir, 'stubbin');
  mkdirSync(bin);
  mkdirSync(path.join(dir, '.tmux'));
  writeFileSync(path.join(dir, '.tmux', '.tmux.conf'), '# existing\n');
  writeFileSync(path.join(dir, '.tmux.conf.local'), localConf);
  for (const stub of ['tmux', 'git', 'chsh', 'sudo']) writeFileSync(path.join(bin, stub), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  for (const real of ['sed', 'grep']) symlinkSync(requireBinary(real), path.join(bin, real));
  const r = spawnSync('/bin/sh', ['-c', `cd ${JSON.stringify(dir)}\n${buildEnsureTmuxRemote('web', undefined, { installOhMyTmux: true })}`], {
    env: { HOME: dir, PATH: bin }, encoding: 'utf8', timeout: 10000,
  });
  expect(r.status).toBe(0);
  return dir;
}

// Starts a private tmux server on `conf`, prints an OSC 52 from a pane, and
// answers with what tmux then holds in its paste buffer ('' when nothing).
function bufferAfterAppOsc52(home, conf) {
  const tmuxBin = requireBinary('tmux');
  const env = { HOME: home, TMUX_TMPDIR: home, PATH: '/usr/bin:/bin', TERM: 'xterm-256color', SHELL: '/bin/sh' };
  const tmux = (...args) => spawnSync(tmuxBin, ['-L', 'clip', '-f', conf, ...args], { env, encoding: 'utf8', timeout: 10000 });
  cleanups.push(() => { tmux('kill-server'); rmSync(home, { recursive: true, force: true }); });
  expect(tmux('new-session', '-d', '-s', 't', '-x', '80', '-y', '24').status).toBe(0);
  const payload = Buffer.from('copied-by-the-app').toString('base64');
  const script = path.join(home, 'emit.sh');
  writeFileSync(script, `#!/bin/sh\nprintf '\\033]52;c;${payload}\\007'\ntouch ${JSON.stringify(path.join(home, 'emitted'))}\n`, { mode: 0o755 });
  expect(tmux('send-keys', '-t', '=t:', `sh ${script}`, 'Enter').status).toBe(0);
  const end = Date.now() + 8000;
  let buffer = '';
  let emitted = false;
  while (Date.now() < end) {
    emitted = emitted || existsSync(path.join(home, 'emitted'));
    buffer = tmux('show-buffer').stdout;
    if (buffer) break;
    // The escape was printed and tmux has had time to parse it: nothing is coming.
    if (emitted && Date.now() > end - 6500) break;
    spawnSync('sleep', ['0.1']);
  }
  expect(emitted).toBe(true);
  return { buffer, setting: tmux('show-options', '-s', 'set-clipboard').stdout.trim() };
}

test('a pane\'s OSC 52 is taken by a tmux running the config setup wrote', () => {
  const home = homeAfterSetup('set -g mouse on\n# EOF\n');
  const got = bufferAfterAppOsc52(home, path.join(home, '.tmux.conf.local'));
  expect(got.setting).toBe('set-clipboard on');
  expect(got.buffer).toBe('copied-by-the-app');
});

test('the same tmux with its default setting drops it: the written line is what makes the difference', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'tmuxifier-clip-'));
  writeFileSync(path.join(home, 'plain.conf'), 'set -g mouse on\n');
  const got = bufferAfterAppOsc52(home, path.join(home, 'plain.conf'));
  expect(got.setting).toBe('set-clipboard external');
  expect(got.buffer).toBe('');
});
