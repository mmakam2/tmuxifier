// Agent workers: the remote script that starts an interactive agent on a box in its own
// detached tmux session, the one script that closes such a session, and the parsers for their
// result lines (design section 5.2; the origin mark and the close, sections 8.2 and 8.4 of
// docs/superpowers/specs/2026-12-05-worker-status-notes-and-idle-close-design.md).
//
// The script runs over ssh under the box's LOGIN shell (sh, bash or zsh, bare PATH) and ends
// every run with one `WORKER: <code>` line and exit 0, in this order:
//
//   tmux resolved (command -v, then the fallback sweep)   else  WORKER: no-tmux
//   [ -d '<dir>' ]                                        else  WORKER: no-dir
//   the agent is installed (on PATH or ~/.local/bin)      else  WORKER: no-agent-binary
//   only with `trust: true`, the folder-trust write       then  WORKER-TRUST: <code>
//   no session named exactly '=<session>'                 else  WORKER: exists
//   new-session ... (the launch line below)
//   set-option ... @tmuxifier-worker <origin> || true     then  WORKER: started
//
// `set -eu`: a tmux failure on the launch exits non-zero with no `WORKER:` line, so the caller
// never reads a failed launch as `started`.
//
// The origin mark (design 8.2): right after new-session the script sets the session's user
// option `@tmuxifier-worker` to `mail` (a message started it) or `operator` (the browser's
// Start), a word looked up in the closed WORKER_ORIGINS table immediately before it is quoted.
// A failed mark never fails the start: such a worker, like one started before this version
// (no option at all), is simply never closed automatically.
//
// Exact targets on tmux 3.6 (measured on the private bench server, test/helpers/workerBench.js):
// has-session and kill-session take a target-session, so `-t '=<session>'` is exact. set-option,
// show-options and display-message take a target-pane, where `=<session>` alone is not read as
// the session: set-option refuses it ("no such session"), and show-options -q and
// display-message print nothing for it and exit 0. `-t '=<session>:'` (the session's current
// window) is the exact form for those three, the same form localShellActions.js uses. A bare
// name is never a target: it prefix-matches (`worker-api-1` would hit `worker-api-10`).
//
// The close script (design 8.4) ends every run with one `WORKER-CLOSE: <code>` line and exit 0,
// in this order:
//
//   tmux resolved (as above)                                        else  WORKER-CLOSE: no-tmux
//   has-session -t '=<session>'                                     else  WORKER-CLOSE: gone
//   show-options -t '=<session>:' -qv @tmuxifier-worker is `mail`   else  WORKER-CLOSE: not-mail
//   display-message -p -t '=<session>:' '#{session_attached}' is 0  else  WORKER-CLOSE: attached
//   display-message ... '#{session_grouped}:#{session_group_size}'
//                                    is `0:` or `1:1`               else  WORKER-CLOSE: shared
//   list-windows -t '=<session>' -F '#{window_linked}' is all 0     else  WORKER-CLOSE: shared
//   kill-session -t '=<session>'                                    then  WORKER-CLOSE: closed
//
// `shared` (issue #46): a window of the session that another session also holds, because the
// operator made a grouped session (`new-session -t`) or linked one window (`link-window`). Two
// things are then true that the attached count does not show. A client on the other session is
// counted there, so the worker's own `session_attached` reads 0 with its window on somebody's
// screen. And kill-session ends only the worker's name: the window and the agent in it go on
// in the other session, so `closed` would be false. Such a worker is left alone whether or not
// anybody is attached, until the other session ends or the window is unlinked.
//
// It takes two reads, because tmux versions disagree about `window_linked` (measured on the
// bench's 3.6 and on a real box's 3.5a; read in format.c and session.c of 2.6, 3.0a, 3.5a and
// 3.6). Up to 3.5a it compares the window's link count with the size of the session's group,
// so every window of a grouped session reads 0 there: the first candidate fix read only the
// window listing, passed every test on 3.6 and closed a grouped worker on 3.5a. From 3.6 it
// reads 1 for any window more than one session holds.
//   - The group: `session_grouped` (every version since 2.1) is 0, or `session_group_size`
//     (2.9 and later) is 1, a group the other session has left. A grouped session on a tmux
//     with no size reads `1:` and is `shared`.
//   - The windows: `window_linked` 0 for every window, not only the current one. This is what
//     catches `link-window`, on every version. list-windows takes a target-session, so
//     `=<session>` is exact.
// The formats that count a group's clients (`session_group_attached`) exist only since 3.1 and
// would not cover a group nobody is attached to; they are not used.
//
// It fails closed: an option it cannot read (an error, an empty value, a session option tmux
// does not have) is `not-mail`, an attached count it cannot read is `attached`, and a group or
// a window listing it cannot read (an error, no line, any other value, no `tr`) is `shared`,
// so nothing is killed that is not provably a mail worker with nobody looking at it and no
// other session holding it. show-options without
// -A reads the session's own value only, never one inherited from a global `set -g`. Only the
// kill can end the script early: under `set -e` a failed kill exits non-zero with no line. The
// session name is re-checked with isWorkerSession (SESSION_NAME_RE and the worker shape)
// immediately before it is quoted, whatever the caller checked.
//
// The launch line (spike of 2026-11-19, design section 4; Claude Code 2.1.328, tmux 3.6):
//
//   | How the session is created                                         | Result                |
//   |--------------------------------------------------------------------|-----------------------|
//   | new-session -d -s <name> -c <dir> 'claude'                         | Fails                 |
//   | new-session -d -s <name> -c <dir>, then send-keys `claude`         | Works, leaves a shell |
//   | new-session -d -s <name> -c <dir> "exec <shell> -ic 'exec claude'" | Works, zsh and bash   |
//   | the same with -lic                                                 | Works                 |
//
// The plain command fails because tmux runs it with `default-shell -c`, a non-interactive
// shell that reads no rc file: the rc lines setup wrote are what put ~/.local/bin on PATH and
// export the Claude token, so `claude` is not found (and would have no token), and the session
// ends at once with no trace. `exec "$SHELL" -ic 'exec claude'` makes the pane an interactive
// shell that reads its rc files and then becomes the agent, so `pane_current_command` is the
// agent and `/exit` ends the session instead of leaving a shell behind. `"$SHELL"` is single-
// quoted in this script, so it is expanded inside tmux, where tmux sets SHELL to its own
// default-shell for the command it runs: the pane's shell is the one an operator's own panes
// get, whatever the login shell running this script is
// (test/agentWorkerScript.integration.test.js pins every pairing of sh/bash/zsh script shell
// and bash/zsh default-shell).
//
// The folder-trust write (design section 5.5; key measured in section 4): Claude Code stops a
// new session in a directory it has not seen at its trust dialog, default "No, exit", with no
// hook and no marker. `projects["<dir>"].hasTrustDialogAccepted = true` in ~/.claude.json
// skips it. That key is not a documented contract; when it stops working the worker stops at
// the dialog and the stuck report covers it, so nothing here fails the start. It prints one of
// WORKER_TRUST_CODES and the script goes on to launch whatever it printed:
//   - no-json-tool: none of jq, node, python3 (that order) is on PATH; nothing is read.
//   - already: the key is already literally `true`. Nothing is written: running Claude Code
//     sessions rewrite ~/.claude.json, so a rewrite we do not need could only lose theirs.
//   - written: the key set, every other key and value kept, in a temp file beside the file
//     and moved in only when the tool exited 0 and the temp reads back with the key true. The
//     temp is a `cp -p` copy, so the file's mode survives. A file that did not exist is created
//     0600 holding only the key, put in place with `ln` so a file Claude Code created in the
//     meantime is never replaced.
//   - failed: anything else, the file untouched. Unparseable JSON (or two values), a top level,
//     `projects` or `projects["<dir>"]` that is present and not an object, a ~/.claude.json that
//     is a symlink (a rename would replace the link with a file) or not a regular file, a tool
//     or file error.
// The directory reaches each tool as one single-quoted argument, never inside program text;
// the programs are constants. Large integer literals may lose precision under jq < 1.7 or node
// (~/.claude.json holds timestamps in ms, well inside 2^53).
//
// Everything interpolated is checked here, immediately before it is single-quoted: the session
// against SESSION_NAME_RE (validated, never rewritten: no sanitizeSession), the directory
// against isWorkerDir (a stored record is a file, not proof), and the launch word comes from
// the closed WORKER_AGENTS table by an own-key lookup. A lead may ask for a model and an effort
// (`--model`, `--effort`, after the launch word): each is looked up in AGENT_MODELS or
// AGENT_EFFORTS and the word written is the list's own entry, so nothing a lead sent is in the
// script. Neither asked for is the launch line without either option; a word outside its list throws.

