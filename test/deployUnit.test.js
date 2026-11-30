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

const unit = parseUnit(readFileSync(UNIT_PATH, 'utf8'));
const service = unit.entries.filter((e) => e.section === 'Service');
const valuesOf = (name) => service.filter((e) => e.name === name).map((e) => e.value);
const first = (name) => valuesOf(name)[0];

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

  test('MemoryDenyWriteExecute is never set (it kills Node at start)', () => {
    expect(service.some((e) => e.name === 'MemoryDenyWriteExecute')).toBe(false);
  });

  test('no capabilities, bounding set and ambient both empty', () => {
    expect(valuesOf('CapabilityBoundingSet')).toEqual(['']);
    expect(valuesOf('AmbientCapabilities')).toEqual(['']);
  });

  test('the address families include AF_NETLINK (os.networkInterfaces throws without it)', () => {
    const families = (first('RestrictAddressFamilies') ?? '').split(/\s+/);
    expect(families).toContain('AF_NETLINK');
    expect(new Set(families)).toEqual(new Set(['AF_UNIX', 'AF_INET', 'AF_INET6', 'AF_NETLINK']));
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

  test('the home directory is reached only through the measured binds', () => {
    expect(new Set(valuesOf('BindPaths').filter((v) => v.includes('/home/')))).toEqual(
      new Set(['/home/tmuxifier/.ssh', '-/home/tmuxifier/.tmuxifier-uploads']),
    );
    expect(new Set(valuesOf('BindReadOnlyPaths').filter((v) => v.includes('/home/')))).toEqual(
      new Set(['-/home/tmuxifier/.tmuxifier-agent', '-/home/tmuxifier/.codex/auth.json']),
    );
  });
});

describe('the environment', () => {
  test('selects the user-manager host runner', () => {
    expect(valuesOf('Environment')).toContain('TMUXIFIER_HOST_RUNNER=user-manager');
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

  test('keeps the [Unit] and [Install] sections', () => {
    expect(unit.entries.some((e) => e.section === 'Unit' && e.name === 'After')).toBe(true);
    expect(unit.entries.some((e) => e.section === 'Install' && e.name === 'WantedBy' && e.value === 'multi-user.target')).toBe(
      true,
    );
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

  test('binds both of the user manager sockets, each on its own line', () => {
    const uid = /^XDG_RUNTIME_DIR=\/run\/user\/(\d+)$/.exec(
      valuesOf('Environment').find((v) => v.startsWith('XDG_RUNTIME_DIR=')) ?? '',
    )?.[1];
    expect(uid).toBeTruthy();
    const readOnly = service.filter((e) => e.name === 'BindReadOnlyPaths' && inBlock(e)).map((e) => e.value);
    expect(readOnly).toContain(`/run/user/${uid}/bus`);
    expect(readOnly).toContain(`/run/user/${uid}/systemd/private`);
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
    const unitUids = new Set([
      ...uidsIn(/\/run\/user\/(\d+)/g, unit.entries.map((e) => e.line)),
      ...uidsIn(/\/tmp\/tmux-(\d+)/g, unit.entries.map((e) => e.line)),
    ]);
    const entryUid = /^\/tmp\/tmux-(\d+)$/.exec(tmpPath)[1];
    expect([...unitUids]).toEqual([entryUid]);
    expect(user).toBe(first('User'));
    expect(group).toBe(first('User'));
  });
});
