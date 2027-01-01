# GitHub access for boxes

How to give a box access to the GitHub repos it works on, and to no others: connecting a GitHub
account, choosing a box's repos, what `git` and `gh` do on the box afterwards, removing the logins
the box had before, and what this does not protect against. Part of the
[Tmuxifier docs](../README.md).

Account and repo names (`you`, `your-org`, `you/billing-api`, `you/shared-protos`) are placeholders.

## What it does

Running `gh auth login` on a box gives that box, and every agent on it, your whole GitHub account.
With this feature you list the box's repos in Tmuxifier instead, each at **Read** or **Write**.
Tmuxifier asks GitHub for tokens that cover only those repos, puts them on the box over the SSH
connection it already has, and renews them. Plain `git` and `gh` on the box use them; nobody logs
in there.

- The tokens come from a private **GitHub App**, one for each GitHub account you connect. The app
  belongs to that account, and you choose in GitHub which repos it may see. That choice is the outer
  limit: Tmuxifier can never give a box a repo that no connected app is installed on.
- A token lives one hour at most. Tmuxifier renews it when it is 30 minutes old, so a box that
  Tmuxifier no longer reaches loses its access by itself.
- It needs no agent messaging and no setting in `.env`. With no account connected it is off.
- It covers boxes, not the [Host Shell](terminal.md#host-shell--per-box-reconnect), and only repos on
  `github.com`.

**It only helps once the box's own logins are gone.** A box that still has your `gh` login or an SSH
key registered with GitHub can still reach everything those can. See
[Removing a box's own GitHub login](#removing-a-boxs-own-github-login).

## Connecting an account

Open **Settings → GitHub**. You can connect up to five accounts: your own, and organizations you
own. An account is connected once, however many boxes use it.

### With the button

1. Under **Connect an account**, choose **My own account**, or **An organization** and type its name.
   Press **Connect**.
2. Your browser goes to GitHub with a request for a new app: private, no webhook, the permissions
   listed [below](#by-hand), and a proposed name such as `tmuxifier-1a2b3c`. Create it there.
3. GitHub sends your browser back to Tmuxifier, which fetches the app's key and stores it. The tab
   says `Connected you.`
4. The account's line now reads `App created. Install it on you and choose its repos.` Press
   **Choose repos on GitHub**, install the app on that same account, and pick the repos.
5. Back in the tab, press **Refresh**. The line shows how many repos the app can see: `12 repos`.

Come back within an hour, in the same browser and still signed in to Tmuxifier. The return belongs
to the session that began it and works once. If it is refused (`bad state`) or meets the login page,
the app exists on GitHub but Tmuxifier did not store it. **Delete that app on GitHub, then connect
again.** The address your browser came back to holds a one-time code. For an hour, or until somebody
uses it, GitHub gives the app's private key to anyone who has seen that address. So do not keep the
app by pasting its id and a new private key as described next.

### By hand

For an app you made yourself, or when GitHub cannot send your browser back to Tmuxifier. On GitHub,
in the settings of the account (or organization) that owns the repos, under **Developer settings →
GitHub Apps**, create an app:

| Setting | Value |
|---|---|
| Name, homepage URL | Anything; Tmuxifier uses neither to reach the app |
| Webhook | Not active |
| Where it can be installed | Only on this account |
| Repository permissions | The seven below, and no others |

| Permission | Access |
|---|---|
| Contents | Read and write |
| Pull requests | Read and write |
| Issues | Read and write |
| Actions | Read-only |
| Checks | Read-only |
| Commit statuses | Read-only |
| Metadata | Read-only |

Then generate a private key for it, open **Paste an app's id and private key instead** in the tab,
and enter the app id (a number such as `123456`) and the whole content of the downloaded key file.
Press **Add app**, then install the app and choose its repos as in steps 4 and 5 above.

Give the app all seven permissions. One with fewer connects and lists its repos, and then every
renewal fails; see [Troubleshooting](#troubleshooting).

### What the account's line says

| Line | Meaning |
|---|---|
| `12 repos` | The app is installed and can see that many repos |
| `12 repos, 1 other installation ignored` | The app is also installed on another account. Only the installation on the account that owns the app is ever used |
| `App created. Install it on you and choose its repos.` | The app has no usable installation on its owner: not installed yet, uninstalled, or suspended. A suspended one is counted as `ignored` in the same line |
| `could not reach GitHub` | The Tmuxifier host got no answer from `api.github.com` |
| `not a private key` | The stored key cannot sign for the app. Disconnect the account and connect it again |
| `could not save the installation`, `the account could not be read` | Something went wrong inside Tmuxifier, for example a file in `data/` it could not write |
| Anything else | What GitHub answered, in its own words |

An account with an error does not affect the others, and you can still disconnect it.

The tab remembers GitHub's answers for up to a minute; **Refresh** reads them again. Tmuxifier reads
at most the first 1000 repos of an installation, and a repo past those cannot be given to a box: the
box's repo picker then says `Only the first 1000 repos of you are listed.` If an app sees that many,
install it on selected repos only.

### Disconnecting

**Disconnect** (press it twice) revokes the tokens Tmuxifier made through that app since it last
started, then deletes its copy of the key. Boxes keep the account's repos on their lists, marked
`account not connected`, and Tmuxifier gives them no more tokens for those repos. The app itself, its
installation and its key stay on GitHub: delete the app there if you are done with it.

**This does not cut off a box that still has a GitHub login of its own.** When the account was the
only one behind a box's list, Tmuxifier takes its setup for `git` and `gh` out of use there, and both
go back to the box's own login. To end that access too,
[remove the login](#removing-a-boxs-own-github-login).

**Nor does it clear any box's list.** Connect the same account again, with the same app or a new one,
and every box that still lists its repos gets access to them again, at the levels stored there and
with nothing to do on any box: at the next status sweep that reaches the box, once the app is
installed and the tab shows its repos. A box gets no more than the app is granted now. So to cut a box
off, empty its list and remove the box's own login; do not rely on a disconnect.

## Repos on a box

Edit a box and open its **Repos** tab. The tab is in the Edit dialog only, so add the box first.

1. **Add repo** lists the repos of every connected account, grouped by owner, with a filter. Picking
   one adds it at **Read**. A box can have up to 50, from any mix of accounts.
2. Set each one to **Read** or **Write**:

   | Level | What the box may do in that repo |
   |---|---|
   | Read | Clone and fetch; read pull requests, issues, workflow runs and checks |
   | Write | The same, and push, write issues and comments, and open and merge pull requests |

3. **Use this access for git@github.com remotes** is ticked to begin with. It makes git on the box
   treat `git@github.com:…` and `ssh://git@github.com/…` remotes as HTTPS ones, so clones made over
   SSH use the scoped access without changing them. Unticked, those remotes go on using the box's own
   SSH key. **It applies to every repo on GitHub, listed or not.** On a box that used an SSH key for
   GitHub, `git@github.com:` remotes of repos that are *not* on the list stop working (a public one
   can still be fetched) until you add the repo or clear the tick and save.
4. **Save.** The access follows at once when the box can be reached. Saving the dialog also runs
   setup, and setup puts the scoped `gh` on `PATH`. The setup panel ends with `github-access ✓`. A box
   linked to a Proxmox guest that is stopped is the exception: Save starts no setup there, so start
   the guest and save again.

A shell that was already open keeps its old `PATH`. Open a new window, and restart agents that were
running, for them to find the scoped `gh`. `git` needs neither.

### Changing the list later

- **More access** (another repo, Read to Write) goes to the box at the next push, right after Save.
- **Less access** (a repo removed, Write to Read) revokes *every* token Tmuxifier made for that box
  first and then sends new ones. A clone or push running on the box at that moment can fail, in its
  other repos too. The same happens when you change the box's host, user, port or jump host.
- **An empty list** revokes the tokens and removes them from the box. An unreachable box is cleaned
  when it is next reached. The helper, the wrapper and the line in `~/.gitconfig` stay behind and do
  nothing, so `git` and `gh` use the box's own login again if it still has one; see
  [Removing the box-side pieces](#removing-the-box-side-pieces).
- **Removing the box** from Tmuxifier revokes its tokens and drops its list. The files on
  the box are not removed: they stay there with tokens that no longer work, or end within the hour.
- **On GitHub's side**, a repo you add to the app is offered here within a minute (or after
  **Refresh** in Settings). One you take away from the app is marked `not granted to the app` within
  a minute, and the box's tokens leave it out from the next renewal, up to about half an hour later.

While the list holds a repo its app can no longer see, a change to the list is refused with
`repo not granted to the app: you/billing-api`: remove that row too. While an account is
disconnected, or its app is suspended or uninstalled, what the box already has of it stays on the
list, and its level can still be changed; a new repo of that account is refused.

### The status line

Under the list, as it was when you opened the dialog:

| Line | Meaning |
|---|---|
| `Access fresh, renewed 12 min ago` | The box holds tokens that work now |
| `Stale: the box has not been reached since …` or `… yet` | The box has no working token from Tmuxifier's point of view, or the last status sweep did not reach it. It is served as soon as it is reached. A box whose setup is still running can read this too |
| `Failing: <reason>` | The last attempt failed; see [Troubleshooting](#troubleshooting). With an account name after it (`Failing: app not installed (your-org)`), that account is the one that failed, and the repos of any account that did not fail were renewed. When several accounts fail, the first is named |
| `shares a connection with <box>` | Two entries in Tmuxifier are the same machine and user over one SSH connection, so they share one home folder. Only the first of them in the box list that has repos is served, and this one's list is ignored. Put all the repos on that one |
| `Not renewed yet` | Tmuxifier has restarted and has not come to this box yet |
| `No repos`, `No GitHub account connected (Settings → GitHub)` | Nothing to do for this box |

Notes below it name what else the box reported at the last push, and each repo that gets no access:

| Note | What to do |
|---|---|
| `This box still has its own GitHub login.` | [Remove it](#removing-a-boxs-own-github-login). The note goes at the next push after that |
| `Rerun setup to put the scoped gh on PATH.` | Save the Edit dialog once, which runs setup. It appears when setup did not run or did not get that far |
| `Another gh sits at ~/.local/bin/gh; the scoped gh was not installed.` | Tmuxifier never overwrites it, so `gh` on this box runs without the scoped access. Move that file away if you want the scoped one |
| `The scoped gh could not be installed on this box.` | `~/.local/bin` cannot be written |
| `~/.gitconfig could not be written; git is not using this access.` | See [Troubleshooting](#troubleshooting) |
| `you/billing-api: not granted to the app` | Add the repo to the app on GitHub, or remove it from the list. Once added there, the box gets it at its next renewal, up to 30 minutes later. There is no renew-now button; saving the box's Edit dialog runs setup, which renews too (press **Refresh** in Settings → GitHub first) |
| `you/billing-api: account not connected` | Connect the account; its repos on the list then work again. Or remove the repo |

A repo's own row in the list can carry a note too, from what GitHub lists for the account now: one of
the last two, GitHub's error for the account, or `app not installed, or no repo granted to it`. The
last means GitHub lists no repo at all for that account's app. Install the app, or give it the repo, on
GitHub.

## What happens on the box

### git

For HTTPS remotes on `github.com`, git asks Tmuxifier's helper and nobody else, as long as
Tmuxifier's access is in place on the box ([when it is not](#limits)):

- **A listed repo** gets its token, the Write one or the Read one by its level. A Git LFS request for it
  gets the same.
- **Any other repo** gets no credential, even while the box still has a login of its own stored, and
  git shows:

  ```
  tmuxifier: no access to you/shared-protos from this box (not on its repo list, or its GitHub account is failing): see the box's Repos in Tmuxifier
  ```

  The second reason is for a repo that is on the list, of an account that
  [fails while another one works](#troubleshooting). You also see the line for a listed repo that is
  not granted to its app or whose account is not connected; the box's Repos section says which.

  A public repo can still be cloned and fetched, because git needs no credential for that.
- **After the tokens have ended** it is
  `tmuxifier: this box's GitHub access was not renewed; check the box in Tmuxifier`.

Other hosts are not touched.

### gh

`gh` on the box is a small wrapper that hands the real `gh` the right token for each call. It takes
the repo from the first of these that is there:

1. `-R` or `--repo`, then the `GH_REPO` variable;
2. for `gh api`, a `repos/<owner>/<name>` path; for `gh repo <command>`, the repo named after it; for
   any other command, a full `https://github.com/<owner>/<name>` address, more path or not;
3. the `origin` remote of the current folder.

So a call works inside a listed repo's folder, or when it names the repo. A Write repo gets the Write
token and a Read repo the Read token. A call about any other repo, or about none (a search,
`gh api rate_limit`), runs with the **Read token of one account**, that of the first listed repo that
has access. That token covers only this box's repos of that account. A call for another host runs
with whatever login the box itself has there and is given no token of Tmuxifier's; what the wrapper
cannot see is under [Limits](#limits).

`gh auth login`, `logout`, `refresh`, `setup-git` and `switch` act on the box's own logins as usual.
`gh auth status` shows `github.com` only, unless you name another host.

### Who the work appears as

Commits keep the author from the box's git configuration. Pushes and pull requests made with these
tokens appear as the account's app (`tmuxifier-1a2b3c[bot]`), not as you, so repos of two accounts
show two different apps.

### What is written there

| Path | What it is |
|---|---|
| `~/.tmuxifier-auth/github/` | The tokens (`token-1-read`, `token-1-write`, …), the table of repos, the time the tokens end, the git helper and a git config file. The folder is `0700`, the tokens `0600` |
| `~/.gitconfig` | One `[include]` entry, marked `# tmuxifier-github`, kept as the last one. A later `gh auth login` writes its own block after it; the next renewal moves ours back to the end |
| `~/.local/bin/gh` | The wrapper, when the box has a `gh` and nothing else sits at that path. A missing `~/.local/bin` is made (`0755`) |
| `~/.profile`, `~/.bashrc`, `~/.zshrc` | One line that puts `~/.local/bin` first on `PATH`, marked `# tmuxifier-local-bin`. Only setup writes it. Setup edits these files with `sed -i`, so one that is a symlink becomes a plain file |

Your own lines in `~/.gitconfig` are never changed. The file is replaced the way git itself does it:
through `~/.gitconfig.lock` and a rename, so there is no moment with half a file. A symlinked
`~/.gitconfig` stays a symlink; a hard link to it is not kept.

## Removing a box's own GitHub login

Do this on each box after it has its repos and the status line reads `Access fresh`. Until then the
box can still reach everything its old login can. Tmuxifier reports a leftover `gh` login and removes
none, and it cannot see an SSH key.

1. **Log `gh` out**, on the box:

   ```bash
   gh auth logout --hostname github.com
   ```

2. **Revoke that login in GitHub**: Settings → Applications → Authorized OAuth Apps → GitHub CLI →
   Revoke. Logging out only forgets the token on the box; a copy of it would still work. This ends the
   `gh` login of every machine you logged in that way, your own computer included, so log in again
   there.
3. **Remove the box's SSH key from your GitHub account**, under Settings → SSH and GPG keys. To find
   out whether the box has one that works, run this on it:

   ```bash
   ssh -T git@github.com          # greets you by name while a key of the box is registered
   ssh-keygen -lf ~/.ssh/id_ed25519.pub   # the fingerprint to look for in the list (your key's file)
   ```

If you ever stored a personal access token on the box (in `~/.git-credentials`, a keyring, a
`GH_TOKEN` line in an rc file), delete it there and on GitHub too.

## Removing the box-side pieces

Empty the box's repo list and save first; otherwise the next renewal puts them back. What an emptied
list leaves on the box does nothing. To take it away as well, run there:

```bash
git config --global --unset include.path 'tmuxifier-auth/github/gitconfig$'; rm -rf ~/.tmuxifier-auth/github
sed -n 2p ~/.local/bin/gh | grep -q tmuxifier-gh-wrapper && rm ~/.local/bin/gh
```

The first line may leave an empty `[include] # tmuxifier-github` header, which does nothing. The
second removes `gh` there only when it is Tmuxifier's wrapper. Remove only the `github` folder:
`~/.tmuxifier-auth` also holds the token of a
[seeded Claude login](boxes-and-setup.md#seeding-ai-cli-auth). Leave the `# tmuxifier-local-bin`
line in the rc files, which other tools share.

## Limits

- **Write means the whole repo.** A Write token can push to any branch, the default one included, and
  can merge its own pull request. GitHub has no token that is limited to a branch or a folder. To make
  agents go through review, protect the branch on GitHub: require a pull request and an approval, and
  do not put the app on the bypass list. Branch protection is free on public repos and needs a paid
  plan on private ones, for a personal account and for an organization alike. On a private repo
  without it, nothing but the agent's own judgment keeps it off the default branch.
- **Some things no token here can do.** Tmuxifier never asks for the Workflows, Administration or
  Secrets permission, whatever you gave the app. GitHub refuses a push that changes files under
  `.github/workflows`.
- **Access is per box, not per agent.** Every process that runs as the box's user can read the tokens
  and use them, from that box or from anywhere they are copied to, until they end: up to an hour, or
  until Tmuxifier revokes them.
- **Taking access away is at once only for tokens Tmuxifier remembers.** It keeps them in memory
  since it last started. One from before a restart lives out its hour. So can one whose revoke GitHub
  does not confirm: Tmuxifier asks again, less and less often, until the token ends, for a removed
  box and a disconnected account too. A plain renewal does not revoke the tokens it replaces, because
  a long clone may still be using them; they end within the hour.
- **git can be told to keep a copy.** A credential helper that is set after Tmuxifier's gets every
  token that worked, because git hands it to each helper of its list: one set in a clone's own
  configuration (`credential.helper` as `store` or `cache`), or one added to `~/.gitconfig` after
  Tmuxifier's entry, until the next renewal moves that entry back to the end. `store` writes it to
  `~/.git-credentials`, outside the folder Tmuxifier cleans, and the copy stays there when the access
  is removed. It works no longer than the token itself. git has no clean way to prevent this.
- **A box loses its access between 30 and 60 minutes after Tmuxifier stops reaching it,** or stops
  running, or cannot reach GitHub.
- **The box's own logins still count.** While Tmuxifier's access is in place, plain `git` over HTTPS
  does not use them for `github.com`, but the files are still there for any program that reads them,
  and an SSH key still works for whatever uses SSH. Your own `url.<…>.insteadOf` setting that turns
  `https://github.com/` into an SSH address goes around the scoped access too.
- **Repos on the list do not by themselves shut the box's own login out.** Plain `git` uses that login
  again, or still, although the list has repos:
  - when none of them has access any more and no account failed: their only account was disconnected or
    lost with the cookie secret, or the repos were taken away from the app. Tmuxifier then removes its
    tokens and table from the box, and `gh` goes back to the box's login too;
  - before the first push to the box has succeeded, for `gh` as well;
  - while the status notes say `~/.gitconfig could not be written`;
  - after a later `gh auth login` on the box, until the next renewal.

  So neither disconnecting an account nor taking a repo away from its app cuts off a box that has a
  login of its own. [Removing that login](#removing-a-boxs-own-github-login) does.
- **The wrapper is a convenience, not a fence.** It decides which token a `gh` call gets. It keeps no
  program from reading the token files or from running `/usr/bin/gh` directly.
- **What the wrapper cannot tell.** It has been checked with `gh` 2.46 only. It does not look inside
  `gh` aliases or extensions, and an extension is given the token as `gh` is. A remote written with an
  alias from `~/.ssh/config` counts as another host. With several `-R` options it goes by the first,
  while `gh` uses the last.
- **Other GitHub hosts.** `gh` itself would send its token to any `*.ghe.com` host and to
  `github.localhost`. The wrapper gives no token to a call that names one of those, but it cannot see
  one named inside an alias or an extension. Not confirmed either way:
  `gh repo clone <listed repo> -- --recurse-submodules`, where a submodule lives on a `*.ghe.com`
  host, may hand the token to that host.
- **Tmuxifier holds each app's private key,** encrypted in `data/github-accounts.json`. Whoever takes
  over the server has those keys, and with them every repo the apps are installed on, whether or not a
  box lists it, at the apps' full permissions. Disconnecting the account does not make a stolen key
  useless: delete the key, or the app, on GitHub. Installing the app on selected repos
  rather than all of them is what keeps this small.
- **The key is encrypted with the cookie secret.** After a change of `TMUXIFIER_COOKIE_SECRET`, or a
  restore of `data/` without its `.env`, the connected accounts are gone. The apps still exist: paste
  each app's id and a new private key. The boxes that still list their repos need nothing.
- **Only accounts you can create an app on.** An organization has to be connected by one of its
  owners. A repo that somebody else's account shares with you cannot be given to a box this way.
- **Set up from the browser only, but a device token still reaches the boxes.** The Android app and the
  MCP server have no route to the accounts or to a box's list. Their tokens can run commands on a box,
  though, and so read the GitHub tokens that box holds, or use them there. See
  [what a stolen token can still do](mcp.md#what-a-stolen-token-can-still-do).
- **Repo names are not encrypted.** Those on the boxes' lists are kept as they are in
  `data/github-box-repos.json`. They are not part of the box export.

## Troubleshooting

After a failure Tmuxifier tries again by itself: 30 seconds later at the earliest, then twice as long
each time, up to 30 minutes. A changed list is tried at once. Each such failure is also one line in the
service log: `[tmuxifier] github access: <box>: <reason>`, or `<box>: <account>: <reason>` when it is
one account's. Two reasons are outside this, with no log line and no growing wait:
`no repo has access` is looked at again at the next renewal or change, and `connection not resolved` at
every status sweep.

When an account fails and no other account has a repo for the box, nothing is sent, and what the box
holds works until it ends. When others do, theirs are renewed and that account's repos drop out on the
box: git says `no access to … from this box` for them there, though they are on the list, until the
account works again.

| Status line | Cause, and what to do |
|---|---|
| `Failing: The permissions requested are not granted to this installation. (you)` | The app has fewer than [the seven permissions](#by-hand). Add the missing ones in the app's settings on GitHub, then accept the change on its installation |
| `Failing: app not installed (you)` | The app was uninstalled or suspended. Install it again, or lift the suspension, on GitHub |
| `Failing: could not reach GitHub (you)` | The Tmuxifier host got no answer from `api.github.com` |
| `Failing: not a private key (you)` | The stored key cannot sign for the app. Disconnect the account and connect it again |
| `Failing: GitHub did not limit the token to the repos asked for (you)` | GitHub answered with a token that was not, or not clearly, for the listed repos alone. Tmuxifier asked GitHub to revoke it and sent nothing of it to the box |
| `Failing: <another sentence> (you)` | GitHub's own words about that account's app |
| `Failing: no repo has access` | Every repo on the list is out of reach: none is granted to its app, or no account of theirs is connected. The notes name each one. Tmuxifier's tokens are off the box, so a login of the box's own [works there again](#limits) |
| `Failing: connection not resolved` | Tmuxifier could not tell which SSH connection the box uses (`ssh -G` failed for it). Check the box's host, user, port and jump host, and your `~/.ssh/config` |
| `Failing: push timed out` | The box did not finish within 60 seconds. It is left alone for at least two minutes, because the script may still be running there |
| `Failing: push failed` | SSH failed, or the box answered something unusable. Open a terminal on the box: a password prompt, or a login script that ends the shell, is the usual reason |
| `Failing: could not write on the box` | A full disk, or `~/.tmuxifier-auth/github` cannot be written |
| `Failing: the box refused the push`, `the push was cut off`, `the shell of the box cannot run the push` | The script on the box stopped before it changed anything. The last one is a login shell without a `printf` of its own |
| `Failing: renewal failed`, `the account cannot be used`, `the account could not be read`, `could not save the installation`, `invalid repo list` | Something went wrong inside Tmuxifier, for example a file in `data/` it could not read or write |
| `Failing: token already expiring` | GitHub's tokens read as ending within two minutes: the clock of the Tmuxifier host is wrong |

**Every account shows an error in GitHub's words.** Check the clock of the Tmuxifier host. What
Tmuxifier signs to identify itself as an app carries the time, and that clock has to be right to within
a minute: GitHub refuses a signature from further ahead, and one from many minutes behind.

**`~/.gitconfig could not be written`.** Usually a `~/.gitconfig.lock` left by a git command that
crashed. While it is there git cannot write the file either. When no git command is running, remove
it by hand; the next renewal does the rest. Tmuxifier removes a lock only when its own record on the
box says that it made it. That record can be wrong in one case: when a push was killed in the moment
just before it took the lock or just after it let go, a lock that another program holds at the next
push is taken for Tmuxifier's and removed. Other causes: the file or its folder is read-only, or
`~/.gitconfig` is a link to nothing.

**The setup panel ends with `github-access failed (…)`.** The reason is one of those above, or
`box busy`: a push to the box had just timed out. Setup itself is not affected. When every account
failed, setup wrote nothing on the box, the `PATH` line included, so run setup again once an account
works.

**`gh` still uses your old login, or none.** Run `command -v gh`: it should print
`~/.local/bin/gh`'s full path. If not, open a new shell, and look for a note under the box's status
line.

**`gh: HTTP 401: Bad credentials` or git's `Invalid username or token`.** The token was revoked a
moment ago, because the list was narrowed, and the new one is not on the box yet. Try again; if it
stays, look at the status line.
