# Pane Session Dropdown: Create Row and Default Star Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** From a pane's session dropdown, create a tmux session on the box and star a session as the box's default, without opening Edit Box.

**Architecture:** Web client only. The dropdown's shared row model (`SessionTarget`) gains a `create` row kind and an `isDefault` flag; `sessionPicker.ts` renders the in-place name field and the stars and reports both through new dependencies; `main.ts` calls the two existing routes (`POST /api/boxes/:id/sessions`, `PATCH /api/boxes/:id`). A star keeps panes where they are by pinning each pane of the box to the session it shows before the default changes.

**Tech Stack:** TypeScript, xterm.js, Vite; vitest (`environment: 'node'`, no DOM) for the pure halves, Playwright against the isolated sshd-backed box for the DOM.

**Spec:** `docs/superpowers/specs/2026-12-08-pane-session-create-and-default-star-design.md`

## Global Constraints

- No file under `src/server/` changes. Both routes exist: `api.createSession(boxId, name)` and `api.updateBox(boxId, patch)` in `src/web/api.ts`.
- Session name rule: `SESSION_NAME_RE` (`/^[A-Za-z0-9_-]{1,64}$/`, `src/web/paneHeader.ts`). Refusal text, verbatim: `session names: 1-64 letters, digits, _ or -`.
- The star's PATCH body is `{ sessionName }` and nothing else.
- Edit Box's picker is unchanged: its own `__custom__` row and field stay, and it shows no stars and no `create` row. It calls `sessionTargets` with no `configured` argument and passes neither new dependency.
- No create row and no stars in phone mode or on the Host Shell: both follow from `model.targets` being `null` there. Do not add a second gate.
- Session names come from the box: `textContent` only, never `innerHTML`.
- Every consumer of a picked or killed `SessionTarget` handles the new `create` kind itself (grep `SessionTarget` and `kind === 'start'` in `src/web/`).
- Read `DESIGN.md` before touching `src/web/style.css`. The picker's glyphs are text (`×` today); the stars are `★` and `☆`.
- TDD: failing test first. Tests use real code, no mocks. Placeholders only in tests and docs (`example.com`, RFC1918 addresses).
- `npm run build` is safe in this worktree and required before `npm run test:e2e` (a worktree has no `dist/`). Never build in the main checkout.
- Conventional-commit messages.

## Review Focus

1. Arrow, Home and End keys pressed in the name field must move the caret, not row focus: the popup's own `keydown` handler claims those keys today.
2. Enter pressed twice while a create is in flight must send one request.
3. A star whose PATCH fails must leave the old star filled, every pane on the session it showed, and no pin left behind.
4. A second star clicked while the first PATCH is in flight must be ignored, not raced.
5. A typed name with surrounding spaces is trimmed before it is judged and sent; an empty name is refused, not sent as `web`.

Each has a test in the task that owns the code (Task 1 steps 1 and 5; Task 2 step 5).

---

### Task 1: The `New session…` row

