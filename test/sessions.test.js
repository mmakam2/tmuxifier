import { test, expect, vi } from 'vitest';
import { createSessionManager, provisionKey, terminalKey, localKey, safeClientId } from '../src/server/sessions.js';

// Minimal fake PTY so we can drive output without a real ssh/tmux process.
function fakePty() {
  let dataCb;
  let exitCb;
  return {
    cols: 80,
    rows: 24,
    onData: (cb) => { dataCb = cb; },
    onExit: (cb) => { exitCb = cb; },
    write: () => {},
    resize: () => {},
    kill: () => {},
    emit: (d) => dataCb && dataCb(d),
    fireExit: () => exitCb && exitCb({ exitCode: 0 }),
  };
}

test('attach replays recent output to a reattaching client (reattach is not a blank screen)', () => {
  const pty = fakePty();
  const mgr = createSessionManager({ spawn: () => pty });
  const entry = mgr.open({ key: 'box1', box: { host: 'h', user: 'me' }, session: 'web', size: { cols: 80, rows: 24 } });

  // ssh prints its password prompt while no client is attached (e.g. the first
  // tab closed, leaving the session in its grace window).
  pty.emit("root@h's password: ");

  // A new client reattaches — it must immediately receive the buffered output,
  // not a blank screen.
  let got = '';
  mgr.attach(entry, (d) => { got += d; });
  expect(got).toContain("root@h's password:");
});

test('attach replay is bounded and ends with the most recent output', () => {
  const pty = fakePty();
  const mgr = createSessionManager({ spawn: () => pty });
  const entry = mgr.open({ key: 'box2', box: { host: 'h' }, session: 'web', size: { cols: 80, rows: 24 } });

  pty.emit('X'.repeat(200000)); // far more than the replay cap
  pty.emit('\r\nPROMPT$ ');

  let got = '';
  mgr.attach(entry, (d) => { got += d; });
  expect(got.length).toBeLessThan(200000);     // bounded, not the whole history
  expect(got.endsWith('PROMPT$ ')).toBe(true); // keeps the most recent tail
});

test('attach replay strips terminal query sequences so xterm does not answer them back as input', () => {
  const pty = fakePty();
  const mgr = createSessionManager({ spawn: () => pty });
  const entry = mgr.open({ key: 'bq', box: { host: 'h' }, session: 'web', size: { cols: 80, rows: 24 } });

  // A program emitted DA/DSR queries to the terminal (e.g. tmux capability probing).
  // Replaying them would make the real xterm reply (e.g. "\x1b[>0;276;0c"), and the
  // reply lands on the shell as typed garbage like "0;276;0c".
  pty.emit('\x1b[c');              // primary DA query
  pty.emit('\x1b[>c');             // secondary DA query (the 0;276;0c culprit)
  pty.emit('prompt$ \x1b[6n');     // visible text + cursor-position query
  pty.emit('\x1b[31mred\x1b[0m');  // a real color sequence that MUST survive

  let got = '';
  mgr.attach(entry, (d) => { got += d; });
  expect(got).not.toContain('\x1b[c');
  expect(got).not.toContain('\x1b[>c');
  expect(got).not.toContain('\x1b[6n');
  expect(got).toContain('prompt$ ');     // text preserved
  expect(got).toContain('\x1b[31mred\x1b[0m'); // colors preserved
});

// The grace timer and close() must evict by identity, not by key: if the PTY
// dies on its own during the grace window and the client reopens the box, the
// stale timer used to delete the NEW entry — hasLiveSession went false (letting
// the status poller probe over a live interactive login) and the next open
// spawned a duplicate ssh that kicked the first client's tmux attach.
test('a stale grace timer cannot evict a successor session under the same key', () => {
  vi.useFakeTimers();
  try {
    const pty1 = fakePty();
    const pty2 = fakePty();
    const ptys = [pty1, pty2];
    const mgr = createSessionManager({ spawn: () => ptys.shift(), graceSeconds: 1 });
    const e1 = mgr.open({ key: 'box1', box: { host: 'h' }, session: 'web', size: { cols: 80, rows: 24 } });
    mgr.detach(e1);   // no listeners → arms the grace timer
    pty1.fireExit();  // ssh dies on its own mid-grace (network drop)
    const e2 = mgr.open({ key: 'box1', box: { host: 'h' }, session: 'web', size: { cols: 80, rows: 24 } });
    expect(e2).not.toBe(e1);
    vi.advanceTimersByTime(60_000); // stale timer for e1 fires (if still armed)
    expect(mgr.hasLiveSession('box1')).toBe(true);
    expect(mgr._count()).toBe(1);
  } finally {
    vi.useRealTimers();
  }
});

