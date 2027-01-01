# Repos on a box and repo-scoped GitHub access: design

Date: 2026-12-30. Status: awaiting the operator's approval. Nothing is built.

## 1. Intent and why

Today the operator runs `gh auth login` on every box, and every box then holds a credential for
the operator's whole GitHub account. An agent on any box can read and write every repo the
operator can.

The operator wants to say, in Tmuxifier, which repos a box works on, and have Tmuxifier give
that box access to those repos and no others. The repo list is also the "concrete link between
a box and its repos" that a later repo view (branch, diff, status, open PRs) will read.

This document covers the repo list and the access. The repo view is a second project (section
12) and gets its own design.

## 2. Goals, non-goals, anti-goals

**Goals**

- The operator connects each GitHub account whose repos boxes need (their personal account, an
  organization they administer) to Tmuxifier once, through a private GitHub App of that
  account. Up to five accounts.
- Each box has a list of repos, each at one of two levels, Read or Write, picked from the repos
  the connected accounts' apps can see. A box may mix repos of several accounts. Nothing is
  typed.
- A box with repos holds short-lived GitHub tokens limited to exactly its list, kept fresh by
  Tmuxifier. Plain `git` and `gh` on the box use them with no login.
- Changing a box's list changes what the box can reach, at once where possible and within one
  hour at worst.
- It works whether or not agent messaging is on for the box, or at all.
- The operator can see, per box, whether its access is fresh, stale or failing, and why.

**Non-goals**

- The repo view. Section 12.
- Scoping below a box. Every agent and process of the box's user shares the box's repos.
- Limiting a Write token to branches. GitHub tokens cannot be; branch protection is the
  operator's tool and is documented (section 9).
- Cloning repos for the operator, GitHub Enterprise Server, GitLab or any other forge.
- The Host Shell. It is the Tmuxifier host, which holds the app's key anyway.
- Removing a box's own GitHub logins. Tmuxifier reports them and the guide says how to remove
  them.
- Webhooks, and the `workflows` permission.

**Anti-goals** (a failure even if it works)

- A box receiving, through Tmuxifier, access to a repo not on its list, or more than the level
  set for it.
- The app's key or any token reaching the browser, a log, a device token route or the MCP
  server.
- A narrowed list leaving the box with a still-valid broader token that Tmuxifier could have
  revoked.
- Rewriting the operator's git or gh configuration beyond tagged, removable entries.
- A setup job failing, or a box being reported down, because GitHub is unreachable.

## 3. Constraints

- **Stored secret.** An app's private key is the first GitHub secret Tmuxifier holds, one per
  connected account. Each is sealed at rest like the Proxmox token (AES-256-GCM, file `0o600`,
  under `data/`), never returned to the browser, and shown only as "connected".
- **Self-contained.** New state lives under `data/`; no config knob is needed to turn the
  feature on (no app connected means off).
- **Box output is untrusted.** Whatever the push script prints goes through an allowlisting
  parser with caps.
- **Secrets travel on stdin.** Tokens go to a box on ssh stdin, as in `aiAuthSeed.js`; the
  script text in argv is built from constants only.
- **Closed allowlists.** A repo is chosen from the list GitHub returns for a connected app and is
  stored by GitHub's numeric repository id. A level is one of two words. Names that reach a
  file on the box come from GitHub's answer and are checked against a strict pattern first.
- **Browser sessions only.** Every new route is absent from `DEVICE_ALLOWED_ROUTES` and from
  the MCP server's `ROUTES`.
- **Best-effort phases.** Anything this adds to setup records its result and never fails the
  job.
- **The sandboxed unit.** The server makes outbound HTTPS calls to `api.github.com`; the unit
  already allows that (`AF_INET`/`AF_INET6`). Box-side work runs over the existing ssh path.
- **Public repo.** Committed files use placeholders (`you/billing-api`), never real names.

## 4. Approaches

### 4.1 How access is scoped (decided by the operator)

