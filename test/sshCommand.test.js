import { test, expect } from 'vitest';
import { buildAttachArgv, buildProbeArgv, buildSetupArgv, buildProvisionArgv, buildControlExitArgv, buildControlCheckArgv, buildControlPathArgv, buildControlForwardArgv, buildControlCancelArgv, sanitizeSession, PANE_ID_RE, ATTACH_NO_SESSION_EXIT, terminalOwnsSession, isKnownHostsPath, KNOWN_HOSTS_PATH_RE } from '../src/server/sshCommand.js';

test('buildAttachArgv does not expose an unused size parameter', () => {
  expect(buildAttachArgv).toHaveLength(2);
});

test('sanitizeSession strips unsafe chars', () => {
  expect(sanitizeSession('we b;rm -rf/')).toBe('we-b-rm--rf-');
  expect(sanitizeSession('')).toBe('web');
});

test('buildAttachArgv: alias-only box', () => {
  const argv = buildAttachArgv({ host: 'prod' }, 'web');
  expect(argv).toEqual([
    '-tt',
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'ConnectTimeout=10',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    'prod',
    'tmux -u new-session -A -s web',
  ]);
});

// `-D` (detach every other client) was correct while Tmuxifier mirrored ONE
// `tmux attach` to every browser: there was only ever one client, and the flag
// stopped a stale one from holding the session. Now each viewer gets its own
// attach so tmux can size each client's screen independently, and `-D` would
// make every newly opened browser kick off the machine you just walked away
// from. Sizing across clients is tmux's own `window-size` option, whose default
// (`latest`, tmux 3.1+) is exactly "the most recently used client wins".
test('buildAttachArgv: no -D, so a second viewer does not detach the first', () => {
  const remote = buildAttachArgv({ host: 'prod' }, 'web').at(-1);
  expect(remote).toBe('tmux -u new-session -A -s web');
  expect(remote).not.toContain('-D');
});

test('buildAttachArgv: tmux is launched with -u so glyphs survive a C/POSIX box locale', () => {
  // Without -u, tmux down-converts non-ASCII (Claude Code spinner/checkboxes) to
  // `_` when writing to a client whose locale is not UTF-8 (SSH does not forward
  // locale). The flag must precede the tmux subcommand.
  const argv = buildAttachArgv({ host: 'prod' }, 'web');
  expect(argv[argv.length - 1]).toMatch(/^tmux -u new-session\b/);
});

test('buildAttachArgv: includes a ConnectTimeout so opening a down box fails fast (not a ~2min hang)', () => {
  const argv = buildAttachArgv({ host: 'prod' }, 'web');
  expect(argv).toContain('ConnectTimeout=10');
});

test('buildAttachArgv: user/port/proxyJump and policy override', () => {
  const argv = buildAttachArgv(
    { host: 'h', user: 'me', port: 2222, proxyJump: 'bastion' },
    'web',
    { hostKeyPolicy: 'yes' },
  );
  expect(argv).toContain('-J');
  expect(argv[argv.indexOf('-J') + 1]).toBe('bastion');
  expect(argv).toContain('-p');
  expect(argv[argv.indexOf('-p') + 1]).toBe('2222');
  expect(argv).toContain('me@h');
  expect(argv).toContain('StrictHostKeyChecking=yes');
});

test('buildAttachArgv: startupCommand is single-quoted for the remote shell', () => {
  const argv = buildAttachArgv({ host: 'h', startupCommand: "echo 'hi'" }, 'web');
  expect(argv[argv.length - 1]).toBe("tmux -u new-session -A -s web 'echo '\\''hi'\\'''");
});

test('buildProbeArgv: batch mode, no PTY, carries remote cmd', () => {
  const argv = buildProbeArgv({ host: 'prod' }, 'tmux ls');
  expect(argv).toContain('-o');
  expect(argv).toContain('BatchMode=yes');
  expect(argv).not.toContain('-tt');
  expect(argv[argv.length - 1]).toBe('tmux ls');
  expect(argv[argv.length - 2]).toBe('prod');
});

