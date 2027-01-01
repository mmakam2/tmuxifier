import { isRepoFullName, LEVELS, MAX_ACCOUNTS, MAX_REPOS_PER_BOX } from './githubRules.js';
import { binPathBlock } from './boxActions.js';

// The push of repo-scoped GitHub access: one constant script in ssh argv that takes a box's
// short-lived tokens and its repo table on stdin, puts them in ~/.tmuxifier-auth/github/ with the
// two box-side pieces that read them (assets/tmuxifier-git-credential.sh, which git asks, and
// assets/tmuxifier-gh-wrapper.sh, which stands in front of gh), and keeps one include entry of ours
// last in the box's ~/.gitconfig. Pure: this file builds the script, encodes its stdin and reads
// its report; githubKeeper.js decides when, and runs it with boxActions.execScriptStdin.
// Design 2026-12-30-github-repo-access, 6.4 and 6.5.
//
// stdin, lines only:
//   ttl <0..3600>                       seconds until the tokens end, counted on the box's clock
//   rewrite <0|1>                       send git@github.com remotes through the scoped access
//   token <slot 1-5> <read|write> <token>
//   repo <read|write> <slot> <owner>/<name>
//   end
// The removal is a stream with no `repo` line. It is always sent as `ttl 0`, `rewrite 0`, `end`,
// and the script goes by the missing `repo` lines alone. It deletes the tokens, the table and the
// expiry and empties the include file, so that the operator's own helpers answer again. It
// installs nothing, does not look at ~/.gitconfig (`include=ok`), and leaves the entry, the helper
// and the wrapper where they are.
//
// The report is the last line of stdout, and all the script prints there:
//   __GHACCESS__ gh=<0|1> git=<0|1> wrapper=<..> path=<0|1> login=<0|1> include=<..>
//   gh, git   the program is on the script's own PATH or in TOOL_DIRS; our wrapper is no gh
//   wrapper   installed  ours is at ~/.local/bin/gh, in front of a real gh
//             foreign    something else is there, and was left alone
//             none       no real gh, so nothing was installed (with gh=1: it could not be written)
//   path      an rc file has setup's line that puts ~/.local/bin on PATH
//   login     gh holds a github.com login of the box's own
//   include   ok      our entry was already last in ~/.gitconfig, or this is the removal
//             moved   it was added, or moved back to the end
//             failed  ~/.gitconfig is as it was: git on this box does not use the scoped access
// Exit 0 means the tokens and the table are in place (or gone, for the removal); include=failed
// and a wrapper that could not be written do not change that. Otherwise the exit is 1 with one
// word on stderr: `incomplete` (no `end`: a cut-off stream), `invalid` (a line outside the format
// above), `unsupported` (a shell without a printf of its own) or `failed` (a file of ours could not
// be written). With the first three nothing on the box was changed.
//
// Rules to keep:
//   - The script text is constants only: it travels in argv. Nothing of a token, a repo or a box
//     is ever interpolated into it. It is one argv string, and Linux caps one at 131072 bytes.
//   - It runs under the box's login shell, as every phase of setup does: POSIX sh, and the same
//     under zsh. Every expansion is quoted; no arrays, no `local`, no word splitting, no globs.
//   - Everything is read and checked before anything is written, and checked again here although
//     encodePushInput did. A line is never echoed.
//   - A token is held in shell variables and leaves through the shell's own printf, into a pipe to
//     `cat`. Never on a command line, never in a heredoc (bash and zsh put those in a temp file
//     under /tmp), never in the environment: the first line switches off what a start-up file may
//     have left on, allexport and xtrace among it.
//   - Each file of ours lands by rename from a temp file beside it, and only when its bytes differ.
//   - ~/.gitconfig is the operator's. Only lines that end with INCLUDE_TAG are ever dropped. It is
//     written as git writes it, so that no moment exists at which the live file is cut short:
//       a. ~/.gitconfig is followed through its links to the real file; a link stays a link.
//       b. The new content is prepared in our folder. Our entry already last: nothing is written.
//       c. `<real file>.lock` is made, and only if there is none: git's own lock, which keeps a
//          `git config --global` out for that moment, as git's keeps us out.
//       d. The lock file takes the original's mode and the new content, and is compared with what
//          was prepared; the real file must still be what was read.
//       e. The lock file is renamed over the real file.
//     Anything that does not hold on the way is include=failed with the live file untouched, and
//     the next push starts again: a link to nowhere, a file that is not regular, readable and
//     writable or that a shell cannot carry (a NUL), a folder that takes no new file, a lock of
//     somebody else's, an edit made meanwhile. As with git's own writes, a hard link to the file
//     is not kept.
//   - A push that was killed can leave its lock, which would keep git from writing too. So
//     ~/.tmuxifier-auth/github/gitconfig-lock holds the path of our lock from just before it is
//     made until it is gone. The next push of any kind removes the lock that record names, but only
//     when it is the very path it would lock itself. A lock without a record is somebody else's and
//     is never removed: while a stale one of git's lies there, git cannot write the file and
//     neither can we (include=failed), until the operator removes it. The cost of writing the
//     record first: after a kill in the short time between the record and the lock, or between the
//     rename and the record's removal, a lock somebody else holds at the next push is taken for
//     ours and removed. Two pushes to one box that overlap are not safe for the lock either, since
//     the second takes the first one's for a leftover: the keeper runs one push per box at a time,
//     and waits after one that timed out.
//   - Each shell variable has one meaning in the whole script: a function runs in the main shell, so
//     what it leaves in a variable is what the EXIT trap and every later step will read.
//   - `git config --global include.path X` files X under the last [include] header, and that is
//     ours. So when our header goes and a line of the operator's was under it, a plain `[include]`
//     takes its place; without it their line would fall into the section above.
//
// Why the include file reads as it does: git runs a helper value through a shell, and only one
// that begins with `/` or `!` is a path of its own. `!` with the path in single quotes is the form
// that also works for a HOME with a space (measured, git 2.53). A HOME with a quote, a backslash
// or a control character is include=failed. The empty `helper` clears those configured before it.