import { SESSION_NAME_RE, shSingleQuote } from './sshCommand.js';
import {
  AGENT_EFFORTS, AGENT_MODELS, WORKER_AGENTS, WORKER_MODES, WORKER_ORIGINS, isWorkerDir, isWorkerSession, runningWorkers, workerSessionName,
} from './agentWorkerRules.js';

export const WORKER_CODES = Object.freeze(['started', 'exists', 'no-tmux', 'no-dir', 'no-agent-binary']);
export const WORKER_TRUST_CODES = Object.freeze(['written', 'already', 'failed', 'no-json-tool']);
export const CLOSE_CODES = Object.freeze(['no-tmux', 'gone', 'not-mail', 'attached', 'shared', 'closed']);

// The session's user option that records its origin (a constant: it reaches the scripts
// unquoted), and the one origin the close script accepts, looked up in the closed table. The
// mail hub passes the same word to `start`, so what it marks and what `close` accepts are one.
const ORIGIN_OPTION = '@tmuxifier-worker';
export const MAIL_ORIGIN = WORKER_ORIGINS[WORKER_ORIGINS.indexOf('mail')];

// The launch word is a table constant, re-checked anyway: it reaches the script unquoted
// inside `command -v`, the ~/.local/bin test and the launch line.
const LAUNCH_WORD_RE = /^[a-z][a-z0-9-]{0,31}$/;

