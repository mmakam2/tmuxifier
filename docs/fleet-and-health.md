# Status, health & Fleet Command

How Tmuxifier probes the fleet without tripping brute-force protection, the per-box health
history and event timeline, running commands across many boxes at once, and the appearance
settings (themes and the working-agent animation). Part of the
[Tmuxifier docs](../README.md).

## Status, multiplexing & rate-limit safety

Tmuxifier talks to each box over SSH continuously — a background **status probe** keeps the
sidebar dots current, and each open terminal is another SSH connection. Left naive, that churn
(a fresh handshake, plus a failed auth on password boxes, every few seconds) is exactly what
trips a box's brute-force protection — `fail2ban`, `sshguard`, or a connection-rate firewall
rule — and gets the Tmuxifier host's IP **banned**, which then makes the box look dead. Several
mechanisms keep the connection rate low and reuse one warm connection:

- **One shared poll, not one per tab.** Status is probed by a single **server-side** loop (every
  `TMUXIFIER_STATUS_POLL_MS`, default 30s); every open dashboard tab reads the same cached snapshot
  instead of driving its own probe cycle, so the SSH connection rate does **not** multiply with the
  number of tabs you leave open. Concurrent probes of the same box are also coalesced into one
  connection. (Before this, several open tabs could fan out enough simultaneous handshakes to arm a
  box's rate limiter.)
- **Connection multiplexing (keep one warm).** Every probe and terminal for a box shares a
  single persistent SSH **ControlMaster** socket under `data/cm/`, authenticated once and kept
  alive for `TMUXIFIER_CONTROL_PERSIST` seconds (default 600) after its last use. Repeated
  status checks and reconnects ride that one connection instead of re-authenticating — no
  per-probe handshake, no per-probe auth attempt.
- **Adaptive status backoff.** Probing starts at the ~30s poll cadence, but each consecutive
  failure *escalates* the interval (30s → 60s → … up to a **5-minute floor**), and a box that
  needs a password jumps straight to the 5-minute floor — fast probing there can never succeed
  and only feeds `fail2ban`. It never fully stops, so a box that recovers turns green on its own
  within ≤5 minutes. A successful check, or opening/reconnecting the box, resets it to the fast
  cadence.
- **Don't probe a box you're using.** While a terminal session is open for a box, the status
  probe is skipped entirely — the dot is read from the live ControlMaster instead (master up ⇒
  connected; absent ⇒ needs auth) — so a probe can't collide with your interactive login on the
  shared socket.
- **Fail fast, then back off.** Both probes and interactive connects set an SSH `ConnectTimeout`
  (≈6s / 10s) so an unreachable box fails quickly instead of hanging. The browser terminal then
  reconnects on its own escalating backoff to a **5-minute floor** — a box left open while it's
  down settles to roughly one attempt every five minutes (gentle enough not to arm a limiter)
  and auto-reconnects within ≤5 minutes of coming back. A connection that proves stable resets
  the backoff to fast.
- **Bounded fan-out.** A full status sweep probes boxes in small batches
  (`TMUXIFIER_STATUS_CONCURRENCY`, default 4), so the dashboard never opens a fleet-wide burst of
  simultaneous handshakes.

If a box still bans the Tmuxifier host (a red dot that pings but times out on port 22), the bans
are time-limited — the low, backed-off connection rate lets them expire instead of continually
re-arming them. To clear one immediately, unban the Tmuxifier host's IP on that box
(e.g. `fail2ban-client unbanip <ip>`) and consider allowlisting it (`ignoreip`).

## Box health history & events

The dashboard keeps a rolling per-box health trend from the samples the 30-second status poll
already collects — **no extra SSH**. Each box row can show a small sparkline of the last ~hour
(off by default; turn it on in **Settings → Appearance**, then click it to cycle CPU → memory → disk;
the CPU/memory/disk figures in the row's meta line are always shown), and the sidebar's **Events** button opens an in-app
timeline of transitions: box went down / recovered / needs login / host key changed, plus
CPU/mem/disk crossing a warn threshold (default 90%, with hysteresis so a hovering value doesn't
flap). Unseen events of the kinds whose notification toggle is on show as a count badge on the button (so by default a recovery or a cleared threshold is in the log without raising the count) and are marked seen when the panel is
opened. Events survive restarts in `data/health-events.json`; the sample series is in-memory
only. Tune with `TMUXIFIER_HEALTH_HISTORY_MAX`, `TMUXIFIER_HEALTH_EVENTS_MAX`,
`TMUXIFIER_HEALTH_{CPU,MEM,DISK}_WARN_PCT`, and `TMUXIFIER_HEALTH_HYSTERESIS_PCT`.

Tmuxifier also tracks the coding agents — Claude Code, OpenCode, Codex, pi or Antigravity — on
every box and on the Host Shell, **one per tmux pane**: every pane running `claude`, `opencode`,
`codex`, `pi` or `agy` is tracked on its own, in any session and any window, split panes and
background windows included. They all report the same four states:

- **working** — the agent is on a turn.
- **blocked** — the agent needs you. The cause is shown: `permission` (a permission prompt,
  reported the moment the agent asks), `question` (Claude's AskUserQuestion, OpenCode's or
  Antigravity's question tool, or a background agent asking), or `elicitation` (an MCP
  elicitation dialog).
- **done** — a turn finished and you haven't looked at it yet.
- **idle** — the agent just started, or a finished turn you have looked at.

Two agents in split panes, or in two windows of one session, are two agents: each has its own
state, its own notifications and its own row. Claude Code boxes set up since v1.24.82 (when the
hook started writing one marker per pane) need nothing for this; a Claude box set up before that
shares one state per session until setup is rerun. Codex, pi, Antigravity and OpenCode report per
pane only once setup has been rerun on the box; until then all such agents in one tmux session
share one state.

**After upgrading the server**, rerun setup on every box that runs Codex, pi, Antigravity or
OpenCode: until you do, all such agents in one tmux session share one state, and one agent's
change notifies for each of them. Then reload any browser tab that was open across the upgrade.

A box with 400 or more tmux panes shows no agent state at all: the pane listing is capped at 400
rows, and a capped listing is not trusted.

**Grouped tmux sessions** (made with `tmux new-session -t`, which Tmuxifier never does itself)
show the same pane in each session of the group. Tmuxifier tracks such a pane under one of those
sessions. Watching it through another session of the group neither clears its `done` nor
silences its notifications: you may get a notification you did not need, never miss one.

State changes arrive in about a second. The server keeps one quiet SSH channel open per reachable
box, over the connection it already holds; a small shell loop on the box reports the moment an
agent's state changes, and the server re-reads that box right away. Open tabs are told which box
changed and refresh just that one, and a push notification goes out at the same moment. Nothing is
installed on the box for this and no setup rerun is needed; the cost is one resident `sh` that
wakes once a second, and one of the SSH sessions sshd allows per connection (`MaxSessions`,
default 10, shared with that box's terminals and probes). The same loop notices when you switch
windows or panes with tmux keys, so what counts as on screen follows you within about a second
(on the Host Shell, at the next status poll). The 30-second status poll still runs as the backstop, and it is still what
notices everything that is not an agent state change: an agent exiting without a final report, a
box going down, metrics. Set `TMUXIFIER_AGENT_WATCH=off` to drop the channel and return agent
state to the poll's cadence.

A `done` becomes `idle` only when a Tmuxifier client shows that agent in a visible, focused tab
(phone: the pane being shown). Looking at a window clears every agent visible in it, split panes
included; an agent in a background window of the same session, or hidden behind a zoomed
neighbour, stays `done` until you switch to it. A raw `ssh` + `tmux attach` never clears it, and the agent's idle
timers never re-arm it. Claude Code's idle timers only ever end a `working` turn: they never clear
`blocked`, so a permission dialog left open stays `blocked` however long nobody answers. A plain
"No" to a permission prompt fires no hook in Claude Code, so the agent reads `blocked` until you
type a prompt or Claude makes its next tool call. A granted permission stays `blocked` until that
tool finishes; a long build reads Needs you for its duration. Looking at a finished turn in one
tab or on one device clears it in every other open tab at once.

OpenCode differs in two places, both because of how OpenCode itself behaves. Rejecting a
permission or dismissing a question **ends the turn** in OpenCode, so the agent moves on to
`done` right away; nothing stays `blocked` after a "No". A shell moved to the background with ctrl+b keeps the
agent `working` until that shell exits, even though OpenCode has already ended the turn, and its
completion starts a new turn. Every OpenCode TUI on a box talks to one shared OpenCode server, so
the state is matched to tmux panes by directory: two OpenCode panes in the same directory usually
show the same combined state (see [The OpenCode checkbox](boxes-and-setup.md#the-opencode-checkbox)).
When a TUI exits, its state is cleared within about 15 seconds.

The state shows in several places. In the sidebar, every tmux pane of a box is listed as a row
under the box, whether or not it runs an agent. An agent's row carries its state chip; any other
pane's row is quieter and shows the command the pane runs (`zsh`, `vim`) where the chip would be,
so a box with no agent still shows its sessions, windows and panes. An agent with no state yet
(its box needs a setup rerun, or it has only just started) is listed the quiet way too, with the
agent's name in that place. A row is named after its tmux window, `2:frontend`; `.1`, `.2` is
added when that window holds more than one pane, and the session in front (`main › 2:frontend`)
when the box has panes in more than one session. An agent has that same name on the agents
board, in the agent switcher and in the MCP tools. Rows are ordered by session, window and pane,
and stay put when a state changes. A box with no tmux session, or one that cannot be reached,
has no rows. Clicking a row takes you to that pane: the box opens on its
session (in a pane already showing it, if there is one), and its window and pane are selected,
which moves every client attached to that session, as a window pick does. A row can also be
dragged onto the stage, to open its session in a place you choose rather than in the focused pane
(see [Dragging a session onto the stage](terminal.md#dragging-a-session-onto-the-stage)). On a
phone the drawer shows the same rows, and a tap jumps and closes the drawer. The **attention strip** above the box
list counts agents (`2 need you · 1 done · 3 working · 0 idle`). Every state keeps its segment, unlit
at zero, so a filter you set holds while agents move between states; the strip is hidden only when no
agent has a state and no filter is on. Each segment filters the list to boxes
with any agent in that state, and more than one can be on at once: the list then shows boxes with
an agent in any of the selected states. An engaged
segment inverts to a solid fill in its state color; click it again to take that state out, or the
search field's ✕ (which clears the search term and every selected state together) to clear the
whole filter. A filter expands collapsed
groups. The standby dashboard has an **Agents** board with Needs you /
Done / Working / Idle columns, one card per agent, and a card takes you to that agent as a row
does. The
pane header chip reads `working`, `blocked · <cause>`, `done` or `idle` for the agents you can see
in that terminal (agents in the session's other windows are on their sidebar rows; the session picker shows no agent state). This is ground truth and the **only** source: a small Claude Code hook (or, for OpenCode,
a plugin; for Codex, pi and Antigravity, a reporter that reads their OSC 7501 status reports, see
[The OSC reporter](boxes-and-setup.md#the-osc-reporter-codex-pi-antigravity)) on the box records the state at the moment it changes, and the status probe reads that
record. There is no output-based fallback. A box whose setup hasn't been rerun since the hook was upgraded (or a
claude started before and not yet restarted) shows `done`/`idle` but **never** `blocked` — that
silence means "tick the Claude Code checkbox in the box's Edit dialog, save, then restart claude in
each pane". Until then the old hook also rewrites its marker with a fresh timestamp on every Claude Code
notification, including the ~60-second idle timer, so a `done` you have already looked at can come
back within a minute; and an agent that just started reads `done`, not `idle`.

The OSC reporter is the third source. It attaches by the pane's command (`codex`, `pi`, `agy`, and
`opencode` only when the OpenCode plugin file is absent). Claude Code is excluded because it
never reports inside tmux (the hook stays its source); pi needs `PI_PROGRAM_STATUS=1` and agy needs `AGY_CLI_OSC7501=on`, which
setup adds to the rc files; a Codex on a Node without `process.execve` runs as `node` and is not
detected. Without the plugin, OpenCode's state aggregates every session of the user's shared
server, so another TUI's pending permission shows as `blocked`. Antigravity's start-up prompts
(folder trust, sign-in) read `blocked` when agy is launched through the shell function setup
adds, and usually `idle` otherwise; see the section linked above. Such a start-up prompt shows as
`blocked` on the chip and the board but raises no "needs you" notification (an event needs a
previous agent state for the pane, and the status poll never sees the fraction of a second
before the prompt), and answering it makes agy report `idle`, which reads as a finished turn:
`done` until seen, and a "finished a turn" notification when it is not on screen. Pane chips show
only the state; events and push notifications name these agents "Codex", "pi" and "Antigravity".

Three event kinds go into the same timeline, each naming the agent and where it runs, in the
words of its row (`main › 2:frontend.1`): **Claude needs you: <cause>** (blocked), **Claude
finished a turn** (done), and **Claude exited** (**OpenCode needs you: <cause>** and so on for an
OpenCode pane). All three are suppressed while that agent is on screen, that is, in the window in
front of a session someone is attached to, since watching it is its own notification; an agent
in a background window still notifies while you are attached and looking at another window. An
agent's first appearance never notifies. Each agent keeps its own browser notification: two
agents on one box never replace each other's. All three are pushed to the Android app (the
blocked one as "Claude needs you" or "OpenCode needs you"), naming the same place; an app older
than 1.3.0 shows no agents in its fleet list until it is updated (see
[Versions](android-app.md#versions)). Seen state is saved on the host in `data/agent-seen.json`.

The working chip carries a small animated indicator — Clawd, the Claude Code mascot, or the CLI's
own star spinner. **Settings → Appearance** picks between six modes: Off (no indicator at all),
Static Clawd, CLI star (the default), Wiggle, Pace, and Big hop. The choice is saved on the
Tmuxifier host, so every browser you sign in from follows it (see [Appearance](#appearance)), and
the sidebar's agent rows, pane chips, and dashboard fleet strip all pick it up on their next status
refresh. Blocked chips
stay still on purpose — stillness plus red is what makes it read as your turn — and a browser
asking for reduced motion holds every mode on a single frame.

The **Host Shell** takes part in this too, once you tick **Install Claude Code hooks** (for
OpenCode, **Also install the OpenCode agent-state plugin**) in its ✎ dialog (see
[Terminal features](terminal.md)). An agent running inside the host shell's tmux session raises
the same events, labelled "Host Shell", and they are suppressed the same way
while it is on screen; its agents are listed as rows under the **Host Shell** button, like a
box's, and show the usual pane header chip. Agent events are the *only* kind it can raise — the
host shell isn't probed over SSH, so it never reports down/recovered or CPU/memory/disk
thresholds and has no card on the standby dashboard's fleet strip.

Browser notifications for these agent events (a separate toggle for each kind, including the new blocked one, on by default) and for the box-health events above can be toggled
per kind in **Settings → Notifications**: per-browser, and they only fire once you grant the browser's
notification permission (which itself requires an HTTPS dashboard). All events always appear in
the events log regardless of which kinds have notifications enabled.

## Appearance

**Light or dark** is one press: the sun or moon key beside the logo, which stays there when the
sidebar is collapsed and sits in the drawer on a phone. Every theme has both modes. Dark is the
default.

Terminals follow it: dark text on a light screen. Many programs pick their colors for a dark
screen, so in light mode Tmuxifier gives the terminal its own set of the 16 basic colors and
draws white text dark and any other text too pale to read in a darker shade. What a program paints as a dark block (a tmux
status bar with its own colors, a highlighted message) stays a dark block. A program that can
choose a light or dark look by itself is told when you press the key if the box runs tmux 3.6 or
newer. On an older tmux it keeps the look it started with until you restart it or change its theme.

**Settings → Appearance** holds the other looks-only preferences: the **theme**, the
working-agent animation described above, and whether box rows show the usage graph (the sparkline
described under [Box health history](#box-health-history--events), off by default). All of them, the mode included, are saved on the Tmuxifier host
(`data/ui-settings.json`) rather than in the browser, so one pick follows you to every browser
and device you sign in from — the browser you change it in switches instantly, the others follow
on their next load. There is no Save button; if the save can't reach the server the choice still
applies in that browser for the session, and the tab says so.

Three themes ship built in:

- **Vercel** (the default) — pure black field, hairline gray seams, deployment blue, and the
  one commit button per view as a white inverted key. Light: white, with the commit button black.
- **Bench Instrument** — the machined charcoal chassis with amber phosphor readouts, the look
  described in [DESIGN.md](../DESIGN.md). It is also the engine's baseline: the theme the
  stylesheet's own tokens paint before any theme file applies. Light: the same case in bone, with
  charcoal legends.
- **Original** — the first tmuxifier look: deep navy field, cyan glow. Light: pale blue daylight
  with navy text.

A theme re-skins the whole app, not just the chrome: sidebar and modals, the standby dashboard
and its cards, the terminal glass — open terminals re-color live, no reattach — and the Fleet
script editor. Status lamps stay green/red/amber/violet: a lamp's color is what it means, not
decoration, so a theme inherits them unless it has a deliberate reason not to. The login screen
paints in the chosen theme too, and that's the one piece of it kept in the browser — a copy of
the theme id and the mode in `localStorage`, purely so the pre-login page doesn't flash another theme before
there's a session to ask the server about.

Adding a theme is a code change rather than a setting, and it is three edits: a CSS file under
`src/web/themes/` that overrides the token block in `src/web/style.css` twice, once per mode, one entry in the
`src/web/themes.ts` manifest, and its import in `src/web/theme.ts` — the edit that actually loads
the stylesheet. The token contract and the rules a theme has to respect are in
[DESIGN.md](../DESIGN.md#themes).

## Fleet Command

Click **Fleet Command** in the sidebar to enter selection mode, tick any number of boxes (or whole tag
groups), type a command, and press **Run on N**. The command runs once on each selected box over the same
non-interactive SSH path used for status probes, and each box's exit code and output are captured
centrally. Each run is a **job** held on the server: close the tab and the run keeps going —
reopen the dashboard and the **Fleet Jobs** button lists recent jobs with their per-box results, and a running job can be cancelled from its detail view. Jobs
are persisted to `data/fleet-jobs.json` (last `TMUXIFIER_FLEET_MAX_JOBS`, default 50). The fan-out
is capped at `TMUXIFIER_FLEET_CONCURRENCY` (default 4) so a fleet-wide run never bursts SSH
connections; each box's run is cut off after `TMUXIFIER_FLEET_TIMEOUT_MS` (default 15 s), each of
its output streams is clipped at `TMUXIFIER_FLEET_MAX_OUTPUT_BYTES` (default 64 KiB), and a box in
the middle of an interactive login is skipped. Password-only boxes with no live connection come back as a per-box error (the
non-interactive path can't answer a password prompt) — open that box's terminal once to establish
the connection, then re-run.

The **Script editor** key under the command box opens a full bash-script editor: newlines are honored, so
you can write a real script rather than a one-liner (⌘/Ctrl+Enter runs it).

Scripts you expect to run again can be **saved**. Give the script a name — and an optional note —
in the editor and press **Save** (⌘/Ctrl+S), and it joins the rail on the left of the modal, ready
to load, edit, rename or delete (up to 200 scripts; a name of 80 characters, a note of 200). Saved scripts live in `data/fleet-scripts.json` on the Tmuxifier
host, so they survive a browser change, a different device, and a restart; the job history labels
each run with the name of the script it came from.

A saved script's body is stored as plain text — the file is owner-only (`0o600`) but not
encrypted, and the same text is persisted again in the fleet job history along with its output.
Don't paste credentials into one.

A saved script is not limited to fleet runs: the box setup form and the Proxmox
Provision tab can select one to run as the last step of setting a box up. See
[Post-setup script](boxes-and-setup.md#post-setup-script).