export const GH_DIR = '.tmuxifier-auth/github';
export const INCLUDE_TAG = '# tmuxifier-github';
export const SCRIPT_MAX_BYTES = 100000;

const HELPER_EOF = 'TMUXIFIER_GITHUB_HELPER_EOF';
const WRAPPER_EOF = 'TMUXIFIER_GITHUB_WRAPPER_EOF';
// Where gh and git are looked for besides the script's own PATH, which over ssh is often short.
const TOOL_DIRS = ['/usr/local/bin', '/usr/bin', '/bin', '/opt/homebrew/bin', '/home/linuxbrew/.linuxbrew/bin', '/snap/bin'];

// A bearer token (RFC 6750). GitHub's newer ones hold `.` and `-` and are about 390 long (F16).
const TOKEN_RE = /^[A-Za-z0-9._~+\/-]+=*$/;
const TOKEN_MAX = 4096;
const TTL_MAX = 3600;

// 1. The shell's own state, and stdin into variables. Nothing is written here.
const READ_STDIN = [
  'set +axC',
  'set -eu',
  'umask 077',
  'LC_ALL=C; export LC_ALL',
  "tmx_die() { printf '%s\\n' \"$1\" >&2; exit 1; }",
  'case "$(command -v printf)" in printf) ;; *) tmx_die unsupported ;; esac',
  "tmx_nl='",
  "'",
  "tmx_ttl='' tmx_rewrite='' tmx_tokens='' tmx_have='' tmx_repos='' tmx_end=''",
  'while IFS= read -r tmx_line; do',
  '  tmx_v="${tmx_line#* }"',
  '  case "$tmx_line" in',
  '    end) tmx_end=1; break ;;',
  "    'ttl '*)",
  '      case "$tmx_v" in 0|[1-9]|[1-9][0-9]|[1-9][0-9][0-9]|[1-9][0-9][0-9][0-9]) ;; *) tmx_die invalid ;; esac',
  `      [ "$tmx_v" -le ${TTL_MAX} ] || tmx_die invalid`,
  '      tmx_ttl="$tmx_v" ;;',
  "    'rewrite 0'|'rewrite 1') tmx_rewrite=\"$tmx_v\" ;;",
  "    'token '[1-5]' read '*|'token '[1-5]' write '*)",
  '      tmx_rest="${tmx_v#* }"',
  '      tmx_token="${tmx_rest#* }"',
  "      case \"$tmx_token\" in ''|*[!A-Za-z0-9._~+/=-]*) tmx_die invalid ;; esac",
  '      tmx_tokens="$tmx_tokens$tmx_v$tmx_nl"',
  '      tmx_have="$tmx_have ${tmx_v%% *}-${tmx_rest%% *} " ;;',
  "    'repo read '[1-5]' '*|'repo write '[1-5]' '*)",
  '      tmx_name="${tmx_v#* }"',
  '      tmx_name="${tmx_name#* }"',
  '      case "$tmx_name" in */*/*) tmx_die invalid ;; ?*/?*) ;; *) tmx_die invalid ;; esac',
  '      case "${tmx_name%%/*}" in *[!A-Za-z0-9-]*) tmx_die invalid ;; esac',
  '      case "${tmx_name#*/}" in .|..|*[!A-Za-z0-9._-]*) tmx_die invalid ;; esac',
  '      tmx_repos="$tmx_repos$tmx_v$tmx_nl" ;;',
  '    *) tmx_die invalid ;;',
  '  esac',
  'done',
  '[ -n "$tmx_end" ] || tmx_die incomplete',
  '[ -n "$tmx_ttl" ] && [ -n "$tmx_rewrite" ] || tmx_die invalid',
];

