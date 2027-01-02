# Security notes

Module reference for Tmuxifier, one entry per module. Part of [docs/architecture](README.md);
the always-loaded map and the load-bearing rules are in `CLAUDE.md` / `AGENTS.md`. A living doc:
a change to a module updates its entry here in the same commit.

## Security notes

The login gate is the crown jewel — Tmuxifier can SSH into your whole fleet. It binds to
`127.0.0.1` by default; expose it only behind TLS.

**Login paths.** Password mode mounts `POST /api/login`; OIDC mode mounts `/api/auth/oidc/<id>/*`
(and `/api/auth/google/*` for the `google` provider) instead — there is no password login in OIDC
mode and no break-glass (hand-rolled OIDC: a per-flow state cookie `tmuxifier_oauth_<state prefix>` + PKCE,
server-to-server token exchange that refuses redirects,
per-provider exact-email allowlist; the id_token is trusted because it comes straight from the provider's token
endpoint). Only a fresh page load may auto-redirect to a single provider: session expiry (401) and
logout render the login page. Logout is local-only (it does not end the session at the provider) and sets a `tmuxifier.signedOut` flag in
`localStorage` (cleared on any successful sign-in) so every tab shows the signed-out page.
Passkeys mount in both modes.

**What the login page is told.** Before anyone signs in, the page reads `GET /api/auth/info`, and
so can anyone else who reaches it. It answers with what the page draws from and nothing besides:
the auth mode; each provider's id and label, and none of them while "Require a passkey" is armed
(no provider can sign anyone in then); whether a passkey is enrolled, never how many; the
hostname passkeys are bound to; and whether a passkey is required. The passkey list and its
count are behind a session (`GET /api/passkeys`).

**Sessions.** Every sign-in, by any of the three paths, starts a session the server holds
(`sessionStore.js`): a 32-byte random token in the browser's cookie, and its SHA-256 digest in
memory and in `data/sessions.json`. A request is signed in only when its cookie's token is one
the store issued and has not ended. The cookie is still signed with the cookie secret, which
drops junk before a lookup and lets a changed secret sign everybody out, but the signature makes
no session. Log-out ends the session of the browser it is pressed in; "Sign out everywhere"
(Settings → Passkeys, `POST /api/logout/all`) ends all of them; a session ends by itself 7 days
after sign-in; at most 64 exist, and a 65th sign-in ends the oldest. A terminal, a voice link or
the live stream opened under a session is closed when that session ends: at once on a log-out,
on Sign out everywhere and when a 65th sign-in ends it, and within a minute of its expiry. From
the moment of the close the server drops what the socket sends, and it cuts the connection after
2 seconds whether or not the client answered. What this does and does not protect:

- **Stopped:** making a browser session from the cookie secret. The session file holds
  digests, so a read of it gives no session either.
- **Not stopped:** code running in the server. It can add a session to the list. Nor a write
  into `data/`: a digest written into `sessions.json` is a session after the next restart, as
  one written into `devices.json` is a device token. Nor a guess: the password hash in `.env`
  can be attacked offline by whoever reads it, and in password mode without "Require a passkey"
  a guessed password is a sign-in.
- **Unchanged:** the fleet SSH key, the key that opens sealed secrets and the Claude OAuth token are still readable
  by the server. A cookie stolen from a browser still works until that session is signed out or
  expires.
- **Two things a sign-out does not survive.** Restoring a backup of `data/` brings back the
  sessions that were in it: press Sign out everywhere after a restore. And a sign-out the server
  could not write to `sessions.json` (a full disk) holds only while the server runs: it is
  logged, tried again every few seconds and once more at shutdown, and if the file is still
  behind at the next start, the sessions it ended work again until they expire.

- Passwords are scrypt-hashed; login is rate-limited per IP. Set `TMUXIFIER_TRUST_PROXY` only
  behind a reverse proxy (otherwise clients can spoof their IP). The session cookie is signed,
  httpOnly, `SameSite=lax`, expires server-side after 7 days, and is `Secure` with local TLS or an
  `https://` `TMUXIFIER_BASE_EXTERNAL_URL`.