test('buildAttachArgv rejects flag-smuggling host', () => {
  expect(() => buildAttachArgv({ host: '-oProxyCommand=touch /tmp/pwn' }, 'web'))
    .toThrow(/unsafe ssh host/);
});
test('buildAttachArgv rejects unsafe user', () => {
  expect(() => buildAttachArgv({ host: 'h', user: '-x' }, 'web'))
    .toThrow(/unsafe ssh user/);
});
test('buildAttachArgv rejects unsafe proxyJump', () => {
  expect(() => buildAttachArgv({ host: 'h', proxyJump: '-x' }, 'web'))
    .toThrow(/unsafe ssh proxyJump/);
});
test('buildAttachArgv rejects out-of-range port', () => {
  expect(() => buildAttachArgv({ host: 'h', port: 99999 }, 'web'))
    .toThrow(/unsafe ssh port/);
});
test('buildProbeArgv rejects flag-smuggling host', () => {
  expect(() => buildProbeArgv({ host: '-oProxyCommand=x' }, 'tmux ls'))
    .toThrow(/unsafe ssh host/);
});
test('buildAttachArgv: sshConfigFile prepends -F', () => {
  const argv = buildAttachArgv({ host: 'h' }, 'web', { sshConfigFile: '/tmp/cfg' });
  expect(argv.slice(0, 2)).toEqual(['-F', '/tmp/cfg']);
  expect(argv).toContain('-tt');
});
test('buildProbeArgv: sshConfigFile prepends -F', () => {
  const argv = buildProbeArgv({ host: 'h' }, 'tmux ls', { sshConfigFile: '/tmp/cfg' });
  expect(argv.slice(0, 2)).toEqual(['-F', '/tmp/cfg']);
});

test('buildProbeArgv: controlDir enables connection multiplexing', () => {
  const argv = buildProbeArgv({ host: 'h' }, 'tmux ls', { controlDir: '/run/cm' });
  expect(argv).toContain('ControlMaster=auto');
  expect(argv).toContain('ControlPath=/run/cm/%C');
  expect(argv.some((a) => a.startsWith('ControlPersist='))).toBe(true);
});

test('buildAttachArgv: controlDir multiplexing shares the probe ControlPath', () => {
  const probe = buildProbeArgv({ host: 'h', user: 'me', port: 22 }, 'tmux ls', { controlDir: '/run/cm' });
  const attach = buildAttachArgv({ host: 'h', user: 'me', port: 22 }, 'web', { controlDir: '/run/cm' });
  // %C is a hash of the connection params, so an identical token in both means
  // the probe reuses the master connection the live terminal already opened.
  expect(attach).toContain('ControlPath=/run/cm/%C');
  expect(probe).toContain('ControlPath=/run/cm/%C');
  expect(attach).toContain('ControlMaster=auto');
});

test('no control options without controlDir (backward compatible)', () => {
  expect(buildProbeArgv({ host: 'h' }, 'tmux ls').join(' ')).not.toContain('ControlMaster');
  expect(buildAttachArgv({ host: 'h' }, 'web').join(' ')).not.toContain('ControlMaster');
});

test('buildProvisionArgv constructs ssh -tt with the script', () => {
  const argv = buildProvisionArgv(
    { host: 'h1', user: 'deploy', port: 2222, proxyJump: 'gw' },
    'echo hi',
    { hostKeyPolicy: 'accept-new', sshConfigFile: '/tmp/cfg', controlDir: '/tmp/cm' },
  );
  expect(argv).toContain('-tt');
  expect(argv).toContain('-o');
  expect(argv).toContain('StrictHostKeyChecking=accept-new');
  expect(argv).toContain('-o');
  expect(argv).toContain('ConnectTimeout=6');
  expect(argv).toContain('-J');
  expect(argv).toContain('gw');
  expect(argv).toContain('-p');
  expect(argv).toContain('2222');
  expect(argv).toContain('deploy@h1');
  expect(argv[argv.length - 1]).toBe('echo hi');
  expect(argv[0]).toBe('-F'); // sshConfigFile goes first
  expect(argv[1]).toBe('/tmp/cfg');
});

test('buildProvisionArgv minimal box', () => {
  const argv = buildProvisionArgv({ host: 'h1' }, 'id');
  expect(argv).toContain('-tt');
  expect(argv).not.toContain('-J');
  expect(argv).not.toContain('-p');
  expect(argv[argv.length - 2]).toBe('h1');
  expect(argv[argv.length - 1]).toBe('id');
});

test('buildControlExitArgv: targets the box master socket with -O exit', () => {
  const argv = buildControlExitArgv({ host: 'h', user: 'me', port: 2222 }, { controlDir: '/run/cm' });
  // Same ControlPath token the attach/probe use, so %C hashes to the same socket.
  expect(argv).toContain('ControlPath=/run/cm/%C');
  expect(argv).toContain('-O');
  expect(argv[argv.indexOf('-O') + 1]).toBe('exit');
  expect(argv).toContain('me@h');
  expect(argv).toContain('-p');
  expect(argv[argv.indexOf('-p') + 1]).toBe('2222');
  // It must not authenticate (it only talks to the local control socket).
  expect(argv).not.toContain('BatchMode=yes');
  expect(argv).not.toContain('-tt');
});