**Files:**
- Modify: `src/web/paneHeader.ts` (`SessionTarget`, `paneHeaderModel`, `PaneHeaderActions`, `buildPaneHeader`)
- Modify: `src/web/sessionPicker.ts` (pure helpers, `SessionPickerDeps`, the row's DOM)
- Modify: `src/web/main.ts` (`paneHooks`, `selectTarget`, `killTarget`, new `createPaneSession`)
- Modify: `src/web/style.css` (near line 1425, the `.session-picker-*` rules)
- Test: `test/paneHeader.test.js`, `test/sessionPicker.test.js`
- Create: `test/e2e/paneSessionCreate.spec.ts`
- Docs: `docs/terminal.md` (the dropdown section, beside "Starting Claude"), `docs/architecture/web-client.md` (the `sessionPicker.ts` and start-row entries)

**Interfaces:**
- Produces, in `paneHeader.ts`:
  - `SessionTarget.kind: 'session' | 'window' | 'start' | 'create'`
  - `export const CREATE_VALUE = 'create:'`
  - `export const CREATE_LABEL = '+ New session…'`
  - `export function createTarget(): SessionTarget` → `{ kind: 'create', value: CREATE_VALUE, label: CREATE_LABEL, session: '' }`
  - `PaneHeaderActions.onCreateSession?: (name: string) => Promise<void>`
- Produces, in `sessionPicker.ts`:
  - `export function sessionNameProblem(raw: string): string | null` (the refusal text, or `null` when `raw.trim()` passes the rule)
  - `SessionPickerDeps.onCreate?: (name: string) => Promise<void>` (receives the trimmed name; rejects on failure)
  - DOM classes the tests rely on: `.session-picker-row.create`, `.session-picker-create-input`, `.session-picker-create-hint`

- [ ] **Step 1: Write the failing unit tests**

In `test/paneHeader.test.js`. `terminalInput` and `statusWith` below stand for the file's own way of building a model input for a real box's terminal pane and a status with the named live sessions: use its helpers, or add these two if it has none.

```js
test('a terminal pane of a real box ends its rows with the create row', () => {
  const m = paneHeaderModel({ ...terminalInput, sessionName: 'web', configuredSession: 'web' });
  expect(m.targets.options.at(-1)).toEqual({ kind: 'create', value: 'create:', label: '+ New session…', session: '' });
  expect(m.targets.value).not.toBe('create:');
});

test('no picker, no create row: phone mode, the Host Shell, a non-terminal pane', () => {
  for (const over of [{ phone: true }, { local: true }, { state: 'stopped' }]) {
    expect(paneHeaderModel({ ...terminalInput, ...over }).targets).toBeNull();
  }
});

test('sessionTargets itself never emits a create row (Edit Box reads it directly)', () => {
  expect(sessionTargets(statusWith(['web', 'api']), 'web').some((t) => t.kind === 'create')).toBe(false);
});
```

In `test/sessionPicker.test.js`:

```js
const create = createTarget();

test('the create row has no kill and is never a window', () => {
  expect(canKillTarget(create)).toBe(false);
  expect(isSoleWindow([s('web'), w('web', '@1', '1: zsh'), create], create)).toBe(false);
  expect(isSoleWindow([s('web'), w('web', '@1', '1: zsh'), create], w('web', '@1', '1: zsh'))).toBe(true);
});

test('a session name is judged trimmed; empty and out-of-rule names are refused', () => {
  const refusal = 'session names: 1-64 letters, digits, _ or -';
  expect(sessionNameProblem('  api  ')).toBeNull();
  expect(sessionNameProblem('a_b-9')).toBeNull();
  expect(sessionNameProblem('')).toBe(refusal);
  expect(sessionNameProblem('   ')).toBe(refusal);
  expect(sessionNameProblem('my session')).toBe(refusal);
  expect(sessionNameProblem('a'.repeat(65))).toBe(refusal);
});
```

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run test/paneHeader.test.js test/sessionPicker.test.js`
Expected: FAIL (`createTarget` / `sessionNameProblem` are not exported; the last option is not the create row).

- [ ] **Step 3: Implement the pure half**

- `paneHeader.ts`: widen `kind`, add `CREATE_VALUE`, `CREATE_LABEL`, `createTarget()`; in `paneHeaderModel` append `createTarget()` to `targets.options` where `targets` is built (the `sessionTargetList(...)` result keeps its `value`). Extend the `SessionTarget` comment: a `create` row names no session, as a `start` row does not.
- `sessionPicker.ts`: `canKillTarget` returns false for `create` as well as `start`; add `sessionNameProblem` using `isSwitchableSession(raw.trim())`.

- [ ] **Step 4: Run the unit tests and the typecheck**

Run: `npx vitest run test/paneHeader.test.js test/sessionPicker.test.js test/agentWorkersView.test.js && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Write the failing browser spec**

Create `test/e2e/paneSessionCreate.spec.ts`. Copy `login` and the dock-and-wait-for-prompt opening from `test/e2e/sessionDropdown.spec.ts`. Read the box id and its configured session from `page.request.get('/api/boxes')` (the `localhost` box). Every test ends, in `finally`, by killing the sessions it created through `page.request.post('/api/boxes/<id>/kill', { data: { session } })`. Session names used: `e2ecreate`, `e2ekeys`.

```ts
test('the create row makes a session and points this pane at it', ...)
// open the picker; the row `.session-picker-row.create` is after every session/window row
// click its pick button → `.session-picker-create-input` is visible and focused, popup still open
// type 'e2ecreate', Enter
// expect: the popup closes; `.session-picker-row.current` has data-key 's:e2ecreate' or starting 'w:e2ecreate:'
//         after reopening; the pane's terminal shows a prompt
// expect: GET /api/boxes still reports the original sessionName for the box (default unchanged)

test('an out-of-rule name is refused in the row and nothing is sent', ...)
// type 'bad name', Enter → `.session-picker-create-hint` has text 'session names: 1-64 letters, digits, _ or -',
// the input still holds 'bad name', the popup is open, and no POST to /sessions was made
// (collect page.on('request') matches for /\/api\/boxes\/[^/]+\/sessions$/)

test('caret keys in the name field move the caret, not the row focus', ...)   // Review Focus 1
// type 'ab', press ArrowLeft, type 'c' → input value is 'acb'; press Home, type 'x' → 'xacb';
// the input is still document.activeElement

test('Escape puts the row back and leaves the popup open', ...)
// Escape in the field → input gone, `.session-picker-row.create .session-picker-pick` back, popup open

test('a status poll while typing does not eat the field', ...)
// open the field, type 'e2e'; change the box's session list behind the popup:
// page.request.post('/api/boxes/<id>/sessions', { data: { name: 'e2ekeys' } }), then
// page.request.post('/api/boxes/<id>/probe'), then wait for the client's next GET /api/status to answer
// (page.waitForResponse; 'a poll landing while a row is armed' in sessionDropdown.spec.ts does the same)
// expect: the input still exists, still holds 'e2e', is still focused, and no 'e2ekeys' row is shown yet
// then Escape → the row list now contains 'e2ekeys' (the held refresh was applied)

test('Enter twice sends one create', ...)                                   // Review Focus 2
// page.route the /sessions POST to hold its answer ~500 ms then continue; type 'e2ecreate', Enter, Enter
// expect exactly one matching request; while it is held the input is disabled and the hint reads 'creating e2ecreate…'

test('a refused create is shown and the pane stays where it was', ...)
// page.route the /sessions POST to fulfill 409 { error: 'box setup is still running' }
// expect a toast with that text; the field is enabled again and holds the name; the current row is unchanged
```

- [ ] **Step 6: Build and run the spec to see it fail**

Run: `npm run build && npx playwright test test/e2e/paneSessionCreate.spec.ts`
Expected: FAIL at the first step that looks for `.session-picker-row.create` behaviour (the row renders as an ordinary pick).

- [ ] **Step 7: Implement the row's DOM in `sessionPicker.ts`**

- Add `onCreate` to `SessionPickerDeps`. A `create` row is rendered only when `deps.onCreate` is given; without it the row is skipped.
- The row's `li` has class `session-picker-row create`. Idle, it holds one `.session-picker-pick` button (label from the target) whose click opens the field **without** calling `closePop()` or `deps.onSelect`.
- Open, the `li` holds `<input class="session-picker-create-input" type="text" placeholder="new session name" aria-label="New tmux session name" autocomplete="off" spellcheck="false" maxlength="64">` and `<span class="session-picker-create-hint" aria-live="polite">`. The input takes focus.
- While the field is open, `update()` holds the incoming list in `pendingList` exactly as it does while a row is armed, and applies it when the field closes. `closePop()` closes the field.
- The input's `keydown` stops propagation of every key (so the popup's handler never sees the caret keys) and itself handles: `Escape` → close the field, focus the row's pick button, popup stays open; `Enter` → if busy, nothing; else `const problem = sessionNameProblem(value)`: a problem goes in the hint (class `err`) and the field keeps its text; otherwise disable the input, hint `creating <name>…`, `await deps.onCreate(name)`; on success `closePop()`; on rejection re-enable the input, clear the hint, keep the popup open and refocus the input.
- The `focusout` guard already keeps the popup open for focus moves inside `el`; a disabled input drops focus to `null`, which that guard already ignores.

