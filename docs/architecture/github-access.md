# Repo-scoped GitHub access

Module reference for Tmuxifier, one entry per module. Part of [docs/architecture](README.md);
the always-loaded map and the load-bearing rules are in `CLAUDE.md` / `AGENTS.md`. A living doc:
a change to a module updates its entry here in the same commit.

### GitHub repo access

The operator connects one private GitHub App per GitHub account, gives each box a list of repos at
`read` or `write`, and Tmuxifier keeps short-lived installation tokens for exactly that list on the
box, where a git credential helper and a `gh` wrapper use them (operator guide
`docs/github-access.md`; design `docs/superpowers/specs/2026-12-30-github-repo-access-design.md`,
measured facts F1-F14 there and F15-F18 in `…-facts.md`). `index.js` always builds it: there is no
config knob, and no account connected means off. It hands the routes
`githubAccess = { accounts, repoStore, keeper }`. The keeper has no timer. It runs from:

- `onCycle`, after every status sweep: `keeper.sync(boxes, snapshot)`, with the boxes read from the
  store at that moment and not the sweep's own copy, so one removed or re-addressed since is not
  served as it was;
- `PUT /api/boxes/:id/repos`: `keeper.kick(box)`, not awaited;
- setup's `github-access` phase: `keeper.wants(boxId)`, then `keeper.pushForSetup(box)`;
- `removeBox`'s `onRemoved`: `repoStore.removeBox`, then `keeper.boxRemoved`, whose revokes the
  removal does not wait for;
- a disconnect: `onDisconnected` is `keeper.accountRemoved`, awaited while the key is still there.

The wiring is pinned by `test/githubRoutes.test.js`, the path from a sweep to a real `git` on a box
by `test/githubKeeper.integration.test.js`. The routes are in `server-routes.md` ("GitHub access"),
the web half in `web-client.md`, what is stored in `data-files.md`, the limits in `security.md`.

- `githubRules.js` — pure, the rules the rest shares. `LEVELS` (`read`, `write`), `MAX_ACCOUNTS` 5,
  `MAX_REPOS_PER_BOX` 50, `RENEW_AFTER_MS` 30 min. `APP_PERMISSIONS`: `contents`, `pull_requests`,
  `issues` at `write`; `actions`, `checks`, `statuses`, `metadata` at `read`; `TOKEN_PERMISSIONS.read`
  is the same seven at `read`, `.write` the app's set. Never `workflows`, `administration` or
  `secrets`. `isLogin` and `isRepoFullName` are the one definition of a safe name.
  `normalizeBoxRepos` refuses a bad list, never repairs it (each entry `{ repoId, accountId, level,
  fullName }`, a repo once; `sshRewrite` a boolean, `true` when left out). `tokenPlan(repos)`: per
  account one `read` token over all its repos and, when it has Write repos, one `write` token over
  those; slots `1..n` in order of first appearance. `isNarrowing(prev, next)`: a repo gone or lowered
  (by repo id only: the keeper adds "now another account's"). `buildManifest` (private, no webhook
  key) and `manifestAction(org)`. Test: `test/githubRules.test.js`.
- `githubApi.js` — the one place that talks to GitHub: `createGithubApi({ fetchFn, baseUrl, nowMs,
  timeoutMs })`, `https://api.github.com`, 10 s per request, TLS verified by Node with no pin and no
  `insecure`; `index.js` passes no base URL and none is read from config. `getApp`,
  `listInstallations`, `mintToken`, `listInstallationRepos`, `revokeToken` (`true` only for a 204;
  never throws), `convertManifest`. **`mintToken` only makes a narrowed token**, whoever calls:
  before any request it refuses `repositoryIds` that are not a non-empty list of positive integers
  (`invalid repository ids`) and `permissions` that are not a non-empty subset of `APP_PERMISSIONS`
  with no level above the app's own (`invalid token permissions`), since GitHub reads either one
  left out as "everything". An answer without `repository_selection: selected` and a list of repos
  is a `GithubError` (`GitHub did not limit the token to the repos asked for`), and that token is
  revoked. The one token for a whole installation is `listInstallationRepos`' own: `metadata: read`
  alone, never handed out, revoked at once, also when the listing fails. `signAppJwt` is RS256 with
  `node:crypto`, `iat` 60 s back and `exp` 9 min ahead. Lists follow at most 10 pages of 100
  (`truncated` when the last is full), so the repos after the first 1000 of an installation are not
  seen. `GithubError` has the HTTP `status` (0: no answer) and GitHub's own `message`, control
  characters removed and capped at 200; never a request, header or body. Of a manifest conversion
  the client secret and webhook secret are not taken. Test: `test/githubApi.test.js`, against
  `test/helpers/fakeGithub.js` (a real local HTTP server that verifies the JWT and narrows tokens as
  GitHub was measured to).