const RESULT_LINE_RE = /^WORKER: ([a-z-]+)$/;
const TRUST_LINE_RE = /^WORKER-TRUST: ([a-z-]+)$/;
const CLOSE_LINE_RE = /^WORKER-CLOSE: ([a-z-]+)$/;

// The trust programs. Each takes a mode (`check` or `set`), the directory and a file path as
// arguments. `check` exits 0 only when the file is one JSON object whose
// projects[dir].hasTrustDialogAccepted is literally true. `set` prints the file with that key
// set, or exits non-zero on a shape it must not touch.
// jq: --slurp so empty input or two concatenated values fail instead of passing through; -e
// so `check`'s false exits 1.
const JQ_TRUST = [
  'if length != 1 or (.[0] | type) != "object" then error("top") else .[0] end',
  '| if $m == "check" then',
  '    (.projects | type) == "object" and (.projects[$d] | type) == "object"',
  '    and .projects[$d].hasTrustDialogAccepted == true',
  '  else',
  '    if has("projects") and (.projects | type) != "object" then error("projects") else . end',
  '    | if ((.projects // {}) | has($d)) and (.projects[$d] | type) != "object" then error("project") else . end',
  '    | .projects[$d].hasTrustDialogAccepted = true',
  '  end',
].join(' ');

const NODE_TRUST = [
  'const fs=require("fs");const m=process.argv[1],k=process.argv[2];',
  'const isObj=(v)=>v!==null&&typeof v==="object"&&!Array.isArray(v);',
  'const has=(o,x)=>Object.prototype.hasOwnProperty.call(o,x);',
  'const d=JSON.parse(fs.readFileSync(process.argv[3],"utf8"));',
  'if(!isObj(d))process.exit(2);',
  'if(m==="check"){const p=has(d,"projects")?d.projects:null;',
  'process.exit(isObj(p)&&has(p,k)&&isObj(p[k])&&p[k].hasTrustDialogAccepted===true?0:1);}',
  'if(has(d,"projects")&&!isObj(d.projects))process.exit(2);',
  'if(!has(d,"projects"))d.projects={};',
  'if(has(d.projects,k)&&!isObj(d.projects[k]))process.exit(2);',
  'if(!has(d.projects,k))d.projects[k]={};',
  'd.projects[k].hasTrustDialogAccepted=true;',
  'process.stdout.write(JSON.stringify(d,null,2)+"\\n");',
].join('');

// Read and written as UTF-8 bytes, so a C-locale box neither fails on nor escapes non-ASCII.
const PY_TRUST = [
  'import json,sys',
  'm,k=sys.argv[1],sys.argv[2]',
  'd=json.loads(open(sys.argv[3],"rb").read().decode("utf-8"))',
  'if not isinstance(d,dict): sys.exit(2)',
  'p=d.get("projects")',
  'if m=="check": sys.exit(0 if isinstance(p,dict) and isinstance(p.get(k),dict) and p[k].get("hasTrustDialogAccepted") is True else 1)',
  'if "projects" in d and not isinstance(p,dict): sys.exit(2)',
  'p=d.setdefault("projects",{})',
  'if k in p and not isinstance(p[k],dict): sys.exit(2)',
  'p.setdefault(k,{})["hasTrustDialogAccepted"]=True',
  'sys.stdout.buffer.write((json.dumps(d,indent=2,ensure_ascii=False)+"\\n").encode("utf-8"))',
].join('\n');