| | GitHub App tokens | Deploy keys | Fine-grained token per box |
|---|---|---|---|
| Set up by | Tmuxifier, automatically | Tmuxifier registers one key per repo | The operator, by hand in GitHub |
| Scope | Exactly the listed repos, chosen permissions | One repo per key | Selected repos |
| `gh` and PRs from the box | Yes | No, git only | Yes |
| Lifetime on the box | 1 hour | No expiry | Long-lived |
| If Tmuxifier is down | Access lapses within the hour | Keeps working | Keeps working |

**Chosen: GitHub App tokens.** It is the only one Tmuxifier can provision and change without
the operator going back to GitHub for each edit, and the only one whose tokens expire by
themselves. Its costs are accepted: Tmuxifier becomes a dependency for pushing, it holds a
GitHub secret, and API actions are attributed to the app.

### 4.2 `gh` on the box, or GitHub through Tmuxifier (operator accepted the recommendation)

Considered: no API token on the box, with PRs done by an MCP server or `tmx` commands that
Tmuxifier answers. Rejected for now: agents push with `git`, so a token with write access to
the repo's contents must be on the box in any case, and that is the powerful one. Moving PRs
server-side would remove only the weaker permission while rebuilding `gh` piece by piece. It
stays the fallback and a possible later phase (a push gateway that checks branches is the
version that would add real control).

### 4.3 How tokens reach the box (my call)

- **A. Tmuxifier keeps them fresh (chosen).** After a status sweep, Tmuxifier mints tokens for
  each box that is due and writes them to the box over ssh. Git and `gh` read them from files.
- **B. The box asks on demand.** A credential helper asks Tmuxifier over a per-box unix socket
  forwarded through the ssh connection, as agent mail does.

A is chosen because the operator ruled out tying this to messaging, and B would mean either
running mail's listener for boxes with mail off or running a second copy of the forward, whose
lifecycle is the most delicate code in the server. A also survives a Tmuxifier restart (tokens
already on a box stay usable), needs no `curl` on the box, and takes no ssh session slot. What A
gives up: there is no record of each use, only of each issue, and an idle box holds a live
token (at most one hour old) instead of none. Against an attacker running as the box's user
the two are equal: such an attacker could ask the socket as easily as read the file.

### 4.4 One account or several (decided after the operator's answer, my call on the how)

The operator's repos are spread over a personal account and an organization of their own. A
private app can be installed only on the account that owns it, so reaching both needs one of:

- **A. One private app per account (chosen).** Each connected account is its own app, key and
  installation. Nobody else can install a private app, so every installation Tmuxifier sees is
  the operator's. The cost is one "connect" per account and one stored key per account.
- **B. One public app, installed on each account.** One key, but anyone who learns the app's
  address can install it on their own account, and Tmuxifier would then have to keep a list of
  the installations the operator accepted and ignore the rest.
- **C. One account only, more later.** Simplest, and it leaves the organization's repos on the
  old whole-account login, which is the thing this project removes.

A is chosen: it has no stranger case to defend against, and the box-side cost over C is one
more column in the box's repo table (which account's token covers a repo).

## 5. Facts measured on 2026-12-30

Throwaway test with a private app, `gh` 2.46.0 and git 2.53.0, against a private test repo.

- F1. `gh` works with an installation token in `GH_TOKEN`: `repo view`, `pr create`, `pr list`,
  `pr view`, `pr checks`, `pr merge`, `run list`. `GH_TOKEN` wins over a stored login.
- F2. Git over HTTPS works through a credential helper that answers
  `username=x-access-token` and the token. With `credential.https://github.com.useHttpPath=true`
  git gives the helper `path=<owner>/<repo>.git`.
- F3. Narrowing at mint time works: a token minted for one repo with read permissions fetched
  and listed PRs; its push was refused (`Write access to repository not granted`), and so was a
  PR comment.
- F4. A repo outside the app's installation cannot be named at mint time (422) and reads as
  404 with any token of the app.
- F5. A push that touches `.github/workflows` is rejected without the `workflows` permission.
- F6. A Write token pushes to the default branch and merges its own PR. Repo settings,
  secrets, deploy keys and branch protection are refused.