- [ ] **Step 8: Wire it through the header and `main.ts`**

- `buildPaneHeader`: pass `onCreate: actions.onCreateSession` to `buildSessionPicker` when given.
- `main.ts`, new function beside `startWorker`:

```ts
// The create row was submitted: make the session on the box, THEN point this
// pane at it. The order is load-bearing: the terminal attaches to a session it
// does not own by exact target and never creates it, so a switch first would
// close the pane with 4005.
async function createPaneSession(id: string, name: string): Promise<void>
```

  It awaits `api.createSession(boxOfInstance(id), name)`; on failure `showToast(e?.message || 'create failed', 'error')` and rethrows; on success, if `panesOf(stageRoot).includes(id)`, calls `switchPaneSession(id, name)`.
- `paneHooks().headerFor`: add `onCreateSession: (name: string) => createPaneSession(id, name)` inside the existing `model.targets ?` block.
- `selectTarget`: `if (t.kind === 'create') return;` before the `crossing` read. `killTarget`: throw `nothing to kill` for `create`, as for `start`.

- [ ] **Step 9: Style the row**

In `style.css`: the field fills the row; the hint sits under it and is `var(--crit)` with class `err`; one border separates the session rows from the action rows, whichever of `create` or `start` comes first (today's rule is `.session-picker-row:not(.start) + .session-picker-row.start`).

- [ ] **Step 10: Run everything for this task**

Run: `npm test && npm run build && npx playwright test test/e2e/paneSessionCreate.spec.ts test/e2e/sessionDropdown.spec.ts test/e2e/agentWorkers.spec.ts`
Expected: PASS.

- [ ] **Step 11: Update the docs**

`docs/terminal.md`: a **Creating a session** paragraph in the dropdown section (what the row does, the name rule, that the pane switches and the box's default does not change, that an existing name just switches). `docs/architecture/web-client.md`: the `create` kind beside the `start` kind's sentence, `sessionNameProblem`, `onCreate`, the held refresh, and the new spec file in the tests list.

- [ ] **Step 12: Commit**

```bash
git add -A
git commit -m "feat(ui): create a tmux session from the pane's session dropdown"
```

---

### Task 2: The default star

**Files:**
- Modify: `src/web/paneHeader.ts` (`SessionTarget.isDefault`, `sessionTargets`, `PaneHeaderActions`, `buildPaneHeader`)
- Modify: `src/web/sessionPicker.ts` (`canStarTarget`, `renderKey`, `SessionPickerDeps`, the star's DOM)
- Modify: `src/web/duplicateSession.ts` (`overrideAfterDefaultChange`)
- Modify: `src/web/main.ts` (`paneHooks`, new `makeDefaultSession`)
- Modify: `src/web/style.css`
- Test: `test/paneHeader.test.js`, `test/sessionPicker.test.js`, `test/duplicateSession.test.js`
- Create: `test/e2e/paneSessionStar.spec.ts`
- Docs: `docs/terminal.md`, `docs/architecture/web-client.md`, `docs/architecture/server-routes.md`, `CLAUDE.md`, `AGENTS.md`

**Interfaces:**
- Consumes: Task 1's `createTarget()` (a `create` row never carries a star).
- Produces:
  - `SessionTarget.isDefault?: boolean` (`paneHeader.ts`): `true` on the session row whose name is `configured`; the key is absent everywhere else, and absent on every row when `sessionTargets` is called without `configured`.
  - `export function canStarTarget(t: SessionTarget): boolean` (`sessionPicker.ts`): `t.kind === 'session' && !t.disabled`.
  - `SessionPickerDeps.onMakeDefault?: (t: SessionTarget) => void`
  - `PaneHeaderActions.onMakeDefault?: (t: SessionTarget) => void`
  - `export function overrideAfterDefaultChange(oldDefault: string, newDefault: string, override: string | undefined): string | undefined` (`duplicateSession.ts`)
  - DOM: `.session-picker-star` on every starrable row; the default's is a `<span>` with class `on`, the others are `<button>`s.

- [ ] **Step 1: Write the failing unit tests**

`test/duplicateSession.test.js`:

```js
test('a default change leaves every pane on the session it showed', () => {
  // no pick of its own: it showed the old default, so it is pinned there
  expect(overrideAfterDefaultChange('web', 'api', undefined)).toBe('web');
  // it showed the new default: no pin is needed any more
  expect(overrideAfterDefaultChange('web', 'api', 'api')).toBeUndefined();
  // it showed a third session: untouched
  expect(overrideAfterDefaultChange('web', 'api', 'scratch')).toBe('scratch');
  // no change of default: nothing moves
  expect(overrideAfterDefaultChange('web', 'web', undefined)).toBeUndefined();
  expect(overrideAfterDefaultChange('web', 'web', 'api')).toBe('api');
});
```

`test/paneHeader.test.js`:

```js
test('only the configured session row is marked default, and only when configured is given', () => {
  const rows = sessionTargets(statusWith(['api', 'web']), 'api', undefined, 'web');
  expect(rows.filter((t) => t.isDefault).map((t) => t.value)).toEqual(['s:web']);
  expect(sessionTargets(statusWith(['api', 'web']), 'web').some((t) => 'isDefault' in t)).toBe(false);
});

test('a default that is not live is still offered, and marked', () => {
  const rows = sessionTargets(statusWith(['api']), 'api', undefined, 'web');
  expect(rows.find((t) => t.value === 's:web')?.isDefault).toBe(true);
});
```

`test/sessionPicker.test.js`:

```js
test('stars go on switchable session rows only', () => {
  expect(canStarTarget(s('web'))).toBe(true);
  expect(canStarTarget({ ...s('my session'), disabled: true })).toBe(false);
  expect(canStarTarget(w('web', '@1', '1: zsh'))).toBe(false);
  expect(canStarTarget(createTarget())).toBe(false);
  expect(canStarTarget(startTargetsOf([{ name: 'demo' }])[0])).toBe(false);
});

test('the render key changes when the default moves', () => {
  const a = { value: 's:web', options: [{ ...s('web'), isDefault: true }, s('api')] };
  const b = { value: 's:web', options: [s('web'), { ...s('api'), isDefault: true }] };
  expect(renderKey(a, null)).not.toBe(renderKey(b, null));
});
```

(Build the start-row input the way the file's existing start-row tests do.)

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run test/duplicateSession.test.js test/paneHeader.test.js test/sessionPicker.test.js`
Expected: FAIL (`overrideAfterDefaultChange`, `canStarTarget` not exported; no `isDefault`; equal render keys).

- [ ] **Step 3: Implement the pure half**

- `duplicateSession.ts`: `overrideAfterDefaultChange`. The session a pane showed is `override ?? oldDefault`; it keeps showing it, so the answer is `undefined` when that session is `newDefault`, else that session.
- `paneHeader.ts`: `isDefault` on `SessionTarget`; `sessionTargets` adds `isDefault: true` to the session row whose name equals a given `configured`.
- `sessionPicker.ts`: `canStarTarget`; `renderKey` adds `t.isDefault ?? false` to each row's tuple.

- [ ] **Step 4: Run the unit tests and the typecheck**

Run: `npx vitest run test/duplicateSession.test.js test/paneHeader.test.js test/sessionPicker.test.js && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Write the failing browser spec**

Create `test/e2e/paneSessionStar.spec.ts`, with `login` as in Task 1's spec. Read `test/e2e/duplicatePanes.spec.ts` for how a second pane of the same box is docked. Setup for each test: read the box id and its configured session `D` from `GET /api/boxes`; create `e2estar` with `page.request.post('/api/boxes/<id>/sessions', { data: { name: 'e2estar' } })`; dock the box (pane A, on `D`), dock it again (pane B adopts the free live session `e2estar`: assert that before going on). `finally`: `page.request.patch('/api/boxes/<id>', { data: { sessionName: D } })`, then kill `e2estar`.

```ts
test('stars are on session rows only, filled on the default', ...)
// pane A's picker open: `[data-key="s:<D>"] .session-picker-star.on` exists and is not a button;
// `[data-key="s:e2estar"] button.session-picker-star` exists;
// no `.session-picker-star` in any `[data-key^="w:"]`, `.create` or `.start` row
// clicking the filled star sends no PATCH and the popup stays open

test('a star changes the default and moves no pane', ...)
// from pane B's picker click the star on e2estar
// expect one PATCH /api/boxes/<id> whose JSON body is exactly { sessionName: 'e2estar' }
// expect a toast 'e2estar is now the default session'
// expect GET /api/boxes → sessionName 'e2estar'
// expect pane A's `.session-picker-row.current` data-key to be 's:<D>' or start 'w:<D>:', pane B's
//   's:e2estar' or start 'w:e2estar:'; both terminals show a prompt; neither `.xterm-rows`
//   contains 'disconnected'
// reopen a picker: the filled star is on e2estar, D's is a button
// page.reload(), log in again: pane A is still on D, pane B on e2estar

test('a failed star leaves the default, the stars and the panes as they were', ...)  // Review Focus 3
// page.route PATCH /api/boxes/<id> → fulfill 500 { error: 'boom' }
// click the star on e2estar from pane A → toast 'boom'; GET /api/boxes still D;
// both panes on the sessions they showed, both terminals show a prompt;
// no pin was left behind on pane A: page.unroute, change the default to e2estar with
// page.request.patch (not through the star), page.reload(), log in → pane A, which had no pick
// of its own, now shows e2estar

test('a second star while one is in flight is ignored', ...)                 // Review Focus 4
// also create 'e2estar2' through the API (kill it in finally)
// page.route the PATCH to hold ~700 ms then continue; click the star on e2estar, reopen pane A's
// picker and click the star on e2estar2 while the first is held
// expect exactly one PATCH in total, with body { sessionName: 'e2estar' }
```

- [ ] **Step 6: Build and run the spec to see it fail**

Run: `npm run build && npx playwright test test/e2e/paneSessionStar.spec.ts`
Expected: FAIL (no `.session-picker-star`).

- [ ] **Step 7: Implement the star's DOM in `sessionPicker.ts`**

- Add `onMakeDefault` to `SessionPickerDeps`. Stars are rendered only when it is given, and only on rows where `canStarTarget(t)`.
- The star is the row's first child. Default row: `<span class="session-picker-star on" role="img">★</span>` with `aria-label` and `title` `<name> is the default session`. Other rows: `<button type="button" class="session-picker-star" tabindex="-1">☆</button>` with `aria-label` and `title` `make <name> the default session`; its click stops propagation, calls `closePop()`, then `deps.onMakeDefault(t)`. `<name>` is `t.session`.
- `focusedRowButton()` and the restore after `render()` know the star as a third button class, so a poll does not drop focus from it.
- `buildPaneHeader` passes `onMakeDefault: actions.onMakeDefault` when given.

- [ ] **Step 8: Implement `makeDefaultSession` in `main.ts`**

Beside `switchPaneSession`:

```ts
// A star was clicked: make `t.session` the box's default and move nothing.
// Every pane of the box in this browser keeps the session it shows
// (overrideAfterDefaultChange), and this browser closes those panes' terminals
// itself BEFORE the PATCH: the server drops the box's terminals when the
// default changes, and a socket it closes is counted as a failure and prints
// "[disconnected — retrying…]".
async function makeDefaultSession(id: string, t: SessionTarget): Promise<void>
```

Order, which the tests pin:
1. Return unless `t.kind === 'session'`, `isSwitchableSession(t.session)`, the box exists, `t.session` differs from `box.sessionName || 'web'`, and the box id is not in a module-level `Set<string>` of boxes with a star in flight (add it; remove it in `finally`).
2. Remember each `instancesOfBox(boxId)` pane's current `paneSessions` entry; write `overrideAfterDefaultChange(old, t.session, entry)` for each (set, or delete when `undefined`).
3. `closeTabsForBox(boxId, { keepPane: true })`.
4. `await api.updateBox(boxId, { sessionName: t.session })`. On success put the answered box into `allBoxes` **before** any repaint (`attachedSession` reads it) and `showToast(`${t.session} is now the default session`)`. On failure restore the remembered entries exactly and `showToast(e?.message || 'could not change the default session', 'error')`.
5. In both cases `repaintStage()`, then `void refresh()` so the sidebar and every cache that names the box's session follow. Confirm in `repaintStage`/the layout save path that the changed overrides are persisted, as `switchPaneSession`'s are; the reload assertions in the spec pin it.

Wire `onMakeDefault: (t: SessionTarget) => void makeDefaultSession(id, t)` in `paneHooks().headerFor`, inside the `model.targets ?` block.

- [ ] **Step 9: Style the star**

In `style.css`: a fixed-width star column as the row's first cell, so session labels line up; rows without a star (windows, create, start) are padded by the same width. Hollow: `var(--dim)`, hover and `:focus-visible` `var(--accent)`. Filled: `var(--accent)`, default cursor. Check the Vercel and the other theme files under `src/web/themes/` for a rule that would need the same treatment as `.session-picker-kill`.

- [ ] **Step 10: Run everything**

Run: `npm test && npm run build && npx playwright test test/e2e/paneSessionStar.spec.ts test/e2e/paneSessionCreate.spec.ts test/e2e/sessionDropdown.spec.ts test/e2e/duplicatePanes.spec.ts test/e2e/paneSessionFallback.spec.ts test/e2e/agentWorkers.spec.ts`
Expected: PASS. Then the whole suite once: `npm run test:e2e` (the known baseline failure, if it still fails on `main`, is the touch-drag test in `phone.spec`; anything else is this branch's).

- [ ] **Step 11: Update the docs**

- `docs/terminal.md`: a **The default session** paragraph in the dropdown section: what the star means, that nothing on screen moves, that each pane of the box reconnects once, that another browser, another tab or the phone app with no session picked of its own follows the new default, and that a pane left on the old default is then "on another session" for its Reconnect button and for duplicate-pane names. Reword the sentence that calls Edit Box "the one place a session choice is still global".
- `docs/architecture/web-client.md`: `isDefault`, `canStarTarget`, `onMakeDefault`, `overrideAfterDefaultChange`, `makeDefaultSession`'s order, the new spec file.
- `docs/architecture/server-routes.md`: where the tmux group says the default changes "(Edit Box)", name the pane picker's star too. The route itself is unchanged.
- `CLAUDE.md` and `AGENTS.md`, load-bearing rule "Only a browser session changes a box's default session": "(Edit Box)" becomes "(Edit Box, or the pane picker's star)". Nothing else in the rule changes.

- [ ] **Step 12: Commit**

```bash
git add -A
git commit -m "feat(ui): star a session as the box's default from the pane's session dropdown"
```
