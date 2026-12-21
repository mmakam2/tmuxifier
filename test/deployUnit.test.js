// The shipped systemd unit is security-critical copy: every directive in it is either measured
// (docs/superpowers/specs/2026-11-30-server-sandbox-facts.md, "The final property set") or
// deliberately absent. These tests read the real files operators install and pin the lines that
// matter, so a later edit cannot quietly weaken the sandbox or leak a host-access line out of
// its removable block.
import { describe, test, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const UNIT_PATH = fileURLToPath(new URL('../deploy/tmuxifier.service', import.meta.url));
const TMPFILES_PATH = fileURLToPath(new URL('../deploy/tmuxifier.tmpfiles.conf', import.meta.url));

const BEGIN_RE = /host access: BEGIN/;
const END_RE = /host access: END/;
const HOST_PATH_RE = /\/run\/user\/|\/tmp\/tmux-/;

const isComment = (line) => line.startsWith('#') || line.startsWith(';');

// Parse the way systemd reads it, as far as this file needs: sections, `Name=value` lines,
// comments and blanks. Each entry remembers its line index so position can be tested.
function parseUnit(text) {
  const lines = text.split('\n');
  const entries = [];
  const begin = [];
  const end = [];
  let section = null;
  lines.forEach((raw, index) => {
    const line = raw.trim();
    if (line === '') return;
    if (isComment(line)) {
      if (BEGIN_RE.test(line)) begin.push(index);
      if (END_RE.test(line)) end.push(index);
      return;
    }
    const sec = /^\[(.+)\]$/.exec(line);
    if (sec) {
      section = sec[1];
      return;
    }
    const eq = line.indexOf('=');
    entries.push({ section, name: line.slice(0, eq), value: line.slice(eq + 1), index, line });
  });
  return { lines, entries, begin, end };
}

const UNIT_TEXT = readFileSync(UNIT_PATH, 'utf8');
const unit = parseUnit(UNIT_TEXT);
const service = unit.entries.filter((e) => e.section === 'Service');
const valuesIn = (section, name) =>
  unit.entries.filter((e) => e.section === section && e.name === name).map((e) => e.value);
const valuesOf = (name) => valuesIn('Service', name);
const first = (name) => valuesOf(name)[0];
// A dependency directive's value is a space-separated list of unit names.
const unitNames = (section, name) => valuesIn(section, name).flatMap((v) => v.split(/\s+/).filter(Boolean));

const blockStart = unit.begin[0];
const blockEnd = unit.end[0];
const inBlock = (e) => e.index > blockStart && e.index < blockEnd;

const uidsIn = (re, values) => values.flatMap((v) => [...v.matchAll(re)].map((m) => m[1]));

describe('the sandbox', () => {
  test('runs as a non-root user', () => {
    expect(first('User')).toBeTruthy();
    expect(first('User')).not.toBe('root');
    expect(valuesOf('User')).toHaveLength(1);
  });

  test('NoNewPrivileges, ProtectSystem=strict, ProtectHome=tmpfs', () => {
    expect(valuesOf('NoNewPrivileges')).toEqual(['true']);
    expect(valuesOf('ProtectSystem')).toEqual(['strict']);
    expect(valuesOf('ProtectHome')).toEqual(['tmpfs']);
  });

  test('the write list is exactly data/ and vendor/whisper', () => {
    expect(new Set(valuesOf('ReadWritePaths'))).toEqual(
      new Set(['/opt/tmuxifier/data', '-/opt/tmuxifier/vendor/whisper']),
    );
    // Neither a duplicate nor a second spelling of the same list.
    expect(valuesOf('ReadWritePaths')).toHaveLength(2);
  });

  test('ExecStart is exactly one line, the plain node command: no +, ! or !! prefix drops User= and the sandbox', () => {
    expect(valuesOf('ExecStart')).toEqual(['/usr/bin/node /opt/tmuxifier/src/server/index.js']);
  });

  test('MemoryDenyWriteExecute is never set (it kills Node at start)', () => {
    expect(service.some((e) => e.name === 'MemoryDenyWriteExecute')).toBe(false);
  });

  test('no capabilities, bounding set and ambient both empty', () => {
    expect(valuesOf('CapabilityBoundingSet')).toEqual(['']);
    expect(valuesOf('AmbientCapabilities')).toEqual(['']);
  });

  test('the address families are exactly four, AF_NETLINK among them (os.networkInterfaces throws without it)', () => {
    // A second RestrictAddressFamilies line is additive in systemd, so it must not exist.
    expect(valuesOf('RestrictAddressFamilies')).toHaveLength(1);
    const families = first('RestrictAddressFamilies').split(/\s+/);
    expect(families).toContain('AF_NETLINK');
    expect(families).toHaveLength(4);
    expect(new Set(families)).toEqual(new Set(['AF_UNIX', 'AF_INET', 'AF_INET6', 'AF_NETLINK']));
  });

  test('the [Service] directive names are a closed list: adding or removing one is a deliberate test change', () => {
    const names = [
      'Type', 'User', 'WorkingDirectory', 'Environment', 'ExecStart', 'Restart', 'RestartSec', 'UMask',
      'NoNewPrivileges', 'ProtectSystem', 'ReadWritePaths', 'ProtectHome', 'BindPaths', 'BindReadOnlyPaths',
      'PrivateTmp', 'PrivateDevices', 'ProtectKernelTunables', 'ProtectKernelModules', 'ProtectKernelLogs',
      'ProtectControlGroups', 'ProtectClock', 'ProtectHostname', 'RestrictSUIDSGID', 'LockPersonality',
      'RestrictRealtime', 'RestrictNamespaces', 'CapabilityBoundingSet', 'AmbientCapabilities',
      'SystemCallFilter', 'SystemCallErrorNumber', 'SystemCallArchitectures', 'RestrictAddressFamilies',
      'ProtectProc', 'PrivateUsers',
    ];
    expect([...new Set(service.map((e) => e.name))].sort()).toEqual([...names].sort());
  });

  test('the binds are a closed set of seven: the four home binds, the two manager sockets, the tmux directory', () => {
    const binds = unit.entries
      .filter((e) => e.name === 'BindPaths' || e.name === 'BindReadOnlyPaths')
      .map((e) => e.value);
    // Neither an added bind (BindPaths=/etc) nor a duplicate gets through.
    expect(binds).toHaveLength(7);
    expect(new Set(binds)).toEqual(
      new Set([
        '/home/tmuxifier/.ssh',
        '-/home/tmuxifier/.tmuxifier-uploads',
        '-/home/tmuxifier/.tmuxifier-agent',
        '-/home/tmuxifier/.codex/auth.json',
        '-/run/user/1001/bus',
        '-/run/user/1001/systemd/private',
        '-/tmp/tmux-1001',
      ]),
    );
  });

  test('every other measured directive is present exactly as measured', () => {
    const pinned = {
      UMask: '0077',
      PrivateTmp: 'true',
      PrivateDevices: 'true',
      ProtectKernelTunables: 'true',
      ProtectKernelModules: 'true',
      ProtectKernelLogs: 'true',
      ProtectControlGroups: 'true',
      ProtectClock: 'true',
      ProtectHostname: 'true',
      RestrictSUIDSGID: 'true',
      LockPersonality: 'true',
      RestrictRealtime: 'true',
      RestrictNamespaces: 'true',
      SystemCallFilter: '@system-service',
      SystemCallErrorNumber: 'EPERM',
      SystemCallArchitectures: 'native',
      ProtectProc: 'invisible',
    };
    for (const [name, value] of Object.entries(pinned)) {
      expect({ name, values: valuesOf(name) }).toEqual({ name, values: [value] });
    }
  });

  // ProtectProc=invisible hides other users' processes, not the service user's own, and the
  // /proc/<pid>/root of one of those outside the sandbox is the real file system: the home and the
  // checkout, writable. A user namespace of the unit's own is what refuses that. Measured in the
  // real unit: docs/superpowers/specs/2026-12-21-sandbox-private-users-facts.md. PrivatePIDs= shuts
  // the same path but breaks `systemctl --user` (how hostRunner.js stops a unit).
  test('PrivateUsers=true closes the /proc/<pid>/root way around, outside the removable block', () => {
    expect(valuesOf('PrivateUsers')).toEqual(['true']);
    expect(service.filter((e) => e.name === 'PrivateUsers').every((e) => !inBlock(e))).toBe(true);
    expect(service.some((e) => e.name === 'PrivatePIDs')).toBe(false);
  });

  test('the home directory is reached only through the measured binds', () => {
    expect(new Set(valuesOf('BindPaths').filter((v) => v.includes('/home/')))).toEqual(
      new Set(['-/home/tmuxifier/.tmuxifier-uploads']),
    );
    expect(new Set(valuesOf('BindReadOnlyPaths').filter((v) => v.includes('/home/')))).toEqual(
      new Set(['/home/tmuxifier/.ssh', '-/home/tmuxifier/.tmuxifier-agent', '-/home/tmuxifier/.codex/auth.json']),
    );
  });

  // The server's known_hosts is data/known_hosts (config.knownHostsFile), so nothing it does
  // needs to write the ssh directory: the fleet key, `config` and `authorized_keys` are out of
  // a confined server's reach. No leading "-": without the directory the service must not start.
  test('the ssh directory is bound read-only, and nothing makes it writable', () => {
    expect(valuesOf('BindReadOnlyPaths')).toContain('/home/tmuxifier/.ssh');
    const writable = [...valuesOf('BindPaths'), ...valuesOf('ReadWritePaths')];
    expect(writable.filter((v) => v.includes('.ssh'))).toEqual([]);
    expect(writable).toContain('/opt/tmuxifier/data');
  });
});

describe('the environment', () => {
  test('selects the user-manager host runner', () => {
    expect(valuesOf('Environment')).toContain('TMUXIFIER_HOST_RUNNER=user-manager');
  });

  test('the Environment lines are exactly the three shipped values, in the unit order', () => {
    // A second TMUXIFIER_HOST_RUNNER line (systemd keeps the last) would pass a toContain.
    expect(valuesOf('Environment')).toEqual([
      'HOME=/home/tmuxifier',
      'TMUXIFIER_HOST_RUNNER=user-manager',
      'XDG_RUNTIME_DIR=/run/user/1001',
    ]);
  });

  test('holds nothing but HOME, the runner mode and XDG_RUNTIME_DIR (no secrets)', () => {
    const names = valuesOf('Environment').flatMap((v) => v.split(/\s+/).map((kv) => kv.split('=')[0]));
    expect(new Set(names)).toEqual(new Set(['HOME', 'TMUXIFIER_HOST_RUNNER', 'XDG_RUNTIME_DIR']));
    expect(service.some((e) => e.name === 'EnvironmentFile')).toBe(false);
  });

  test('never sets TMUX_TMPDIR (the Host Shell tmux server does not inherit it)', () => {
    expect(valuesOf('Environment').some((v) => v.includes('TMUX_TMPDIR'))).toBe(false);
  });
});

describe('the file as systemd reads it', () => {
  test('no directive line carries a # (systemd has no trailing comments)', () => {
    expect(service.length).toBeGreaterThan(10);
    for (const e of unit.entries) expect(e.line, e.line).not.toContain('#');
  });

  test('no ExecStartPre (the bind is applied to it too, so it cannot create the tmux directory)', () => {
    expect(service.some((e) => e.name === 'ExecStartPre')).toBe(false);
  });

  test('keeps the [Unit] and [Install] sections, the network-online pair among them', () => {
    expect(unitNames('Unit', 'After')).toContain('network-online.target');
    expect(unitNames('Unit', 'Wants')).toContain('network-online.target');
    expect(valuesIn('Install', 'WantedBy')).toEqual(['multi-user.target']);
  });
});

describe('the host access block', () => {
  test('has one BEGIN marker and one END marker, in that order', () => {
    expect(unit.begin).toHaveLength(1);
    expect(unit.end).toHaveLength(1);
    expect(blockStart).toBeLessThan(blockEnd);
  });

  test('every directive naming /run/user/ or /tmp/tmux- lies between the markers', () => {
    const hostLines = unit.entries.filter((e) => HOST_PATH_RE.test(e.line));
    // The block's four lines at least: runtime dir, the two manager sockets, the tmux directory.
    expect(hostLines.length).toBeGreaterThanOrEqual(4);
    for (const e of hostLines) expect(inBlock(e), e.line).toBe(true);
  });

  test('the XDG_RUNTIME_DIR environment line lies between the markers', () => {
    const xdg = service.filter((e) => e.name === 'Environment' && e.value.includes('XDG_RUNTIME_DIR'));
    expect(xdg).toHaveLength(1);
    expect(inBlock(xdg[0])).toBe(true);
  });

  test('binds both of the user manager sockets, each on its own line and with the - prefix', () => {
    const uid = /^XDG_RUNTIME_DIR=\/run\/user\/(\d+)$/.exec(
      valuesOf('Environment').find((v) => v.startsWith('XDG_RUNTIME_DIR=')) ?? '',
    )?.[1];
    expect(uid).toBeTruthy();
    // Without the dash a manager that is not running fails the whole service (226/NAMESPACE)
    // instead of costing the Host Shell only.
    const readOnly = service.filter((e) => e.name === 'BindReadOnlyPaths' && inBlock(e)).map((e) => e.value);
    expect(readOnly).toContain(`-/run/user/${uid}/bus`);
    expect(readOnly).toContain(`-/run/user/${uid}/systemd/private`);
  });

  test('holds the XDG_RUNTIME_DIR line and the three binds, nothing else', () => {
    const inside = service.filter(inBlock).map((e) => e.line);
    expect(inside.sort()).toEqual(
      [
        'Environment=XDG_RUNTIME_DIR=/run/user/1001',
        'BindReadOnlyPaths=-/run/user/1001/bus',
        'BindReadOnlyPaths=-/run/user/1001/systemd/private',
        'BindPaths=-/tmp/tmux-1001',
      ].sort(),
    );
    // And no directive of another section falls between the markers.
    expect(unit.entries.filter(inBlock).every((e) => e.section === 'Service')).toBe(true);
  });

  test('orders the service after the user manager and wants it, so its sockets exist at start', () => {
    const uid = /^XDG_RUNTIME_DIR=\/run\/user\/(\d+)$/.exec(
      valuesOf('Environment').find((v) => v.startsWith('XDG_RUNTIME_DIR=')) ?? '',
    )?.[1];
    expect(uid).toBeTruthy();
    expect(unitNames('Unit', 'After')).toContain(`user@${uid}.service`);
    expect(unitNames('Unit', 'Wants')).toContain(`user@${uid}.service`);
  });

  test('is removable: without the block and the user@ lines the unit is still a sandboxed server that cannot start anything outside the sandbox', () => {
    // The user@ lines belong to the block (they start the manager whose sockets it binds), so an
    // operator who deletes the block deletes them too.
    const managerLines = new Set(
      unit.entries
        .filter((e) => e.section === 'Unit' && (e.name === 'After' || e.name === 'Wants') && e.value.includes('user@'))
        .map((e) => e.index),
    );
    expect(managerLines.size).toBe(2);
    const remainderText = unit.lines
      .filter((_, i) => !(i >= blockStart && i <= blockEnd) && !managerLines.has(i))
      .join('\n');
    const rest = parseUnit(remainderText);
    const names = (section) => rest.entries.filter((e) => e.section === section);
    const has = (section, name, value) =>
      names(section).some((e) => e.name === name && (value === undefined || e.value === value));

    expect(has('Service', 'ExecStart')).toBe(true);
    expect(has('Service', 'User')).toBe(true);
    expect(has('Service', 'ProtectSystem', 'strict')).toBe(true);
    expect(has('Service', 'NoNewPrivileges', 'true')).toBe(true);
    expect(has('Install', 'WantedBy', 'multi-user.target')).toBe(true);
    // Directive lines only: the header comment names these strings to explain the placeholders.
    const directives = rest.entries.map((e) => e.line).join('\n');
    for (const needle of ['/run/user/', '/tmp/tmux-', 'XDG_RUNTIME_DIR', 'user@']) {
      expect(directives, needle).not.toContain(needle);
    }
  });

  test('the tmux socket directory is bound with the - prefix, and the comment above names the tmpfiles file', () => {
    const tmuxBinds = service.filter((e) => e.name === 'BindPaths' && /\/tmp\/tmux-/.test(e.value));
    expect(tmuxBinds).toHaveLength(1);
    expect(tmuxBinds[0].value).toMatch(/^-\/tmp\/tmux-\d+$/);

    const above = [];
    for (let i = tmuxBinds[0].index - 1; i >= 0 && isComment(unit.lines[i].trim()); i -= 1) above.push(unit.lines[i]);
    expect(above.join('\n')).toContain('tmuxifier.tmpfiles.conf');
  });

  test('a comment inside the block says why TMUX_TMPDIR is never set', () => {
    const inside = unit.lines.slice(blockStart + 1, blockEnd).filter((l) => isComment(l.trim()));
    expect(inside.some((l) => l.includes('TMUX_TMPDIR'))).toBe(true);
  });
});

describe('the tmpfiles.d entry and the unit agree', () => {
  const tmpfilesLines = () => readFileSync(TMPFILES_PATH, 'utf8').split('\n').map((l) => l.trim());
  const tmpfilesEntries = () => tmpfilesLines().filter((l) => l !== '' && !isComment(l));

  test('its one entry creates /tmp/tmux-<uid> 0700 for the service user, with age -', () => {
    const entries = tmpfilesEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatch(/^d \/tmp\/tmux-\d+ 0700 [a-z_][a-z0-9_-]* [a-z_][a-z0-9_-]* -$/);
  });

  test('opens with a comment header', () => {
    const lines = tmpfilesLines();
    expect(isComment(lines[0])).toBe(true);
    expect(lines.filter(isComment).join('\n')).toContain('/etc/tmpfiles.d/tmuxifier.conf');
  });

  test('one uid across the unit paths and the entry; entry user and group are the unit User', () => {
    const [entry] = tmpfilesEntries();
    const [, tmpPath, , user, group] = entry.split(/\s+/);
    const lines = unit.entries.map((e) => e.line);
    const managerUids = uidsIn(/user@(\d+)\.service/g, lines);
    const unitUids = new Set([
      ...managerUids,
      ...uidsIn(/\/run\/user\/(\d+)/g, lines),
      ...uidsIn(/\/tmp\/tmux-(\d+)/g, lines),
    ]);
    const entryUid = /^\/tmp\/tmux-(\d+)$/.exec(tmpPath)[1];
    // The After= and Wants= lines of [Unit] carry the uid too.
    expect(managerUids).toHaveLength(2);
    expect([...unitUids]).toEqual([entryUid]);
    expect(user).toBe(first('User'));
    expect(group).toBe(first('User'));
  });
});
