# Web client

Module reference for Tmuxifier, one entry per module. Part of [docs/architecture](README.md);
the always-loaded map and the load-bearing rules are in `CLAUDE.md` / `AGENTS.md`. A living doc:
a change to a module updates its entry here in the same commit.

## Web client (`src/web/`)

TypeScript + xterm.js, bundled by Vite. Vitest runs `environment: 'node'` with no DOM, so modules
are split into a pure half (unit-tested) and a DOM half (Playwright).

- **Shell & plumbing** — `main.ts` (boot, login incl. passkey, workspace, stage, provision panel,
  setup-job viewer; `loadUiSettings()` at boot and after each login path; `applyLayout`, a saved
  layout's select, under Layouts below), `loginRoute.ts` (pure: `decideLogin`
  answers `redirect` or `page`; it goes straight to the provider only in OIDC mode with exactly
  one provider, on a fresh boot, with no `?login`, no `?error` and no signed-out flag, so an
  expired session or a log-out always shows the page and cannot loop through the provider;
  `SIGNED_OUT_KEY` is the localStorage flag a log-out sets and a login clears), `api.ts`, `http.ts`
  (shared fetch helpers + the `onUnauthorized` seam), `dom.ts` (builders, `openModal` — its
  `closeOnEscape` and `closeOnBackdrop` can each be turned off — and `makeRadio`; `modalOpen()`
  counts only the backdrops still in the page and drops from its stack one that left without its
  `close()`, as a modal mounted in `#app` does when a logout or an expired session re-renders it,
  so it cannot stay true with no modal on screen; `onModalClosed` tells `main.ts` after each close
  how many are still open), `modalRegistry.ts` (body-mounted modals register `close()` for logout
  teardown), `arming.ts` (shared arm-then-fire reducer), `fmt.ts` (shared formatters),
  `railNav.ts` (pure, the rail's head as text: `railIcon`, the drawn marks of its keys, a closed
  set on one 16-unit grid that `.rail-icon` strokes in the key's own colour, an unknown name
  throws; `railNavHtml`, the ledger under the nameplate, one `.rail-row` per destination in the
  order Fleet Command, Fleet Jobs, Events, Messages (only with agent messaging), Proxmox (hidden
  until `syncProxmoxButton` finds a host profile), Layouts, each under the id the handlers,
  `CLOSES_DRAWER` and the e2e suite know it by; `fleetJobsCount` and `eventsCount`, the running-jobs
  and unseen-events counts with the accessible name each gives its row, "Events, 3 unseen", the
  events pill capped at "99+"). In `main.ts` the Add box key (`#add`) sits beside the
  search field. The collapsed rail keeps the brand row's keys and every ledger row as its mark:
  the name is clipped, never `display: none`, so the key keeps its name; the counts become pills
  on the keys' corners; and Fleet Command pressed there opens the rail before it arms
  (`setSidebarCollapsed`), because the bar and the checkboxes it reveals are in the open rail.
  Tests: `test/railNav.test.js`, `test/e2e/rail.spec.ts`.
- **Terminal** — `terminal.ts` (pane handle with `input(d)`/`appCursor()`, the `transformInput`
  seam; `wireTouchGestures` turns drags into wheels and, on mouse-tracking panes, swallows taps and
  makes a ~500ms hold the click; the PTY learns sizes through xterm's own `onResize`, which also
  covers the post-webfont refit — never add a separate `sendResize` beside `fit.fit()`; the
  `mayFocus` option is asked before the terminal focuses itself for a job that ends some time after
  it began, an upload's batch or a dictation's transcript, and `main.ts` answers it with
  `terminalMayFocus`, under Stage & panes below),
  `touchGesture.ts`, `termFont.ts` (font stack; `TMUXIFIER_TERM_FONT` via `GET /api/ui-config`),
  `reconnect.ts`, `clipboard.ts` (which key copies or pastes, by the browser's platform:
  `clipboardEnvFor`; a `native-paste` key, Ctrl+V on Windows, is kept from xterm but never
  cancelled, or the browser fires no `paste` event and neither text nor `upload.ts`'s images
  arrive; pinned with real key presses by `test/e2e/windowsPaste.spec.ts`; `terminal.ts`'s
  `execCommandCopy`, the copy where the async clipboard is missing or refuses, takes the focus for a
  hidden field and gives it back to what had it), `upload.ts`.