- F7. A PR opened with a token has the app as author (`app/<slug>`, shown as `<slug>[bot]`).
  Commits keep the git author from the box's git config, unverified.
- F8. A revoked token fails at once: git prints `Invalid username or token`, `gh` prints
  `HTTP 401: Bad credentials`. A token can revoke itself (`DELETE /installation/token`).
- F9. A `gh` wrapper earlier on `PATH` that sets `GH_TOKEN` for each call works in a shell
  whose own environment holds a dead token.
- F10. Tokens are long (383 characters, prefix `ghs_`). Nothing may assume 40.
- F11. GitHub refuses branch protection on a private repo of a free account. Public repos can
  be protected on any plan.
- F12. A `gh` OAuth login can neither list an app's installations nor add a repo to one: the
  operator chooses the app's repos in GitHub.
- F13. `gh auth login` followed by `gh auth setup-git` writes, for `https://github.com` and for
  `https://gist.github.com`, an empty `helper` entry and then
  `helper = !/usr/bin/gh auth git-credential`. A helper configured before that block is never
  asked. After `gh auth logout` both lines are still there, and git then fails with
  `could not read Username`.
- F14. A helper configured after that block, behind an empty `helper` entry of its own, is the
  one git asks.

**Not yet measured**, and the plan's first tasks:

- U1. The manifest flow (section 6.1): whether a manifest with no webhook is accepted, and the
  exact fields the conversion returns.
- U2. With two repos in the installation, a token minted for one is refused on the other.
  The docs say so; the test had one repo.
- U3. The manifest flow started under an organization
  (`https://github.com/organizations/<org>/settings/apps/new`) by an owner of it, and that the
  app's name can be changed on GitHub's confirmation page when the proposed one is taken (app
  names are unique across GitHub).

## 6. The design

### 6.1 Connecting accounts (Settings, new GitHub tab)

The tab lists the connected accounts, at most five, and has one "Connect an account" action.
A connected account is one private GitHub App owned by that account, and its one installation
on that same account. Two ways in, both ending with the same stored record (the app's id and
slug, its sealed key, the owner's login and numeric id, the installation id once it exists):

1. **Create it from Tmuxifier.** The operator picks "my own account" or types an
   organization's name (checked against GitHub's login pattern before it is put into the
   form's address). The button submits GitHub's app manifest form from the browser: a private
   app, no webhook, the permissions of section 6.3, a proposed name, and a redirect back to
   Tmuxifier's own page. GitHub returns a one-time code to that page, the page posts it to the
   server with the state value the server issued for this browser session (single use, one
   hour), and the server exchanges the code for the app's id and private key. Of the answer
   only the app id, slug, owner and key are kept; the client secret and webhook secret are
   discarded. The redirect lands on a page of the app, which then calls the server
   same-origin, so the exchange is an authenticated browser-session request. The form posts to
   GitHub, which the server's Content-Security-Policy forbids today (`form-action 'self'`):
   exactly `https://github.com` is added to `form-action`, and `security.md` records it.
2. **Paste it.** App id and private key, for an operator who made the app by hand or whose
   GitHub cannot reach back (the guide gives the settings to choose).

After either, the tab tells the operator to install the app on that account and choose its
repos in GitHub, and shows what it finds per account: the app's name, the owner, the repo
count, and any error from GitHub in GitHub's own words.

- **Only the owner's installation counts.** Tmuxifier uses the installation whose account is
  the app's own owner (compared by numeric id) and no other. A pasted app that is public and
  installed elsewhere shows those installations as ignored and never offers their repos.
- An account already connected (same owner id) is refused, not replaced.
- "Disconnect" on an account revokes every token of it that Tmuxifier still remembers, then
  deletes its key. Box entries of that account are kept and read "account not connected".

The outer limit is GitHub's: Tmuxifier can never give a box a repo that no connected app is
installed on. The tab says so.

### 6.2 Repos on a box (Edit Box, Agents tab, new section)

```
Repos
you/billing-api      Write    [remove]
you/shared-protos    Read     [remove]
[ Add repo ▾ ]                          Access fresh, renewed 12 min ago
```

- The picker lists the repos of every connected account, grouped by owner, fetched from GitHub
  when the section opens. A repo already on the list is not offered again. At most 50 repos
  per box, of any mix of accounts.
- An entry is GitHub's numeric repository id, the connected account it was picked from, the
  level, and the full name as last seen (for display only). The id is the identity: a repo
  renamed inside its account keeps its entry and the shown name follows; an id its account's
  app can no longer see (removed from the installation, or transferred to another account)
  reads "not granted to the app" and gets no token. Nothing is repointed by name or moved to
  another account by itself.
- Saved with the modal's one Save, in a file of its own under `data/` (not in the box list, so
  a box export carries no repo names). Removing a box drops its list.
