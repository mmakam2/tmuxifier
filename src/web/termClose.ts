// The WebSocket close code a terminal pane sends when it is leaving for good (the
// pane is being replaced), so the server drops that viewer's PTY at once instead
// of holding it for the reconnect grace window. Mirrors TERM_RELEASE_CODE in
// src/server/sessions.js; test/termClose.test.js pins the two together.
export const TERM_RELEASE_CODE = 4000;

// The close code `/term` sends when a pane asked for a session the terminal may
// not create and that session is not on the box (a worker whose agent exited, a
// session someone killed). The pane then goes back to the box's own session and
// does not retry. Mirrors TERM_NO_SESSION_CODE in src/server/sessions.js.
export const TERM_NO_SESSION_CODE = 4005;