test('buildControlExitArgv: returns null when multiplexing is off', () => {
  expect(buildControlExitArgv({ host: 'h' }, {})).toBeNull();
});

test('buildControlExitArgv: sshConfigFile prepends -F', () => {
  const argv = buildControlExitArgv({ host: 'h' }, { controlDir: '/run/cm', sshConfigFile: '/tmp/cfg' });
  expect(argv.slice(0, 2)).toEqual(['-F', '/tmp/cfg']);
});

test('buildControlExitArgv: rejects flag-smuggling host', () => {
  expect(() => buildControlExitArgv({ host: '-oProxyCommand=x' }, { controlDir: '/run/cm' }))
    .toThrow(/unsafe ssh host/);
});

test('buildControlCheckArgv: targets the box master socket with -O check', () => {
  const argv = buildControlCheckArgv({ host: 'h', user: 'me', port: 2222 }, { controlDir: '/run/cm' });
  expect(argv).toContain('ControlPath=/run/cm/%C');
  expect(argv).toContain('-O');
  expect(argv[argv.indexOf('-O') + 1]).toBe('check');
  expect(argv).toContain('me@h');
  expect(argv).toContain('-p');
  expect(argv[argv.indexOf('-p') + 1]).toBe('2222');
  // It must not authenticate (it only talks to the local control socket).
  expect(argv).not.toContain('BatchMode=yes');
  expect(argv).not.toContain('-tt');
});

test('buildControlCheckArgv: returns null when multiplexing is off', () => {
  expect(buildControlCheckArgv({ host: 'h' }, {})).toBeNull();
});

test('buildControlCheckArgv: rejects flag-smuggling host', () => {
  expect(() => buildControlCheckArgv({ host: '-oProxyCommand=x' }, { controlDir: '/run/cm' }))
    .toThrow(/unsafe ssh host/);
});

test('buildControlPathArgv: runs ssh -G to resolve the concrete %C socket path', () => {
  const argv = buildControlPathArgv({ host: 'h', user: 'me', port: 2222, proxyJump: 'gw' }, { controlDir: '/run/cm' });
  expect(argv).toContain('-G');
  // The same ControlPath token attach/probe use, so -G resolves %C to the same socket.
  expect(argv).toContain('ControlPath=/run/cm/%C');
  expect(argv).toContain('me@h');
  // proxyJump and port must be present so %C (which hashes %j and %p) matches.
  expect(argv).toContain('-J');
  expect(argv[argv.indexOf('-J') + 1]).toBe('gw');
  expect(argv).toContain('-p');
  expect(argv[argv.indexOf('-p') + 1]).toBe('2222');
});

test('buildControlPathArgv: returns null when multiplexing is off', () => {
  expect(buildControlPathArgv({ host: 'h' }, {})).toBeNull();
});

test('buildControlPathArgv: sshConfigFile prepends -F', () => {
  const argv = buildControlPathArgv({ host: 'h' }, { controlDir: '/run/cm', sshConfigFile: '/tmp/cfg' });
  expect(argv.slice(0, 2)).toEqual(['-F', '/tmp/cfg']);
});

test('buildControlPathArgv: rejects flag-smuggling host', () => {
  expect(() => buildControlPathArgv({ host: '-oProxyCommand=x' }, { controlDir: '/run/cm' }))
    .toThrow(/unsafe ssh host/);
});

test('buildProbeArgv: includes ServerAlive keepalive so a probe-established master cannot wedge forever', () => {
  const argv = buildProbeArgv({ host: 'h' }, 'tmux ls');
  expect(argv).toContain('ServerAliveInterval=15');
  expect(argv).toContain('ServerAliveCountMax=3');
});

test('buildSetupArgv is non-interactive: BatchMode on, no -tt, script last', () => {
  const argv = buildSetupArgv({ host: 'prod' }, 'echo hi');
  expect(argv).not.toContain('-tt');
  expect(argv).toContain('BatchMode=yes');
  expect(argv[argv.length - 1]).toBe('echo hi');
  expect(argv[argv.length - 2]).toBe('prod');
});