- `.env` holds the password hash, the cookie secret (it signs the session cookie and derives the
  key for sealed secrets; it does not make a session by itself), `TMUXIFIER_CLAUDE_OAUTH_TOKEN` and
  any OIDC client secret (`TMUXIFIER_FCM_CREDENTIALS` is only a path: the private key is in the
  file it names); `upsertEnvFile` writes it `0o600` — keep that.
- WebSocket auth rides the normal cookie path (`@fastify/websocket` v11); the session lookup keeps a manual
  cookie-header parse as a backstop.
- **Passkeys** share the login rate-limit bucket and return one generic 401 (no credential-id
  enumeration). In OIDC mode a passkey never consults any OIDC allowlist, so removing an
  email does **not** revoke that user's passkey — remove it in Settings → Passkeys. Enrollment
  requires an authenticated session. Challenge storage is bounded per client address, so a
  many-address attacker can still evict challenges (same residual limit as the rate limiter).
  An RSA passkey's key is held to a shape at enrollment and again at every sign-in: 2048 to
  8192 bits with no leading zero byte, and an odd exponent of at least 3. With an exponent of 1
  a signature needs no key, so the credential id stored in `data/passkeys.json` would sign in
  by itself. A passkey enrolled by someone who held a session for a moment is still a passkey:
  that check does not find it, the list in Settings → Passkeys does.
