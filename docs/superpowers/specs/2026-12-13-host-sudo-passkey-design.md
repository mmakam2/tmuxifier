# Passkey approval for `sudo` in the Host Shell — design

Date: 2026-12-13. Status: awaiting the operator's approval.

## Intent

Under the sandboxed unit the Host Shell is the service user's shell, and `sudo` there asks for
that user's password. The operator keeps the password in a password manager and has to copy and
paste it for every elevation. They want `sudo -i` to work without typing or pasting anything,
tied to the passkey they already use to log in to Tmuxifier.

The install guide tells the operator to keep a `sudo` password because the server can type into
the Host Shell: passwordless `sudo` would hand root to the server. So the feature must not be
passwordless `sudo` under another name. What makes it honest is where the check happens: **a
root-owned helper on the host verifies the passkey signature itself. The server and the browser
only carry messages.**

## What this does and does not protect

`docs/architecture/security.md` already says a fully compromised server captures the `sudo`
password wherever the operator types it as the service user, because every keystroke passes
through the server. Measured against that:

- A passkey approval leaves nothing reusable behind. The server sees one signature over one
  nonce the helper chose, valid for one `sudo` call.
- The password is typed through the server far less often, so there is less to capture.

What stays true, and must be said in the docs without rounding up:

- **A borrowed tap is enough.** The server controls the page. It can ask the browser for a
  signature over the helper's nonce at any moment the operator is about to tap anyway, a login
  included. WebAuthn cannot tell the two purposes apart: same relying party, same credential.
- **One root session is permanent.** Whoever gets root once can keep it.
- **A root pane, or a pane holding a `sudo` ticket, is still root for the server**, exactly as
  today.
- **The password remains** as the fallback. It is no weaker and no stronger than before.

So the claim is: no worse than typing the password through the server, and better in that
nothing reusable crosses it. Not: the host is safe from a compromised server.

## Goals

- In the Host Shell, `sudo <anything>` and `sudo -i` succeed after one passkey approval in an
  open Tmuxifier browser tab, with no password typed.
- When no approval comes (no browser, a denial, a timeout, a broken or missing helper, the
  server down), `sudo` asks for the password exactly as it does today, and quickly.
- The approval decision is made only by root-owned code, from root-owned configuration.
- Opt-in. A host where the operator has not run the install steps behaves as it does today, and
  the server feature is off by default.

## Non-goals

- Boxes. This is the Tmuxifier host only.
- The Android app, device tokens and the MCP server. None of them can approve or see a request.
- Managing which passkeys count from the web UI. That is a root decision made on the host.
- Removing the `sudo` password.
- Root installs (`TMUXIFIER_HOST_RUNNER=direct` as root), where the Host Shell is root already.

## Anti-goals

Each of these would make the feature a failure even if it works:

- The server, or anything the service user can write, deciding or influencing an approval.
- A broken install that locks `sudo` out.
- A `sudo` loop, or a process in the Host Shell, flooding the operator with approval prompts
  until one is tapped by mistake. (A compromised server can show prompts whatever we build; see
  The server side for exactly what is limited and when.)
- Root running any file from the checkout, which the service user owns.
- Docs that describe the result as more than the section above.

## Approaches

**A. Hook into sudo's login check (picked).** One `auth sufficient pam_exec.so` line in
`/etc/pam.d/sudo` and `/etc/pam.d/sudo-i` runs the helper before the password module. Every
`sudo` becomes approvable and `sudo -i` works as typed. Cost: an edit to two PAM files on the
host, and the helper runs in a bare environment (see Measured facts).

**B. One dedicated command.** A sudoers line allows exactly one root-owned command without a
password, and that command does the passkey check and then opens a root shell. Nothing in PAM
changes, so nothing can lock `sudo` out. Cost: the operator types a different command, and only
a root shell (or one command run through it) is covered.

**C. A resident root service** that PAM or a command talks to. Dropped: a root process listening
to the server all the time, for no gain over a helper that lives for one `sudo` call.

Also rejected earlier: a passkey that unlocks a stored copy of the password and types it (the
password still crosses the server every time, plus a second stored copy), and a server-verified
approval behind a `NOPASSWD` rule (root for the server at once).

The operator picked **A** after the measurements below showed it works on this host's `sudo` and
falls back to the password in every failure tried. B stays a possible later addition: it would
be a second entry point to the same helper.