test('closing a replaced entry does not evict its successor', () => {
  const pty1 = fakePty();
  const pty2 = fakePty();
  const ptys = [pty1, pty2];
  const mgr = createSessionManager({ spawn: () => ptys.shift() });
  const e1 = mgr.open({ key: 'k', box: { host: 'h' }, session: 'web', size: { cols: 80, rows: 24 } });
  pty1.fireExit(); // e1's PTY is gone; the map no longer holds it
  const e2 = mgr.open({ key: 'k', box: { host: 'h' }, session: 'web', size: { cols: 80, rows: 24 } });
  mgr.close(e1);   // straggling cleanup still holding the old entry
  expect(mgr.hasLiveSession('k')).toBe(true);
  expect(e2.exited).toBe(false);
});

test('live output still fans out to an attached client after the replay', () => {
  const pty = fakePty();
  const mgr = createSessionManager({ spawn: () => pty });
  const entry = mgr.open({ key: 'box3', box: { host: 'h' }, session: 'web', size: { cols: 80, rows: 24 } });

  let got = '';
  mgr.attach(entry, (d) => { got += d; });
  pty.emit('live-after-attach');
  expect(got).toContain('live-after-attach');
});

// Provision mode kills its PTY when the socket closes — but provision() hands
// the SAME entry to a second socket with the same key (e.g. a reconnect after
// a network blip). The old socket's straggling close must not abort the
// provisioning script the replacement is still watching (a nonzero exit rolls
// the box back as if the user cancelled).
test('a replaced provision socket closing does not kill the entry the replacement watches', () => {
  const pty = fakePty();
  let killed = false;
  pty.kill = () => { killed = true; };
  const mgr = createSessionManager({ spawn: () => pty });

  const e1 = mgr.provision({ key: 'provision:b1', box: { host: 'h' }, script: 'echo hi' });
  const off1 = mgr.attach(e1, () => {});
  const e2 = mgr.provision({ key: 'provision:b1', box: { host: 'h' }, script: 'echo hi' });
  expect(e2).toBe(e1); // second socket shares the live entry
  const off2 = mgr.attach(e2, () => {});

  // First socket closes (its listener detaches first, as in the WS handler).
  off1();
  expect(mgr.closeIfUnwatched(e1)).toBe(false);
  expect(killed).toBe(false);
  expect(mgr.hasLiveSession('provision:b1')).toBe(true);

  // Last socket closes — now the PTY really dies.
  off2();
  expect(mgr.closeIfUnwatched(e2)).toBe(true);
  expect(killed).toBe(true);
  expect(mgr.hasLiveSession('provision:b1')).toBe(false);
});

test('closeIfUnwatched on a sole-socket provision closes immediately (original behavior)', () => {
  const pty = fakePty();
  let killed = false;
  pty.kill = () => { killed = true; };
  const mgr = createSessionManager({ spawn: () => pty });
  const entry = mgr.provision({ key: 'provision:b2', box: { host: 'h' }, script: 'echo hi' });
  const off = mgr.attach(entry, () => {});
  off();
  expect(mgr.closeIfUnwatched(entry)).toBe(true);
  expect(killed).toBe(true);
});

test('attach resize jiggle restores the original width (node-pty cols mutates on resize)', () => {
  // Mimic node-pty: resize() mutates the stored size and the getters return it.
  let dataCb;
  const pty = {
    cols: 120, rows: 30,
    resizes: [],
    resize(c, r) { this.resizes.push([c, r]); this.cols = c; this.rows = r; },
    onData: (cb) => { dataCb = cb; },
    onExit: () => {},
    write: () => {}, kill: () => {},
  };
  const mgr = createSessionManager({ spawn: () => pty });
  const entry = mgr.open({ key: 'box1', box: { host: 'h', user: 'me' }, session: 'web', size: { cols: 120, rows: 30 } });
  mgr.attach(entry, () => {});
  expect(pty.resizes).toEqual([[119, 30], [120, 30]]);
  expect(pty.cols).toBe(120);
});