// The trust block (see the header). `qdir` is the already single-quoted directory. Every
// command that can fail sits in a condition or a non-final `&&` element, so `set -e` never
// ends the script here.
function trustBlock(qdir) {
  const sq = shSingleQuote;
  return [
    'if command -v jq >/dev/null 2>&1; then TRUST_TOOL=jq',
    'elif command -v node >/dev/null 2>&1; then TRUST_TOOL=node',
    'elif command -v python3 >/dev/null 2>&1; then TRUST_TOOL=python3',
    'else TRUST_TOOL=; fi',
    'trust_json() {',
    '  case $TRUST_TOOL in',
    `    jq) jq -s -e --arg m "$1" --arg d ${qdir} ${sq(JQ_TRUST)} "$2" ;;`,
    `    node) node -e ${sq(NODE_TRUST)} "$1" ${qdir} "$2" ;;`,
    `    python3) python3 -c ${sq(PY_TRUST)} "$1" ${qdir} "$2" ;;`,
    '    *) return 1 ;;',
    '  esac',
    '}',
    'TRUST_F="$HOME/.claude.json"',
    'TRUST_T="$HOME/.claude.json.tmuxifier-trust.$$"',
    'TRUST=failed',
    'if [ -z "$TRUST_TOOL" ]; then TRUST=no-json-tool',
    // A link is never replaced by a file; neither is anything else that is not a regular file.
    'elif [ -L "$TRUST_F" ]; then :',
    'elif [ -f "$TRUST_F" ]; then',
    '  if trust_json check "$TRUST_F" >/dev/null 2>&1; then TRUST=already',
    '  elif rm -f "$TRUST_T" && cp -p "$TRUST_F" "$TRUST_T" 2>/dev/null \\',
    '      && trust_json set "$TRUST_F" > "$TRUST_T" 2>/dev/null \\',
    '      && trust_json check "$TRUST_T" >/dev/null 2>&1 \\',
    '      && mv -f "$TRUST_T" "$TRUST_F" 2>/dev/null; then TRUST=written',
    '  fi',
    'elif [ ! -e "$TRUST_F" ]; then',
    `  if ( umask 077 && rm -f "$TRUST_T" "$TRUST_T.src" && printf '{}' > "$TRUST_T.src" \\`,
    '      && trust_json set "$TRUST_T.src" > "$TRUST_T" ) 2>/dev/null \\',
    '      && trust_json check "$TRUST_T" >/dev/null 2>&1 \\',
    '      && ln "$TRUST_T" "$TRUST_F" 2>/dev/null; then TRUST=written',
    '  fi',
    'fi',
    'rm -f "$TRUST_T" "$TRUST_T.src"',
    'echo "WORKER-TRUST: $TRUST"',
  ];
}

// ` --<name> <word>` with the list's own word, '' when nothing was asked for (see the header).
function launchOption(name, list, asked) {
  if (asked === undefined) return '';
  const at = typeof asked === 'string' ? list.indexOf(asked) : -1;
  if (at < 0) throw new Error(`unknown ${name}`);
  return ` --${name} ${list[at]}`;
}

export function buildWorkerStartRemote({ session, dir, agent = 'claude', trust = false, origin = 'operator', model, effort } = {}) {
  if (typeof session !== 'string' || !SESSION_NAME_RE.test(session)) throw new Error('bad worker session name');
  if (!isWorkerDir(dir)) throw new Error('bad worker directory');
  if (typeof agent !== 'string' || !Object.hasOwn(WORKER_AGENTS, agent)) throw new Error('unknown worker agent');
  const word = WORKER_AGENTS[agent].launch;
  if (typeof word !== 'string' || !LAUNCH_WORD_RE.test(word)) throw new Error('bad worker launch word');
  // The origin word written is the table's own entry, never the caller's value.
  const at = typeof origin === 'string' ? WORKER_ORIGINS.indexOf(origin) : -1;
  if (at < 0) throw new Error('unknown worker origin');
  const options = launchOption('model', AGENT_MODELS, model) + launchOption('effort', AGENT_EFFORTS, effort);

  const sess = shSingleQuote(session);
  const exact = shSingleQuote(`=${session}`);
  const exactPane = shSingleQuote(`=${session}:`);
  const qdir = shSingleQuote(dir);
  const launch = shSingleQuote(`exec "$SHELL" -ic 'exec ${word}${options}'`);
  return [
    'set -eu',
    // Same resolution as buildEnsureSessionRemote: the login shell's PATH is not an
    // interactive shell's.
    'TMUX_BIN="$(command -v tmux || true)"',
    'if [ -z "$TMUX_BIN" ]; then',
    '  for p in /usr/bin/tmux /usr/local/bin/tmux /bin/tmux; do if [ -x "$p" ]; then TMUX_BIN="$p"; break; fi; done',
    'fi',
    "if [ -z \"$TMUX_BIN\" ]; then echo 'WORKER: no-tmux'; exit 0; fi",
    `if [ ! -d ${qdir} ]; then echo 'WORKER: no-dir'; exit 0; fi`,
    // The same presence test as the hook installer.
    `if ! command -v ${word} >/dev/null 2>&1 && [ ! -x "$HOME/.local/bin/${word}" ]; then echo 'WORKER: no-agent-binary'; exit 0; fi`,
    ...(trust === true ? trustBlock(qdir) : []),
    // Exact target: a bare name prefix-matches (`worker-api-1` would hit `worker-api-10`).
    `if "$TMUX_BIN" has-session -t ${exact} 2>/dev/null; then echo 'WORKER: exists'; exit 0; fi`,
    `"$TMUX_BIN" new-session -d -s ${sess} -c ${qdir} ${launch}`,
    // The origin mark (see the header): a failure never fails the start.
    `"$TMUX_BIN" set-option -t ${exactPane} ${ORIGIN_OPTION} ${shSingleQuote(WORKER_ORIGINS[at])} 2>/dev/null || true`,
    "echo 'WORKER: started'",
  ].join('\n');
}

