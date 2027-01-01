#!/bin/sh
# tmuxifier-gh-wrapper
#
# Tmuxifier's `gh` on a box: installed as ~/.local/bin/gh, it finds the real gh further along
# PATH, gives that one call the short-lived GitHub token of the repo it is about, and becomes it
# (design 2026-12-30-github-repo-access, 6.5). The line above is how Tmuxifier, and this script,
# recognise the wrapper: keep it the second line. POSIX sh, and the same under `zsh <path>`;
# tools: tr, date, git, readlink.
#
# It reads three kinds of file in $HOME/.tmuxifier-auth/github/, which Tmuxifier writes and
# renews. They are data, never code: read line by line, never sourced or evaluated.
#   repos                 one repo per line, `<level> <slot> <owner>/<name>`; level read or write,
#                         slot 1-5 (one GitHub account each). Any other line is skipped.
#   token-<slot>-<level>  the token, on the first line
#   expires               when the tokens end, epoch seconds
#
# This script sets GH_TOKEN; gh decides where it is sent. Measured on gh 2.46: to github.com, and as
# well to every <x>.ghe.com and to github.localhost; to no other host. Ours is for github.com only,
# so a call that is for another host is given to the real gh untouched. "Untouched" below means: the
# arguments and the environment as they came, except that a GH_TOKEN that is one of our own tokens
# (this gh was started by a gh of ours: an extension, an alias) is taken out, and with it a GH_HOST
# of github.com.
#
# The decisions, in this order:
#   1. No real gh on PATH: one line, exit 127.
#   2. No repos file (Tmuxifier gives this box no access): the real gh, untouched.
#   3. `.ghe.com` or `github.localhost`, in any case, anywhere in any argument, GH_REPO or GH_HOST:
#      untouched. It is a plain search, so that no way of writing an argument gets past it.
#   4. `auth` with login, logout, refresh, setup-git or switch (gh's own login, which a GH_TOKEN
#      would get in the way of), or git-credential (which would answer git with our token for
#      whatever host git names on stdin): untouched.
#   5. The repo of the call, the first of these that is there:
#        -R <repo>, -R<repo> (or -R=<repo>), --repo=<repo>, --repo <repo>, anywhere before a `--`;
#          of several, the FIRST one (gh itself acts on the last: name one repo per call)
#        $GH_REPO
#        for `gh api`, the first argument that begins repos/, /repos/ or
#          https://api.github.com/repos/. The placeholders {owner}/{repo} and :owner/:repo name no
#          repo: gh fills them from the folder's own
#        for `gh repo <subcommand>`, of the arguments after the subcommand, the first that is a repo
#          of the table, else the first that is a repo
#        for any other command, the first argument that is a whole https://github.com/<o>/<r>
#          URL, with or without more path
#        the origin of the current folder's repo
#   6. Another host than github.com where a host or a repo goes: untouched, whether or not the
#      tokens have ended. That is in GH_HOST, in --hostname under `api` and `auth` (under `auth`
#      also -h), in any -R/--repo, in GH_REPO when there is no -R, in an argument of 5's `gh repo`
#      rule (unless another one is a repo of the table), or in the origin when 5 comes down to it
#      (an origin with .ghe.com anywhere in it as well). A URL elsewhere, as in
#      `--body https://example.com/a/b`, says nothing about the host.
#   7. The tokens have ended: the not-renewed line, exit 4.
#   8. A repo in the table: that line's token, write or read by its level. Not in the table, or no
#      repo at all: the read token of the table's first line. No such token: as 7.
#   9. The real gh with GH_TOKEN set, for that one process, and GH_HOST=github.com with it: with no
#      GH_HOST, a gh logged in to one other host only takes that host for its default, and would
#      send the token there. `gh auth status` without a hostname gets `--hostname github.com` added,
#      because it tries GH_TOKEN on every host it has a login for.
#
# A repo may be written <o>/<r>, <host>/<o>/<r> (a host has a dot: feat/ui/x is no repo), as an
# https or ssh URL, or git@<host>:<o>/<r>, with or without .git, in any case. In a URL, what follows
# a # or ? is cut off and %2e, %2d and %5f are decoded, as gh does.
#
# The limits that remain:
#   - What gh takes from its own files is not seen here: an alias that names another host, or an
#     installed extension that came from an <x>.ghe.com (`gh extension upgrade`). An extension is a
#     program and is given our token like gh is.
#   - Nor is what an alias stands for. One for `auth status` is not that command to 9, so it gets no
#     `--hostname github.com`, and gh tries our token on every other host it has a login for.
#   - A nested gh is known by a token that is in our files now. One started before a renewal still
#     holds the token of before it, and passes it on as a caller's own.
#   - The value of a flag cannot be told from an argument in general, and this does not try. So
#     `--body` with a text that contains .ghe.com runs gh without our token; so does, after `gh
#     repo`, a flag whose value is the URL of a page on another host, when no repo of the table is
#     named beside it; and a value that looks like a repo (`gh repo view -b feature/x`), or is a
#     whole github.com URL (`--body https://github.com/<o>/<r>/issues/1`), is taken for the call's
#     repo when none is named before it in the order of 5.
#   - -R inside a cluster of short flags (-wR <repo>) is seen by 3 only.
#
# Rules to keep:
#   - A token is that of exactly one table line's slot and level. One that is missing or empty is
#     a refusal, never a reason to try another.
#   - Arguments, GH_REPO and the origin are only ever compared: never evaluated, never printed.
#   - The token is in one variable of this shell and in the environment of the one exec: not on a
#     command line, not in a file, not on stderr. Variables carry the prefix tmx_: assigning to a
#     name the caller had exported would change what gh is given, and hand the token to every
#     process started here; and zsh gives some plain names (path) a meaning of their own.
#   - It must never run itself. A PATH entry is skipped when it is the wrapper's own folder, by
#     real path, and so is any gh whose second line is the one above. An empty or relative PATH
#     entry is skipped as well: the token must not go to a program in whatever folder, or cloned
#     repo, the call was made from.
#   - Characters are spelled out, not given as ranges: what a-z covers depends on the locale.
#   - tmuxifier-git-credential.sh reads the same files by the same rules; the functions they share
#     are repeated there word for word, because each script is installed alone.