// B8 (2026-07-29 review): the interactive-finish PTY is keyed
// `provision:<boxId>`, so a plain hasLiveSession(box.id) reported "no live
// session" while the user was typing an SSH password at the -tt prompt. The
// status checker and Fleet then fired BatchMode probes into that prompt — the
// exact collision their guard exists to prevent — and stamped a 5-minute
// needsAuth backoff mid-finish. The guard has to cover both keys.
test('hasLiveSessionForBox sees a provision PTY, not just a terminal session', () => {
  const mgr = createSessionManager({ spawn: () => fakePty() });
  mgr.provision({ key: provisionKey('b1'), box: { id: 'b1', host: 'h', user: 'me' }, script: 'true' });

  expect(mgr.hasLiveSession('b1')).toBe(false);       // no ordinary terminal
  expect(mgr.hasLiveSessionForBox('b1')).toBe(true);  // but a live interactive login
});

test('hasLiveSessionForBox sees an ordinary terminal session too', () => {
  const mgr = createSessionManager({ spawn: () => fakePty() });
  mgr.open({ key: terminalKey('b1', 'viewer'), box: { id: 'b1', host: 'h', user: 'me' }, session: 'web', size: { cols: 80, rows: 24 } });
  expect(mgr.hasLiveSessionForBox('b1')).toBe(true);
});

// The status checker's evidence that a login prompt is on screen: ssh prints
// nothing while it is still connecting, so a PTY with no output proves nothing.
test('hasOutputForBox is false until a live PTY of the box prints, and false again once it exits', () => {
  const pty = fakePty();
  const mgr = createSessionManager({ spawn: () => pty });
  mgr.open({ key: terminalKey('b1', 'viewer'), box: { id: 'b1', host: 'h', user: 'me' }, session: 'web', size: { cols: 80, rows: 24 } });
  expect(mgr.hasLiveSessionForBox('b1')).toBe(true);
  expect(mgr.hasOutputForBox('b1')).toBe(false);      // connecting
  pty.emit("me@h's password: ");
  expect(mgr.hasOutputForBox('b1')).toBe(true);
  expect(mgr.hasOutputForBox('b2')).toBe(false);      // another box's PTY says nothing about this one
  pty.fireExit();
  expect(mgr.hasOutputForBox('b1')).toBe(false);
});

test('hasOutputForBox counts any live PTY of the box, a provision one included', () => {
  const quiet = fakePty();
  const loud = fakePty();
  const ptys = [quiet, loud];
  const mgr = createSessionManager({ spawn: () => ptys.shift() });
  mgr.open({ key: terminalKey('b1', 'viewer'), box: { id: 'b1', host: 'h', user: 'me' }, session: 'web', size: { cols: 80, rows: 24 } });
  mgr.provision({ key: provisionKey('b1'), box: { id: 'b1', host: 'h', user: 'me' }, script: 'true' });
  expect(mgr.hasOutputForBox('b1')).toBe(false);
  loud.emit('[sudo] password for me: ');
  expect(mgr.hasOutputForBox('b1')).toBe(true);
});

test('hasLiveSessionForBox is false for a box with neither', () => {
  const mgr = createSessionManager({ spawn: () => fakePty() });
  expect(mgr.hasLiveSessionForBox('b1')).toBe(false);
});

// The replay lands on a client whose emulator was NEVER cleared. On a reconnect
// inside the PTY grace window that client still holds the screen it drew, so
// writing the buffer on top of it re-runs the window's scrolls and absolute
// cursor moves over the cells they already produced — the duplicated, smeared,
// misplaced characters that only a full browser restart cleared, because only a
// restart outlives the grace window and forces a fresh tmux attach.
//
// So the replay clears the screen it is about to rebuild. The SGR reset leads
// and is load-bearing: CSI 2J fills with the CURRENT background colour, so
// clearing while the client still carries a full-screen program's background
// would flood the terminal with it instead of blanking it.
test('attach clears the screen before replaying so the replay cannot paint over what is already there', () => {
  const pty = fakePty();
  const mgr = createSessionManager({ spawn: () => pty });
  const entry = mgr.open({ key: 'box1', box: { host: 'h', user: 'me' }, session: 'web', size: { cols: 80, rows: 24 } });
  pty.emit('screen-the-client-already-drew');

  let got = '';
  mgr.attach(entry, (d) => { got += d; });
  expect(got).toBe('\x1b[0m\x1b[H\x1b[2Jscreen-the-client-already-drew');
});

// The clear rides along with a replay; it is not an unconditional write. A
// session that has produced nothing has no screen to rebuild, and clearing
// anyway would wipe whatever the client legitimately had.
test('attach sends nothing when there is no output to replay', () => {
  const pty = fakePty();
  const mgr = createSessionManager({ spawn: () => pty });
  const entry = mgr.open({ key: 'box1', box: { host: 'h' }, session: 'web', size: { cols: 80, rows: 24 } });

  let got = '';
  mgr.attach(entry, (d) => { got += d; });
  expect(got).toBe('');
});