// The close script (see the header). Every check sits in a condition and every read falls back
// to an empty value, so `set -e` can end the script only at the kill itself: a kill that fails
// exits non-zero with no `WORKER-CLOSE:` line, and the caller never reads it as `closed`.
export function buildWorkerCloseRemote(session) {
  // Re-checked here, immediately before the name is quoted, whatever the caller checked.
  if (!isWorkerSession(session)) throw new Error('bad worker session name');
  const exact = shSingleQuote(`=${session}`);
  const exactPane = shSingleQuote(`=${session}:`);
  return [
    'set -eu',
    'TMUX_BIN="$(command -v tmux || true)"',
    'if [ -z "$TMUX_BIN" ]; then',
    '  for p in /usr/bin/tmux /usr/local/bin/tmux /bin/tmux; do if [ -x "$p" ]; then TMUX_BIN="$p"; break; fi; done',
    'fi',
    "if [ -z \"$TMUX_BIN\" ]; then echo 'WORKER-CLOSE: no-tmux'; exit 0; fi",
    `if ! "$TMUX_BIN" has-session -t ${exact} 2>/dev/null; then echo 'WORKER-CLOSE: gone'; exit 0; fi`,
    `ORIGIN="$("$TMUX_BIN" show-options -t ${exactPane} -qv ${ORIGIN_OPTION} 2>/dev/null || true)"`,
    `if [ "$ORIGIN" != ${shSingleQuote(MAIL_ORIGIN)} ]; then echo 'WORKER-CLOSE: not-mail'; exit 0; fi`,
    `ATTACHED="$("$TMUX_BIN" display-message -p -t ${exactPane} '#{session_attached}' 2>/dev/null || true)"`,
    "if [ \"$ATTACHED\" != '0' ]; then echo 'WORKER-CLOSE: attached'; exit 0; fi",
    // Not in a group, or the only session left in one (see the header for why both reads).
    `GROUP="$("$TMUX_BIN" display-message -p -t ${exactPane} '#{session_grouped}:#{session_group_size}' 2>/dev/null || true)"`,
    "case \"$GROUP\" in 0:|1:1) ;; *) echo 'WORKER-CLOSE: shared'; exit 0;; esac",
    // One 0 or 1 per window, joined: anything but zeros, or nothing at all, is `shared`. A
    // failed listing leaves the pipe's output empty, and so does a missing `tr`.
    `LINKED="$("$TMUX_BIN" list-windows -t ${exact} -F '#{window_linked}' 2>/dev/null | tr -d '\\n' || true)"`,
    "case \"$LINKED\" in ''|*[!0]*) echo 'WORKER-CLOSE: shared'; exit 0;; esac",
    `"$TMUX_BIN" kill-session -t ${exact}`,
    "echo 'WORKER-CLOSE: closed'",
  ].join('\n');
}

function lastCode(stdout, re, codes) {
  if (typeof stdout !== 'string') return null;
  const lines = stdout.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = re.exec(lines[i]);
    if (m && codes.includes(m[1])) return m[1];
  }
  return null;
}

// The code of the last line that is exactly `WORKER: <code>` with a known code; else null.
// The script's output is box output: nothing is trimmed into a match.
export function parseWorkerResult(stdout) {
  return lastCode(stdout, RESULT_LINE_RE, WORKER_CODES);
}

// The same rule for the trust line: `written`, `already`, `failed`, `no-json-tool`, or null
// (trust was off, or the script ended before the block).
export function parseWorkerTrust(stdout) {
  return lastCode(stdout, TRUST_LINE_RE, WORKER_TRUST_CODES);
}

// The same rule for the close script's line: one of CLOSE_CODES, or null.
export function parseWorkerCloseResult(stdout) {
  return lastCode(stdout, CLOSE_LINE_RE, CLOSE_CODES);
}

