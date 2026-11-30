# Deploying Tmuxifier

Tmuxifier is self-contained: the app, its configuration, secrets, TLS material, and
runtime state all live **inside the repo folder**. A deployment is a checkout of the repo
plus a small systemd unit that runs `node src/server/index.js` from it. The sample unit in
`deploy/tmuxifier.service` runs the server as a dedicated non-root user inside a systemd
sandbox.

Everything below assumes the repo lives at `/opt/tmuxifier`, the service runs as the user
`tmuxifier`, and that user's home is `/home/tmuxifier` (the placeholders in the sample unit);
adjust them if you install elsewhere. Keep the checkout out of `/home` and `/root`: the
sandbox hides both.

**Already running Tmuxifier as root?** Nothing here is required for it to keep working. See
[Updating an existing deployment](#updating-an-existing-deployment). Moving to the sandboxed
unit is opt-in: [Moving a root install](#moving-a-root-install).

**A new install goes in this order.** Steps 1 to 4 of [Install the service](#install-the-service)
(the user, lingering, its directories, the sshd rule). Then [First-time setup](#first-time-setup)
and [SSH access to your boxes](#ssh-access-to-your-boxes-passwordless), both as that user. Then
steps 5 to 8 of Install the service (the checkout's last directories, the tmux socket directory,
the unit, start).

## What lives where

| Path | Tracked in git? | Contents |
| --- | --- | --- |
| `.env` | no (gitignored) | All `TMUXIFIER_*` config, incl. password hash + cookie secret (mode `0600`) |
| `config.json` | no (gitignored) | Optional camelCase alternative to `.env`. The server never writes it |
| `tls/` | no (gitignored) | `cert.pem` / `key.pem` for HTTPS (private key stays out of git) |
| `data/` | no (gitignored) | `boxes.json`, `fleet-jobs.json` (Fleet Command history), `proxmox.json` (encrypted Proxmox host/key/preset profiles), `netbox.json` (NetBox settings with an encrypted API token), **`services.json`** (standby-dashboard service tiles; a credentialed tile's secret, i.e. a Pi-hole app password or a TrueNAS/UniFi/Immich API key, is encrypted), `provision-jobs.json` (provision history), `setup-jobs.json` (server-side box setup job history), `proxmox-lifecycle-jobs.json` (LXC power/deprovision job history), `voice.json` (voice enable flag + selected model), `voice-jobs.json` (whisper install job history), `local-shell.json` (the Host Shell's shell framework choice: none, Oh My Zsh or Oh My Bash), `health-events.json` (in-app health event log), `auth-state.json` (the logout session-revocation watermark), `passkeys.json` (enrolled WebAuthn credentials and the passkey-only flag; public keys only, so unlike the encrypted files above nothing in it is sealed, though it's still `0600`), scraped service favicons (`data/icons/`), and SSH ControlMaster sockets (`data/cm/`) |
| `deploy/tmuxifier.service` | yes | Sample systemd unit: a non-root, sandboxed service (no secrets) |
| `deploy/tmuxifier.tmpfiles.conf` | yes | Companion to the unit: creates the Host Shell's tmux socket directory |
| `.env.example` | yes | Template for `.env` |

The sandboxed service also uses a few paths in the service user's home, outside the repo folder.
They are the only parts of that home the unit shows the server:

| Path | Access | Used for |
| --- | --- | --- |
| `~/.ssh` | read-write | the management key, `config` and `known_hosts` (ssh appends to it) |
| `~/.tmuxifier-uploads` | read-write | files pasted or dropped into the Host Shell |
| `~/.tmuxifier-agent` | read-only | the Host Shell's agent state markers |
| `~/.codex/auth.json` | read-only, when present | seeding a box with your Codex login |

**Secrets at rest live in `.env` (password hash, cookie secret, Claude OAuth token) and in three
`data/` files sealed with AES-256-GCM: `proxmox.json`, `netbox.json`, and `services.json`.** All
three derive their key from `TMUXIFIER_COOKIE_SECRET`, so rotating that secret makes every one of
them undecryptable — you must re-enter the Proxmox token/keys/root password, the NetBox token, and
each credentialed service tile's key afterward. Back up `.env` alongside `data/`, or the backup
cannot be read.

## First-time setup

The checkout belongs to the service user, so create that user first (steps 1 to 4 of
[Install the service](#install-the-service)) and run this section as that user. `/opt` is owned
by root, so hand the user its folder first:

```bash
sudo install -d -o tmuxifier -g tmuxifier /opt/tmuxifier
sudo -iu tmuxifier          # a shell as the service user; the rest of this section runs there

git clone https://github.com/mmakam2/tmuxifier.git /opt/tmuxifier
cd /opt/tmuxifier
npm install
npm run build

# 1. Credentials -> writes ./.env (mode 0600) with the password hash + cookie secret
npm run set-password

# 2. (optional) other settings: copy the template and edit
cp .env.example .env   # only if you didn't run set-password first; otherwise edit ./.env
```

Node (20.19 or newer) has to be installed system-wide: the unit runs `/usr/bin/node`, and a copy
under a home directory is hidden from the sandbox.

### TLS (recommended whenever you bind off loopback)

Generate a self-signed cert into the repo's `tls/` dir (valid for your IP):

```bash
mkdir -p tls && chmod 700 tls
openssl req -x509 -newkey rsa:2048 -nodes -days 825 \
  -keyout tls/key.pem -out tls/cert.pem -subj "/CN=tmuxifier" \
  -addext "subjectAltName=IP:192.168.1.10,IP:127.0.0.1,DNS:localhost"
chmod 600 tls/key.pem
```

Then point `.env` at them and bind to the network interface:

```ini
TMUXIFIER_BIND=192.168.1.10
TMUXIFIER_PORT=7437
TMUXIFIER_TLS_CERT=tls/cert.pem
TMUXIFIER_TLS_KEY=tls/key.pem
```

Paths are resolved relative to the service's working directory (the repo root). Under the
sandboxed unit they must name files inside the repo folder, as here (see [Settings that name a
file](#settings-that-name-a-file)). Setting both
TLS keys makes Tmuxifier serve HTTPS directly and marks the session cookie `Secure`. Without
TLS, keep `TMUXIFIER_BIND` on `127.0.0.1` — serving the login over plain HTTP on a routable
address sends the password in cleartext.

### OIDC (authentik, Google) behind a Cloudflare tunnel

For a Cloudflare tunnel such as `https://tmuxifier.example.com`, TLS terminates at
Cloudflare and the local Tmuxifier process can still speak plain HTTP. Set the public URL so
redirect URIs are correct and the browser receives a `Secure` session cookie:

```ini
TMUXIFIER_AUTH_MODE=oidc
TMUXIFIER_BASE_EXTERNAL_URL=tmuxifier.example.com
TMUXIFIER_ALLOWED_EMAILS=you@example.com
TMUXIFIER_OIDC_PROVIDERS=authentik
TMUXIFIER_OIDC_AUTHENTIK_ISSUER=https://auth.example.com/application/o/tmuxifier/
TMUXIFIER_OIDC_AUTHENTIK_CLIENT_ID=...
TMUXIFIER_OIDC_AUTHENTIK_CLIENT_SECRET=...
```

Generate the cookie secret without creating a password login:

```bash
npm run gen-secret
```

Register this redirect URI at the provider (authentik walkthrough and the email-verification
warning: [authentication guide](authentication.md#authentik)):

```text
https://tmuxifier.example.com/api/auth/oidc/authentik/callback
```

For Google, go to **APIs & Services → Credentials** in Google Cloud Console, create an **OAuth
client ID** with application type **Web application**, and register
`https://tmuxifier.example.com/api/auth/google/callback`. The legacy keys
`TMUXIFIER_OAUTH_CLIENT_ID`/`_SECRET` still work and define the `google` provider.

Restart the service and the login page shows the provider sign-in. With exactly one non-legacy
provider, visitors opening the page are redirected to it automatically; `/?login` shows the full
login page without redirecting. OIDC and password modes are mutually exclusive and OIDC mode has
no password login: if the provider is unavailable, edit `.env`, set `TMUXIFIER_AUTH_MODE=password`,
run `npm run set-password`, and restart. Passkeys still work in OIDC mode. `TMUXIFIER_ALLOWED_EMAILS` is a
comma-separated exact-email allowlist, matched case-insensitively; a provider can set its own with
`TMUXIFIER_OIDC_<ID>_ALLOWED_EMAILS`, which replaces the global list for that provider.

## Passkeys and the relying party id

A passkey is an additional sign-in path available regardless of `TMUXIFIER_AUTH_MODE` — it is
not a third value of that setting, just a third route mounted alongside whichever of the two is
active. The one thing it needs from the deployment is a usable relying party id (RP id), the
hostname WebAuthn binds every passkey to. Tmuxifier derives it from the hostname of
`TMUXIFIER_BASE_EXTERNAL_URL` (falling back to `localhost` when that is unset), or you can set
`TMUXIFIER_RP_ID` explicitly.

- Serve over `https://<hostname>`. Plain `http` works only for `localhost`.
- An IP address cannot be a relying party id. Reaching Tmuxifier at `https://192.168.1.10`
  leaves passkeys unavailable — Settings → Passkeys explains why — while password/OIDC
  sign-in and everything else keep working. That quiet fallback only happens when the RP id is
  *derived* this way, though: an explicit `TMUXIFIER_RP_ID` that isn't a valid domain name is
  instead treated as a configuration mistake and **fails startup** with an explanatory message,
  the same fail-fast treatment as a missing `TMUXIFIER_COOKIE_SECRET`.
- Changing the hostname invalidates every enrolled passkey. Remove them from
  Settings → Passkeys and enroll again on the new hostname.

Enrolling a passkey requires an authenticated session (Settings → Passkeys), so password/OIDC
sign-in is always the bootstrap. Once enrolled, an operator can optionally arm **Require a
passkey** there too, which disables password and OIDC sign-in entirely — arming is refused
unless at least one passkey is both enrolled and usable against the current RP id, and removing
the last passkey turns the requirement back off automatically. Even so, keep the `.env` switch in
mind before arming it: if every enrolled authenticator is ever lost while it's armed, set

```ini
TMUXIFIER_PASSKEY_ONLY=off
```

in `.env` and restart the service to force password/OIDC sign-in back on. This is the only
recovery path — there is no admin override reachable from the UI once you're signed out.

## SSH access to your boxes (passwordless)

Tmuxifier stores no SSH keys. It runs the system `ssh` client as the **service user**
(`tmuxifier` in the sample unit, with `HOME=/home/tmuxifier`) and uses that account's `~/.ssh`.
Run the commands in this section as that user (`sudo -iu tmuxifier`). For connections to stay
passwordless, that account needs a private key the boxes trust. Use a **dedicated management key
with no passphrase** so the unattended service can authenticate without an agent. This key can
reach every box in your fleet, so treat it as a high-value secret.

**1. Put the key in the service user's `~/.ssh` on the Tmuxifier host.** Either generate a fresh
dedicated key on the host, or upload an existing one from your workstation:

```bash
install -d -m 700 ~/.ssh      # already there if you did step 3 of "Install the service"

# Option A: generate a fresh dedicated key on the host (no passphrase):
ssh-keygen -t ed25519 -N '' -f ~/.ssh/id_ed25519 -C tmuxifier

# Option B: upload an existing management key from your workstation instead. Nobody can
# ssh in as the service user (step 4 of "Install the service"), so land the file in your own
# account first, then install it from an admin shell:
#   scp ~/.ssh/id_ed25519 <you>@<tmuxifier-host>:/tmp/id_ed25519
#   sudo install -m 600 -o tmuxifier -g tmuxifier /tmp/id_ed25519 /home/tmuxifier/.ssh/id_ed25519
#   rm /tmp/id_ed25519
chmod 600 ~/.ssh/id_ed25519
```

If you uploaded only the private key, recreate its public half:
`ssh-keygen -y -f ~/.ssh/id_ed25519 > ~/.ssh/id_ed25519.pub`.

**2. Authorize the public key on each box** (repeat per box):

```bash
ssh-copy-id -i ~/.ssh/id_ed25519.pub user@box
```

**3. Confirm a passwordless connection** from the service user's shell (Tmuxifier runs the exact
same `ssh`, so if this works, adding the box in the UI will too):

```bash
ssh user@box 'tmux -V'   # connects with no password prompt
```

Optional but handy: define hosts in `~/.ssh/config` (per-host `User`, `IdentityFile`,
`ProxyJump`). Tmuxifier itself never reads or imports that file — but the `ssh` binary it shells
out to does, so you can add a box using its short `Host` alias as the hostname and ssh resolves
the rest. (The only import Tmuxifier has is the box-list JSON produced by the export button.)

> **Passphrases & agents:** a systemd service can't type a passphrase interactively. Prefer the
> passphrase-free key above, or run an `ssh-agent` the service can reach (set `SSH_AUTH_SOCK` in
> the unit and load the key on boot). Harden the key on the boxes where you can (`from=`
> restrictions, a dedicated account) and keep `~/.ssh` at `700`, the private key at `600`.
> The sandboxed unit binds no agent socket, and its private `/tmp` and hidden `/run/user` would
> not show one, so the passphrase-free key is the path this guide covers.

## Proxmox API token (optional)

Tmuxifier can provision **and manage the lifecycle of** Proxmox containers and VMs over the PVE
HTTP API (a VM is cloned from a template VM you prepare). Create a **privilege-separated** API token
(full walkthrough in [proxmox.md](proxmox.md#proxmox-provisioning)) and grant it enough to cover
both:

- **Provisioning:** `Datastore.AllocateSpace` / `Datastore.Audit` (container create) plus `Sys.Audit`
  so the node/storage/bridge pickers populate. Provisioning a VM needs the clone, config and guest
  agent privileges that [proxmox.md](proxmox.md#proxmox-provisioning) lists, and a template VM made
  by its [template recipe](proxmox.md#preparing-a-vm-template).
- **Lifecycle:** `VM.Audit` / `Sys.Audit` for the linked-guest inventory and state,
  `VM.PowerMgmt` for Start / Shutdown / Stop / Reboot, and `VM.Allocate` for guest deletion
  (deprovision). These are the same for a container and a VM.

In a lab the built-in **`PVEVMAdmin` + `PVEAuditor`** roles cover all of the above; for production,
define a custom role granting only those privileges on only the paths the token needs. Lifecycle
control applies **only to verified linked guests** — provisioned boxes link automatically,
any other box is linked by hand in **Edit box → Proxmox association**, and importing boxes never
restores that link. A linked box's state comes from a **live PVE confirmation**: a guest PVE
reports stopped shows a grey **Stopped** panel instead of a dead terminal, while a PVE lookup failure
never masks an SSH outage (reachability still comes from SSH). **Deprovision** gracefully shuts the
guest down, destroys it and its attached volumes, keeps independent backup archives, then removes
the local box; lifecycle and provision jobs are recorded in the hub's **Activity** tab and in
`data/proxmox-lifecycle-jobs.json`. The token, any SSH management keys, and the optional root password
are encrypted at rest in `data/proxmox.json` and never sent to the browser.

## Publishing the Android app (optional)

The Android companion app (see [the Android app guide](android-app.md)) is distributed by your
own instance: **Settings → Devices** shows a download link as soon as a file exists at
`data/app/tmuxifier-console.apk`. `data/` is gitignored, so a fresh clone has none and that link
is absent until you put one there. Three ways, cheapest first.

**Fetch the published build** — one command, no toolchain:

```bash
npm run fetch-apk
```

It downloads the APK attached to the matching GitHub release into `data/app/`, verifying a
digest pinned in `scripts/fetch-apk.mjs` before the file is moved into place (the same
streamed, temp-then-rename path the whisper model uses). The link appears immediately — no
restart, since the route reads the file per request.

**Or install from Play** — the app is on a permanent [internal testing
track](https://play.google.com/apps/internaltest/4701129402312577506) and auto-updates there.
Nothing in the build is instance-specific, so it reaches whichever server you pair it with; you
do not need a published APK on your own host at all if this is how your phones get it.

**Or build it yourself** — the option that trusts no binary, and the one to use if you have
modified the app. Either press **Settings → Devices → Build app** (it runs Gradle on this host
with the toolchain below) or run the steps by hand. A one-time toolchain install plus one Gradle
run; any Linux box with ~5 GB free disk and ~3 GB RAM works, the Tmuxifier host itself is fine.

Without `android/keystore.properties`, Build app switches to a **debug-signed** build
(installable); a hand-run `assembleRelease` without it produces an **unsigned** APK that Android
refuses to install, so the hand steps below create the keystore first. Android also refuses to
update across a change of signing key — a phone holding the Play build must uninstall before
taking a locally-built one, and vice versa. Pick one source per phone.

**On the sandboxed unit** Build app does not run Gradle inside the sandbox: Gradle writes
`android/` and `~/.gradle`, which the sandbox keeps read-only or hides. It runs Gradle as a
transient service of the service user's own systemd manager, which is what the unit's "host
access" block is for. That build gets the service user's own environment, not the service's, so
point Gradle at the SDK with `android/local.properties` (copied from
`local.properties.example`, as below), not with `ANDROID_HOME` in the unit. Without the block,
Build app ends with `the APK build needs the unit's "host access" block. Build by hand: cd android && ./gradlew --no-daemon assembleRelease`;
the steps below are that hand build.

In the block below, run the `apt-get` install and everything that touches `/opt/android-sdk` as
root (with `sudo`), and everything from `cd android` on as the service user. If Gradle later
reports that it cannot write to the SDK folder, give the service user ownership of it.

```bash
# One-time toolchain (JDK 17 + Android SDK + Gradle; a few GB of downloads)
apt-get install -y openjdk-17-jdk-headless unzip
mkdir -p /opt/android-sdk/cmdline-tools
curl -fL -o /tmp/clt.zip https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip
unzip -q /tmp/clt.zip -d /opt/android-sdk/cmdline-tools
mv /opt/android-sdk/cmdline-tools/cmdline-tools /opt/android-sdk/cmdline-tools/latest
rm /tmp/clt.zip
yes | /opt/android-sdk/cmdline-tools/latest/bin/sdkmanager --licenses > /dev/null
/opt/android-sdk/cmdline-tools/latest/bin/sdkmanager "platform-tools" "platforms;android-36" "build-tools;35.0.0"
# No standalone Gradle: the committed wrapper (android/gradlew) downloads 8.13 itself on first run.

# Project setup (first time only)
cd android
cp local.properties.example local.properties        # points sdk.dir at /opt/android-sdk

# Signing keystore (first time only), then fill the passwords you chose into
# keystore.properties (copied from its .example):
mkdir -p keystore
keytool -genkeypair -v -keystore keystore/release.jks -alias tmuxifier \
  -keyalg RSA -keysize 4096 -validity 10000
cp keystore.properties.example keystore.properties   # then edit it
# BACK UP keystore/release.jks + keystore.properties together, off this host —
# losing them breaks update-in-place installs forever.

# Build and publish — the download link appears immediately, no restart needed
./gradlew assembleRelease
mkdir -p ../data/app
cp app/build/outputs/apk/release/app-release.apk ../data/app/tmuxifier-console.apk
```

Once the toolchain above is installed, you never need the last block again: **Settings →
Devices → Build the app on the server** runs the same Gradle build as a background job
(pollable, single-flight, recorded in `data/apk-build-jobs.json`) and publishes the result
itself. Without `keystore.properties` it falls back to a debug-signed build — installable,
but switching to a proper release signature later requires a one-time uninstall on phones.
It **overwrites** `data/app/tmuxifier-console.apk`: if that file is the Play-signed build
(`android/README.md`, § Play Store), pressing Build app replaces it with one signed by your
own key, and phones that installed from the link must uninstall before they can update.

On the phone: open the dashboard in the browser (signed in), **Settings → Devices →
Download the Android app**, install (Play Protect challenges a sideloaded app once — "More
details → Install anyway"), then **Pair new device**. Updating the app later is just
`./gradlew assembleRelease` and the same `cp` — installed phones update in place from the
same link.

**Unless you also distribute through Play.** Play App Signing re-signs the app with a key
Google holds, so a locally built APK — signed with your *upload* key — can no longer be
installed over a Play install, in either direction. Once a phone has the Play build, keep the
download link on the same signature by publishing the **Play-signed universal APK** (Play
Console → App bundle explorer → Downloads) to `data/app/tmuxifier-console.apk` instead of a
local `assembleRelease` output, and ship updates by uploading a new bundle to the testing
track. See [`android/README.md`](../android/README.md) § *Play Store (internal testing
track)*. This affects only instances that opted into Play; a purely self-hosted install keeps
the simple loop above.

Push notifications are optional and separate: set `TMUXIFIER_FCM_APP_CONFIG` and
`TMUXIFIER_FCM_CREDENTIALS` per the Firebase walkthrough in
[`android/README.md`](../android/README.md). Nothing is baked into the APK, so the app you
just built works with any Firebase project, or none. Under the sandboxed unit both settings
must name files inside the repo folder, for example under `data/` (see [Settings that name a
file](#settings-that-name-a-file)).

## Install the service

The repo ships a sandboxed unit, `deploy/tmuxifier.service`, and a companion,
`deploy/tmuxifier.tmpfiles.conf`. The unit runs the server as a dedicated user under a systemd
sandbox, and it sets `TMUXIFIER_HOST_RUNNER=user-manager` itself (set it in the unit, not in
`.env`). Two things have to run outside the sandbox, so they run as transient services of that
user's own systemd manager: the **Host Shell** (a terminal on this machine, where `sudo` has to
work) and the **Android build**. A marked block in the unit, "host access", is what reaches that
manager; [Running without host access](#running-without-host-access) shows how to remove it.

Read the unit's own comments before you install it. Each directive that is load-bearing, and
each one that is deliberately absent, says why.

Steps 1 to 4 prepare the machine. [First-time setup](#first-time-setup) and
[SSH access to your boxes](#ssh-access-to-your-boxes-passwordless) then put the checkout and the
key in place, and steps 5 to 8 finish. The order matters: the unit binds paths into the sandbox
when it starts, and it does not start if one it needs is missing.

**1. Create the user, with a password.**

```bash
sudo useradd -m -s /bin/bash tmuxifier
sudo passwd tmuxifier
sudo usermod -aG sudo tmuxifier      # the group is called wheel on Fedora and RHEL
```

Give the user a `sudo` password and keep it that way. The Host Shell is this user's shell, and
the server can type into it, so passwordless `sudo` would hand root back to the server. For the
same reason use `sudo` for a single command where you can, and `exit` any root shell you open
with `sudo -i` when you are done: a root pane left open is root for the server. The one
exception worth making is a sudoers line for exactly one command, so that you (or a deploy
recipe) can restart the service without a password. A server restarting itself gains nothing.
Check the path with `command -v systemctl`, and validate the file before it goes live:

```bash
echo 'tmuxifier ALL=(root) NOPASSWD: /usr/bin/systemctl restart tmuxifier' > /tmp/tmuxifier-restart
sudo visudo -cf /tmp/tmuxifier-restart && sudo install -m 440 -o root -g root /tmp/tmuxifier-restart /etc/sudoers.d/tmuxifier-restart
rm /tmp/tmuxifier-restart
```

**2. Enable lingering.**

```bash
sudo loginctl enable-linger tmuxifier
```

This is required. The Host Shell runs as a service of this user's own systemd manager, and
without lingering that manager is not started at boot, or while nobody is logged in.

**3. Create the home directories the unit binds.**

```bash
sudo install -d -m 700 -o tmuxifier -g tmuxifier \
  /home/tmuxifier/.ssh /home/tmuxifier/.tmuxifier-agent /home/tmuxifier/.tmuxifier-uploads
```

They must exist **before the service starts**. The unit binds them into the sandbox at start,
and a directory created later is not visible to the service until you restart it. `~/.ssh` is
bound without a `-` in the unit, so the service does not start at all without it.

**4. Refuse ssh logins as this user.** The rule is one line, `DenyUsers tmuxifier`, in a drop-in
file. Write it, check the configuration, then reload sshd:

```bash
echo 'DenyUsers tmuxifier' | sudo tee /etc/ssh/sshd_config.d/10-tmuxifier.conf
sudo sshd -t && sudo systemctl reload ssh      # the unit is called sshd on Fedora and RHEL
```

Why: the server can write `~/.ssh` (ssh appends to `known_hosts` there), so it can write
`~/.ssh/authorized_keys`. Without this rule a compromised server could authorize its own key and
log in to the host as the service user, outside the sandbox. The rule stops only sshd; you still
become the user from an admin shell with `sudo -iu tmuxifier`. Debian and Ubuntu read
`/etc/ssh/sshd_config.d/*.conf`. If your `sshd_config` has no `Include` for that directory, put
the line in `sshd_config` itself, above any `Match` block.

Now do [First-time setup](#first-time-setup) and
[SSH access to your boxes](#ssh-access-to-your-boxes-passwordless) as the service user, then
come back for step 5.

**5. Finish the checkout.** Give it to the service user and create the two directories the unit
binds inside it:

```bash
sudo chown -R tmuxifier:tmuxifier /opt/tmuxifier      # changes nothing if you cloned as that user
sudo -u tmuxifier mkdir -p -m 700 /opt/tmuxifier/data
sudo -u tmuxifier mkdir -p /opt/tmuxifier/vendor/whisper    # only if you will use the in-app voice install
```

`data/` is listed in the unit without a `-`, so the service does not start without it.
`vendor/whisper` is listed with one: a missing directory is skipped, and the in-app voice
install then has nowhere to write. If you create it later, restart the service. Because the
service user owns the checkout, you update and build as that user (see
[Updating an existing deployment](#updating-an-existing-deployment)).

**6. Create the tmux socket directory.** The Host Shell's tmux server runs outside the service,
and the unit binds the directory holding its socket, `/tmp/tmux-<uid>`, into the sandbox. That
directory has to exist before the service starts, and the tmpfiles entry makes it, now and at
every boot. Its final `-` keeps the periodic `/tmp` cleaner out of it. Without this step the Host
Shell cannot be attached, and it prints one of the lines listed under
[Lines you may meet](#lines-you-may-meet).

```bash
SVC_USER=tmuxifier; SVC_HOME=/home/tmuxifier; REPO=/opt/tmuxifier    # REPO is the checkout; steps 6 and 7 use these
SVC_UID=$(id -u "$SVC_USER")

sed -e "s/tmux-1001/tmux-$SVC_UID/" -e "s/ tmuxifier tmuxifier -\$/ $SVC_USER $SVC_USER -/" \
  "$REPO/deploy/tmuxifier.tmpfiles.conf" | sudo tee /etc/tmpfiles.d/tmuxifier.conf > /dev/null
sudo systemd-tmpfiles --create /etc/tmpfiles.d/tmuxifier.conf
```

Do not set `TMUX_TMPDIR` for the service. The Host Shell's tmux server does not inherit the
service's environment, so a relocated socket directory would split the server's attach from the
session.

**7. Install the unit.** The unit's own header lists the places to change. `tmuxifier` is also
part of paths and file names (`.tmuxifier-agent`, `tmuxifier.tmpfiles.conf`), so a blind search
and replace corrupts them. Change exactly these:

- `User=`, the user name;
- `/home/tmuxifier`, the user's home, in `HOME=` and in the four home binds;
- `/opt/tmuxifier`, your install path, in `WorkingDirectory=`, `ExecStart=`, `ReadWritePaths=`
  and `Documentation=`;
- `1001`, the user's uid (`id -u`), in the two `user@1001.service` lines of `[Unit]`, in the
  `/run/user/1001` paths and in the `/tmp/tmux-1001` path;
- the node path in `ExecStart=`, if it is not `/usr/bin/node`.

The uid is the one that usually differs. This copies the unit with exactly those places
substituted (it changes nothing when you kept the defaults for the user, home and path). Set the
variables from step 6 again if you opened a new shell:

```bash
sed -e "s|^User=tmuxifier|User=$SVC_USER|" \
    -e "s|/home/tmuxifier|$SVC_HOME|g" \
    -e "s|/opt/tmuxifier|$REPO|g" \
    -e "s/1001/$SVC_UID/g" \
  "$REPO/deploy/tmuxifier.service" | sudo tee /etc/systemd/system/tmuxifier.service > /dev/null
grep -n "$SVC_UID" /etc/systemd/system/tmuxifier.service     # the uid lines you expect
command -v node                                              # if not /usr/bin/node, edit ExecStart=
```

**8. Start it.** The checkout needs its `.env` and a built `dist/` (First-time setup), and the
service user needs its key in `~/.ssh` (SSH access):

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now tmuxifier
systemctl status tmuxifier
```

`HOME` is set in the unit (not via `.env`) so the `ssh` child processes can find `~/.ssh`.
The app reads `.env` itself; secrets are deliberately **not** placed in the process
environment, so they are not inherited by the `ssh`/`tmux` children.

### Verify

Check what the running process is, then what systemd scores it:

```bash
P=$(systemctl show tmuxifier -p MainPID --value)
grep -E 'Uid|NoNewPrivs|CapBnd|Seccomp:' /proc/$P/status   # Uid not 0, NoNewPrivs 1, CapBnd all zeros, Seccomp 2
systemd-analyze security tmuxifier | tail -1                # 1.6 for the shipped unit
```

The shipped unit measured **1.6 OK** (on systemd 259). The root unit this guide used to ship
scores 9.4 UNSAFE.

Then confirm the service answers. Derive the URL the server actually binds to from your own
config (scheme from TLS, host/port from `.env`) so the check always hits the
deployed bind address, not loopback, which won't answer when `TMUXIFIER_BIND`
is a routable address. Run it as the service user, from the checkout: it reads `.env`.

```bash
BASE="$(node -e "import('./src/server/config.js').then(({loadConfig})=>{const c=loadConfig();process.stdout.write(((c.tlsCert&&c.tlsKey)?'https':'http')+'://'+c.bindAddress+':'+c.port)})")"
curl -sk -o /dev/null -w '%{http_code}\n' "$BASE/"        # 200
curl -sk -o /dev/null -w '%{http_code}\n' "$BASE/api/me"  # 401 until you log in
```

Finally open the **Host Shell** in the browser. `id` should name the service user, not root.
`sudo -i` should ask for that user's password and then give you root; `exit` that root shell
at once, and never leave one open in the Host Shell (see [Limits to know](#limits-to-know)).
After `sudo systemctl restart tmuxifier` (a single command, no root shell needed) the same
session should still be there when the page reattaches.

### Lines you may meet

Nothing falls back to a shell inside the sandbox, where the file system is read-only and `sudo`
fails. When something is missing, the failing action ends with one line that says what.

| Line | Where | What it means |
| --- | --- | --- |
| `the host runner is not reachable: enable lingering for the service user (loginctl enable-linger) and keep the "host access" block in the unit` | the Host Shell terminal, and the ✎ install actions on the Host Shell | The service cannot reach the user's systemd manager: lingering is off (step 2), or the host access block was removed. If you removed it on purpose, this is the expected line. |
| `the tmux socket directory is not visible to the service: create it (docs/DEPLOY.md, "Install the service") and restart the service` | the Host Shell terminal | The session was started, but the service cannot see it: step 6 was skipped, or the directory was created after the service started. Do step 6, then restart the service. |
| `the Host Shell session could not be started, or exists but is not visible to the service: check the tmux socket directory bind and its tmpfiles entry (docs/DEPLOY.md, "Install the service"), then restart the service` | the Host Shell terminal | The same cause as the line above, or the session failed to start (the reason is in `journalctl -u tmuxifier`). Check that `/tmp/tmux-<uid>` exists and is owned by the service user, and that the unit binds that same directory with `BindPaths=-/tmp/tmux-<uid>`; then restart the service. |
| `cmake is not installed. Install it as root, then retry: apt-get install -y cmake` | the failed voice install job (Settings → Voice) | A server that is not root never runs `apt-get`. Install `cmake` as root, then run the install again. |
| `the APK build needs the unit's "host access" block. Build by hand: cd android && ./gradlew --no-daemon assembleRelease` | the failed Build app job (Settings → Devices) | The host access block is missing. Build by hand (see [Running without host access](#running-without-host-access)). |
| `The Host Shell user is not root: install the missing package as root (zsh, git, curl), then retry.` | the Host Shell's ✎ dialog, after choosing a shell framework | A package the framework installer needs is missing (the line names `zsh`, `git` and `curl`), and only root can install it. Install it as root, then retry. |

## What the sandbox protects

### What the unit lets through

The unit makes the file system read-only (`ProtectSystem=strict`) and opens only what the server
needs:

- **Writable:** `/opt/tmuxifier/data`; `/opt/tmuxifier/vendor/whisper`, if it existed when the
  service started; `~/.ssh` (ssh appends to `known_hosts`, and `ssh-keygen -R` rewrites it by
  rename, so the directory, not the file, has to be writable); `~/.tmuxifier-uploads`; the Host
  Shell's tmux socket directory, `/tmp/tmux-<uid>`; and the service's own private `/tmp`.
- **Read-only:** `~/.tmuxifier-agent`, `~/.codex/auth.json` when present, and the rest of the
  checkout, including `.env`, `config.json`, `tls/`, `dist/` and `node_modules/`. The server
  process itself cannot rewrite its code or its configuration files, but it can write
  `vendor/whisper`, which holds a binary it runs; what a compromised server can do through the
  Host Shell is in the table below.
- **Not visible:** everything else in the service user's home (`ProtectHome=tmpfs`).

The unit also sets `NoNewPrivileges=true`, `PrivateTmp=true`, `PrivateDevices=true`, an empty
`CapabilityBoundingSet=` and `AmbientCapabilities=`, `SystemCallFilter=@system-service`,
`RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK` and `ProtectProc=invisible`.
`AF_NETLINK` is there because `os.networkInterfaces()` throws without it. `MemoryDenyWriteExecute`
is left out on purpose: it kills Node at start.

### What it protects against

The sandbox contains *partial* compromises well: an arbitrary file read or write, a path
traversal, an argument injected into a child process, a hostile build step or dependency script.
Those are stopped at `data/` and `~/.ssh` (the other writable paths above included).

Against *full* code execution in the server it changes the result on the host, not on the fleet:

| A compromised server can… | Host access block present | Block removed |
| --- | --- | --- |
| become root on the host | only by capturing the sudo password as the operator types it, or by typing into a pane that is already root | no |
| run code unconfined as the service user | yes, by typing into the Host Shell (by design) | no |
| change its own code or config | through the Host Shell, when the service user owns the checkout | no |
| read the rest of the service user's home (agent logins, shell history) | through the Host Shell | no |
| use the fleet SSH key, the sealed secrets, the Proxmox token | yes | yes |

**Full code execution in the server is still the fleet.** The last row is why this is a first
step and not the last one. Root on a box that hosts the Tmuxifier machine (a hypervisor in the
box list) is a way back to the host that no unit file can close.

### Limits to know

- **The sudo password passes through the server.** When you type it into the browser's Host
  Shell, it travels through the server. That is the first row of the table.
- **A root shell left open is root for the server.** The server can type into any pane, so a
  pane that is already root is the table's other route to root. Use `sudo` for a single command
  where you can, and when you open a root shell with `sudo -i`, `exit` it when you are done. The
  Host Shell's tmux session survives restarts, so a forgotten root shell stays open.
- **The server can write `~/.ssh`,** `authorized_keys` included. The `DenyUsers` rule from step 4
  is what stops that becoming a login to the host as the service user.
- **The server can write `vendor/whisper`** when the directory existed at start. If you later run
  `npm run setup-voice` by hand, you run a tree the server could have altered.
- **The sandbox does not filter network traffic.** The server has to reach arbitrary boxes and
  service tiles.
- **A recreated agent directory goes unseen.** The server sees `~/.tmuxifier-agent` through a
  bind made when the service starts. If you delete and recreate that directory, the server keeps
  reading the old one, and the Host Shell's agent state goes stale until you restart the service.
  The agent hook never deletes the directory, only creates it, so only an `rm -r` of yours does
  this.
- **The Android build runs outside the sandbox,** as the service user, with that user's own
  environment and not the service's. Point Gradle at the SDK with `android/local.properties`,
  not with `ANDROID_HOME` in the unit.

### Settings that name a file

A setting whose value is a path must name a file **inside the repo folder**. The sandbox shows
the server the repo folder and the few parts of the service user's home listed under
[What lives where](#what-lives-where); a path anywhere else under a home directory is hidden.
That covers `TMUXIFIER_TLS_CERT` and `TMUXIFIER_TLS_KEY` (`tls/` is the usual place),
`TMUXIFIER_FCM_CREDENTIALS` and `TMUXIFIER_FCM_APP_CONFIG` (for example under `data/`),
`TMUXIFIER_WHISPER_BIN` and `TMUXIFIER_WHISPER_MODEL`, `TMUXIFIER_SSH_CONFIG` and
`TMUXIFIER_PVE_DEFAULT_PUBKEY`. Leave `TMUXIFIER_DATA_DIR` and `TMUXIFIER_CONTROL_DIR` at their
defaults: the unit makes only `<repo>/data` writable. This is the rule the self-contained
principle already states, and a root install without the sandbox is not limited by it.

## Running without host access

A deployment that does not want the Host Shell can remove the host access block and get a server
with no way to run anything outside the sandbox. In `/etc/systemd/system/tmuxifier.service`,
delete every line from the one that contains `host access: BEGIN` through the one that contains
`host access: END`:

```text
# --- host access: BEGIN (delete through END, and the two user@ lines of [Unit], for a server with no way out; the Host Shell and the APK build stop working) ---
# --- host access: END ---
```

Also delete the two `user@<uid>.service` lines in `[Unit]` (`After=` and `Wants=`) and the
comment above them. Then `sudo systemctl daemon-reload` and `sudo systemctl restart tmuxifier`.

What stops working is the Host Shell and the in-app APK build:

- Opening the Host Shell prints the `the host runner is not reachable: …` line from the table
  above and closes. The unit, not a setting in the app, decides this: nothing in Settings turns
  the Host Shell back on.
- Build app ends with the `the APK build needs the unit's "host access" block. …` line. Build by
  hand, as the service user from an ordinary shell (`sudo -iu tmuxifier`):

  ```bash
  cd /opt/tmuxifier/android && ./gradlew --no-daemon assembleRelease
  ```

  Then publish the APK as under [Publishing the Android app](#publishing-the-android-app-optional).

The rest of the server (boxes and their terminals, Fleet Command, setup jobs, Proxmox and NetBox,
voice dictation) runs inside the sandbox and never used the host runner. Voice has a by-hand
route too: `npm run setup-voice`, run as the service user from an ordinary shell, builds
whisper.cpp and the model into `vendor/whisper` without going through the server. The in-app
voice install does not depend on the block either; it needs `cmake` installed beforehand and
`vendor/whisper` to exist when the service starts.

## Moving a root install

An install that runs as root keeps working without any of this (see [Updating an existing
deployment](#updating-an-existing-deployment)). Moving to the sandboxed unit is opt-in. Nothing
is moved, only copied, until the cutover, and the old unit stays in place for rollback.

**Before the cutover** (the old service keeps running):

1. Do steps 1 to 4 of [Install the service](#install-the-service): the user, a password,
   lingering, its home directories and the sshd rule.
2. Copy the SSH identity into the service user's `~/.ssh`. It is the same key, so no box
   changes. Use your own key file names; the loop skips what does not exist.

   ```bash
   for f in id_ed25519 id_ed25519.pub known_hosts config; do
     sudo test -f "/root/.ssh/$f" && sudo install -m 600 -o tmuxifier -g tmuxifier "/root/.ssh/$f" "/home/tmuxifier/.ssh/$f"
   done
   ```

   If `config` names paths under `/root` (`IdentityFile`, `Include`), change them to the new home.
3. Copy what you use in the Host Shell from root's home into `/home/tmuxifier`, then
   `sudo chown -R tmuxifier:tmuxifier /home/tmuxifier`: shell rc files, agent settings and
   logins (`~/.claude`, `~/.codex`), git and `gh` credentials, the Gradle cache. Fix absolute
   `/root` paths inside what you copied. The Claude Code hooks and voice link you installed from
   the Host Shell's ✎ dialog went into root's home: tick them again after the move so they land
   in the new account.
4. Find every setting in `.env` (or `config.json`) that names a file by a path outside the repo
   folder, copy each file into the repo folder (see [Settings that name a
   file](#settings-that-name-a-file)), and change the setting to the new path. Typical ones are
   the FCM files and TLS files kept under root's home. Write the new path relative to the repo
   folder (`./data/fcm-service-account.json`, as `.env.example` does) so it survives a copy of the
   checkout. The old service can still read the new paths, so rollback keeps working.

**The cutover** (with no setup, provision, lifecycle, fleet, voice-install or apk-build job
running: a restart interrupts them):

```bash
sudo systemctl stop tmuxifier
sudo cp /etc/systemd/system/tmuxifier.service /root/tmuxifier.service.root   # the old unit, for rollback

# The checkout must be outside /root and /home. If yours is under one, copy it (the target must
# not exist yet) and leave the original for rollback. If it is already outside both, skip the copy.
sudo cp -a /root/tmuxifier /opt/tmuxifier
```

Then steps 5 to 8 of Install the service (ownership, `data/` and `vendor/whisper`; the tmux
socket directory; the unit; start), and [Verify](#verify). Sign in, open a box terminal and the
Host Shell, and change nothing else until those work.

The Host Shell you had was a tmux session in root's tmux server. The cutover does not kill it,
but the browser's Host Shell now attaches the service user's own tmux, so the old session is
reachable only from a root shell (`sudo tmux attach -t =local`) until you close it.

**Rollback** is one unit-file swap:

```bash
sudo systemctl stop tmuxifier
sudo cp /root/tmuxifier.service.root /etc/systemd/system/tmuxifier.service
sudo systemctl daemon-reload
sudo systemctl start tmuxifier
```

The old unit runs as root again and can read everything the service user owned; root's own SSH
files were never removed. If you copied the checkout, the old unit runs the original, which does
not have what changed on the new side. Files the root service writes are owned by root, so before
you try the sandboxed unit again run `sudo chown -R tmuxifier:tmuxifier /opt/tmuxifier`.

After a week without a rollback, remove root's copies of the key and the agent logins, if nothing
else uses them, so each exists in one place.

## Updating an existing deployment

```bash
cd /opt/tmuxifier
git pull
npm install          # only needed if dependencies changed
npm run build        # rebuild the web bundle
sudo systemctl restart tmuxifier
```

On the sandboxed unit, run everything except the restart as the service user (it owns the
checkout). The restart needs your own `sudo`, or the sudoers line from step 1 of
[Install the service](#install-the-service).

`.env`, `tls/`, and `data/` are gitignored, so `git pull` never touches your secrets or state.

**An install that runs as root keeps working.** The unit you installed is a copy in
`/etc/systemd/system/`, `git pull` does not touch it, and without
`TMUXIFIER_HOST_RUNNER=user-manager` the server runs everything as it always did. Do not copy the
new `deploy/tmuxifier.service` over a root install's unit: it names a user your host does not
have. One thing is different for everyone after an update: the Host Shell's shell choice (✎ in
the sidebar) is saved in `data/local-shell.json` instead of `config.json`, and a `localShell`
already in `config.json` applies until the first save.

## Shipping changes (for developers)

When making changes to push back to the repo:

```bash
npm version patch --no-git-tag-version # bump package.json + package-lock.json by 0.0.1
npm run build                        # rebuild the web bundle
sudo systemctl restart tmuxifier     # restart to pick up the new bundle
systemctl status tmuxifier           # confirm the service is healthy
# Health check against the deployed bind address (derived from your config):
BASE="$(node -e "import('./src/server/config.js').then(({loadConfig})=>{const c=loadConfig();process.stdout.write(((c.tlsCert&&c.tlsKey)?'https':'http')+'://'+c.bindAddress+':'+c.port)})")"
curl -sk -o /dev/null -w '%{http_code}\n' "$BASE/"  # 200
```

If everything checks out, commit and push:

```bash
git add -A
VERSION="v$(node -p "require('./package.json').version")"
test "$(node -p "require('./package-lock.json').version")" = "${VERSION#v}"
test "$(node -p "require('./package-lock.json').packages[''].version")" = "${VERSION#v}"
git commit -m "feat(…): description" # conventional-commit style
git tag -a "$VERSION" -m "$VERSION"  # tag must match the package/lockfile version
git push origin main "$VERSION"
gh release create "$VERSION" --title "$VERSION" --notes "See commit history for changes."
test -n "$(git ls-remote --tags origin "$VERSION")"
test "$(gh release view "$VERSION" --json tagName --jq .tagName)" = "$VERSION"
```

## Changing the password later

```bash
npm run set-password        # rewrites the hash in ./.env, keeps the existing cookie secret
sudo systemctl restart tmuxifier
```

On the sandboxed unit, run `npm run set-password` as the service user: `.env` has to stay owned by
it, and the sandbox keeps the server itself from rewriting that file.

Keeping the cookie secret stable means existing logins survive a password change. See
[configuration.md](configuration.md) for the full configuration reference and the
[README's Security section](../README.md#security) for the security model.