// --- one attach per viewer -------------------------------------------------
//
// Tmuxifier used to key a box's PTY by box id alone, so every browser watching
// a box shared ONE ssh and ONE `tmux attach`. That is mirroring, not
// multiplexing: there is a single screen, drawn at a single size, and whichever
// client resized last won. Any viewer whose window was SMALLER than that size
// then received cursor moves past its own last row/column — the smeared,
// misplaced characters reported from a multi-machine setup. (A viewer larger
// than the stream is fine; it just shows unused margin.)
//
// Now the key carries a per-viewer client id, so each browser gets its own
// attach and tmux — the actual multiplexer — sizes each client's screen itself.

test('terminalKey isolates viewers by client id but is stable for one viewer', () => {
  expect(terminalKey('box1', 'aaa')).toBe(terminalKey('box1', 'aaa')); // reconnect reuses its PTY
  expect(terminalKey('box1', 'aaa')).not.toBe(terminalKey('box1', 'bbb'));
  expect(terminalKey('box1', 'aaa')).not.toBe(terminalKey('box2', 'aaa'));
});

// A client id only ever becomes a Map key, never shell text — but it arrives
// from the browser, so it is bounded and charset-checked anyway. Anything
// unusable collapses to one shared id, which is exactly the old behaviour: a
// stale cached bundle that sends no id keeps working, sharing a PTY as before,
// instead of minting a fresh ssh on every reconnect.
test('safeClientId falls back to a shared id for a missing or unusable one', () => {
  expect(safeClientId('AbC-123_x')).toBe('AbC-123_x');
  expect(safeClientId(undefined)).toBe('shared');
  expect(safeClientId('')).toBe('shared');
  expect(safeClientId('has spaces')).toBe('shared');
  expect(safeClientId('a:b')).toBe('shared');
  expect(safeClientId('x'.repeat(65))).toBe('shared');
  expect(localKey(undefined)).toBe(localKey('shared'));
});

test('two viewers of one box get their own PTY instead of sharing a screen', () => {
  const spawned = [];
  const mgr = createSessionManager({ spawn: () => { const p = fakePty(); spawned.push(p); return p; } });
  const box = { id: 'box1', host: 'h', user: 'me' };

  const a = mgr.open({ key: terminalKey('box1', 'laptop'), box, session: 'web', size: { cols: 100, rows: 30 } });
  const b = mgr.open({ key: terminalKey('box1', 'desktop'), box, session: 'web', size: { cols: 200, rows: 50 } });

  expect(a).not.toBe(b);
  expect(spawned).toHaveLength(2); // two ssh/tmux clients, not one shared one
  expect(mgr._count()).toBe(2);
});

test('one viewer reconnecting reuses its own PTY rather than spawning another', () => {
  const spawned = [];
  const mgr = createSessionManager({ spawn: () => { const p = fakePty(); spawned.push(p); return p; } });
  const box = { id: 'box1', host: 'h' };
  const key = terminalKey('box1', 'laptop');

  const first = mgr.open({ key, box, session: 'web', size: { cols: 80, rows: 24 } });
  const again = mgr.open({ key, box, session: 'web', size: { cols: 80, rows: 24 } });

  expect(again).toBe(first);
  expect(spawned).toHaveLength(1);
});

// The probe and Fleet guards ask "is any interactive login live for this box?"
// so they never fire a BatchMode ssh into a live password prompt. They used to
// answer it by testing two literal keys; with a viewer id in the key that no
// longer works, so entries carry the box as a group instead.
test('hasLiveSessionForBox sees a terminal opened under any viewer id', () => {
  const mgr = createSessionManager({ spawn: () => fakePty() });
  mgr.open({ key: terminalKey('box1', 'some-viewer'), box: { id: 'box1', host: 'h' }, session: 'web', size: { cols: 80, rows: 24 } });

  expect(mgr.hasLiveSessionForBox('box1')).toBe(true);
  expect(mgr.hasLiveSessionForBox('box2')).toBe(false);
});

