# Edit Box loses its session section

Approved by the operator on 2026-12-21.

**Why.** The pane header's session dropdown now creates, kills, switches and stars sessions, and it
is the more intuitive place. Edit Box carried a second copy of the same control with its own state
machine, whose pick only counted on Save, and every Save also reruns setup.

**Goal.** One place to manage a box's sessions: the pane header.

**Design.**

- Edit Box: no session control. Save sends no `sessionName`, so it cannot change the default. The
  dialog no longer probes the box when it opens.
- Add Box: a plain optional text field, `tmux session (optional)`, placeholder `web`. Empty sends
  nothing (the store's default is `web`). A name outside `SESSION_NAME_RE` is refused with the
  picker's own sentence, never rewritten. It stays because setup creates the session last, so
  this is the only moment a box can start under another name.
- `POST /api/boxes/probe-sessions` and `statusChecker.listSessions` go: only this dialog used them.
- `PATCH /api/boxes/:id` is unchanged. The star uses it.

**Accepted losses.** At phone width there is no session dropdown, so a phone browser can no longer
create, kill or set the default session (a wider window can). A box with no live terminal (guest
stopped, setup running) has none either until it is up.

**Approaches.** (1) This one, picked. (2) Remove the field from Add too: simpler, but a box that
should not use `web` would get a `web` session to clean up. (3) Hide the section on desktop only:
keeps all of the code for the phone.

**Plan.** One branch: e2e spec first, the dialog, the route and probe, styles, then the guides,
`docs/architecture/`, `CLAUDE.md` and `AGENTS.md`.