// 2. Files of ours. `set -e` does not reach into a function called in a condition, so every step
// says itself what a failure does.
const filesBlock = (toolDirs) => [
  `tmx_dir="$HOME/${GH_DIR}"`,
  'tmx_bin="$HOME/.local/bin"',
  'tmx_record="$tmx_dir/gitconfig-lock"',
  // The state that more than one function reads. tmx_locked: this push made tmx_lock, and it is still
  // there; tmx_unlock and the EXIT trap remove a lock on nothing else. tmx_sum: the checksum of the
  // real file as it was read, empty when there was none.
  "tmx_locked=0 tmx_real='' tmx_lock='' tmx_sum='' tmx_include=failed",
  // Gives up the lock on ~/.gitconfig, when this push holds one, and then its record.
  'tmx_unlock() {',
  '  [ "$tmx_locked" = 1 ] || return 0',
  '  rm -f "$tmx_lock" || return 1',
  '  tmx_locked=0',
  '  rm -f "$tmx_record"',
  '}',
  "trap 'tmx_unlock 2>/dev/null || :; rm -f \"$tmx_dir/push.tmp.$$\" \"$tmx_bin/push.tmp.$$\" \"$tmx_dir/gitconfig-after.$$\" 2>/dev/null || :' EXIT",
  "trap 'exit 1' HUP INT TERM",
  // Do these two readable files hold the same bytes? cksum, because cmp is not on every box.
  'tmx_same() {',
  '  tmx_a="$(cksum < "$1")" && tmx_b="$(cksum < "$2")" && [ -n "$tmx_a" ] && [ "$tmx_a" = "$tmx_b" ]',
  '}',
  // stdin becomes the file $1 with the mode $2.
  'tmx_put() {',
  '  [ ! -d "$1" ] || return 1',
  '  tmx_tmp="${1%/*}/push.tmp.$$"',
  '  cat > "$tmx_tmp" && chmod "$2" "$tmx_tmp" || return 1',
  '  if [ -f "$1" ] && [ ! -L "$1" ] && [ -r "$1" ] && tmx_same "$1" "$tmx_tmp"; then',
  '    chmod "$2" "$1" && rm -f "$tmx_tmp"',
  '  else',
  '    mv -f "$tmx_tmp" "$1"',
  '  fi',
  '}',
  // Is $1 our gh wrapper? Its second line says so (the wrapper asks the same of what it finds).
  'tmx_is_wrapper() {',
  '  [ -f "$1" ] && [ -r "$1" ] || return 1',
  "  tmx_second=''",
  '  { IFS= read -r tmx_second && IFS= read -r tmx_second; } < "$1" || :',
  "  [ \"$tmx_second\" = '# tmuxifier-gh-wrapper' ]",
  '}',
  'tmx_has() {',
  `  tmx_left="\${PATH:-}:${toolDirs.join(':')}:"`,
  '  while [ -n "$tmx_left" ]; do',
  '    tmx_entry="${tmx_left%%:*}"',
  '    tmx_left="${tmx_left#*:}"',
  '    case "$tmx_entry" in /*) ;; *) continue ;; esac',
  '    if [ -f "$tmx_entry/$1" ] && [ -x "$tmx_entry/$1" ] && ! tmx_is_wrapper "$tmx_entry/$1"; then return 0; fi',
  '  done',
  '  return 1',
  '}',
];