test('closeGroup drops every viewer of a box, not just the one that asked', () => {
  const killed = [];
  const mgr = createSessionManager({ spawn: () => { const p = fakePty(); p.kill = () => killed.push(p); return p; } });
  const box = { id: 'box1', host: 'h' };
  mgr.open({ key: terminalKey('box1', 'laptop'), box, session: 'web', size: { cols: 80, rows: 24 } });
  mgr.open({ key: terminalKey('box1', 'desktop'), box, session: 'web', size: { cols: 80, rows: 24 } });
  mgr.open({ key: terminalKey('box2', 'laptop'), box: { id: 'box2', host: 'h2' }, session: 'web', size: { cols: 80, rows: 24 } });

  mgr.closeGroup('box1');

  expect(killed).toHaveLength(2);
  expect(mgr.hasLiveSessionForBox('box1')).toBe(false);
  expect(mgr.hasLiveSessionForBox('box2')).toBe(true); // untouched
});

// Editing a box's connection fields drops its terminals so they reconnect with
// the new settings. It must NOT abort an interactive setup finish running on
// the same box — that PTY is someone typing an ssh password.
test('closeGroup can drop a box terminals while leaving its provision PTY alive', () => {
  const mgr = createSessionManager({ spawn: () => fakePty() });
  const box = { id: 'box1', host: 'h' };
  mgr.open({ key: terminalKey('box1', 'laptop'), box, session: 'web', size: { cols: 80, rows: 24 } });
  mgr.provision({ key: provisionKey('box1'), box, script: 'true' });

  mgr.closeGroup('box1', 'terminal');

  expect(mgr.hasLiveSession(terminalKey('box1', 'laptop'))).toBe(false);
  expect(mgr.hasLiveSession(provisionKey('box1'))).toBe(true);
});

// A viewer id comes from the browser, and each new one costs a real ssh process
// and a real tmux client. Bounded so a buggy or hostile client cannot mint them
// without limit.
test('opening more viewers than the cap throws instead of spawning without limit', () => {
  const mgr = createSessionManager({ spawn: () => fakePty(), maxViewersPerBox: 2 });
  const box = { id: 'box1', host: 'h' };
  // Attached, i.e. genuinely being watched — an unwatched PTY yields its slot.
  mgr.attach(mgr.open({ key: terminalKey('box1', 'v1'), box, session: 'web', size: { cols: 80, rows: 24 } }), () => {});
  mgr.attach(mgr.open({ key: terminalKey('box1', 'v2'), box, session: 'web', size: { cols: 80, rows: 24 } }), () => {});

  expect(() => mgr.open({ key: terminalKey('box1', 'v3'), box, session: 'web', size: { cols: 80, rows: 24 } }))
    .toThrow(/too many viewers/i);
  // An already-open viewer still reconnects once the cap is reached.
  expect(() => mgr.open({ key: terminalKey('box1', 'v1'), box, session: 'web', size: { cols: 80, rows: 24 } }))
    .not.toThrow();
});

// The cap counts LIVE viewers, and a browser tab that has gone away is not one.
// Its PTY lingers only so a reconnect can reclaim it, and holding a slot for
// the full grace window would let a handful of opened-and-closed tabs lock a
// box out of new viewers for 45 seconds.
test('an abandoned viewer in its grace window yields its slot to a new one', () => {
  const mgr = createSessionManager({ spawn: () => fakePty(), maxViewersPerBox: 2 });
  const box = { id: 'box1', host: 'h' };
  const size = { cols: 80, rows: 24 };

  const a = mgr.open({ key: terminalKey('box1', 'v1'), box, session: 'web', size });
  const offA = mgr.attach(a, () => {});
  const b = mgr.open({ key: terminalKey('box1', 'v2'), box, session: 'web', size });
  mgr.attach(b, () => {});

  offA();          // v1's tab closed: its listener is gone…
  mgr.detach(a);   // …and its PTY is only held for the grace window

  expect(() => mgr.open({ key: terminalKey('box1', 'v3'), box, session: 'web', size })).not.toThrow();
  expect(mgr.hasLiveSession(terminalKey('box1', 'v1'))).toBe(false); // reclaimed, not merely ignored
  expect(mgr.hasLiveSession(terminalKey('box1', 'v2'))).toBe(true);  // a watched viewer is untouched
});

// --- headless sized viewers (the Android app's invisible tmux client) ---

// A recording fake for the sized-viewer tests: remembers resizes and kills.
function sizedFakePty(cols, rows) {
  let dataCb, exitCb;
  return {
    cols, rows,
    resizes: [],
    killed: false,
    onData: (cb) => { dataCb = cb; },
    onExit: (cb) => { exitCb = cb; },
    write: () => {},
    resize(c, r) { this.cols = c; this.rows = r; this.resizes.push([c, r]); },
    kill() { this.killed = true; exitCb && exitCb({ exitCode: 0 }); },
    emit: (d) => dataCb && dataCb(d),
  };
}