// The starter (design section 5.2): the one `start` the mail hub and the operator's route call,
// and the one `close` (design 8.4).
//
//   start(box, { project, mode = 'interactive', origin = 'operator', model, effort })
//     -> { ok: true, session, project, trust }   trust: parseWorkerTrust's code, or null
//      | { ok: false, code }                     one of START_CODES
//
// `origin` is the word the start script marks the session with (WORKER_ORIGINS): the hub passes
// `mail`, the operator's route leaves the default. One outside the table makes the script
// builder throw before anything runs, which `start` answers as `start-failed`. `model` and
// `effort` (AGENT_MODELS, AGENT_EFFORTS; absent for the box's own default) are what the new agent
// is launched with, and one outside its list ends the same way.
//
// Checks, in this order, before anything reaches the box: `mode` in WORKER_MODES (bad-mode);
// the box's setup job not running (setup-running: rc files before sessions); a listing for the
// box (unreachable: `sessionsOf` is the poller's view, null when the last sweep could not
// reach it); the project in the box's record, no name meaning the first (no-project); fewer
// running workers than the record's `max` (worker-cap). Which session names are taken comes from
// `sessionsOf`; which workers are running from `panesOf` (the poller's pane rows: a worker runs
// when any pane of its session runs `claude`), read in the same synchronous step. With no pane
// listing (`panesOf` absent or null: not known, or not complete) the session rows stand in, one
// row per session for its active pane. Then the script, once, with the
// lowest free `worker-<project>-<n>`; on `exists` (a session the listing did not show) once
// more with the next number. A second `exists`, a non-zero exit (a launch that lost a race
// fails under `set -e` with no result line), an unparseable result, or any throw or rejection
// on the way is `start-failed`: `start` never throws.
//
// Calls for one box run one after another on a per-box chain, so two sends arriving together
// never race for one name, and a close never interleaves with a start of the same box.
//
// A start that could not answer in time starts nothing (issue #45). A lead's `tmx send` waits
// 30 s for its answer, a limit that lives on the boxes and changes only with a setup rerun, and
// the hub goes on with a send whose caller gave up: the worker would start and take the task
// while the lead, told only that its message may or may not have been sent, sends it again to a
// second worker. So `start` notes when it was asked, and a script run is begun only if it can
// still END within START_ANSWER_MS of that moment, that is within START_ANSWER_MS -
// START_TIMEOUT_MS (14 s) of it. Later than that, at the first run (the start waited on the
// chain behind a running close or other starts) or at the retry after `exists`, the answer is
// `busy` and nothing more reaches the box: `busy` always means no worker was started, so the
// lead may simply send again. The checks that reach nothing (bad-mode to worker-cap) still come
// first, whatever the wait. With no wait both runs fit: 2 x START_TIMEOUT_MS is inside
// START_ANSWER_MS.
//
// Names a mail thread still holds (`mailNames(boxId)`, injected: the worker session names a
// mail thread on the box still names while it is live for them, open or closed holding something
// kept for that name; agentMailHub.js `openWorkerNames`). A worker's name `worker-<p>-<n>` is
// handed out again once its session is gone, and mail is addressed to a session by name: until
// the mail hub has closed the old thread and dropped what it kept, a new session under that name
// would inherit the old thread's mail. So those names count as taken when the next name is chosen, exactly like a listed or
// held name, but not as running (they are not sessions, so they never use up `max`). Each is
// used only if it passes isWorkerSession, and only as a lookup key, never in a script; an answer
// that is not an array, or a throw, is no names and never fails a start.
//
// A name handed out (`onStarted(boxId, session)`, injected; agentMailHub.js `workerStarted`). The
// script answers `started` only after its own exact `has-session` found no session of that name,
// so whoever held the name before is gone at that moment, and the session now under it is
// another worker. `startNow` says so once per start, synchronously, right after `started` and
// before `start` answers: the mail hub then stops counting the new session as a side of the
// threads that named the earlier holder, before a thread for the new one can exist. Not called
// for `exists` (that session is whoever it was) nor for any start that failed. Its return value
// is ignored and a throw is logged: it never fails or delays a start.
//
//   close(box, session) -> { ok: true } | { ok: false, code }
//
// code: `bad-session` (the name fails isWorkerSession; nothing runs), `busy` (below),
// `setup-running` (the box's setup job runs; nothing reaches the box), a CLOSE_CODES entry other
// than `closed`, or `close-failed` (a non-zero exit, a timeout, no allowlisted result line, any
// throw on the way). On the same per-box chain as `start`; never throws. The starter's own
// memory of its starts is left as it is: a closed name it still remembers only stays taken a
// little longer.
//
// A close never waits (issues #45, #49). It names its worker by session name only, and a name is
// handed out again once its session is gone: a close left waiting behind a start would run after
// that start, and if the start had just put a new worker under the name, the close would find a
// `mail` session nobody is attached to and kill it, taking a task its lead had just sent. So
// `close` asked while anything of the box is on the chain, queued or running (a start, another
// close), answers `busy` at once and nothing reaches the box; the caller asks again later (the
// mail hub at its next look). A close therefore begins the moment it is asked, about the session
// the caller had just judged, and a start asked meanwhile waits for it: no start can run
// between the ask and the kill. It also never stands in front of a start for longer than its
// own run (CLOSE_TIMEOUT_MS).
//
// Idle workers (design 8.3). `close` decides nothing about idleness: its one caller is the mail
// hub (agentMailHub.js, "Idle workers"), which keeps how long each worker has looked quiet, reads
// the box's `closeIdleMin`, checks the worker's mail, and asks for at most one close per box at a
// time. The script's own checks are the last word on the box: a session that is not marked `mail`
// or that has a client attached is refused whatever the hub saw, and the hub remembers those two
// answers (`not-mail` until the session leaves the listing, `attached` for five minutes) so it does
// not ask again on every look. The browser's Start passes no origin, so `operator`: such a worker,
// like one started before the mark existed, is never closed this way.
//
// The listing lags a start: it is the poller's last applied read, which may have been taken
// before the session existed. So the starter remembers what it started, START_MEMORY_MS per
// name, with `seq`, the box's listing clock (`listingSeq`, statusPoller.listingSeq: how many
// of the box's status reads have been applied, under the poller's rule that a read is applied
// only if it STARTED after the previously applied one was applied) read once the session was
// started. At the next start, `listingSeq` is read in the same synchronous step as the
// listing, and for each remembered name:
//   - less than 2 reads applied since (or no `listingSeq`): the listing may predate the
//     session, so the name counts as taken and as running whatever the listing says. Without
//     this two sends together would both see no worker under a cap of one, and the second
//     would try the first's name. One read is not enough: it may have started before the start
//     and only been applied after it.
//   - 2 or more: the second began after the first was applied, so after the start; the
//     listing is the authority. A name it does not show is forgotten now (the worker was
//     killed or exited), and the next start may take its number and its place under the cap.
//     A listed name is taken; it is running when a pane of it runs `claude` (runningWorkers), or
//     while the start is younger than START_SETTLE_MS, because the pane may still be the shell
//     reading its rc files before it becomes the agent.
// A read the poller declines (it overlapped one already applied) does not advance the clock,
// so a start whose follow-up probe was declined falls back to the rule for fewer than 2 reads.
// A failed read that is applied in order does advance it (statusPoller.js `settle`), but it
// leaves the box's listing unknown, so the next `start` answers `unreachable` before the names
// are looked at. The memory is per process: after a restart the box's own listing is the
// only count, which is what the design asks for.