- **"Require a passkey"** (`passkeyOnly`) disables password and OIDC sign-in. Arming requires a
  fresh successful assertion in the arming browser and a usable RP id (409 when it is `null`,
  i.e. IP-derived, or doesn't match the enrolled credentials); removing the last credential
  disarms it; `TMUXIFIER_PASSKEY_ONLY=off` in `.env` is the break-glass (takes effect on restart).
- **Device tokens** (Android app, MCP): the pane route's `pane` parameter, `GET /api/local-shell/pane`
  and `POST /api/local-shell/window` are refused for them; a device cannot change a box's default
  session (its `PATCH { sessionName }` moves only what that device itself reads and types into,
  which may be any session of the box); enrollment uses the password (403 under passkey-only, 501
  in OAuth mode) or a single-use 2-minute pairing code (works in every mode; minting needs a
  browser session, so it inherits that session's gate), over the login bucket. Only digests are
  stored; the plaintext is shown once. Revocation applies on the device's next request. A device
  token never expires and is not a browser session: neither log-out nor "Sign out everywhere"
  ends it, and arming passkey-only does not revoke it.

**Stored credentials.** The Proxmox API token, SSH management keys and root password, the NetBox
token, service-tile credentials and the private keys of the connected GitHub apps are AES-256-GCM
sealed at rest (key from `cookieSecret`), files `0o600`, never returned to the browser
(`hasToken`/`hasPassword` only; a GitHub account's answer has no field for its key).

- PVE and NetBox TLS: CA-verified or TOFU fingerprint pinning; per-host `insecure` is off by
  default. All provision input is validated before reaching the API.
- Service tiles that send credentials verify TLS by default; plain `http`/`tcp` liveness checks
  and the favicon scrape use `rejectUnauthorized: false` because they send none.
  - **Pi-hole**: use an app password (unaffected by 2FA, API-scoped); `insecure` opt-in; session
    id in memory only, revoked on shutdown.
  - **TrueNAS**: https only (http revokes the key), user-linked API key with READONLY_ADMIN.
  - **UniFi**: http refused; CA/pin/insecure. A local key inherits its admin's role and can write,
    so create it under a **View Only** admin. A changed pin is a hard failure, never re-pinned.
  - **Immich**: http allowed (the key survives plaintext and can be scoped read-only); scope it to
    `server.about`, `server.storage`, `server.statistics`, `server.versionCheck`, `job.read`,
    `systemConfig.read`.
- Service icons come only from `vendor/icons/` (pinned list) and `data/icons/` (scraped from the
  operator's own services); slugs are validated and paths confined; always rendered via `<img>`,
  which makes SVG inert.

**Repo-scoped GitHub access** (`github-access.md`; the operator's guide states the same limits).

- **What is stored.** One app private key per connected account, sealed in
  `data/github-accounts.json`. A changed cookie secret makes the keys unreadable, and the accounts are
  lost at the next write; the apps still exist on GitHub. Tokens are in the server's memory and on the
  box they are for, never in a file of the server's, a log, an argv or an answer to the browser.
  `data/github-box-repos.json` holds repo names in plaintext.
- **What a compromised server gains.** The apps' keys. A key mints tokens for every repo its app is
  installed on, listed on a box or not, at any permission the app has: with the seven, reading and
  pushing code and merging pull requests. It works from anywhere, and until it is deleted **on
  GitHub**: a Disconnect removes only Tmuxifier's copy. A read of the repo folder (`.env` and `data/`)
  gives the same. The sandbox does not change that. What the keys do not give is the operator's whole
  account, which a `gh auth login` on a box does.
- **What the box holds.** Token files readable by anything that runs as the box's user, for up to an
  hour. They are scoped to the box's repos, not to a process, an agent, a branch or a path. A Write
  token pushes to the default branch and merges its own pull request unless GitHub's branch protection
  stops it. The `gh` wrapper and the credential helper choose a token; they are not a boundary.
- **What a revoke covers.** The tokens this process made and remembers. One from before a restart can
  live out its hour, and so can one whose revoke GitHub does not confirm, although it is asked for
  again until the token ends, for a removed box and a disconnected account too. A copy that a git
  credential helper of the box's own kept (one configured after ours) is not cleaned up.
- **What is trusted.** GitHub over TLS verified by Node, at a fixed host, with no pin and no
  `insecure`. Repo names from GitHub pass `isRepoFullName` before they reach a box. Of what a box
  prints, only `parsePushReport`'s fixed words and a closed list of four refusals are used.
- **The box's own logins.** Git is kept from them only while our include and table are on the box. A
  list none of whose repos has access, when no account failed either (account disconnected, cookie
  secret changed, repos withdrawn), empties both, and the box's own login answers again: a disconnect
  does not cut such a box off.
- **A disconnect is not the end of a list.** An account's id is its owner's id on GitHub, so an owner
  who is connected again, with any app, serves every box that still lists its repos, at the stored
  levels and within what the new app is granted. What cuts a box off is an empty list, and no login of
  the box's own.
- **Who may change it.** A browser session only; device tokens and the MCP server have no route to the
  accounts or to a box's list. A device token can still run commands on a box (`POST /api/fleet/jobs`),
  and so read the GitHub tokens that box holds.
- **`form-action 'self' https://github.com`.** The Content-Security-Policy lets a form of the page post
  to GitHub, because the app manifest flow takes nothing but a form the browser itself posts. It was
  `'self'` alone before. So markup injected into the page could post a form to `github.com`, and to no
  other foreign host. The redirect address in the manifest is the request's `Origin`, held to the
  allowed list, and Tmuxifier takes the returned code only with a single-use state of the same browser
  session. GitHub asks for no such state: until the code is used, and for an hour at most, whoever saw
  the return address can exchange it for the app's key. So an app whose return was refused is deleted,
  not kept.

**SSH and boxes.**

- Box host/user/port/proxyJump are allowlist-validated before reaching `ssh`; `startupCommand` is
  single-quoted. Keep new ssh-facing fields on that path.
- A changed host key is a possible MITM: `known_hosts` entries are never cleared because a
  connection failed (`status.js` reports `hostKeyChanged` and the UI offers the confirm-gated ⚷
  forget). Ordinary box removal does not forget a key. Readdress removes the new address's entry
  (freshly handed out by NetBox) and the released old IP's. A re-addressed VM's host keys normally
  change with the move (cloud-init regenerates them for a network configuration the VM has not
  had before; a move back to one it had keeps them), and no new `known_hosts` rule
  covers it: the entry forgotten at `allocate-ip` makes the first connection to the new address a
  trust-on-first-use one, as for a freshly provisioned box. That rests on the image starting sshd
  after cloud-init, which Tmuxifier does not enforce; an image that does not would show its old key
  there and be refused as a changed key, which only the operator's confirm-gated forget clears.
- Readdress: `vlan` is the only client value reaching an external system; the address and gateway
  come from NetBox and are re-validated (`isCidr`/`isIp`); a PVE hostname becomes a `dns_name` only
  if it passes `DNS_LABEL`.
- Setup runs server-side over the authenticated ControlMaster (`BatchMode`); a failed setup keeps
  the box.
- Seeding a box with `TMUXIFIER_CLAUDE_OAUTH_TOKEN` and/or `~/.codex/auth.json` hands it your
  subscription identity — seed only boxes you trust.
- The browser writes whatever an OSC 52 from a terminal carries to the operator's clipboard, and
  never answers an OSC 52 query, so a box can set the clipboard and cannot read it. Whether a
  program in a pane can do that is tmux's `set-clipboard`: the Oh My Tmux config setup ships states
  `on` (any program in a pane can set it by printing the sequence; without the line, only tmux
  itself). An operator's own `set-clipboard` line is never rewritten. `docs/terminal.md` states
  the trade and the way back.

**The server sandbox.** `deploy/tmuxifier.service` runs the server as a dedicated non-root user
under a systemd sandbox (`ProtectSystem=strict`; writable are `data/`, `vendor/whisper` when it
existed at start, `~/.tmuxifier-uploads`, the Host Shell's tmux socket directory and the
unit's private `/tmp`; `~/.ssh` is bound read-only and the server's `known_hosts` is
`data/known_hosts`; `systemd-analyze security` measured 1.4 against 9.4 for the old root unit)
with `TMUXIFIER_HOST_RUNNER=user-manager`. The Host Shell is that user's shell, outside the
sandbox: `sudo` asks for its password, and no sudo rule beyond exactly
`systemctl restart tmuxifier` is documented, because the server can type into that shell
(passkey approval, below, keeps that password as its fallback). The limits are stated plainly in `docs/DEPLOY.md` and are not to be rounded up. A fully
compromised server still has the fleet SSH key, the key that opens every sealed secret and the
Proxmox token; the fleet key also opens any account on the host that trusts it, so the install
checks that none does and that the host is not in its own box list. With the host access block
it can type into the Host Shell and ask the service user's systemd manager to run anything, so
it reaches root on the host by three routes: capturing the sudo password wherever the operator
types it as the service user, unless an approval is used for that `sudo` (the server can edit
that user's rc files); typing into a pane that
is already root or still holds a sudo ticket (the install guide asks the operator to use `sudo`
for single commands, `sudo -k` after, and to `exit` any root shell); and root running anything
from the checkout, which the service user owns (`npm`, `git`, a unit file installed from
`deploy/`, the sudo helper copied from it). Passkey approval adds a fourth, the borrowed tap
(below). Without the block it has no way of its own outside the sandbox, on one condition:
the fleet key opens no account on the host. A second condition, that no process of the service
user runs outside the sandbox, went with `PrivateUsers=true`: the server shares `/proc` with that
user's other processes, and `/proc/<pid>/root` of one outside the sandbox is the real file system,
readable and writable as the service user (measured on 2026-12-16,
`docs/superpowers/specs/2026-12-16-sandbox-proc-route-facts.md`). `ProtectProc=invisible` and
`ProtectHome=tmpfs` do not stop that; the unit's own user namespace does (measured on 2026-12-21,
`docs/superpowers/specs/2026-12-21-sandbox-private-users-facts.md`), so never drop the line, and
do not swap it for `PrivatePIDs=`, under which `systemctl --user` fails. An install whose unit
lacks the line still has the route. It does not contain a read that can name any path at the
paths the unit binds in: `~/.ssh`, the repo folder. What such a read gives
from the repo folder: `.env` (the password hash, the key that opens every sealed secret, the
Claude OAuth token, an OIDC provider's client secret) and `data/` (the sealed secrets, the Firebase service account when push is
set up). It no longer gives a browser session (Sessions, above), nor the MCP server's device token,
which is in the service user's home (`src/mcp/tokenFile.js`), a folder the unit hides, with
`PrivateUsers=true` closing the way around. That holds for a read and for nothing more: code
running in the server with the host access block can start a process that reads the home, a digest
written into `devices.json` is still a device token, a token put in `.env` as `TMUXIFIER_MCP_TOKEN`
is readable, and so are a `data/mcp-token.json` from an earlier release until the MCP server moves
it (it does not move another account's file, nor when the home cannot be written, and says so at
every start) and any copy of it. A write into `data/` can still plant such a file: dated later than
the real one it replaces it, and names the address the MCP server then talks to. A home outside
`/home` and `/root` is not hidden by `ProtectHome=`, and an install without the sandbox hides
nothing. With the block it can still write `~/.ssh` through
the Host Shell (`authorized_keys`, `config`), so an sshd `DenyUsers` rule for the service user
stays part of the install. Read-only is not hidden: the server reads the fleet key, and it can
rewrite its own `data/known_hosts`. It can write `vendor/whisper`, a
recreated `~/.tmuxifier-agent` goes unseen until a restart, and no network traffic is filtered. A
config value that names a file must name one the sandbox can see: inside the repo folder, or under
the service user's `~/.ssh` (the unit binds that directory, read-only). An existing root install
keeps working unchanged (`direct` is the default, `~/.ssh/known_hosts` included); moving to the
sandboxed unit is opt-in.

**Passkey approval for `sudo`** (optional; `docs/DEPLOY.md`, "Passkey approval for sudo
(optional)"). **The server never decides an approval.** A root-owned helper that PAM runs for the
service user's `sudo` verifies a passkey signature over its own nonce against root-owned public
keys, trusts nothing it reads from the socket, and any failure is the password prompt.
`hostSudo.js` and its three routes relay and never verify (no crypto, no `passkeyStore`), and
refuse device tokens. Measured against typing the `sudo` password through the server (in the
Host Shell), it gains two things: nothing reusable crosses the server for an approved `sudo`, and
the password is typed through it less often. So the claim is: no worse than typing the password
through the server, and better in that nothing reusable crosses it; not that the host is safe
from a compromised server. What stays: **a borrowed tap is enough**, the
fourth route to root. The server controls the page, so it can ask the browser for a signature
over a waiting helper's nonce at any moment the operator is about to tap a passkey anyway, a
login included; WebAuthn cannot tell the two purposes apart (same relying party, same
credential). The prompt's command and terminal are the request's claim, not evidence: anything
running as the service user can make a request say anything and can stand in front of the socket
(it owns the folder), so an approval is root for whatever runs as that user at that moment. One
root session is permanent; a root pane or a `sudo` ticket is still root for the server; the
password remains as the fallback; installing the helper trusts the checkout at that moment, as
installing the unit file does; the prompt limiter protects only while the server is intact; a
passkey removed in Settings keeps approving until the operator enrolls again. Enrolling trusts the
passkey store as it is at that moment: a server compromised before the operator enrolls can have
replaced the public key under a known passkey's id, label and date, and nothing in the listing
shows it. An approval skips the rest of `common-auth` for that `sudo` (the `sufficient` line sits
above `@include common-auth`), so a second factor or lockout counter kept there (`pam_u2f`,
`pam_faillock`) is not passed through. An operator who signs in with a passkey and enrolls that
same one lets every sign-in tap be borrowed for a waiting `sudo`; enrolling for `sudo` only a
passkey on a separate authenticator not used to sign in (`enroll --pick`) keeps sign-in taps from
approving, though that passkey is registered in Settings and so can sign in too. The helper
(`/usr/local/lib/tmuxifier-sudo/`), its configuration (`/etc/tmuxifier-sudo/config.json`) and its
state (`/var/lib/tmuxifier-sudo/`) are root-owned and outside the repo folder and the sandbox's
writable paths. Besides the helper's code and the configuration's names (the service user, the
socket path, the relying party id, the state directory), they hold no credential (public keys,
counters and a log); the log can hold what was typed on a `sudo` command line, readable by root
only. The log records approvals given, not commands that ran; its command is the `sudo` command line as the root-run
helper read it on the host, never the socket's text, so one that differs from what the prompt
showed is a sign that the prompt's text was not the real request's: something stood in front of
the socket, or the server itself showed something else; one that matches proves nothing, since
whatever stood in front of the socket can run its own `sudo` with that same command line. The
installed helper is replaced only by a rename (the guide's step 3), never edited or copied over in
place while a PAM line names it: a missing helper falls back to the password, but an empty
`.mjs`, and one cut short at some points, is a script that ends without an error, and `node`'s
exit 0 is what the `sufficient` PAM line takes as an approval.

**Voice.** Off unless `data/voice.json` enables it and a whisper binary and model resolve (or the
legacy `TMUXIFIER_WHISPER_BIN`/`MODEL` pin them); `TMUXIFIER_VOICE=off` hard-disables. Transcripts
are control-stripped before `send-keys`. Dictation audio stays on the host. A **linked** Claude
Code pane is the exception: its audio streams to the box and on to Anthropic under that box's
Claude login (`docs/terminal.md#voice-dictation`).