// 4. What a push that was killed left behind: temp files, with a token in one maybe, and a lock.
const LEFTOVERS_BLOCK = [
  'if [ -d "$tmx_dir" ]; then',
  '  ls -A "$tmx_dir" | while IFS= read -r tmx_file; do',
  '    case "$tmx_file" in push.tmp.*|gitconfig-after.*|gitconfig-before.*) rm -f "$tmx_dir/$tmx_file" ;; esac',
  '  done',
  '  tmx_unlock_stale || :',
  'fi',
];

// 5. The tokens. The table comes after the tokens it names and the expiry last, so that a reader in
// between finds a refusal at worst. Then what this push did not send goes.
const TOKENS_BLOCK = [
  'if [ -n "$tmx_repos" ]; then',
  '  mkdir -p "$tmx_dir" && chmod 700 "$HOME/.tmuxifier-auth" "$tmx_dir" || tmx_die failed',
  "  printf '%s' \"$tmx_tokens\" | (",
  "    while IFS=' ' read -r tmx_slot tmx_level tmx_token; do",
  "      printf '%s\\n' \"$tmx_token\" | tmx_put \"$tmx_dir/token-$tmx_slot-$tmx_level\" 600 || exit 1",
  '    done',
  '  ) || tmx_die failed',
  "  printf '%s' \"$tmx_repos\" | tmx_put \"$tmx_dir/repos\" 600 || tmx_die failed",
  '  tmx_now="$(date +%s)"',
  "  case \"$tmx_now\" in ''|*[!0-9]*) tmx_die failed ;; esac",
  "  printf '%s\\n' \"$((tmx_now + tmx_ttl))\" | tmx_put \"$tmx_dir/expires\" 600 || tmx_die failed",
  'else',
  "  tmx_have=''",
  '  rm -f "$tmx_dir/repos" "$tmx_dir/expires" || tmx_die failed',
  'fi',
  'for tmx_slot in 1 2 3 4 5; do',
  '  for tmx_level in read write; do',
  '    case "$tmx_have" in *" $tmx_slot-$tmx_level "*) continue ;; esac',
  '    rm -f "$tmx_dir/token-$tmx_slot-$tmx_level" || tmx_die failed',
  '  done',
  'done',
];