test('buildSetupArgv validates box fields (command-injection guard)', () => {
  expect(() => buildSetupArgv({ host: '-oProxyCommand=evil' }, 'x')).toThrow();
});

const FWD_BOX = { host: 'h', user: 'me', port: 2222 };
const FWD_REMOTE = '/home/me/.tmuxifier-mail/sock';
const FWD_LOCAL = '/srv/data/mail/abc.sock';

test('buildControlForwardArgv: -O forward with -R remote:local on the box master socket', () => {
  const argv = buildControlForwardArgv(FWD_BOX, FWD_REMOTE, FWD_LOCAL, { controlDir: '/run/cm' });
  expect(argv[argv.indexOf('-O') + 1]).toBe('forward');
  expect(argv[argv.indexOf('-R') + 1]).toBe('/home/me/.tmuxifier-mail/sock:/srv/data/mail/abc.sock');
  expect(argv).toContain('ControlPath=/run/cm/%C'); expect(argv).not.toContain('BatchMode=yes');
  expect(argv.at(-1)).toBe('me@h');
  expect(argv[argv.indexOf('-p') + 1]).toBe('2222');
});

test('buildControlCancelArgv mirrors it with cancel', () => {
  const opts = { controlDir: '/run/cm', sshConfigFile: '/tmp/cfg' };
  const box = { ...FWD_BOX, proxyJump: 'gw' };
  const fwd = buildControlForwardArgv(box, FWD_REMOTE, FWD_LOCAL, opts);
  const cancel = buildControlCancelArgv(box, FWD_REMOTE, FWD_LOCAL, opts);
  expect(cancel).toEqual(fwd.map((a) => (a === 'forward' ? 'cancel' : a)));
  expect(cancel).toEqual([
    '-F', '/tmp/cfg',
    '-o', 'ControlPath=/run/cm/%C',
    '-J', 'gw',
    '-p', '2222',
    '-O', 'cancel',
    '-R', `${FWD_REMOTE}:${FWD_LOCAL}`,
    'me@h',
  ]);
});

test('both return null without a control dir and throw on an unsafe host', () => {
  expect(buildControlForwardArgv(FWD_BOX, FWD_REMOTE, FWD_LOCAL, {})).toBeNull();
  expect(buildControlCancelArgv(FWD_BOX, FWD_REMOTE, FWD_LOCAL)).toBeNull();
  for (const build of [buildControlForwardArgv, buildControlCancelArgv]) {
    expect(() => build({ host: '-oProxyCommand=x' }, FWD_REMOTE, FWD_LOCAL, { controlDir: '/run/cm' })).toThrow(/unsafe ssh host/);
    // The box is checked even when multiplexing is off.
    expect(() => build({ host: 'a b' }, FWD_REMOTE, FWD_LOCAL, {})).toThrow(/unsafe ssh host/);
  }
});

test('a remote path with a space, a colon, "..", or over 100 characters is refused; so is a relative or colon-bearing local path', () => {
  const opts = { controlDir: '/run/cm' };
  const longest = `/${'a'.repeat(100)}`;
  for (const build of [buildControlForwardArgv, buildControlCancelArgv]) {
    expect(build(FWD_BOX, longest, FWD_LOCAL, opts)).toContain(`${longest}:${FWD_LOCAL}`);
    for (const bad of [
      '/home/my user/.tmuxifier-mail/sock',
      '/home/me:x/.tmuxifier-mail/sock',
      '/home/me/../root/.tmuxifier-mail/sock',
      `/${'a'.repeat(101)}`,
      'home/me/.tmuxifier-mail/sock',
      '',
      '/home/me/$(id)/sock',
      undefined,
    ]) {
      expect(() => build(FWD_BOX, bad, FWD_LOCAL, opts)).toThrow('unsafe forward path');
    }
    for (const bad of ['data/mail/abc.sock', '/srv/da:ta/mail/abc.sock', '', null]) {
      expect(() => build(FWD_BOX, FWD_REMOTE, bad, opts)).toThrow('unsafe forward path');
    }
  }
});

test('PANE_ID_RE accepts a tmux pane id and nothing else', () => {
  for (const ok of ['%0', '%123456789']) expect(PANE_ID_RE.test(ok)).toBe(true);
  for (const bad of ['%', '%1234567890', '12', '%1a', '@1', '%1\n', '', ' %1', '%-1']) expect(PANE_ID_RE.test(bad)).toBe(false);
});

