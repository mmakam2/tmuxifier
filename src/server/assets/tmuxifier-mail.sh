#!/bin/sh
# tmuxifier-mail
#
# tmx: agent mail on a Tmuxifier box (design 6.6, 6.7; attached files: attachments design 5.6).
# Installed as ~/.tmuxifier-mail/tmx and always run as `sh <path>`, so it never depends on the
# login shell. POSIX sh only (dash, bash --posix, busybox ash); tools: curl, tmux, sed, grep (with
# -o), sort, mkdir, rm, rmdir, sleep, cat, printf, wc, ls, find (with -maxdepth), chmod, mv, and
# sha256sum or `shasum -a 256` when one is there (with neither, a fetched file's digest is not
# checked).
#
# It speaks HTTP over the unix socket ${TMUXIFIER_MAIL_SOCK:-$HOME/.tmuxifier-mail/sock}, which
# Tmuxifier forwards onto the box. Every parameter travels through `curl --data-urlencode` (`-G`
# for a GET), except an upload's two, which are headers (X-Mail-Session from tmux, X-Mail-Name
# checked against the file name rule below); a message body is always fed to curl on stdin
# (`body@-`), and so is an attached file, opened by the shell (`--data-binary @-`), so neither the
# body nor the file nor its path ever appears in curl's argv. The server's answers are already
# worded for the agent: they are printed, never evaluated, and nothing from them, from an
# argument or from stdin builds a command. The paths built from input are three:
#   - the waiter's lock, from the pane id's digits, validated;
#   - an attached file's real path, from the agent's own --attach argument, which the attach
#     fence (below) decides whether to read at all;
#   - the one path an answer helps build, and it is fenced: `tmx fetch <id>` writes only
#     $HOME/.tmuxifier-mail/files/<id>/<name>. <id> is the argument, checked as a file id before
#     any request; <name> is the answer's X-Mail-Name only when it passes the file name rule here
#     (letters, digits, space, . _ -, at most 128, the first a letter or digit, not ending in a
#     space: so no "/", no "..", no leading "." or "-"), else the literal `file`. So the result is
#     always a direct child of that one folder. No variable but HOME (which must be absolute)
#     moves it, and a files/ or <id>/ folder that is a symlink is refused.
#
#   tmx who|send|reply|wait|read|inbox|fetch ...
#                   user commands (usage below). Exit 0 on a 2xx answer (printed to stdout), 1 on
#                   a refusal or bad input (to stderr), 2 on a usage error, outside tmux, or when
#                   tmx refuses an attached file, an empty text with files, or a fetch folder
#                   (before any request), 3 when there is no socket file (messaging is not turned
#                   on for this box: said at once, no retry), when the socket stays unreachable
#                   after 5 attempts, or when a send/reply failed after connecting (never retried:
#                   it may have arrived).
#   --attach <path> (send and reply, up to 5, before the target) The attach fence. Setup allows
#                   every `tmx` command, so tmx runs with no permission prompt, and what it can
#                   read an agent can send unasked. So before any request, and for every path,
#                   each failing with exit 2 and one line: the path is not a symlink, and names a
#                   regular, readable file; its real path (its folder resolved with `cd -P`, plus
#                   the base name; the leading slashes of that real path are reduced to one,
#                   since bash's `pwd -P` may print two) is not under /proc/, /sys/ or /dev/ (no
#                   project file lives there, and /proc/<pid>/environ holds a whole environment:
#                   refused with the hidden-file message), and in it no component starts with "."
#                   (the base name included), except that a `.claude` component directly
#                   followed by a `worktrees` FOLDER is skipped as a pair (Claude Code's
#                   worktrees; a file named `worktrees` in `.claude` is a file in a hidden folder,
#                   and every other component, before and after the pair, is checked); the base
#                   name passes the file name rule (above);
#                   and the file holds 1 byte to 100 MB (the ceiling of the server's setting,
#                   which is the authority on the limit). This is a fence against a prompt-free
#                   read, not a boundary: a file swapped between the check and the open is not
#                   defended against. The message text is taken next, and one that is empty or
#                   only blanks is refused (exit 2, "tmx: the message is empty; say what the
#                   files are", no request: Tmuxifier would refuse it after the uploads). Then
#                   each file is uploaded (POST /v1/files) from its real path, retried like a
#                   read; any other answer than a file id ends the command (exit 1, naming the
#                   file) and nothing is sent (what was uploaded expires on the server). The ids
#                   go with the one send or reply request as `files`, whose never-retry rule is
#                   unchanged.
#   tmx fetch <id>  Downloads to a temporary file in $HOME/.tmuxifier-mail/files/<id>/ (both
#                   folders 0700; the temporary files are removed on any exit, and the folder too
#                   when that leaves it empty), compares the X-Mail-Sha256 digest when a tool can,
#                   sets 0600 (never executable), renames it to <name> (above) and prints that
#                   path alone (a symlink waiting at that path is replaced, never followed: `mv -f`
#                   onto a symlink to a folder would move the file into that folder; a folder
#                   there is refused). Then it removes every direct child of files/ named like a
#                   file id that is a real folder (never a symlink, file, FIFO or socket) whose
#                   own modification time is more than 7 days old; nothing else there is touched.
#                   Retried like a read.
#   tmx hook-wait   Claude Code SessionStart/Stop hook (asyncRewake). One waiter per pane, through
#                   the lock directory $HOME/.tmuxifier-mail/wait.<pane digits>.lock holding its
#                   pid. Holds GET /v1/wait: 200 prints the wake text to stderr and exits 2 (Claude
#                   Code wakes with it); 204 asks again; any failure backs off 2 s doubling to 30 s.
#                   It never exits on an error. It can run for days, so it waits only in the held
#                   request and the back-off sleep, both run in the background and reaped with
#                   `wait`, so a signal from its parent ends it at once (a shell defers traps
#                   until a foreground child returns). Its lock is removed on every exit it
#                   controls.
#                   It follows its Claude Code, not its parent. Claude Code runs a hook command
#                   through `/bin/sh -c` in a new session; a dash wrapper does not exec the
#                   command, so $PPID is that wrapper, which lives exactly as long as the waiter
#                   and survives a Claude Code killed with SIGKILL (it is re-parented, never
#                   signalled). So at start the waiter records its Claude Code: $PPID's parent
#                   when $PPID is such a wrapper (its command line names hook-wait), else $PPID
#                   itself (a `sh -c` that execs, as bash does). At every turn of the loop it
#                   checks that the process it watches (the wrapper, or itself) still has that
#                   parent; when not, Claude Code is gone and the waiter exits 0 (so an orphan
#                   can hold its request for up to one hold period after its Claude Code dies).
#                   The parent is read from /proc/<pid>/stat, so this is Linux-only, which is
#                   what boxes are; without a readable /proc (or a parent of 0 or 1) there is no
#                   Claude pid and no such check (fail open).
#                   The lock holds the owner's pid and, when known, its Claude pid. Every read of
#                   the lock and every action on it goes through one decision table
#                   (`lock_decide`, at start, at the top of each turn and after each held
#                   request; the table is above it). In short: an orphan never claims, reclaims
#                   or removes a lock; an absent, pid-less or dead-owner lock, or one whose
#                   owner's Claude Code is gone, is cleared and claimed; a newcomer under another
#                   live Claude Code takes over (the newest Claude Code in a pane wins), while a
#                   second waiter of the same Claude Code, one whose Claude Code runs under the
#                   owner's (a `claude -p` from the owner's Bash tool inherits the pane and the
#                   hooks) or one that cannot tell, stands down; a holder never takes the lock
#                   back from a live waiter of a live Claude Code. A claim that loses the mkdir
#                   decides again, for at most 3 passes, then stands down. A waiter's exit
#                   cleanup removes the lock only when it names the waiter; that check and the
#                   delete are two steps, so a successor can lose its new directory to a dying
#                   predecessor's cleanup, and its next decision claims it again.
#                   Before any of that, a waiter whose Claude Code has no controlling terminal
#                   and is known not to run under the pane's first process (`foreign`: a
#                   `claude -p` left in the background and re-parented away, which still carries
#                   the pane's $TMUX_PANE) exits 0 without reading the lock.
#   tmx hook-ack    Claude Code UserPromptSubmit hook. Confirms each distinct
#                   [tmuxifier-mail m-xxxxxxxx] tag in the prompt with POST /v1/ack. Its stdout
#                   would become prompt context, so it prints nothing on either stream and always
#                   exits 0. Under a `foreign` Claude Code it confirms nothing.
#   tmx hook-check  Claude Code PostToolUse hook, run after every tool call. A pane in the middle
#                   of a turn is handed no mail, so it is told that mail waits: GET /v1/waiting
#                   answers 200 with the one JSON line Claude Code reads from such a hook (it puts
#                   the line's text next to the tool result), or 204. The line is printed as it
#                   came, after a check that it is one line holding that one key and one string
#                   and nothing after it; nothing else is ever printed, on either stream, and it
#                   always exits 0. It names who wrote and in
#                   which thread, never what: the agent reads the mail with `tmx inbox`.
#                   It runs after every tool call, so it does the least it can, in this order:
#                   no home or no socket file (messaging is off): nothing. Under OpenCode's
#                   markers or with TMUXIFIER_MAIL_PANE set (a Claude Code started from an
#                   OpenCode shell: $TMUX_PANE there is the first TUI's): nothing. Then the
#                   stamp $HOME/.tmuxifier-mail/asked.<pane digits>, the time of this pane's
#                   last question in seconds: younger than 30 s, nothing, with stdin unread
#                   (Claude Code tolerates that) and one `date` the only process started. A stamp
#                   that is not a number, or lies in the future, counts as none.
#                   Then whose tool call it was, each answer but the last ending it with no
#                   request and no new stamp, so the main agent's next call still asks:
#                   a subagent's (the payload has an "agent_id" key; the line would land in the
#                   subagent's context); a `foreign` Claude Code's (above); a Claude Code that
#                   runs under the pane's own, a `claude -p` from its Bash tool, which inherits
#                   the pane and these hooks and would be told of mail that is not its own. That
#                   last one is read from the agent-state hook's record of the pane's Claude Code
#                   ($HOME/.tmuxifier-agent/owner/<session><pane>: pid and start time, so a reused
#                   pid never matches) and from /proc; with no record or no /proc nothing is
#                   known and it asks (the server tells only a pane whose own marker reads as in a
#                   turn), so on such a box a `claude -p` under the pane's own can be told in its
#                   place. So can one whose own command line holds the word `hook-check` where
#                   `sh -c` execs its command (`find_claude` takes it for the wrapper). Then the stamp is written, before the request, so an unreachable
#                   service costs one request per 30 s, and the request waits 2 s at most, once.
#                   Stamps older than 7 days are removed when a pane's first one is written.
#                   Measured on Claude Code 2.1.358 (2026-12-28) with this script as the hook: the
#                   model read the line after the tool call, labelled "PostToolUse:<tool> hook
#                   additional context"; a subagent's two Bash calls carried "agent_id" (before
#                   "hook_event_name") and were told nothing, and the main agent was told when its
#                   Agent call returned; an agent that had sent work and went on with its own ran
#                   `tmx inbox` at its next step, answered, and went back to its work.
#
# Who is calling. A caller is a tmux pane: $TMUX_PANE (with $TMUX set), the pane of the agent's
# own shell. Under OpenCode that is wrong: the agent's shell commands run from OpenCode's one
# shared server, whose environment is the first TUI's forever, so the Tmuxifier plugin tags each
# command with its own pane in TMUXIFIER_MAIL_PANE (design 6.9). The user commands (who, send,
# reply, wait, read, inbox, fetch; never hook-wait or hook-ack, which Claude Code starts in its own
# pane and which ignore the variable entirely, nor hook-check, which does nothing when it is set)
# read it first:
#   unset or empty          under OpenCode (OPENCODE or OPENCODE_TERMINAL non-empty: OpenCode
#                           sets OPENCODE_TERMINAL=1 in every shell it runs, the agent's and the
#                           operator's `!` ones, and OPENCODE=1 in the agent's) refused like
#                           `none` below: $TMUX_PANE there is the first TUI's, never a fallback
#                           (an un-hooked directory, an OpenCode without the hooks, a shell the
#                           plugin did not tag). Elsewhere nothing changes: $TMUX and $TMUX_PANE
#                           decide. (A Claude Code started from an OpenCode shell inherits the
#                           marker and is refused too: fail closed.)
#   a pane id (%N)          replaces $TMUX_PANE, and $TMUX is not required (the server may have
#                           been started outside tmux; tmux then resolves the pane on the server
#                           of $TMUX's socket when $TMUX is set, else on its default server). A
#                           pane tmux cannot resolve is refused like `none`.
#   `none`, or anything     "this agent's tmux session cannot be identified for messaging" on
#   else                    stderr, exit 2, before any argument is read and with no request: the
#                           plugin found no pane for the calling session, so $TMUX_PANE (the first
#                           TUI's) must not stand in for it. A malformed value is `none`.
# Nothing but the pane id's digits is ever used from it, and it is validated like $TMUX_PANE.
#
# Test-only knob (read by nothing else): TMUXIFIER_MAIL_TEST_SLEEP, when set to a number of
# seconds (digits and dots), replaces the duration of every sleep: the 1 s between attempts of a
# user command, the waiter's back-off and its 1 s grace for a lock without a pid.
# TMUXIFIER_MAIL_TEST_MAX_TIME, likewise, replaces curl's -m for every user command (`wait`
# included; not hook-wait's 330 s nor hook-ack's 3 s). TMUXIFIER_MAIL_TEST_NO_PROC=1 makes
# hook-wait read no /proc/<pid>/stat, as on a box without /proc. TMUXIFIER_MAIL_TEST_CLAIM_PAUSE,
# a number of seconds, makes hook-wait sleep between creating its lock and writing its pid;
# TMUXIFIER_MAIL_TEST_CLEANUP_PAUSE, likewise, between its exit cleanup's check that the lock
# names it and the delete; TMUXIFIER_MAIL_TEST_CLEAR_PAUSE between clearing a stale lock
# (its rmdir) and claiming it (its mkdir).

