// Which sockets were opened under which browser session.
//
// A WebSocket is authenticated once, at its upgrade. Without this, a terminal
// opened under a session outlived that session's logout until the socket
// happened to drop: signing out of a browser left its terminals attached, and
// a cookie copied elsewhere kept whatever it had already opened. /term,
// /voice-link and /live register here right after their auth check, under the
// digest sessionStore.js knows the session by, and ending the session ends them.
//
// Closing a /term socket is what a closed tab does, no more: the tmux session
// on the box is untouched and the viewer's grace window applies.
//
// Closing a WebSocket is a handshake, and the peer does not have to finish it:
// `ws` keeps delivering a peer's frames while it waits, for 30 s. A client
// holding a copied cookie could keep typing through that wait. So a close here
// is followed by `terminate()` after `terminateMs`, answered or not, and every
// message handler in server.js drops frames of a socket that is no longer open
// (a test reads the source for that guard).
//
// Three ways a session ends reach this file. A logout and the oldest session
// making room for a 65th are told to it (`end`). Expiry is not an event, so a
// sweep asks the store about every registered digest once a minute; the timer
// exists only while something is registered and never holds the process open.

const CODE = 1008;
const REASON = 'logged out';

export function createSessionSockets({ alive, sweepMs = 60_000, terminateMs = 2000, setIntervalFn = setInterval, clearIntervalFn = clearInterval, setTimeoutFn = setTimeout }) {
  const bySession = new Map(); // digest -> Set<socket>
  let count = 0;
  let timer = null;

  function close(socket) {
    try { socket.close(CODE, REASON); } catch { /* already gone */ }
    // Terminating a socket that did close in the meantime does nothing.
    const t = setTimeoutFn(() => { try { socket.terminate?.(); } catch { /* already gone */ } }, terminateMs);
    t?.unref?.();
  }
  function startTimer() {
    if (timer !== null) return;
    timer = setIntervalFn(sweep, sweepMs);
    timer?.unref?.();
  }
  function stopTimerIfIdle() {
    if (count === 0 && timer !== null) { clearIntervalFn(timer); timer = null; }
  }
  function end(digests) {
    for (const digest of digests) {
      const set = bySession.get(digest);
      if (!set) continue;
      bySession.delete(digest);
      count -= set.size;
      for (const socket of set) close(socket);
    }
    stopTimerIfIdle();
  }
  function sweep() {
    end([...bySession.keys()].filter((digest) => !alive(digest)));
  }

  return {
    // Returns the function that forgets this socket, or null when the session
    // is already over: a logout can land between a socket's auth check and this
    // call, and that socket must not survive it.
    add(digest, socket) {
      if (!alive(digest)) { close(socket); return null; }
      let set = bySession.get(digest);
      if (!set) { set = new Set(); bySession.set(digest, set); }
      set.add(socket);
      count += 1;
      startTimer();
      return () => {
        const current = bySession.get(digest);
        if (!current || !current.delete(socket)) return;
        count -= 1;
        if (current.size === 0) bySession.delete(digest);
        stopTimerIfIdle();
      };
    },
    end,
    sweep,
    size: () => count,
    stop() {
      if (timer !== null) { clearIntervalFn(timer); timer = null; }
    },
  };
}
