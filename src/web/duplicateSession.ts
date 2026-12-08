// Session choice for a DUPLICATE pane (spec: adopt-then-create). Pure — the
// caller supplies the snapshot's session list and the set of sessions other
// panes of this box already show.
import { isSwitchableSession } from './paneHeader';

export function chooseDuplicateSession(configured: string, liveSessions: string[], shown: string[]): string {
  const taken = new Set(shown);
  // Adopt first: the first live session no pane shows, in snapshot order
  // (deterministic — the probe reports `tmux ls` order). Unswitchable names
  // are skipped, not offered: /term's strict validation would refuse them.
  for (const name of liveSessions) {
    if (name && !taken.has(name) && isSwitchableSession(name)) return name;
  }
  // Create only when dry: first `<configured>-N` in neither the live list nor
  // the shown set (the union guards two quick drops against a stale snapshot).
  const all = new Set([...liveSessions, ...shown]);
  for (let n = 2; ; n += 1) {
    const suffix = `-${n}`;
    const candidate = configured.slice(0, 64 - suffix.length) + suffix;
    if (!all.has(candidate)) return candidate;
  }
}

// Whether `name` is a duplicate pane's own session on a box whose session is
// `configured`: `<configured>-N`, N from 2, trimmed as chooseDuplicateSession
// trims it. The server's terminalOwnsSession (sshCommand.js) is this rule plus
// the configured name itself; test/sshCommand.test.js pins the two together.
export function isDuplicateSessionName(configured: string, name: string): boolean {
  const m = /-(\d{1,4})$/.exec(name);
  if (!m) return false;
  const n = Number(m[1]);
  if (n < 2 || String(n) !== m[1]) return false;
  return name === configured.slice(0, 64 - m[0].length) + m[0];
}

// The override a pane holds once the box's default session has changed from
// `oldDefault` to `newDefault` (the pane picker's star), given the one it held
// before. A change of default moves no pane: each keeps the session it showed,
// which is its override or, with none, the old default. So a pane that followed
// the default is pinned to the old one, and a pane already on the new default
// needs no override any more. `undefined` is "no override".
export function overrideAfterDefaultChange(oldDefault: string, newDefault: string, override: string | undefined): string | undefined {
  const shown = override ?? oldDefault;
  return shown === newDefault ? undefined : shown;
}

// Where a pane goes after its Reconnect killed `current`, the session it was
// showing: the box's own session. `others` is what the box's other panes show.
// One case keeps its name and gets that session back fresh: a duplicate pane's
// own `<configured>-N` while another pane of the box shows the box's own
// session, because two panes on one session would only mirror each other.
export function sessionAfterReconnect(configured: string, current: string, others: string[]): string {
  if (isDuplicateSessionName(configured, current) && others.includes(configured)) return current;
  return configured;
}
