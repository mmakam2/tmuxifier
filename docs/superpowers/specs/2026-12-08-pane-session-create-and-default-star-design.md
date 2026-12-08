# Pane session dropdown: create a session, star a default

Date: 2026-12-08. Size: a small change to the web client. No server change.

## Intent

Two things an operator can do only in Edit Box today become possible from a pane's own session
dropdown, where the sessions are already listed:

1. create a new tmux session on the box;
2. make a session the box's default (the session the box opens to).

Why: both are things the operator decides while looking at a pane. Opening Edit Box for them
means leaving the terminal, and its Save also starts a setup run.

## What the operator sees

```
★ web                      ×
    → 1: zsh               ×
☆ api                      ×
☆ scratch                  ×
＋ New session…
Start Claude in tmuxifier
```

### Create

- A `New session…` row sits after the session and window rows and before the `Start Claude in
  <project>` rows.
- Picking it turns the row into a name field in place. The popup stays open.
- Enter creates the session on the box, then points this pane at it. The switch is pane-local,
  the same as picking any other session: no other pane moves and the box's default is unchanged.
- Escape in the field puts the row back; the popup stays open. A click outside closes the popup
  and discards the name, as it disarms a kill.
- A name outside the session name rule (1-64 letters, digits, `_`, `-`) is refused in the row,
  with the same wording Edit Box uses, and the field keeps what was typed.
- While the create runs the field is disabled and says so. A failure (the box is mid-setup, the
  box went away) is shown where a picker kill failure is shown, and the pane stays where it was.
- A name that already exists on the box creates nothing: the pane switches to that session. This
  is what the route already does (has-session, else create).

### Star

- Every session row carries a star: filled on the box's default, hollow on the others. Window
  rows, start rows and the `New session…` row carry none. A session whose name cannot be switched
  to from here (outside the name rule) carries none either.
- One click on a hollow star makes that session the default. No confirm: starring the old one
  puts it back.
- **Nothing the operator is looking at moves.** Panes of this box showing the old default stay on
  it. The star changes what the box opens to next time.
- The filled star is not a control: it states the default and does nothing when clicked.
- A failure leaves the old star filled and every pane where it was, and is shown where a picker
  kill failure is shown.

## Goals, non-goals, anti-goals

- Goal: both actions from the pane dropdown, with the dropdown still reading as a list of what is
  on the box.
- Non-goal: phone mode and the Host Shell. Neither has a session dropdown, and the Host Shell has
  one session.
- Non-goal: changing Edit Box. Its picker keeps its own `Create New Session…` row and name field
  below the control, and gets no stars: there the pick already is the default.
- Non-goal: a create or star for the phone app or the MCP server.
- Anti-goal: a star that silently moves panes, or one that leaves a pane's header naming one
  session while its terminal shows another.

## Constraints found in the code

- A pane attaches by exact target to any session that is not the box's configured one or its
  `<configured>-N` duplicate, and the server never creates such a session on attach
  (`terminalOwnsSession`). So the create must have answered before the pane switches; a switch
  first would close the terminal with `4005`.
- `POST /api/boxes/:id/sessions` already exists, validates the name, refuses with 409 while the
  box's setup job runs, and starts the session with the box's startup command.
- The default is `box.sessionName`, written only by `PATCH /api/boxes/:id` from a browser
  session. The star uses that route with `{ sessionName }` and nothing else, so the load-bearing
  rule ("only a browser session changes a box's default session") holds as written; only its
  "(Edit Box)" wording widens.
- That PATCH closes every viewer's terminal on the box when the session name changes
  (`sessions.closeGroup`). A socket closed that way is counted by the pane as a failure and
  prints `[disconnected — retrying…]`.
- A pane with no override follows `box.sessionName` (`attachedSession`). Overrides are part of
  the saved layout (v3), so they survive a reload.
- The picker rebuilds every row when its content key changes, which a status poll can cause at
  any moment. It already holds refreshes back while a kill is armed.
- After a star, a pane left on the old default is "on another session than the box's": its
  Reconnect button kills that session rather than refreshing it, and duplicate panes are named
  from the new default (`api-2`). Both follow from existing rules and are documented, not changed.

## Approaches

**Star, how panes stay put**

1. *Pin in the client, existing PATCH (chosen).* Before the PATCH, each pane of the box in this
   browser that has no override gets one naming the old default, and a pane whose override names
   the new default loses it. The client closes those panes' terminals itself first (as a session
   switch does), sends the PATCH, then repaints, so each pane reconnects once, cleanly, with no
   "disconnected" line. No server change. Cost: every pane of the box reconnects once (the screen
   is restored by the replay).
2. *Teach the server to keep terminals open on a default-only change.* No reconnect in this
   browser. Dropped: another open browser or tab with no pick of its own would stay attached to
   the old default under a header that names the new one until it reloads, which is the
   anti-goal, and it adds a new server semantic for one blink saved.
3. *A separate "default" field beside `sessionName`.* Dropped: every consumer of the box's
   session (the terminal's ownership rule, duplicates, Reconnect, the app's view) would need to
   learn which of the two it means.

**Create, where the row comes from**

1. *A new row kind in the shared row model (chosen).* `SessionTarget` gains kind `create`,
   appended by `main.ts` where the start rows are appended, so the pure model stays the one list
   both the picker and its tests read. The picker renders that kind as the in-place name field
   and reports a submitted name through a new dependency.
2. *Reuse Edit Box's `__custom__` row and its field outside the popup.* Dropped: the pane header
   has no room below the control, and that field's meaning there (a name Save will write) is not
   this one.

The operator handed the how to the builder; both picks are the builder's.

## Left to the builder

- The names of the new row kind, dependencies and helpers, and which pure module holds the pin
  plan (it sits naturally beside `sessionAfterReconnect` in `duplicateSession.ts`).
- How the picker keeps the name field alive across a status poll (holding refreshes as it does
  for an armed kill is the obvious way).
- The star glyphs and their styling, within `DESIGN.md`. The star must be reachable with the
  popup's existing arrow-key walk and carry an accessible name that says what it will do.
- Every existing consumer of a pick or a kill must handle the new kind itself, as the `start`
  kind's entry in `docs/architecture/web-client.md` requires.

## Known limits, stated in the guide

- "Stay" is this browser's panes. Another browser, another tab, or the phone app showing the box
  with no session picked of its own follows the new default, exactly as after an Edit Box change.
- Each pane of the box reconnects once when a star is clicked.

## Tests

- Pure (vitest): the row model marks the default session and appends the create row only where
  a picker is offered; the pin plan for a default change (no override, override equal to the new
  default, override elsewhere, old equal to new); the picker's content key changes with the
  default; the create row is never killable and never counts as a window.
- Browser (Playwright, the isolated box): create from the dropdown lands the pane on the new
  session and leaves the box's default alone; an invalid name is refused in the row; a star
  changes the box's default, the starred-from pane and a second pane on the old default both stay
  where they were, and a reload keeps them there; a status poll while typing does not eat the
  field.

## Docs

`docs/terminal.md` (the dropdown section, and the sentence naming Edit Box as the one place a
session choice is global), `docs/architecture/web-client.md` and `server-routes.md` (the
"(Edit Box)" mentions), and the load-bearing rule's wording in `CLAUDE.md` and `AGENTS.md`.
