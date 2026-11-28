# Deploying Tmuxifier

Tmuxifier is self-contained: the app, its configuration, secrets, TLS material, and
runtime state all live **inside the repo folder**. A deployment is a checkout of the repo
plus a small systemd unit that runs `node src/server/index.js` from it.

Everything below assumes the repo lives at `/root/tmuxifier` (the path used by the sample
unit); adjust paths if you install elsewhere.

## What lives where

| Path | Tracked in git? | Contents |
| --- | --- | --- |
| `.env` | no (gitignored) | All `TMUXIFIER_*` config, incl. password hash + cookie secret (mode `0600`) |
| `config.json` | no (gitignored) | Optional camelCase alternative to `.env`; also where the UI persists `localShell` |
| `tls/` | no (gitignored) | `cert.pem` / `key.pem` for HTTPS (private key stays out of git) |
| `data/` | no (gitignored) | `boxes.json`, `fleet-jobs.json` (Fleet Command history), `proxmox.json` (encrypted Proxmox host/key/preset profiles), `netbox.json` (NetBox settings with an encrypted API token), **`services.json`** (standby-dashboard service tiles — a credentialed tile's secret, i.e. a Pi-hole app password or a TrueNAS/UniFi/Immich API key, is encrypted), `provision-jobs.json` (provision history), `setup-jobs.json` (server-side box setup job history), `proxmox-lifecycle-jobs.json` (LXC power/deprovision job history), `voice.json` (voice enable flag + selected model), `voice-jobs.json` (whisper install job history), `health-events.json` (in-app health event log), `auth-state.json` (the logout session-revocation watermark), `passkeys.json` (enrolled WebAuthn credentials and the passkey-only flag — public keys only, so unlike the encrypted files above nothing in it is sealed, though it's still `0600`), scraped service favicons (`data/icons/`), and SSH ControlMaster sockets (`data/cm/`) |
| `deploy/tmuxifier.service` | yes | Sample systemd unit (no secrets) |
| `.env.example` | yes | Template for `.env` |

**Secrets at rest live in `.env` (password hash, cookie secret, Claude OAuth token) and in three
`data/` files sealed with AES-256-GCM: `proxmox.json`, `netbox.json`, and `services.json`.** All
three derive their key from `TMUXIFIER_COOKIE_SECRET`, so rotating that secret makes every one of
them undecryptable — you must re-enter the Proxmox token/keys/root password, the NetBox token, and
each credentialed service tile's key afterward. Back up `.env` alongside `data/`, or the backup
cannot be read.

## First-time setup

```bash
git clone https://github.com/mmakam2/tmuxifier.git /root/tmuxifier
cd /root/tmuxifier
npm install
npm run build

# 1. Credentials -> writes ./.env (mode 0600) with the password hash + cookie secret
npm run set-password

# 2. (optional) other settings: copy the template and edit
cp .env.example .env   # only if you didn't run set-password first; otherwise edit ./.env
```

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

Paths are resolved relative to the service's working directory (the repo root). Setting both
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

Tmuxifier stores no SSH keys — it runs the system `ssh` client as the **service user** (`root`
in the sample unit, with `HOME=/root`) and uses that account's `~/.ssh`. For connections to stay
passwordless, that account needs a private key the boxes trust. Use a **dedicated management key
with no passphrase** so the unattended service can authenticate without an agent — this key can
reach every box in your fleet, so treat it as a high-value secret.

**1. Put the key in the service user's `~/.ssh` on the Tmuxifier host.** Either generate a fresh
dedicated key on the host, or upload an existing one from your workstation:

```bash
install -d -m 700 ~/.ssh

# Option A — generate a fresh dedicated key on the host (no passphrase):
ssh-keygen -t ed25519 -N '' -f ~/.ssh/id_ed25519 -C tmuxifier

# Option B — upload an existing management key from your workstation instead:
#   scp ~/.ssh/id_ed25519 root@<tmuxifier-host>:~/.ssh/id_ed25519
chmod 600 ~/.ssh/id_ed25519
```

If you uploaded only the private key, recreate its public half:
`ssh-keygen -y -f ~/.ssh/id_ed25519 > ~/.ssh/id_ed25519.pub`.

**2. Authorize the public key on each box** (repeat per box):

```bash
ssh-copy-id -i ~/.ssh/id_ed25519.pub user@box
```

**3. Confirm a passwordless connection** from the service user's shell — Tmuxifier runs the exact
same `ssh`, so if this works, adding the box in the UI will too:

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
just built works with any Firebase project — or none.

## Install the service

The repo ships a ready-to-use unit at `deploy/tmuxifier.service`, which assumes the repo is at
`/root/tmuxifier` running as `root`:

```ini
[Unit]
Description=Tmuxifier - web dashboard for managing SSH/tmux boxes
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=root
WorkingDirectory=/root/tmuxifier
# HOME must be set so the ssh children find ~/.ssh (keys, config, known_hosts)
Environment=HOME=/root
ExecStart=/usr/bin/node /root/tmuxifier/src/server/index.js
Restart=on-failure
RestartSec=2
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
```

```bash
sudo cp deploy/tmuxifier.service /etc/systemd/system/tmuxifier.service
# edit User=/WorkingDirectory=/HOME= if you are not running from /root/tmuxifier as root
sudo systemctl daemon-reload
sudo systemctl enable --now tmuxifier
systemctl status tmuxifier
```

`HOME` is set in the unit (not via `.env`) so the `ssh` child processes can find `~/.ssh`.
The app reads `.env` itself; secrets are deliberately **not** placed in the process
environment, so they are not inherited by the `ssh`/`tmux` children.

Verify it is up. Derive the URL the server actually binds to from your own
config (scheme from TLS, host/port from `.env`) so the check always hits the
deployed bind address — not loopback, which won't answer when `TMUXIFIER_BIND`
is a routable address:

```bash
BASE="$(node -e "import('./src/server/config.js').then(({loadConfig})=>{const c=loadConfig();process.stdout.write(((c.tlsCert&&c.tlsKey)?'https':'http')+'://'+c.bindAddress+':'+c.port)})")"
curl -sk -o /dev/null -w '%{http_code}\n' "$BASE/"        # 200
curl -sk -o /dev/null -w '%{http_code}\n' "$BASE/api/me"  # 401 until you log in
```

## Updating an existing deployment

```bash
cd /root/tmuxifier
git pull
npm install          # only needed if dependencies changed
npm run build        # rebuild the web bundle
sudo systemctl restart tmuxifier
```

`.env`, `tls/`, and `data/` are gitignored, so `git pull` never touches your secrets or state.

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

Keeping the cookie secret stable means existing logins survive a password change. See
[configuration.md](configuration.md) for the full configuration reference and the
[README's Security section](../README.md#security) for the security model.