// 3. The entry in ~/.gitconfig.
const ENTRY_BLOCK = [
  `tmx_head='[include] ${INCLUDE_TAG}'`,
  `tmx_path='path = ~/${GH_DIR}/gitconfig ${INCLUDE_TAG}'`,
  // Are our two lines the last non-blank lines of stdin?
  'tmx_entry_last() {',
  "  tmx_p='' tmx_q=''",
  '  while IFS= read -r tmx_line || [ -n "$tmx_line" ]; do',
  '    case "$tmx_line" in *[![:space:]]*) tmx_p="$tmx_q"; tmx_q="$tmx_line" ;; esac',
  '  done',
  '  [ "$tmx_p" = "$tmx_head" ] && [ "$tmx_q" = "$tmx_path" ]',
  '}',
  // stdin without our lines. tmx_held: our header was dropped and no other section has begun.
  // A last line that ends in a continuation is closed with an empty one, or it would swallow ours.
  'tmx_without_ours() {',
  "  tmx_held='' tmx_last=''",
  '  while IFS= read -r tmx_line || [ -n "$tmx_line" ]; do',
  '    case "$tmx_line" in',
  `      *'${INCLUDE_TAG}')`,
  "        case \"$tmx_line\" in '['*) tmx_held=1 ;; esac",
  '        continue ;;',
  '    esac',
  '    if [ -n "$tmx_held" ]; then',
  '      case "${tmx_line#"${tmx_line%%[![:space:]]*}"}" in',
  "        ''|'#'*|';'*) ;;",
  "        '['*) tmx_held='' ;;",
  "        *) tmx_held=''; printf '[include]\\n' || return 1 ;;",
  '      esac',
  '    fi',
  "    printf '%s\\n' \"$tmx_line\" || return 1",
  '    tmx_last="$tmx_line"',
  '  done',
  "  case \"$tmx_last\" in *\\\\|*\\\\?) printf '\\n' ;; esac",
  '}',
  // Follows ~/.gitconfig through its links (no GNU-only `readlink -f`) into tmx_real, and names the
  // lock of that file. What tmx_real names need not exist.
  'tmx_resolve() {',
  '  tmx_real="$HOME/.gitconfig"',
  '  tmx_hops=0',
  '  while [ -L "$tmx_real" ]; do',
  '    [ "$tmx_hops" -lt 40 ] || return 1',
  '    tmx_hops=$((tmx_hops + 1))',
  '    tmx_to="$(readlink "$tmx_real")" || return 1',
  '    case "$tmx_to" in',
  "      '') return 1 ;;",
  '      /*) tmx_real="$tmx_to" ;;',
  '      *) tmx_real="${tmx_real%/*}/$tmx_to" ;;',
  '    esac',
  '  done',
  // The record holds the path on one line.
  '  case "$tmx_real" in *[[:cntrl:]]*) return 1 ;; esac',
  '  tmx_lock="$tmx_real.lock"',
  '}',
  // The lock of a push of ours that was killed. A path out of the record is only ever compared.
  'tmx_unlock_stale() {',
  '  [ -f "$tmx_record" ] || return 0',
  "  tmx_named=''",
  '  IFS= read -r tmx_named < "$tmx_record" || :',
  '  if tmx_resolve && [ "$tmx_named" = "$tmx_lock" ]; then rm -f "$tmx_lock" || return 1; fi',
  '  rm -f "$tmx_record"',
  '}',
  // Is the real file still the one that was read (tmx_sum), or still not there?
  'tmx_unchanged() {',
  '  if [ -n "$tmx_sum" ]; then [ "$(cksum < "$tmx_real")" = "$tmx_sum" ]',
  '  else [ ! -e "$tmx_real" ] && [ ! -L "$tmx_real" ]; fi',
  '}',
  // Puts our entry last. Fails with ~/.gitconfig as it was. The steps are lettered in the header.
  // Never `! { … } > file` here: bash does not invert the failure of a group's own redirection
  // (measured, 5.3), so a refusal could read as a pass.
  'tmx_entry_put() {',
  '  tmx_resolve || return 1',
  '  tmx_after="$tmx_dir/gitconfig-after.$$"',
  "  tmx_sum=''",
  '  if [ -e "$tmx_real" ]; then',
  '    [ -f "$tmx_real" ] && [ -r "$tmx_real" ] || return 1',
  '    if tmx_entry_last < "$tmx_real"; then tmx_include=ok; return 0; fi',
  // Asked first, because a rename would replace a read-only file all the same.
  '    [ -w "$tmx_real" ] || return 1',
  '    tmx_sum="$(cksum < "$tmx_real")" && [ -n "$tmx_sum" ] || return 1',
  "    [ \"$(tr -d '\\000' < \"$tmx_real\" | cksum)\" = \"$tmx_sum\" ] || return 1",
  '    tmx_without_ours < "$tmx_real" > "$tmx_after" || return 1',
  '  else',
  '    [ ! -L "$HOME/.gitconfig" ] || return 1',
  "    printf '' > \"$tmx_after\" || return 1",
  '  fi',
  "  printf '%s\\n' \"$tmx_head\" \"$tmx_path\" >> \"$tmx_after\" && tmx_entry_last < \"$tmx_after\" || return 1",
  '  [ -w "${tmx_real%/*}/" ] && [ ! -e "$tmx_lock" ] && [ ! -L "$tmx_lock" ] || return 1',
  "  printf '%s\\n' \"$tmx_lock\" > \"$tmx_record\" || return 1",
  "  ( set -C; printf '' > \"$tmx_lock\" ) 2>/dev/null || { rm -f \"$tmx_record\"; return 1; }",
  '  tmx_locked=1',
  // `cat >` into the file that `cp -p` made keeps the mode it got.
  '  if { { [ -z "$tmx_sum" ] || cp -p "$tmx_real" "$tmx_lock"; } && cat "$tmx_after" > "$tmx_lock" \\',
  '    && tmx_same "$tmx_lock" "$tmx_after" && tmx_unchanged; } 2>/dev/null; then',
  // Once renamed, the lock's path is anybody's again: no signal may come before that is noted.
  "    trap '' HUP INT TERM",
  '    if mv -f "$tmx_lock" "$tmx_real" 2>/dev/null; then',
  '      tmx_locked=0',
  '      tmx_include=moved',
  '      rm -f "$tmx_record"',
  '    fi',
  "    trap 'exit 1' HUP INT TERM",
  '  fi',
  '  tmx_unlock',
  '  [ "$tmx_include" = moved ]',
  '}',
];

