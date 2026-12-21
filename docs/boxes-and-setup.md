# Boxes & setup jobs

What happens when a box is added: the server-side setup job, the tools checklist, the Claude
Code statusline push, and AI CLI auth seeding. Part of the [Tmuxifier docs](../README.md).

The Add box and Edit box dialogs are laid out as tabs under one **Save** (or **Add**):

- **Box**: how the box is reached (host, label, tag, user, port, ProxyJump), its tmux session,
  and its [Proxmox association](proxmox.md) when a Proxmox host is configured.
- **Setup**: what the setup job installs: the terminal options, the tools checklist, AI CLI auth
  seeding and the post-setup script, all described below.
- **Agents** (Edit only): [agent messaging](agent-messaging.md) and [agent workers](#agent-workers).

Save applies every tab at once, whichever one is open. A tab that is not open shows a mark while
it holds something Save will act on: **Setup** shows how many things are ticked (a new box starts
with one, Oh My Tmux), and **Agents** shows `edited` when its settings were changed. If a setting
is refused, its tab is brought back with the message under it. Saving an existing box runs its
setup job again, ticked or not, which the Setup tab says in its first line.

The one exception is a box linked to a Proxmox guest that is **stopped**: there is nothing to set up
over SSH, so Save keeps your changes, starts no setup job, and says so. The Setup tab says it before
you save. What was ticked there is not remembered: start the guest and save again. Tmuxifier asks
the cluster at that moment, and only a guest it reports as stopped is skipped. When the cluster
cannot be reached, the guest is missing, or the box has no link, setup runs and reports what it
finds.

With **Oh My Tmux** ticked, setup installs it when it is not there yet, turns a `set -g mouse on`
line in its `~/.tmux.conf.local` off, and adds `set -s set-clipboard on` there unless the file
already has a `set-clipboard` line of yours, so that a copy made inside an app in the terminal
reaches your clipboard (see [Copying out of a terminal](terminal.md#in-app-copy-and-tmux), which
also says what that setting allows).

Each terminal runs `ssh -tt <box> "tmux -u new-session -A -s <session>"` (`-u` forces UTF-8
output so glyphs survive a C/POSIX locale). `<session>` is the box's tmux session
name — set per box in the Add/Edit dialog's **tmux session** dropdown, or with the star in a
pane's [session dropdown](terminal.md#the-default-session), defaulting to `web`.
(A pane you point at a session the terminal did not create, a worker's or one of your own,
attaches to it and never creates it: see
[When a pane's session ends](terminal.md#when-a-panes-session-ends).)
The dropdown carries the same hierarchy as the [pane header's](terminal.md): every live
session (from the cached status snapshot, or a fresh probe via ⟳) with its windows indented
beneath it, plus a `Create New Session…` row that reveals a free-text field for a session that
doesn't exist yet. Because tmux runs on the box, the session and its processes survive
disconnects. A 45s server-side grace window makes brief reconnects seamless; after that the
local ssh process is dropped while the on-box session keeps running.

Editing a box refreshes the dropdown automatically from the host, so sessions and windows
created outside Tmuxifier — including from the command line — show up without clicking ⟳.
Picking a window row there acts immediately: it's a live tmux window-select on the box, not
form state, so it doesn't wait on Save — the session half is still written on Save like any
other field, and a failed live switch snaps the dropdown back rather than saving a change
that never happened. Picking a window that belongs to a *different* session moves that
session's window on the box straight away too, but the pane won't show it until Save
switches the box over, which is what the hint under the dropdown says. Add mode has no box
yet to run a live window-select against, so once you ⟳ a host's sessions their windows
appear in the dropdown for orientation but disabled — `web (default)` and `Create New Session…`
are the only rows you can actually pick until the box exists.

The Edit dialog can also **create** a session on the box right away (detached, without
switching to it): type a name below the dropdown and hit Create. It appears in the dropdown
and in the [pane header's](terminal.md), ready to be switched to. Switching the active
session — by saving the dialog with a different pick, or from the pane header's dropdown —
reconnects every open terminal for that box to the new session; the old session keeps
running on the box.

## The setup job

When a box is added, Tmuxifier persists the box immediately and starts a **server-side setup
job**. The job checks for `tmux`, installs it through a known package manager when possible
(`apt-get`, `dnf`, `yum`, `pacman`, `apk`, or `zypper`), applies any selected shell/theme
options and tools, and creates the configured tmux session last. Because the job runs on the
server rather than in the page, closing the panel — or the tab, or losing the network — does not
interrupt it; reopening shows the same job still running.

A failed setup **keeps the box**. The panel offers **Retry**, and removal is a separate,
explicit action, so a box is never silently withdrawn from your list. Two cases surface their own
button instead of a plain error: a sudo-password prompt or a password-authenticating box stalls
the job as *needs interactive*, with **Finish interactively** opening a real terminal to answer
it. While a box's setup job is still running, clicking that box shows the live setup panel rather
than a terminal — a shell started mid-setup would hold an environment predating the tools and
credentials being installed.

Removing a box closes any local terminal process for that box and best-effort kills the
configured remote tmux session before deleting the box. It does **not** forget the host's
`known_hosts` entry: the machine still exists, and its key has not changed.

Another tab or browser that has the box docked is not told at once. It notices at its next status
read after the server's next sweep, so usually within a minute: the box leaves its sidebar and its
pane leaves the stage, with one line saying why (`db01 is no longer in Tmuxifier. Its pane was
closed.`). A tab in the background shows the line when you next look at it. Selecting a layout in
the Layouts manager reads the box list first, so it never waits for that minute.

## Additional tools

The Add/Edit Box modal's **Setup** tab (and the [Proxmox Provision form](proxmox.md)) also offer a
**Tools** checklist that runs in the same provisioning step, in two groups. **System**: a full
system update/upgrade, curl, git, the GitHub CLI, Node.js 26 + npm and Bubblewrap. **Agent CLIs**:
Codex, Claude Code, Antigravity, OpenCode and pi. All of it uses the same idempotent multi-distro
install script. Ticking Claude Code or OpenCode shows a line under the checklist saying what that
checkbox does beyond installing the CLI.

Each tool is installed only if the box doesn't have it, at the newest version available from its
source. A copy already on the box is never upgraded or reinstalled, including one older than the
versions below, so re-running provisioning is not an upgrade path. To update packages already on
a box, tick **System update & upgrade**, or use [Fleet Command](fleet-and-health.md).

Debian and Ubuntu archives ship a Node several majors behind (both Debian 12 and Ubuntu 24.04
carry 18), older than the agent CLIs want, so on apt-, dnf- and yum-based boxes the tool installs the pinned major from
[NodeSource](https://github.com/nodesource/distributions) instead; Arch, Alpine and openSUSE
keep their own current packages.

A fresh NodeSource install then moves npm from the version bundled with Node to its newest
release. If that release doesn't support the box's Node, npm refuses the install and the bundled
version stays. On Arch, Alpine and openSUSE, npm comes from the distro's own package instead.

**pi** is installed from npm (`@earendil-works/pi-coding-agent`) and ticks Node.js along with it.
pi states the oldest Node it runs on (22.19 at pi 1.6.0), and setup has npm enforce that: on a box
whose existing Node is older, the install is refused, the setup job fails with
`tmuxifier: pi was not installed…` in its log, and nothing of pi is left behind. Setup never
upgrades a Node that is already there, so upgrade Node on that box yourself and run setup again.
The checkbox only installs the CLI: pi's agent state comes from the reporter described under
[The OSC reporter](#the-osc-reporter-codex-pi-antigravity), which every setup run
installs whether or not pi is ticked.

## The Claude Code checkbox

The **Claude Code** entry in that tools checklist is one knob for the whole Claude stack.
Ticking it makes the setup run do five things, each skipping cleanly when already present:

- **Install the CLI** if the box doesn't have it (an existing install is left untouched).
- **Push this host's statusline**: merges a `statusLine` block into the box's
  `~/.claude/settings.json`, preserving every other key in that file. The statusline needs
  `jq` to render: on a box without it, the step also tries to install it with the box's package
  manager (through `sudo` when not root; a failure changes nothing else).
- **Install the agent-state hook**: a small Claude Code hook that records whether the agent
  is working or waiting for you, for its own tmux pane — the **only** source the agent chips, the
  sidebar's agent rows, and the agent notifications read. There is no guessing from
  terminal output. The hook never blocks or modifies the agent: it only writes a one-line
  state file under `~/.tmuxifier-agent/`, and its settings.json entries are merged
  alongside any hooks you already have, never over them. The state is that of the pane's own
  Claude Code. A `claude -p` run inside that session (by the agent through its Bash tool, or
  left running in the background by a plugin or a script) fires the same hooks, and the hook
  ignores it: it cannot change or clear the pane's state, and its mail listener and
  delivery confirmation stand down the same way. Boxes set up before v1.24.95 get this with
  their next setup run with Claude Code ticked; a running claude need not be restarted.
- **Install agent messaging**: the `tmx` command (`~/.tmuxifier-mail/tmx`, linked from
  `~/.local/bin/tmx`), a Claude Code skill that teaches the agent to use it, three hook entries
  (`SessionStart` and `Stop` listen for mail, `UserPromptSubmit` confirms delivery) merged beside
  your own hooks, two permission rules in `permissions.allow` (`Bash(tmx *)`, so Claude Code runs
  `tmx` without asking, and `Read(~/.tmuxifier-mail/files/**)`, so it reads a file it fetched
  with `tmx fetch` without asking), and, on Claude Code 2.1.228 or later, two auto-mode entries.
  Until you turn
  messaging on for the box, `tmx` reaches nothing and the listener only retries quietly; see
  [Agent messaging](agent-messaging.md). This phase also runs when only **OpenCode** is ticked
  (see [The OpenCode checkbox](#the-opencode-checkbox)), and it acts only on the agents you
  ticked: the Claude Code parts above (skill, hooks, the two rules, auto-mode entries) are written only
  with **Claude Code** ticked and `claude` on the box. It is skipped, with the reason on the
  job's `agent-mail` line, when none of the ticked agents is on the box, on a box without `curl`,
  or with another `tmx` in `~/.local/bin`, and left out entirely when `TMUXIFIER_AGENT_MAIL=off`.
- **Prepare the voice link**: writes a user-level ALSA config (`~/.asoundrc`) that makes the
  box's default microphone a pipe Tmuxifier feeds from your browser, creates that pipe under
  `~/.tmuxifier-voice/`, installs `alsa-utils`, and turns Claude Code's voice mode on in its
  settings.json unless you already chose (`/voice off` stays off). A box that already has its own
  `~/.asoundrc` is left alone and the step reports `skipped`. See [Voice dictation](terminal.md#voice-dictation)
  for what the link does. The pipe is fed by a small Python program the step installs on the box
  (`~/.tmuxifier-voice/writer.py`): your browser's audio while a link is up, and otherwise
  **silence, in real time**, from a tiny resident feeder the step starts — so pressing Space in
  Claude Code while nothing is linked simply ends with Claude's own "No speech detected". That
  feeder costs nothing while nobody is listening (its write just blocks), a link takes it over
  and hands back to it when the link ends, and a `SessionStart` hook the step adds to Claude
  Code's settings re-starts it after a reboot (`~/.tmuxifier-voice/ensure.sh`, a no-op while one
  is running). Re-running setup with Claude Code ticked replaces the running feeder with the
  program that run installs, without a gap in the feed; a mic link that is live at that moment
  is left alone and hands over to a current feeder when it ends. If the new feeder does not
  come up, the step still reports ✓ and adds "the silence feeder did not start". The device the config names, `~/.tmuxifier-voice/mic`, is a symlink onto the
  real pipe (`mic.fifo`, beside it) while something feeds it, and onto a path that does not exist
  after a clean shutdown — so a press then fails with an error rather than a hang (a pipe nobody
  feeds blocks forever) or a crash (a source that never blocks, such as `/dev/zero`, makes ALSA
  capture spin at CPU speed until the box is out of memory; that was v1.24.59). A box without
  `python3` gets no voice link at all (the step reports `skipped`) rather than an unsafe
  substitute. What the pipe carries is whatever Claude Code negotiates with ALSA, and the step
  picks one of two recipes for it: on a VM or a bare-metal box Claude reads the pipe directly
  and hears you at full quality (`pipe: direct` in the job's `voiceLink` result, as `GET /api/setup/:id` returns it; the
  setup panel shows only what happened to the voice setting); in an unprivileged LXC
  container the kernel may cap every pipe at 8 KB — pipe memory is accounted per user across
  the whole host, and a container's root is the same host user on every container — which is
  too small for Claude's reads, so the step falls back to the recipe that puts ALSA's rate
  converter in the way (`pipe: rate`): it works, with speech reaching Claude slightly
  stretched. To get the direct recipe on containers, set `fs.pipe-user-pages-soft = 0` on the
  Proxmox host (a line in `/etc/sysctl.d/`, then `sysctl --system`; it lifts a limit that only
  guards against unprivileged users hoarding pipe memory) and re-run setup with Claude Code
  ticked — the choice is made when the step runs, and a running `claude` must be restarted to
  read the new recipe.

Two things are worth knowing before you tick it on a box that isn't a plain headless server.
First, the ALSA config claims the **default** device: on a box that has real audio hardware and
no `~/.asoundrc` of its own, capture becomes your browser microphone and playback goes to
`/dev/null` for every program that asks for `default`. A box that already has an `~/.asoundrc`
is never touched (the step reports `skipped`), so writing your own config is how you keep a
real sound card. Second, ticking **Claude Code** now performs a package install over sudo
(`alsa-utils`, unless `arecord` is already there) — so on a box that needs a sudo password the
setup job parks at **needs sudo** and waits for you to finish it interactively, where before it
might have completed unattended.

On a box with a pre-existing Claude install, ticking the checkbox simply adds whatever is
missing. Unchecked means setup installs and refreshes nothing Claude-related — no CLI install, no
statusline, no agent-state hook refresh, no messaging hooks, skill or rules, no voice link (the
messaging step may still run for a ticked **OpenCode**, but then writes only OpenCode's half and
the shared `tmx`). So if a running claude's sidebar row shows `claude` where its state chip should be, and its
pane has no chip:
open the box's Edit dialog, tick **Claude Code**, save, and once the setup job reports done, restart
claude in that pane (Claude Code reads its hooks at startup).

To remove the hook from a box: delete every `tmuxifier-agent-hook` entry (thirteen, under eleven hook events) from the box's
`~/.claude/settings.json` and `rm -rf ~/.tmuxifier-agent`. With it removed, that box reports
no agent state at all; the next setup run with Claude Code ticked reinstalls it.

## The OpenCode checkbox

The **OpenCode** entry in the tools checklist is the same kind of one knob for OpenCode. Ticking
it makes the setup run do three things, each skipping cleanly when already present:

- **Install the CLI** if the box doesn't have it, with OpenCode's official installer. The binary
  lands in `~/.opencode/bin/opencode`. The installer is told not to edit your rc files; setup
  adds its own single PATH line instead, tagged `# tmuxifier-opencode-bin`, to `~/.profile`,
  `~/.bashrc` and `~/.zshrc`, and a re-run replaces that line rather than adding another. An
  existing install (on PATH or in `~/.opencode/bin`) is left untouched. Installing it from npm
  works the same for Tmuxifier: both report `opencode` as the pane's command.
- **Install the agent plugin**: a small OpenCode plugin that records whether the agent
  is working, needs you, or has finished, in the same one-line state files under
  `~/.tmuxifier-agent/` that the Claude Code hook writes. Like the hook, it is the **only**
  source of OpenCode's state: nothing is read off the screen. The same plugin is OpenCode's
  half of [agent messaging](agent-messaging.md): it waits for mail on the box, wakes the
  OpenCode session with it, and lets a plain `tmx` command run without a prompt unless you have
  shell permission rules of your own. The messaging part needs OpenCode **2.3.0 or later**: setup
  asks the box's OpenCode for its version, and on an older one the plugin is installed and
  reports state but never listens, and the row reads
  `opencode-plugin ✓ (agent messaging needs OpenCode 2.3.0 or later)`. A version setup could not
  read gets the same note, but the plugin checks OpenCode's version itself when it runs, so it may
  still listen. The plugin is written to
  `~/.config/opencode/plugins/tmuxifier-agent.js` (or under `$OPENCODE_CONFIG_DIR` when that is
  set). OpenCode loads every file in that directory on its own, so there is no settings file to
  merge and nothing of yours is touched. A box without OpenCode reports
  `opencode-plugin skipped (no OpenCode on the box)` and the setup still succeeds.
- **Install agent messaging** (the `agent-mail` step, which runs before the plugin step): the
  `tmx` command and the skill that teaches the agent to use it, written to
  `~/.config/opencode/skills/tmuxifier-mail/SKILL.md` (or under `$OPENCODE_CONFIG_DIR`). On a box
  with OpenCode and no Claude Code the row reads `agent-mail ✓ (OpenCode's part arrives with the
  OpenCode plugin)`: there is no OpenCode settings file to merge, and the listener is the plugin
  above. With only **OpenCode** ticked, nothing of Claude Code's is written, even on a box that
  has `claude`; with both ticked it writes both halves, and if OpenCode's config directory cannot
  be written then, Claude Code's half still lands and the row carries the note `OpenCode skill
  could not be written`. Like the Claude Code one, it is left out entirely when
  `TMUXIFIER_AGENT_MAIL=off`.

There is no restart step. OpenCode runs **one shared server process per user**
(`opencode serve`), which every `opencode` TUI on the box connects to and which keeps running
after the last TUI exits. The plugin runs inside that server, and the server watches its plugin
directory, so it picks up a freshly written (or updated) plugin within seconds, even with TUIs
already open. One caveat for mail: an OpenCode project that was open when the plugin was installed or
updated may need an OpenCode restart before it receives messages.

That shared server is also why the plugin can't tell two TUIs in the same directory apart: it
matches each OpenCode session to **every tmux pane that runs `opencode` in the same directory**.
Each such pane is tracked on its own, a TUI in a background window too, but two TUIs started in
one directory both show the combined state of everything OpenCode is doing there. TUIs in
different directories are tracked separately. When a TUI exits, its pane's state is cleared within
about 15 seconds. A box set up before per-pane state existed needs a setup rerun to get it; until
then its OpenCode panes share one state per tmux session. For messaging the ambiguity is
different: mail goes to one pane per tmux session, and neither of two TUIs in one directory in
different tmux sessions receives mail; see [its limits](agent-messaging.md#limits-in-this-version).

Unchecked means setup installs and refreshes nothing OpenCode-related — no CLI, no plugin, no
messaging skill. To remove the plugin from a box: `rm ~/.config/opencode/plugins/tmuxifier-agent.js`, then stop
the `opencode serve` process so the copy it already loaded stops reporting (it clears its own
state files on the way out, and the next TUI starts a fresh server). With it removed, that box
reports no OpenCode state at all; the next setup run with OpenCode ticked reinstalls it.

## Seeding AI CLI auth

Both surfaces also offer a **"Seed AI CLI auth (claude/codex) from this host"** checkbox
(unchecked by default). Ticking it copies the *Tmuxifier host's own* AI CLI subscription
credentials onto the box once its setup job reports done: a Claude Code OAuth token and/or the
host's live Codex login. This needs one-time setup on the Tmuxifier host itself, per CLI you want
seeded — skip either one and that target is silently skipped per box:
- **Claude**: run `claude setup-token` on the Tmuxifier host and put its output in `.env` as
  `TMUXIFIER_CLAUDE_OAUTH_TOKEN=sk-ant-oat-EXAMPLE`.
- **Codex**: run `codex login` on the Tmuxifier host so `~/.codex/auth.json` exists there —
  Tmuxifier reads it live at seed time and never stores a copy of its own.

The form shows per-CLI readiness next to the checkbox — a CLI that isn't set up on the
Tmuxifier host shows the exact command to run (`claude setup-token` / `codex login`), and the
checkbox is disabled when there is nothing to seed yet.

On the sandboxed unit ([DEPLOY.md](DEPLOY.md#limits-to-know)) the server sees
`~/.codex/auth.json` through a single-file bind, made only if the file exists when the service
starts. A `codex login` done after the service started is not visible to the server until you
restart the service, so the readiness row keeps saying there is no Codex login; and if the file
is replaced later, the server may keep using the old one until a restart. Restart the service
after `codex login`, and after logging in again. This is a known limit of the single-file bind.

Either secret travels to the box over stdin on the same SSH connection used for provisioning —
never in a command line, a script file, a log, or an API response. On the box, the Claude token
is stored in its own file, `~/.tmuxifier-auth/claude-token` (directory `0700`, file `0600`), and
`~/.profile`, `~/.bashrc` and `~/.zshrc` (whichever exist; `~/.profile` is created if missing)
each get one tagged line that exports `CLAUDE_CODE_OAUTH_TOKEN` from that file. The rc files
themselves hold no secret, so a dotfile manager or backup that copies them carries nothing
sensitive, and their permissions are left as they were. Boxes seeded before v1.24.68 kept the
token as a plaintext `export` line in those rc files; seeding such a box again replaces that line.
Deleting the token file un-seeds the box for new shells (the rc line does nothing without it).
**Seeding hands that box your Claude and/or Codex subscription identity, exactly as if you'd
logged in on it yourself — seed only boxes you trust the way you'd trust anyone holding your own
login.** Seeding needs a browser session: the Android app and the MCP server can't request it.

## The OSC reporter (Codex, pi, Antigravity)

Every setup run also pushes a small python3 reporter to `~/.tmuxifier-osc/reporter.py`. There is
no checkbox: it is always on, and it records the same one-line state files under
`~/.tmuxifier-agent/` that the Claude Code hook writes. It listens to the raw output of tmux
panes (`tmux pipe-pane`) for **OSC 7501 "Program Status"** reports, which agents emit as they
change state. One resident process per box attaches a listener to any pane whose command is
`codex`, `pi` or `agy` (and `opencode`, but only when the OpenCode plugin file above is absent: the
plugin always wins), and detaches after three consecutive 2-second passes that no longer match, so a new agent pane is
picked up within about 2 seconds. The status
probe starts it (and keeps the current version running) on every poll, so a setup rerun upgrades
it live: running listeners are handed over to the new version mid-turn and keep their state, so
nothing but the output of one pipe round-trip is lost. The reporter only ever opens a pipe on a
pane that has none and only ever closes one its own live listener is reading, so a `pipe-pane` of
your own on an agent pane is left alone (it also stops the reporter for that pane). A box without
python3 or tmux reports `osc-reporter skipped (no python3 on the box)` /
`(no tmux on the box)` and the setup still succeeds.

Each listener records its own pane's state only, so two Codex panes split in one window, or an
agy in a background window, each show their own. A box whose reporter was installed before
per-pane state needs a setup rerun for this; until then the Codex, pi and agy panes of one tmux
session share one state. The rerun upgrades running listeners in place, mid-turn included.

- **Claude Code is not covered.** It probes with `OSC 7501;?` and then DA1; tmux answers DA1
  itself, so Claude concludes the terminal doesn't support the sequence and never reports inside
  tmux. Its hook stays its source.
- **pi** probes the same way, so setup adds one tagged line, `export PI_PROGRAM_STATUS=1
  # tmuxifier-osc-pi`, to `~/.profile` (created if missing) and to `~/.bashrc` / `~/.zshrc` only when they already
  exist (a re-run replaces it); that
  makes pi report unprompted. Restart pi in a new shell to pick it up.
- **Antigravity CLI (`agy`)** probes the same way as Claude Code and pi, so setup adds two tagged
  lines, `export AGY_CLI_OSC7501=on # tmuxifier-osc-agy` and a shell function named `agy`
  (`# tmuxifier-osc-agy-attach`), to the same files under the same rule as the pi line. Restart
  agy in a new shell to pick them up. Verified against agy 1.5.3. Tool approvals read `blocked`
  (permission) and agy's own questions `blocked` (question). The two start-up prompts, folder
  trust and the sign-in menu, are sent a fraction of a second after launch and never repeated,
  before the reporter's 2-second loop has attached. Inside tmux the `agy` function attaches the
  reporter's listener to its own pane and then runs the real agy, so both prompts are seen: folder
  trust reads `blocked` (permission) and the sign-in menu `blocked` (elicitation). The box-side
  marker is written about 0.2 seconds after launch, and the app shows it at its next status poll.
  Outside tmux, or when python3 or the reporter is missing or fails, the function just runs agy.
  The function is defined only in interactive shells, and only when no alias or function named
  `agy` exists when the line is read (your own is kept as it is). In those shells
  `command -v agy` and `type agy` report a function; scripts and non-interactive shells, setup's
  own tool check among them, see the binary. `command agy`, a box whose startup command
  is `agy` (tmux runs it through the default shell's `-c`, which reads no rc function), and a pane
  on a tmux server other than the default one get no pre-attach: the loop attaches within 2
  seconds, the start-up prompt usually reads `idle`, and you answer it in the pane. The opt-out is
  `alias agy='command agy'` in any rc file your shell reads; it works above or below the tagged
  line and survives setup runs. The function costs one Python start per launch (about 25 ms) and
  never touches a pane that already has a pipe. If agy does not start, the listener is detached
  and its `ready/start` removed within about 10 seconds: the `attach` role starts the reporter's
  loop when none is running, so this holds even when Tmuxifier is not polling the box.
  The tagged lines are appended after anything already in the rc file and moved back to the end
  on every setup run, so your own `export AGY_CLI_OSC7501=off` earlier in the file is kept but
  overridden. agy never sends a clear, and its last report on `/exit` or ctrl-c is `idle`: the pane
  stops counting as an agent at the next status poll and its marker is removed about 4-6 seconds
  after agy quits, when the reporter detaches the pane. agy moves a long-running shell command to
  the background, reporting the turn as finished and then working again when the command ends, so
  one prompt can read as two finished turns.
- **Codex** reports natively from 0.163 on (the 0.167 binary carries the sequences), but this
  has **not been captured live yet**: it still needs a Codex sign-in on the test box. On a box
  whose Node predates `process.execve`, Codex runs as `node` and is not detected.
- **OpenCode** without the plugin: its root record aggregates **every session of the user's
  shared server**, so a pending permission in another TUI reads as `blocked` here. Tick the
  OpenCode checkbox for the plugin.

The Host Shell gets the reporter through its Claude hooks knob (`PATCH /api/local-shell`).

To remove it: `rm -rf ~/.tmuxifier-osc` and delete the tagged rc lines (`# tmuxifier-osc-pi`,
`# tmuxifier-osc-agy`, `# tmuxifier-osc-agy-attach`); the next setup run reinstalls them.

## Post-setup script

The setup form's last section picks one of Fleet Command's **saved scripts** to run
on the box once everything else is installed. The order is deliberate:

```
tools & shell framework → AI-auth seeding → Claude statusline → agent hooks
  → agent messaging → voice link → OpenCode plugin → OSC reporter → your saved script
  → tmux session created
```

Your script runs *before* the box's tmux session exists, so anything it writes to
`.zshrc`, `.bashrc` or `.tmux.conf` is picked up by that session's first shell. It
runs non-interactively over the same SSH connection as the rest of setup, so it
cannot answer a sudo password prompt — use a box that sudoes without one, or run
the script from Fleet Command afterwards.

The picker appears in both the Add/Edit Box modal and the Proxmox hub's Provision
tab. Selecting **None** (the default) runs nothing.

**A failing script never fails the setup job.** Everything Tmuxifier installed
succeeded and the box is usable, so the job still reaches `done` and the result is
reported on its own line — `bootstrap failed (exited 2)` — with the script's full
output in the job log above it. Re-run it from Fleet Command once you have fixed it;
retrying the setup would reinstall everything just to retry the script.

The script is resolved by id when it runs, not snapshotted when you pick it, so
editing it between clicking Provision and the phase starting means the edited
version runs. One deleted in that window is reported as
`bootstrap skipped (saved script no longer exists)`. The *name* recorded on the job
is frozen, so renaming a script later never rewrites what a past job says it ran.

## Agent workers

A **worker** is a Claude Code that Tmuxifier starts for you on a box, in its own tmux session and
in a project folder you chose, with nobody attached. You can open it afterwards like any session.
An agent on another box can ask for one with a message, and you can start one yourself from a
pane. This page covers the two places where you set it up and use it; what agents can do with
workers, the folder-trust tick, and what happens when a start goes wrong are in the
[agent messaging guide](agent-messaging.md#starting-an-agent-on-a-box-that-has-none).

### The Edit Box section

The **Agent workers** section is in the Edit dialog only, not in Add, on its **Agents** tab below
the messaging section. It shows whether or not agent messaging is on, because starting a worker from
a pane needs no messaging. It saves right after the box itself, in the same Save.

```
Agent workers
  Projects
    api    /opt/billing-api    Skip Claude's folder-trust question [ ]    ×
    web    /opt/billing-web    Skip Claude's folder-trust question [x]    ×
    Add project
  [ ] Let agent messages start an agent here
  [ ] Close a worker that a message started after [ 30 ] minutes idle
  At most  3  worker sessions
```

- **Projects.** A name and an absolute folder on the box, one row per project (up to 8). The first
  row is the default project. A row that cannot be saved says why under itself (a name is
  lowercase letters, digits and dashes, up to 24; a folder has no spaces, no `..` path segment, no
  `//` and no trailing `/`), and Save then tells you that the box was saved but the worker
  settings were not.
- **Skip Claude's folder-trust question.** Per project, off by default. It writes one key into
  `~/.claude.json` on the box before a worker starts there, so the worker does not stop at Claude
  Code's trust question. See [Folder trust](agent-messaging.md#folder-trust).
- **Let agent messages start an agent here.** Shown only while messaging is on. When it is off, a
  message to this box never starts a worker. It does not affect the **Start** rows below.
- **Close a worker that a message started after N minutes idle.** Shown only while messaging is
  on, off by default. Ticked, a worker that a message started is closed once it and its mail have
  been idle that long: a whole number from 5 to 1440 minutes, 30 offered when you first tick it.
  A worker you started with the **Start** rows below, or one started before this setting existed,
  is never closed this way. What counts as idle, and the two cases where it closes a worker that
  would have gone on, are in
  [Closing idle workers](agent-messaging.md#closing-idle-workers).
- **At most N worker sessions.** A whole number from 1 to 8. It also limits **Start**.

The settings live in `data/agent-workers.json` (mode `0600`, nothing in it is secret), apart from
the box list: the box export never includes them. Removing a box removes its entry. The Android
app and the MCP server cannot read or change them.

### The Start rows in the session picker

A pane's session picker lists the box's sessions and windows. When the box has projects, it ends
with one row per project, **Start Claude in `<project>`**, set off from the sessions by a line.
Choosing one starts a worker in that project and then points *this pane* at the new session
(`worker-<project>-<n>`), the same pane-local switch as picking any other session.

- It starts a worker whether or not messaging is on and whether or not the messages tick is set,
  but it obeys **At most N worker sessions**: at the limit, an error message appears in the corner
  and nothing starts.
- While the box's setup job is running, it refuses, as a terminal does.
- The row has no **×**: it names no session. Picking it shows `Starting Claude in <project>…` in
  the corner at once; a second pick in the same pane while one is under way does nothing.
- The picker reads the box's projects each time it opens, so a project you just saved appears the
  next time you open it.
- There are no start rows on a phone-width layout, where the picker has no session list, or for
  the Host Shell.

A worker you start this way is not tracked for a stuck start, because you are looking at it, and
it is never closed for sitting idle. If Claude Code stops at a question, answer it in the pane. Closing a worker is the **×** beside its
session in the picker (see [Killing a session or window](terminal.md)). When a worker ends, by
the **×** or by its Claude Code exiting, a pane that was showing it goes back to the box's own
session; nothing creates the worker's session again.