function sizedHarness(opts = {}) {
  const spawned = [];
  const spawn = (cmd, argv, o) => {
    const pty = sizedFakePty(o.cols, o.rows);
    spawned.push({ cmd, argv, o, pty });
    return pty;
  };
  const mgr = createSessionManager({ spawn, ...opts });
  return { mgr, spawned };
}

const BOX = { id: 'b1', host: '192.168.1.10', user: 'u' };

test('ensureSizedViewer attaches an invisible client at the requested size', () => {
  const { mgr, spawned } = sizedHarness();
  const entry = mgr.ensureSizedViewer({ box: BOX, session: 'main', clientId: 'dev1', cols: 48, rows: 90 });
  expect(entry).toBeTruthy();
  expect(spawned.length).toBe(1);
  expect(spawned[0].o.cols).toBe(48);
  expect(spawned[0].o.rows).toBe(90);
  expect(mgr.hasLiveSessionForBox('b1')).toBe(true);
});

test('ensureSizedViewer reuses the client and resizes when geometry changes', () => {
  const { mgr, spawned } = sizedHarness();
  mgr.ensureSizedViewer({ box: BOX, session: 'main', clientId: 'dev1', cols: 48, rows: 90 });
  mgr.ensureSizedViewer({ box: BOX, session: 'main', clientId: 'dev1', cols: 48, rows: 90 });
  expect(spawned.length).toBe(1);
  expect(spawned[0].pty.resizes).toEqual([]); // same size: no churn
  mgr.ensureSizedViewer({ box: BOX, session: 'main', clientId: 'dev1', cols: 60, rows: 80 });
  expect(spawned.length).toBe(1);
  expect(spawned[0].pty.resizes).toEqual([[60, 80]]);
});