## Measured facts

Measured on 2026-12-13 on a throwaway Ubuntu 26.04 container, `sudo-rs 0.2.13`, Linux-PAM's
stock `pam_exec.so`, with the line `auth sufficient pam_exec.so quiet seteuid <helper>` placed
directly above `@include common-auth` in `/etc/pam.d/sudo` and `/etc/pam.d/sudo-i`.

- **M1.** Helper exits 0: `sudo` proceeds as root with no prompt. Holds for `sudo cmd`,
  `sudo -i` (the helper sees `PAM_SERVICE=sudo-i`) and with no terminal.
- **M2.** Helper exits 1: the normal password prompt follows; the right password works, a wrong
  one fails as usual.
- **M3.** Helper file missing: the normal password prompt follows. A broken install does not
  lock `sudo`.
- **M4.** A helper that takes 40 s: `sudo` waits, then proceeds. Longer waits were not measured.
- **M5.** After one approval, a second `sudo` in the same terminal does not run the helper (the
  usual `sudo` ticket).
- **M6.** `sudo -n` never runs the helper: it is refused with "interactive authentication is
  required" before PAM, whatever the helper would have answered.
- **M7.** With `seteuid` the helper's real, effective and saved uid are all 0. Without it the
  real uid is the calling user (the caller could signal it). **Its gid and groups are the
  caller's either way.**
- **M8.** The helper's environment is exactly `PAM_RUSER`, `PAM_SERVICE`, `PAM_TTY`,
  `PAM_TYPE`, `PAM_USER`. Variables the caller set (`LD_PRELOAD`, `NODE_OPTIONS`, anything) do
  not arrive.
- **M9.** stdin is a pipe, stdout and stderr are `/dev/null`, there is no controlling terminal,
  and the working directory is the caller's. The parent process is the `sudo` call, so its
  command line is readable in `/proc/<ppid>/cmdline`.
- **M10.** The helper runs again on every password retry: three times across three wrong
  passwords.
- **M11.** With pam_exec's `stdout` option, a line the helper prints appears on the caller's
  terminal as `[sudo] <line>`. Whether it appears before the helper exits was not measured.