// 6. The helper, the include file, the entry, the wrapper; or the include file emptied. ~/.local/bin
// is everybody's folder and not ours, so where it is missing it is made with the usual mode, not
// with this script's umask. One that exists keeps its mode.
const installBlock = (helper, wrapper) => [
  'tmx_gh=0; if tmx_has gh; then tmx_gh=1; fi',
  'tmx_git=0; if tmx_has git; then tmx_git=1; fi',
  'if [ -n "$tmx_repos" ]; then',
  `  tmx_put "$tmx_dir/git-credential" 700 <<'${HELPER_EOF}' || tmx_die failed`,
  helper,
  HELPER_EOF,
  '  case "$HOME" in',
  "    *[\\'\\\"\\\\]*|*[[:cntrl:]]*) ;;",
  '    /*)',
  '      {',
  "        printf '[credential \"https://github.com\"]\\n\\thelper =\\n\\thelper = \"!'\\''%s'\\''\"\\n\\tuseHttpPath = true\\n' \"$tmx_dir/git-credential\"",
  '        if [ "$tmx_rewrite" = 1 ]; then',
  "          printf '[url \"https://github.com/\"]\\n\\tinsteadOf = git@github.com:\\n\\tinsteadOf = ssh://git@github.com/\\n'",
  '        fi',
  '      } | tmx_put "$tmx_dir/gitconfig" 600 || tmx_die failed',
  '      tmx_entry_put || tmx_include=failed',
  '      ;;',
  '  esac',
  '  if [ "$tmx_gh" = 1 ] && { tmx_is_wrapper "$tmx_bin/gh" || { [ ! -e "$tmx_bin/gh" ] && [ ! -L "$tmx_bin/gh" ]; }; }; then',
  `    { ( umask 022; mkdir -p "$tmx_bin" ) && tmx_put "$tmx_bin/gh" 700; } 2>/dev/null <<'${WRAPPER_EOF}' || :`,
  wrapper,
  WRAPPER_EOF,
  '  fi',
  'else',
  '  tmx_include=ok',
  '  if [ -e "$tmx_dir/gitconfig" ] || [ -L "$tmx_dir/gitconfig" ]; then',
  '    : | tmx_put "$tmx_dir/gitconfig" 600 || tmx_die failed',
  '  fi',
  'fi',
  'tmx_wrapper=none',
  'if tmx_is_wrapper "$tmx_bin/gh"; then',
  '  if [ "$tmx_gh" = 1 ]; then tmx_wrapper=installed; fi',
  'elif [ -e "$tmx_bin/gh" ] || [ -L "$tmx_bin/gh" ]; then',
  '  tmx_wrapper=foreign',
  'fi',
];

// 7. Setup only: the PATH line, best effort. An rc file without a newline at its end gets one
// first, or the line would be glued to the operator's last one, and deleted with it next time.
const RC_BLOCK = [
  '(',
  'for tmx_rc in "$HOME/.profile" "$HOME/.bashrc" "$HOME/.zshrc"; do',
  '  if [ -s "$tmx_rc" ] && [ -n "$(tail -c 1 "$tmx_rc")" ]; then printf \'\\n\' >> "$tmx_rc"; fi',
  'done',
  ...binPathBlock('$HOME/.local/bin', 'tmuxifier-local-bin'),
  ') >/dev/null 2>&1 || :',
];

// 8. The report.
const REPORT_BLOCK = [
  'tmx_onpath=0',
  'for tmx_rc in "$HOME/.profile" "$HOME/.bashrc" "$HOME/.zshrc"; do',
  "  if [ -r \"$tmx_rc\" ] && grep -q '# tmuxifier-local-bin$' \"$tmx_rc\"; then tmx_onpath=1; fi",
  'done',
  'tmx_login=0',
  'tmx_hosts="${GH_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/gh}/hosts.yml"',
  "if [ -r \"$tmx_hosts\" ] && grep -q '^github\\.com:' \"$tmx_hosts\"; then tmx_login=1; fi",
  "printf '__GHACCESS__ gh=%s git=%s wrapper=%s path=%s login=%s include=%s\\n' \\",
  '  "$tmx_gh" "$tmx_git" "$tmx_wrapper" "$tmx_onpath" "$tmx_login" "$tmx_include"',
];