umask 077
set -f
IFS=$(printf ' \t\n.')
IFS=${IFS%.}
unset CDPATH # a relative `cd` (an attached file's folder) never searches anywhere else

SOCK=${TMUXIFIER_MAIL_SOCK:-$HOME/.tmuxifier-mail/sock}
URL=http://localhost
ID_CH='[abcdefghjkmnpqrstuvwxyz23456789]'
ID_BRE="$ID_CH\\{8\\}"
UPPER=ABCDEFGHIJKLMNOPQRSTUVWXYZ
LOWER=abcdefghijklmnopqrstuvwxyz
NL='
'
CR=$(printf '\r')
TAB=$(printf '\t')
# What an empty message text may hold (see need_text), spelled out rather than a class, which
# follows the locale.
BLANKS=" $TAB$NL$CR$(printf '\v\f')"
HIDDEN_FILE='a hidden file, or a file in a hidden folder, is not sent; copy it to a plain name first if it should be'
NAME_RULE='a file name is letters, digits, space, . _ - (at most 128, starting with a letter or digit); copy the file to such a name'
# Never from the environment: the --attach slots (see add_attach), the file being uploaded, the
# uploaded ids, and what a fetch writes.
NATT=0 P1= P2= P3= P4= P5= R1= R2= R3= R4= R5= N1= N2= N3= N4= N5=
UP_PATH= UP_NAME= FILE_IDS= FETCH_DIR= FETCH_HDR= FETCH_PART=