test('a sized viewer expires after its TTL unless polls keep refreshing it', () => {
  vi.useFakeTimers();
  try {
    const { mgr, spawned } = sizedHarness();
    mgr.ensureSizedViewer({ box: BOX, session: 'main', clientId: 'dev1', cols: 48, rows: 90 });
    vi.advanceTimersByTime(20_000);
    mgr.ensureSizedViewer({ box: BOX, session: 'main', clientId: 'dev1', cols: 48, rows: 90 });
    vi.advanceTimersByTime(20_000); // 40s since open, 20s since refresh: alive
    expect(mgr.hasLiveSessionForBox('b1')).toBe(true);
    vi.advanceTimersByTime(15_000); // 35s since last refresh: expired
    expect(mgr.hasLiveSessionForBox('b1')).toBe(false);
    expect(spawned[0].pty.killed).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

test('a sized viewer whose key a live listener holds is never TTL-killed', () => {
  vi.useFakeTimers();
  try {
    const { mgr } = sizedHarness();
    const entry = mgr.ensureSizedViewer({ box: BOX, session: 'main', clientId: 'dev1', cols: 48, rows: 90 });
    mgr.attach(entry, () => {});
    vi.advanceTimersByTime(120_000);
    expect(mgr.hasLiveSessionForBox('b1')).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

test('ensureSizedViewer refuses an invalid client id instead of collapsing onto the shared key', () => {
  const { mgr, spawned } = sizedHarness();
  expect(mgr.ensureSizedViewer({ box: BOX, session: 'main', clientId: 'not ok!', cols: 48, rows: 90 })).toBe(null);
  expect(mgr.ensureSizedViewer({ box: BOX, session: 'main', clientId: 'x'.repeat(80), cols: 48, rows: 90 })).toBe(null);
  expect(spawned.length).toBe(0);
});

test('sized viewers respect the per-box viewer cap when every slot is watched', () => {
  const { mgr } = sizedHarness({ maxViewersPerBox: 1 });
  const browser = mgr.open({ key: terminalKey('b1', 'tab1'), box: BOX, session: 'main', size: { cols: 80, rows: 24 } });
  mgr.attach(browser, () => {});
  expect(() => mgr.ensureSizedViewer({ box: BOX, session: 'main', clientId: 'dev1', cols: 48, rows: 90 })).toThrow(/too many viewers/);
});

// A reloaded page brings a FRESH xterm (every mode off) to the same PTY inside
// the grace window, and the replay is only the last 64KB of output. tmux
// announces mouse tracking, bracketed paste, cursor-key mode and the alternate
// screen once, at attach (and again only when they change), so after a busy
// Claude session that announcement has scrolled out of the buffer. The fresh
// xterm then never learns tmux wants the mouse and turns every wheel tick into
// an arrow key: scrolling walks the prompt history instead of the pane. The
// replay therefore leads with the modes the stream last set.
const MODE_SET = '\x1b[?1049h\x1b[?1h\x1b[?2004h'
  // tmux's own shape: reset every mouse mode, then set the ones it wants.
  + '\x1b[?1006l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006h\x1b[?1000h\x1b[?1002h';

test('attach replay restores terminal modes that scrolled out of the replay buffer', () => {
  const pty = fakePty();
  const mgr = createSessionManager({ spawn: () => pty });
  const entry = mgr.open({ key: 'bm', box: { host: 'h' }, session: 'web', size: { cols: 80, rows: 24 } });
  pty.emit(MODE_SET);
  pty.emit('X'.repeat(200000)); // pushes the mode announcement out of the buffer

  let got = '';
  mgr.attach(entry, (d) => { got += d; });
  const head = got.slice(0, got.indexOf('\x1b[0m\x1b[H\x1b[2J'));
  expect(head).toBe('\x1b[?1049h\x1b[?1h\x1b[?2004h\x1b[?1003l\x1b[?1006h\x1b[?1000h\x1b[?1002h');
});

// Order is load-bearing: in xterm any mouse-mode reset turns tracking off, so
// replaying the last state of each mode in NUMERIC order (…1002h, 1003l) would
// leave the mouse off — the bug this restore exists to fix.
test('restored mouse modes keep the order the stream last set them in', () => {
  const pty = fakePty();
  const mgr = createSessionManager({ spawn: () => pty });
  const entry = mgr.open({ key: 'bo', box: { host: 'h' }, session: 'web', size: { cols: 80, rows: 24 } });
  pty.emit('\x1b[?1000h\x1b[?1002h\x1b[?1000l'); // tracking ends OFF
  pty.emit('text');

  let got = '';
  mgr.attach(entry, (d) => { got += d; });
  expect(got.startsWith('\x1b[?1002h\x1b[?1000l\x1b[0m')).toBe(true);
});

test('a mode sequence split across PTY chunks is still tracked', () => {
  const pty = fakePty();
  const mgr = createSessionManager({ spawn: () => pty });
  const entry = mgr.open({ key: 'bs', box: { host: 'h' }, session: 'web', size: { cols: 80, rows: 24 } });
  pty.emit('abc\x1b[?10');
  pty.emit('00h');
  pty.emit('Y'.repeat(200000));

  let got = '';
  mgr.attach(entry, (d) => { got += d; });
  expect(got.startsWith('\x1b[?1000h\x1b[0m')).toBe(true);
});

// tmux 3.6 subscribes to light/dark changes (mode 2031) once, at attach. A
// reloaded page that never hears of it could not tell tmux about the next one.
test('attach replay restores the light/dark change subscription', () => {
  const pty = fakePty();
  const mgr = createSessionManager({ spawn: () => pty });
  const entry = mgr.open({ key: 'bl', box: { host: 'h' }, session: 'web', size: { cols: 80, rows: 24 } });
  pty.emit('\x1b[?2031h\x1b[?996n');
  pty.emit('X'.repeat(200000));

  let got = '';
  mgr.attach(entry, (d) => { got += d; });
  expect(got.startsWith('\x1b[?2031h\x1b[0m')).toBe(true);
});

// Box output is untrusted: only an allowlist of modes is restored, each
// re-encoded by us, never the box's own bytes.
test('only allowlisted modes are restored', () => {
  const pty = fakePty();
  const mgr = createSessionManager({ spawn: () => pty });
  const entry = mgr.open({ key: 'ba', box: { host: 'h' }, session: 'web', size: { cols: 80, rows: 24 } });
  pty.emit('\x1b[?12h\x1b[?9999;1006h\x1b[?5h');
  pty.emit('Z'.repeat(200000));

  let got = '';
  mgr.attach(entry, (d) => { got += d; });
  expect(got.startsWith('\x1b[?1006h\x1b[0m')).toBe(true);
});

test('openLocal attachOnly attaches to the exact session and never creates one', () => {
  const calls = [];
  const mgr = createSessionManager({ spawn: (cmd, args) => { calls.push([cmd, args]); return fakePty(); } });
  mgr.openLocal({ key: 'l1', shell: 'omz', size: { cols: 80, rows: 24 }, attachOnly: true });
  // No new-session and no shell command: a session created here would live in
  // the sandbox, so an absent session must fail to attach, not appear.
  expect(calls).toEqual([['tmux', ['-u', 'attach-session', '-t', '=local']]]);
});

test('openLocal without attachOnly still creates the session (new-session -A)', () => {
  const calls = [];
  const mgr = createSessionManager({ spawn: (cmd, args) => { calls.push([cmd, args]); return fakePty(); } });
  mgr.openLocal({ key: 'l2', shell: 'omz', size: { cols: 80, rows: 24 } });
  expect(calls).toEqual([['tmux', ['-u', 'new-session', '-A', '-s', 'local', 'exec zsh']]]);
});

test('openLocal attachOnly honours a custom local session name, exactly', () => {
  const calls = [];
  const mgr = createSessionManager({ localSession: 'hostsh', spawn: (cmd, args) => { calls.push([cmd, args]); return fakePty(); } });
  mgr.openLocal({ key: 'l3', shell: 'none', size: { cols: 80, rows: 24 }, attachOnly: true });
  expect(calls).toEqual([['tmux', ['-u', 'attach-session', '-t', '=hostsh']]]);
});

// --- attach-only viewers -------------------------------------------------------
test('open passes attachOnly to the attach command, and the default still creates', () => {
  const spawned = [];
  const mgr = createSessionManager({ spawn: (cmd, argv) => { spawned.push(argv); return fakePty(); } });
  const box = { id: 'box1', host: 'h' };
  const size = { cols: 80, rows: 24 };
  const only = mgr.open({ key: terminalKey('box1', 'a'), box, session: 'worker-site-1', size, attachOnly: true });
  const own = mgr.open({ key: terminalKey('box1', 'b'), box, session: 'web', size });
  expect(spawned[0].at(-1)).toContain("attach-session -t '=worker-site-1'");
  expect(spawned[0].at(-1)).not.toContain('new-session');
  expect(spawned[1].at(-1)).toBe('tmux -u new-session -A -s web');
  expect(only.attachOnly).toBe(true);
  expect(own.attachOnly).toBe(false);
});

test('a terminal entry records its exit code, so the route can tell "no such session" apart', () => {
  let exitCb;
  const pty = { ...fakePty(), onExit: (cb) => { exitCb = cb; } };
  const mgr = createSessionManager({ spawn: () => pty });
  const entry = mgr.open({ key: terminalKey('box1', 'a'), box: { id: 'box1', host: 'h' }, session: 'worker-site-1', size: { cols: 80, rows: 24 }, attachOnly: true });
  let seen = null;
  mgr.onExit(entry, () => { seen = entry.exitCode; });
  exitCb({ exitCode: 94 });
  expect(seen).toBe(94);
  expect(entry.exited).toBe(true);
});

test('ensureSizedViewer attaches only, when told the session is not the terminal\'s to create', () => {
  const spawned = [];
  const mgr = createSessionManager({ spawn: (cmd, argv) => { spawned.push(argv); return fakePty(); } });
  mgr.ensureSizedViewer({ box: BOX, session: 'worker-site-1', clientId: 'dev1', cols: 48, rows: 90, attachOnly: true });
  mgr.ensureSizedViewer({ box: BOX, session: 'main', clientId: 'dev2', cols: 48, rows: 90 });
  expect(spawned[0].at(-1)).toContain("attach-session -t '=worker-site-1'");
  expect(spawned[0].at(-1)).not.toContain('new-session');
  expect(spawned[1].at(-1)).toBe('tmux -u new-session -A -s main');
});

test('knownHostsFile reaches the attach and the provision argv; without it neither names a file', () => {
  const KH = 'UserKnownHostsFile=/srv/t/data/known_hosts';
  const argvs = (opts) => {
    const seen = [];
    const mgr = createSessionManager({ spawn: (_cmd, argv) => { seen.push(argv); return fakePty(); }, ...opts });
    mgr.open({ key: 'kh1', box: { host: 'h' }, session: 'web', size: { cols: 80, rows: 24 } });
    mgr.provision({ key: provisionKey('kh1'), box: { host: 'h' }, script: 'echo hi' });
    return seen;
  };
  const withFile = argvs({ knownHostsFile: '/srv/t/data/known_hosts' });
  expect(withFile).toHaveLength(2);
  for (const argv of withFile) expect(argv).toContain(KH);
  const without = argvs({});
  expect(without).toHaveLength(2);
  for (const argv of without) expect(argv.some((a) => String(a).includes('UserKnownHostsFile'))).toBe(false);
});