// An asset as the body of a quoted heredoc, without the newline the heredoc itself ends with.
function heredocBody(text, eof, what) {
  if (typeof text !== 'string' || text === '') throw new Error(`the ${what} is missing`);
  if (text.split('\n').includes(eof)) throw new Error(`the ${what} holds its heredoc delimiter`);
  return text.replace(/\n$/, '');
}

// `helper` and `wrapper` are the texts of the two assets. `rc` is for setup only. `toolDirs` is an
// option so that a test can stand for a box without gh; on the box nothing can change it.
export function buildPushScript({ helper, wrapper, rc = false, toolDirs = TOOL_DIRS } = {}) {
  for (const dir of toolDirs) {
    if (!/^\/[A-Za-z0-9._/-]+$/.test(dir)) throw new Error('invalid search folder');
  }
  const script = [
    ...READ_STDIN,
    ...filesBlock(toolDirs),
    ...ENTRY_BLOCK,
    ...LEFTOVERS_BLOCK,
    ...TOKENS_BLOCK,
    ...installBlock(heredocBody(helper, HELPER_EOF, 'git credential helper'), heredocBody(wrapper, WRAPPER_EOF, 'gh wrapper')),
    ...(rc === true ? RC_BLOCK : []),
    ...REPORT_BLOCK,
  ].join('\n');
  if (Buffer.byteLength(script) > SCRIPT_MAX_BYTES) throw new Error('the push script is too long for one argument');
  return script;
}

// The stdin of one push. No tokens and no table is the removal. Errors never name a token.
export function encodePushInput({ ttlSec, sshRewrite, tokens, table }) {
  if (!Array.isArray(tokens) || !Array.isArray(table)) throw new Error('tokens and table must be lists');
  if (typeof sshRewrite !== 'boolean') throw new Error('sshRewrite must be true or false');
  if (tokens.length === 0 && table.length === 0) return Buffer.from('ttl 0\nrewrite 0\nend\n');
  if (!Number.isInteger(ttlSec) || ttlSec < 1 || ttlSec > TTL_MAX) throw new Error('invalid ttl');
  if (tokens.length > MAX_ACCOUNTS * LEVELS.length) throw new Error('too many tokens');
  if (table.length > MAX_REPOS_PER_BOX) throw new Error('too many repos');
  if (table.length === 0) throw new Error('tokens without repos');

  const keyOf = ({ slot, level }) => {
    if (!Number.isInteger(slot) || slot < 1 || slot > MAX_ACCOUNTS) throw new Error('invalid slot');
    if (!LEVELS.includes(level)) throw new Error('invalid level');
    return `${slot} ${level}`;
  };
  const lines = [`ttl ${ttlSec}`, `rewrite ${sshRewrite ? 1 : 0}`];
  const sent = new Set();
  for (const entry of tokens) {
    const key = keyOf(entry);
    if (sent.has(key)) throw new Error('token sent twice');
    sent.add(key);
    const { token } = entry;
    if (typeof token !== 'string' || token.length > TOKEN_MAX || !TOKEN_RE.test(token)) throw new Error('invalid token');
    lines.push(`token ${key} ${token}`);
  }
  for (const entry of table) {
    const key = keyOf(entry);
    if (!isRepoFullName(entry.fullName)) throw new Error('invalid repo name');
    if (!sent.has(key)) throw new Error('repo without its token');
    lines.push(`repo ${entry.level} ${entry.slot} ${entry.fullName}`);
  }
  return Buffer.from(`${lines.join('\n')}\nend\n`);
}

const REPORT_PREFIX = '__GHACCESS__ ';
const REPORT_MAX = 200;
const REPORT_RE = /^__GHACCESS__ gh=([01]) git=([01]) wrapper=(installed|foreign|none) path=([01]) login=([01]) include=(ok|moved|failed)$/;

// The box's report, or null for anything but one well-formed last report line.
export function parsePushReport(stdout) {
  if (typeof stdout !== 'string') return null;
  const line = stdout.split('\n').findLast((l) => l.startsWith(REPORT_PREFIX));
  if (line === undefined || line.length > REPORT_MAX) return null;
  const m = REPORT_RE.exec(line);
  if (!m) return null;
  return {
    gh: m[1] === '1',
    git: m[2] === '1',
    wrapper: m[3],
    pathLine: m[4] === '1',
    ownLogin: m[5] === '1',
    include: m[6],
  };
}