tmx_dir="$HOME/.tmuxifier-auth/github"

# --- shared with tmuxifier-git-credential.sh ---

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

# The real path of the folder $1, or nothing.
tmx_real_dir() { cd -P "$1" 2>/dev/null && pwd -P; }

# The folder this script really is in, following symlinks to it (no GNU-only `readlink -f`).
tmx_own_dir() {
  tmx_self="$1"
  tmx_hops=0
  while [ -L "$tmx_self" ] && [ "$tmx_hops" -lt 40 ]; do
    tmx_to="$(readlink "$tmx_self" 2>/dev/null)"
    case "$tmx_to" in
      '') break ;;
      /*) tmx_self="$tmx_to" ;;
      *) tmx_self="${tmx_self%/*}/$tmx_to" ;;
    esac
    tmx_hops=$((tmx_hops + 1))
  done
  tmx_real_dir "${tmx_self%/*}/"
}

# Is the program $1 a copy of this wrapper? One that may be run but not read is not: the installed
# wrapper is always readable by its owner.
tmx_is_wrapper() {
  tmx_readable "$1" || return 1
  tmx_second=''
  { IFS= read -r tmx_second; IFS= read -r tmx_second; } < "$1"
  [ "$tmx_second" = '# tmuxifier-gh-wrapper' ]
}

# Prints the first gh on PATH that is not this wrapper. $1: the wrapper's own real folder.
tmx_find_gh() {
  tmx_left="$PATH:"
  while [ -n "$tmx_left" ]; do
    tmx_entry="${tmx_left%%:*}"
    tmx_left="${tmx_left#*:}"
    case "$tmx_entry" in /*) ;; *) continue ;; esac
    [ -f "$tmx_entry/gh" ] && [ -x "$tmx_entry/gh" ] || continue
    [ "$(tmx_real_dir "$tmx_entry")" != "$1" ] || continue
    tmx_is_wrapper "$tmx_entry/gh" && continue
    printf '%s' "$tmx_entry/gh"
    return 0
  done
  return 1
}

# What the repo value $1 names: "<owner>/<name>" in lower case when it is on github.com,
# "other <host>" when it is on another host, nothing when it is no repo.
tmx_repo_of() {
  tmx_v="$(tmx_lower "$1")"
  tmx_v="${tmx_v%/}"
  case "$tmx_v" in
    *://*)
      case "${tmx_v%%://*}" in ''|*[!abcdefghijklmnopqrstuvwxyz0123456789+.-]*) return 0 ;; esac
      # The host ends at the first / ? or #, and is what follows the last @ before that: read any
      # other way, https://example.com?@github.com/ would pass for github.com.
      tmx_v="${tmx_v#*://}"
      tmx_h="${tmx_v%%[/?#]*}"
      tmx_v="${tmx_v#"$tmx_h"}"
      tmx_v="${tmx_v#/}"
      tmx_v="${tmx_v%%[?#]*}"
      while :; do
        case "$tmx_v" in
          *%2e*) tmx_v="${tmx_v%%%2e*}.${tmx_v#*%2e}" ;;
          *%2d*) tmx_v="${tmx_v%%%2d*}-${tmx_v#*%2d}" ;;
          *%5f*) tmx_v="${tmx_v%%%5f*}_${tmx_v#*%5f}" ;;
          *) break ;;
        esac
      done
      tmx_h="${tmx_h##*@}"
      tmx_h="${tmx_h%%:*}"
      ;;
    git@*:*)
      tmx_v="${tmx_v#git@}"
      tmx_h="${tmx_v%%:*}"
      tmx_v="${tmx_v#*:}"
      ;;
    */*/*)
      tmx_h="${tmx_v%%/*}"
      case "$tmx_h" in *.*) ;; *) return 0 ;; esac
      tmx_v="${tmx_v#*/}"
      ;;
    *) tmx_h=github.com ;;
  esac
  case "$tmx_h" in
    github.com) ;;
    '') return 0 ;;
    *) printf 'other %s' "$tmx_h"; return 0 ;;
  esac
  tmx_v="$(tmx_two "$tmx_v")"
  if tmx_is_repo "$tmx_v"; then printf '%s' "$tmx_v"; fi
}

