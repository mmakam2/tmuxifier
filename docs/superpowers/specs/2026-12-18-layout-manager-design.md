# Layout manager: save the stage as a named layout and bring it back in one click

Date: 2026-12-18. Size: a project. A new server store and routes, three new box-side tmux
scripts, a new manager in the web client, and a small notice on the pane header.

## Intent

An operator arranges boxes, sessions, windows and panes on the stage of a browser window, saves
that arrangement under a name, and later brings all of it back with one click.

Why: the stage has one unnamed arrangement today. It lives in one browser's local storage, does
not follow the operator to another browser, and is thrown away by the logo click (issue #30). A
four-pane arrangement with per-pane sessions is rebuilt by hand every time. The operator wants a
deliberate place to keep several such arrangements and switch between them.

"Pane" means both levels here: a pane on the stage (a docked terminal) and tmux's own split of a
window on the box. A layout records both.

This design is the **saved view**: a click reopens what still exists and never builds anything
on a box. What no longer exists is reported on the pane it concerns, with one key that creates
that one thing, empty. Rebuilding a whole layout in one click, and deciding what runs in what is
rebuilt, is a later step (last section).

## What a layout holds

```
Layout "Morning"
├─ the stage split          which pane sits where, directions, sizes, which one has focus
└─ for each stage pane
   ├─ box                   web01
   ├─ session               api
   ├─ window                number 2, name "logs" (the one the session had in front)
   └─ tmux splits           3 panes and tmux's own arrangement of them
```

- A layout holds at most as many stage panes as the stage allows (four).
- The session is recorded by name for **every** pane, including a pane on the box's default
  session: a later change of the default must not change what a layout opens.
- A window is matched by its **number**. Its name is kept only for the words of a notice. Tmux's
  window ids restart with the tmux server, and names change by themselves (`zsh` becomes `vim`).
- The tmux arrangement is tmux's own `window_layout` string, with the pane count.
- A layout is a snapshot. Nothing the operator does on the stage afterwards changes it.

## What the operator sees

### The Layouts key and the manager

A `Layouts` key joins the sidebar row that holds Fleet Command, Fleet Jobs, Proxmox and Events.
It opens the manager as a window over the stage, the way Settings opens.

```
┌ LAYOUTS ─────────────────────────────────────────────────────── ✕ ┐
│ [ Name this stage…                                    ]  [ SAVE ] │
├───────────────────────────────────────────────────────────────────┤
│ ┌ Previous stage ───────────┐  ┌ Morning  ON STAGE ──────── ✎ ✕ ┐ │
│ │ ┌────────┬───────────────┐│  │ ┌──────────┬─────────────────┐ │ │
│ │ │ web01  │ db01          ││  │ │ web01  ┆ │ build01         │ │ │
│ │ │ api    │ main          ││  │ │ api›2 ┄┆┄│ claude › 1      │ │ │
│ │ └────────┴───────────────┘│  │ ├──────────┼─────────────────┤ │ │
│ │ 2 panes · before Morning  │  │ │ db01     │ Host Shell      │ │ │
│ └───────────────────────────┘  │ └──────────┴─────────────────┘ │ │
│                                │ 4 panes · 3 boxes · 2 days ago │ │
│ ┌ Old lab  1 BOX GONE ─ ✎ ✕ ┐  └────────────────────────────────┘ │
│ │ ░ lab01 ░ │ db01          │                                     │
│ └───────────────────────────┘                                     │
└───────────────────────────────────────────────────────────────────┘
```

- **Save row.** A name field and the one commit key of the view. It saves the current stage as a
  new layout. Disabled while the stage is empty or the name is empty.
- **Cards**, two to a row, in name order (case ignored), with the Previous stage card first when
  there is one. The list scrolls inside the window, which is bounded to the viewport height.
- **Preview.** Drawn from the saved record alone, so opening the manager asks no box anything.
  Each cell names the box, then `session › window`. A dashed line is a tmux split inside that
  window. A hatched cell is a box that is no longer in Tmuxifier, shown with the name it had
  when saved. Text in a preview is never smaller than 11px; a label that does not fit is cut
  with an ellipsis.
- **`ON STAGE`** marks a layout whose split shape, boxes and sessions equal what this browser
  window shows now. Divider positions, windows and tmux splits are not compared. It is computed
  by comparison, never remembered, so it is right after a reload and in a second window.
- **Select:** click a card (or Enter on it). The stage becomes that layout and the manager
  closes. A layout whose boxes are all gone cannot be selected and says so.
- **Edit (✎):** the card turns into a small form: the name field, a `Replace with current stage`
  key, Cancel and Save. Replace swaps the layout's contents for what is on the stage now and the
  preview shows it; nothing is written until Save. There is no form for moving boxes around
  inside the manager: to change what is in a layout, select it, rearrange the stage as usual,
  then edit it and replace.
- **Delete (✕):** arms on the first click and deletes on the second, as the × on a session does.
  It removes the saved layout only. Nothing on any box is touched.
- **Phone width:** the Layouts key is hidden in phone mode.

### What a select does to each pane

| What the layout finds | What the pane does |
|---|---|
| Session and window are there | Opens on that session and puts that window in front |
| Session is gone, and it is one the terminal creates (the box's own, a duplicate pane's `<name>-N`) | Opens on it; the attach creates it empty, as it does today |
| Any other session is gone | Opens on the box's default session, with a notice and a **Create** key |
| The window number is gone | Opens on the session as it stands, with a notice and a **New window** key |
| The window has fewer tmux panes than saved | Shown as it stands, with a notice and a **Restore splits** key |
| The window has as many panes as saved, or more | Shown as it stands. Nothing is resized or moved |
| The box is unreachable or its setup is running | Opens and shows its usual state. The checks above run once, on the first answer from the box, if it comes within 60 seconds |
| The box was deleted from Tmuxifier | Left out. The split closes up and one line names it |

- **The box's current state wins unless the operator presses a key.** A select puts a window in
  front and does nothing else to a box. A window whose splits were rearranged since the save is
  left alone, and tmux's focus inside a window stays where it was.
- **A select can move things outside this browser window.** Putting a window in front changes it
  for every client attached to that session. That is tmux's rule and what the pane's dropdown
  does today.
- **Reuse before reconnect.** A pane already attached to the wanted box and session, on the stage
  or in the background, is used as it is. Only a pane that must change session reconnects.
- **Panes that leave the stage are closed and released,** as the agent switcher releases the
  pane it replaces, and for the switcher's two reasons. A terminal left attached in the
  background keeps its session counted as attached, which suppresses the notifications of the
  agents in it: after a move from one layout to another, the agents of the first would go
  silent. And background terminals would pile up against the server's per-box viewer cap.
  Coming back to a layout reconnects its panes; nothing on a box is lost, because tmux holds
  the sessions. A terminal parked earlier by the home button or by a replace from the sidebar
  is left as it is, and is reused when a layout wants its box and session.
- **The window is put in front once per select.** After that the operator's own window switches
  stand.

### The notice

A lit chip in the pane's header, beside the state chip, in the colour that means the operator's
action is wanted. A click opens a small popover with one sentence, one key and a dismiss.

```
┌ web01 · [web ▾] ───────────────── [ api gone ] idle ─ ↻ ✕ ┐
│                    ┌──────────────────────────────────────┐│
│ $ _                │ api is not on this box.              ││
│                    │ This pane is on web.   [ Create api ]││
│                    └──────────────────────────────────────┘│
```

| Chip | Sentence | Key |
|---|---|---|
| `api gone` | `api` is not on this box. This pane is on `web`. | Create api |
| `window 2 gone` | Window 2 (`logs`) is not in `api`. | New window |
| `1 of 3 panes` | This window had 3 panes. It has 1 now. | Restore splits |

- **One notice per pane, for the outermost missing thing:** the session, then the window, then
  the splits. After a key succeeds the box is read again and the pane is judged again, so a pane
  missing all three takes three presses. Folding them into one is the later step.
- **Everything a key creates is empty:** an empty session, an empty window, plain shells in the
  restored splits.
- **Create moves this pane only** to the new session, as the dropdown's "New session…" does.
- **No Create key for a worker's name.** A session named in the worker form
  (`worker-<project>-<n>`) belongs to the worker starter. Its notice reads "`worker-api-1` has
  ended. This pane is on `web`." and carries no key.
- **The notice replaces today's corner message** for a pane a select put there. The corner
  message stays for every other case.
- **A notice lives in this browser window's memory.** It is gone after a reload, when the pane
  is undocked or replaced, when its session is switched by hand, and when another layout is
  selected.
- The terminal is never covered while the popover is closed and is never resized by a notice.

### Previous stage

- Selecting a layout while the stage holds an arrangement that is not that layout first keeps
  the old arrangement as the **Previous stage** card. So does the logo click that empties a
  stage. A click never loses an arrangement.
- One per browser window, kept in that window's session storage: it survives a reload and ends
  with the tab.
- Selecting it puts it back on the stage, and what it replaces becomes the new Previous stage.
- It holds the stage only (split, boxes, sessions). It has no windows or splits, no notices, no
  edit and no delete. Saving it as a layout is the ordinary Save once it is on the stage.
- Hidden when there is none, or when it equals the current stage.

## Goals

- Many named layouts, the same list in every browser that signs in.
- One click from a card to the stage, with each pane settling on its own: a slow box holds up
  only its own pane.
- Both levels of pane recorded: the stage split and tmux's splits.
- Whatever is missing is said on the pane it concerns, with one key that creates that one thing.
- The reload behaviour of today's unnamed arrangement is unchanged.

## Non-goals

- Rebuilding sessions, windows or splits without a key press.
- Deciding what runs in a created session, window or pane.
- Layouts on the phone layout, in the Android app or through the MCP server.
- An editor that changes a layout's boxes without loading it.
- Restoring tmux's focus or zoom inside a window.
- Per-window memory of the stage across a reload. A reload restores the browser's one saved
  arrangement, as today; with two windows open the last one to change wins. One click on the
  layout brings a window back.

## Anti-goals

- A select that creates, resizes, rearranges or kills anything on a box.
- A window number or an arrangement string that comes from the browser and reaches a shell.
  Both are read from the box by the server and kept in its own record. A session name does
  arrive from the browser, once, at save: it is held to `SESSION_NAME_RE` at the route, in the
  store and again in every builder, as the existing routes hold it. The create keys carry ids
  only.
- A session created under a worker's name by a key.
- A click that loses an arrangement with no way back.
- A notice that covers what the operator is reading, or that changes the terminal's size.

## Approaches

**A. The browser drives, the server keeps (chosen).** The server stores layouts and, at save,
reads the tmux facts from the boxes itself. A select runs in the browser: it puts the layout on
the stage through the path a page reload uses, then re-reads each box and uses the existing
window route. The keys are small routes that each do one thing to one box, taking every value
from the server's own record. Trade-off: the judging lives in the browser (a pure module), and a
select is several small requests. In return the stage appears at once, each pane settles by
itself, and the handling of ended sessions and removed boxes that the reload path already has is
reused, not repeated.

**B. The server applies a layout.** One route probes every box of a layout, moves the windows
and returns a report per pane; the browser docks what the report says. Trade-off: one place
decides and the browser is simpler. But the stage waits for the slowest box, the terminal's
handling of ended sessions would be repeated on the server, and a route that acts on several
boxes at once is new here: every tmux route does one thing to one box behind one gate.

**Dropped: browser-only storage.** Layouts would live in one browser, and the arrangement string
would travel from the box to the browser and back into a tmux command.

The operator left the choice of how to build it to the designer. A was picked for the reuse of
the reload path and for keeping every new route to one action on one box.

## Measured on tmux 3.6 (private server)

1. `#{window_layout}` of a three-pane window:
   `21be,200x50,0,0{100x50,0,0,0,99x50,101,0[99x25,101,0,1,99x24,101,26,2]}`. Characters seen:
   hex digits, decimal digits, `x`, `,`, `{`, `}`, `[`, `]`.
2. After two panes were killed and two made again, `select-layout -t '=api:@0' '<that string>'`
   put the arrangement back exactly. Only the pane ids in the string differed.
3. The same string applied to the window resized to 120x40 scaled: the proportions held. That
   window had been resized with `resize-window`, which gives it a manual size. With the default
   `window-size latest` the rule is: the arrangement scales to the size a client holds (a
   90x30 terminal client, status line included, left the window 90x29 and the proportions held,
   and so did a client attached during the apply), and a window nothing holds is resized to the
   string's size (an 80x24 window with no client became 200x50) until the next client attaches.
4. Applied to a window with **fewer** panes than the string has cells, tmux exits 0 and drops
   cells. So the route counts panes itself; tmux will not refuse.
5. A malformed string: `invalid layout: …`, exit 1.
6. On a zoomed window `#{window_layout}` is still the full arrangement
   (`#{window_visible_layout}` is the zoomed one). Read `window_layout`.
7. `split-window` on a zoomed window unzooms it.
8. `new-window -d -t '=api:2'` creates window 2 of exactly `api`. The number in use:
   `create window failed: index 2 in use`, exit 1. A session name that only prefixes:
   `can't find session: ap`, exit 1.

## Server

### Store

`data/layouts.json`, through `jsonFile.js` (atomic, `0o600`). No secret in it: box ids, the names
boxes had, session and window names, arrangement strings. A new row in
`docs/architecture/data-files.md`.

```
{ id, name, createdAt, updatedAt,
  root,                     // the stage's split tree; its leaves are slot keys
  focused,                  // a slot key
  panes: { "<slot>": {
    box,                    // a box id, or the Host Shell's id
    boxName,                // the name at save, shown only once the box is gone
    session,                // always present
    window: { index, name } | null,       // null: the box did not answer at save
    splits: { panes, layout } | null      // null: not read, or the string was refused
  } } }
```

- Slot keys come from a closed set (as many as the stage's pane cap). The tree is validated
  structurally as the stage's own payload is (orientation, children, ratios). That validator
  lives only in the web client today, so the server gets its own copy, pinned to the client's
  by a test, as `terminalOwnsSession` is pinned to the client's duplicate-session rule.
- `name`: 1 to 48 characters after trimming, no control characters, unique with case ignored.
- At most 50 layouts.
- `box` must be a box in the store, or the Host Shell, when the layout is written. `session`
  passes `SESSION_NAME_RE`. A stored record is validated again when it is read.

### The arrangement string: one rule, three places

A single validator, applied when the box's answer is parsed, when a record is read from the
store, and again immediately before the string is single-quoted into a script:

- at most 1024 characters;
- `^[0-9a-f]{4},[0-9]+x[0-9]+,[0-9]+,[0-9]+[0-9x,{}\[\]]*$`;
- it parses into a tree with balanced brackets whose cell count equals the pane count that came
  with it, and that count is at most 32.

A string that fails is not stored: that pane's `splits` is `null`, the preview draws no dashed
lines for it, and it never gets a Restore splits notice. The same parser produces the shape the
browser draws. **Responses carry the parsed shape, never the string**, so the browser has no
arrangement string to send back.

### Reading the boxes at save

The browser sends a name, the tree with slot leaves, the focused slot, and `{ box, session }`
per slot. Nothing else. For each distinct box the server runs one read-only script over the
box's existing connection: for each named session (exact target), the window in front with its
number, name, pane count and `window_layout`. The Host Shell is read through its local twin,
and for its slot the server sets the session name itself (its one local session): what the
browser sent for it is ignored, since the browser has no true name for it.

- Boxes are read in parallel, each under its own timeout.
- The answer goes through an allowlisting parser with row and length caps, as `__WIN__` and
  `__PANE__` rows do. Window names are cleaned as the status probe cleans them.
- Read-only, so it is not gated by a running setup, as the probe is not.
- A box that does not answer, or a session that is not there, leaves that pane's `window` and
  `splits` as `null`. The layout is saved all the same, and the answer lists those panes so the
  manager can say "lab02 did not answer. Its window and splits were not recorded."

### Routes

All behind `requireAuth` and for a browser session only: none is added to
`DEVICE_ALLOWED_ROUTES` or to the MCP server's `ROUTES`.

| Route | Does |
|---|---|
| `GET /api/layouts` | The list, each record with shapes in place of strings |
| `POST /api/layouts` | Validates, reads the boxes, stores. 400 bad shape, 409 name taken, 409 at the cap |
| `PATCH /api/layouts/:id` | Renames, replaces the contents (reads the boxes again), or both |
| `DELETE /api/layouts/:id` | Removes the record |
| create (one route or three, the builder's choice) | One box-side action for one pane of one layout: `session`, `window` or `splits` |

The create request names a layout id, a slot key and which of the three. **Every value that
reaches a shell is taken from the stored record**: the session name, the window number, the
arrangement. The route:

- answers 404 for an unknown layout or slot, 409 when the box is gone, and 409
  `box setup is still running` while that box's setup job runs;
- reads the box first and answers 409 when there is nothing to create: the session is there, a
  window already has that number, the window has at least as many panes as saved;
- `session`: runs the script the existing session-create route runs (`buildEnsureSessionRemote`
  with the box's `startupCommand`). Refused for a name in the worker form (`WORKER_SESSION_RE`)
  and for the Host Shell, whose one session is made by its own path and never by a route;
- `window`: needs the session. Creates the window at the saved number (fact 8) and puts it in
  front;
- `splits`: needs the window, resolved by number to its id from the read just made. Adds
  `saved − live` panes without moving focus, then applies the stored arrangement (facts 2 to 4).
  A zoomed window is unzoomed by this (fact 7);
- returns tmux's own stderr as a 502, and on success asks the status poller to read the box
  again through its own entry points.

The Host Shell gets `window` and `splits` through local twins of the two scripts, run the way
its window select is run today.

### Box-side scripts

Three new builders beside `buildSelectWindowRemote`, each validating every argument again before
quoting and using exact, session-qualified targets only (`=<session>`, `=<session>:<number>`,
`=<session>:@<id>`): the read at save, the window create, the splits restore.

## Web client

Split as the rest of the client is: pure halves under unit test, DOM halves under Playwright.

- **A fetch layer** for the routes, through `http.ts`.
- **A pure module** holding: the card model (counts, gone boxes, saved-ago), the preview's
  geometry from the tree and the shapes, the `ON STAGE` comparison, the plan of a select (which
  slot becomes which pane, reuse before reconnect), the verdict for one pane given the saved
  entry and a fresh read of its box, and the words of chips and sentences.
- **The manager** on the shared modal scaffold (Escape closes it, focus returns to the Layouts
  key), bounded to the viewport with its own scroll. The delete key uses the arming helper.
- **The notice** on the pane header: chip, popover, one key.
- **`main.ts`:** the Layouts key; the select; keeping the Previous stage on a select and on the
  logo click.

A select, in order:

1. Keep the Previous stage if the stage is not empty and is not this layout.
2. Leave out slots whose box is gone. None left: say so and change nothing.
3. Give each slot a pane: one already attached to that box and session, else another pane of
   that box (it reconnects), else a new one. No pane is used twice.
4. Begin a seen hold for every box the layout places a pane on (below). Then set the split,
   the focus and each pane's session, as an override only where it differs from the box's
   default, and repaint, which also saves the arrangement as the browser's reload copy. Panes
   that left the stage are closed with the release close.
5. Close the manager. One line if boxes were left out.
6. For each pane, on a fresh read of its box (the on-demand probe, one flight per box): select
   the window through the existing window route if it is there and not in front, or raise the
   notice the table above gives. A read that fails, or a route that answers 409 for a running
   setup, leaves the pane pending for at most 60 seconds. Either way the box's seen hold is
   settled once its panes have their verdicts.

**The seen hold.** A repaint reports as seen every finished agent in the window in front of each
docked pane. A select repaints before it knows which window it will put in front, so without a
hold the window a session had in front would be marked seen on the way to the saved one. The
existing hold for a window pick needs the window id up front, which a select only learns from
the fresh read. So a select needs a hold of its own kind: begun per box before the repaint,
settled when every pane of that box has its verdict, and ended by the existing cap
(`HOLD_MAX_MS`, 60 seconds), which is why the pending period is 60 seconds too. After the cap
the layout no longer moves the window, so what is in front is what the operator sees and may be
reported.

**What a fresh read already holds.** The on-demand probe's answer carries the box's window rows
(id, number, in front) and pane rows (session, window id), so the pane count needs no server
change: only the web client's `Status` type has to admit the pane rows. The Host Shell has no
probe route; its windows and panes reach the browser through its own health series, and its
pane is judged from that.

Everything that came from a box (window names, session names in a sentence) is written as
`textContent`.

## Constraints that carry over

- **tmux targets are exact.** Never a bare session name or a bare window id.
- **Validate, never rewrite.** Session names, slot keys, the arrangement string.
- **Box output is untrusted input.** The save's read goes through an allowlisting parser.
- **Closed allowlists are the chokepoints.** The create action is one of three lookup keys; the
  string is re-validated immediately before interpolation.
- **The terminal creates only the sessions it owns.** A select creates nothing. A key creates
  through the one script the session route already uses, and never a worker's name.
- **A running setup job gates the box.** Every create answers 409; the select waits.
- **One tmux attach per viewer,** no `-D`, no `window-size`. A select sends no sizes.
- **Seen is a client claim, for what is visible.** A select adds no acknowledgment of its own,
  and holds the repaint's own report until each pane has its verdict (the seen hold above), so
  the window that was in front is not marked seen on the way.
- **Only a browser session changes a box's default session.** A select and a key write pane
  overrides only, never `box.sessionName`.
- **Real-time paths are triggers.** Nothing new travels on `/live` or the watch stream.
- **Every web fetch goes through `http.ts`.**
- **State stays in the repo folder:** `data/layouts.json`, with its row in `data-files.md`.
- New CSS uses theme tokens only, in every theme's dark and light blocks as needed.

## Testing

- **Unit:** the arrangement validator and parser (the measured strings, malformed, oversize,
  count mismatch); the store (shape, caps, unique names, a record refused on read); the save's
  parser; the builders (targets, quoting, a bad argument throws); the routes with injected box
  actions, as the session route tests do; the pure web module (comparison, plan, verdicts,
  words, geometry); the select's seen hold (held from the repaint to the verdict, ended by the
  cap); the server's tree validator against the client's.
- **Integration on the isolated box** (real sshd and tmux, never the operator's server): the
  read returns the window in front and its arrangement; a window is created at its number and
  refused when the number is taken; splits are restored to the saved count and arrangement
  after panes are killed, and in a window of another size; `api` is never confused with `api2`.
- **End to end:** save, empty the stage with the logo, bring it back from Previous stage; select
  a layout, and the terminals of the panes that left the stage are closed; a killed session
  gives the notice and Create puts the pane on the new session; a missing window and New
  window; fewer panes and Restore splits; rename, replace, armed delete; the key hidden at
  phone width.

## Docs

- `docs/terminal.md`: a Layouts section (the manager, what a select does, the notices, Previous
  stage, the limits below).
- `README.md`: the feature in its terminal section.
- `docs/architecture/`: `web-client.md`, `server-routes.md`, `boxes-ssh-tmux.md`,
  `server-core.md` and `data-files.md` for the new modules, routes, scripts and file.
- `CLAUDE.md` and `AGENTS.md`: the new modules on the map.
- `DESIGN.md`: the header notice, if it is a new component.
- Issue #30: the Previous stage card answers its first point. Refer to it; do not close it.

Limits the guide states plainly:

- A window is found by number. Windows renumbered since the save are not followed.
- Missing panes are judged by count: tmux gives panes new ids after a restart.
- A layout names sessions. A worker name handed out again opens whoever holds it now.
- A box deleted and added again is a new box with a new id. Its cell stays hatched.
- Coming back to a layout reconnects the panes that had left the stage.
- Restore splits unzooms a zoomed window, and its new panes are plain shells.
- A select moves the current window for every client attached to that session.

## Left to the builder

- Module and file names, the id format, and whether create is one route or three.
- The exact DOM and CSS of the manager, the cards, the chip and the popover, within `DESIGN.md`.
- How the pending check and the select's seen hold are held, within the 60 second cap.
- Whether the save's read shares any text with the status probe's script.
- The order of work. A sensible one, each step usable by itself: (1) store, routes and manager
  with box and session only, the select, Previous stage; (2) windows; (3) the arrangement and
  its preview; (4) notices and the three keys.

## The later step, not designed here

One click that rebuilds everything a pane or a whole layout is missing; what runs in what is
created, chosen from closed lists; layouts on the phone and in the Android app; per-window
memory of the stage across a reload.