usage() {
  cat >&2 <<'EOF'
usage:
  tmx who [box]                      who this session may message, and who is listening
  tmx send [--attach <path>]... [--fresh [--project <name>]] [--model <m>] [--effort <e>] <target> ["text"]
                                     start a thread; text from the argument or stdin; prints the id
                                     --fresh starts a new agent on the box
                                     --model haiku|sonnet|opus, --effort low|medium|high: what the
                                     work runs on there
  tmx reply [--progress] [--no-reply] [--attach <path>]... <thread> ["text"]
                                     answer, or ask a question back
                                     --progress: the report is still to come
                                     --no-reply: you expect no reply to this message
  tmx wait <thread>... [-t seconds]  block until a reply arrives on any of them (default 90 s)
  tmx read <thread>                  print the whole thread
  tmx inbox                          print messages waiting for this session
  tmx fetch <file-id>                download a file a message carries; prints where it is
EOF
  exit 2
}

fail() {
  printf 'tmx: %s\n' "$1" >&2
  exit 1
}

# A usage error with its own words: exit 2, before any request.
misuse() {
  printf 'tmx: %s\n' "$1" >&2
  exit 2
}

# Seconds to sleep: $1, or the test override.
pace() {
  case ${TMUXIFIER_MAIL_TEST_SLEEP:-} in
    ''|*[!0-9.]*) printf '%s' "$1" ;;
    *) printf '%s' "$TMUXIFIER_MAIL_TEST_SLEEP" ;;
  esac
}

is_thread() {
  case $1 in
    t-$ID_CH$ID_CH$ID_CH$ID_CH$ID_CH$ID_CH$ID_CH$ID_CH) return 0 ;;
  esac
  return 1
}

is_file() {
  case $1 in
    f-$ID_CH$ID_CH$ID_CH$ID_CH$ID_CH$ID_CH$ID_CH$ID_CH) return 0 ;;
  esac
  return 1
}

# The file name rule (the server's, /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,127}$/), and one more: no space
# at the end, which HTTP would strip from the X-Mail-Name header. The characters are spelled out
# (a range such as A-Z in a pattern follows the locale), so a byte outside them never passes.
is_name() {
  case $1 in
    [ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789]*) ;;
    *) return 1 ;;
  esac
  case $1 in
    *[!ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789\ ._-]*|*' ') return 1 ;;
  esac
  [ "${#1}" -le 128 ]
}

# A pane id: % and 1 to 9 digits. Nothing else is ever used to name a pane.
valid_pane() {
  case $1 in
    %*) _d=${1#%} ;;
    *) return 1 ;;
  esac
  case $_d in
    ''|*[!0-9]*) return 1 ;;
  esac
  [ "${#_d}" -le 9 ]
}

# Inside tmux: TMUX set and TMUX_PANE a pane id (%N, at most 9 digits), or, for a user command
# the plugin tagged, VIA_PANE (TMUXIFIER_MAIL_PANE's pane id, see mail_pane) with no TMUX needed.
# Sets PANE (the pane id) and PANE_DIGITS.
VIA_PANE= # never from the environment
in_tmux() {
  if [ -n "$VIA_PANE" ]; then
    PANE=$VIA_PANE
  else
    [ -n "${TMUX:-}" ] || return 1
    PANE=${TMUX_PANE:-}
  fi
  valid_pane "$PANE" || return 1
  PANE_DIGITS=${PANE#%}
}

# Sets SESSION to this pane's tmux session; fails (SESSION unchanged) when tmux cannot say.
session_now() {
  _s=$(tmux display-message -p -t "$PANE" '#{session_name}' 2>/dev/null) || return 1
  [ -n "$_s" ] || return 1
  SESSION=$_s
}

unidentified() {
  printf "tmx: this agent's tmux session cannot be identified for messaging\n" >&2
  exit 2
}

# User commands only: TMUXIFIER_MAIL_PANE (see the header) names the calling pane, or refuses.
mail_pane() {
  if [ -z "${TMUXIFIER_MAIL_PANE:-}" ]; then
    [ -z "${OPENCODE:-}${OPENCODE_TERMINAL:-}" ] || unidentified
    return 0
  fi
  valid_pane "$TMUXIFIER_MAIL_PANE" || unidentified
  VIA_PANE=$TMUXIFIER_MAIL_PANE
}

# ASCII lower case, surrounding blanks trimmed.
fold() {
  printf '%s' "$1" | sed "s/^[[:space:]]*//; s/[[:space:]]*\$//; y/$UPPER/$LOWER/"
}

# ---- user commands ----

# One request. call METHOD PATH MAXTIME [curl data args...]. With UP_PATH set (an upload), the
# file at that real path goes to curl on stdin as the raw body, with UP_NAME and the session as
# headers (the form fact M5 measured: curl sends a Content-Length for it); else with HAS_BODY set,
# $BODY goes to curl on stdin as the `body` field. Sets RESP (the answer) and CODE (the HTTP
# status, 000 when none came); returns curl's exit status.
call() {
  _method=$1 _path=$2 _max=$3
  case ${TMUXIFIER_MAIL_TEST_MAX_TIME:-} in
    ''|*[!0-9.]*) ;;
    *) _max=$TMUXIFIER_MAIL_TEST_MAX_TIME ;;
  esac
  shift 3
  [ "$_method" = GET ] && set -- -G "$@"
  if [ -n "$UP_PATH" ]; then
    _out=$(curl -q -s --noproxy '*' --unix-socket "$SOCK" -m "$_max" -H 'Expect:' \
      -H 'Content-Type: application/octet-stream' -H "X-Mail-Session: $SESSION" -H "X-Mail-Name: $UP_NAME" \
      -w '%{http_code}' --data-binary @- "$URL$_path" < "$UP_PATH")
  elif [ -n "${HAS_BODY:-}" ]; then
    _out=$(printf '%s' "$BODY" | curl -q -s --noproxy '*' --unix-socket "$SOCK" -m "$_max" -H 'Expect:' \
      -w '%{http_code}' --data-urlencode "session=$SESSION" "$@" --data-urlencode 'body@-' "$URL$_path")
  else
    _out=$(curl -q -s --noproxy '*' --unix-socket "$SOCK" -m "$_max" \
      -w '%{http_code}' --data-urlencode "session=$SESSION" "$@" "$URL$_path" </dev/null)
  fi
  _rc=$?
  RESP=${_out%???}
  CODE=${_out#"$RESP"}
  return $_rc
}

# call with up to 5 attempts 1 s apart while the socket cannot be reached: no connection (7) or
# 503 busy, which provably never reached the mail hub; and, for reads only, a connection closed
# without an answer (52/56: what an ssh forward whose far end is down gives). No connection with
# no socket file at all is not a wait: Tmuxifier puts the file there when messaging is turned on
# for the box and removes it when it is turned off, so the agent is told that, at once, exit 3
# (a file that is there and does not answer is the unreachable case, with its retries). With ONCE set (a
# send or a reply, which must never arrive twice) every other transport failure happened after
# the connection was made (52/56, a timeout through a stalled forward, a send error...), so the
# message may have arrived: no retry, exit 3 with a warning saying how to check ($ONCE). For a
# read, a failure other than 7/52/56 is reported as unreachable at once and never retried. An
# upload and a fetch are reads here: a repeated upload only leaves a staged file that expires, and
# a repeated fetch writes the same path.
ONCE=
request() {
  _n=1
  while :; do
    call "$@"
    _rc=$?
    case $_rc in
      0) [ "$CODE" = 503 ] || return 0 ;;
      7)
        if [ ! -e "$SOCK" ]; then
          printf 'tmx: agent messaging is not turned on for this box; tell your operator\n' >&2
          exit 3
        fi
        ;;
      *)
        if [ -n "$ONCE" ]; then
          printf 'tmx: the connection was lost before an answer came back, so the message may or may not have been sent; do not send it again without checking (%s)\n' "$ONCE" >&2
          exit 3
        fi
        case $_rc in
          52|56) ;;
          *) printf 'tmx: mail service unreachable, try again shortly\n' >&2; exit 3 ;;
        esac
        ;;
    esac
    if [ "$_n" -ge 5 ]; then
      printf 'tmx: mail service unreachable, try again shortly\n' >&2
      exit 3
    fi
    _n=$((_n + 1))
    sleep "$(pace 1)"
  done
}

