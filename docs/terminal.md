# Terminal features

Split terminals, saved layouts, docking a box into several panes at once, pasting images and
files, voice dictation, the host shell, per-box reconnect, and the phone layout. Part of the
[Tmuxifier docs](../README.md).

## Split terminals

Up to four panes can share the stage, and splits nest — the same box can fill more than one of
them (see [Several panes of one box](#several-panes-of-one-box) below). Drag a box row onto the stage:
dropping on the stage's outer edge splits the whole stage (a full-width or full-height
pane — two side-by-side terminals with a third across the bottom, say), dropping near an
individual pane's edge splits just that pane, and dropping on a pane's center replaces it.
The row's ◫ **Dock** button (visible while the stage has room) is the keyboard path. Every
divider drags to resize its own split (double-click resets 50/50, arrow keys work when it's
focused, and its small ⤢ control flips that split's direction). Every terminal pane — split
or not — carries a header bar: status dot, box name, `user@host`, and the **active-session
dropdown** on the left; on the
right a state chip (the agent state of what the terminal shows, or connection
state while the terminal reconnects) beside the voice, reconnect ↻, and — in a split —
undock ✕ buttons, so nothing floats over the terminal itself. The dropdown lists the box's
live tmux sessions in name order — the same order in every pane, whichever session it is
on — with each session's windows indented beneath it, `→ 1: zsh`-style, and
the selected row tracks whichever window the session actually has active — so the dropdown
answers "which window am I looking at", not just which session. Its contents are re-read
from the box the moment you reach for the control — hovering it, or tapping it on a phone —
rather than only on the status poll's own schedule, so a session or window you just opened
from the command line with `prefix-c` is already there when the list drops down instead of
turning up a poll cycle later. Picking a window in the
pane's **current** session switches instantly, with no reconnect: it's a plain tmux
window-select on the box, and every client attached to that session — this pane, another
open browser tab, an SSH terminal on the box itself — follows along, exactly as if you'd
pressed `prefix-n` there, because in tmux the current window belongs to the *session*, not to
any one client watching it. Picking a **different session**, though, reattaches *this pane
only*: the picked session keeps running exactly as it was, this pane's terminal reconnects to
it, and nothing else is touched — not another pane on the same box, not another browser tab,
not the box's own configured session (see
[Several panes of one box](#several-panes-of-one-box) below for what that means when a box has
more than one pane docked). Picking a window of a different session does both: that window is
selected first, then this pane reattaches to it. A finished turn in the window that session had in
front before the pick is not marked seen on the way; the agents in the window you picked are,
once the terminal shows it. To change what a box opens to by default, star a session in this
dropdown (see [The default session](#the-default-session) below); that is the one place a session
choice is global. Agents are
tracked in every session of the box, whichever one a pane shows. The header's agent chip is the
most urgent state among the agents you can see in that terminal: the panes of the window in
front, or only the zoomed one when a pane is zoomed. Agents in the session's other windows are
not in the chip; they show on their own rows in the sidebar. The dropdown's rows carry no agent
state: a row is a session or a window, and state belongs to a pane. A session whose name falls outside Tmuxifier's safe charset (letters,
digits, `_`, `-`, up to 64) is listed but greyed out — the terminal refuses such a name and never rewrites one, so
it can only be attached from the command line — and its windows are greyed out with it,
except when it's the pane's own current session, where no switch is needed to reach them. The
focused pane's bar
carries the cyan beacon, `Ctrl+Shift+Arrow` moves focus to the geometrically adjacent pane
(except while a dialog is open, where the keys stay with the dialog's text field),
and plain-clicking another box in the sidebar replaces the **focused** pane while the
others keep running. Undocking keeps the terminal connected in the background, exactly like
switching away, and the neighboring pane absorbs the space. The whole arrangement — shape,
directions, and ratios — survives reloads (to keep several arrangements and switch between them,
see [Layouts](#layouts)); docked boxes' sidebar rows show the cyan beacon,
with the focused one at full strength.

**Killing a session or window.** Each row in that same dropdown carries its own **×** beside the
name. The × takes two clicks: the first arms it (the row's label changes to say what it's
about to do — "kill session web?", or "kill 2: bash?" for a window) and the second, within a
few seconds, commits; clicking anywhere else, pressing Escape, or just waiting cancels it with
nothing killed. Killing a session's **last** window ends the session itself — that's tmux's own
rule, not something Tmuxifier is special-casing — and the arming label says so up front ("last
window — the session goes too") so it's never a surprise. Killing the session your own pane is
attached to is allowed. What the pane does next depends on whose session it was (see [When a
pane's session ends](#when-a-panes-session-ends)): the box's own session comes back fresh and
empty under the same name, which is what the **Reconnect** button does to it; any other session
stays gone and the pane goes back to the box's own. Nothing
disappears from the list on the strength of the click alone — Tmuxifier confirms the kill against
the box first, so a failed attempt (the box went away, say) leaves the row right where it was.

**Creating a session.** Below the sessions the dropdown has a **+ New session…** row. Picking it
turns the row into a name field, right there in the list: type a name (1-64 letters, digits, `_`
or `-`) and press Enter, and Tmuxifier creates that tmux session on the box, with the box's
startup command if it has one, and points this pane at it. Like any other pick, that is this pane
only: no other pane moves and the session the box opens to by default is unchanged. Escape puts
the row back; a click outside the list closes it and discards the name. A name that is already a
session on the box creates nothing and simply takes the pane there. A box that is still being set
up refuses, and says so. The row is not offered in phone mode or on the Host Shell, which have no
dropdown: to create, kill or star a session from a phone's browser, use a window wider than 720px
(turning the phone sideways is usually enough).

<a id="the-default-session"></a>
**The default session.** Every session row in the dropdown carries a star: filled on the session
the box opens to by default, hollow on the others. Click a hollow star and that session becomes
the default. Nothing you are looking at
moves: every pane of the box stays on the session it shows, including a pane that was on the old
default, and a reload keeps it there. What changes is where the box opens from then on, wherever
it is not already open. Four things to know:

- A pane that was open here keeps its session, even after you close it and open the box again:
  it is the same pane coming back. To have it follow the default again, pick the starred session
  in its dropdown once. A reload while the box is not on the stage has the same effect.

- Each pane of the box reconnects once as the default changes. The screen comes back as it was.
- "Nothing moves" is this browser. Another browser or tab showing the box with no session picked
  of its own follows the new default (its terminal reconnects there at once; its header catches
  up on a reload), and so does the Android app on a phone that has not picked a session for the
  box.
- A pane left on the old default is from then on a pane on *another* session than the box's own.
  Its **Reconnect** button kills that session and takes the pane to the new default, instead of
  giving the session back fresh (see [When a pane's session ends](#when-a-panes-session-ends)),
  and new duplicate panes are named from the new default (`<new default>-2`).

Window rows and the rows below the sessions carry no star, and neither does a session whose name
is outside Tmuxifier's safe charset. Starring the old default again puts everything back.

**Starting Claude.** When a box has worker projects, its pane picker ends with one **Start
Claude in `<project>`** row per project: it starts a Claude Code in a new tmux session on the box
and points the pane at it. See [Agent workers](boxes-and-setup.md#agent-workers).

### A narrow pane's header

A header too narrow for all it holds gives up whole parts, so nothing in it is ever covered or
wrapped. They leave in this order, and come back when there is room again: the words on the power
keys of a Proxmox-linked box (they become marks), the `user@host`, the power keys themselves
(still in the Proxmox hub's Guests tab), the reason in the state chip (`blocked · permission`
becomes `blocked`; hover it for the whole text), the box name, the status dot, and the state chip
last. The session dropdown always stays. A power key waiting for its second click stays too.

## Layouts

A **layout** is a named arrangement of the stage that you keep on purpose and bring back with one
click: how the stage is split, which box is in each pane, the session each pane shows, the window
that session had in front, and how tmux had split that window on the box. The stage's own
arrangement is one unnamed copy that your browser keeps for reloads; layouts are the ones you want
to keep and switch between. Tmuxifier keeps them, not the browser, so every browser you sign in
with lists the same ones. You can keep up to 50. A name is trimmed, then 1 to 48 characters with no
control characters (nor those that reverse the direction of text), and two names may not differ
only in case. A layout holds at most four panes, as many as the stage does.

A select creates nothing on any box. It reopens what is still there and puts a window in front;
what is no longer there is reported on the pane it concerns, with one key that creates that one
thing, empty ([What a select does](#what-a-select-does), [Notices on a
pane](#notices-on-a-pane)).

**The manager and saving.** The **Layouts** row is the last of the list at the top of the sidebar,
under Fleet Command, Fleet Jobs, Events, Messages and Proxmox, and opens the manager as a window
over the stage (Escape or ✕ closes it).
To save, type a name in the field at the top and press **Save** (or Enter): the stage as it is now
becomes a new layout. Save is disabled while the stage is empty or the name is, and a name that is
taken, or a 51st layout, is refused with a message in the window. Saving looks at each box on the
stage once, read-only, and records the window each pane's session has in front (its number and
name) and, when that window is split into several tmux panes, tmux's own arrangement of them. A box
that does not answer is saved anyway, without those, and the manager says so: `web01 did not
answer. Its window and splits were not recorded.` The session is recorded by name for every pane,
a pane on the box's own session included, so starring another session as the box's default later
does not change what the layout opens. A layout is a snapshot: nothing you do on the stage
afterwards changes it.

Below the save row each layout is a card, two to a row, in name order, with a small preview of its
panes. The preview is drawn from what was saved and opening the manager asks no box anything, so
it shows the layout as saved, not the boxes as they are now. Each cell names the box and then
`session › window` (`api › 2 logs`); a dashed line is a tmux split inside that window; a hatched
cell is a box that is no longer in Tmuxifier, shown under the name it had when the layout was
saved. Under the preview the card counts its panes and boxes and says how long ago it was saved
(`4 panes · 3 boxes · saved 2 days ago`). **ON STAGE** marks a layout whose split shape, boxes and
sessions match what this browser window shows now. Divider positions, windows and tmux splits are
not compared, and the mark is worked out each time, so it is right after a reload and in a second
window. A layout with boxes that were removed since it was saved says `1 BOX GONE` (`2 BOXES GONE`).

- **Select:** click a card (or press Enter on it). The stage becomes that layout, with its
  dividers and its focus, and the manager closes. A layout none of whose boxes is left cannot be
  selected; its tooltip says why.
- **Edit (✎):** the card turns into a small form with a name field, **Replace with current
  stage**, Cancel and Save. Replace swaps the layout's contents for what is on the stage now and
  redraws the preview, but nothing is written until Save; Save then looks at the boxes again, as a
  new save does. A rename alone reads no box. There is no form for moving boxes around inside the
  manager: to change what a layout holds, select it, rearrange the stage as usual, then edit it and
  Replace.
- **Delete (✕):** two clicks, as the × on a session takes. The first arms it (the key reads
  **Delete?**) and the second, within a few seconds, deletes; clicking anywhere else cancels. It
  removes the saved layout only, and nothing on any box is touched.

### What a select does

A select puts the saved split on the stage, opens each pane on the session the layout saved and
puts the window it saved in front. Every pane then settles on its own: it gets a check, which
reads its box afresh and judges the pane against what it finds, so a slow box holds up only its
own pane. What a pane finds decides what it does:

- **The session and the window are there.** The pane opens on that session and the window is put
  in front.
- **The session is gone, and it is one the terminal starts itself** — the box's own session, or a
  duplicate pane's `<name>-2` (see [When a pane's session ends](#when-a-panes-session-ends)). The
  pane opens on it, and the terminal starts it empty, as it does whenever a pane attaches to one of
  those. The select itself creates nothing.
- **Any other session is gone.** The pane opens on the box's own session, with a notice and a
  **Create** key.
- **The window's number is gone.** The pane opens on the session as it stands, with a notice and a
  **New window** key.
- **The window has fewer tmux panes than were saved.** The window is put in front as it stands,
  with a notice and a **Restore splits** key.
- **The window has as many panes as were saved, or more.** It is shown as it stands. Nothing is
  resized or moved: a window whose splits you rearranged since the save is left alone, and so is
  tmux's focus inside it.
- **The box is unreachable.** The pane opens and shows its usual state, and its check waits for
  the box's next ordinary status reading. The server reads the box about every 30 seconds while
  its pane is trying to connect (less often for a box that has been failing a while and whose pane
  has slowed its own attempts, down to once in 5 minutes), and tells your browser as soon as it
  sees the box back; when the browser's live link is down, the browser asks every 30 seconds. If
  the box answers within 60 seconds, the pane is judged as above. If not, the check ends with no
  window moved and no notice, and a box that comes back late in those 60 seconds may never get its
  window put in front.
- **The box's setup is running.** The box answers, so the pane is judged at once, but the window is
  put in front only once setup allows it: that is tried again every 5 seconds until the 60 seconds
  are up, and after that the window is left alone. A notice that comes with a window to put in
  front (missing splits) shows once that window is in front, so one whose window could not be put
  in front before the 60 seconds were up is never shown; any other shows at once. Its key is
  refused, with a message, until setup ends.
- **The box was deleted from Tmuxifier.** Its pane is left out and the split closes up around the
  gap, with one line naming the box (`Morning: db01 is no longer in Tmuxifier. 3 of 4 panes
  opened.`). When none of the layout's boxes is left, nothing changes.

**The box's own state wins unless you press a key.** A select puts a window in front and does
nothing else to a box: it never creates, resizes, rearranges or kills anything, and it never
changes which session is a box's default. Each pane's window is put in front once per select;
after that your own window switches stand. Putting a window in front changes it for every client
attached to that session — another browser tab, an SSH terminal on the box — exactly as picking a
window in a pane's dropdown does. As with that pick, a finished turn in the window a session had
in front before the select is not marked seen on the way; the agents in the window the layout puts
in front are, once the terminal shows it.

**Your own move wins.** If you pick a session or window in a pane's dropdown, jump to its box and
session from the sidebar, the agents board or the switcher, or select another layout before a
pane's check has run, the layout leaves that pane alone from then on.

**Reuse before reconnect.** A pane that is already attached to the wanted box and session, docked
or parked in the background, is used as it is, and no pane is used twice. Only a pane that has to
change session reconnects.

**Panes that leave the stage are closed.** A docked pane the layout does not use is closed and
released at once, as the [agent switcher](#agent-switcher-and-hotkeys) does the pane it replaces,
and for the same reasons. A terminal left attached in the background keeps its session counted as
attached, which suppresses the notifications of the agents in it: after a move from one layout to
another, the agents of the first would go silent. Background terminals would also pile up against
the limit on how many terminals one box may have open. Nothing on a box is lost, because tmux
holds the sessions; coming back to a layout reconnects its panes. A terminal parked earlier, by
the nameplate or by a replace from the sidebar, is left as it is and is reused when a layout wants
its box and session.

### Notices on a pane

What a select could not bring back is reported on the header of the pane it concerns: a lit chip
beside the state chip, in the colour that means your action is wanted. Pressing it opens a small
popover with one sentence, one key that creates the missing thing, and a dismiss. The terminal is
never covered while the popover is closed, and a notice never resizes it. A notice raises no toast
and no corner message: for a pane the select placed it takes the place of the corner message
`api has ended. This pane is back on web.`, and the header is the whole report.

- **`api gone`** — `api` is not on this box. This pane is on `web`. The key, **Create api**,
  starts an empty `api` session on the box (with the box's startup command, if it has one) and
  moves this pane only to it, as **+ New session…** does.
- **`window 2 gone`** — Window 2 (`logs`) is not in `api`. The key, **New window**, makes an empty
  window at that number and puts it in front. The window is found by its number, never its name.
- **`1 of 3 panes`** — This window had 3 panes. It has 1 now. The key, **Restore splits**, adds
  the missing panes as plain shells and then applies the saved tmux arrangement to the window, so
  the panes that are there are moved and resized to fit it. A zoomed window is unzoomed by this.

The rules around them:

- **One notice per pane, for the outermost thing that is missing:** the session, then the window,
  then the splits. After a key succeeds the box is read again and the pane is judged again, so a
  pane missing all three takes three presses.
- **Everything a key creates is empty:** an empty session (which still runs the box's startup
  command), an empty window, plain shells in the restored splits. A key makes only what the saved
  layout records and only if it is still missing: one pressed after the thing came back is
  accepted as done, and so is one whose window or session went away after the notice was raised
  (**Restore splits** after window 1 was closed, say): the pane is judged again and its notice
  becomes the one for what is missing now. A box whose setup is running refuses it; that and any
  other refusal come back as a message, and the notice stays.
- **A key acts only on the layout as it was selected.** If the layout was replaced, or renamed, in
  another tab or browser since you selected it, a key creates nothing: its notices end and a
  message says `Ops was changed since it was selected. Select it again.` Select it again to judge
  the panes against the layout as it is now. A rename made in this window's manager does not do
  this.
- **No key for a worker's session.** A session named like a worker's (`worker-<project>-<n>`)
  belongs to the [worker starter](boxes-and-setup.md#agent-workers) and a layout never makes one.
  Its notice reads `worker-api-1 has ended. This pane is on web.` and has no key.
- **The Host Shell** is saved and selected like any pane. It has one session, so it never gets the
  session notice.
- **A notice lives in this browser window's memory.** It ends when you dismiss it, after a reload,
  when its pane is undocked, replaced or put on another session, when you pick a session or window
  in the pane's dropdown, when you select another layout or the Previous stage, when you
  replace or delete its layout in the manager (a rename does not end it), and when a key finds
  the layout changed elsewhere (above).
- **In a narrow pane the notice is a small ! marker** in the chip's own lit paint. Its tooltip is
  the chip's text, and pressing it opens the same popover. It becomes the
  marker before the header gives up any other part (see [A narrow pane's
  header](#a-narrow-panes-header)).

### Previous stage

Selecting a layout while the stage holds a different arrangement first keeps that arrangement as
the **Previous stage**, and so does clicking the nameplate (the home key) while the stage has
panes. It is the first card in the manager, marked by what replaced it: `2 panes · before Morning`,
or `2 panes · before the dashboard`. Click the card to put it back on the stage; what it replaces
becomes the new Previous stage (`1 pane · before going back`), so you can go back and forth.

- It is one per browser tab, kept in that tab's session storage: it survives a reload, ends with
  the tab and is never sent to the server. A tab has one, the stage you last left, not a history.
  If the browser refuses the storage the card is missing, and the select or the nameplate click
  still works.
- It holds the stage only: the split with its dividers, the focus, each pane's box and the session
  it showed. It holds no windows and no tmux splits, and going back moves no window and raises no
  notice. A pane whose session has ended since goes back to the box's own with the usual corner
  message, unless it is a session the terminal starts itself, such as a duplicate pane's
  `<name>-2`: that comes back empty with no message (see
  [When a pane's session ends](#when-a-panes-session-ends)). A box deleted since is left out;
  when every box of it was deleted while the manager was open, clicking the card says
  `Previous stage: none of its boxes is in Tmuxifier any more.` and the stage stays as it is.
- It has no edit and no delete. To keep it, open it and Save the stage under a name.
- It is not offered when there is none, or when it is what the stage shows now, and a select that
  would leave the stage as it is does not overwrite it.

### Limits of layouts

- **A window is found by its number.** Windows renumbered since the save are not followed: the
  layout puts in front whatever holds the saved number now, and raises the window notice when
  nothing does. With tmux's `renumber-windows` option on, closing any window renumbers every
  window left in its session, in order and with no gaps, so a saved number can then name another
  window, which the layout puts in front, or none, which raises the window notice.
- **Missing panes are judged by count.** tmux gives panes new ids after it restarts, so a pane
  cannot be recognised: a window with the saved number of panes counts as whole, whichever panes
  they are, and one with more panes raises nothing.
- **A layout names sessions.** A worker session name that was handed out again opens whoever holds
  it now.
- **A box deleted and added again is a new box** with a new id. Its cell stays hatched; select the
  layout, put the new box on the stage and Replace the layout's contents.
- **Coming back to a layout reconnects the panes that had left the stage.**
- **Restore splits unzooms a zoomed window,** and the panes it adds are plain shells.
- **A select moves the current window for every client attached to that session.**
- **A reload restores the browser's one saved arrangement,** not a layout. A select, like any
  change to the stage, becomes that arrangement. A reload puts no window in front and raises no
  notice, and with two browser windows open the last one to change the stage decides what a reload
  restores. One click on the layout in a window puts that window back as saved.
- **The Layouts key is hidden at phone width** (720px and narrower), so there is no manager on a
  phone.
- **The Android app and the MCP server have no layouts.** A device token is refused on every
  layout route.

## Several panes of one box

A box isn't limited to one pane on the stage. Drag its sidebar row onto a copy of itself that's
already docked — or press its ◫ **Dock** button while it's showing somewhere already — and
Tmuxifier docks a *second* pane of the same box, up to the same four-pane limit that applies to
any mix of boxes. (Host Shell is the one exception: its session lives on the Tmuxifier host
itself, not on a box, so dragging or docking it always just *moves* the existing pane — it never
duplicates.)

The new pane's session follows an **adopt-then-create** rule. Tmuxifier first re-checks the
box's live tmux sessions, so the pick isn't made against a status snapshot that could be a few
seconds stale, then looks for a session **no pane of this box is already showing** and attaches
the new pane to the first one it finds (skipping any name outside the safe charset described
above, for the same reason the dropdown greys those out). Only once every live session is
already claimed by a pane does it fall back to creating a new one — `<configured-session>-2`,
then `-3`, and so on. So duplicating a box that has a second idle tmux session sitting there
puts you straight into it; duplicating a box with only its usual one session gives you a fresh
second session to work in instead.

Undocking a duplicate doesn't let its claim go: the pane keeps running in the background exactly
like any undocked pane, but its session stays counted by the adopt-then-create rule above — so a
later duplicate can't land on the same session while this one is parked there — right up until
the box's own **Reconnect** button or logging out tears it down for good. Nothing re-docks it on
its own; getting back to it means dragging or docking the box again.

Each pane's own active-session dropdown is **pane-local** (see [Split terminals](#split-terminals)
above): picking a different session there reattaches that one pane only, and neither the box's
other panes, nor any other open browser tab, nor the box's own configured session change as a
result. The **Reconnect** button in a pane's header follows the same split — on a pane still
showing the box's configured session it does the same full reconnect as the sidebar row's own
↻ (SSH plumbing torn down and rebuilt); on a pane you've pointed at a different session, it
instead just kills *that session* and puts this pane back on the box's own session (the key's
tooltip names both: `Reconnect: kills worker-api-1 and puts this pane on web`). One case keeps
its name: a duplicate pane on its own `<name>-2` while another pane of the box shows the box's
own session gets a fresh, empty `<name>-2`, because two panes on one session would only mirror
each other. Either way it
leaves the box's SSH connection alone — but not necessarily its other panes: killing a session
takes down every client attached to it, browser tab or otherwise, so another pane you've pointed
at that same session drops right along with it, because it's the session being killed, not just
this pane's view of it.

Point two panes at the **same** session — say, a duplicate you haven't yet re-pointed anywhere
else — and tmux treats them exactly as it treats any two clients attached to one session: they
mirror each other, keystrokes typed in either land in the same place, and whichever pane you
last interacted with decides the shared terminal's size (tmux's own "most recently used client
wins" rule) — the same thing that already happens if you open one box in two browser tabs.
Tmuxifier doesn't fight this; it's ordinary tmux behavior, not a bug to work around. If you want
two genuinely independent views of a box, point the panes at different sessions instead.

Rearranging the stage works differently for a pane than for a box in the sidebar: drag a pane's
**header** — the identity strip on the left holding its name, host, and session dropdown — to
move that exact pane to a new spot, using the same stage-edge/pane-edge/replace drop zones as
docking a box from the sidebar. Dragging a box's *sidebar* row is still how you add a pane (or,
per above, duplicate one that's already docked) — the header is for rearranging what's already
on the stage, not for adding to it.

### Dragging a session onto the stage

The rows under a box in the sidebar, one per tmux pane, drag too. Dragging the box's own row
gives you the box's default session, or for a box already on the stage whichever session the
adopt-then-create rule above picks. Dragging one of the rows under it opens **that row's
session**, in the place you drop it, and puts the row's window and pane in front, as a click on
the row does. The drop zones are the same ones a box row uses:

- **A stage edge or a pane's edge** adds a pane there, on that session. The four-pane limit
  applies, so on a full stage these zones are not offered.
- **The middle of a pane** puts the session in that spot. A pane of the *same box* is simply
  pointed at the session (what picking it in the pane's dropdown would do). A pane of *another
  box* is replaced, and keeps running off the stage like any undocked pane.
- **A session that is already on the stage is moved, not opened twice.** If a pane is showing
  that session, the drop moves that pane to where you dropped the row (or swaps it with the pane
  you dropped it on), because two panes on one session would only mirror each other. Dropping the
  row on the pane that already shows it just puts the row's window in front.

Putting the window in front moves every client attached to that session, as a click on the row
or a window pick does. A row whose session name is outside the safe charset described above does
not start a drag, since no pane can be opened on it. Rows under **Host Shell** drag the same way,
and, as with its own row, only ever move or dock its one pane.

In Firefox a drag starts only from a row's text, not from the empty space beside it (a
long-standing limit of dragging buttons in that browser); Chrome, Edge and Safari take the whole
row.

### When a pane's session ends

A pane's terminal creates two kinds of session when it attaches and finds none: the box's own
(the [default](#the-default-session), `web` unless you chose another) and the `<name>-2`, `<name>-3`… sessions of its duplicate
panes. So a pane on one of those always has a session: after a box reboot, a kill, or the
session's last shell exiting, the reconnect starts it again, fresh and empty.

Every other session belongs to whoever made it: a worker's `worker-<project>-<n>`
([Agent workers](boxes-and-setup.md#agent-workers)), or one you made in tmux yourself. A pane
attaches to such a session and never creates it. When it ends while a pane is on it (its Claude
Code exits, you kill it with the **×**, the box reboots), the pane goes back to the box's own
session and a message in the corner says so: `worker-api-1 has ended. This pane is back on web.`
The arrangement a reload restores does the same for a pane it points at a session that has ended
since. A pane that a [layout](#layouts)'s select placed on such a session gets a
[notice](#notices-on-a-pane) in its header instead of the message, for as long as the select is
still checking that pane.

The picker always lists the box's own session, whether or not it is running at the moment, so a
pane that is on another session has a row that leads back. Picking it attaches, and starts the
session if the box has none by that name.

Which session is the box's own changes only when you star it in a pane's session
dropdown. Nothing does it for
you: not agent messaging, not a worker starting, and not the [Android app](android-app.md),
whose session switch (the one it makes when you open a worker's agent from a notification
included) is that phone's own and leaves the box and the browser alone.

## Pasting images & files

Pasting an image (Cmd+V on macOS, Ctrl+V on Windows; in a browser on Linux, drop the file
instead) or dropping any file onto a terminal uploads it to
`~/.tmuxifier-uploads/` on that box over the existing SSH connection (the local
shell terminal writes to the Tmuxifier host instead). Tmuxifier then checks what
the pane is doing before typing anything: at a Claude Code, Codex or shell prompt it
types the quoted path into the tmux pane itself — so the path appears in every
attached tmux client, not just the browser tab — and shows a tmux status
message. If the pane is busy (vim, a running build), nothing is typed; the path
is shown in a tmux message and in the browser instead. Text paste is unchanged,
and nothing needs to be installed on your own machine or the boxes.

Uploaded files older than 24 hours are cleaned up automatically on the next
upload to that machine. The size limit is 25 MB by default
(`TMUXIFIER_UPLOAD_MAX_MB`).

**Pasting text into a terminal:** Cmd+V on macOS, Ctrl+V or Ctrl+Shift+V on Windows,
Ctrl+Shift+V on Linux, where Ctrl+V is sent to the program in the terminal as it is in any
Linux terminal. What counts is the machine your browser runs on, not the box. On Windows the
program therefore never sees Ctrl+V itself: in vim, use Ctrl+Q for a visual block.
Ctrl+Shift+V needs an HTTPS dashboard and asks the browser for permission to read the
clipboard; Cmd+V and Ctrl+V need neither.

**Copying out of a terminal:** selecting text copies it to your clipboard
automatically, which needs an HTTPS dashboard (Cmd+C on macOS, Ctrl+Shift+C elsewhere,
works over plain HTTP too). When a full-screen app owns the mouse — Claude Code, vim, tmux
copy-mode — a plain drag goes to the app instead of selecting: either hold
**Shift** while dragging to select in the browser, or just use the app's own
copy — Tmuxifier understands OSC 52, so in-app copies (a tmux copy-mode yank,
Claude Code's selection copy) land on your system clipboard too.

<a id="in-app-copy-and-tmux"></a>
An in-app copy passes through the box's tmux, and tmux decides whether it gets out. Its own
default, `set-clipboard external`, lets tmux itself set the clipboard (a copy-mode yank) and
drops the sequence when a program in a pane prints it. Claude Code normally hands its copy to
tmux, so that works; started under `sudo`, which hides tmux from it, it prints the sequence
itself and the copy goes nowhere. The tmux configuration setup installs (Oh My Tmux) therefore
carries `set -s set-clipboard on` in `~/.tmux.conf.local`, which lets the sequence through. Three
things to know:

- Setup adds the line only where that file has no `set-clipboard` line of your own; yours stays,
  whatever it says. A box set up before v1.24.127 gets the line the next time its setup runs
  with Oh My Tmux ticked.
- Only the file is written. A tmux that is already running keeps its setting until it is
  restarted or its configuration is reloaded (`tmux source ~/.tmux.conf`), or you set it at once
  with `tmux set -s set-clipboard on`.
- With `on`, any program in a pane can put text on your clipboard by printing that sequence, for
  example a file you `cat`. It cannot read your clipboard. If you would rather not allow that,
  put `set -s set-clipboard external` in the file, and copy with Shift+drag where an app's own
  copy does not arrive.

On a box without Oh My Tmux, Tmuxifier writes no tmux configuration at all; add the line to your
own `~/.tmux.conf` if you want it.

## Agent switcher and hotkeys

Jump to whichever agent needs you without reaching for the sidebar. **Hold Ctrl+Shift and tap
K**: a list of agents opens with the previous one highlighted. Tap K again, or press
**↑/↓**, to step through the list, then **release** to jump. A quick tap-and-release flips
straight back to the agent you were just at, and the list only paints if you keep holding.
**Esc**, switching away from the browser window, or clicking outside the switcher's panel
cancels (on Windows Ctrl+Shift+Esc belongs to the system, which opens Task Manager, so there the
way to cancel is to click outside the panel). Clicking a row also jumps to it (on macOS the click
is Ctrl+click, which the browser reports as a right click; the switcher takes it and keeps the
context menu away). While the list is showing, a click never reaches the page underneath.

**What's listed.** Every agent with a state (working, needs you, done, idle) on a reachable box,
one row per pane, named as its sidebar row, plus the agents in the Host Shell's `local` session.
The agent you're looking at (the focused pane of the focused terminal's session) is first, then
the ones you visited most recently, then the rest by urgency (needs you, done, working, idle),
newest first. The order is fixed while the list is open; states and ages keep updating.

**What release does.** It takes you to that agent's session first: if the session is already
open in a docked pane, that pane takes focus. Otherwise, if the focused pane shows the same box on
another session, it switches session in place. Otherwise the focused pane is replaced (or a pane
opens when the stage is empty). Then, unless the agent is already the focused pane there, its
window and pane are selected, which moves every client attached to that session, as a window pick
does. A terminal the switcher replaces is closed and released at once, so the session you left stops counting
as attached and its next notification isn't suppressed. Only the pane the switcher replaces is
released this way: a terminal parked by the home button or replaced from the sidebar stays
connected, and its session attached, as before. Jumping never marks a finished turn as seen on
its own, nor anything in the window you leave; the agent you land on is marked seen once it is in
front in a visible, focused terminal.

**Preview.** Rest on a row for a moment and the right-hand side shows a plain-text snapshot of
that agent's pane. It is read-only: it doesn't resize anything and doesn't mark anything
seen. Stepping never waits for it.

**While the switcher is open**, Ctrl+Shift+↑/↓ steps the list instead of moving pane focus;
Ctrl+Shift+Arrow moves focus again once it closes.

**Where it's off.** Phone mode, touch (coarse-pointer) devices, while any dialog is open, and
while Settings is recording a hotkey. Off means fully inert: the keys reach the terminal.

**Settings → Hotkeys** (the last tab) remaps the switcher and the voice hotkey. Every combo is
Ctrl+Shift plus an optional Alt plus one letter, digit, Space or punctuation key. Press
**Record**, then the combo; **Reset to default** restores it. Refused: Cmd/Win in the combo,
C and V (copy and paste, with or without Alt), T, N, W, Q, J, I, B, M, E and Z as plain
Ctrl+Shift combos because browsers keep them for themselves (adding Alt makes them available),
and a combo already used by the other action. Mappings are stored per browser,
not on the server. Some browsers reserve combos: Edge and Firefox on Windows use Ctrl+Shift+K
for "duplicate tab" and the web console, so if the switcher doesn't respond there, record
another combo.

## Voice dictation

Tap the voice hotkey (**Ctrl+Shift+Space** by default, remappable in [Settings → Hotkeys](#agent-switcher-and-hotkeys)) in any terminal to start dictating, and tap it again to stop: your
browser records audio from your microphone in between, sends it to Tmuxifier on the second tap,
and the transcribed text is typed into the pane — the same way a pasted file path is typed in
(see [Pasting images & files](#pasting-images--files) above). The mic button next to the terminal
works the other way — click and hold it, then release to transcribe — since a physical button has
an unambiguous release and a key chord doesn't.

The same button also drives Claude Code's own `/voice` mode. Claude Code reads the machine's
**default microphone**, and a headless box has none — so when you press the mic on a pane where
Claude Code is open, Tmuxifier **links** your browser microphone to that box instead of
transcribing: the button turns amber (`● live`), and from then on you hold Space in the pane
exactly as you would on a laptop, with Anthropic's transcription. Press the mic again to unlink.
On any other pane the press is ordinary dictation, transcribed locally as described above. The
pane is classified at press time by the same check that decides where dictation types, so the
button never has to be told which mode you mean.

A link streams audio continuously while it is up (about 32 KB/s), and ends when you unlink, when
the tab is hidden, when the page is closed or logged out, or after 30 minutes. While nothing is
linked, the box's microphone hears silence: pressing Space in Claude Code on a prepared but
unlinked box records nothing and ends with Claude's own "No audio detected" notice, not an
error. Link first, then hold Space. The link is refused, with
a one-line note, on a box whose setup never installed the voice link — re-run setup with
**Claude Code** ticked (see [Boxes & setup](boxes-and-setup.md#the-claude-code-checkbox)). Linked
audio goes to the box and from there to Anthropic under that box's Claude.ai login — unlike
dictation, which never leaves the Tmuxifier host.

Install it from **Settings → Voice**. The tab installs [whisper.cpp](https://github.com/ggerganov/whisper.cpp)
into a repo-local `vendor/whisper/` directory and downloads a speech model from a small pinned
allowlist (verified by SHA-256 before it's written to disk — no user-supplied URL or path is ever
accepted). whisper.cpp itself is a pinned release, built only if its checkout is the exact commit
recorded for that release, so a moved upstream tag fails the install. The install runs on the
server as a background job with a live log, so you can close the modal or navigate away while it
works; it takes roughly two minutes and about 1.2 GB of disk.
The same tab has the on/off switch and the model picker, and both take effect immediately.

The install runs `apt-get` for `cmake` only when the server is root. A server that is not root
(the sandboxed install runs as one) never does: without `cmake` the job fails with
`cmake is not installed. Install it as root, then retry: apt-get install -y cmake`. On the
sandboxed unit the job also needs `vendor/whisper` to exist when the service starts (create it,
then restart the service), because the unit makes that directory writable for the install and
keeps the rest of the checkout (apart from `data/`) read-only. See [DEPLOY.md](DEPLOY.md#what-the-unit-lets-through).

Microphone access no longer depends on this switch: the browser grants it to Tmuxifier's origin
on every page load, since the same microphone also feeds the Claude Code voice link. The only
tab that still needs a reload is one that's been open since before this host was upgraded to a
version with the voice link.

There is an equivalent command-line path for headless setups:
```bash
npm run setup-voice           # or: npm run setup-voice -- <model-id>
```

On the sandboxed install, run it as the service user from an ordinary shell
(`sudo -iu tmuxifier`); it does not go through the server.

Settings are stored in `data/voice.json` and read on every request, which is why changes apply
without a restart. `TMUXIFIER_VOICE=off` in `.env` disables voice entirely regardless of what's
installed. `TMUXIFIER_WHISPER_BIN` and `TMUXIFIER_WHISPER_MODEL` are escape hatches for pointing
at a whisper build you manage yourself — setting either one overrides the corresponding control,
which the Settings tab then shows as pinned rather than leaving you with a picker that appears to
do nothing.

Microphone access is a browser security-sensitive permission and requires a secure context:
dictation works automatically when Tmuxifier is reached at `http://127.0.0.1:...` or
`http://localhost:...`, but from any other address you need HTTPS — see `TMUXIFIER_TLS_CERT`/
`TMUXIFIER_TLS_KEY` or a TLS-terminating reverse proxy in the
[configuration reference](configuration.md).

For dictation, audio never leaves the host: transcription runs locally via the whisper.cpp
process Tmuxifier spawns, not a cloud API, and nothing is sent to Anthropic or any other third
party — unlike a **linked** Claude Code pane, which uses Claude Code's own voice mode.

The installed engine and model together take up roughly 1.2 GB under `vendor/`. Run
`rm -rf vendor/whisper` at any time to remove them and reclaim the disk space; re-run
`npm run setup-voice` — or Settings → Voice — later to reinstall.

## Host Shell & per-box Reconnect

The **Host Shell** entry at the bottom of the sidebar opens a terminal on the Tmuxifier host
itself, backed by a local tmux session (`local`) with the same reattach-on-reconnect behavior as
a box. Its ✎ button picks an optional shell framework — None, Oh My Zsh, or Oh My Bash — which
Tmuxifier installs locally when selected; the choice is saved in `data/local-shell.json` (set by
the UI — there is no env key; a `localShell` already in `config.json` still applies until the first
save). Its ↻ button kills the local tmux session
and starts a fresh one with the current framework.

**As the service user.** On the sandboxed install ([DEPLOY.md](DEPLOY.md#install-the-service))
the Host Shell is the service user's own shell, not root's, and it runs outside the server's
sandbox, so ordinary tools work in it and `sudo -i` reaches root. `sudo` asks for that user's
password. Three things stand between the server and root on the host: that password, which
the server can capture wherever you type it as this user (here, where it passes through the
server, or in another shell of the user, whose rc files the server can edit); not leaving a root
shell, or a sudo ticket, open in this terminal; and root never running anything from the
checkout, which the service user owns. The server can type into any pane, so do not make
`sudo` passwordless for the service user (the one safe exception is
`systemctl restart tmuxifier`, described in DEPLOY.md). Use `sudo` for a single command where
you can, end the ticket with `sudo -k`, and when you do open a root shell with `sudo -i`, `exit`
it when you are done: a root pane left open is root for the server. Optionally, `sudo` here can
wait for a passkey approval in the browser instead, with the password kept as the fallback:
[DEPLOY.md](DEPLOY.md#passkey-approval-for-sudo-optional) has the root-side install and what it
does and does not protect. Pasting a file into the Host
Shell writes to the service user's `~/.tmuxifier-uploads`, which has to exist when the service
starts.

On hosts with systemd, the Host Shell's tmux server is started outside the Tmuxifier service's
control group. That makes the `local` session survive a Tmuxifier restart, including the restart
in the deploy recipe, exactly as a box's remote tmux survives its dropped SSH connection; the
browser simply reattaches afterwards. How it is started depends on the unit. Under a root unit
(`TMUXIFIER_HOST_RUNNER=direct`, the default) it is a transient scope, `systemd-run --scope`.
Without `systemd-run` the terminal still works identically, but the session dies with the
service, because a tmux server auto-started from inside the service inherits its control group
and systemd kills the whole group on restart. Under the sandboxed unit
(`TMUXIFIER_HOST_RUNNER=user-manager`) a scope would leave the shell inside the sandbox, so the
session is created by a transient service of the service user's own systemd manager and the
server only attaches to it. That manager gives the shell, and the install actions in the ✎
dialog, its own environment rather than the server's, so their `PATH` can differ from the one
the dashboard runs with.

Nothing falls back to a shell inside the sandbox, where the file system is read-only and `sudo`
fails. If the session cannot be created, or the server cannot see it, the terminal prints one
line and closes:

- `the host runner is not reachable: enable lingering for the service user (loginctl enable-linger), keep the "host access" block in the unit, then restart the service`
- `the Host Shell session was started but is not visible to the service: either its shell exited at once, or the tmux socket directory is not bound into the unit (docs/DEPLOY.md, "Install the service"); fix that and restart the service`
- `the Host Shell session could not be started, or exists but is not visible to the service: check the tmux socket directory bind and its tmpfiles entry (docs/DEPLOY.md, "Install the service"), then restart the service`

[DEPLOY.md](DEPLOY.md#lines-you-may-meet) explains each. A deployment that removed the unit's
host access block on purpose gets the first line every time: the unit, not a setting in the app,
decides whether the Host Shell exists.

Choosing a shell framework in the ✎ dialog can need a package the host lacks. As root, Tmuxifier
installs it. The service user cannot, so the dialog says:
`The Host Shell user is not root: install the missing package as root (zsh, git, curl), then retry.`

The same ✎ dialog carries an **Install Claude Code hooks and voice link** checkbox. Ticking it
and saving installs on the Tmuxifier host itself the same things a box gets from its setup
run (the two below, and the OSC 7501 pane reporter that reports Codex, pi and Antigravity
state: see [Boxes & setup jobs](boxes-and-setup.md)). First the agent-state hook: the hook script lands in the host account's `~/.claude/` (or
`$CLAUDE_CONFIG_DIR`) and the matching entries are merged into that account's
`~/.claude/settings.json` alongside any hooks you already have. Then the voice link: a
user-level `~/.asoundrc`, the pipe and its feeder program under `~/.tmuxifier-voice/`, and the
`SessionStart` entry that restarts the feeder, so the mic button can link
a Host Shell pane running Claude Code exactly as it links a box's (see
[Voice dictation](#voice-dictation)). The hook and the voice link require Claude Code to be installed on the host — if
it isn't, the dialog stays open and reports what was skipped, and the shell choice is saved
either way — and the hooks take effect only after you restart any `claude` that is already
running, since Claude Code reads its settings at startup.

The ALSA config claims the host's **default** device, so on a Tmuxifier host that has real
audio hardware this shadows it: capture becomes your browser microphone and playback goes to
`/dev/null` for anything asking for `default`. A host that already has its own `~/.asoundrc` is
never touched and the step reports `skipped` — writing your own config is how you keep a real
sound card.

The dialog's second checkbox, **Also install the OpenCode agent-state plugin on this host**,
puts the plugin a box gets from a setup run with **OpenCode** ticked into the host account's
`~/.config/opencode/plugins/` (or `$OPENCODE_CONFIG_DIR/plugins/`), so an `opencode` TUI in the
Host Shell's tmux session reports its state the same way (see
[The OpenCode checkbox](boxes-and-setup.md#the-opencode-checkbox)). It needs OpenCode installed on
the host, and reports `skipped` otherwise. No restart is needed: a running OpenCode server loads
the plugin within seconds.

Once a hook-aware claude runs **inside the Host Shell's own tmux session** (`local`), it is
listed as a row under the **Host Shell** button in the sidebar, with its state, and shows the
usual chip in the pane header, exactly like a box; clicking the row selects its window and pane
in the Host Shell. Only that session is tracked: a claude
started outside tmux, or in a different tmux session on the same host, contributes nothing. The
checkbox is an action rather than a stored setting — it starts unchecked every time the dialog
opens, so reopening it won't silently reinstall, and unchecking it never uninstalls anything.
To remove the hooks, delete the `tmuxifier-agent-hook` entries from `~/.claude/settings.json`
yourself; to remove the voice link, delete the `tmuxifier-voice` entry from the same file's
`SessionStart` hooks, stop the silence feeder (`kill "$(cat ~/.tmuxifier-voice/writer.pid)"`),
delete the host's `~/.asoundrc` (it carries a `# tmuxifier-voice-link` marker line) and
`rm -rf ~/.tmuxifier-voice`.

On the sandboxed install the host account in the last few paragraphs is the service user. If you
moved from a root install, the hooks and the voice link you installed went into root's home, so
tick the checkbox again to put them in the service user's. The Host Shell's agent state reaches
the server through `~/.tmuxifier-agent`, which the unit binds read-only when the service starts.
If you delete and recreate that directory, the server keeps reading the old, empty one, and the
Host Shell's agent state goes stale until you restart the service. The hook never deletes the
directory, so only an `rm -r` of your own does this.

Every box row also has a ↻ **Reconnect** action. It tears down the box's SSH plumbing — shuts
the ControlMaster down cleanly (removing its socket), drops the local PTY, best-effort kills the
configured remote tmux session, and clears the status-probe backoff — then reopens the terminal.
Use it when a box's connection state looks wedged (e.g. stuck red after a network change) or to
force a fresh login; on-box work in *other* tmux sessions is untouched.

If a box's SSH host key changes (e.g. it was rebuilt at the same address), ssh's own
man-in-the-middle defense refuses the connection: the dot stays red but its tooltip reads "Host
key changed — verify the box," and the row gains a ⚷ **Forget host key** action. It's
confirm-gated — only use it once you've verified the rebuild yourself — and removes the stale
`known_hosts` entry, then reopens the terminal for a fresh key exchange. (Under the sandboxed
unit that is the server's own `data/known_hosts`, and ssh you run by hand keeps a separate list:
see [DEPLOY.md](DEPLOY.md#the-servers-known_hosts). A root install uses `~/.ssh/known_hosts`.) Tmuxifier never
clears a `known_hosts` entry just because a connection failed: the only automatic clearing
happens when Tmuxifier itself proves the old machine is gone (a verified Proxmox deprovision),
just created the new one (provisioning a container onto a freshly assigned address, e.g. a
NetBox-recycled IP), or moves a linked guest itself: a Proxmox **Re-address**, of a container or a
VM, forgets the new address's entry before first contact (NetBox has just handed that address out
as free) and, as its last step, the old address's entry when that address is an IP literal (see
[the Proxmox guide](proxmox.md#proxmox-guest-lifecycle)). Ordinary box removal leaves `known_hosts`
untouched, since the machine still exists.

## Phone mode

At 720px wide or narrower — a phone held upright — Tmuxifier reflows into a single-pane layout
built for a thumb. It's a width test, not a device test: rotate a large phone into landscape and
it's usually wider than 720px (a Pixel 5 is 851, an iPhone 14 is 844), so the desktop layout
comes back. The switch is live either way — the stage re-renders on rotation, no reload needed.
Nearly all of it lives inside that breakpoint, so a wider window is laid out exactly as it
always was. Three pieces are deliberately width-independent, and all three are no-ops on a
desktop browser: the page is measured in dynamic viewport units (identical to the old fixed
ones anywhere without a retracting browser chrome) and padded clear of a device's safe-area
insets (zero where there is no notch — which is also what keeps the sidebar out of the cutout
on a phone held in *landscape*, wide enough to get the desktop layout), and the mic button
suppresses the browser's own touch handling of a press-and-hold, which a mouse never triggered.

**The shell.** The sidebar becomes a left slide-over drawer and a slim top bar takes its place:
a ☰ button that opens the drawer, and a dropdown that switches which pane the stage is showing.
An open drawer is dismissed by tapping the dimmed area beside it (or Escape, if you have a
hardware keyboard), and by anything in it that changes the screen — opening a box or the Host
Shell, an agent row under one, the nameplate, Settings, Log out, Add box, Fleet Jobs, Proxmox,
Events, Messages, and the fleet bar's **Run on N** button. Controls that act *inside* the drawer deliberately leave it open:
the search field, the group headers, and the **Fleet Command** toggle, whose whole job is to
reveal the fleet bar and the per-box checkboxes within the drawer itself. Modals and the
Fleet/Events panels stack above the drawer, since on a phone the drawer is the only route to
them. With nothing docked the top bar shows the nameplate in place of the dropdown, which has
nothing to list until a pane is on the stage.

A box row in the drawer keeps ✎ **Edit** (and the forget-host-key key on a box whose host key
changed). The two that destroy something, ↻
**Reconnect** (it kills the box's tmux session) and ✕ **Remove**, are desktop-only: side by
side at thumb size they were too easy to hit by accident. Use a wider window for those.

**One pane at a time.** The stage renders a single full-screen terminal: the focused pane if
it's docked, otherwise the first one. The others aren't closed — they sit in the same
background parking the desktop uses for undocked terminals, still connected and still running
their tmux sessions — and the top-bar dropdown switches between them instantly (it's disabled
while there's only one pane to show). Rendering one pane doesn't flatten the split you built:
the saved arrangement is still there when you return to a wide screen. Divider drags, the drop
zones and the ◫ **Dock** button are all hidden, so a phone can move between panes but never
create a split; tapping a box that isn't docked replaces the focused pane, the same thing a
plain sidebar click does on the desktop.

**The touch key bar.** On a touch device, while a pane is on the stage, a key bar sits along the bottom of the screen carrying
what a soft keyboard either lacks or types unreliably: `esc`, ^C (a dedicated Ctrl+C — the
interrupt, sitting beside `esc` because those two are how you interrupt Claude Code), ⇥ (Tab),
and ⇤ (Shift+Tab), with ✏️ (the composer, below), ⏎ (Enter) and the **mic** pinned at the
bar's right edge — you can submit a line (answer a prompt, send a message to a running agent)
without opening the soft keyboard at all. Everything fits on one row with nothing to scroll, sized for screens as
narrow as a foldable's cover display. On a phone the
voice button moves out of the pane header and into this bar, and moves back to the header when
the layout returns to desktop width. Press and hold it to dictate and release to transcribe,
exactly as on the desktop — and on a Claude Code pane a tap links your mic, exactly as on the
desktop (see [Voice dictation](#voice-dictation)) — a hold that drifts under
your finger stays a hold rather than turning into a scroll. A narrow *desktop* window gets the
phone layout but no key bar, and keeps its mic in the pane header: the bar is for pointing
devices that are actually coarse.

Keys are sent the moment you press them and never steal focus from the terminal, so the soft
keyboard doesn't drop away under you each time you tap a cap. Firing on press is also why the
bar deliberately holds few enough caps to never scroll: a sideways swipe begun on a cap of a
scrolling strip would send that cap's key before the strip moved. The arrow caps were dropped
for exactly that reason — they were what made the strip overflow narrow screens. You rarely
miss them: dragging on the terminal already sends arrow keys at a prompt (the scroll fallback,
which follows the terminal's cursor-key mode), and in Claude Code's interface a long-press
picks options directly.

There is deliberately no `ctrl` cap. The bar once carried a **sticky** Ctrl (tap to arm, the
next character masked into its control code), but a soft keyboard running autocorrect
**composes** — it buffers letters into a word and hands the terminal the whole word at once,
which the mask must pass through untouched — so on such a keyboard `ctrl` then `c` typed a
plain `c`. That is why ^C has its own cap: it sends the interrupt itself and owes the keyboard
nothing. When the composer arrived, the width budget of the narrowest phones fit exactly one
more always-on control, and the ✏️ earned the slot the mostly-inert `ctrl` held. For the rare
other combination (Ctrl+D, Ctrl+R, Ctrl+Z), a hardware keyboard is the reliable route — and
the sticky-Ctrl machinery remains in the code, so the cap can return as quickly as the arrows
could.

**The composer.** Composing goes further: the terminal can't be *edited into* — every byte the
soft keyboard commits is already sent, so an autocorrect that rewrites a word mid-sentence
garbles the line at the prompt. The pinned ✏️ cap swaps the key bar's cap strip for a native
text field and a ➤ **Send** button (the same ✏️, lit amber, closes it again).
Type — or dictate: while the composer is open the mic appends the transcript into the field —
with the full soft keyboard: autocorrect, word suggestions and cursor edits all work normally
here, because the terminal sees nothing until you tap Send. Send transmits the message plus
Enter in one tap; newlines in the draft are collapsed to spaces (a raw newline would submit
mid-text). The field then clears and stays focused for the next message, and Send on an
*empty* field is a bare Enter — answering "press Enter to continue" without leaving the
composer. Your draft survives closing the composer and switching panes; Send delivers to the
focused pane, and keeps the draft if that pane has no live terminal behind it (a box still
setting up, a stopped container). Tap the in-bar ✏️ to return to the caps and direct terminal
input.

**Touch and mouse-aware apps.** When the app in the pane takes mouse input (Claude Code's
fullscreen interface, tmux with `mouse on`), a stray tap would otherwise *click* it —
selecting and activating whatever option it happened to land on. So while mouse tracking is
active, a tap only focuses the terminal; to deliberately tap a button or an option in such an
app, press and hold for about half a second. A long-press never summons the soft keyboard:
if the keyboard was up it stays up, and if it was hidden it stays hidden — picking an option
is not a typing intent. Drag-to-scroll is unchanged, and apps that don't take mouse input
(a plain shell prompt) see no difference at all.

**The soft keyboard.** The layout is measured against the browser's visual viewport rather than
the window, so the prompt and the key bar stay above the on-screen keyboard instead of being
buried under it — iOS Safari in particular doesn't shrink the page when the keyboard opens. The
open drawer is measured the same way, so the end of the box list and the Host Shell row stay
reachable while you're typing in its search field. Page zoom is factored out of that
measurement, so a browser zooming in by itself (which iOS does when you focus any small field)
doesn't resize your terminals. While the keyboard is open, the top bar (☰ and the pane
switcher) hides to give its row to the terminal — rows are scarcest exactly then, and neither
control is useful mid-typing; closing the keyboard brings it back. Terminal text is set one
point larger on a touch phone for legibility, decided when each terminal opens — flipping
across the breakpoint mid-session leaves already-open terminals at the size they started with.

**Not yet.** Notifications still come from the dashboard tab itself, so a phone with the screen
locked won't tell you Claude is waiting; doing that properly needs Web Push and an installed
PWA, which is its own project. A multi-pane stage on tablets, and swipe gestures for switching
panes, are deferred as well. The design record is
`docs/superpowers/specs/2026-08-02-mobile-phone-mode-design.md`.