- **Stage & panes** — `stageLayout.ts` (pure split tree of instance leaves `${box}#${ordinal}`;
  v3 serialization with per-pane session overrides; v1/v2 migrate by appending `#1`;
  `phonePaneOf`), `stagePanes.ts` (split DOM, ARIA splitters, drop targets, `focusMove`, which
  the pane-focus chord walks: Ctrl+Shift+Arrow, a document capture listener in `main.ts`, inert
  while a modal or the agent switcher is open, so in a modal's text field it stays a word selection;
  `terminalMayFocus` in `main.ts` refuses while a modal is open, or the keys typed there would go
  to the box. Two things ask it: `repaintStage`, which puts the focus in the focused pane's
  terminal, and a terminal's own `mayFocus`, for an upload or a dictation that ends under a window
  opened since it began; the calls that follow a press of the operator's (a jump, the chord, the
  phone composer's key) focus the terminal directly. The composer the page closes itself, when a
  touch screen turns wider than the phone layout, takes no focus: the repaint after it asks. A refused focus is held, and a close that
  leaves no modal open and the focus nowhere, its opener drawn again meanwhile, gives it to the
  focused pane's terminal; a close whose focus lands somewhere forgets it; pinned by `test/e2e/layouts.spec.ts`, the keys typed in the manager's name field through a
  repaint and Edit Box closed after one, by `test/e2e/terminalFocus.spec.ts`, the keys typed there
  while an upload and a dictation end, a refused dictation is copied and the screen turns, and by `test/e2e/teardown.spec.ts`, the chord after an expiry
  re-rendered a modal away),
  `paneHeader.ts` (view-model: chip precedence pane-state > connection > agent; the agent chip is
  the worst state among the agents `visible` in this pane's session, i.e. what the terminal shows;
  session/window targets, which carry no agent state: that belongs to a pane, and a row is a
  session or a window; `targets: null` in phone mode; besides the voice and lifecycle slots its
  header has `noticeSlot`, the first of its actions, where `main.ts` mounts a layout's notice:
  a chip, or in a narrow header a marker; an agent chip's cause is a span of its own,
  `.pane-chip-cause`, and the whole text its `title`; what a narrow header gives up is
  `headerFit.ts`'s, started for every header and stopped by its `destroy()`),
  `headerFit.ts` (what a header gives up when it is too narrow, for every header, with a layout's
  notice or without: `fitHeader` tries the parts in the header as laid out and marks what does not
  fit in `data-away` on it, which `style.css` draws. The parts leave in one order: the lifecycle
  keys' words (they become marks), the address, the keys, the state chip's cause
  (`blocked · permission` becomes `blocked`), the title, the dot, and the state chip last; the
  picker is never away, and is cut by its ellipsis once the dot is, to no less than 5ch while the
  state chip is drawn. The first four need the title readable (whole, or 8em of it). An armed key
  outranks everything, so its second click is never taken from under the pointer, and a power
  action's own chip comes right after the state chip. `CAPS` are upper bounds: at or under a header
  content width of 560px the words are away, 520 the address, 400 the keys, fit or not, so a
  narrow header changes little with its chip. Only the title (to 1em) and the address (to 4em,
  first) shrink; every other part overflows instead, which is how "does not fit" is read, from the
  drawn parts' `getBoundingClientRect`, to 0.01px. Nothing depends on the marks it found, so it
  cannot flap. `watchHeaderFit` runs it on a width change (a `ResizeObserver`, before the first
  paint too), on a change in the header (a `MutationObserver` on its parts' `class`, `hidden` and
  text, which never sees the fit's own mark), on a theme or mode change and when a font loads.
  `chooseAway`/`fitOrder` are the pure half, pinned by `test/headerFit.test.js`; the measured one by
  `test/e2e/paneHeaderFit.spec.ts`, every width from 640 to 200px in each theme),
  `sessionPicker.ts` (popup replacing native `<select>` so rows can carry a kill ×;
  never rebuilds while a row is armed or while the create row's name field is open: a refresh
  that arrives meanwhile is held and applied after; the field's keys stop at the field, so the
  popup's arrow, Home and End handling never takes the caret's, and a create in flight makes the
  field `readOnly`, not disabled, so focus and a second Enter stay with it; `sessionNameProblem`
  judges a typed name trimmed and refuses an empty one; consumers **must** call `destroy()`),
  `paneLifecycle.ts`
  (Proxmox power caps: word face, one-family Nerd Font mark under 560px, CSS decides),
  `duplicateSession.ts` + `freshProbe.ts` (duplicate panes adopt a free live session, else create
  `<configured>-2`…, after a fresh probe; `freshProbe.refresh` joins a probe in flight and skips one
  within `freshMs` of the last, except with `{ fresh: true }`, the layout check's, which begins a
  probe of its own after any in flight; `test/freshProbe.test.js`), `statusDot.ts`, `goneBoxes.ts`
  (pure: a box that left Tmuxifier while this tab had it on screen. A tab reads its box list only
  on its own adds, edits and removals, so `statusLostBox` is how it notices a removal made
  elsewhere: a full status read with no entry for a listed box that a status has had one for
  (`statusSeen` in `main.ts`). It is a state asked at every full read, so a re-read that failed is
  made again and a removal made while a restarted server had no status yet is still seen; a box
  just added and not yet swept never counts. The poll in `main.ts` then calls `refresh()`.
  Whenever `refresh()` has applied a list, `closeGoneBoxes` closes through `closeTab`, the Remove
  key's own path, every docked pane and parked terminal that `goneBoxPanes` names, and says
  `goneBoxesLine` once when a pane left the stage, through `showToastWhenSeen`: a hidden tab shows
  it when it is next looked at, and not at all once the page has left the workspace. Because an
  applied list now closes panes, `refresh()` applies an answer only if no read started after it has
  been applied already (`boxReads`, `boxReadApplied`), or an older answer landing last would close
  the pane of a box added in between. A select from the Layouts manager reads the list first
  (`selectLayout`): before that, a select over a stage that still held a removed box's pane kept
  it as the Previous stage, which read back without the gone box could equal the new stage and so
  cost the stage kept before it; `test/goneBoxes.test.js`, `test/e2e/goneBoxes.spec.ts`). Picking a
  different session in a pane is **pane-local** (`paneSessions` override via `/term`'s `session`
  param), not a box PATCH.
  The picker always offers the box's configured session, live or not (`configuredSession`), so a
  pane on another session has a row back; `paneSessionGone` (the terminal's `onSessionGone`, close
  `4005`) drops an override whose session is not on the box and reopens the pane on the box's own.
  A pane's own Reconnect on another session than the box's kills that session and drops the
  override itself (`sessionAfterReconnect` in `duplicateSession.ts`: the box's own session, except
  a duplicate pane's `<configured>-N` beside a pane on the box's own, which keeps its name).
  Pane drag (`text/x-tmuxifier-pane`) moves; sidebar drag of a docked box duplicates; Host Shell
  is move-only and single-instance. `MAX_PANES` is 4.
  A sidebar pane row drags onto the same zones (`text/x-tmuxifier-session`, `sessionDrag.ts`, pure;
  `buildAgentRow`'s dragstart and `dropSession` in `main.ts`): the payload is `[boxId, pane]` and
  is parsed as untrusted text (`decodeSessionDrag`: a string and a `%N` pane id, nothing else),
  used only as two lookup keys, so the session and window are the pane's own in the latest sample
  at the drop (`jumpTargetOf`), never the row's or the payload's. `planSessionDrop` decides:
  a session a docked pane shows is never opened twice (`move` to an edge, `swap` on another pane's
  middle, `focus` on its own pane); otherwise an edge adds a pane (`dock`, gated by `MAX_PANES`), the
  middle of a pane of the same box re-points it (`switch`, as the switcher does) and the middle of
  another box's pane takes its place (`replace`, the occupant parked as under a box drop). The
  instance comes from `sessionInstance` (`agentSwitcherCommit.ts`, shared with `planCommit`), which
  dragstart also asks so the zones are gated by the pane in flight; for this payload alone
  `dropTargets` keeps that pane's own middle (`ownMiddle`), where the drop is the `focus` case. The new pane's override is set
  before the repaint (one `/term` attach, straight to the session), and the whole drop runs as
  `jumpToTarget`'s dock step, so the select, the seen hold and the refresh are the row click's own.
  A row with no target, or whose session `/term` would refuse (`isSwitchableSession`), starts no
  drag. Tests: `test/sessionDrag.test.js`, `test/e2e/sessionDrag.spec.ts`.
- **Layouts** — saved stage layouts; the routes are in `server-routes.md` and the store in
  `boxes-ssh-tmux.md` (both "Layouts"). `layouts.ts` is the fetch layer over `http.ts` (so a 401
  reaches the seam: `test/webHttp.test.js` reads `layoutsApi.list()` beside the other layers) and the
  types the routes answer with: `Layout` (`createdAt`/`updatedAt` are ISO strings), `LayoutPane`
  (`window` is `null` when the box could not be read at save; `splits` is `null` then too, and also
  when the window was read but its stored arrangement was unusable, in which case `window` is set;
  `splits.shape` is the parsed arrangement, never tmux's string), `LayoutDraft` (what a save sends:
  the tree of slot keys, the focused slot and each slot's `{ box, session }`, never a window or a
  split), `LayoutSaved`
  (`unread` lists the slots whose box was not read) and `layoutsApi` (`list`, `save`, `update`,
  `remove`, `create(id, slot, what)`, with the id and slot through `encodeURIComponent`). Names, sessions
  and window names in a layout were written by a box or another browser: `textContent` only. Pinned by
  `test/layoutsApi.test.js`. `layoutsView.ts` is the pure half (no DOM, no fetch, no clock;
  `test/layoutsView.test.js`): `SLOTS` (`p1`..`p4`); `draftOfStage` (slots in reading order, `null` for
  an empty stage or more panes than slots, the Host Shell always on `local`, the focus on the first slot
  when nothing is focused); `stageMatches` (the manager's ON STAGE test: orientation, nesting, leaf
  order, and each leaf's box and session, the box alone for the Host Shell; dividers and ordinals are
  not compared); `planSelect` (which pane each slot takes, deciding only: nothing here creates,
  resizes, moves or kills a pane). Slots go in reading order and no pane is used twice, in two passes so
  that a pane already on a wanted session is never taken by an earlier slot that would reconnect it:
  pass 1 gives a slot a pane of its box on the wanted session (docked before parked, lowest ordinal
  first), the Host Shell always `__local__#1`; pass 2 gives each slot still without one any other pane
  of its box (same order, `reset: true`, so it reconnects), else a new pane on the lowest ordinal no
  docked, parked or assigned pane of the box holds. A slot whose box is not in `knownBoxes`, or a
  second Host Shell slot, is `dropped` and undocked the way the stage does it (`undockPane`: the split
  closes up and the ratios of what is left keep their proportion); the focus is the focused slot's
  pane, else the first pane left; `release` lists the docked panes the layout does not take, never a
  parked one. `api.ts` carries `TmuxPaneRow` and `Status.panes`, the pane listing a probe read: absent
  when it could not be read, which is not the same as no panes.
  The rest of `layoutsView.ts` judges a saved pane against what its box shows and words the result.
  `liveOfStatus` (a `LiveBox`: the session names and each session's windows with their pane counts,
  counted per session and window id, `null` for a count without `Status.panes` and for a window with
  no pane row; `null`, no answer, for a status that is not reachable, has no session list, or has no
  sessions and no `panes`, which is how `tmuxState` marks a listing it could not read: a box with no
  sessions at all carries `panes: []` and is an empty live box; a session's windows are `[]` while
  fewer are listed than its own `windows` count, because the probe cuts its listing at a row cap) and
  `liveOfLocal` (the Host Shell, from `panePlaces()`: one session, `local`, a window in front when any
  of its panes is visible). `judgePane(saved, live, { configured, local })` answers
  `{ pending, select, notice }`: no answer is `pending`; a session that is not live raises the
  `session` notice, except the Host Shell's, the box's configured session and a duplicate pane's own
  name (`isDuplicateSessionName`), which the terminal creates; no recorded window, or a live session
  with no windows listed (they were not read: a live session always has one), raises nothing; a
  window is found by its number and raises the `window` notice when it is missing; otherwise `select`
  is its id unless it is in front, and the `splits` notice is raised only when the pane recorded
  splits, the live count is known and it is the smaller. A pane with a window and `splits: null`
  has nothing recorded about its splits: no notice, and `previewOf` gives its cell `shape: null`,
  so no split lines are drawn. The words of a notice live only in `noticeChip`, `noticeSentence` and
  `noticeKey` (the key is `null` for a worker's session, `WORKER_SESSION_RE`, a deliberate copy of
  the server's rule that the test compares by source and flags). `cardOf` is the manager's card (`4
  panes · 3 boxes · saved 2 days ago`, `1 box left` or `no box left` when boxes are gone, the gone
  boxes' saved names, `selectable` false only when every box is gone; the Host Shell is never gone;
  a stamp that does not parse leaves the saved part out) and `previewOf` the tree a preview draws (a
  cell's title is the live label, the saved name for a box that is gone, `Host Shell`; its second
  line is `api › 2 logs`, `api › 2`, `api`, or the window alone for the Host Shell; a slot with no
  pane in the layout is a `gone` cell with no words, and `cardOf` leaves it out of its counts).
  `agoText`, `unreadLine`, `droppedLine`, `noBoxLeftLine` (a select, of a layout or of the Previous
  stage, with no box left) and `layoutChangedLine` (a key refused because its layout was rewritten
  since the select) word the rest, and `sameStage` compares two records' trees and panes, keys in
  any order. The Previous stage is the last five: `encodePrevious(payload, before, back)` wraps what
  `serialize` wrote for the stage with the name of the layout that replaced it (`null` for the logo)
  and, as a flag of its own and never a value of `before`, `back: true` when going back to the
  Previous stage replaced it; `decodePrevious(raw, knownBoxes)` reads it back as untrusted text and
  never throws (the whole read is inside one try, and a value longer than `PREVIOUS_STAGE_MAX`, 8192
  characters, is `null` before it is parsed; a four-pane stage is under 2 KB): `null` for nothing
  stored, for anything that is not a v3 stage so wrapped, for more panes than `SLOTS` (counted as
  stored, before the prune), for a Host Shell pane other than `__local__#1`, for a leaf that is not
  a pane id (`${box}#${n}`, each once) and when no box is left (it prunes through `restore`), and it
  keeps a session only for a pane in the tree whose name passes `isSwitchableSession`, as the boot
  restore does, and `before` cut to `LAYOUT_NAME_MAX` (48, the server's name limit, also the name
  fields' `maxlength`), and `back: true` only when the stored value is exactly `true` (otherwise the
  key is absent); `shownSessions(root, picks, ownSessionOf)` gives every pane of a tree the session
  it shows (its pick, else its box's own, `local` for the Host Shell), so a pane with no pick and
  one whose pick is its box's own session compare as one; `sameArrangement` compares two
  arrangements by orientation, nesting, pane ids and each pane's session, never the dividers, and is
  always fed `shownSessions`; `previousMeta(n, before, back)` words the card in one of three ways,
  chosen by the flag and the null, never by comparing a name: `1 pane · before going back` (`back`),
  `2 panes · before Morning` (a layout's name), `2 panes · before the dashboard` (the logo). None
  reads a clock: `nowMs` is passed in. Every string is shown with `textContent`, and a name is returned as
  written. The words and the rules are pinned by `test/layoutsView.test.js`.
  `layoutsModal.ts` is the DOM half, `openLayoutsManager(hooks)`: the manager the sidebar's
  `#layouts` key opens (`openModal` on `document.body`, registered with `modalRegistry.ts`), a save
  row (`.layouts-name` and `.layouts-save-key`, the view's one commit key, disabled while the stage
  or the name is empty; Enter in the field saves), a `role="status"` line for errors and the
  `unreadLine` of a save, and a grid of `.layout-card`s in the server's order, two a row and one
  once the modal is under 560px wide. The first card, when `hooks.previous()` gives one, is
  `.layout-card.previous`, `Previous stage`: read once at open and shown before the list is in (a
  reload of the list never rebuilds it), its cells the box label and the session each pane shows,
  its meta `previousMeta`, a dashed edge, no ✎ or ✕, and one key (`Open previous stage`) that closes
  the window and calls `hooks.onSelectPrevious`, disabled like the others while a select or a write
  is out. A card's `.layout-pick` wraps the name, the chips (`ON STAGE`
  when `hooks.matches`, `N BOX(ES) GONE`), the `previewOf` preview (cells in proportion, a hatched
  cell for a box that is gone, tmux's splits as dashed lines) and the `cardOf` meta; it is disabled,
  with a title saying why, when no box of the layout is left. ✎ turns the card into a form (rename,
  `Replace with current stage`, which redraws the preview from the stage and writes nothing, Cancel,
  Save, which sends only what the form changed: the name only when it differs from the one the form
  started from, since a reload rebuilds an open form from the fresh record); ✕ arms on the first press and deletes on the second
  (`arming.ts`). The list is fetched on open and after every write. A select fetches it again and
  hands the record of that id from the fresh list to `hooks.onSelect`, after the window has closed;
  an id the fresh list lacks, or an edit answered 404, reads `That layout no longer exists.` with the
  fresh list shown. A Save that replaced the stage, a delete, and an edit or a delete answered 404
  call `hooks.onLayoutChanged(id)` (a rename alone does not): the stage ends that layout's notices.
  A Save that renamed alone calls `hooks.onLayoutRenamed(listed, answer)` instead.
  While a select or a write is out the keys that would start another are
  disabled. The window opens in the name field when the stage has panes, else on the first card's
  select key; Escape and ✕ close it and hand the focus back to `#layouts`. The key is hidden at
  phone width. Names, labels, sessions and window names are set with `textContent` only. Pinned by
  `test/e2e/layouts.spec.ts`. In `main.ts`, `applyLayout(layout)` carries a select out: it runs
  `planSelect` (the known boxes include `LOCAL_BOX`), toasts `noBoxLeftLine(name)` and stops when no
  box is left, closes the docked panes that leave the stage with a release (as the agent switcher's
  occupant), closes the terminal of a pane that must change session, sets each pane's session as a
  pane-local override (none for the box's own session or the Host Shell), and repaints once; a
  layout with boxes gone ends with a `droppedLine` toast. It never writes a box or calls a create
  route; beyond what opening a pane sends, its checks (below) read each box and run tmux
  `select-window` on it through the window route, at most one route of a box at a time (a refused
  one is sent again at most every `LAYOUT_RETRY_MS`). `layoutsHooks()` gives the manager the stage
  (`draftOfStage`, `stageMatches` over `paneAgentSession`) and the Previous stage.
  The check of each placed pane puts the window the layout was saved with back in front.
  `layoutChecks` holds one `LayoutCheck` per pane id (`layoutId`, the layout's `name` and `stamp`,
  its `updatedAt` as the select read it, `slot`, the saved pane, its seen
  `hold`, `until`, `busy` while its own window route is out, `retryAt`, and `notice`, what its
  verdict found missing beside the window its route is out for), made by `addLayoutCheck`: by
  `applyLayout` before its repaint, after `clearLayoutChecks()` has ended an earlier select's, and
  by a notice's key (below), each with `seenHold.beginPending(box)`: the repaint reports as seen
  what the series in hand shows in front, which is the window each session had before the select.
  `until` is `HOLD_MAX_MS` after the check was made (for a select's, the stage's cap), every check
  then ends unless its own route is out (its answer ends it), one `setTimeout` per select and per
  key press (`armLayoutCap`, `layoutCapTimers`) runs a pass at that cap, and a settled hold ends at
  most `HOLD_MAX_MS` after its settle.
  A check is judged only on a read of its box that began after the check was made
  and after the box's last layout window route answered, and that applied a status (`layoutUnread`,
  `readForLayout`): a probe asked with `freshProbe.refresh(box, { fresh: true })`, which skips the
  freshness window, never shares a probe that began earlier, and says whether it landed. A probe
  that failed leaves its checks unread; they read again `LAYOUT_RETRY_MS` (5 s) later, until their
  cap. The Host Shell's read is `pollHealth()`, the server's history, which can predate the select
  and always counts as read.
  `layoutRoutesOut` names the boxes a layout window route is out on, whoever sent it and whether
  or not its check is still in the map; such a box is busy for every check of it, and no read of it
  is asked for until the route answers. Every answer, a late one included, takes the box off; then
  the box's remaining checks wait for a read again and one is asked for, except after a 409 of a
  check before its cap. That check (`retryAt`) is neither read for nor sent for by any pass for
  `LAYOUT_RETRY_MS`, and one timer (`retryLayoutRead`) then reads the box for it and the box's
  other checks, so a box under setup is asked at most once every 5 s, whatever starts a pass.
  `runLayoutChecks()` passes run at the cap, when such a read answers, where a status is applied
  (`pollStatusOnce`, the probe's callback, `liveRefresh`) and where a series is applied
  (`pollHealth`, `liveRefresh`), and take the checks in the order they were made. A pass judges a
  pane with `judgePane` against `liveOfStatus(latestStatus[box])` or, for the Host Shell,
  `liveOfLocal(placesOf(LOCAL_BOX))` (every pane, agent or not), and every way out ends the hold
  exactly once: a verdict with no select (its notice, if it has one, goes to `raiseLayoutNotice`),
  a failed route or a 409 at or after the cap cancel it; a select gives the hold its window
  (`setWindow`, always before the route goes out), keeps the verdict's notice on the check, sends
  `POST /api/boxes/:id/window` (the Host Shell's `/api/local-shell/window`) with no pane id, and on
  success settles it, polls (`pollStatusAfter`, whose series the settled hold waits for) and raises
  the notice it kept. The pass itself drops a check whose pane is no longer docked or is on another
  session, whose time is up (also while it waits behind another check's route, for a read or for
  its retry) or whose turn threw. Every dropper goes through `dropLayoutCheck`: that pass, a pick
  in its pane's dropdown (`selectTarget`, `createPaneSession`), a window pick in any pane or a jump
  (`jumpToTarget`: a sidebar row, a board card, the switcher) to its box and session
  (`dropLayoutChecksShowing`), `paneSessionGone`, `repaintStage` finding its pane undocked or
  replaced, the next select, `applyPrevious` and `teardownWorkspace`. A dropped check leaves the
  map and is never judged or sent again, and its pane's notice is cleared; its hold is cancelled,
  unless its own route is out. A sent route cannot be
  recalled and may already have moved the window, so that check is detached (`layoutDetached`):
  its hold stays pending until the route answers, and the answer settles it (success) or cancels
  it, touching no check. So the operator's act wins over every check that has not sent its route;
  over one that has, the window that ends in front is whichever select tmux ran last, and the hold
  lasts until it is covered or until its cap after the answer. A teardown cancels every hold, a
  detached one's too, and an answer after it (`layoutEpoch`) does nothing at all. Pinned by
  `test/e2e/layouts.spec.ts`: the saved window back in front, with only the probe and the window
  select posted; a finished turn in the window left stays `done`, also when the first series after
  the select still shows that window in front; a check waits for its box's fresh read when a stale
  status is applied first, and reads again after the retry wait when that read fails; two panes of
  one box get one select at a time, in reading order, and a failed select of one lets the other go
  on at once; a second select while the first's route is out waits for that route, reads the box
  after it, and ends in its own window with no seen report of the window it leaves; a late answer
  of a dropped check leaves the pane's newer check to bring its window back; a jump while a check
  waits for its read keeps the jump's window in front; a check dropped while its route is out
  keeps its hold until the route answers; two boxes refused with 409 together get at most two
  window selects each in 8 s, and their windows come back once the boxes stop refusing.
  A check that ends with a notice gives its pane that notice; every other end clears it.
  `paneNotices` holds the notice of each docked pane by pane id (the `Notice`, and the layout id,
  slot and saved pane its key creates for), in this window's memory only, so a reload has none.
  `raiseLayoutNotice` sets it, never for a pane no longer docked or showing another session than the
  saved one, except the `session` notice: for a pane that still holds the override of the session
  that is gone it takes the pane to the box's own session, as `paneSessionGone` does, without the
  corner message. `paneSessionGone` with the pane's check still out on that session raises the
  `session` notice (`worker` by `WORKER_SESSION_RE`) in place of its corner message; a pane no layout
  put there keeps the message. `syncPaneNotices()` mounts each entry into its header's `noticeSlot`
  (by `headerFor` and on every change, no repaint needed) and destroys a view whose header or entry
  is gone. A notice is cleared when its pane leaves the stage or shows another session than the one
  it was raised on (the prune in `repaintStage`), when a session or window is picked in that pane's
  dropdown (`selectTarget`, `createPaneSession`), when another layout or the Previous stage is
  selected, by its dismiss, by `teardownWorkspace`, and when the manager replaces the stage of its
  layout or deletes it or finds it gone (the `onLayoutChanged` hook, `endLayoutNotices`, which also
  drops that layout's checks still out; a rename is not reported): a notice holds the pane as its
  select read it while the create reads the stored layout. A notice holds the layout's id, `name`
  and `stamp` from the check that raised it. A rename saved in this tab's manager calls
  `hooks.onLayoutRenamed(before, after)` (`restampLayout`): when `sameStage` finds the answer's
  stage is the one the manager listed, every check and notice of that layout that holds the listed
  record's `updatedAt` takes the answer's stamp and name, so its key keeps working; one that holds
  an older stamp keeps it, and an answer whose stage changed in between ends the layout's notices
  as a replace does. `layoutNotice.ts` is the DOM half (`buildLayoutNotice(notice, { onKey,
  onDismiss, pending })`, a view with `mount(slot)`, `setPending` and `destroy`; `syncPaneNotices`
  mounts it in the header's `noticeSlot`): a chip (`button.pane-notice`, `noticeChip`, which is also
  its `title` and its `aria-label`), alone in a `.pane-notice-box`, that opens a popover
  (`.pane-notice-pop[role="dialog"]`: `noticeSentence`, the key from `noticeKey` and a dismiss),
  every word by `textContent`. Escape closes it only while the focus is
  on the chip or in it (one listener on the notice's own element), and gives the focus back to the
  chip; the popover is focusable but not tabbable (`tabindex="-1"`), so a press on its sentence
  leaves the focus in it; a `pointerdown` outside closes it (capture phase, never stopped); nothing
  moves the focus into it, and it is absolutely placed, so no terminal is covered while it is
  closed or resized ever. The key is disabled until its promise settles and while `noticePressing`
  (in `main.ts`, by entry) holds the notice: a repaint rebuilds every header, and the view it
  builds for a notice whose create is out draws its key disabled until the answer
  (`setPending(false)`). `pressNoticeKey` does nothing for a notice in `noticePressing`, else adds
  it, sends `layoutsApi.create(layoutId, slot, what, stamp)` and nothing else, and takes it out when
  the answer comes: a 409 `nothing to create` counts as done, and so do 409 `window first` and
  `session first` (`JUDGE_AGAIN`: what the key would fix is inside something that went since the
  notice was raised, so the new check raises the notice for what is missing now, with no toast,
  and a session notice's switch is the only one made); a 409 `layout changed` (the layout was
  rewritten since the select read it: a replace in another tab, or a rename that did not go through
  this tab's manager) creates nothing, ends every notice and check of that layout
  (`endLayoutNotices`) and shows `layoutChangedLine(name)` as an error toast, and nothing is
  retried; any other refusal is an error toast and the notice stays. Once
  done, for a notice still the pane's and a pane still docked, the notice is cleared, the pane gets a
  new check (`addLayoutCheck`, then `switchPaneSession` to the saved session for a `session`
  notice, a cap pass and `readForLayout`), and the machinery above reads the box, judges, puts the
  window in front and raises the next notice: a pane missing its session, its window and its splits
  takes three presses. No worker's session gets a key. An answer after a sign-out (`layoutEpoch`)
  does nothing. A notice gives way before
  anything else in its header: its text is cut, down to a marker, and only then does the header's
  own fit (`headerFit.ts`) take parts away. The identity grows first (`flex: 1000000 1 0%`, up
  to `max-content`; a million to the keys' one, so the keys' share before it is whole is under a
  layout unit) and the notice slot (`width: 18px`, growing) takes what is left. The box is a size
  container (`container-type: inline-size`; the popover is outside it, so neither its place nor
  `100cqw` is the box's): the chip sits at its right edge, cut with an ellipsis, and where the box
  is narrower than 66px (about eight letters, `api gone` whole) it is the marker, 18px wide, a
  `::before` "!" in the chip's own paint with its text clipped after it. While the state chip's
  cause, the title, the dot or the state chip is away the slot is held at 18px, so the notice
  stays the marker. The marker's ring is drawn inside it.
  Pinned by `test/e2e/layouts.spec.ts` (the notice tests: each of the three
  keys, a key pressed after the thing came back, a worker's session, the key held while its create
  is out and across a header rebuild, the clears, the manager's replace and delete (and a rename
  that keeps it), dismiss and reload, the popover's Escape from the chip, its key and its sentence,
  never from a terminal or from nothing, and its outside press with the terminal's keys and size
  untouched, a 22-character notice as a marker in panes of about 270px with and without an agent
  chip, 240px with one and 200px without, each held to the fit's rule as measured (`expectFit`:
  nothing clashes, the trigger whole, and nothing given up that the room left would hold), the
  idle chip drawn at 270px and changed in place to blocked and back by the box's own marker, the
  header after the dismiss equal to the plain one through a resize, the phone layout at 390px with
  an idle and a blocked chip, its name, title and popover, and as text in two panes at 1440, three
  presses).
  The Previous stage is what a select or a click on the logo (`#home`) replaced, so a select is
  never a one-way door. `keepPrevious(before, back)` writes it, from the docked panes and their overrides
  (`dockedOverrides`, what `persistStage` writes too), to `sessionStorage` under
  `PREVIOUS_STAGE_KEY` (`tmuxifier.previousStage`): per browser tab, kept across a reload, never
  sent to the server; nothing for an empty stage, and a storage that is full or blocked loses the
  card, never the select. `applyLayout` calls it, with the layout's name, before it changes anything
  and only when the select changes the stage: when the plan's result (`plan.root`, each pane with the
  session the plan gives it) is not `sameArrangement` as the stage, so a select of the layout on the
  stage, or of one whose gone boxes leave just what is there, never overwrites the Previous stage
  there is; the `#home` handler calls it with `null` before it empties the stage. The
  `previous` hook is the decoded value with every pane's session filled in (its override, else the
  box's own) and `back` as a boolean, or `null` when it is `sameArrangement` as the stage, both sides
  with the sessions their panes show. `applyPrevious()` carries the
  card's select out: it keeps the stage it replaces (with `null` and `back`, so that card reads
  `before going back`) when that differs, compared the same way, closes the
  docked panes the kept stage does not have with a release, closes the terminal of a kept pane that
  is on another session, sets the overrides as the boot restore does (none for the Host Shell), and
  repaints once. A kept stage that reads back as nothing (`readPrevious` null: the card was drawn
  from one with a box, so its boxes were removed since) toasts `noBoxLeftLine('Previous stage')`
  and changes nothing, as `applyLayout` does with the layout's name. Like `applyLayout` it never
  writes a box or calls a create route; it raises no notice and starts no check, and it ends every
  check of an earlier select before it changes the stage (`clearLayoutChecks`), so none puts a
  window in front in a pane the kept stage keeps.
- **Phone** — `phoneMode.ts` (`(max-width: 720px)` flag, drawer, `--vvh` = `vv.height * vv.scale`,
  `kb-open`; the drawer closes only on controls in `CLOSES_DRAWER`), `touchKeys.ts` (touch bar,
  `(pointer: coarse)` only, fits a 344px viewport; keys fire on `pointerdown` + `preventDefault`;
  `createStickyCtrl` folds raw ASCII only, never `toUpperCase()`), `composer.ts` (✏️ composer:
  `sendTextOf` collapses newlines, clears only when the send was accepted; mic dictates into it via
  `inject=off`). `repaintStage` toggles `.layout.stage-empty`: on standby the phone bar shows the
  nameplate (`.phone-title`) in place of the pane switcher and the key bar is hidden. The drawer
  does not offer ↻ (kills the session) or ✕ (removes the box) on a phone; Edit is a 40px target.
- **Agent switcher** — `agentSwitcher.ts` (DOM half: overlay, capture-phase document key listeners; the
  overlay never takes focus; its root is a backdrop — a click outside the panel cancels) over pure
  halves `agentSwitcherList.ts` (rows, MRU, highlight), `agentSwitcherChord.ts` (idle/open/drain
  reducer), `agentSwitcherPreview.ts` (250 ms rest, abort, 5 s cache), `agentSwitcherCommit.ts`
  (`planCommit`: focus / switch in place / replace / open; `sessionInstance`: the pane instance
  that shows or will show a session, shared with a session row's drag) and `ansiStrip.ts`. `hotkeys.ts` is the combo model, validation and per-browser store. `termClose.ts`
  mirrors `TERM_RELEASE_CODE`, sent for the pane a jump replaces. Rows, previews and the MRU are per
  agent pane (`rowKey(boxId, pane)`, named as the sidebar names them; old session-keyed MRU entries
  never match; the preview captures that pane through the pane route's `pane`). A commit goes
  through `jumpToTarget` like a sidebar row: the seen hold first, then the `planCommit` dock, the
  window-and-pane select and the refresh (a pane already focused only docks). The MRU
  is fed by `noteFocusedSession` (the focused agent pane of the focused pane's session), called only
  from `repaintStage`, `syncPaneFocus` and `repaintFromSeries`, never while a jump holds the box. Inert in phone mode, under a coarse pointer,
  with a modal open or while Settings records a combo. `settingsHotkeys.ts` is the Hotkeys tab.
- **Voice** — `wavEncode.ts` (16 kHz mono WAV, so no ffmpeg), `voiceRecorder.ts`,
  `voiceWorklet.js` (real asset, keeps CSP `script-src 'self'`), `pcmStream.ts`, `voicePress.ts`
  (press reducer: a `claude` verdict links, else dictates), `voiceLink.ts`, `voiceUi.ts`
  (`evaluateVoice`, the voice hotkey — Ctrl+Shift+Space by default, read through a getter at event time — swallowing the whole chord), `voice.ts`.
- **Live** — `liveLink.ts` (pure: `parseLiveMessage`, `createLiveQueue` — nudged ids folded into
  at most one refresh a second, more than four at once becomes a full poll — and `openLiveLink`,
  whose backoff resets only after 10 s of uptime because the server accepts an upgrade before
  refusing it). `main.ts` `liveRefresh` fetches just the nudged boxes (`api.statusOf`,
  `api.healthSeriesOf`) and waits for fleet-wide reads already in flight (`fleetReads`); a
  reconnect polls everything. `pollEvents` is single-flight.
- **Host sudo approval** — the browser end of passkey-approved `sudo` on the Host Shell
  (`TMUXIFIER_HOST_SUDO_APPROVAL`; routes in `server-routes.md`). `hostSudo.ts` (pure,
  `test/hostSudoWeb.test.js`): `canClaim` (visible **and** focused), `sudoRequestOptions` (exactly
  the request's credential ids, `userVerification: 'required'`, `timeout` = time left, 1 s to 60 s),
  `nextPromptState` over `closed` / `ready` (with a `note`) / `approving` and the events `pending`,
  `approve`, `cancelled`, `failed`, `answered`, `gone`, `deny`; `promptView` and the exact strings
  (heading, caveat, notes, `asked from <tty>` / `an unknown terminal`, `sudo` for an empty command);
  `focusGuardActive` (true only in `ready`; `promptView` carries it as `guardFocus`);
  `mayActivate` with `ARM_MS` (700 ms), the one rule for whether a click counts; `asPending`, which
  refuses a body it does not understand; and `hostSudoApi` over `http.ts`: `claim`/`answer`/`deny`
  resolve `false` on 409, `pending()` rejects with the `HttpError` on 404 and `answer` rejects on
  400, which the caller reads with `statusOf`. `hostSudoPrompt.ts` (the flow over injected deps,
  `now` among them: `createHostSudoPrompt(deps)` gives `{ check(), reset(), close() }` and draws only
  through `deps.mountView`, so the flow is unit-tested against a surface that draws nothing;
  `mountPromptSurface` is the real body-mounted modal and `browserHostSudoDeps()` wires the real
  browser): `main.ts` makes one in `startLive` and closes it in `stopLive`; `check()` runs from
  `startLive`'s `onBox` the moment a `__local__` nudge arrives, ahead of the live queue (the helper
  waits 3 s for a claim, the queue can hold a nudge longer), from `liveRefresh` when it is told to
  refresh everything, and on the window `focus` event. The
  prompt is drawn **only for a request this tab claimed** (visible, focused, claim answered yes);
  the server's claim is not exclusive, so two visible, focused tabs can both show one request and
  the first answer ends it. A different pending id closes the open prompt and goes through the same
  steps. A 404 (the feature is off) stops `check()` until `reset()` or `close()`, so an off feature
  costs one read, not one per focus or nudge. `reset()` forgets the 404 and asks nothing itself:
  `startLive`'s `onReconnect` calls it before `queue.pushAll()`, whose `liveRefresh(null)` then
  asks. A server restart always reconnects the live link and is how the feature is turned on, so
  a tab that was open while it was off picks it up then; a 404 to a read that began before the
  `reset()` does not stop the asking (the next read decides). `check()` is one read at a time, the
  rest folded into one more, and never throws. An open prompt re-checks every 2 s so an ended request closes it; a result that
  arrives for a closed or replaced prompt is dropped, and the answer is posted under the id the
  ceremony was made for.
  **Focus and activation.** The prompt appears while the operator is typing into the terminal, and a
  browser clicks the focused button on Enter (auto-repeat included) and on Space, so focus never goes
  to a button by the prompt's own doing: it is on the panel (`tabindex="-1"`) when the prompt opens,
  on every return to `ready` after a cancelled or failed try, and, while the prompt is `ready`,
  whenever the terminal behind tries to take it (a `focusin` guard). The guard rests in
  `approving`, the whole ceremony: while `navigator.credentials.get` runs and then while the
  answer is posted. A password manager may draw its passkey sheet inside the page, and the guard
  would pull focus away from it; back in `ready` the repaint puts focus on the panel again. So keys
  typed in that time can reach the terminal behind, and through it the waiting `sudo`'s terminal
  as type-ahead, read by whatever reads that terminal next: the command being approved once it
  runs, or `sudo`'s password prompt when the approval does not count. They cannot answer the prompt: both buttons are off in `approving`. A click on the backdrop takes focus off the panel to the page body (the
  backdrop cannot hold it), where a key reaches neither the terminal nor a button. The operator reaches a button with Tab (panel, the command box,
  Deny, Approve; the command box is a Tab stop, `tabindex="0"` with `aria-label="Command"`, always,
  so a long command can be scrolled and read in full before approving and the order never depends on
  the browser or the command's length: Chromium alone would make it a stop only when it overflows)
  or the pointer, with or without WebAuthn. A click on Approve or Deny counts only through
  `mayActivate`: not within `ARM_MS` of the prompt opening or returning to `ready` (a pointer click
  included), and a keyboard click (`event.detail === 0`) only when a non-repeat Enter or Space keydown
  began on that same button. The surface only gathers those facts; the flow decides, with `deps.now`. There is no
  form and no default button; Escape and the backdrop neither close nor answer it (`openModal`'s
  `closeOnEscape` and `closeOnBackdrop` off). Without WebAuthn the prompt still opens so the operator can deny.
  **The ceremony.** `navigator.credentials.get` is called inside the click's own turn (no await
  before it; Safari needs the gesture), with an `AbortSignal` from one `AbortController` per
  ceremony. Wherever the prompt ends (request gone, another request, logout, a 404) the signal is
  aborted, so the system sheet does not outlive its request, and the aborted result is dropped
  silently (never the cancelled note). Its `timeout` is the time left, counted from when this tab
  read the request, so a retry gets less than the first try. `command`, `tty` and notes are
  `textContent` only (the command in `#hsp-command-text`, inside the focusable `#hsp-command`: the
  dialog's description names the span, because a described-by target with an `aria-label` gives the
  label and not its text); the caveat (`--muted`) says they are the asker's own words. Styles are the
  `hsp-*` block beside `.modal-actions` in `style.css`; the command box's focus ring is the global
  `[tabindex]:focus-visible` one. The browser half is pinned by `test/e2e/hostSudo.spec.ts`: the real
  helper, the relay and a virtual authenticator (focus, the Tab order, keys typed at once, a click
  on the backdrop, the `focusin` guard, a phone-sized screen, text from the host shown as text,
  keyboard deny).
- **Agent state** — `agentState.ts` (pure, over the per-pane `agents` map and the `panes` map of
  the panes that run no agent: `AGENT_PRECEDENCE`,
  `latestAgents`, `latestPanes`, `agentRows` (the naming rule, pinned equal to the MCP server's copy by
  `test/agentNaming.test.js`: `<window index>:<window name>`, `.<pane index>` only when the window holds
  more than one pane, `<session> › ` only when the box's panes span sessions, every pane counted,
  agent or not, with a state or not; ordered by
  session, window, pane; a row's `suffix` is its `.<pane index>`, which `dom.ts` `paintAgentName`
  renders in its own span so the window name is what an ellipsis cuts; the Android app's copy and
  the server's event place still count agent entries only, so they can leave out a `.<pane index>`
  or a session the browser shows), `paneRows` (the sidebar's list: every pane under the same
  names, an agent pane with its state when it has one, any other with its `cmd`; `paneRowTag` is
  what a stateless row shows in the chip's place), `worstOf` (display summaries only), `sessionAgents`,
  `visibleDone`, `eventPlace`, `agentChipText`, `agentCounts` (panes), `agentCards`, `fmtAge`, and the strip filter's
  `toggleAgentFilter`, `agentStripStates` (every state keeps its segment at zero, and a poll never changes
  the filter; no strip only when no agent has a state and no filter is engaged), `agentFilterMatches`, `agentFilterEmptyText`;
  every agent surface folds through it). `agentJump.ts` (pure half of a jump to a pane:
  `panePlaces` is every pane of a box by id, agent or not; `jumpTargetOf` takes
  `{ session, windowId, focused }` from the pane's own entry, never from a
  row's text; `needsSelect` (only an already-focused pane skips the select); `sidebarAgents`/
  `sidebarSeries` keep only the Host Shell's `local` session, in `agents` and in `panes`, the basis of the sidebar, the
  standby board and their jumps; `createSeenHold`, fed `panePlaces`, holds a box's
  acknowledgements from before the dock until a series fetched after the select shows the pane
  visible, `HOLD_MAX_MS` at most. A pane-header pick of a window in another session holds the same
  way with a window cover (`beginWindow`: nothing of that session outside the window visible), and
  a refused pick cancels at once. A later jump of a box supersedes its earlier ones: once every
  select settled, the latest begun jump's cover releases them all. A saved layout brought back
  (the layout check, `runLayoutChecks` under Layouts above) holds the box before it knows the
  window in front: `beginPending`, then `setWindow` while unsettled, the last call standing. It
  holds until settled or cancelled (the cap counts from a settle, so its caller must do one of the
  two). Given a window it is covered as a window pick is; settled without one, by the first series
  fetched after its settle, and then it supersedes no earlier jump. Its select is sent when its
  window is learned, not in begin order, so no other entry's cover releases it: it leaves on its
  own cover or its own cap, and an earlier window that
  never comes back waits for the cap, at most `HOLD_MAX_MS` from its settle). In `main.ts` a box's panes are `li.box-agents` child rows
  (one `button.box-agent` per row of `paneRows`, repainted in place, `textContent` only; a
  stateful agent pane carries `data-state` and its chip, every other pane is `.box-agent-plain`
  with a `.box-agent-cmd` tag) after its `li.box`, the
  Host Shell's in `ul.local-agents`; a row or board card calls `jumpToAgent` → `jumpToTarget`
  (first ending the layout checks of the panes on that box and session, a check whose route is
  out keeping its hold until that route answers; then seen hold, dock on the session,
  `POST …/window` with `paneId`, then `pollStatusAfter`, a poll whose series fetch starts after the
  settle; a pane already focused only docks), and
  `reportSeen` posts one `agent-seen` per `visibleDone` pane and marker ts. The attention strip
  counts panes; its segments are independent toggles (a set of states, empty = no filter), and the
  filter keeps a box with any pane in any selected state.
- **Agent messaging** — rendered only when `GET /api/ui-config` says `agentMail: true`
  (`mailEnabledFrom`: anything else is off). `agentMail.ts` (fetch layer; `mailFileHref`, a
  file's download link), `agentMailView.ts`
  (pure: every word the operator reads — pair lines, status line, thread rows; `operatorStatus`
  turns the agents' `queued` into `waiting`; `groupThreads` splits the list by the server's `phase`
  into **In progress** and **Finished**, an empty group left out, and `threadRow` adds a report's
  age from `reportedAt`; the per-list mirror marks; for files `fileRow`,
  `messageFiles` (per file its status, tone and fetch lines: `fetched by <box>/<session> <time>`
  newest first, then `and <n> earlier` past the 20 kept), `fileStatus` (`not fetched` /
  `fetched <time>` / `removed: <reason>`), `fileHref(id)` (the download link only for a file id,
  else null: every download link is built through it), `usageLine` (a file size below 1 GB, GB
  with one decimal from there) and `fmtSize`, pinned equal to the server's; a note entry's row
  names `Tmuxifier` (`NOTE_WHO`) and its body is `noteLine(kind, peer)`, a copy of the server's
  pinned equal per kind, a kind it does not know reading `a status note about <peer>`; the close
  reasons `worker closed` and `worker ended` have their own state words), `agentMailSection.ts`
  (the Edit Box section, edit mode only; `commit(boxId)` runs after the box save, sends nothing
  until the policy has loaded, and only when it changed). The Messages drawer lives in `main.ts`
  (Threads / Files / Refused, a thread view that shows what a message asked its work to run on (`messageRow`'s `ask`, in
  `tmx read`'s words) and lists each message's files with their status,
  SHA-256 and who fetched them when, and whose Back returns to the tab it was opened from, 5 s
  generation-guarded poll that repaints only on change, Stop arm-then-fire), its markup in
  `index.html`, `#messages` in phone mode's `CLOSES_DRAWER`. On a phone the download key keeps a
  40 px hit area around its drawn 26 px, and in a Files row that area ends where the row's
  open-thread button ends.
  Its key is a row of the rail's ledger (`railNav.ts`), which the collapsed rail keeps as its mark.
  Message bodies and file names come from AI agents on other machines (a file's type and digest
  the host derived from its bytes): `textContent` only, all of it. A file is downloaded only
  through a plain `<a download>` to `GET /api/mail/files/:id`, offered only while its bytes are
  held: the page never fetches or renders a file's bytes. Tests: `test/agentMailView.test.js`,
  `test/e2e/agentMail.spec.ts`.
- **Agent workers** — `agentWorkers.ts` (fetch layer; `save` always sends `closeIdleMin`,
  because the PUT replaces the record and an omitted key is stored as off), `agentWorkersView.ts`
  (pure: the server's rules copied and pinned equal by test, `CLOSE_IDLE_MIN`/`MAX`/`DEFAULT` and
  `closeIdleProblem` against `normalizeWorkers` included, every message the Edit Box section shows,
  `workersChanged` comparing `closeIdleMin` too, `startTargetsOf`), `agentWorkersSection.ts` (the
  Edit Box section, edit mode only, same `element`/`commit(boxId)` contract as
  `agentMailSection.ts`; a problem throws `Box saved, but the agent worker settings were not: …`;
  the idle-close tick and minutes field are shown only while messaging is on, unticked is `null`
  with the field disabled, a first tick on an empty field offers 30, and with messaging off the
  stored value is carried through a save unchanged; the minutes field has no `min`/`max` and
  `step="any"`, so a bad value never stops the form natively and takes the section's refusal, the
  footer and the Agents tab shown). The pane picker's **Start Claude in <project>** rows are
  `SessionTarget`s of kind `start` (`value` `start:<project>`, `session: ''`: every consumer of a
  pick or a kill must handle that kind itself, and `canKillTarget` gives it no ×). `main.ts`
  appends them in `paneHeaderModelFor` from the projects `refreshWorkerProjects` re-reads each time
  a picker is reached for, and `startWorker` starts the worker and switches the pane through
  `switchPaneSession`. No start rows in phone mode or on the Host Shell. Tests:
  `test/agentWorkersView.test.js`, `test/sessionPicker.test.js`, `test/e2e/agentWorkers.spec.ts`.
  The pane picker's **+ New session…** row is the one `SessionTarget` of kind `create`
  (`createTarget()` in `paneHeader.ts`: `value` `create:`, `session: ''`), under the same rule:
  every consumer of a pick or a kill handles the kind itself. `paneHeaderModel` appends it after
  the session and window rows wherever it offers a picker, so `main.ts`'s start rows follow it;
  `sessionTargets` never emits it.
  The picker renders it only when given `onCreate`, and its pick opens the name field instead of
  selecting. `createPaneSession` in `main.ts` calls `POST /api/boxes/:id/sessions` and only then
  `switchPaneSession`: the terminal never creates a session it does not own, so a switch first
  would close the pane with `4005`. Tests: `test/paneHeader.test.js`,
  `test/sessionPicker.test.js`, `test/e2e/paneSessionCreate.spec.ts`.
  The pane picker's **default star**: `sessionTargets` marks the configured session's row
  `isDefault` (only when given `configured`), and the picker,
  only when given `onMakeDefault`, leads every row `canStarTarget` allows (a session row that is
  not `disabled`) with a star: a `<span>` on the default, which is a statement and not a
  control, a `<button>` on the others. `renderKey` carries `isDefault`, or a moved star would
  stay painted on the old row. `makeDefaultSession` in `main.ts` makes the change and moves no
  pane, in this order: one star per box at a time (`defaultingBoxes`); each instance of the box
  with no override is pinned to the old default and `persistStage()` saves that **before** the
  request, so no reload, logout or repaint while it is out can find a pane without its pin (a
  pin naming the session a pane already shows is right whatever the outcome);
  `closeTabsForBox(keepPane)`, because the server drops the box's terminals on the PATCH and a
  socket it closes is a counted failure with a `[disconnected — retrying…]` line;
  `api.updateBox(boxId, { sessionName })` and nothing else in the body; the answered box into
  `allBoxes` before any repaint (`attachedSession` reads it); then every instance takes
  `overrideAfterDefaultChange(old, new, override)` (`duplicateSession.ts`: a pane on the new
  default drops its override, every other keeps the session it shows). A failed request does
  not prove the change was not applied (a lost answer; a reload aborts the request under the
  page, and that abort once undid the pins on the way out), so the failure path re-reads the
  box: default still the old one, only this call's own pins are undone, and only where they
  still stand; the new one, it is the success path; no answer, nothing is undone. Last, the
  tabs closed once more (a repaint during the wait may have reopened one), `repaintStage()`
  (which persists the overrides with the layout) and `refresh()`.
  The stay is this browser's: a viewer elsewhere with no pick of its own follows the new
  default. Tests: `test/duplicateSession.test.js`, `test/paneHeader.test.js`,
  `test/sessionPicker.test.js`, `test/e2e/paneSessionStar.spec.ts`.
- **GitHub access** — the server half is `github-access.md`. `github.ts` is the fetch layer over
  `http.ts` (`ghApi`; `accounts(true)` asks for `?refresh=1`; `saveBoxRepos` sends ids and levels,
  never a name). `githubView.ts` is the pure half and has the words: `connectReturn` (only a
  `?code&state` whose state begins `tmxgh-` is ours), `orgProblem`, `accountLine`, `statusLine` (`off`
  with a saved list reads `Not renewed yet`), `statusNotes`, `rowNote`, the picker's groups (one whose
  list the server cut at 1000 repos says so and always stays), filter and empty text, `reposChanged`.
  `settingsGithub.ts` is the Settings tab: account rows with an
  arm-then-fire Disconnect, the connect form, the paste form (the key leaves the textarea after every
  attempt), Refresh; only the account list is redrawn, so arming never wipes what is typed. Connect
  posts the manifest as a real form to `https://github.com`, which is why the CSP's `form-action` names
  it. `main.ts`'s `returnFromGithub` takes the return at boot: the address is made bare before the code
  is sent, and the tab opens with the outcome (`setGithubNotice`); a return that meets the login page is
  dropped, because the state belongs to the session that began it. `githubReposSection.ts` is Edit Box's
  Repos section, edit mode only, with the `element`/`changed()`/`commit(boxId)` contract of
  `agentWorkersSection.ts`: nothing is sent until list and accounts have loaded, nor when nothing
  changed, and a refusal reads `Box saved, but the repo settings were not: …`. Names from GitHub, its
  error words and box names: `textContent` only. Tests: `test/githubView.test.js`,
  `test/e2e/settingsGithub.spec.ts`, `test/e2e/boxRepos.spec.ts`.
- **Dashboard** — `dashboard.ts` (standby dashboard when no pane is docked; polls only while
  mounted; AGENTS board `dash-board`, columns in precedence order, one card per agent pane named by
  its row name, a click jumps to that pane (`onOpenAgent`); fleet cards are a spec sheet with one
  worst-state agent chip per box, not live gauges), `truenasCard.ts`, `unifiCard.ts`,
  `immichCard.ts`, `serviceIcon.ts` (always `<img>`, hides on error), `sparkline.ts`,
  `sidebarSpark.ts` (the Appearance flag + tint-class helper: off empties each row's graph and drops the
  `spark-*` tint; `main.ts` seeds it in `loadUiSettings` before the first render), `healthEvents.ts`
  (an agent event names its place with `eventPlace`; `notificationTag` is `kind:box:pane`, so two
  agents on one box keep separate browser notifications), `notifyPrefs.ts`.
- **Themes** — `themes.ts` (pure catalog; `DEFAULT_THEME_ID` = `vercel`, `ROOT_THEME_ID` =
  `instrument` which wears no `data-theme`; `normalizeThemeId`), `theme.ts` (`applyTheme`,
  `resolveScreenOptions`, CSS imports), `public/theme-boot.js` (pre-paint stamp from the
  localStorage mirror), `clawd.ts` (working-chip indicator variants; motion is pure CSS
  `.clawd-v-*`; `off` still returns an element). Adding a theme = `themes/<id>.css` (all rules
  `[data-theme]`-scoped) + a `themes.ts` entry + its import in `theme.ts`; pinned by
  `test/styleTokens.test.js` and `test/themes.test.js`. Every theme's `--muted` and `--dim` must
  read 4.5:1 on `--panel` and `--panel-2` (`test/themeContrast.test.js`); subordinate text steps
  down to `--dim`, never to a fraction of a token by `opacity`. Accent or red text on a wash of
  its own colour (state chips, running and error badges, armed keys) takes `--accent-ink` /
  `--crit-ink`, never the base token: the same test scans every rule that pairs a token `color`
  with a token wash and holds it to 4.5:1 on `--bg`, `--panel` and `--panel-2` in every theme,
  and a theme that sets `--crit` must set `--crit-ink`. PUA icon glyphs pin the Meslo
  stack literally (`.box-meta .nf`, `.event-icon`).
- **Light mode** — a second axis over every theme: `<html data-mode="light">` or nothing (dark, also
  for unset and unknown). `themes.ts` has the pure half (`normalizeMode`, `otherMode`,
  `modeToggleLabel`), `theme.ts` `applyMode`/`currentMode` (mirror `tmuxifier.mode`, stamped by
  `theme-boot.js`), `main.ts` the `#mode-toggle` key: a child of `.brand` itself, not of
  `.brand-actions`, so the collapsed rail keeps it under the logo. It saves `mode` through
  `PATCH /api/ui-settings`, one save at a time. Each theme holds two token blocks. The light one
  (`:root[data-theme="<id>"][data-mode="light"]`; Instrument's is in the `style.css` fence)
  must repaint every color the dark one sets, `--term-sel` aside. Open terminals follow: a mode
  change notifies `onThemeChange` like a theme change, and `resolveScreenOptions` gives xterm the
  screen tokens plus, in light mode, `LIGHT_ANSI` and `LIGHT_MIN_CONTRAST` (`themes.ts`; xterm's
  `minimumContrastRatio`, 1 in dark). `fixContrastFloor` in `terminal.ts` wraps the private xterm
  method that applies it: near-white text becomes the theme's ink rather than a gray, and runs that
  start with a line-drawing glyph and reversed text are handled. Check it on an xterm upgrade. `terminal.ts` also reports the mode (`CSI ? 997 ; 1|2 n`) on
  each change and on subscribing, only to a tmux that set DEC mode 2031 (3.6 and newer): an older
  one would take it as typed text. Outside the fence a black shadow is
  `rgba(0, 0, 0, calc(A * var(--shade)))`, a hover or card fill `rgba(var(--wash), A)`, a key's
  lower edge `--key-foot`, and a lamp, beacon or chip tint `--lamp-*`; `--accent`, `--ok`, `--warn`,
  `--crit`, `--auth` and `--commit` are safe as text in light mode. All of it is pinned by
  `test/themeContrast.test.js`; the browser half is `test/e2e/lightMode.spec.ts`.
- **Fleet** — `fleetSelection.ts`, `fleetHistory.ts`, `fleetEditor.ts` (CodeMirror), `fleetPoll.ts`
  (generation-guarded), `fleetJobs.ts` (drawer view-model), `fleetScripts.ts`/`fleetScriptRail.ts`
  (a run carries `scriptName` only while the buffer equals the saved body).
- **Box modal** — the Add/Edit Box modal in `main.ts` is tabs under one Save (four in Edit, two
  in Add), over the pure `boxModalView.ts`: **Box** (connection fields, Proxmox association, and in
  Add only a plain session name field), **Setup** (the shared setup form), **Agents** (messaging and
  workers; Edit only) and **Repos** (GitHub repo access; Edit only). Panels are built once
  and hidden, never re-rendered, so every tab keeps its state. A tab is marked while it holds
  something Save will act on (`setupSelectionCount`, the sections' `changed()`, agents and repos
  each on its own tab); a refusal brings
  its own tab back (`refuse` for the Box fields, `committing` for a section's commit). Edit-save
  always runs setup, which the Setup tab's first line says. The panel hangs from its top edge
  (`align-self: flex-start`) because the tabs differ in height. e2e: `test/e2e/boxModalTabs.spec.ts`;
  specs that reach a setup option or an agent section click its tab first. Sessions are the pane
  header's business: Edit has no session control and its PATCH carries no `sessionName`, so a save
  can never move the default. Add's name is refused when `sessionNameProblem` refuses it and left
  out of the request when empty (`test/e2e/boxModalSession.spec.ts`).
- **Setup & Proxmox** — `setupOptions.ts` (shared setup form; post-setup script is an id lookup;
  sections are borderless `fieldset.setup-section` with a floated legend, the hub's seam-and-eyebrow
  dialect), `provisionTools.ts` (the Tools checklist in two groups, `TOOL_GROUPS`, each a contiguous
  run of `TOOL_IDS`; a tool's note is shown only while it is ticked), `presetSummary.ts`, `setupStatus.ts`, `setupPoller.ts`,
  `interactiveLauncher.ts` (at most one interactive finish), `proxmox.ts`/`proxmoxUi.ts` (hub:
  Guests, Presets, Provision, Activity; `PvePreset` is a union on `kind`, which
  `presetSummary.ts` and the form switch on), `proxmoxPresets.ts` (DOM: master list tagged CT/VM,
  Type radios for a new preset, a saved preset's kind fixed) over `proxmoxPresetView.ts` (pure: the
  VM form's migration notes, four of which refuse Save, and `vmSaveBlocked`, which also holds
  Save until a template is chosen and its facts are in; the Template VM rows, where a saved template
  the cluster no longer lists by vmid **and** name stays selected as `(saved)`; the VM spec.
  **Add to HA** is one checkbox on the VM form, off for a new preset and for one saved before the
  field: ticked over a disk known to be on node-local storage it is the fourth refusing note, a
  form check only; the spec sends the checkbox as it stands, never the edited preset's value;
  `presetSummary.ts` ends an HA preset's line with `HA`. `provisionStatusLine` is the Provision
  tab's job line and `haFailedSuffix` what a job whose VM was not added to HA says after it; the
  setup job's line, which replaces the job's, carries the same suffix on),
  `proxmoxGuests.ts` (no lifecycle actions for `mismatch`/`unknown`/templates; readdress for any
  running/stopped guest, container or VM),
  `proxmoxReaddress.ts` (the Re-address dialog, one for both kinds. Pure half: `readdressNoun`,
  `readdressWarning(kind, state)` — a running VM is told Proxmox restarts it, its tmux sessions and
  agents end and it comes back with new SSH host keys; a running container is re-plugged live; a
  stopped guest takes the change at its next start — and `readdressSubmitLabel`, which reads
  `Restart and re-address` for a running VM only. The request carries `expectState`, the state those
  words were chosen from, so a guest that changed state under an open dialog is a 409 shown in the
  dialog, never handled under the wrong words. A refused read of the guest's network, such as a VM
  with no cloud-init drive, replaces the dialog's "Now" line with the error and leaves the VLAN
  select on `Unavailable`, so the submit button stays disabled; unit tests
  `test/proxmoxReaddress.test.js`), `proxmoxActivity.ts` (a provision row whose VM was not added
  to HA says so in its subtitle), `lifecyclePoll.ts`,
  `proxmoxAssociation.ts` (Edit Box's Proxmox section. The box's stored link is only where it
  starts: a linked box's summary reads `GET /api/boxes/:id/proxmox` when it is built and every 10 s
  while the summary is what the section shows, so a migrated guest's node appears without a reload,
  and Save compares against the link as it stands. Once the picker is open or Unlink is pressed
  nothing repaints. `destroy()` ends the reads; `guestStopped()` says whether the guest Save would
  leave the box linked to was last read as stopped, which words the Setup tab's first line
  (`setupLeadText`) and keeps the setup panel closed until the server has answered
  (`setupSkippedText` is the notice for its 409); pure half `associationSummary`, e2e
  `test/e2e/boxProxmoxNode.spec.ts` and `test/e2e/setupStoppedGuest.spec.ts`),
  `freshBox.ts` (Edit Box opens from a freshly fetched box — the server moves links on its own).
  e2e: `test/e2e/proxmoxVmPreset.spec.ts` against `test/helpers/fakePve.js` (template VMs, clone,
  config, resize, agent, the token's privileges and HA resources).
- **Settings** — `settingsUi.ts` (tab order = `SECTIONS` key order: Boxes, Services, NetBox,
  GitHub, Proxmox, Passkeys, Devices, Voice, Notifications, Appearance, Hotkeys), one `settings*.ts` per tab,
  `settingsForm.ts`, and fetch layers `netbox.ts`, `devices.ts`, `passkeys.ts` (also
  `evaluateOrigin`, shared by login and Settings). The Passkeys tab ends with a Sessions row,
  "Sign out everywhere" (`signOutEverywhere.ts` holds its words, `renderSignOutEverywhere` in
  `settingsPasskeys.ts` the armed button: two presses, as revoking a device, then `api.logoutAll()`,
  the signed-out flag and a reload; drawn even when the passkey list fails to load; e2e
  `test/e2e/signOutEverywhere.spec.ts`). The Proxmox tab is split like the rest:
  `settingsProxmox.ts` (DOM) over `settingsProxmoxView.ts` (pure, unit-tested: TLS-mode legend, host
  state, key display, every form's validation). Its rules: a form is a real `<form>` behind a key and
  at most one is open (`EditorSlot`); an endpoint edit drops the Inspect result (a fingerprint belongs
  to one address); every host is tested when the tab opens and the failure is written in the row;
  Remove/Clear arm-then-fire; its modifier is `bad`, never `err` (a bare `.err` is the login line's
  centred rule). Styles are the `pvs-*` block, apart from the hub's `.pve-*`. e2e:
  `test/e2e/settingsProxmox.spec.ts` against `test/helpers/fakePve.js`. The GitHub tab is under
  GitHub access above.