# Prints the answer: stdout and exit 0 on 2xx, else stderr and exit 1.
finish() {
  case $CODE in
    2??) printf '%s' "$RESP"; exit 0 ;;
  esac
  [ -n "$RESP" ] || RESP="tmx: the mail service answered $CODE
"
  printf '%s' "$RESP" >&2
  exit 1
}

# The message text: the argument when one was given ($1 = 1), else all of stdin.
take_body() {
  HAS_BODY=1
  if [ "$1" = 1 ]; then
    BODY=$2
    return
  fi
  [ -t 0 ] && usage
  BODY=$(cat; printf .)
  BODY=${BODY%.}
}

# With files attached, a text that is empty or holds only BLANKS is refused (exit 2) before any
# upload: Tmuxifier refuses such a text too, but only after every file went up. It strips CR, VT
# and FF as control characters and trims space, tab and newline, so a text of BLANKS alone is
# empty to it as well, and this never refuses a text it would take. A message without files is
# left to Tmuxifier, as before.
need_text() {
  [ "$NATT" -gt 0 ] || return 0
  case $BODY in
    *[!$BLANKS]*) return 0 ;;
  esac
  misuse 'the message is empty; say what the files are'
}

ready() {
  if [ -n "$VIA_PANE" ]; then
    in_tmux && session_now || unidentified
  else
    in_tmux && session_now || { printf 'tmx: run this inside a tmux session\n' >&2; exit 2; }
  fi
  command -v curl >/dev/null 2>&1 || fail 'curl is not installed'
}

# ---- attached files (the attach fence: see the header) ----

# Records one --attach value ($1, the path as given) in the next of five slots: P<n> holds the
# path as given, and check_attaches fills R<n> (its real path) and N<n> (its base name). Fixed
# slots, because a path may hold any byte but NUL, so no list in one string could carry them.
add_attach() {
  [ "$NATT" -lt 5 ] || misuse 'a message carries at most 5 files'
  NATT=$((NATT + 1))
  case $NATT in
    1) P1=$1 ;;
    2) P2=$1 ;;
    3) P3=$1 ;;
    4) P4=$1 ;;
    5) P5=$1 ;;
  esac
}

# Sets AP, AR and AN from slot $1.
slot() {
  case $1 in
    1) AP=$P1 AR=$R1 AN=$N1 ;;
    2) AP=$P2 AR=$R2 AN=$N2 ;;
    3) AP=$P3 AR=$R3 AN=$N3 ;;
    4) AP=$P4 AR=$R4 AN=$N4 ;;
    5) AP=$P5 AR=$R5 AN=$N5 ;;
  esac
}

# True when a component of the absolute path $1 starts with ".", the pair `.claude` `worktrees`
# (two consecutive components, `worktrees` a folder in the path, never the last component)
# excepted. Every other component counts, the last included.
hidden() {
  _rest=${1#/}
  while [ -n "$_rest" ]; do
    _c=${_rest%%/*}
    case $_rest in */*) _rest=${_rest#*/} ;; *) _rest= ;; esac
    case $_c in
      .claude)
        case $_rest in
          worktrees/*)
            _rest=${_rest#*/}
            continue
            ;;
        esac
        return 0
        ;;
      .*) return 0 ;;
    esac
  done
  return 1
}