- `githubAccountStore.js` — `data/github-accounts.json`, the only place an app's private key is
  persisted. Sealed by `secretBox` and sealed in memory too; `get(id, { withSecret: true })` is the
  only way it leaves. `add` refuses a second app of one owner (`already connected`) and a sixth
  account (`account limit`); `setInstallation`; `remove`. Mutations on one chain, adopted only if
  they persist. A stored entry that breaks the rules, or whose key does not open (a changed cookie
  secret), is absent, logged once, and **left out of the next write**. The id is the owner's,
  `gh-<ownerId>` (`makeId(app)` is injectable), so an owner connected again, with the same app or a
  new one, is the account the boxes' lists already name, and they are served again. Test:
  `test/githubAccountStore.test.js`.
- `githubAccounts.js` — the connected accounts as the routes and the keeper use them. Only the
  installation on the app owner's own account counts (compared by numeric id, and not suspended);
  every other is a number, `ignoredInstallations`, a suspended one of the owner included. **Accounts
  fail alone**: `list()` and `repos()` put whatever goes wrong in one account's read in its row
  (`error`), GitHub's refusal or a fixed text (`not a private key`, `could not save the
  installation`, `the account could not be read`), and never reject for it. `visible(id)` is a map
  of repo id to name and throws `account not connected`, `app not installed` or that `error`, always
  a `GithubError`. The three share one read per account for 60 s (`invalidate()` clears it; a
  refused read is not kept). `credsFor(id)` is the only method that answers a key: `null` without an
  installation. `identityOf(id)` is `{ appId, installationId }`, `null` when `credsFor` is, and
  opens no key. Only an RSA private key is stored: `connectPasted` refuses anything else before any
  request, `finishManifest` before the account is saved. The stored app id is GitHub's own, not the
  digits typed. The manifest flow: `beginManifest({ org, origin, session })` → `{ action, manifest,
  state }`, the state `tmxgh-` and 48 hex characters, single use, one hour, bound to the session
  (its digest), at most 20 pending, in memory; `finishManifest({ code, state, session })` drops the
  state before the code is exchanged. `disconnect(id)` awaits `onDisconnected` first and keeps the
  account when that throws; a read still running then saves nothing any more. Test:
  `test/githubAccounts.test.js`.
- `githubBoxRepoStore.js` — `data/github-box-repos.json`, kept out of `boxes.json`, so neither the box
  export nor the device-readable `GET /api/boxes` sees it. Per box `{ repos, sshRewrite, cleanup }`.
  `cleanup` is the store's own flag, true exactly when the list is empty: the removal is not yet
  confirmed on the box, and it survives a restart. `cleaned(id)` drops such an entry and never one
  with repos; `removeBox(id)` drops any. Null-prototype map, one mutation chain, adopted only if it
  persists; a stored entry that breaks the rules is absent and logged. Test:
  `test/githubBoxRepoStore.test.js`.
- `githubBoxPush.js` — pure: the push's script, stdin and report. `buildPushScript({ helper,
  wrapper, rc })` is constants only (it travels in argv; at most 100000 bytes); `encodePushInput`
  writes lines (`ttl`, `rewrite`, `token <slot> <level> <token>`, `repo <level> <slot> <name>`,
  `end`) and is where a token's characters are held to RFC 6750's (at most 4096, F16); the script
  checks every line again before it writes anything. No `repo` line is the removal: tokens, table
  and expiry go, the include file is emptied, and the entry in `~/.gitconfig`, the helper and the
  wrapper stay, doing nothing. Every file of ours lands by rename, only when its bytes differ, in
  `~/.tmuxifier-auth/github/` (`0700`). **`~/.gitconfig` is written as git writes it**: links
  followed to the real file, git's own `<real file>.lock` taken exclusively, the original's mode,
  the content compared, then a rename; a hard link is not kept. Only lines ending in `#
  tmuxifier-github` are ever dropped, and our include is put back last when something was written
  after it (`gh auth login` does). A lock without a record of ours is somebody else's: it is never
  removed and makes the push report `include=failed`. The lock of a push of ours that was killed is
  known by the record `gitconfig-lock` in our folder, written just before the lock is made and
  removed after the rename. The exception that costs: after a kill between the record and the lock,
  or between the rename and the record's removal, a lock somebody else holds at the next push is
  taken for ours and removed. Two overlapping pushes to one home are not safe for that record: the
  keeper prevents them. `~/.local/bin`, when missing, is made `0755` whatever the script's own
  umask; a folder that exists keeps its mode. `rc: true` (setup only) adds the `#
  tmuxifier-local-bin` PATH line through `boxActions.js`'s `binPathBlock`, whose `sed -i` turns a
  symlinked rc file into a plain one. `parsePushReport` reads the last `__GHACCESS__` line of stdout
  through one anchored pattern into `{ gh, git, wrapper: installed|foreign|none, pathLine, ownLogin,
  include: ok|moved|failed }`, or `null`. `pathLine` says an rc file has the line, not that the
  wrapper comes first on `PATH`; `wrapper: 'none'` with `gh` true means it could not be written. A
  refusal is exit 1 and one word on stderr (`incomplete`, `invalid`, `unsupported`, `failed`).
  Tests: `test/githubBoxPush.test.js`, `test/githubBoxPush.integration.test.js` (over a real sshd
  and with real `git`).
- `assets/tmuxifier-git-credential.sh` — the credential helper, POSIX `sh` and the same under zsh.
  Answers `get` for https and `github.com` only, with `useHttpPath` on. The repo is the first two
  path segments (Git LFS asks for `<owner>/<name>.git/info/lfs`), compared without case. Listed: the
  token of exactly that line's slot and level. Not in the table, expired or no token: a line on
  stderr and `quit=true`, which keeps git from asking anybody else. The first of these names two
  reasons, because a listed repo whose account fails is not in the table either. No table: nothing.
  The request is only ever compared, and printed only when it is a plain `<owner>/<name>` (a name of
  `.` or `..` is none, here, in the wrapper and in the push script, as in `isRepoFullName`).
- `assets/tmuxifier-gh-wrapper.sh` — installed as `~/.local/bin/gh`; its second line, `#
  tmuxifier-gh-wrapper`, is how the push and the script itself recognise it. Its header has the
  order of decisions and the limits: read it before touching the file. In short: no table, a call
  that names a `*.ghe.com` host or `github.localhost`, gh's own login commands, or another host
  where a host or repo goes: the real `gh`, untouched, and a `GH_TOKEN` that is one of ours taken
  out. Otherwise the repo from `-R`/`--repo`, `GH_REPO`, a `gh api repos/…` path, the repo of `gh
  repo <command>`, a github.com URL, or the folder's `origin`; its token, or for an unlisted repo
  and for none the read token of the table's first line. The real `gh` runs with `GH_TOKEN` and
  `GH_HOST=github.com`; a bare `gh auth status` gets `--hostname github.com`, because `gh` would try
  the token on every host it has a login for. Exit 4 when the tokens have ended, 127 without a real
  `gh`. `gh`'s behaviour was measured on 2.46. The functions it shares with the helper are repeated
  word for word (pinned). Test for both: `test/githubBoxScripts.integration.test.js`, under sh and
  zsh.
- `sshControlPath.js` — `createControlPathResolver({ run, sshOpts, timeoutMs })` →
  `controlPathOf(box)`: which ssh connection a box is, as `ssh -G` resolves it. Kept until host,
  user, port or jump host changes; anything that gives no path is `null` and asked again. It repeats
  on purpose the private `controlPathOf` of `agentMailForward.js`, which is load-bearing for mail
  and was not reworked for a second user. Mail and GitHub access must agree on what one connection
  is: **change the two together.** Test: `test/sshControlPath.test.js`.
- `githubKeeper.js` — decides which tokens exist, for which repos, and on which box. Read its header
  before touching it. The parts:
  - **Due.** No push that succeeded since the server started, tokens 30 min old, a changed signature
    (connection fields, `sshRewrite`, the list with its names, each account's app and installation,
    read through `identityOf`: a sweep with nothing due opens no key), or the home's files last
    written for another box. The names in a box's table are the mint answer's, never the stored
    ones. `ttl` is the earliest expiry less 60 s, at most 3540.
  - **Revoking.** Before anything is minted: a narrowed or emptied list, a repo now another
    account's, a changed connection field, for an unreachable box too; it takes every live token
    this process made for the box. A **plain renewal revokes nothing**, because a long clone may
    still be using the token. A token is `doomed` from its mint until its push succeeds, so every
    failure path ends in a revoke. A box displaced from its connection loses its tokens as well. An
    unconfirmed revoke is asked again per token on the backoff schedule until the token ends.
    `boxRemoved` and `accountRemoved` ask once themselves and return; what stayed unconfirmed is
    kept in memory without its box or account (`orphans`), and every sweep asks again on the same
    schedule. `accountRemoved` waits for the running visits of the boxes that list the account or
    hold a token of it, and for no other's. Tokens live in memory only: after a restart one from
    before lives out its hour.
  - **Who is served.** The files belong to a connection. Of the boxes on one ControlPath the first
    in list order with repos is served, the others read `shared`; asked at the visit and again right
    before the push. Before the first sync the order is `listBoxes()`'s. An emptied box whose
    connection another box serves is marked `cleaned` without a push.
  - **One at a time.** One visit per box (`boxQueue`), one push per ControlPath (`pushQueue`), up to 4
    boxes at once in a sync, and a second sync while one runs is dropped. A push has 60 s; after a
    timeout no push goes to that connection for 120 s, since the script may still run there.
  - **Failures.** Accounts fail alone: the others' tokens are pushed, with a table that leaves the
    failing one's repos out (so its old token files go too), and the status names the first failing
    one in slot order with GitHub's words. An account failed and no other has a repo in the table:
    nothing is pushed. A 422 at a mint reads the account anew and asks once more. Backoff 30 s
    doubling to 30 min, for the box, and one log line per failure (`<box>: [<account>: ]<reason>`).
    No repo left and no account failed: the push is the removal, so **the box's own git and gh
    logins answer again although repos are listed**; it reads `failing`, `no repo has access`, with
    no backoff and no log line. `connection not resolved` has neither as well, and is asked again at
    every sweep. Of the box's output only `parsePushReport`'s value and the push's four refusal
    words, mapped to fixed texts, are used.
  - **`status(boxId)`** → `{ state, renewedAt, reason, account, notGranted, notConnected, report }`,
    `state` one of `off`, `fresh`, `stale`, `failing`, `shared`. `fresh` only while a token of the box
    works. `off` with a saved list: not visited since the start.
  - **Setup.** `wants(boxId)`: the list has a repo of a connected account, whose app may be
    suspended and GitHub down. `pushForSetup` ignores the backoff, the sweep and the running job, is
    the only push with the PATH line, and answers `{ target: 'github-access', ok, error? }`; not
    `ok` when any account failed, though the others' tokens were pushed. When every account fails
    nothing is pushed, the PATH line included, and no later sweep writes that line: the box needs
    setup again.

  Tests: `test/githubKeeper.test.js`, `test/githubKeeper.integration.test.js`.