- The status line under the list is one of: fresh (when renewed), stale (box not reached
  since), failing (the reason, and which account when it concerns one), or off (no repos, or
  no account connected).
- When the push finds a login of the box's own (section 6.5), the section says so, with a
  link to the guide's removal steps.

### 6.3 Levels and permissions

Every app is registered with: Contents read and write, Pull requests read and write, Issues read
and write, Actions read, Checks read, Commit statuses read, Metadata read. Never Workflows,
Administration, Secrets or anything else.

| Level | Token permissions |
|---|---|
| Read | Contents, Pull requests, Issues, Actions, Checks, Statuses, Metadata: all read |
| Write | Contents, Pull requests, Issues: write. The rest: read |

GitHub applies permissions to a whole token, not per repo, and a token belongs to one
installation, so a box holds at most two tokens per account it has repos of:

- the **read token**: every repo of that account on the box's list, Read permissions;
- the **write token**: only the box's Write repos of that account, Write permissions. Absent
  when the box has none.

A box with repos of one account holds one or two tokens; of two accounts, up to four.

### 6.4 Keeping a box fresh

After each status sweep, for every box with repos that the sweep reached:

- A box is **due** when it has no tokens from this server process, its tokens are 30 minutes
  old, or its list, one of its accounts' apps, or its connection fields changed.
- For a due box, the server mints the tokens of each account (by repository id), then runs one
  push over the existing non-interactive ssh path: the tokens and a small table of the box's
  repos on stdin, a constant script in argv. The script writes `~/.tmuxifier-auth/github/`
  (directory `0700`, files `0600`, each landed by rename): per account a read token and a
  write token, in files named by a slot number the server assigns (never by a name from
  GitHub), the table (`<level> <slot> <owner>/<name>` per line, names taken from GitHub's mint
  answer and checked against a strict pattern), and the earliest expiry time.
- Accounts are minted independently. When one account's mint fails, the box still gets the
  other accounts' tokens and its table lists only the repos that have a token; the status
  names the failing account. It also installs the box-side pieces of 6.5 when
  they are missing or differ, so adding a repo to a box needs no setup rerun.
- Tokens the server minted are remembered in memory only, to revoke them. Never persisted,
  logged or sent to the browser.
- **Narrowing revokes.** When a repo is removed, a level lowered, the box removed, an account
  disconnected, or the box's host, user, port or jump host changed, the server revokes the
  tokens it remembers for that box, then pushes the new set (or removes the files when the
  list is now empty). A box that is gone from the list gets no remote command, as with mail:
  revocation and expiry are what end its access.
- After a server restart nothing is remembered, so every box is due at the first sweep, and a
  token issued before the restart lives out its hour. The guide states this limit.
- A box the sweep did not reach is not pushed to; its status reads stale, and it is due the
  moment it is reached again.
- Failures (GitHub unreachable, a mint refused, the push failing, a box that needs an
  interactive login) set the box's status with a short reason and back off, 30 seconds
  doubling to 30 minutes. They change nothing else: reachability, setup and the sweep are
  untouched.