# Checks one --attach path ($1) against the fence and sets REAL (its real path, which is what is
# opened) and BASE (its base name). Every refusal is one line and exit 2.
check_file() {
  [ -L "$1" ] && misuse "$HIDDEN_FILE"
  { [ -f "$1" ] && [ -r "$1" ]; } || misuse "$1 is not a readable file"
  BASE=${1##*/}
  # The folder, taken without dirname: a command substitution would drop a newline that ends a
  # folder's name, and `cd` would then resolve another folder than the file's.
  case $1 in
    */*) _rd=${1%/*} ;;
    *) _rd=. ;;
  esac
  case $_rd in
    '') _rd=/ ;;
    /*) ;;
    *) _rd=./$_rd ;; # never an operand `cd` reads as `-` (the previous directory)
  esac
  _rd=$(cd -P -- "$_rd" 2>/dev/null && pwd -P && printf x) || misuse "$1 is not a readable file"
  _rd=${_rd%x}
  _rd=${_rd%"$NL"}
  REAL=${_rd%/}/$BASE
  # One leading slash, once, here, so every check below and the open see one form of the path.
  # bash's `pwd -P` keeps exactly two leading slashes (POSIX leaves `//` implementation-defined;
  # Linux reads it as `/`) when the argument, a symlink's target or an inherited PWD starts with
  # `//`; dash and busybox print one. Measured: interior `//`, `/./` and a trailing `/` come out
  # of `cd -P` + `pwd -P` resolved under all three, so only the leading run needs this.
  while :; do
    case $REAL in
      //*) REAL=${REAL#/} ;;
      *) break ;;
    esac
  done
  # No project file lives in these, and /proc/<pid>/environ holds a process's whole environment
  # (on a seeded box, the Claude token): refused like a hidden file, on the real path, so a
  # symlinked folder into one of them is caught, and /proc/self is caught by this line itself.
  case $REAL in /proc/*|/sys/*|/dev/*) misuse "$HIDDEN_FILE" ;; esac
  hidden "$REAL" && misuse "$HIDDEN_FILE"
  # The real path names the directory entry checked above; checked again as what is opened.
  { [ ! -L "$REAL" ] && [ -f "$REAL" ] && [ -r "$REAL" ]; } || misuse "$1 is not a readable file"
  is_name "$BASE" || misuse "$BASE: $NAME_RULE"
  _size=$(wc -c 2>/dev/null < "$REAL") || misuse "$1 is not a readable file"
  _size=${_size##*[!0123456789]} # wc may pad the number with blanks
  case $_size in ''|*[!0123456789]*) misuse "$1 is not a readable file" ;; esac
  [ "$_size" -gt 0 ] || misuse "$1 is empty"
  [ "$_size" -le 104857600 ] || misuse "$1 is larger than 100 MB"
}

# Every --attach path, checked before any request.
check_attaches() {
  _i=0
  while [ "$_i" -lt "$NATT" ]; do
    _i=$((_i + 1))
    slot "$_i"
    check_file "$AP"
    case $_i in
      1) R1=$REAL N1=$BASE ;;
      2) R2=$REAL N2=$BASE ;;
      3) R3=$REAL N3=$BASE ;;
      4) R4=$REAL N4=$BASE ;;
      5) R5=$REAL N5=$BASE ;;
    esac
  done
}

# Uploads every attached file in order and sets FILE_IDS (comma separated). The first one that
# is not answered with a file id ends the command, exit 1, naming that file: nothing is sent.
upload_attaches() {
  FILE_IDS=
  _i=0
  while [ "$_i" -lt "$NATT" ]; do
    _i=$((_i + 1))
    slot "$_i"
    UP_PATH=$AR UP_NAME=$AN
    request POST /v1/files 300
    UP_PATH= UP_NAME=
    case $CODE in
      2??) ;;
      *)
        [ -n "$RESP" ] || RESP="the mail service answered $CODE
"
        printf 'tmx: nothing was sent; %s: %s' "$AP" "$RESP" >&2
        exit 1
        ;;
    esac
    _fid=${RESP%"$NL"}
    if ! is_file "$_fid"; then
      printf 'tmx: nothing was sent; %s: the mail service did not answer with a file id\n' "$AP" >&2
      exit 1
    fi
    FILE_IDS=${FILE_IDS:+$FILE_IDS,}$_fid
  done
}

cmd_who() {
  [ "$#" -le 1 ] || usage
  ready
  request GET /v1/who 30
  case $CODE in 2??) ;; *) finish ;; esac
  [ "$#" = 1 ] || finish
  # Only the lines of that box. A session row is "<box>/<session>  <state>, ..." and sessions
  # never contain a "/", so its box is all before the last "/". A starter line is
  # "<box>  can start an agent (...)": its box is the whole first field, a "/" in a label
  # included.
  _want=$(fold "$1")
  _rows=$(printf '%s' "$RESP" | while IFS= read -r _line; do
    _entry=${_line%%"  "*}
    [ "$_entry" != "$_line" ] || continue
    case ${_line#*"  "} in
      'can start an agent ('*) _box=$_entry ;;
      *) _box=${_entry%/*} ;;
    esac
    [ "$(fold "$_box")" = "$_want" ] && printf '%s\n' "$_line"
  done)
  if [ -n "$_rows" ]; then
    printf '%s\n' "$_rows"
  else
    printf 'nobody: no session on box "%s" is available to this one\n' "$1"
  fi
  exit 0
}

# tmx send [--attach <path>]... [--fresh [--project <name>]] [--model <m>] [--effort <e>] <target>
# ["text"]. --fresh asks the
# box for a new agent (the `fresh` field: empty, or the project name). The name is checked here
# for its characters, its first one and its length, as a courtesy that says so before any
# request: the listener is the authority (PROJECT_NAME_RE). --attach (up to 5, in any order with
# the others) attaches a file (see the header). An option after the target is refused rather
# than sent as the message text (only an argument that is exactly one of the option words: a text
# that merely starts with one is a text). --model and --effort say what the work should run on at the
# other end, a new agent or a running one's subagent; the words are the listener's lists
# (AGENT_MODELS, AGENT_EFFORTS), checked here too so that a wrong one says so before any request.
cmd_send() {
  _fresh= _project= _named= _model= _effort=
  while [ "$#" -gt 0 ]; do
    case $1 in
      --attach)
        [ "$#" -ge 2 ] || misuse '--attach needs a file path'
        case $2 in -*) misuse '--attach needs a file path' ;; esac
        add_attach "$2"
        shift 2
        ;;
      --fresh)
        [ -z "$_fresh" ] || misuse '--fresh is given more than once'
        _fresh=1
        shift
        ;;
      --project)
        [ "$#" -ge 2 ] || misuse '--project needs a project name'
        case $2 in -*) misuse '--project needs a project name' ;; esac
        [ -z "$_named" ] || misuse '--project is given more than once'
        case $2 in
          ''|*[!abcdefghijklmnopqrstuvwxyz0123456789-]*)
            misuse 'a project name is lower-case letters, digits and -, at most 24 characters' ;;
        esac
        [ "${#2}" -le 24 ] || misuse 'a project name is lower-case letters, digits and -, at most 24 characters'
        _named=1 _project=$2
        shift 2
        ;;
      --model)
        [ -z "$_model" ] || misuse '--model is given more than once'
        case ${2-} in haiku|sonnet|opus) _model=$2 ;; *) misuse 'a model is haiku, sonnet or opus' ;; esac
        shift 2
        ;;
      --effort)
        [ -z "$_effort" ] || misuse '--effort is given more than once'
        case ${2-} in low|medium|high) _effort=$2 ;; *) misuse 'an effort is low, medium or high' ;; esac
        shift 2
        ;;
      *) break ;;
    esac
  done
  # More than a target and a text, one of them an option word: an agent's first try puts the
  # option after the target. One line with the form that works, not the usage (live walk, M1).
  if [ "$#" -gt 2 ]; then
    for _opt in "$@"; do
      case $_opt in
        --attach) misuse 'options come before the target: tmx send --attach <path> <target> "text"' ;;
        --fresh|--project|--model|--effort) misuse 'options come before the target' ;;
      esac
    done
  fi
  case $# in 1|2) ;; *) usage ;; esac
  if [ "$#" = 2 ]; then
    case $2 in --fresh|--project|--model|--effort|--attach) misuse 'options come before the target' ;; esac
  fi
  _target=$1
  if [ -n "$_named" ] && [ -z "$_fresh" ]; then
    misuse '--project goes with --fresh: tmx send --fresh --project <name> <box> ["text"]'
  fi
  case $_target in
    */*) [ -z "$_fresh" ] || misuse '--fresh takes a box name, not box/session' ;;
  esac
  check_attaches
  ready
  if [ "$#" = 2 ]; then take_body 1 "$2"; else take_body 0; fi
  need_text
  upload_attaches
  ONCE='ask the operator, or look for an answer with "tmx inbox"'
  set -- --data-urlencode "to=$_target"
  [ -z "$_fresh" ] || set -- "$@" --data-urlencode "fresh=$_project"
  [ -z "$_model" ] || set -- "$@" --data-urlencode "model=$_model"
  [ -z "$_effort" ] || set -- "$@" --data-urlencode "effort=$_effort"
  [ -z "$FILE_IDS" ] || set -- "$@" --data-urlencode "files=$FILE_IDS"
  request POST /v1/threads 30 "$@"
  finish
}

# tmx reply [--progress] [--no-reply] [--attach <path>]... <thread> ["text"]. --progress says that the
# work goes on and its report is still to come: without it a reply counts as the answer. --no-reply
# says that its sender expects no reply: the other agent is told so, and Tmuxifier then does not report
# a turn that ends on it as a silence. Each is one side's to say (the side that reports, the side that
# gave the work); the mail service leaves out one said by the other side.
cmd_reply() {
  _progress= _noreply=
  while [ "$#" -gt 0 ]; do
    case $1 in
      --attach)
        [ "$#" -ge 2 ] || misuse '--attach needs a file path'
        case $2 in -*) misuse '--attach needs a file path' ;; esac
        add_attach "$2"
        shift 2
        ;;
      --progress)
        [ -z "$_progress" ] || misuse '--progress is given more than once'
        _progress=1
        shift
        ;;
      --no-reply)
        [ -z "$_noreply" ] || misuse '--no-reply is given more than once'
        _noreply=1
        shift
        ;;
      *) break ;;
    esac
  done
  # As in cmd_send: the option after the thread id, with a text.
  if [ "$#" -gt 2 ]; then
    for _opt in "$@"; do
      case $_opt in --attach) misuse 'options come before the thread id: tmx reply --attach <path> <thread> "text"' ;; --progress|--no-reply) misuse 'options come before the thread id' ;; esac
    done
  fi
  case $# in 1|2) ;; *) usage ;; esac
  if [ "$#" = 2 ]; then
    case $2 in --attach|--progress|--no-reply) misuse 'options come before the thread id' ;; esac
  fi
  is_thread "$1" || fail 'not a thread id (t- and 8 letters or digits)'
  _thread=$1
  check_attaches
  ready
  if [ "$#" = 2 ]; then take_body 1 "$2"; else take_body 0; fi
  need_text
  upload_attaches
  ONCE="run \"tmx read $_thread\""
  set --
  [ -z "$_progress" ] || set -- "$@" --data-urlencode progress=1
  [ -z "$_noreply" ] || set -- "$@" --data-urlencode noreply=1
  [ -z "$FILE_IDS" ] || set -- "$@" --data-urlencode "files=$FILE_IDS"
  request POST "/v1/threads/$_thread/messages" 30 "$@"
  finish
}

cmd_read() {
  [ "$#" = 1 ] || usage
  is_thread "$1" || fail 'not a thread id (t- and 8 letters or digits)'
  ready
  request GET "/v1/threads/$1" 30
  finish
}

