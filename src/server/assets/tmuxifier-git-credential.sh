#!/bin/sh
# tmuxifier-git-credential
#
# Tmuxifier's git credential helper on a box: answers git's question for https://github.com with
# the short-lived token of the repo asked for, when that repo is on the box's list, and with a
# refusal otherwise (design 2026-12-30-github-repo-access, 6.5). Git runs it as `<path> get`, with
# useHttpPath on, so the question names the repo. POSIX sh, and the same under `zsh <path>`;
# tools: tr, date, cat.
#
# It reads three kinds of file in $HOME/.tmuxifier-auth/github/, which Tmuxifier writes and
# renews. They are data, never code: read line by line, never sourced or evaluated.
#   repos                 one repo per line, `<level> <slot> <owner>/<name>`; level read or write,
#                         slot 1-5 (one GitHub account each). Any other line is skipped.
#   token-<slot>-<level>  the token, on the first line
#   expires               when the tokens end, epoch seconds
#
#   get    for protocol https and host github.com. The repo is the first two segments of git's
#          path, `.git` taken off the second; the rest is ignored, because Git LFS asks for
#          <owner>/<name>.git/info/lfs. The first of these that applies:
#            no repos file             nothing: Tmuxifier gives this box no access, git goes on
#            repo not in the table     quit=true, and the reason on stderr
#            expired, or no token      quit=true, and the not-renewed line on stderr
#            otherwise                 username=x-access-token and the token as password
#          Any other host or protocol: nothing.
#   store, erase: stdin is read and dropped. Any other operation: nothing. Always exit 0.
#
# Rules to keep:
#   - A token is given for a repo of the table only, and it is the token of exactly that line's
#     slot and level. One that is missing or empty is a refusal, never a reason to try another.
#     A repo not in the table is refused before the tokens are looked at at all.
#   - `quit=true` is what stops git from asking the next helper or the operator's terminal.
#   - What git sends can come from a crafted URL. It is only ever compared. It is printed only
#     when it is a plain <owner>/<name>, so no terminal escape reaches the screen; anything else
#     is called `that repo`.
#   - The token leaves through the shell's own printf, on stdout, and nowhere else: not on a
#     command line, not in a file, not on stderr. Variables carry the prefix tmx_: assigning to a
#     name the caller had exported would hand the value to every process started here, and zsh
#     gives some plain names (path) a meaning of their own.
#   - Characters are spelled out, not given as ranges: what a-z covers depends on the locale.
#   - tmuxifier-gh-wrapper.sh reads the same files by the same rules; the functions they share
#     are repeated there word for word, because each script is installed alone.

tmx_dir="$HOME/.tmuxifier-auth/github"

# --- shared with tmuxifier-gh-wrapper.sh ---

tmx_lower() { printf '%s' "$1" | LC_ALL=C tr '[:upper:]' '[:lower:]'; }

# Is $1 exactly <owner>/<name>, in the characters GitHub allows, and no path (a name is not . or ..)?
tmx_is_repo() {
  case "$1" in
    */*/*) return 1 ;;
    ?*/?*) ;;
    *) return 1 ;;
  esac
  case "${1%%/*}" in
    *[!ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-]*) return 1 ;;
  esac
  case "${1#*/}" in
    .|..) return 1 ;;
    *[!ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-]*) return 1 ;;
  esac
  return 0
}

# The first two segments of the path $1, the second without a trailing ".git"; nothing when there
# is no second. What follows is dropped (Git LFS asks for <owner>/<name>.git/info/lfs).
tmx_two() {
  case "$1" in */*) ;; *) return 0 ;; esac
  tmx_t="${1#*/}"
  tmx_t="${tmx_t%%/*}"
  printf '%s/%s' "${1%%/*}" "${tmx_t%.git}"
}

# Can $1 be read as a file? Asked first, so that no shell complains on stderr (zsh does so even
# with stderr redirected ahead of the open).
tmx_readable() { [ -f "$1" ] && [ -r "$1" ]; }