export const START_CODES = Object.freeze([
  'bad-mode', 'setup-running', 'unreachable', 'no-project', 'worker-cap', 'busy',
  'no-tmux', 'no-dir', 'no-agent-binary', 'start-failed',
]);
// One run of the start script over ssh. A start may run it twice (an `exists` retry), and both
// runs must fit inside the 30 s a lead's `tmx send` waits for its answer (`request POST
// /v1/threads 30` in tmuxifier-mail.sh), with room left for the hub's own reads: 2 x 12 s.
export const START_TIMEOUT_MS = 12000;
// From the moment `start` is asked, the time by which its last script run must have ended (see
// "A start that could not answer in time" above): the 30 s of `tmx send`, less 4 s for the
// hub's own reads on both sides of the start and the answer's way back to the box.
export const START_ANSWER_MS = 26000;
export const START_MEMORY_MS = 60000;
export const START_SETTLE_MS = 15000;
// One run of the close script over ssh, the same budget as one start run.
export const CLOSE_TIMEOUT_MS = 12000;
// Reads applied since a start after which the listing is the authority on it (see above).
const LISTING_READS = 2;

export function createAgentWorkers({
  execCommand, workerStore, setupRunning, sessionsOf, panesOf = null, listingSeq = null, mailNames = () => [], onStarted = null,
  now = () => Date.now(),
}) {
  const chains = new Map(); // box id -> tail of that box's chain
  const started = new Map(); // box id -> Map(session name -> { at, seq }) of this starter's starts

  const fail = (code) => ({ ok: false, code });

  // The worker names a live mail thread on the box still names (see the header): taken, not
  // running. Only strict worker names are kept, and only as lookup keys. Anything that is not an
  // array, or a throw, is no names: it never fails a start.
  function mailHeldNames(boxId) {
    if (typeof mailNames !== 'function') return [];
    try {
      const names = mailNames(boxId);
      return Array.isArray(names) ? names.filter(isWorkerSession) : [];
    } catch { return []; }
  }

  // The box's listing clock, or null without one (or with an answer that is not a count).
  function clockOf(boxId) {
    if (typeof listingSeq !== 'function') return null;
    try {
      const n = listingSeq(boxId);
      return Number.isFinite(n) ? n : null;
    } catch { return null; }
  }

  // The names this starter started on the box that count as taken and as running whatever the
  // listing shows (see above). `clock` is clockOf(boxId), read with `listed`. Names older than
  // START_MEMORY_MS, and names the listing has had time to show and does not, are dropped.
  function heldNames(boxId, listed, clock) {
    const mine = started.get(boxId);
    if (!mine) return new Set();
    const t = now();
    const listedNames = new Set(listed.map((s) => s.name));
    const held = new Set();
    for (const [name, { at, seq }] of mine) {
      if (at <= t - START_MEMORY_MS) mine.delete(name);
      else if (clock === null || seq === null || clock - seq < LISTING_READS) held.add(name);
      else if (!listedNames.has(name)) mine.delete(name);
      else if (t - at < START_SETTLE_MS) held.add(name);
    }
    if (mine.size === 0) started.delete(boxId);
    return held;
  }

  function remember(boxId, session) {
    if (!started.has(boxId)) started.set(boxId, new Map());
    started.get(boxId).set(session, { at: now(), seq: clockOf(boxId) });
  }

  // Tells `onStarted` that `session` was just started on the box (see the header). Never throws.
  function report(boxId, session) {
    if (typeof onStarted !== 'function') return;
    try {
      onStarted(boxId, session);
    } catch (e) {
      console.error(`[tmuxifier] agent workers: reporting the start of ${session} on box ${JSON.stringify(boxId)} failed: ${e?.message ?? e}`);
    }
  }

  async function runScript(box, session, project, asked) {
    const remote = buildWorkerStartRemote({ session, dir: project.dir, agent: 'claude', trust: project.trust, ...asked });
    const res = await execCommand(box, remote, { timeoutMs: START_TIMEOUT_MS });
    if (!res || res.code !== 0) return { code: null, stdout: '' };
    return { code: parseWorkerResult(res.stdout), stdout: res.stdout };
  }

  // May a script run still begin for a start asked at `asked`? Only while it could end in time.
  const inTime = (asked) => !(now() - asked > START_ANSWER_MS - START_TIMEOUT_MS);

  async function startNow(box, asked, { project, mode = 'interactive', origin = 'operator', model, effort } = {}) {
    if (!WORKER_MODES.includes(mode)) return fail('bad-mode');
    if (setupRunning(box.id)) return fail('setup-running');
    // The clock dates this listing: read in the same synchronous step, before any await.
    const sessions = sessionsOf(box.id);
    const panes = typeof panesOf === 'function' ? panesOf(box.id) : null;
    const clock = clockOf(box.id);
    if (!Array.isArray(sessions)) return fail('unreachable');
    const record = await workerStore.get(box.id);
    const proj = project == null
      ? record.projects[0]
      : record.projects.find((p) => p.name === project);
    if (!proj) return fail('no-project');

    const listed = sessions.filter((s) => s && typeof s.name === 'string');
    const held = heldNames(box.id, listed, clock);
    const rows = Array.isArray(panes) ? panes : listed.map((s) => ({ session: s.name, cmd: s.paneCmd }));
    const running = runningWorkers(rows.filter((p) => !(p && held.has(p.session)))) + held.size;
    if (running >= record.max) return fail('worker-cap');

    // Names a mail thread still holds are taken here, and only here: they are not in `running`.
    const taken = [...listed.map((s) => s.name), ...held, ...mailHeldNames(box.id)];
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!inTime(asked)) return fail('busy');
      const session = workerSessionName(proj.name, taken);
      const { code, stdout } = await runScript(box, session, proj, { origin, model, effort });
      if (code === 'started') {
        remember(box.id, session);
        report(box.id, session);
        return { ok: true, session, project: proj.name, trust: parseWorkerTrust(stdout) };
      }
      if (code !== 'exists') return fail(code === null ? 'start-failed' : code);
      taken.push(session);
    }
    return fail('start-failed');
  }

  async function closeNow(box, session) {
    if (!isWorkerSession(session)) return fail('bad-session');
    if (setupRunning(box.id)) return fail('setup-running');
    const res = await execCommand(box, buildWorkerCloseRemote(session), { timeoutMs: CLOSE_TIMEOUT_MS });
    const code = res && res.code === 0 ? parseWorkerCloseResult(res.stdout) : null;
    if (code === null) return fail('close-failed');
    return code === 'closed' ? { ok: true } : fail(code);
  }

  // Runs `job` after every earlier call for the box, on the one chain starts and closes share.
  function onChain(box, job, failCode) {
    const key = box?.id;
    const prev = chains.get(key) ?? Promise.resolve();
    const run = prev.then(job).catch(() => fail(failCode));
    chains.set(key, run);
    run.then(() => { if (chains.get(key) === run) chains.delete(key); });
    return run;
  }

  function start(box, opts) {
    let asked;
    try { asked = now(); } catch { return Promise.resolve(fail('start-failed')); }
    return onChain(box, () => startNow(box, asked, opts), 'start-failed');
  }

  // Never queued behind anything of the box (see the header): `busy` instead.
  function close(box, session) {
    if (!isWorkerSession(session)) return Promise.resolve(fail('bad-session'));
    if (chains.has(box?.id)) return Promise.resolve(fail('busy'));
    return onChain(box, () => closeNow(box, session), 'close-failed');
  }

  return { start, close };
}