# The same for a remote's URL, which may also be [<user>@]<host>:<path>, or a folder (no repo).
tmx_repo_of_remote() {
  case "$1" in
    *://*) tmx_repo_of "$1" ;;
    *:*)
      tmx_h="${1%%:*}"
      case "$tmx_h" in */*) return 0 ;; esac
      tmx_repo_of "git@${tmx_h##*@}:${1#*:}"
      ;;
  esac
}

# $1 is a repo the call names for certain (-R, GH_REPO). The first one is the call's repo; any one
# on another host makes the call another host's.
tmx_note_repo() {
  [ -n "$1" ] || return 0
  tmx_r="$(tmx_repo_of "$1")"
  case "$tmx_r" in 'other '*) tmx_elsewhere=yes ;; esac
  if [ "$tmx_named" = no ]; then tmx_named=yes; tmx_repo="$tmx_r"; fi
}

# $1 is the value of --hostname, or of -h under `auth`. An empty one is none, to gh as well.
tmx_note_host() {
  tmx_hostflag=no
  [ -n "$1" ] || return 0
  tmx_hostflag=yes
  [ "$(tmx_lower "$1")" = github.com ] || tmx_otherhost=yes
}

# $1 is an argument that is no flag, and may name a repo (tmx_word1 and tmx_words are set).
tmx_note_word() {
  case "$tmx_word1" in
    api) return 0 ;;
    repo)
      [ "$tmx_words" -gt 2 ] && [ "$tmx_listed" = no ] || return 0
      case "$1" in
        *://*/?*/?*) ;;
        *://*) return 0 ;;
        *[!ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._:/@~-]*) return 0 ;;
        */*) ;;
        *) return 0 ;;
      esac
      ;;
    *)
      [ -z "$tmx_word" ] || return 0
      case "$1" in
        *[[:space:]]*) return 0 ;;
        [Hh][Tt][Tt][Pp]://*/?*/?*|[Hh][Tt][Tt][Pp][Ss]://*/?*/?*) ;;
        *) return 0 ;;
      esac
      ;;
  esac
  tmx_r="$(tmx_repo_of "$1")"
  case "$tmx_r" in
    ''|'other '*.github.com) ;; # api., gist.: GitHub itself, and no repo
    'other '*) [ "$tmx_word1" != repo ] || tmx_otherword=yes ;;
    *)
      if [ "$tmx_word1" = repo ] && [ -n "$(tmx_lookup "$tmx_r")" ]; then
        tmx_listed=yes
        tmx_word="$tmx_r"
      fi
      [ -n "$tmx_word" ] || tmx_word="$tmx_r"
      ;;
  esac
}