- **Two box entries for one ssh connection.** They would write the same files. Only the first
  such box in list order that has repos is served; the others read
  `shares a connection with <label>` and get nothing. This is mail's rule and uses the same
  grouping (resolved ControlPath); a box whose connection does not resolve is not pushed to.
- A box whose setup job is running is skipped until the job ends.

### 6.5 On the box

All under `~/.tmuxifier-auth/github/`, installed by the push:

- **A git credential helper.** For `https://github.com` only, with `useHttpPath` on. Asked for
  a repo, it looks the repo up in the table, which names its level and its account's slot, and
  answers with that slot's write token for a Write repo, that slot's read token for a Read
  repo, and nothing for a repo not in the table. Owner and name compare case-insensitively,
  with or without `.git`. Past the expiry time it answers nothing and prints one line saying
  Tmuxifier has not renewed this box's GitHub access.
- **A `gh` wrapper** at `~/.local/bin/gh`, installed only when `gh` exists on the box and
  nothing foreign already sits at that path. It finds the real `gh` further along `PATH`, sets
  `GH_TOKEN` for that one call, and runs it. It looks up the repo of the call (a
  `-R`/`--repo` argument, else `GH_REPO`, else a `repos/<owner>/<name>` path given to `gh api`,
  else the `origin` of the current folder) in the table and uses that repo's token, write or
  read by its level. A call that names no repo of the table (`gh api rate_limit`, a search)
  gets the read token of the account of the first repo on the box's list; with repos of two
  accounts on a box, such a call sees only that first account. So a call works for any listed
  repo from inside its folder or when it names the repo.
- **One tagged include as the last entry** of the user's git config, pointing at a file of ours
  that holds, for `https://github.com` only, an empty helper entry (which clears the helpers
  configured before it) followed by ours, and, when the box's "Use this access for
  `git@github.com` remotes" option is on (the default), the rewrite of GitHub ssh remotes to
  HTTPS. It has to be last and has to clear (F13, F14): a box where `gh auth login` ran carries
  gh's own block, which clears everything before it, and which stays behind, answering nothing,
  after `gh auth logout`. So on a box with repos, git's access to `github.com` over HTTPS is
  the scoped access and nothing else: a repo not on the list gets no credential, even while a
  login of the box's own is still stored. The operator's own entries are never edited or
  removed, and deleting our include restores them. Every renewal checks that our include is
  still last and moves it back when a later `gh auth login` or `gh auth setup-git` has written
  after it.
- The push reports, as fixed words only: whether `gh` and `git` exist, whether the wrapper is
  first on `PATH` for a login shell, and whether the box has a GitHub login of its own (a
  `hosts.yml` of `gh` with a token for `github.com`). The status line turns these into
  "rerun setup to put the wrapper on PATH" and "this box still has its own GitHub login".

Setup gains a best-effort `github-access` phase, before `ensureSession`, for a box that has
repos: it puts `~/.local/bin` on `PATH` in the rc files (the existing tagged line) and runs the
same push. It never fails the job.

Removing the last repo from a box removes the tokens and the table, and leaves the helper,
wrapper and include in place (inert with no table). The guide gives the two lines that remove
them.

## 7. Routes and modules

All routes are browser-session only. Suggested shape; the builder may adjust names.

- `GET /api/github/accounts`: each connected account's owner, app name, repo count and last
  error. Never a key.
- `POST /api/github/accounts/manifest` `{ org? }`: the manifest, the form's address and a state
  value for this session.
- `POST /api/github/accounts/convert` `{ code, state }`: exchanges and stores.
- `POST /api/github/accounts` `{ appId, privateKey }`: the paste path.
- `DELETE /api/github/accounts/:id`: disconnect one account.
- `GET /api/github/repos`: the repos of the connected accounts, for the picker.
- `GET` / `PUT /api/boxes/:id/repos`: the box's list and its status / replace the list.