# The usable lines of the table.
tmx_table() {
  tmx_readable "$tmx_dir/repos" || return 0
  while IFS=' ' read -r tmx_level tmx_slot tmx_name tmx_rest || [ -n "$tmx_level" ]; do
    case "$tmx_level" in read|write) ;; *) continue ;; esac
    case "$tmx_slot" in 1|2|3|4|5) ;; *) continue ;; esac
    [ -z "$tmx_rest" ] || continue
    tmx_is_repo "$tmx_name" || continue
    printf '%s %s %s\n' "$tmx_level" "$tmx_slot" "$tmx_name"
  done < "$tmx_dir/repos"
}

# "<level> <slot>" of the repo $1 (as tmx_is_repo accepts it), or nothing. It reads to the end
# rather than stopping at the hit, so the writer never meets a closed pipe.
tmx_lookup() {
  tmx_want="$(tmx_lower "$1")"
  tmx_table | LC_ALL=C tr '[:upper:]' '[:lower:]' | {
    tmx_hit=''
    while IFS=' ' read -r tmx_level tmx_slot tmx_name; do
      if [ -z "$tmx_hit" ] && [ "$tmx_name" = "$tmx_want" ]; then tmx_hit="$tmx_level $tmx_slot"; fi
    done
    printf '%s' "$tmx_hit"
  }
}

# Are the tokens still good? Anything but a plain number of at most 12 digits is no.
tmx_fresh() {
  tmx_readable "$tmx_dir/expires" || return 1
  tmx_until=''
  IFS= read -r tmx_until < "$tmx_dir/expires"
  tmx_now="$(date +%s)"
  for tmx_n in "$tmx_until" "$tmx_now"; do
    case "$tmx_n" in ''|*[!0123456789]*|?????????????*) return 1 ;; esac
  done
  [ "$tmx_now" -lt "$tmx_until" ]
}

# Puts the token of "<level> <slot>" into tmx_token; fails when there is none.
tmx_read_token() {
  tmx_token=''
  tmx_file="$tmx_dir/token-${1#* }-${1% *}"
  tmx_readable "$tmx_file" || return 1
  IFS= read -r tmx_token < "$tmx_file"
  [ -n "$tmx_token" ]
}

tmx_say_not_renewed() {
  printf '%s\n' "tmuxifier: this box's GitHub access was not renewed; check the box in Tmuxifier" >&2
}

# --- end of the shared part ---

case "${1:-}" in
  get) ;;
  store|erase) cat >/dev/null; exit 0 ;;
  *) exit 0 ;;
esac

tmx_protocol='' tmx_host='' tmx_path=''
while IFS= read -r tmx_line || [ -n "$tmx_line" ]; do
  case "$tmx_line" in
    '') break ;;
    protocol=*) tmx_protocol="${tmx_line#protocol=}" ;;
    host=*) tmx_host="${tmx_line#host=}" ;;
    path=*) tmx_path="${tmx_line#path=}" ;;
  esac
done

[ "$tmx_protocol" = https ] || exit 0
[ "$(tmx_lower "$tmx_host")" = github.com ] || exit 0
[ -e "$tmx_dir/repos" ] || [ -L "$tmx_dir/repos" ] || exit 0

tmx_repo="$(tmx_two "$tmx_path")"
tmx_found=''
if tmx_is_repo "$tmx_repo"; then
  tmx_found="$(tmx_lookup "$tmx_repo")"
else
  tmx_repo='that repo'
fi

if [ -z "$tmx_found" ]; then
  # Both reasons: a repo of an account that fails is on the box's list, and not in this table.
  printf "tmuxifier: no access to %s from this box (not on its repo list, or its GitHub account is failing): see the box's Repos in Tmuxifier\n" "$tmx_repo" >&2
  printf 'quit=true\n'
  exit 0
fi

if ! tmx_fresh || ! tmx_read_token "$tmx_found"; then
  tmx_say_not_renewed
  printf 'quit=true\n'
  exit 0
fi

printf 'username=x-access-token\npassword=%s\n' "$tmx_token"
exit 0