Not measured, for the builder to measure on a throwaway guest before relying on them: what
Ctrl-C at the terminal does to a waiting helper; whether the parent pid is the same across the
retries of M10; waits longer than 40 s; classic `sudo` 1.9 (other operators' hosts), where
`pam_exec` is the same module but nothing here was run.

Measured separately on the host (OpenSSH 10.2): `ssh-keygen -Y verify` accepts a
WebAuthn-format signature and refuses a wrong message, relying party or origin, but does not
check the user-presence or user-verification bits. This is recorded because it was considered
as the verifier and not chosen (see The helper).

## How it works

```
operator's terminal          root-owned helper            server (sandboxed)         browser tab
───────────────────          ─────────────────            ──────────────────         ───────────
$ sudo -i
  sudo → PAM → pam_exec ───▶ checks caller, limits
                             makes a 32-byte nonce
                             connects to the socket ────▶ holds one request
                                                          nudges /live ────────────▶ fetches the request
                                                                                     shows the prompt
                                                                                     operator approves,
                                                                                     passkey signs the nonce
                                                          relays the answer ◀─────── posts the answer
                             verifies the signature ◀────
                             exit 0
  sudo proceeds as root
```

The helper trusts nothing it reads from the socket. A wrong, silent or hostile peer can only
make it exit 1, which is the password prompt.

## The helper

One self-contained Node script, kept in the repo at `deploy/` and installed root-owned outside
the checkout. It imports only `node:` built-ins and nothing from the checkout. My call, with the
reason: Node is already required on the host, the checks are the ones `webauthn.js`'s
`verifyAssertion` already makes (and `test/helpers/webauthnFixtures.js` can sign for), and it
does not depend on the host's OpenSSH version. `ssh-keygen -Y verify` was measured to work but
would still need our own code for the presence and verification bits and for assembling its
binary input.

It has two modes.

**`auth` (run by PAM).** In order, exiting 1 at the first failure and never printing anything it
was sent:

1. Become fully root-owned in behaviour: set gid and groups to root's (M7), `umask 077`,
   `chdir /` (M9).
2. Read the root-owned configuration. Refuse unless the file, its directory and the helper
   itself are owned by root and not writable by group or others.
3. Refuse at once unless `PAM_TYPE` is `auth` and **both** `PAM_USER` and `PAM_RUSER` are the
   configured service user. `PAM_USER` is the account being authenticated, which under a
   `targetpw` or `rootpw` sudoers policy is not the caller, so it is not enough alone. Every
   other user's `sudo` on the host is untouched and pays only this check.
4. Ask at most once per `sudo` call (M10): if this same `sudo` process already had its request
   end without approval, exit 1 without asking again.
5. Make a 32-byte random nonce. Connect to the server's socket with a short connect timeout and
   send one request: a protocol version, the nonce, the relying party id, the allowed
   credential ids, and display context (the `sudo` command line from M9 and the terminal name,
   both length-capped and stripped of control characters).
6. Read one answer, size-capped, under an overall deadline of 60 s (my call; M4 covers 40 s, the
   builder confirms 60 s on the guest). `none`, `denied` and a version the helper does not
   speak are exit 1.
7. End early when the `sudo` that started it is gone. The helper has no terminal (M9), so
   Ctrl-C reaches `sudo`, not the helper: it watches for its parent going away (its parent pid
   changing; not its stdin, which under `pam_exec` is a pipe already at end-of-file) and exits, which closes the socket and the browser prompt.
   What `sudo` itself does on Ctrl-C is unmeasured; the builder measures it before any wording
   promises that Ctrl-C leads to the password prompt.
8. Verify the answer against the root-owned configuration only:
   - `clientDataJSON` parses to an object with `type` exactly `webauthn.get`, `challenge` exactly
     the base64url of this run's nonce, and an `origin` that passes exactly the rule of
     `makeOriginCheck` in `webauthn.js`: hostname equal to the configured relying party id,
     scheme `https`, or `http` only when that hostname is `localhost` (a tunnelled deployment,
     and the e2e server).
   - authenticator data: the relying-party hash matches, and both the user-presence and
     user-verification bits are set.
   - the credential id is in the configured list, and the signature verifies with that
     credential's stored public key (ES256, RS256 or Ed25519, as `webauthn.js` supports).
   - the sign counter rule `verifyAssertion` applies, against a root-owned record.
9. Exit 0. Record the approval (time, credential label, terminal, command line) in the
   root-owned log.

The helper keeps no limiter of its own. An earlier draft had it back off after three requests
without approval; that was dropped because it cannot do the job (see The server side: a process
running as the service user can reach the socket without the helper) and because a count that
includes "nobody was there" would silence approvals for an operator who simply had no tab open.

With pam_exec's `stdout` option the helper prints one fixed line while it waits (M11), for
example `waiting for approval in Tmuxifier`. It prints only its own fixed strings.

**`enroll` (run by the operator with `sudo`, password typed once).** Reads the server's
`data/passkeys.json`, which holds public keys only, lists the enrolled passkeys by label, date
and key fingerprint (to tell two keys with one label apart; the operator has nothing independent
to compare it with, so it proves nothing), and writes the chosen ones into the root-owned configuration together with
the relying party id, the service user's name and the socket path. Enrolling again replaces the
list. A passkey added in Settings later does not count for `sudo` until the operator enrolls
again; a passkey removed in Settings keeps counting until then, and the docs say so.

The public keys are converted from the stored COSE form at enrolment, by the operator's own act,
so the `auth` path parses no CBOR at all.

Trust at enrolment and at install is the same as installing the unit file from `deploy/`: the
operator copies bytes out of a checkout the service user owns. The docs say this in the same
words `security.md` already uses, and offer the tagged file's checksum to compare.

**Where things live** (names are the builder's to settle; the properties are not):

| What | Owner and mode | Holds |
|---|---|---|
| the helper script | root, not writable by others, outside the checkout | code |
| the configuration | root, readable, not writable by others, under `/etc` | service user, socket path, relying party id, public keys and labels |
| the state directory | root only, under `/var/lib` | sign counters, the once-per-sudo marks, the approval log |
| the interpreter | must be a root-owned `node` on a root-owned path | the install steps check this and refuse otherwise (a `node` under a user's home, such as an nvm install, is refused) |

## The server side

A new factory module, off unless a new knob turns it on (`TMUXIFIER_HOST_SUDO_APPROVAL`,
default `off`, with its camelCase twin and an `.env.example` line), and built only when passkeys
are configured.

- **Socket.** A unix socket inside `data/` (already writable under the sandboxed unit, so the
  unit file does not change), created `0600` with the stale-socket handling
  `agentMailListener.js` uses. One request per connection, one JSON line each way, size-capped.
- **One pending request.** A second connection while one is pending is answered `none`.
- **Nobody there.** If no browser session is connected to `/live` (it admits browser sessions
  only), answer `none` at once. If some are connected but no tab claims the request within
  about 3 s, answer `none`. A tab claims only while it is **visible and focused**, the same bar
  as the repo's "seen" rule (my call). The operator who typed `sudo` in the Host Shell is in
  such a tab. A dashboard left open on a wall display, or a forgotten background tab, never
  claims, so an operator working elsewhere gets the password prompt in seconds, not after a
  timeout.
- **The limiter, and what it is worth.** The socket is reachable by anything that runs as the
  service user outside the sandbox (an agent in the Host Shell, for one), without going through
  the helper, and such a process can send any display text. So the limit on prompts lives here:
  the server ends any request after its own deadline (the helper's 60 s), and after a request
  that a tab claimed and that then ended in a denial, an expiry or the asker hanging up (or a
  process could flash prompts and never cool) it shows no new prompt for a cooling period, growing after repeats (my call: 30 s, then five minutes after three in a
  row; an approval the helper accepted is not visible to the server, so the count resets on a
  quiet period instead). Requests nobody claimed never count. This protects the operator from a
  flood **while the server is intact**; a compromised server shows whatever it likes.
- **Nudge.** The server publishes the existing `{"box":"__local__"}` nudge. `/live` keeps its
  whole vocabulary: the request itself is fetched through an ordinary route.
- **Routes**, browser session only (not listed in `DEVICE_ALLOWED_ROUTES`, absent from the MCP
  `ROUTES` table):
  - read the pending request (the nonce, relying party id, credential ids, display context), or
    nothing;
  - claim it (a visible tab is showing the prompt);
  - answer it: the assertion, or a denial.
- **No verification.** The server does not check the assertion and does not touch the passkey
  store's `lastUsed` or sign count for it. Its only checks are sizes and shapes. Nothing the
  server does is part of the argument that an approval is genuine, and the module's header says
  so; the limiter above is the one thing here that protects the operator, and only from a
  flood.
- **Version.** The request carries the helper's protocol version. One the server does not speak
  is answered so that the helper exits 1, and the server logs one line naming the fix (copy the
  helper again).
- If the helper's connection closes (timeout, Ctrl-C), the pending request is dropped and open
  prompts close.

## The browser side

On a `__local__` nudge, a tab with a browser session fetches the pending request. Only a tab
that is visible and focused claims it and shows the prompt; the first answer wins and the others
close.

```
┌ Approve sudo on this host? ──────────────────────┐
│                                                  │
│   sudo -i                                        │
│   asked from pts/4                               │
│                                                  │
│   [ Deny ]              [ Approve with passkey ] │
└──────────────────────────────────────────────────┘
```

- **Approve** calls `navigator.credentials.get` with the helper's nonce as the challenge, the
  listed credential ids and user verification required, then posts the result. My call: a
  button first, then the passkey sheet, so there is a user gesture for browsers that need one
  and the operator sees what asked before the system sheet covers it.
- The command line and terminal name come from the host through the server: `textContent`
  only. They are context, not a guarantee: the page is the server's, and any process running as
  the service user can send a request with text of its choosing. The guide says so.
- Keys typed for the terminal must not answer the prompt: nothing but a click or an explicit
  key on a focused button approves or denies, and Deny is never the default action.
- The prompt closes by itself when the request ends for any reason.
- It follows the existing modal pattern and `DESIGN.md`; phone mode shows the same prompt.

## Install, rehearse, remove

A new optional section in `docs/DEPLOY.md`, run by the operator as an admin, in this order:

1. Keep a root shell open in another terminal until step 6 passes.
2. Check the interpreter is root-owned; copy the helper out of the checkout to its root-owned
   place; compare its checksum with the release's.
3. Run `enroll` and pick the passkeys.
4. Set the knob in `.env` and restart the service.
5. Add the one `auth sufficient pam_exec.so quiet seteuid stdout …` line directly above
   `@include common-auth` in `/etc/pam.d/sudo` and `/etc/pam.d/sudo-i`, staging each edit and
   keeping a copy of the original.
6. Verify from a fresh terminal: `sudo -k; sudo true` approved in the browser; then denied, and
   the password prompt follows; then with the service stopped, and the password prompt follows
   at once.

Removing it is deleting the two lines.

**Across releases.** The installed helper is a copy, so it does not update with the checkout.
My call: the release notes say under Upgrading whenever the helper changed, with the new file's
sha256, and the operator copies it again and compares; the shipping checklist in `CLAUDE.md`
gains that line. Until they do, a helper whose protocol version the server no longer speaks
falls back to the password prompt (see Version above). A test pins the helper's version constant
against its content, so the helper cannot change without the version, and so the notes, moving.

The guide also covers:

- the two PAM files belong to a package (`sudo-common` on Ubuntu 26.04), so a package upgrade
  may ask whether to keep the edited file;
- optional hardening, recommended once approvals are cheap: `Defaults:<service user>
  timestamp_timeout=0`, so every `sudo` asks and no pane holds a ticket the server could ride.
  Whether `sudo-rs` accepts the per-user form is unconfirmed; the rehearsal checks it, and the
  guide gives the form that passed;
- the paragraph that today says "give the user a `sudo` password and keep it that way" keeps
  that advice and gains a pointer to this section.

The steps are rehearsed on a throwaway Ubuntu 26.04 guest, as written, before the operator runs
them on a real host.

## Docs that change with it

`docs/DEPLOY.md` (above), `docs/architecture/security.md` (the Host Shell routes to root: the
password-capture route gains "unless approvals are used", and the borrowed tap is added),
`server-core.md` or `server-routes.md` (the module, its routes, its gates), `data-files.md` (the
socket), `docs/configuration.md` and `.env.example` (the knob), `docs/authentication.md` (what a
passkey can now approve), and `CLAUDE.md` + `AGENTS.md`: the module in the map, the shipping
checklist line above, a stated exception to the self-contained principle (the helper, its
configuration and its state are root-owned and so cannot live in the repo folder, which the
service user owns), and one load-bearing rule, roughly: **the server never decides a sudo approval; the helper verifies
against root-owned keys, trusts nothing from the socket, and any failure is the password
prompt.**

## Testing

Real code, no mocks, as the repo requires.

- **Helper verification** (vitest, real crypto, the existing fixture authenticator): accepts a
  good assertion; refuses a wrong nonce, another origin or scheme, another relying party, a
  missing presence bit, a missing verification bit, an unknown credential, a bad signature, a
  counter that did not rise, `webauthn.create`, malformed and oversized input.
- **Helper process** (vitest, the script spawned unprivileged with injected paths): the caller
  check (`PAM_USER` right but `PAM_RUSER` wrong is refused), once-per-sudo, the deadline, a
  silent peer, a peer that sends garbage, an unknown protocol version, exit when the parent
  goes away, refusal on a configuration file with loose ownership or mode.
- **Server module** (vitest, a real unix socket): nobody connected, unclaimed, claimed and
  answered, denied, helper hang-up, a second request while one is pending, the server's own
  deadline, the cooling period after claimed denials and expiries (and none after unclaimed
  requests), and a device token refused on every route.
- **Browser** (Playwright with a virtual authenticator, which no spec uses yet): the prompt
  appears on a pending request, approving produces an answer a real helper process accepts,
  denying and expiry close it, a hidden or unfocused tab does not claim. The e2e server is plain
  HTTP, so this spec browses `localhost` (an IP address cannot be a relying party) and the
  helper under test is configured for relying party `localhost`.
- **Live rehearsal** on a throwaway Ubuntu 26.04 guest with the real `sudo`: the install steps
  as written, then approve, deny, no browser, helper missing, service stopped, three wrong
  passwords (one browser request, not three), Ctrl-C while waiting, `sudo -n` unchanged,
  another user's `sudo` unchanged, another admin's `sudo -u <service user>` raising no prompt,
  and the `timestamp_timeout` line. This is the only place the PAM half is proven; unit tests
  cannot stand in for it.

## Left to the builder

File and module names, the exact socket line format, route paths, the prompt's styling within
`DESIGN.md`, how the once-per-sudo mark identifies a `sudo` call (after measuring whether the
parent pid is stable across retries), the three unmeasured items above, and whether classic
`sudo` can be rehearsed on a second guest or is documented as unmeasured.