# Does $1 hold the name of a host, other than github.com, that gh gives GH_TOKEN to?
tmx_names_tenant() {
  case "$1" in
    *.[Gg][Hh][Ee].[Cc][Oo][Mm]*|*[Gg][Ii][Tt][Hh][Uu][Bb].[Ll][Oo][Cc][Aa][Ll][Hh][Oo][Ss][Tt]*) return 0 ;;
  esac
  return 1
}

# Becomes the real gh, untouched: without our token, also when the caller had it from us.
tmx_untouched() {
  if [ -n "${GH_TOKEN:-}" ]; then
    for tmx_s in 1 2 3 4 5; do
      for tmx_l in read write; do
        if tmx_read_token "$tmx_l $tmx_s" && [ "$tmx_token" = "$GH_TOKEN" ]; then
          unset GH_TOKEN
          if [ "$(tmx_lower "${GH_HOST:-}")" = github.com ]; then unset GH_HOST; fi
          break 2
        fi
      done
    done
  fi
  exec "$tmx_gh" "$@"
}

case "$0" in
  /*) tmx_own="$(tmx_own_dir "$0")" ;;
  *) tmx_own="$(tmx_own_dir "./$0")" ;;
esac
if ! tmx_gh="$(tmx_find_gh "$tmx_own")"; then
  printf 'tmuxifier: gh is not installed\n' >&2
  exit 127
fi

[ -e "$tmx_dir/repos" ] || [ -L "$tmx_dir/repos" ] || tmx_untouched "$@"

for tmx_arg in "$@" "${GH_REPO:-}" "${GH_HOST:-}"; do
  if tmx_names_tenant "$tmx_arg"; then tmx_untouched "$@"; fi
done

# One pass over the arguments: the repo and host flags, the first two words that are no flag, the
# first repos/ path after `api`, and a repo named by a word.
tmx_elsewhere=no tmx_named=no tmx_repo=''
tmx_hostflag=no tmx_otherhost=no tmx_otherword=no tmx_listed=no
tmx_api='' tmx_word='' tmx_word1='' tmx_word2='' tmx_words=0
tmx_next='' tmx_flags=yes
case "$(tmx_lower "${GH_HOST:-}")" in ''|github.com) ;; *) tmx_elsewhere=yes ;; esac
for tmx_arg in "$@"; do
  case "$tmx_next" in
    repo) tmx_next=''; tmx_note_repo "$tmx_arg"; continue ;;
    host) tmx_next=''; tmx_note_host "$tmx_arg"; continue ;;
  esac
  if [ "$tmx_flags" = yes ]; then
    case "$tmx_arg" in
      --) tmx_flags=no; continue ;;
      -R|--repo) tmx_next=repo; continue ;;
      --repo=*) tmx_note_repo "${tmx_arg#--repo=}"; continue ;;
      -R*) tmx_arg="${tmx_arg#-R}"; tmx_note_repo "${tmx_arg#=}"; continue ;;
      --hostname) tmx_next=host; continue ;;
      --hostname=*) tmx_note_host "${tmx_arg#--hostname=}"; continue ;;
      -*h*)
        # Under `gh auth`, -h is short for --hostname, alone or after flags that take no value (-th).
        if [ "$tmx_word1" = auth ] && [ "${tmx_arg#--}" = "$tmx_arg" ]; then
          tmx_arg="${tmx_arg#-}"
          while :; do case "$tmx_arg" in [atw]*) tmx_arg="${tmx_arg#?}" ;; *) break ;; esac; done
          case "$tmx_arg" in
            h) tmx_next=host ;;
            h*) tmx_arg="${tmx_arg#h}"; tmx_note_host "${tmx_arg#=}" ;;
          esac
        fi
        continue
        ;;
      -*) continue ;;
    esac
  fi
  tmx_words=$((tmx_words + 1))
  case "$tmx_words" in
    1) tmx_word1="$tmx_arg"; continue ;;
    2) tmx_word2="$tmx_arg" ;;
  esac
  if [ "$tmx_word1" = api ] && [ -z "$tmx_api" ]; then
    case "$tmx_arg" in
      repos/*|/repos/*) tmx_api="$tmx_arg" ;;
      *://*)
        tmx_l="$(tmx_lower "$tmx_arg")"
        case "$tmx_l" in https://api.github.com/repos/*) tmx_api="${tmx_l#https://api.github.com/}" ;; esac
        ;;
    esac
  fi
  tmx_note_word "$tmx_arg"
done

if [ "$tmx_word1" = auth ]; then
  case "$tmx_word2" in
    login|logout|refresh|setup-git|switch|git-credential) tmx_untouched "$@" ;;
  esac
fi

case "$tmx_word1" in
  api|auth) [ "$tmx_otherhost" = no ] || tmx_elsewhere=yes ;;
  repo) [ "$tmx_otherword" = no ] || [ "$tmx_listed" = yes ] || tmx_elsewhere=yes ;;
esac

# The api path's <owner>/<name>: the two segments after repos/, without a query.
if [ -n "$tmx_api" ]; then
  tmx_api="${tmx_api#/}"
  tmx_api="${tmx_api#repos/}"
  tmx_api="${tmx_api%%[?#]*}/"
  tmx_owner="${tmx_api%%/*}"
  tmx_api="${tmx_api#*/}"
  tmx_api="$tmx_owner/${tmx_api%%/*}"
  case "$tmx_api" in '{owner}/{repo}'|:owner/:repo) tmx_api='' ;; esac