cmd_inbox() {
  [ "$#" = 0 ] || usage
  ready
  # progress=1, noreply=1: this tmx knows both reply options, so its agent may be told to use them.
  request GET /v1/inbox 30 --data-urlencode progress=1 --data-urlencode noreply=1
  finish
}

cmd_wait() {
  _threads= _secs=90
  while [ "$#" -gt 0 ]; do
    if [ "$1" = -t ]; then
      [ "$#" -ge 2 ] || usage
      case $2 in
        ''|*[!0-9]*) fail 'the -t value is not a whole number of seconds' ;;
      esac
      [ "${#2}" -le 6 ] || fail 'the -t value is not a whole number of seconds'
      _secs=${2#"${2%%[!0]*}"} # no leading zeros: shell arithmetic would read them as octal
      _secs=${_secs:-0}
      shift 2
      continue
    fi
    is_thread "$1" || fail 'not a thread id (t- and 8 letters or digits)'
    _threads=${_threads:+$_threads,}$1
    shift
  done
  [ -n "$_threads" ] || usage
  ready
  request GET /v1/replies $((_secs + 30)) --data-urlencode "threads=$_threads" --data-urlencode "timeout=$_secs"
  finish
}

# ---- fetch (the one fenced path an answer builds: see the header) ----

# On any exit of a fetch: its two temporary files go, and its folder too when that leaves it
# empty (a fetch that failed writes nothing).
fetch_cleanup() {
  rm -f "$FETCH_HDR" "$FETCH_PART" 2>/dev/null
  rmdir "$FETCH_DIR" 2>/dev/null
}

# Sets _v to $1 without the blanks it starts with.
lstrip() {
  _v=$1
  while :; do
    case $_v in
      ' '*|"$TAB"*) _v=${_v#?} ;;
      *) return 0 ;;
    esac
  done
}

# Removes the direct children of the files folder $1 that are named like a file id, are a real
# folder (not a symlink, not a file, FIFO or socket), and whose own modification time is more than
# 7 days old. Listed with ls, not a glob (the script runs under set -f); nothing else in the
# folder is touched.
prune_files() {
  ls -A "$1" 2>/dev/null | while IFS= read -r _c; do
    is_file "$_c" || continue
    [ -L "$1/$_c" ] && continue
    [ -d "$1/$_c" ] || continue
    [ -n "$(find "$1/$_c" -maxdepth 0 -mtime +7 2>/dev/null)" ] || continue
    rm -rf -- "$1/$_c"
  done
}

