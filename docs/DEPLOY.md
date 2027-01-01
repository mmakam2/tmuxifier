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
steps 5 to 9 of Install the service (the checkout's last directories, the tmux socket directory,
the unit, start, and the check that the fleet key does not open this host).

## What lives where

| Path | Tracked in git? | Contents |
| --- | --- | --- |
| `.env` | no (gitignored) | All `TMUXIFIER_*` config, incl. password hash + cookie secret (mode `0600`) |
| `config.json` | no (gitignored) | Optional camelCase alternative to `.env`. The server never writes it |
| `tls/` | no (gitignored) | `cert.pem` / `key.pem` for HTTPS (private key stays out of git) |
| `data/` | no (gitignored) | `boxes.json`, `known_hosts` (under the sandboxed unit, the server's own SSH known hosts, with ssh-keygen's backup `known_hosts.old`), `fleet-jobs.json` (Fleet Command history), `proxmox.json` (encrypted Proxmox host/key/preset profiles), `netbox.json` (NetBox settings with an encrypted API token), **`services.json`** (standby-dashboard service tiles; a credentialed tile's secret, i.e. a Pi-hole app password or a TrueNAS/UniFi/Immich API key, is encrypted), **`github-accounts.json`** (connected GitHub accounts, each app's private key encrypted), `github-box-repos.json` (which GitHub repos each box may reach; names, no secret), `provision-jobs.json` (provision history), `setup-jobs.json` (server-side box setup job history), `proxmox-lifecycle-jobs.json` (container and VM power, deprovision and re-address job history), `voice.json` (voice enable flag + selected model), `voice-jobs.json` (whisper install job history), `local-shell.json` (the Host Shell's shell framework choice: none, Oh My Zsh or Oh My Bash), `health-events.json` (in-app health event log), `sessions.json` (browser sessions, as SHA-256 digests; delete it and restart to sign every browser out), `auth-state.json` (the logout record of earlier releases; no longer used, left for a rollback), `passkeys.json` (enrolled WebAuthn credentials and the passkey-only flag; public keys only, so unlike the encrypted files above nothing in it is sealed, though it's still `0600`), scraped service favicons (`data/icons/`), and SSH ControlMaster sockets (`data/cm/`). These are the files an operator is most likely to meet; every file the server keeps there (devices, agent messaging, workers, UI settings and the rest) has a row in [docs/architecture/data-files.md](architecture/data-files.md) |
| `deploy/tmuxifier.service` | yes | Sample systemd unit: a non-root, sandboxed service (no secrets) |
| `deploy/tmuxifier.tmpfiles.conf` | yes | Companion to the unit: creates the Host Shell's tmux socket directory |
| `.env.example` | yes | Template for `.env` |

The sandboxed service also uses a few paths in the service user's home, outside the repo folder.
They are the only parts of that home the unit shows the server:

| Path | Access | Used for |
| --- | --- | --- |
| `~/.ssh` | read-only | the management key and `config`. The server keeps its own `known_hosts` in `data/known_hosts` (see [The server's known_hosts](#the-servers-known_hosts)) |
| `~/.tmuxifier-uploads` | read-write | files pasted or dropped into the Host Shell |
| `~/.tmuxifier-agent` | read-only | the Host Shell's agent state markers |
| `~/.codex/auth.json` | read-only, when present at start | seeding a box with your Codex login (restart the service after `codex login`, see [Limits to know](#limits-to-know)) |

The optional [passkey approval for sudo](#passkey-approval-for-sudo-optional) adds root-owned
files outside both, under `/usr/local/lib`, `/etc` and `/var/lib`; that section lists them.

The [MCP server](mcp.md), when you enroll it, keeps its device token in the home of the account that
runs it, under `~/.config/tmuxifier/`. The server never reads it, so the unit does not bind it in,
and a backup of the repo folder does not hold it: after a restore on another host, enroll again.

**Secrets at rest live in `.env` (password hash, cookie secret, Claude OAuth token) and in four
`data/` files sealed with AES-256-GCM: `proxmox.json`, `netbox.json`, `services.json` and
`github-accounts.json`.** All four derive their key from `TMUXIFIER_COOKIE_SECRET`, so rotating that
secret makes every one of them undecryptable — you must re-enter the Proxmox token/keys/root
password, the NetBox token, and each credentialed service tile's key afterward, and connect each
GitHub account again ([what that takes](github-access.md#limits)). Back up `.env` alongside
`data/`, or the backup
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

### Publishing through a Cloudflare tunnel (recommended)

The recommended way to reach Tmuxifier from anywhere but the host itself is a
[Cloudflare tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/)
(`cloudflared`) in front of a server that stays on loopback:

- **Nothing listens on the network.** `TMUXIFIER_BIND` stays `127.0.0.1` and no TLS keys are
  set; `cloudflared` makes outbound connections only, so the host opens no inbound port and
  the login page is not on your LAN.
- **A real certificate, with nothing to renew.** TLS is Cloudflare's, on a hostname of yours.
- **Passkeys work.** A passkey belongs to a hostname, and an IP address cannot be one
  ([Passkeys and the relying party id](#passkeys-and-the-relying-party-id)).

In the tunnel's public hostname, set the service to `http://127.0.0.1:7437`. Write the address,
not `localhost`: Tmuxifier listens on IPv4 there, and `cloudflared` can resolve `localhost` to
`::1` and find nothing. Then tell Tmuxifier where it is reached:

```ini
TMUXIFIER_BIND=127.0.0.1
TMUXIFIER_BASE_EXTERNAL_URL=tmuxifier.example.com
TMUXIFIER_TRUST_PROXY=true
```

The base external URL marks the session cookie `Secure`, builds the OIDC callback addresses and
gives passkeys their hostname. `TMUXIFIER_TRUST_PROXY` lets the login rate limiter see each
visitor's address and not the tunnel's. The terminal's WebSockets need no setting of their own.

What it costs, stated plainly:

- **Cloudflare sees everything that passes.** TLS ends at Cloudflare, so what you type into a
  terminal and what a box prints back are readable there, a `sudo` password included.
- **The sign-in is the only gate, and it faces the internet.** Use OIDC or a passkey, turn on
  "Require a passkey" once one is enrolled ([authentication guide](authentication.md)), and
  consider a Cloudflare Access policy in front of the hostname as a second gate.
- **Reaching it depends on Cloudflare and on your uplink.** Keep SSH to the host as the way in
  when either is down.

To require post-quantum key agreement on the tunnel's own connections, set
`TUNNEL_POST_QUANTUM=true` for the `cloudflared` service in a systemd drop-in, not on its
`ExecStart` line, which holds the tunnel token:

```ini
# /etc/systemd/system/cloudflared.service.d/post-quantum.conf
[Service]
Environment=TUNNEL_POST_QUANTUM=true
```

Then `sudo systemctl daemon-reload && sudo systemctl restart cloudflared`. It pins the tunnel to
QUIC, with no HTTP/2 fallback, so outbound UDP 7844 must be open; removing the file is the way
back.

Any other TLS-terminating reverse proxy on the same host works the same way (loopback bind, base
external URL, trust proxy). Without one, serve TLS directly:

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

**3. Confirm a passwordless connection** from the service user's shell (Tmuxifier runs the same
`ssh` with the same key and config, so if this works, adding the box in the UI will too; under
the sandboxed unit it keeps its own list of host keys, see [The server's
known_hosts](#the-servers-known_hosts)):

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
define a custom role granting only those privileges on only the paths the token needs. One thing
they do not cover: a VM preset with **Add to HA** also needs `Sys.Console` on `/`
([proxmox.md](proxmox.md#vms-in-proxmox-ha)). Lifecycle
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
modified the app. Either press **Settings → Devices → Build the app on the server** ("Build app" below; it runs Gradle on this host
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
key in place, and steps 5 to 9 finish. The order matters: the unit binds paths into the sandbox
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
with `sudo -i` when you are done: a root pane left open is root for the server. [Passkey approval
for sudo](#passkey-approval-for-sudo-optional), if you add it later, keeps this password as its
fallback and is not passwordless `sudo`: a root-owned helper checks a passkey signature for each
`sudo` itself, and that section says what it does and does not protect. The one
exception worth making is a sudoers line for exactly one command, so that you (or a deploy
recipe) can restart the service without a password. A server restarting itself gains nothing.
Check the path with `command -v systemctl`. Stage the line first in `/etc/sudoers.d/` under a
name with a dot in it (sudo ignores files in that directory whose names contain a dot, so the
staged file is not live yet). Check it, and only if the check passes move it to its final name
(no dot), mode 0440 and owned by root; if the check fails, remove the staged file:

```bash
F=/etc/sudoers.d/tmuxifier-restart
echo 'tmuxifier ALL=(root) NOPASSWD: /usr/bin/systemctl restart tmuxifier' | sudo tee "$F.new" > /dev/null
sudo chown root:root "$F.new" && sudo chmod 440 "$F.new"
if sudo visudo -cf "$F.new"; then sudo mv "$F.new" "$F"; else sudo rm "$F.new"; fi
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
sudo sshd -T | grep -i denyusers               # prints: denyusers tmuxifier
```

If the last command prints nothing, the rule did not take effect (see the `Include` note below).

Why: with the host access block a compromised server runs as the service user through the Host
Shell, so it can write `~/.ssh/authorized_keys`. Without this rule it could authorize its own key
and keep a login to the host that no longer depends on the server. Without the block the server
cannot write that file (the unit binds `~/.ssh` read-only), and the rule is a second lock. The
rule stops only sshd; you still become the user from an admin shell with `sudo -iu tmuxifier`. Debian and Ubuntu read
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

**9. Check that the fleet key does not open this host.** The sandbox does not filter network
traffic, and the server holds the fleet key. If any account on this host lists that key's public
half in its `authorized_keys`, a compromised server can `ssh` to that account from inside the
sandbox, whether or not the host access block is present. In root's own `authorized_keys` that
is root; in the account of a sudo user whose `sudo` asks for a password, it is a shell as that
user, a route to root rather than root. This is likely when the host was
provisioned by Tmuxifier or cloned from a box: the default management key is injected into
every guest Tmuxifier provisions. This prints the `authorized_keys` files that hold one of the
service user's public keys, and nothing when the host is clean:

```bash
for k in $(sudo -u tmuxifier sh -c 'cat /home/tmuxifier/.ssh/*.pub' | awk '{print $2}'); do
  sudo sh -c 'grep -l -F -- "$1" /root/.ssh/authorized_keys* /home/*/.ssh/authorized_keys* 2>/dev/null' _ "$k"
done
```

Remove that key's line from each file it names (if you log in with the same key yourself, give
yourself another key first). Accounts whose home is not under `/home`, and an sshd
`AuthorizedKeysFile` that points elsewhere, are not covered by the command; check those by hand.
The command reads each key's public half (`~/.ssh/*.pub`): a private key with no `.pub` beside it
is not checked, so recreate the public half first (see [SSH
access](#ssh-access-to-your-boxes-passwordless)). For the same reason this host must not be in
its own box list: no box whose host is this machine's name or one of its addresses.

### Verify

Check what the running process is, then what systemd scores it:

```bash
P=$(systemctl show tmuxifier -p MainPID --value)
grep -E 'Uid|NoNewPrivs|CapBnd|Seccomp:' /proc/$P/status   # Uid not 0, NoNewPrivs 1, CapBnd all zeros, Seccomp 2
cat /proc/$P/uid_map                                       # two lines, root and the service user, each ending in 1
systemd-analyze security tmuxifier | tail -1                # 1.4 for the shipped unit
```

The shipped unit measured **1.4 OK** (on systemd 259). A `uid_map` of one line ending in
`4294967295` means the installed unit has no `PrivateUsers=true`, or it did not take effect: [the
way around through `/proc`](#the-way-around-through-proc) is then open. The root unit this guide
used to ship scores 9.4 UNSAFE.

Then confirm the service answers. Derive the URL the server actually binds to from your own
config (scheme from TLS, host/port from `.env`) so the check always hits the
deployed bind address, not loopback, which won't answer when `TMUXIFIER_BIND`
is a routable address. Run it as the service user, from the checkout: it reads `.env`.

```bash
BASE="$(node -e "import('./src/server/config.js').then(({loadConfig})=>{const c=loadConfig();process.stdout.write(((c.tlsCert&&c.tlsKey)?'https':'http')+'://'+c.bindAddress+':'+c.port)})")"
curl -sk -o /dev/null -w '%{http_code}\n' "$BASE/"        # 200
curl -sk -o /dev/null -w '%{http_code}\n' "$BASE/api/me"  # 401 until you log in
```

Run the check from step 9 again: it prints nothing, and no box in the box list is this host.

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
| `the host runner is not reachable: enable lingering for the service user (loginctl enable-linger), keep the "host access" block in the unit, then restart the service` | the Host Shell terminal, and the ✎ install actions on the Host Shell | The service cannot reach the user's systemd manager: lingering is off (step 2), the manager was not running when the service started or has restarted since, or the host access block was removed. Fix the cause, then restart the service. The restart is part of the fix: the unit binds the manager's sockets when it starts, so a socket that was missing then stays missing inside the sandbox until the service restarts. If you removed the block on purpose, this is the expected line. |
| `the Host Shell session was started but is not visible to the service: either its shell exited at once, or the tmux socket directory is not bound into the unit (docs/DEPLOY.md, "Install the service"); fix that and restart the service` | the Host Shell terminal | The session was started, but the service cannot see it. Either the session's shell exited as soon as it started (for example a shell framework choice whose shell is no longer installed, or an rc file that exits: check with `sudo -iu tmuxifier` that the shell stays open), or step 6 was skipped, or the directory was created after the service started (do step 6). Then restart the service. |
| `the Host Shell session could not be started, or exists but is not visible to the service: check the tmux socket directory bind and its tmpfiles entry (docs/DEPLOY.md, "Install the service"), then restart the service` | the Host Shell terminal | The tmux socket directory bind, as in the line above (after the first open, a missing bind prints this line instead), or the session failed to start (the reason is in `journalctl -u tmuxifier`). Check that `/tmp/tmux-<uid>` exists and is owned by the service user, and that the unit binds that same directory with `BindPaths=-/tmp/tmux-<uid>`; then restart the service. |
| `cmake is not installed. Install it as root, then retry: apt-get install -y cmake` | the failed voice install job (Settings → Voice) | A server that is not root never runs `apt-get`. Install `cmake` as root, then run the install again. |
| `the APK build needs the unit's "host access" block. Build by hand: cd android && ./gradlew --no-daemon assembleRelease` | the failed Build app job (Settings → Devices) | The host access block is missing. Build by hand (see [Running without host access](#running-without-host-access)). |
| `The Host Shell user is not root: install the missing package as root (zsh, git, curl), then retry.` | the Host Shell's ✎ dialog, after choosing a shell framework | A package the framework installer needs is missing (the line names `zsh`, `git` and `curl`), and only root can install it. Install it as root, then retry. |
| `sudo: The "no new privileges" flag is set, which prevents sudo from running as root.` (the wording is sudo's and varies) | a `sudo` command typed in the Host Shell | The Host Shell is attached to a tmux server the service did not start: one the service user already had, started from a restricted context (see [Limits to know](#limits-to-know)). End that tmux server from an admin shell outside the Host Shell, `sudo -iu tmuxifier tmux kill-server` (it closes every session in it), then open the Host Shell again: the service starts a fresh one, where `sudo` asks for the service user's password. |

## What the sandbox protects

### What the unit lets through

The unit makes the file system read-only (`ProtectSystem=strict`) and opens only what the server
needs:

- **Writable:** `/opt/tmuxifier/data`; `/opt/tmuxifier/vendor/whisper`, if it existed when the
  service started; `~/.tmuxifier-uploads`; the Host Shell's tmux socket directory,
  `/tmp/tmux-<uid>` (host access block); and the service's own private `/tmp`. The server's
  `known_hosts` is one of the files in `data/`.
- **Read-only:** `~/.ssh` (the key and `config`), `~/.tmuxifier-agent`, `~/.codex/auth.json`
  when present, and the rest of the
  checkout, including `.env`, `config.json`, `tls/`, `dist/` and `node_modules/`. At those
  paths the server process cannot rewrite its code or its configuration files, but it can write
  `vendor/whisper`, which holds a binary it runs; what a compromised server can do through the
  Host Shell is in the table below.
- **Not at its path:** everything else in the service user's home (`ProtectHome=tmpfs`). On
  its own that hides a path and does not put a file out of reach: `PrivateUsers=true` is what
  closes [the way around through `/proc`](#the-way-around-through-proc), for this bullet and the
  two above it.
- **Added by the host access block:** the two sockets of the service user's systemd manager,
  `/run/user/<uid>/bus` and `/run/user/<uid>/systemd/private`, and the tmux socket directory
  `/tmp/tmux-<uid>`. They are the way out of the sandbox. Through the manager's sockets the
  server asks that manager to run a program, and through the tmux socket it reaches the Host
  Shell's tmux server; both run outside the sandbox, as the service user. The manager's sockets
  are bound read-only, which does not stop the server from talking to them.

The unit also sets `NoNewPrivileges=true`, `PrivateTmp=true`, `PrivateDevices=true`, an empty
`CapabilityBoundingSet=` and `AmbientCapabilities=`, `SystemCallFilter=@system-service`,
`RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK`, `ProtectProc=invisible` and
`PrivateUsers=true`. Inside that last one only root and the service user keep their names: a file
of any other user shows as `nobody`, and who may open it does not change.
`AF_NETLINK` is there because `os.networkInterfaces()` throws without it. `MemoryDenyWriteExecute`
is left out on purpose: it kills Node at start.

### What it protects against

The sandbox contains a *partial* compromise that stays on the paths it was given: a path
traversal held under one folder, an argument injected into a child process, a hostile build step
or dependency script that writes where it stands. A write of that kind is stopped at `data/`
(the other writable paths above included). A read is not stopped short of the fleet key: the
server has to read `~/.ssh`, so a read that reaches that folder reaches the private key there.

Nor is a read of the repo folder stopped, so it is worth knowing what one gives:

- **`.env`:** the password hash, the cookie secret, which is the key that opens every sealed
  secret in `data/`, and, when they are set, the Claude OAuth token and an OIDC provider's
  client secret. The cookie secret does not give a browser session. A session is a random value
  the server issued and keeps only as a digest (`data/sessions.json`), so the secret can sign a
  cookie but cannot make one the server knows. The password hash is another matter: it can be
  attacked offline, and in password mode without "Require a passkey" a guessed password is a
  sign-in.
- **`data/`:** the sealed secrets that key opens (the private keys of your GitHub apps among them,
  when accounts are [connected](github-access.md#limits)), and the Firebase service account when push is
  set up.

The MCP server's device token is not among them. It is in the service user's home, under
`~/.config/tmuxifier/`, which the unit hides. Whoever has that token can do what a device can
(Fleet commands on every box, reading panes and typing into them, setup, provisioning, power
actions) from anywhere the app answers, until you revoke it in **Settings → Devices**. It is still
within reach of a read when:

- it is set as `TMUXIFIER_MCP_TOKEN` in `.env`;
- a `data/mcp-token.json` from an earlier release is still there. The MCP server moves it the next
  time it starts, unless the file belongs to another account or the home cannot be written; it then
  says so on stderr and the file stays;
- a copy or a backup of that file is in the repo folder;
- the unit has no `PrivateUsers=true` (next section), or there is no sandbox at all;
- the account's home is not under `/home` or `/root`, the ones `ProtectHome=` hides.

#### The way around through `/proc`

**Closed by `PrivateUsers=true`, on a unit that has the line.** The server shares `/proc` with
every other process of the service user, and `/proc/<pid>/root` of a process outside the sandbox
is the file system as that process has it: the real home, the checkout, all of it readable and
writable as the service user. `ProtectProc=invisible` hides other users' processes, not the
service user's own. So on the unit shipped before this line, a read or write that could name any
path was not contained: it reached the rest of the home, the rc files and the checkout through
any process of that user outside (the Host Shell's tmux server is always one).

`PrivateUsers=true` gives the service a user namespace of its own, and the kernel then refuses
that path, and `cwd`, `environ`, `maps`, `mem` and the open files beside it, for every process
outside. Measured on 2026-12-21 (Ubuntu 26.04, systemd 259), from inside a copy of the unit with
and without the line: without it every process of the service user opened, the home was listed and
a file was created in it; with it none did, and `ssh`, the Host Shell and the user manager worked
as before. An install keeps the old unit until you install the new one ([Updating an existing
deployment](#updating-an-existing-deployment)).

What it does not change:

- **What the unit binds in.** A read that can name any path still reaches the fleet key in
  `~/.ssh`, `.env` and `data/`, and a write still reaches `data/`: they are at their own paths.
- **The way out you gave it.** With the host access block, code running in the server still
  starts anything through the user manager or types into the Host Shell. See the table below.
- **Signals and the network.** The server can still signal the service user's processes by
  number, and still reach a port one of them listens on.

Against *full* code execution in the server it changes the result on the host, not on the fleet:

| A compromised server can… | Host access block present | Block removed |
| --- | --- | --- |
| become root on the host | by three routes: capturing the sudo password wherever the operator types it as the service user (the browser's Host Shell, or any shell of that user, whose rc files the server can edit); typing into a pane that is already root, or that still holds a sudo ticket; or root running something from the checkout. With [passkey approval for sudo](#passkey-approval-for-sudo-optional), a fourth: a borrowed passkey tap | no, on one condition |
| run code unconfined as the service user | yes, by design: by typing into the Host Shell, or by asking the service user's systemd manager to run anything | no, on one condition |
| change its own code or config | through the Host Shell, when the service user owns the checkout | no, on one condition |
| read the rest of the service user's home (agent logins, shell history) | through the Host Shell | no, on one condition |
| use the fleet SSH key, the sealed secrets, the Proxmox token | yes | yes |

Every "no" in the right-hand column holds only on one condition:

- **The fleet key opens no account on this host** (the check in step 9). The last row includes
  this host: an account that lists the fleet key in its `authorized_keys` is one the server can
  `ssh` into from inside the sandbox, with or without the block.

Break it and the server runs code unconfined as the account the key opens, and from there
the rows above follow as in the left-hand column: such code owns the checkout, reads the home,
and can edit the rc files and wait for the sudo password.

The condition is not the whole list. [Limits to know](#limits-to-know) still applies with the
block removed, and one limit there is a way out of its own: the server can write
`vendor/whisper`, and whoever later runs that tree by hand runs what the server left in it.

There used to be two more conditions. One was that no process of the service user ran outside the
sandbox, because of [the way around through `/proc`](#the-way-around-through-proc); it still
applies to an install whose unit has no `PrivateUsers=true`. The other: the unit bound `~/.ssh`
read-write, so the server could write `~/.ssh/config`, and what it put there ran outside the
sandbox the next time anyone ran ssh as the service user. The unit now binds the directory read-only. An install still on the
earlier unit keeps that condition until the unit is installed again ([Updating an existing
deployment](#updating-an-existing-deployment)), and a `config` written before then is still
there: read it once.

**Full code execution in the server is still the fleet.** The last row is why this is a first
step and not the last one. Root on a box that hosts the Tmuxifier machine (a hypervisor in the
box list) is a way back to the host that no unit file can close.

### Limits to know

- **The sudo password can be captured wherever you type it as the service user.** With the host
  access block present, in the browser's Host Shell it travels through the server, and in any
  other shell of that user it is read by a shell whose rc files the server can edit. That is the
  first of the three routes to root in the table's first row.
- **A root shell left open, or a sudo ticket, is root for the server.** The server can type into
  any pane, so a pane that is already root, or one where `sudo` still runs without asking for the
  password, is the second route. Use `sudo` for a single command where you can, end the ticket
  with `sudo -k` when you are done, and when you open a root shell with `sudo -i`, `exit` it when
  you are done. The Host Shell's tmux session survives restarts, so a forgotten root shell stays
  open.
- **Passkey approval for `sudo`, if you install it, changes the first route and adds a fourth.**
  The password is typed through the server less often, and nothing reusable crosses the server
  for an approved `sudo`. But a borrowed tap is enough: the server controls the page, so it can
  get a passkey signature for a waiting `sudo` whenever you are about to tap anyway, and the
  command a prompt shows is whatever a process running as the service user made it say. The full
  list is under [What it does and does not protect](#what-it-does-and-does-not-protect).
- **Root must not run anything from the checkout.** With the host access block present a
  compromised server is the service user, who owns the checkout, so anything root later
  executes from it is root for the server: `npm install` or `npm run build` as root, `git` as
  root (a hook or a config in the repository), or a unit file installed from `deploy/` without
  reading it. That is the third route. Work in the checkout as the service user, never as root.
- **With the host access block, the server can still write `~/.ssh`.** The unit binds the
  directory read-only, so at that path the server process cannot. But through the Host Shell, or
  the service user's systemd manager, it runs as that user with the whole home writable,
  `authorized_keys` and `config` included. The `DenyUsers` rule from step 4 is what stops the
  first becoming a login to the host, and a `ProxyCommand`, `Match exec` or `LocalCommand` in
  the second runs the next time anyone runs `ssh`, `scp` or git over ssh as the service user.
  With the block present, look at `~/.ssh/config` before you run ssh by hand as the service
  user; better, distribute box keys from another account. Without the block the server has no
  way to write either file, on a unit with `PrivateUsers=true` ([The way around through
  `/proc`](#the-way-around-through-proc)).
- **The server can read the fleet key and rewrite its own `known_hosts`.** Read-only is not
  hidden: the private key in `~/.ssh` is readable, with or without the block. And
  `data/known_hosts` is the server's to write, as `~/.ssh/known_hosts` was, so a compromised
  server can add or remove host keys in its own list. It cannot change the list your by-hand
  ssh uses, unless you point by-hand ssh at the server's list as well (the optional line under
  [The server's known_hosts](#the-servers-known_hosts), which says what that costs).
- **A session list does not hold against code running in the server, or a write into `data/`.**
  Sessions the server keeps stop a browser session being made from the cookie secret in `.env`,
  and nothing more: code running in the server can add a session to its list, and a digest
  written into `data/sessions.json` is a session after the next restart, as one
  written into `data/devices.json` is a device token. Restoring a backup of `data/` brings back the
  sessions that were in it: press **Sign out everywhere** (Settings → Passkeys) after a restore.
- **The server can write `vendor/whisper`** when the directory existed at start. If you later run
  `npm run setup-voice` by hand, you run a tree the server could have altered.
- **The sandbox does not filter network traffic.** The server has to reach arbitrary boxes and
  service tiles. With the fleet key that includes any account on this host that trusts it
  (step 9).
- **A recreated agent directory goes unseen.** The server sees `~/.tmuxifier-agent` through a
  bind made when the service starts. If you delete and recreate that directory, the server keeps
  reading the old one, and the Host Shell's agent state goes stale until you restart the service.
  The agent hook never deletes the directory, only creates it, so only an `rm -r` of yours does
  this.
- **A Codex login made after the service started is not seen.** The unit binds
  `~/.codex/auth.json` as a single file, and only if it exists at the moment the service starts. A
  `codex login` done later is not visible to the server until you restart the service (the AI-auth
  readiness row keeps saying there is no Codex login), and if the file is replaced later the
  server may keep using the old one until a restart. Restart the service after `codex login`, and
  after logging in again. This is a known limit of the single-file bind.
- **The Android build runs outside the sandbox,** as the service user, with that user's own
  environment and not the service's. Point Gradle at the SDK with `android/local.properties`,
  not with `ANDROID_HOME` in the unit.
- **The Host Shell uses a `local` session it finds.** If the service user already has a tmux
  server running with a session called `local` when the Host Shell is opened, the server attaches
  to that one and starts nothing: it cannot tell who started the tmux server underneath. A tmux
  server started from a restricted context (a session that sets "no new privileges", for one)
  then gives a Host Shell where `sudo` is refused. So do not start tmux as the service user
  before the first Host Shell is opened. (The repo's browser suite, `npm run test:e2e`, keeps
  its own Host Shell on a private tmux server and ends it afterwards, so running the suite as the
  service user does not cause this.) The fix is under [Lines you may meet](#lines-you-may-meet).

### Settings that name a file

A setting whose value is a path must name a file the sandbox can see: one **inside the repo
folder**, or under the service user's `~/.ssh` (the unit binds that directory). The sandbox shows
the server the repo folder and the few parts of the service user's home listed under
[What lives where](#what-lives-where); a path anywhere else under a home directory is hidden.
That covers `TMUXIFIER_TLS_CERT` and `TMUXIFIER_TLS_KEY` (`tls/` is the usual place),
`TMUXIFIER_FCM_CREDENTIALS` and `TMUXIFIER_FCM_APP_CONFIG` (for example under `data/`),
`TMUXIFIER_WHISPER_BIN` and `TMUXIFIER_WHISPER_MODEL`, `TMUXIFIER_SSH_CONFIG` and
`TMUXIFIER_PVE_DEFAULT_PUBKEY`. Leave `TMUXIFIER_DATA_DIR` and `TMUXIFIER_CONTROL_DIR` at their
defaults: the unit makes only `<repo>/data` writable. Inside the repo folder is also what the
self-contained principle asks for, and a root install without the sandbox is not limited by any
of this.

### The server's known_hosts

Under the sandboxed unit the server does not use `~/.ssh/known_hosts`. Every ssh it starts is
given `data/known_hosts` instead, and the ⚷ forget and the automatic ones (a deprovisioned
guest, a freshly provisioned or re-addressed one) remove entries from that file. The rules for
when a key may be forgotten are the same; only the file moved. `ssh-keygen` leaves its backup
beside it as `data/known_hosts.old`.

- **The first start copies your list.** If `data/known_hosts` does not exist and
  `~/.ssh/known_hosts` does, the server copies it once, so every box stays pinned. If the copy
  fails the server does not start, and the one line it prints names both files: copy the file
  yourself, or create an empty `data/known_hosts` to start with no known hosts (every box is
  then trusted on first contact, as on a new install). `~/.ssh/known_hosts` is never changed.
- **ssh by hand keeps its own list.** In the Host Shell, or any shell of the service user, ssh
  still reads and writes `~/.ssh/known_hosts`. Boxes known before the move are in both files. A
  box added later asks you once when you first connect by hand, and forgetting a key in the app
  does not forget it there (`ssh-keygen -R <host>` does). You can make by-hand ssh read the
  server's list as well, with this in `~/.ssh/config`:

  ```text
  Host *
    UserKnownHostsFile ~/.ssh/known_hosts /opt/tmuxifier/data/known_hosts
  ```

  Know what it costs before you add it: ssh accepts a host whose key is in either file, and the
  second file is the server's to write. A compromised server could then make your by-hand ssh
  accept a key of its choosing. Without the line you answer ssh's question once per new box,
  and the server has no say in what your own ssh trusts.
- **Pinning a box for the server by hand.** A connection you make by hand pins the box in your
  list, not the server's. Under the default policy that changes nothing: the server accepts a
  new box's key on its own first contact. With `TMUXIFIER_HOSTKEY_POLICY=yes` it never accepts
  an unknown key, so pin each new box in the server's list yourself, as the service user, and
  check the fingerprint ssh shows you:

  ```bash
  ssh -o UserKnownHostsFile=/opt/tmuxifier/data/known_hosts user@box true
  ```

- **A jump host's key is yours to pin.** ssh starts the hop of a `ProxyJump` box as a second
  ssh that gets none of the server's options, so the hop is checked against
  `~/.ssh/known_hosts` under your own ssh settings, as it always was. Connect to a new jump
  host once by hand as the service user. An ssh config that makes ssh accept an unknown hop by
  itself no longer records the hop's key when the server makes the connection (the server
  cannot write that file), so the hop would be accepted again each time.
- **Nothing in your ssh config may make the server's ssh write under `~/.ssh`.** The usual case
  is a `ControlPath ~/.ssh/…` with `ControlMaster auto` that applies to a jump host: the hop
  cannot create its socket there, and every box behind it becomes unreachable. Point such a
  path at a directory the server can write, for example `/opt/tmuxifier/data/cm/hop-%C`, or
  leave multiplexing off for the hop. (For the box itself the server sets its own `ControlPath`
  under `data/cm`, so only hops are affected.)
- **Your own `UserKnownHostsFile` and `UpdateHostKeys` do not apply to boxes.** The server's
  command line wins over what `~/.ssh/config` or `TMUXIFIER_SSH_CONFIG` sets for the box itself:
  it names its own file and asks ssh to keep recording a box's other host keys. **Nor are that
  file's contents copied.** The first start copies `~/.ssh/known_hosts` and nothing else. If
  your boxes are pinned in another file, copy it to `data/known_hosts` yourself, as the service
  user and before the first start on this version (`install -m 600 <your file>
  /opt/tmuxifier/data/known_hosts`), or every box is trusted afresh on first contact.

A root install without the sandbox is unchanged: it keeps `~/.ssh/known_hosts`, shared with
your ordinary ssh.

## Passkey approval for sudo (optional)

Under the sandboxed unit the Host Shell is the service user's shell, and `sudo` there asks for
that user's password. With this installed, every `sudo` the service user runs first asks the
browser: approve it with a passkey and the command runs as root with no password prompt. When
no approval comes (you deny it, no tab is there to ask, the server is not running, 60 seconds
pass), `sudo` asks for the password as it did before. The password stays: this does not make
`sudo` passwordless.

It is opt-in and takes a root-side install you do by hand: one line in each of two PAM files, a
root-owned helper script and its configuration. Setting `TMUXIFIER_HOST_SUDO_APPROVAL` alone
changes nothing about `sudo`. It is for the sandboxed unit only: under a root unit the Host Shell
is root already.

**How it works.** The PAM line runs a root-owned helper, `tmuxifier-sudo-helper.mjs`, before the
password is asked for. The helper makes a fresh random nonce and sends it through a unix socket
in `data/` to the server; the server shows the request in a browser tab, your passkey signs the
nonce there, and the answer comes back the same way. **The helper decides, not the server and
not the browser.** It checks the signature itself, against public keys in a root-owned
configuration you write with it, and it trusts nothing it reads from the socket: any failure is
the password prompt. Root never runs a file from the checkout: the helper is a copy outside it.

**What was rehearsed.** The steps below were run in substance (not word for word) on Ubuntu 26.04,
in a container, with Node 26.15.0 and both of its `sudo`s: sudo-rs 0.2.13, the default, and
classic sudo 1.9.17p2, with the same PAM line. A stand-in answered for the server and the
browser. The other half was tested separately: the real helper, started the way PAM starts it,
with the real server and a real browser answering with a virtual authenticator, but no `sudo`.
Not rehearsed: another distribution, Node version or a host that is not
a container, a `targetpw` or `rootpw` sudoers policy, and a real browser with the real server and
the real `sudo` together. A live validation has since run the real `sudo` (sudo-rs only), the
real server and real browsers together, on Ubuntu 26.04 in a virtual machine that is not a
container: see [Live validation, 2026-12-15](superpowers/specs/2026-12-13-host-sudo-passkey-build-notes.md#live-validation-2026-12-15)
in the build notes. Where a sentence below names a `sudo`, that is the one it was measured
on. On your host, the proof is the four checks of step 7.

### What it does and does not protect

Read this before you install it. A compromised server can already capture the `sudo` password
wherever you type it as the service user (see [Limits to know](#limits-to-know)): in the Host
Shell every keystroke passes through the server. Measured against that:

- **Nothing reusable crosses the server for an approved `sudo`.** The server sees one signature
  over one nonce the helper chose, good for one `sudo` call.
- **The password is typed through the server far less often**, so there is less to capture.

What stays true:

- **A borrowed tap is enough.** The server controls the page. It can ask your browser for a
  signature over a waiting helper's nonce at any moment you are about to tap your passkey anyway,
  a sign-in included. WebAuthn cannot tell the two purposes apart: same relying party, same
  credential.
- **The prompt's text is not evidence.** The command and the terminal the prompt shows come from
  the request, and anything running as the service user can make a request say anything. That
  user owns the folder the socket lives in, so such a process can also stand in front of the
  socket: take a real `sudo`'s request and show it under a harmless command. An approval is
  therefore root for whatever is running as the service user at that moment, and the passkey
  proves that you tapped, not what you approved. **Approve only a prompt you caused just now.**
  The approval log is the one record the server cannot write: it holds the command line as the
  root-run helper read it on this host, and a line there that differs from what the prompt
  showed is a sign that the prompt's text was not the real request's: something stood in front of
  the socket, or the server itself showed something else (see [What it installs](#what-it-installs)).
  A line that matches proves nothing: whatever stood in front of the socket can run its own `sudo`
  with the very command line the prompt showed, and the approval is then its own.
- **One root session is permanent.** Whoever gets root once can keep it.
- **A root pane, or a pane holding a `sudo` ticket, is still root for the server**, as it is
  without this. An approval leaves `sudo`'s usual ticket behind, as a typed password does: on
  sudo-rs 0.2.13 the next `sudo` in the same terminal used it and did not ask (classic `sudo` was
  not measured for this). The optional line under [Keeping it working](#keeping-it-working)
  stops the service user's `sudo` from keeping tickets.
- **The password remains** as the fallback, no weaker and no stronger than before. Wherever you
  still type it, it can be captured as before.
- **Installing the helper trusts the checkout at that moment**, as installing the unit file does:
  the helper is copied, and `data/passkeys.json` is read, out of a folder the service user owns.
  The checksum in step 3 checks the helper against the release. Only you can check the passkey
  list (step 4), and only in part: a server compromised before you enroll can have put a key of
  its own under a passkey you know, keeping that passkey's id, label and date, and nothing in the
  list shows it. Enrolling trusts the store as it is at that moment.
- **The prompt limiter is the server's.** The pause after a denial (under [What you will
  see](#what-you-will-see)) protects you from a flood of prompts only while the server is intact.
  A compromised server shows whatever prompts it likes.
- **The approval log records approvals given, not commands that ran.** Its line is written once
  the approval is verified, before `sudo` runs anything, and `sudo` can still stop without
  running the command (Ctrl-C, under [What you will see](#what-you-will-see)). Its command is the
  command line the caller gave `sudo`, its first word included, cut at 256 characters: a record
  of what `sudo` was asked to run, not proof of what ran.
- **A passkey removed in Settings still approves `sudo`** until you enroll again (step 4).

So the claim, measured against typing the `sudo` password in the Host Shell, where it passes
through the server: no worse, and better in that nothing reusable crosses it. Not: the host is
safe from a compromised server. If you sign in with a passkey and seldom run `sudo` in the Host
Shell, enrolling that same passkey does add something: every tap you give the server, a sign-in
included, can then be borrowed for a waiting `sudo` (**A borrowed tap is enough**, above).

An option, not a step, narrows that: enroll for `sudo` only a passkey on a separate authenticator
that you do not use to sign in (`--pick` in step 4). The helper accepts a signature only from a
passkey in its configuration, so a tap of your sign-in passkey cannot approve `sudo`. The server
can still ask for the separate one at any moment, but then it is that authenticator you are asked
to use, at a time you did not run `sudo`. It must still be registered in Settings → Passkeys to
appear in the list `enroll` reads, so it can sign in to Tmuxifier too: keeping it for `sudo` only
is up to you.

### What you will see

Where a behaviour of `sudo` below was measured, it names the `sudo`: sudo-rs 0.2.13 and classic
sudo 1.9.17p2, on Ubuntu 26.04 (see *What was rehearsed* above). What the dialog does comes from
the code. When the service user runs `sudo`:

- If no answer has come after about 0.4 s, `sudo` prints `waiting for approval in Tmuxifier`
  and waits (0.43 s on both `sudo`s; sudo-rs 0.2.13 puts `[sudo] ` in front of it, classic sudo
  1.9.17p2 does not).
- A Tmuxifier tab shows a dialog, **Approve sudo on this host?**, with the command and the
  terminal as the request states them (`asked from /dev/pts/4`), the line *Shown as the request
  states it. Approving gives root to whatever asked.*, and two buttons, **Deny** and **Approve
  with passkey**. A command longer than 256 characters is cut and ends in `…`. Approve opens your
  browser's passkey sheet, and user verification (your PIN or biometric) is required. After an
  approval, `sudo` runs the command as root with no password prompt; after a denial, the password
  prompt follows at once (measured on both `sudo`s).
- **Which tab.** Only a tab that is visible and focused when the request arrives (normally the
  one you typed `sudo` in), or that gains focus within about 3 s, takes the request and shows the
  dialog. A tab in the background or in a minimised window does not. Two focused tabs, on two
  machines, both show it, and the first answer counts. With no signed-in Tmuxifier tab open, or
  with the server not running, the password prompt follows at once (measured on sudo-rs 0.2.13 only);
  with tabs open but none of them visible and focused, it follows after about 3 s (from the
  code).
- **Typing alone cannot approve.** An approval needs your passkey itself, with your PIN or
  biometric. The dialog can appear while you are still typing into the terminal, so it never puts
  the focus on a button (it puts it on the dialog itself), and no click activates a button for
  its first 0.7 s, whether from the pointer or from Enter or Space (again for 0.7 s after a
  passkey attempt that was cancelled or failed). Tab still moves the focus from the start, and a
  Space acts when it is released, so a Space pressed in that time and released after it counts.
  After that, an Enter or Space pressed on a button counts, so keys typed blind into the page can
  deny a request or open the passkey sheet: from the dialog, Tab moves to the command box (a
  long command scrolls there), then **Deny**, then **Approve with passkey**, and Shift+Tab goes
  the other way, straight to **Approve with passkey**. A key counts only when its own press began
  on the button it activates: a key typed ahead into the terminal,
  an auto-repeat or a key pressed on the other button never does. Escape does nothing. A click
  outside the dialog neither closes nor answers it: it takes the focus off the dialog to the page
  itself, where, while the dialog waits for your choice, keys reach neither the terminal nor a
  button. One consequence: assistive technology that activates a button without a key
  press or a pointer press on it cannot answer the prompt, **Deny** included. For such a user the
  password prompt remains the way in, once the request ends.
- **Not in the phone app.** The Android app never shows the prompt and cannot answer it: the
  routes refuse device tokens. It is a feature of signed-in browser sessions.
- **A browser without passkeys** still shows the dialog, with Approve off and a note to deny to
  get the password prompt.
- **No answer** within 60 seconds: the password prompt appears. An open dialog asks the server
  every 2 s whether its request is still pending, and closes when it is not.
- **A pause after a refusal.** When a request a tab had shown ends in a denial, at its deadline,
  or because the `sudo` that asked is gone (Ctrl-C, for one), no new request is shown for 30 s;
  after three in a row, for 5 minutes. During that time `sudo` goes straight to the password
  prompt. Any answer the server passes on to the helper ends the run of refusals, whether or not
  the helper then accepts it (a pause already running stays), and so do 10 minutes with no
  refusal. This limiter lives in the server and protects only while the server is intact.
- **Ctrl-C** at a waiting `sudo` ends the wait within half a second, and the request to Tmuxifier
  is closed; Ctrl-\ does the same (measured on both `sudo`s). Then:
  - sudo-rs 0.2.13 (Ubuntu 26.04's default) then exits with no password prompt and no message,
    and the command does not run.
  - Classic sudo 1.9.17p2, when the wait ended without an approval, then shows its password
    prompt; typing the right password and Enter, or pressing Ctrl-C again, ends it without
    running the command.
  - An approval that arrives within that half second can still be recorded as approved. Where an
    approval came after Ctrl-C in the rehearsal (on both `sudo`s, before the wait was made to end
    on Ctrl-C), `sudo` exited on the interrupt and the command did not run.
- **Wrong passwords.** Three wrong passwords still make one browser request (measured on both
  `sudo`s).
- **Closing the terminal.** Closing a browser tab does not end a Host Shell pane (tmux keeps
  it), so a waiting `sudo` keeps waiting. Ending the pane or its session while `sudo` waits: on
  sudo-rs 0.2.13 the request ends with it; on classic sudo 1.9.17p2 the request stays open until
  it is answered or 60 seconds pass. Nothing runs either way.
- **What never asks.** `sudo -n` never asks the browser (measured on both `sudo`s). Only the
  configured service user's own `sudo` is asked about: on sudo-rs 0.2.13, other users' `sudo`
  and root's `sudo -u tmuxifier` never asked the browser (classic `sudo` was not measured for
  this; step 7 checks your own account).
- **A `sudo` Tmuxifier starts itself.** Saving Oh My Zsh or Oh My Bash for the Host Shell (its ✎
  button) installs it as the service user, and when `git`, `tmux` or (for Oh My Zsh) `zsh` is
  missing on the host, that install runs the package manager with `sudo` and no terminal:
  `sudo apt-get update`, then `sudo env DEBIAN_FRONTEND=noninteractive apt-get install …`, or the
  same with `dnf`, `yum`, `pacman`, `apk` or `zypper`. The helper does not need a terminal
  (measured on both `sudo`s: with no terminal, an approval ran the command), so each can show a
  dialog with a command you did not type. Denying is safe: with no terminal `sudo` cannot ask for
  the password, so the install stops and saving reports an error that says to install the missing
  package as root (from the code and `sudo`'s documented behaviour; not measured). Approving runs
  that package manager command as root. The same goes for any `sudo` the service user runs on
  this host without you, such as a setup job of a box that reaches this host over ssh as that
  user.

### What it installs

| Path | Owner and mode | Holds |
| --- | --- | --- |
| `/usr/local/lib/tmuxifier-sudo/tmuxifier-sudo-helper.mjs` | `root:root`, `0755` (its directory too) | the helper, a copy of `deploy/tmuxifier-sudo-helper.mjs` |
| `/etc/tmuxifier-sudo/config.json` | `root:root`, `0644`; directory `0755` | the service user's name, the socket path, the relying party id, the state directory, and each enrolled passkey's id, label and public key |
| `/var/lib/tmuxifier-sudo/` | `root:root`, `0700`; files `0600` | `counters.json` (each passkey's sign counter), `asked/` (a mark for each `sudo` call that ended without an approval, so that one call asks once; a later run removes marks older than 10 minutes) and `approvals.log` |
| one line in `/etc/pam.d/sudo` and one in `/etc/pam.d/sudo-i` | the files' own | the line that runs the helper |
| `data/host-sudo.sock` in the checkout | the service user, `0600` | the server's end of the socket, present while the server runs with the setting on |

Besides the helper's code and the configuration's names, they hold no credential (public keys,
counters and a log); the log can hold what was typed on a `sudo` command line, readable by root
only. The root-owned files live outside the repo folder because the service user owns that
folder, and root must not run or trust a file that user can write. The helper refuses (and
`sudo` asks for the password) when its own file, the configuration or the configuration's
directory is not owned by root or is writable by group or others, and when the state directory
is not root's or group or others can write it. It checks only those: the
directories above them, and the `node` it runs under, are yours to check (steps 2 and 3). It
cannot check that its own file is whole: an empty copy, and a copy cut short at some points, is a
script that ends without an error, which the PAM line takes as an approval, so the installed
helper is only ever replaced by a rename (step 3), never edited or copied over in place while a
PAM line names it.

Each line of `approvals.log` reads
`<time> approved label="<label>" tty="<terminal>" command="<command>"`. The time is bare, in UTC
(`2026-12-14T09:30:00.000Z`); the three values after it are each in JSON quotes: the label of the
enrolled passkey whose signature passed, as the configuration holds it (cut at 64 characters);
the terminal as PAM named it (cut at 64 characters); and the command line of the `sudo` that
asked, as the root-run helper read it from `/proc` on this host: its words joined by spaces,
control and text-direction characters dropped, cut at 256 characters ending in `…`. None of it is
text from the socket. The prompt shows the command as the request reached the browser. Normally
the two read the same; a line whose command differs from what the prompt showed is a sign that
the prompt's text was not the real request's: something stood in front of the socket, or the
server itself showed something else (under [What it does and does not
protect](#what-it-does-and-does-not-protect)). A line that matches proves nothing (same place).
The log records approvals given, not commands that ran.

### Before you start

- The sandboxed unit, installed and checked ([Install the service](#install-the-service),
  [Verify](#verify)).
- Passkeys that work: Tmuxifier reached at `https://<your domain>` ([Passkeys and the relying
  party id](#passkeys-and-the-relying-party-id)), and at least one passkey enrolled in
  **Settings → Passkeys**, on the device you will approve with.
- The service user's password. It stays the fallback, and step 7 uses it.
- An admin account whose `sudo` gives you a root shell **outside the Host Shell** (over ssh, or
  at the console). Do not use the Host Shell for the root shells below: a root pane there is root
  for the server.
- PAM files with an `@include common-auth` line, as on Ubuntu 26.04 (step 6 checks).
- Nothing in `common-auth` that the service user's `sudo` must always pass. The line goes above
  `@include common-auth` and is `sufficient` (step 6), so for a `sudo` the helper approves, PAM
  stops there and runs nothing else of that file: a second factor or a lockout counter you keep
  in `common-auth` (`pam_u2f`, a vendor's two-factor module, `pam_faillock`) is not passed through.
  This follows from PAM's rules for `sufficient`; it was not measured here.

### Installing it

The commands assume this guide's names; change `SVC_USER` and `REPO` if yours differ, and set
them again if you open a new shell. Where a step names a `sudo`, it means sudo-rs 0.2.13 or
classic sudo 1.9.17p2 as rehearsed (see *What was rehearsed* above).

**1. Keep a root shell open.** Open two terminals as your admin account. In the first, run
`sudo -i` and leave it there until step 7 has passed: it is your way back if `sudo` stops
working. Run the steps below in the second, also as root. The last two lines make a folder only
root can read, where the helper and the PAM files are staged and checked before anything is
installed:

```bash
sudo -i
SVC_USER=tmuxifier; REPO=/opt/tmuxifier
install -d -o root -g root -m 0700 /root/tmuxifier-sudo-stage
stat -c '%U:%G %a %n' /root/tmuxifier-sudo-stage    # root:root 700 /root/tmuxifier-sudo-stage
```

**2. Check the interpreter.** PAM will run `/usr/bin/node` as root, so that file, and every
directory on the way to it, must belong to root and be writable by no one else:

```bash
N=$(readlink -f /usr/bin/node); echo "$N"
P=$N; while :; do stat -c '%U:%G %A %n' "$P"; [ "$P" = / ] && break; P=$(dirname "$P"); done
```

On a system-wide install it prints:

```text
/usr/bin/node
root:root -rwxr-xr-x /usr/bin/node
root:root drwxr-xr-x /usr/bin
root:root drwxr-xr-x /usr
root:root drwxr-xr-x /
```

Every line must show the owner `root` and no `w` in the group or other places of the mode (its
6th and 9th characters). If the first line is not `/usr/bin/node`, then `/usr/bin/node` is a
link: `namei -l /usr/bin/node` lists every link and directory on the way, and each directory must
pass the same test. **If any line fails, stop here.** Once the PAM line is in place, whoever can
write that `node`, or a directory on the way to it, can make root run anything they like at the
next `sudo`. A `node` under a home directory (an nvm install, for one), in the checkout, or
anywhere the service user can write fails this way. If your root-owned `node` is elsewhere, use
its path wherever `/usr/bin/node` appears below.

**3. Stage the helper, compare its checksum, then install it.** Copy it into the staging folder
first, readable by root only, and take the hash of that copy:

```bash
install -o root -g root -m 0600 "$REPO/deploy/tmuxifier-sudo-helper.mjs" /root/tmuxifier-sudo-stage/helper.new
sha256sum /root/tmuxifier-sudo-stage/helper.new
```

Compare the hash with the one published for your release. The release notes give it under
Upgrading in each release that changed the helper, and the same value is the newest entry of
`deploy/tmuxifier-sudo-helper.versions.json` at your release's tag on GitHub. Read it there, not
in the checkout on this host: the service user can rewrite both files in the checkout. A checkout
between two releases has no published value to compare with. **If the two differ, stop:** remove
the staged copy (`rm /root/tmuxifier-sudo-stage/helper.new`); nothing has been installed. On an
upgrade, the helper already installed has not been touched and works as before: find out why the
two differ before you try again.

If they match, make the helper's folder, and check it and every directory above it before
anything goes into it:

```bash
install -d -o root -g root -m 0755 /usr/local/lib/tmuxifier-sudo
P=/usr/local/lib/tmuxifier-sudo
while :; do stat -c '%U:%G %A %n' "$P"; [ "$P" = / ] && break; P=$(dirname "$P"); done
```

```text
root:root drwxr-xr-x /usr/local/lib/tmuxifier-sudo
root:root drwxr-xr-x /usr/local/lib
root:root drwxr-xr-x /usr/local
root:root drwxr-xr-x /usr
root:root drwxr-xr-x /
```

The same test as in step 2: owner `root` on every line and no `w` in the 6th or 9th character.
**If any line fails, stop** and fix that directory first: nothing new has been installed (on a
first install, `rmdir /usr/local/lib/tmuxifier-sudo` removes the empty folder). On an upgrade, the
helper already installed has not been touched and runs as before, under that same directory:
remove the staged copy and find out why the line fails before you try again. The helper checks
only its own file, its configuration and its state, so a directory above it that someone else can
write lets them swap the file root runs.

Then install the checked copy under a temporary name in that folder, rename it onto the helper's
name (each `&&` makes the next command wait for the one before it), check it, and remove the
staged one:

```bash
install -o root -g root -m 0755 /root/tmuxifier-sudo-stage/helper.new /usr/local/lib/tmuxifier-sudo/.helper.new \
  && sync \
  && mv -f /usr/local/lib/tmuxifier-sudo/.helper.new /usr/local/lib/tmuxifier-sudo/tmuxifier-sudo-helper.mjs \
  && sync
sha256sum /usr/local/lib/tmuxifier-sudo/tmuxifier-sudo-helper.mjs     # the same hash
stat -c '%U:%G %A %n' /usr/local/lib/tmuxifier-sudo/tmuxifier-sudo-helper.mjs
rm /root/tmuxifier-sudo-stage/helper.new
```

`sha256sum` prints the hash you compared, and `stat` prints
`root:root -rwxr-xr-x /usr/local/lib/tmuxifier-sudo/tmuxifier-sudo-helper.mjs`. If either does
not, stop. On a first install, `rm -r /usr/local/lib/tmuxifier-sudo` removes the copy. On an
upgrade, the PAM lines already run what is now under the helper's name, as root, at the next
`sudo` of any user: remove it at once (`rm /usr/local/lib/tmuxifier-sudo/tmuxifier-sudo-helper.mjs`;
with the helper missing, `sudo` asks for the password, after Node's error of about 20 lines, as
measured for the service user's `sudo` on sudo-rs 0.2.13 under [Removing it](#removing-it)), and
find out why before you install it again. The two
`sync`s are a precaution, not something measured here: the first is meant to put the new file's
contents on disk before the rename, the second the rename itself, so that a crash or power cut at
that moment does not leave the helper's name on an empty file. An empty helper under a live PAM
line is an approval (below).

Why this order: the hash is taken of the staged copy, which only root can change, and that copy
is what gets installed, so the bytes you compared are the bytes root runs, whatever the checkout
does meanwhile. The folder, and every directory above it, is checked before the copy goes in, so
nobody else can swap it between the copy and the rename. Nothing unchecked reaches
`/usr/local/lib`: once the PAM line is in place (step 6, and on every later upgrade), the helper
runs as root at the next `sudo` of any user, so an unchecked copy there would run before you
could compare it. The checked copy is written in full
under the temporary name, which nothing runs, and then replaces the old helper in a single
rename (`mv` within one folder), so a `sudo` finds either the old helper or the new one, never a
missing or half-written file. A `.helper.new` left in that folder by an interrupted run is
harmless: nothing runs it, and the next run replaces it. And because the stage is readable by
root only, a link at `deploy/tmuxifier-sudo-helper.mjs` pointing at some other file (`install`
copies what a link points at) puts that file's contents nowhere anyone else can read.

**Never edit the installed helper, or copy over it in place, while a PAM line names it.** A
missing helper falls back to the password prompt, but `install` or `cp` onto the helper's own
name leaves it missing, empty or only part written for a moment before the copy is complete, and
an empty `.mjs`, and one cut short at some points, is a script that ends without an error: `node`
exits 0, which the `sufficient` PAM line takes as an approval. A `sudo` that started the helper in that moment would
get root with nothing asked. Replace it only as above, by a rename.

**4. Enroll the passkeys that may approve.** This reads the passkeys the server stores and
writes the ones you pick, with the relying party id and the socket path, into the configuration.
Run it in a terminal: it asks.

```bash
/usr/bin/node /usr/local/lib/tmuxifier-sudo/tmuxifier-sudo-helper.mjs enroll \
  --passkeys "$REPO/data/passkeys.json" --service-user "$SVC_USER" \
  --socket "$REPO/data/host-sudo.sock" --config /etc/tmuxifier-sudo/config.json
```

It lists each passkey with the date it was added, its key's fingerprint and its label, and asks
which to enroll (fingerprints shortened here):

```text
Passkeys of tmuxifier.example.com:
 1. 2026-12-01  SHA256:…  "laptop"
 2. 2026-12-10  SHA256:…  "phone"
Enroll which passkeys? Numbers separated by commas, or "all": 1
enrolled 1 of 2 passkeys (1) for tmuxifier.example.com
```

Instead of answering the question you can pass `--pick 1,2` or `--all`: on a terminal it then
lists what that comes to under `To be written:` and asks `Write these 2 passkeys? [y/N]`
(`Write this 1 passkey? [y/N]` for one), and anything but `y` or `yes` writes nothing.

`enroll` writes only what the server can relay: at most 16 passkeys, and a choice whose ids
together still leave room in one request for the longest command line (if not, it writes nothing
and says `choose fewer with --pick`). A passkey whose id is longer than 1024 characters is not
listed; `enroll` counts it among the entries it skipped.

**Judge the list by what you know, not by what it shows.** `data/passkeys.json` is written by the
server, so enrolling trusts that file as it is right now, and Settings → Passkeys reads the same
file, so it is no second opinion. The label comes last, in quotes, because it is your own text
from Settings and proves nothing; the fingerprint tells two keys with the same label apart, and
nothing independent shows it to you. Compare the list with nothing but your own knowledge of
which passkeys you enrolled, and when. If it holds one you do not recognise, enroll nothing and
find out why. One thing the list cannot show: a server compromised before you enroll can have
replaced the public key of a passkey you do know, keeping its id, label and date. Its line then
reads as you expect, with a fingerprint you have nothing to compare with, and enrolling it lets
whoever holds the new key approve `sudo` with no tap of yours.

`enroll` creates the configuration and the state directory itself. Check them:

```bash
stat -c '%U:%G %a %n' /etc/tmuxifier-sudo /etc/tmuxifier-sudo/config.json /var/lib/tmuxifier-sudo
# root:root 755 /etc/tmuxifier-sudo
# root:root 644 /etc/tmuxifier-sudo/config.json
# root:root 700 /var/lib/tmuxifier-sudo
```

**5. Turn the server's side on.** Add the setting to `.env` as the service user, then restart the
service. Wait until no setup, provision, lifecycle, fleet, voice-install or apk-build job is
running: a restart interrupts them.

```bash
printf '\nTMUXIFIER_HOST_SUDO_APPROVAL=on\n' | sudo -u "$SVC_USER" tee -a "$REPO/.env" > /dev/null
grep -n '^TMUXIFIER_HOST_SUDO_APPROVAL' "$REPO/.env"    # one line, ending in =on
systemctl restart tmuxifier
ls -l "$REPO/data/host-sudo.sock"     # after a few seconds: srw------- 1 tmuxifier tmuxifier 0 … host-sudo.sock
```

If `grep` shows more than one line, the last one counts: keep only the `=on` one. If the socket
is missing, the server says why in one line, which
`journalctl -u tmuxifier -b | grep 'host sudo approval is off'` shows: for example
`host sudo approval is off: passkeys need a domain name (see TMUXIFIER_RP_ID)`. On its own this
step changes nothing about `sudo`. A Tmuxifier tab that was open before the restart learns of the
setting when it reconnects to the restarted server, which it does by itself; if the dialog does
not appear in step 7, reload that tab.

**6. Add the PAM line.** It goes directly above `@include common-auth` in both files, so that the
helper runs before the password is asked for: `sufficient` makes an approval enough, and any
other result goes on to the password as before. Stage each file beside a copy of the original,
read the difference, and only then install:

```bash
grep -c tmuxifier-sudo-helper /etc/pam.d/sudo /etc/pam.d/sudo-i   # :0 for both; otherwise the line is there already: stop
LINE='auth sufficient pam_exec.so quiet seteuid stdout /usr/bin/node /usr/local/lib/tmuxifier-sudo/tmuxifier-sudo-helper.mjs auth --config /etc/tmuxifier-sudo/config.json'
for f in sudo sudo-i; do
  cp -p "/etc/pam.d/$f" "/root/tmuxifier-sudo-stage/$f.orig"
  grep -c '^@include common-auth$' "/etc/pam.d/$f"
  awk -v line="$LINE" '/^@include common-auth$/ { print line } { print }' "/etc/pam.d/$f" > "/root/tmuxifier-sudo-stage/$f.new"
  diff "/etc/pam.d/$f" "/root/tmuxifier-sudo-stage/$f.new"
done
```

For each file `grep` prints `1` and `diff` shows exactly one added line (`8a9` on Ubuntu 26.04's
own files):

```text
1
8a9
> auth sufficient pam_exec.so quiet seteuid stdout /usr/bin/node /usr/local/lib/tmuxifier-sudo/tmuxifier-sudo-helper.mjs auth --config /etc/tmuxifier-sudo/config.json
```

If a `grep` prints anything but `1`, or a `diff` shows anything else, stop: these are not the
files this was rehearsed on, and nothing has changed yet. Otherwise install the staged files:

```bash
for f in sudo sudo-i; do install -o root -g root -m 0644 "/root/tmuxifier-sudo-stage/$f.new" "/etc/pam.d/$f"; done
```

**7. Check it, before you close the root shells.** Four checks, in this order, each with where
it is typed. If one fails, first put the original PAM files back from the root shell, which
leaves `sudo` as it was, then find out why:

```bash
for f in sudo sudo-i; do cp -p "/root/tmuxifier-sudo-stage/$f.orig" "/etc/pam.d/$f"; done
```

*a. Approved.* In the Host Shell, in a browser tab you keep focused:

```bash
sudo -k; sudo true; echo "exit $?"
```

`waiting for approval in Tmuxifier` appears (with `[sudo] ` in front on sudo-rs), and so does the
dialog, showing `sudo true`. Approve with your passkey: the Host Shell prints `exit 0`, with no
password prompt. In the root shell, the approval is in the log:

```bash
tail -n 1 /var/lib/tmuxifier-sudo/approvals.log   # … approved label="<your label>" tty="/dev/pts/<n>" command="sudo true"
```

Then run `sudo -k` in the Host Shell, to end the ticket the approval left. If the password prompt
came instead of the dialog, see [If the password prompt comes
instead](#if-the-password-prompt-comes-instead) below.

*b. Denied: the password still works.* In the Host Shell again, run the same
`sudo -k; sudo true; echo "exit $?"`, and this time press **Deny**. The password prompt follows
at once (`[sudo: authenticate] Password:` on sudo-rs, `[sudo] password for tmuxifier:` on
classic `sudo`). Type the service user's password: the Host Shell prints `exit 0`. Then
`sudo -k`. For the next 30 s a new `sudo` goes straight to the password prompt (the pause after a
refusal); that is expected.

*c. Server stopped: the password prompt at once.* In the working root shell, stop the service and
become the service user, with `su` and no command, so that `sudo` has your terminal to ask on:

```bash
systemctl stop tmuxifier
su - "$SVC_USER"
```

At the service user's prompt that follows, type:

```bash
sudo -k; sudo true; echo "exit $?"
exit
```

The password prompt comes at once, with no waiting line. Type the service user's password: it
prints `exit 0`, and `exit` takes you back to root. Paste the next block on its own, once the
root prompt is back: pasted in one go with `exit`, it can be read by the shell that `exit` ends
(in the live validation it was), and the service then stays stopped. Then, as root:

```bash
systemctl start tmuxifier
ls -l "$REPO/data/host-sudo.sock"     # back after a few seconds
```

*d. Your own `sudo` is untouched.* Log in once more as your admin account, in a new terminal (not
from the root shells), and run:

```bash
sudo -k; sudo true; echo "exit $?"
```

What matters: no waiting line and no dialog, and `sudo` behaves for you as it did before. With a
password rule that is the password prompt (type your own password: `exit 0`); with a
`NOPASSWD` rule it is no prompt at all, and `exit 0`. That is your way to root, and only the
service user's `sudo` may ask the browser (measured for another user on sudo-rs 0.2.13 only, so
this check is the proof on your host). If your admin account is the service user itself, check
*b* already covered it.

When all four have passed, you can close both root shells.

#### If the password prompt comes instead

After about 3 s, it means no tab took the request: keep the Host Shell's tab visible and focused,
and try again. A tab that was open while the setting was off picks it up when it reconnects after
the restart that turned it on; if it still shows no dialog, reload it. **At once**, it is one of
these, each with its check (as root):

- **The server's side is off.** `ls -l "$REPO/data/host-sudo.sock"` shows no socket. Either the
  setting is not on in the running server, and then the server logs nothing about it: check
  `.env` and `config.json`, and restart after setting it (step 5):

  ```bash
  grep -n '^TMUXIFIER_HOST_SUDO_APPROVAL' "$REPO/.env"    # the last line counts: =on
  grep -n 'hostSudoApproval' "$REPO/config.json"          # only if you use config.json
  ```

  Or the server could not turn it on, and says why in one line:
  `journalctl -u tmuxifier -b | grep 'host sudo approval is off'`.
- **No signed-in Tmuxifier tab is open,** on any device: the server asks only when at least one
  is. Open the app and try again.
- **Another request is already waiting:** another `sudo` that is still waiting for an answer, in
  any terminal, or its dialog still open in a tab. The server holds one request at a time. Answer
  or deny that one, or let it end, then try again.
- **A pause after a refusal is running** (30 s, or 5 minutes after three in a row): wait, then
  try again.
- **The helper and the server do not speak the same version.** The server then logs
  `host sudo: refused a request with an unsupported version: the installed helper and this server disagree; install the helper of this release again (docs/DEPLOY.md, "Keeping it working")`:
  `journalctl -u tmuxifier -b | grep 'unsupported version'`. Install the helper of the release the
  server runs, as under [Keeping it working](#keeping-it-working) (step 3).
- **The helper was enrolled for another domain.** The server logs
  `host sudo: dropped a request for another relying party id: the helper was enrolled for another domain; run its enroll again (docs/DEPLOY.md, step 4)`:
  `journalctl -u tmuxifier -b | grep 'host sudo: dropped'`. The relying party id in
  `/etc/tmuxifier-sudo/config.json` is not the one the server uses now, after a change of hostname
  or of `TMUXIFIER_RP_ID`. Passkeys belong to the old one: register passkeys for the new hostname
  first ([Passkeys and the relying party id](#passkeys-and-the-relying-party-id)), then enroll
  again (step 4).
- **The server could not read the request.** It logs `host sudo: dropped a malformed request`
  (the same `grep`). A helper of the server's own release does not send one, so either the
  installed helper is another release's (install this one, step 3), or another program running
  as the service user wrote to the socket.
- **The helper refused its own files.** Every line must show `root:root` and no group or other
  write:

  ```bash
  stat -c '%U:%G %a %n' /usr/local/lib/tmuxifier-sudo/tmuxifier-sudo-helper.mjs \
    /etc/tmuxifier-sudo /etc/tmuxifier-sudo/config.json /var/lib/tmuxifier-sudo
  # root:root 755, 755, 644 and 700, as installed
  ```

- **The helper refused its configuration.** Nothing is logged for this. A configuration that
  `enroll` did not write as it stands (edited by hand, for one) is refused when it does not hold
  what the server can relay: among its other checks, at most 16 passkeys, ids of at most 1024
  characters, a relying party id in lower case, and ids that together leave room in one request
  for the longest command line. Enroll again (step 4): `enroll` refuses to write a configuration
  the helper would refuse, and says why.
- **The configuration names another user or socket.** `serviceUser` must be the user running
  `sudo` (`id -un` in the Host Shell) and `socketPath` must be `$REPO/data/host-sudo.sock`;
  otherwise enroll again (step 4) with the right values:

  ```bash
  grep -E '"(serviceUser|socketPath)"' /etc/tmuxifier-sudo/config.json
  ```

- **The PAM line names a path that is not there.** Every path in the line must exist: the
  `node` (step 2) and the helper.

  ```bash
  grep -h tmuxifier-sudo-helper /etc/pam.d/sudo /etc/pam.d/sudo-i
  ls -l /usr/bin/node /usr/local/lib/tmuxifier-sudo/tmuxifier-sudo-helper.mjs
  ```

If it comes **after you approved**, the helper did not accept the answer, or never got it, and logs
nothing about it (it prints nothing it was sent). The causes:

- **The request had ended before the approval arrived**: its 60 s deadline had passed, a Ctrl-C
  had stopped the wait (classic `sudo` then asks for the password; sudo-rs exits), or another tab
  had denied it first (or sent an approval the helper refused). The helper had stopped waiting, so
  nothing took the approval.
- **The passkey is not enrolled.** Only the passkeys you picked in step 4 approve; an answer from
  any other passkey is refused. A passkey added in Settings since then needs step 4 again.
- **The helper could not write its records.** An approval counts only once the helper has written
  the passkey's new count to `counters.json` and its line to `approvals.log`, both in
  `/var/lib/tmuxifier-sudo`; if either write fails, the answer is refused like any other. That
  directory's owner and mode are checked before anything is asked (a wrong one gives the password
  prompt at once: **The helper refused its own files**, above), so here the write itself failed: a
  filesystem with no room left, for one.
- **`counters.json` is damaged, or holds a count the passkey does not pass.** The helper keeps
  each enrolled passkey's last sign count in `/var/lib/tmuxifier-sudo/counters.json`. If that file
  is not a JSON object of whole, non-negative counts, every answer is refused. If it holds a count
  above 0 for a passkey, each answer of that passkey is refused until the passkey reports a higher
  count: a passkey that keeps a count and was reset or restored, or a count edited by hand, stays
  refused. Passkeys that always report 0 are not affected. A count that fails to rise is also how
  a cloned passkey shows, so if you did not reset or restore one, find out why first. Then, as
  root, look at the file and remove that passkey's entry from it, or remove the file (the next
  approval writes it again):

  ```bash
  cat /var/lib/tmuxifier-sudo/counters.json
  rm /var/lib/tmuxifier-sudo/counters.json
  ```

### Removing it

Delete the two PAM lines **first**, then the helper. With a PAM line still in place and the
helper file gone, `sudo` prints Node's error, about 20 lines, before the password prompt
(measured for the service user's `sudo` on sudo-rs 0.2.13; classic `sudo` was not measured for
this). Deleting the line, rather than copying the original back, keeps whatever a package upgrade
has changed in the file since. From a root shell outside the Host Shell, with `SVC_USER` and
`REPO` set as in step 1:

```bash
install -d -o root -g root -m 0700 /root/tmuxifier-sudo-stage
for f in sudo sudo-i; do
  grep -v 'tmuxifier-sudo-helper\.mjs' "/etc/pam.d/$f" > "/root/tmuxifier-sudo-stage/$f.removed"
  diff "/etc/pam.d/$f" "/root/tmuxifier-sudo-stage/$f.removed"   # only the helper's line, marked <
done
```

If each `diff` shows only that line, install the staged files and check:

```bash
for f in sudo sudo-i; do install -o root -g root -m 0644 "/root/tmuxifier-sudo-stage/$f.removed" "/etc/pam.d/$f"; done
grep -c tmuxifier-sudo-helper /etc/pam.d/sudo /etc/pam.d/sudo-i   # :0 for both
```

In the Host Shell, `sudo -k; sudo true` now asks for the password, with no waiting line. Then
remove the rest, and turn the server's side off. The block removes the setting from `.env`; if
you turned it on in `config.json` instead, with `"hostSudoApproval"`, remove that key there too
(as the service user) before you run it, or the server's side stays on after the restart:

```bash
rm -r /usr/local/lib/tmuxifier-sudo /etc/tmuxifier-sudo   # the helper's folder, a leftover .helper.new included
rm -r /var/lib/tmuxifier-sudo            # the approval log goes with it: copy it first to keep the record
rm -f /etc/sudoers.d/tmuxifier-sudo      # only if you added the optional line below and want it gone
rm -r /root/tmuxifier-sudo-stage         # the staged and original PAM files, once you no longer want them
sudo -u "$SVC_USER" sed -i '/^TMUXIFIER_HOST_SUDO_APPROVAL=/d' "$REPO/.env"
systemctl restart tmuxifier             # the socket is gone after the restart
```

### Keeping it working

- **Package upgrades.** `/etc/pam.d/sudo` and `/etc/pam.d/sudo-i` belong to a package
  (`sudo-common` on Ubuntu 26.04), and you have edited them, so an upgrade of that package may
  ask whether to keep your version. Keeping it keeps the line. Taking the package's version drops
  the line: `sudo` asks for the password as before, and step 6 puts it back.
- **Adding or removing a passkey.** What you change in Settings → Passkeys does not reach `sudo`
  by itself. A passkey added there does not approve `sudo` until you run step 4 again, and a
  passkey removed there, a lost one for example, **keeps approving `sudo` until you run step 4
  again**. Enrolling again replaces the whole list. The same holds after a change of hostname,
  which means new passkeys (see [Passkeys and the relying party
  id](#passkeys-and-the-relying-party-id)).
- **A release that changes the helper.** The installed helper is a copy and does not change with
  `git pull`. When a release's notes say under Upgrading that the helper changed, run step 3
  again exactly as written, from a root shell outside the Host Shell, with `REPO` set and the
  staging folder made (`0700`) as in step 1: stage the new file, compare its checksum with the
  release notes, and only then install it by the rename. Then check that *a* of step 7 still
  works. If it does not, the way back is not the `.orig` PAM files step 7 names: they are from
  the first install, and a package upgrade may have changed the files since. Install the previous
  helper again the same way (staged, compared with its release's checksum, renamed), or remove
  the PAM lines as under [Removing it](#removing-it).
  Never copy it straight into `/usr/local/lib/tmuxifier-sudo/`, and never edit it or copy over it
  in place: the PAM line is live, so an unchecked copy would run as root at the next `sudo` of
  any user before you could compare it, and a file caught empty by an in-place copy, or cut short
  at some points, runs as a script that ends without an error, which the PAM line takes as an
  approval. Until you copy it, the old helper keeps working as long as the server still speaks
  its protocol version; once the server does not, every request is refused, `sudo` asks for the
  password, and the server logs `host sudo: refused a request with an unsupported version: …`.

**Optional: no `sudo` tickets for the service user.** Recommended once approvals are cheap: with
this line every `sudo` of the service user asks again, so no pane holds a ticket the server could
ride. Stage it under a name with a dot, which `sudo` ignores, check it, and only then give it its
final name, as in step 1 of [Install the service](#install-the-service) (as root, with `SVC_USER`
set as in step 1 above):

```bash
F=/etc/sudoers.d/tmuxifier-sudo
echo "Defaults:$SVC_USER timestamp_timeout=0" > "$F.new"
chown root:root "$F.new" && chmod 0440 "$F.new"
if visudo -cf "$F.new"; then mv "$F.new" "$F"; else rm "$F.new"; fi
visudo -c                               # … parsed OK
```

On sudo-rs 0.2.13 this line makes every `sudo` ask again. Classic sudo 1.9.17p2 accepts the line;
its effect there was not measured. `parsed OK` shows only that the line parses, so check the
effect yourself: in the Host Shell, approve one `sudo true`, then run another, and it shows the
dialog again.

## Running without host access

A deployment that does not want the Host Shell can remove the host access block and get a server
with no way of its own to run anything outside the sandbox (what remains is under [What it
protects against](#what-it-protects-against): an account on this host that trusts the fleet key).
In `/etc/systemd/system/tmuxifier.service`, delete every line from the one that contains `host access: BEGIN` through the one that contains
`host access: END`:

```text
# --- host access: BEGIN (delete through END, and the two user@ lines of [Unit], for a server that cannot start anything outside the sandbox; the Host Shell and the APK build stop working) ---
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

An install bound to a port below 1024 cannot move as is: the unit grants no capabilities, so the
server, no longer root, cannot bind it. Move it to a port of 1024 or above first
(`TMUXIFIER_PORT`), behind a reverse proxy or tunnel if clients need the low port.

**Before the cutover** (the old service keeps running):

1. Update and build the checkout as under [Updating an existing
   deployment](#updating-an-existing-deployment), so this version's code and its `deploy/` files
   exist.
2. Do steps 1 to 4 of [Install the service](#install-the-service): the user, a password,
   lingering, its home directories and the sshd rule.
3. Copy the SSH identity into the service user's `~/.ssh`. It is the same key, so no box
   changes. Use your own key file names; the loop skips what does not exist.

   ```bash
   for f in id_ed25519 id_ed25519.pub known_hosts config; do
     sudo test -f "/root/.ssh/$f" && sudo install -m 600 -o tmuxifier -g tmuxifier "/root/.ssh/$f" "/home/tmuxifier/.ssh/$f"
   done
   ```

   If `config` names paths under `/root` (`IdentityFile`, `Include`), change them to the new home.
   `known_hosts` is copied so that the first start can take it into `data/known_hosts` ([The
   server's known_hosts](#the-servers-known_hosts)); without it every box is trusted afresh on
   first contact.
4. Check that the key does not open this host: run the command from step 9 of [Install the
   service](#install-the-service). Here the service user's key is root's old key, so root's own
   `/root/.ssh/authorized_keys` is the first place to look. Remove that key's line from each file
   the command names (if you log in to root with that key yourself, set up another key first).
5. Copy what you use in the Host Shell from root's home into `/home/tmuxifier`, then
   `sudo chown -R tmuxifier:tmuxifier /home/tmuxifier`: shell rc files, agent settings and
   logins (`~/.claude`, `~/.codex`), git and `gh` credentials, the Gradle cache. Fix absolute
   `/root` paths inside what you copied: besides rc files and agent settings, look at symlinks
   in `~/.local/bin` and at tools installed under the home (a `uv` tool's launchers each start
   with an absolute path into the old home; reinstall the tool or rewrite those lines). The Claude Code hooks and voice link you installed from
   the Host Shell's ✎ dialog went into root's home: tick them again after the move so they land
   in the new account.
6. Find every setting in `.env` (or `config.json`) that names a file by a path outside the repo
   folder, copy each file into the repo folder (see [Settings that name a
   file](#settings-that-name-a-file)), and change the setting to the new path. Typical ones are
   the FCM files and TLS files kept under root's home. Write the new path relative to the repo
   folder (`./data/fcm-service-account.json`, as `.env.example` does) so it survives a copy of the
   checkout. The old service can still read the new paths, so rollback keeps working.

Until the Host Shell has been opened once under the new unit, start no tmux as the service user
(see "The Host Shell uses a `local` session it finds" under [Limits to know](#limits-to-know)).
In the Host Shell, `sudo` asks for the **service user's** password, the one from step 1, not
the password of the admin account you used before.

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
checkout), never as root (see [Limits to know](#limits-to-know)). The restart needs your own
`sudo`, or the sudoers line from step 1 of [Install the service](#install-the-service).

The installed unit is a copy of `deploy/tmuxifier.service`, and the tmpfiles entry a copy of
`deploy/tmuxifier.tmpfiles.conf`. A later change to `deploy/` reaches a sandboxed install only
when you install them again. Steps 6 and 7 read the working-tree files of a checkout the service
user can write, so do not repeat them as they are. Generate each file once, as root, into a file
only root can write; read the difference to the installed copy; then install that same file.
Generating it once matters because the tree could change between your reading and the install.
Git output is not this check: the history and the refs are the service user's to rewrite, and
an uncommitted edit never shows in a diff between commits, so trust only the bytes you are about
to install.

Set the variables exactly as in step 6, with the same user, home, path and uid you substituted
there, then generate both files and compare them:

```bash
SVC_USER=tmuxifier; SVC_HOME=/home/tmuxifier; REPO=/opt/tmuxifier
SVC_UID=$(id -u "$SVC_USER")

NEW_UNIT=$(sudo mktemp /root/tmuxifier.service.XXXXXX)
sudo sh -c 'sed -e "s|^User=tmuxifier|User=$1|" -e "s|/home/tmuxifier|$2|g" \
  -e "s|/opt/tmuxifier|$3|g" -e "s/1001/$4/g" "$3/deploy/tmuxifier.service" > "$5"' \
  _ "$SVC_USER" "$SVC_HOME" "$REPO" "$SVC_UID" "$NEW_UNIT"
sudo diff /etc/systemd/system/tmuxifier.service "$NEW_UNIT"

NEW_TMPF=$(sudo mktemp /root/tmuxifier.tmpfiles.XXXXXX)
sudo sh -c 'sed -e "s/tmux-1001/tmux-$2/" -e "s/ tmuxifier tmuxifier -\$/ $1 $1 -/" \
  "$3/deploy/tmuxifier.tmpfiles.conf" > "$4"' \
  _ "$SVC_USER" "$SVC_UID" "$REPO" "$NEW_TMPF"
sudo diff /etc/tmpfiles.d/tmuxifier.conf "$NEW_TMPF"
```

Read every line of both outputs. An empty diff means that file has nothing to reinstall. A diff
that takes every line away means the staged file is empty (a wrong `REPO`, say): stop there,
because systemd reads an empty unit file as a masked service, which does not start again. A line
you changed by hand after step 7 (a different node path in `ExecStart=`, say) shows up here too:
make the same change in the staged file with `sudo nano "$NEW_UNIT"` and compare again. Then, in
the same shell, install exactly the files you read, and remove them:

```bash
sudo test -s "$NEW_UNIT" && sudo install -m 644 -o root -g root "$NEW_UNIT" /etc/systemd/system/tmuxifier.service
sudo test -s "$NEW_TMPF" && sudo install -m 644 -o root -g root "$NEW_TMPF" /etc/tmpfiles.d/tmuxifier.conf
sudo systemd-tmpfiles --create /etc/tmpfiles.d/tmuxifier.conf
sudo systemctl daemon-reload
sudo systemctl restart tmuxifier
sudo rm "$NEW_UNIT" "$NEW_TMPF"
```

`.env`, `tls/`, and `data/` are gitignored, so `git pull` never touches your secrets or state.

**Passkey approval for `sudo`, if you installed it.** Its helper is a copy too, in
`/usr/local/lib/tmuxifier-sudo/`, and `git pull` does not change it. When the release notes say
under Upgrading that the helper changed, run step 3 of [Installing it](#installing-it) again as
written, from a root shell outside the Host Shell, with `REPO` set and the staging folder made
(`0700`) as in step 1: stage the new file, compare its checksum with the release notes, and only
then install it, under a temporary name renamed onto the helper's. Then check that *a* of step 7
still works. If it does not, do not put back the `.orig` PAM files step 7 names (they are from
the first install): install the previous helper again the same way, or remove the PAM lines as
under [Removing it](#removing-it). Never copy it straight into place, and never copy over it or
edit it in place: the PAM line is live, so an unchecked copy would run as root at the next `sudo`
before you could compare it, and a file caught empty by an in-place copy, or cut short at some
points, runs as a script that ends without an error, which the PAM line takes as an approval.
Until you copy it, the old helper keeps working as long as the server still speaks its protocol
version; once the server does not, `sudo` asks for the password and the server logs
`host sudo: refused a request with an unsupported version: …`.

**The unit now binds `~/.ssh` read-only.** If your installed unit still has
`BindPaths=/home/tmuxifier/.ssh`, the comparison above shows that line changing to
`BindReadOnlyPaths=`. Install it as above. With or without the new unit, the first start on this
version copies `~/.ssh/known_hosts` to `data/known_hosts` once and the server uses that file from
then on ([The server's known_hosts](#the-servers-known_hosts)); until the unit is installed
again, `~/.ssh` simply stays writable for the server. Three things to check before the restart,
all in that section: host keys you keep in a file other than `~/.ssh/known_hosts` are not
copied; an ssh config that writes under `~/.ssh` for a jump host stops working under the new
unit; and the server refuses to start, with a line that says so, if the path of its data
folder holds anything but ASCII letters, digits and `_ . @ + , -` (ssh could not be given such
a path). If you ever go back to an earlier version, put the earlier unit back with it: earlier
code under the read-only unit cannot record a new box's key or forget an old one.

**The unit now sets `PrivateUsers=true`.** It closes [the way around through
`/proc`](#the-way-around-through-proc). If your installed unit does not have the line, the
comparison above shows it as added: install the unit as above, then run the checks under
[Verify](#verify). Nothing in the app depends on it, so an earlier version runs under the new unit
and this version under the earlier one; until you install it, the way around stays open. If the
service does not start with the line (it was measured on one distribution, on a virtual machine;
a container may refuse the namespace), `systemctl status tmuxifier` says so: remove the line, run
`sudo systemctl daemon-reload`, and start it again.

**An install that runs as root keeps working.** The unit you installed is a copy in
`/etc/systemd/system/`, `git pull` does not touch it, and without
`TMUXIFIER_HOST_RUNNER=user-manager` the server runs everything as it always did, its
`~/.ssh/known_hosts` included. Do not copy the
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
git diff --cached                    # PII scrub: no real domains, IPs, emails or hostnames
VERSION="v$(node -p "require('./package.json').version")"
test "$(node -p "require('./package-lock.json').version")" = "${VERSION#v}"
test "$(node -p "require('./package-lock.json').packages[''].version")" = "${VERSION#v}"
git commit -m "feat(…): description" # conventional-commit style
git tag -a "$VERSION" -m "$VERSION"  # tag must match the package/lockfile version
git push origin main "$VERSION"
PREV="$(git describe --tags --abbrev=0 "$VERSION^")"  # the release before this one
REPO_URL="$(gh repo view --json url --jq .url)"
NOTES="$(mktemp)"                      # outside the repo, so git add -A never stages it
git log --no-merges --format='--- %s%n%b' "$PREV..$VERSION"  # what the notes are written from
git diff --stat "$PREV" "$VERSION" -- deploy/tmuxifier-sudo-helper.mjs  # any output: Upgrading gives the helper's sha256
# Write the release notes into "$NOTES" (rules below), then scrub them as you scrubbed the diff.
test -s "$NOTES"
gh release create "$VERSION" --title "$VERSION" --notes-file "$NOTES"
rm "$NOTES"
test -n "$(git ls-remote --tags origin "$VERSION")"
test "$(gh release view "$VERSION" --json tagName --jq .tagName)" = "$VERSION"
```

Every release carries release notes written for the operator who updates: what changed for
them, and under `### Upgrading` anything they must do (rerun setup on boxes, install the unit
again, a new setting, the sudo helper's sha256 when the helper changed). The shape and the rules are in `CLAUDE.md`, under "Shipping". The notes
are public, so scrub them as you scrub the diff.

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