fi

[ "$tmx_named" = yes ] || tmx_note_repo "${GH_REPO:-}"
if [ "$tmx_named" = no ]; then
  if [ -n "$tmx_api" ]; then tmx_repo="$(tmx_repo_of "$tmx_api")"
  elif [ -n "$tmx_word" ]; then tmx_repo="$tmx_word"
  else
    tmx_origin="$(git -C . config --get remote.origin.url 2>/dev/null)"
    if tmx_names_tenant "$tmx_origin"; then tmx_elsewhere=yes; fi
    tmx_repo="$(tmx_repo_of_remote "$tmx_origin")"
    case "$tmx_repo" in 'other '*) tmx_elsewhere=yes ;; esac
  fi
fi

[ "$tmx_elsewhere" = no ] || tmx_untouched "$@"

if ! tmx_fresh; then
  tmx_say_not_renewed
  exit 4
fi

tmx_found=''
[ -z "$tmx_repo" ] || tmx_found="$(tmx_lookup "$tmx_repo")"
if [ -z "$tmx_found" ]; then
  # The table's first line, "<level> <slot> <name>", gives the slot.
  tmx_first="$(tmx_table)"
  tmx_first="${tmx_first#* }"
  tmx_found="read ${tmx_first%% *}"
fi

if ! tmx_read_token "$tmx_found"; then
  tmx_say_not_renewed
  exit 4
fi

if [ "$tmx_word1 $tmx_word2 $tmx_hostflag" = 'auth status no' ]; then
  set -- "$@" --hostname github.com
fi

GH_HOST=github.com GH_TOKEN="$tmx_token" exec "$tmx_gh" "$@"