// --- attach-only: a session the terminal does not own is never created --------
test('buildAttachArgv attachOnly: attaches by exact target and never creates', () => {
  const remote = buildAttachArgv({ host: 'prod', startupCommand: 'htop' }, 'worker-site-1', { attachOnly: true }).at(-1);
  expect(remote).not.toContain('new-session');
  expect(remote).not.toContain('htop'); // a startup command belongs to a session being created
  expect(remote).toContain("has-session -t '=worker-site-1'");
  expect(remote).toContain("attach-session -t '=worker-site-1'");
  expect(remote).toContain(`exit ${ATTACH_NO_SESSION_EXIT}`);
  expect(remote).toContain('tmux -u attach-session'); // glyphs survive a C/POSIX locale here too
  expect(remote).not.toMatch(/\s-D\b/);
});

test('buildAttachArgv attachOnly: an explicit name is validated, never rewritten', () => {
  expect(() => buildAttachArgv({ host: 'prod' }, 'bad name', { attachOnly: true })).toThrow(/session/i);
  expect(() => buildAttachArgv({ host: 'prod' }, "x'; rm -rf ~; '", { attachOnly: true })).toThrow(/session/i);
  expect(() => buildAttachArgv({ host: 'prod' }, '', { attachOnly: true })).toThrow(/session/i);
});

test('buildAttachArgv without attachOnly is unchanged: new-session -A', () => {
  expect(buildAttachArgv({ host: 'prod' }, 'web').at(-1)).toBe('tmux -u new-session -A -s web');
  expect(buildAttachArgv({ host: 'prod' }, 'web', { attachOnly: false }).at(-1)).toBe('tmux -u new-session -A -s web');
});

test('terminalOwnsSession: the configured session and its duplicates, nothing else', () => {
  expect(terminalOwnsSession('web', 'web')).toBe(true);
  expect(terminalOwnsSession('web', 'web-2')).toBe(true);
  expect(terminalOwnsSession('web', 'web-17')).toBe(true);
  expect(terminalOwnsSession(undefined, 'web')).toBe(true); // an absent name is the store's default
  expect(terminalOwnsSession('', 'web-2')).toBe(true);
  expect(terminalOwnsSession('web', 'web-1')).toBe(false);  // duplicates start at 2
  expect(terminalOwnsSession('web', 'web-02')).toBe(false);
  expect(terminalOwnsSession('web', 'web-')).toBe(false);
  expect(terminalOwnsSession('web', 'web-2-2')).toBe(false);
  expect(terminalOwnsSession('web', 'worker-site-1')).toBe(false);
  expect(terminalOwnsSession('web', 'worker-site-2')).toBe(false);
  expect(terminalOwnsSession('web', 'dev')).toBe(false);
  expect(terminalOwnsSession('web', 'webx-2')).toBe(false);
  expect(terminalOwnsSession('web', undefined)).toBe(false);
  // A box whose own session is a worker's still owns it, and its duplicates.
  expect(terminalOwnsSession('worker-site-1', 'worker-site-1')).toBe(true);
  expect(terminalOwnsSession('worker-site-1', 'worker-site-1-2')).toBe(true);
  expect(terminalOwnsSession('worker-site-1', 'worker-site-2')).toBe(false);
});

// The browser picks a duplicate pane's session name (duplicateSession.ts) and
// the server decides whether the terminal may create it: one naming rule,
// spelled twice, pinned together here, the 64-character trim included.
test('terminalOwnsSession accepts every name chooseDuplicateSession can mint', async () => {
  const { chooseDuplicateSession } = await import('../src/web/duplicateSession.ts');
  for (const configured of ['web', 'a', 'x'.repeat(62), 'x'.repeat(63), 'x'.repeat(64)]) {
    const live = [configured];
    for (let i = 0; i < 12; i += 1) {
      const name = chooseDuplicateSession(configured, live, []);
      expect(terminalOwnsSession(configured, name), `${configured.length} chars -> ${name}`).toBe(true);
      live.push(name);
    }
  }
});

// The browser's own copy of the rule (what Reconnect asks: is this a duplicate
// pane's session?) is the server's minus the configured name itself.
test('isDuplicateSessionName is terminalOwnsSession without the configured name', async () => {
  const { isDuplicateSessionName } = await import('../src/web/duplicateSession.ts');
  const names = ['web', 'web-1', 'web-2', 'web-02', 'web-17', 'web-2-2', 'webx-2', 'web-', 'dev', 'worker-site-1',
    'worker-site-1-2', 'worker-site-2', 'a-2', 'x'.repeat(62) + '-2', 'x'.repeat(61) + '-12', 'x'.repeat(64)];
  for (const configured of ['web', 'a', 'worker-site-1', 'x'.repeat(62), 'x'.repeat(63), 'x'.repeat(64)]) {
    for (const name of names) {
      expect(isDuplicateSessionName(configured, name), `${configured} / ${name}`)
        .toBe(name !== configured && terminalOwnsSession(configured, name));
    }
  }
});