Server modules follow the factory pattern: a sealed store for the connected accounts, a GitHub
API client (JWT signing with `node:crypto`, installations, repos, mint, revoke; TLS verified,
host fixed), a pure rules module (levels, permission tables, which token covers which repo,
validation), a store for box lists, and the keeper that runs after the sweep and builds the
push. Web: one Settings tab and one Edit Box section, each split into a pure half and a DOM
half. Names from GitHub and from boxes are rendered with `textContent` only.

## 8. What the operator must do to gain anything

Stated in the guide and in the Settings tab: scoped access only helps once the box's own
logins are gone. Per box: `gh auth logout`, revoke that login in GitHub (Settings →
Applications → Authorized OAuth Apps → GitHub CLI), and remove any SSH key of the box from the
GitHub account. Tmuxifier reports a leftover `gh` login; it cannot see an SSH key registered
with GitHub.

## 9. Limits, stated plainly in the docs

- A server compromise yields every connected account's app key: every repo those apps are
  installed on, at the apps' permissions. That is less than the boxes hold today, and it is
  not nothing.
- Access is per box, not per agent.
- **Write means the whole repo.** A Write token can push to the default branch and merge its
  own PR. To make agents go through review, protect the branch in GitHub (require a pull
  request and an approval, and do not put the app on the bypass list). Branch protection is
  free on public repos and needs a paid plan on private ones, for a personal account and for
  an organization alike. The operator accepted this for
  now.
- A box loses GitHub access between 30 and 60 minutes after Tmuxifier stops reaching it.
- Removing a repo takes effect at once when the server issued the box's tokens since it last
  started, and within the hour otherwise.
- Pushes and PRs made with these tokens appear as the account's app, not as the operator, so
  repos of two accounts show two different app names.
- An organization can be connected only by one of its owners, and only an account the
  operator can create an app on can be connected at all.
- A push that changes `.github/workflows` is refused by GitHub.

## 10. Docs and tests

- Docs in the same change: a new guide section (boxes guide or a guide of its own), the
  architecture entries, `data-files.md`, `security.md` (the new stored secret and the limits
  above), `CLAUDE.md`/`AGENTS.md` map entries and a load-bearing rule for the keeper, and
  release notes with the Upgrading steps.
- Tests, real code not mocks: the pure rules; the stores; the API client against a local
  stand-in server that answers as GitHub was recorded to; the push script and both box-side
  pieces against the isolated sshd box with real `git` (`git credential fill`) and a stand-in
  `gh`; Playwright for the tab and the section. A live walk on the test box with a real app
  before merge, covering F1 to F9 through the real path.

## 11. Left to the builder

File and module names, the exact shape of the stored records, the push script's wire format,
how the ControlPath grouping is shared with `agentMailForward.js` without changing its
behaviour, cache times for GitHub reads, the wording of status lines, and where the guide
section lives.

## 12. Later: the repo view

Not designed here. It would find each listed repo's checkouts on the box by matching git
remotes, show branch, status, change size and a diff against the default branch per checkout
and per agent pane, and read open PRs server-side through the app. A worker project could then
name one of the box's repos.

## 13. Calls I made, for the operator to check

1. Tokens are kept fresh by Tmuxifier (4.3 A), not asked for on demand. This differs from what
   I first described.
2. Two levels, with Issues included in both.
3. `git@github.com` remotes are sent through the scoped access by default, per box.
4. Tmuxifier reports a box's own `gh` login and never removes it. But once a box has repos,
   git over HTTPS to `github.com` uses only the scoped access (6.5): a repo not on the list
   stops working there even while the box's own login is stored. `gh` behaves the same way
   through the wrapper.
5. Several accounts, one private app each, up to five, and a box may mix their repos (4.4).
   The operator said they have an organization of their own; the "one app per account" shape,
   over one public app, is my choice. A `gh` call that names no listed repo uses the first
   listed repo's account.
6. At most 50 repos per box; a renewal every 30 minutes.
7. The page's Content-Security-Policy gains `https://github.com` as a form target, for the
   "connect an account" button only.
8. The `gh` wrapper also reads the repo from a `repos/<owner>/<name>` path given to `gh api`.
