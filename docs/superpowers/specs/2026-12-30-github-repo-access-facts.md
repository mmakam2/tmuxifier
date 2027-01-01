# Repos on a box and repo-scoped GitHub access: measured facts

Measurements taken after the design
(`2026-12-30-github-repo-access-design.md`) was approved. The design numbers its own facts
F1 to F14 and leaves U1 to U3 open; this file answers those and continues the F numbers.
Names are placeholders.

## 2026-12-31, a private test app installed on a personal account with two private repos

- U2: measured, holds. A token minted with `repository_ids: [<first repo>]` and
  `{ contents: read, metadata: read }` reads `GET /repos/you/billing-api` as 200 and
  `GET /repos/you/shared-protos`, the second repo of the same installation, as 404
  (`Not Found`). A token minted for both ids reads both as 200.
- F15. The mint answer of a narrowed token carries `repositories`, each with `id` and
  `full_name`, and `repository_selection: selected`. The answer of a token minted without
  `repository_ids` has no `repositories` key.
- F16. A token is not made of word characters only. The two formats seen were 383 and 390
  characters long, prefix `ghs_`, and the newer one holds `.` and `-`. Nothing may assume a
  length, and a check of a token's characters must allow at least `[A-Za-z0-9_.-]`.
  This corrects the plan's Task 11, which named `[A-Za-z0-9_]`: the push accepts the bearer
  token characters of RFC 6750 (`[A-Za-z0-9._~+/-]`, then any `=`), at most 4096 of them.
- F17. Asking at mint time for a permission the app was not created with is 422,
  `The permissions requested are not granted to this installation.` An app made by hand
  with fewer than the seven permissions therefore connects and lists its repos, and every
  renewal for a box fails with that sentence.
- F18. `DELETE /installation/token` answers 204 for each of the tokens above.

## 2027-01-01, the first walks on the live app

A candidate build on the live server, two accounts connected with the Connect button (a personal
account and an organization), two boxes with one repo each. Both boxes log in with bash.

- U1: measured, holds. A manifest with no webhook (`hook_attributes` left out) is accepted from
  the form the Settings tab posts, under the page's `form-action 'self' https://github.com`.
  GitHub came back to the redirect address with a code that passes `[A-Za-z0-9_-]{1,255}`, and
  the conversion answer carried everything the store keeps: the app's `id`, `slug` and `name`,
  the owner's `id`, `login` and `type`, and the `pem`. The raw answer was not captured, so which
  further fields it holds is still unrecorded.
- U3: measured in part, holds. The same flow started under an organization by an owner of it
  made the app under the organization (`owner.type` is `Organization`). Changing the proposed
  name on GitHub's confirmation page was not tried: both proposed names were free.
- F19. An installation is seen on the next read of GitHub, not at connect: the account line says
  the app is not installed until a Refresh after the app is installed.
- F20. A saved list reaches the box within seconds: the repo table, one read token and, for a
  list with a Write repo, one write token (391 bytes each with the newline, prefix `ghs_`),
  `expires` about an hour ahead, and the tagged include as the last entry of `~/.gitconfig`,
  after the two `gh auth git-credential` helper blocks that `gh auth login` had left there.
- F21. On the box, in a login shell: `git ls-remote` of a listed private repo works over
  `https://github.com/` and over `git@github.com:` (the rewrite). An unlisted private repo is
  refused by the helper with its one line and git's `told us to quit`. `gh repo view` and
  `gh pr list` work for a listed repo through the wrapper (`~/.local/bin/gh`, ahead of
  `/usr/bin/gh` in `PATH`), and an unlisted one is `Could not resolve to a Repository`.
  `gh api user` is 403, `Resource not accessible by integration`: an installation token is no
  user. A public repo that is not listed is still readable, since git asks for no credential.
- F22. A repo listed at Read refuses a push at GitHub: `remote: Write access to repository not
  granted.`, 403 (a dry-run push from a throwaway repository; nothing was sent).
- F23. An emptied list is applied in the same second as the save: the table and the token files
  are gone and the include file is empty, while the helper, the wrapper and the include line
  stay. With the box's own `gh` login removed, git then fails with `could not read Username` and
  `gh` asks for `gh auth login`.
- F24. A restart of the server re-arms every listed box on its first sweep: both boxes held
  fresh tokens 7 s after the restart. The tokens the boxes held before are not revoked by a
  restart (nothing is persisted to revoke them by) and end at their own expiry.
- F25. `gh auth logout` on a box, run by hand while Tmuxifier's access is in place, empties
  `~/.config/gh/hosts.yml` and changes nothing for `git` or the wrapped `gh`.

## Still open

- Whether the app's proposed name can be changed on GitHub's confirmation page when it is taken
  (the rest of U3).
- The removal of a box on the live app (its tokens revoked), a box that logs in with zsh, and a
  repo that uses Git LFS: covered by tests, not yet walked.