cmd_fetch() {
  [ "$#" = 1 ] || usage
  is_file "$1" || fail 'not a file id (f- and 8 letters or digits)'
  ready
  case ${HOME:-} in
    /*) ;;
    *) misuse 'HOME is not an absolute path, so there is no folder to fetch into' ;;
  esac
  _files=$HOME/.tmuxifier-mail/files
  FETCH_DIR=$_files/$1
  [ -L "$_files" ] && misuse "$_files is a symbolic link; fetch writes only into a real folder there"
  [ -L "$FETCH_DIR" ] && misuse "$FETCH_DIR is a symbolic link; fetch writes only into a real folder there"
  { mkdir -p "$FETCH_DIR" && chmod 700 "$_files" "$FETCH_DIR"; } 2>/dev/null || fail "cannot make the folder $FETCH_DIR"
  FETCH_HDR=$FETCH_DIR/.hdr.$$ FETCH_PART=$FETCH_DIR/.part.$$
  trap fetch_cleanup EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
  rm -f "$FETCH_HDR" "$FETCH_PART"
  request GET "/v1/files/$1" 300 -D "$FETCH_HDR" -o "$FETCH_PART"
  if [ "$CODE" != 200 ]; then
    if [ -s "$FETCH_PART" ]; then
      cat "$FETCH_PART" >&2
    else
      printf 'tmx: the mail service answered %s\n' "$CODE" >&2
    fi
    exit 1
  fi
  _name= _sum=
  while IFS= read -r _l; do
    _l=${_l%"$CR"}
    case $_l in
      [Xx]-[Mm][Aa][Ii][Ll]-[Nn][Aa][Mm][Ee]:*) lstrip "${_l#*:}"; _name=$_v ;;
      [Xx]-[Mm][Aa][Ii][Ll]-[Ss][Hh][Aa]256:*) lstrip "${_l#*:}"; _sum=$_v ;;
    esac
  done < "$FETCH_HDR"
  _got=
  if command -v sha256sum >/dev/null 2>&1; then
    _got=$(sha256sum 2>/dev/null < "$FETCH_PART")
  elif command -v shasum >/dev/null 2>&1; then
    _got=$(shasum -a 256 2>/dev/null < "$FETCH_PART")
  else
    _got=unchecked
  fi
  if [ "$_got" != unchecked ]; then
    _got=${_got%%[!0123456789abcdef]*}
    if [ -z "$_got" ] || [ "$_got" != "$_sum" ]; then
      rm -f "$FETCH_PART"
      fail 'the file did not arrive intact; try again'
    fi
  fi
  is_name "$_name" || _name=file
  _dest=$FETCH_DIR/$_name
  # A symlink there is replaced, never written through; a folder there is not ours to remove.
  [ -L "$_dest" ] && rm -f "$_dest"
  [ -d "$_dest" ] && fail "$_dest is a folder; remove it and fetch again"
  { chmod 600 "$FETCH_PART" && mv -f "$FETCH_PART" "$_dest"; } 2>/dev/null || fail "cannot write $_dest"
  rm -f "$FETCH_HDR"
  printf '%s\n' "$_dest"
  prune_files "$_files"
  exit 0
}

# ---- hook-wait ----

LOCK= OWN= CHILD= CLAUDE= WATCH=

# Sets PARENT to the parent pid of process $1 from /proc/$1/stat: the second field after the
# last `)` (the command name before it may hold spaces and parentheses). Fails when unreadable.
# Also sets TTY_NR, the fifth: the process's controlling terminal, 0 when it has none; and
# START, the twentieth: when the process started, which with its pid names one process only.
parent_of() {
  PARENT= TTY_NR= START=
  [ "${TMUXIFIER_MAIL_TEST_NO_PROC:-}" = 1 ] && return 1
  _st=$(cat "/proc/$1/stat" 2>/dev/null) || return 1
  _st=${_st##*)}
  set -- $_st
  case ${2:-} in ''|*[!0-9]*) return 1 ;; esac
  PARENT=$2 TTY_NR=${5:-} START=${20:-}
}

# Sets CLAUDE (the Claude Code that started this hook) and WATCH (the process whose parent
# it is); both empty when that cannot be known. $1 is the hook's name (`hook-wait`, `hook-ack`
# or `hook-check`): the word a `sh -c` wrapper's command line carries.
find_claude() {
  CLAUDE= WATCH=
  parent_of "$$" || return 0
  _p=$PARENT
  if grep -q "$1" "/proc/$_p/cmdline" 2>/dev/null; then
    parent_of "$_p" || return 0
    WATCH=$_p
  else
    WATCH=$$
  fi
  case $PARENT in 0|1) return 0 ;; esac
  CLAUDE=$PARENT
}

# True when the Claude Code this waiter belongs to is known and gone: the watched process has
# a different parent now (re-parented after Claude Code died), or is gone itself.
orphaned() {
  [ -n "$CLAUDE" ] || return 1
  parent_of "$WATCH" || return 0
  [ "$PARENT" != "$CLAUDE" ]
}

# Walks up the parents of this hook's Claude Code looking for process $1. Sets WALK: `yes`
# when $1 is that Claude Code or one of its ancestors, `no` when the walk reaches init without
# meeting it, `unknown` when a parent cannot be read or after 64 steps.
walk_to() {
  _a=$CLAUDE _n=0 WALK=unknown
  while [ "$_a" != "$1" ]; do
    case $_a in 0|1) WALK=no; return 0 ;; esac
    [ "$_n" -lt 64 ] || return 0
    parent_of "$_a" || return 0
    _a=$PARENT _n=$((_n + 1))
  done
  WALK=yes
}

# True when this waiter's Claude Code runs under process $1 (a `claude -p` started from the
# Bash tool of the Claude Code that owns the lock inherits its pane and its hooks), or when that
# cannot be told.
descends_from() {
  walk_to "$1"
  [ "$WALK" != no ]
}

# True only when this hook's Claude Code is known NOT to be the pane's own: it has no
# controlling terminal, and the walk up its parents reaches init without meeting the pane's
# first process (`#{pane_pid}`). Everything started in a pane inherits $TMUX and $TMUX_PANE, so
# a `claude -p` that a plugin or a script left running in the background, re-parented away
# from the pane, fires these hooks as if it were the pane's Claude Code: its waiter would take
# the lock from the real one and then die with its Claude Code, leaving the pane with no waiter
# until the next turn. False when anything cannot be told (no Claude pid, no pane pid from
# tmux, an unreadable /proc), and for a Claude Code with a terminal of its own: an interactive
# one under screen or dtach started in the pane hangs off init too.
foreign() {
  [ -n "$CLAUDE" ] || return 1
  parent_of "$CLAUDE" || return 1
  [ "$TTY_NR" = 0 ] || return 1
  _pp=$(tmux display-message -p -t "$PANE" '#{pane_pid}' 2>/dev/null) || return 1
  case $_pp in ''|*[!0-9]*) return 1 ;; esac
  walk_to "$_pp"
  [ "$WALK" = no ]
}

# Sets OWNER to the pid in the lock (empty when there is none or it is not a number).
lock_owner() {
  OWNER=
  { read -r OWNER < "$LOCK/pid"; } 2>/dev/null
  case $OWNER in ''|*[!0-9]*) OWNER= ;; esac
}

# A live hook-wait: the pid exists and, where /proc can tell, is still a hook-wait.
alive() {
  kill -0 "$1" 2>/dev/null || return 1
  [ -r "/proc/$1/cmdline" ] || return 0
  grep -q hook-wait "/proc/$1/cmdline" 2>/dev/null
}

# Makes the lock directory and writes this waiter's Claude pid and pid into it. 1 when the
# directory already exists. 0 once the mkdir succeeded, even when a write then fails into a
# directory that a dying predecessor's cleanup removed in between: the next lock decision finds
# the directory gone and claims it again.
claim() {
  mkdir "$LOCK" 2>/dev/null || return 1
  OWN=1
  case ${TMUXIFIER_MAIL_TEST_CLAIM_PAUSE:-} in
    ''|*[!0-9.]*) ;;
    *) sleep "$TMUXIFIER_MAIL_TEST_CLAIM_PAUSE" ;;
  esac
  [ -z "$CLAUDE" ] || printf '%s\n' "$CLAUDE" > "$LOCK/claude"
  printf '%s\n' "$$" > "$LOCK/pid"
  return 0
}

# Removes a stale lock and claims it: 0 when this waiter got the directory, 1 when another
# waiter made it first (the caller then decides again on what is there now).
clear_and_claim() {
  orphaned && exit 0
  rm -f "$LOCK/pid" "$LOCK/claude" "$LOCK/resp" "$LOCK/code" 2>/dev/null
  rmdir "$LOCK" 2>/dev/null
  case ${TMUXIFIER_MAIL_TEST_CLEAR_PAUSE:-} in
    ''|*[!0-9.]*) ;;
    *) sleep "$TMUXIFIER_MAIL_TEST_CLEAR_PAUSE" ;;
  esac
  orphaned && exit 0
  claim
}

# The lock decision: the one place that reads the lock and acts on it. $1 is who is looking:
# `new` (a waiter that has never held the lock, at start) or `held` (a waiter that
# holds it, at the top of each turn and after each held request). 0: this waiter holds the lock
# now; 1: stand down, leaving the lock alone. An orphan (its Claude Code gone) exits 0 at once,
# before reading anything, and again right before any removal or claim, so it never claims,
# reclaims or removes a lock; its exit cleanup removes only a lock that names it.
#
#   lock state                                    new                  held
#   absent                                        claim                claim
#   present, no pid (after a 1 s grace)           clear, claim         clear, claim
#   names this waiter                             (held)               keep
#   names a dead waiter                           clear, claim         clear, claim
#   live waiter, no Claude pid recorded           stand down           stand down
#   live waiter, its Claude Code gone             clear, claim         clear, claim
#   live waiter, this waiter has no Claude pid    stand down           stand down
#   live waiter of the same Claude Code           stand down           stand down
#   live waiter of an ancestor Claude Code
#     (or the walk up cannot tell)                stand down           stand down
#   live waiter of another live Claude Code       clear, claim         stand down
#
# "Live waiter" is `alive`; "gone" is `kill -0` on the recorded Claude pid. A newcomer under
# another live Claude Code takes over (the newest Claude Code in a pane wins), and a holder never
# takes back from a live waiter whose Claude Code is alive, so two waiters never take it from
# each other. A claim that loses the mkdir to another waiter reads the lock again and decides
# on what is there now, for at most 3 passes; when 3 passes do not settle it, the waiter stands
# down. A clear is a check and then a delete: two live waiters clearing the same stale lock at
# once can delete each other's new directory, and the loser's next decision claims it again.
lock_decide() {
  _pass=0
  while [ "$_pass" -lt 3 ]; do
    _pass=$((_pass + 1))
    orphaned && exit 0
    lock_owner
    [ "$OWNER" = "$$" ] && return 0
    if [ ! -d "$LOCK" ]; then
      claim && return 0
      continue
    fi
    if [ -z "$OWNER" ]; then
      # Its owner may be between mkdir and writing its pid: give it a moment.
      sleep "$(pace 1)"
      lock_owner
      [ "$OWNER" = "$$" ] && return 0
    fi
    if [ -n "$OWNER" ] && alive "$OWNER"; then
      _oc=
      { read -r _oc < "$LOCK/claude"; } 2>/dev/null
      case $_oc in ''|*[!0-9]*) return 1 ;; esac
      if kill -0 "$_oc" 2>/dev/null; then
        [ "$1" = new ] || return 1
        [ -n "$CLAUDE" ] || return 1
        [ "$_oc" != "$CLAUDE" ] || return 1
        descends_from "$_oc" && return 1
      fi
    fi
    clear_and_claim && return 0
  done
  return 1
}

cleanup() {
  if [ -n "$CHILD" ]; then
    kill "$CHILD" 2>/dev/null
    wait "$CHILD" 2>/dev/null
    CHILD=
  fi
  if [ -n "$OWN" ]; then
    OWN=
    lock_owner
    # Only a lock that names this waiter: a lock with no pid may be a successor's, between its
    # mkdir and its pid write (one this waiter never finished writing is taken over after the
    # 1 s grace). The check and the delete are two steps, so a successor that takes the lock
    # over between them can still lose its directory here; its next lock decision finds the
    # directory gone and claims it again.
    if [ "$OWNER" = "$$" ]; then
      case ${TMUXIFIER_MAIL_TEST_CLEANUP_PAUSE:-} in
        ''|*[!0-9.]*) ;;
        *) sleep "$TMUXIFIER_MAIL_TEST_CLEANUP_PAUSE" ;;
      esac
      rm -f "$LOCK/pid" "$LOCK/claude" "$LOCK/resp" "$LOCK/code" 2>/dev/null
      rmdir "$LOCK" 2>/dev/null
    fi
  fi
}

# Runs a command in the background and waits for it, so a trapped signal interrupts the wait.
hold() {
  "$@" 3>&- &
  CHILD=$!
  wait "$CHILD"
  _rc=$?
  CHILD=
  return $_rc
}

hook_wait() {
  # stderr is the wake channel (Claude Code shows all of it on exit 2): only the wake text goes
  # out, on fd 3; every diagnostic of the shell or a tool lands in /dev/null.
  exec 3>&2 >/dev/null 2>/dev/null
  in_tmux || exit 0
  command -v curl >/dev/null 2>&1 || exit 0
  session_now || exit 0
  [ -n "${HOME:-}" ] || exit 0
  mkdir -p "$HOME/.tmuxifier-mail" 2>/dev/null || exit 0
  LOCK=$HOME/.tmuxifier-mail/wait.$PANE_DIGITS.lock
  trap cleanup EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
  find_claude hook-wait
  foreign && exit 0
  lock_decide new || exit 0
  _delay=2
  while :; do
    # Orphaned: exit. Taken over: stand down and leave the lock to its owner. Lost: claim again.
    lock_decide held || { OWN=; exit 0; }
    session_now # a renamed session is followed; on failure the last name is kept
    rm -f "$LOCK/resp" "$LOCK/code" 2>/dev/null
    hold curl -q -s --noproxy '*' --unix-socket "$SOCK" -m 330 -G -o "$LOCK/resp" -w '%{http_code}' \
      --data-urlencode "session=$SESSION" --data-urlencode "pane=$PANE" --data-urlencode progress=1 --data-urlencode noreply=1 "$URL/v1/wait" \
      > "$LOCK/code" 2>/dev/null </dev/null
    _rc=$?
    # The same decision after the held request: orphaned, taken over, or lost meanwhile. A
    # directory claimed again is empty, so the answer below reads as a failure and the request
    # is made again (the hub offers a message handed on this pane again).
    lock_decide held || { OWN=; exit 0; }
    _code=
    { read -r _code < "$LOCK/code"; } 2>/dev/null
    if [ "$_rc" = 0 ]; then
      if [ "$_code" = 200 ] && [ -s "$LOCK/resp" ]; then
        cat "$LOCK/resp" >&3
        exit 2
      fi
      if [ "$_code" = 204 ]; then
        _delay=2
        continue
      fi
    fi
    hold sleep "$(pace "$_delay")"
    _delay=$((_delay * 2))
    [ "$_delay" -le 30 ] || _delay=30
  done
}

# ---- hook-ack ----

hook_ack() {
  exec >/dev/null 2>&1
  _payload=$(cat)
  case $_payload in
    *'[tmuxifier-mail m-'*) ;;
    *) exit 0 ;;
  esac
  in_tmux || exit 0
  command -v curl >/dev/null 2>&1 || exit 0
  session_now || exit 0
  find_claude hook-ack
  foreign && exit 0
  _ids=$(printf '%s' "$_payload" | grep -o "\\[tmuxifier-mail m-$ID_BRE\\]" | sed 's/^\[tmuxifier-mail //; s/\]$//' | sort -u)
  _n=0
  for _m in $_ids; do
    _n=$((_n + 1))
    [ "$_n" -le 16 ] || break
    curl -q -s --noproxy '*' --unix-socket "$SOCK" -m 3 -o /dev/null \
      --data-urlencode "session=$SESSION" --data-urlencode "m=$_m" "$URL/v1/ack" </dev/null
  done
  exit 0
}

# ---- hook-check ----

# True only when this hook's Claude Code is known to run under the pane's own: the Claude Code the
# agent-state hook recorded for this pane (pid and start time) is one of its ancestors, itself
# not counted. False whenever that cannot be told: no record, no /proc, a record that is not two
# numbers, a walk that ends at init or after 64 steps.
nested() {
  [ -n "$CLAUDE" ] || return 1
  _o= _os=
  { read -r _o _os < "$HOME/.tmuxifier-agent/owner/$SESSION$PANE"; } 2>/dev/null
  case $_o in ''|*[!0-9]*) return 1 ;; esac
  case $_os in ''|*[!0-9]*) return 1 ;; esac
  parent_of "$CLAUDE" || return 1
  _a=$PARENT _n=0
  while :; do
    case $_a in 0|1) return 1 ;; esac
    [ "$_n" -lt 64 ] || return 1
    parent_of "$_a" || return 1
    [ "$_a" = "$_o" ] && [ "$START" = "$_os" ] && return 0
    _a=$PARENT _n=$((_n + 1))
  done
}

# The header says what each step is for and why they come in this order.
hook_check() {
  exec 3>&1 >/dev/null 2>&1
  [ -n "${HOME:-}" ] || exit 0
  [ -e "$SOCK" ] || exit 0
  [ -z "${OPENCODE:-}${OPENCODE_TERMINAL:-}${TMUXIFIER_MAIL_PANE:-}" ] || exit 0
  in_tmux || exit 0
  _dir=$HOME/.tmuxifier-mail
  _stamp=$_dir/asked.$PANE_DIGITS
  _now=$(date +%s 2>/dev/null) || exit 0
  case $_now in ''|0*|*[!0-9]*) exit 0 ;; esac
  [ "${#_now}" -le 11 ] || exit 0
  _last=
  { read -r _last < "$_stamp"; } 2>/dev/null
  case $_last in ''|0*|*[!0-9]*) _last= ;; esac
  [ "${#_last}" -le 11 ] || _last=
  if [ -n "$_last" ] && [ "$_last" -le "$_now" ] && [ "$((_now - _last))" -lt 30 ]; then exit 0; fi
  # Whose tool call. A subagent's payload carries its id as a key; inside a string the quotes
  # would be escaped, so only a key matches. When grep cannot say, nothing is asked.
  grep -q '"agent_id"[[:space:]]*:'
  [ "$?" = 1 ] || exit 0
  command -v curl >/dev/null 2>&1 || exit 0
  session_now || exit 0
  # The session becomes part of a path below; one outside this rule has no mail anyway.
  case $SESSION in *[!ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-]*) exit 0 ;; esac
  find_claude hook-check
  foreign && exit 0
  nested && exit 0
  [ -d "$_dir" ] || mkdir -p "$_dir" || exit 0
  [ -e "$_stamp" ] || find "$_dir" -maxdepth 1 -type f -name 'asked.*' -mtime +7 -exec rm -f {} +
  printf '%s\n' "$_now" > "$_stamp" || exit 0
  _out=$(curl -q -s --noproxy '*' --unix-socket "$SOCK" -m 2 -G -w '%{http_code}' \
    --data-urlencode "session=$SESSION" --data-urlencode "pane=$PANE" "$URL/v1/waiting" </dev/null 3>&-) || exit 0
  _line=${_out%???}
  [ "${_out#"$_line"}" = 200 ] || exit 0
  _line=${_line%"$NL"} # the answer ends in one newline
  # One line of the one shape, or nothing: this goes into the agent's context as it stands.
  case $_line in
    *"$NL"*|*"$CR"*) exit 0 ;;
    '{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"'*'"}}') ;;
    *) exit 0 ;;
  esac
  # And between that start and that end exactly one JSON string: with every escaped backslash
  # and then every escaped quote taken out, a quote left over would close the string early and
  # let other keys follow it, and a backslash left at the end would take the closing quote.
  _text=${_line#'{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"'}
  _text=${_text%'"}}'}
  _text=$(printf '%s' "$_text" | sed 's/\\\\//g; s/\\"//g' 3>&-) || exit 0
  case $_text in *'"'*|*'\') exit 0 ;; esac
  printf '%s\n' "$_line" >&3
  exit 0
}

case ${1:-} in
  who|send|reply|wait|read|inbox|fetch)
    mail_pane
    _cmd=$1
    shift
    "cmd_$_cmd" "$@"
    ;;
  hook-wait) hook_wait ;;
  hook-ack) hook_ack ;;
  hook-check) hook_check ;;
  *) usage ;;
esac