// --- the server's own known_hosts file (user-manager mode) ---

const KH = '/srv/t/data/known_hosts';
const KH_OPT = `UserKnownHostsFile=${KH}`;
const CONNECTING = [
  ['buildAttachArgv', (box, opts) => buildAttachArgv(box, 'web', opts)],
  ['buildProbeArgv', (box, opts) => buildProbeArgv(box, 'true', opts)],
  ['buildSetupArgv', (box, opts) => buildSetupArgv(box, 'echo hi', opts)],
  ['buildProvisionArgv', (box, opts) => buildProvisionArgv(box, 'echo hi', opts)],
];
const KH_BOXES = [
  [{ host: 'prod' }, {}],
  [{ host: 'box.example.com', user: 'u', port: 2222, proxyJump: 'jump.example.com' }, { sshConfigFile: '/srv/t/ssh_config', controlDir: '/srv/t/data/cm', controlPersist: 60, hostKeyPolicy: 'yes' }],
];

test('isKnownHostsPath: an absolute path of plain characters, nothing ssh would expand or split', () => {
  for (const ok of ['/opt/tmuxifier/data/known_hosts', '/srv/a_b-c.d@e+f,g/known_hosts']) {
    expect(isKnownHostsPath(ok), ok).toBe(true);
  }
  for (const bad of ['data/known_hosts', '~/x', '/a b/k', '/a%b/k', '/a${HOME}/k', '/a"b/k', "/a'b/k", '/a\nb', '/a\tb', '/a=b', '/a:b', '', undefined, null, 42]) {
    expect(isKnownHostsPath(bad), JSON.stringify(bad)).toBe(false);
  }
  expect(KNOWN_HOSTS_PATH_RE.test('/opt/tmuxifier/data/known_hosts')).toBe(true);
});

for (const [name, build] of CONNECTING) {
  test(`${name}: knownHostsFile adds UserKnownHostsFile and UpdateHostKeys=yes right after StrictHostKeyChecking and changes nothing else`, () => {
    for (const [box, opts] of KH_BOXES) {
      const plain = build(box, opts);
      const expected = [...plain];
      const at = expected.findIndex((a) => a.startsWith('StrictHostKeyChecking='));
      expect(at).toBeGreaterThan(0);
      expected.splice(at + 1, 0, '-o', KH_OPT, '-o', 'UpdateHostKeys=yes');
      expect(build(box, { ...opts, knownHostsFile: KH })).toEqual(expected);
      // Unset in any spelling is today's argv, byte for byte.
      for (const unset of [undefined, null, '']) {
        expect(build(box, { ...opts, knownHostsFile: unset })).toEqual(plain);
      }
      expect(plain.some((a) => a.includes('UserKnownHostsFile') || a.includes('UpdateHostKeys'))).toBe(false);
    }
  });

  test(`${name}: a knownHostsFile ssh would split or expand is refused, never escaped`, () => {
    for (const bad of ['/a b/k', '/a%b/k', '/a${HOME}/k', 'data/known_hosts', 42]) {
      expect(() => build({ host: 'prod' }, { knownHostsFile: bad }), JSON.stringify(bad)).toThrow(/unsafe known_hosts path/);
    }
  });
}

test('the control commands and ssh -G make no connection, so they carry no UserKnownHostsFile', () => {
  const box = { host: 'box.example.com', user: 'u' };
  const opts = { controlDir: '/srv/t/data/cm', knownHostsFile: KH };
  const argvs = [
    buildControlExitArgv(box, opts),
    buildControlCheckArgv(box, opts),
    buildControlPathArgv(box, opts),
    buildControlForwardArgv(box, '/home/u/.tmuxifier-mail/sock', '/srv/t/data/mail/abc.sock', opts),
    buildControlCancelArgv(box, '/home/u/.tmuxifier-mail/sock', '/srv/t/data/mail/abc.sock', opts),
  ];
  for (const argv of argvs) {
    expect(Array.isArray(argv)).toBe(true);
    expect(argv.some((a) => String(a).includes('UserKnownHostsFile'))).toBe(false);
  }
});
