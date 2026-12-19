# Layout Manager Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The operator saves the stage (split, boxes, sessions, windows, tmux splits) as a named layout on the server and brings it back with one click; whatever is missing is said on its pane with one key that creates that one thing.

**Architecture:** The server keeps layouts in `data/layouts.json` and reads the tmux facts (window in front, pane count, `window_layout`) from the boxes itself at save. A select runs in the browser: it puts the layout on the stage, re-reads each box and uses the existing window route. Three create actions are layout-scoped routes whose request carries ids only; every value that reaches a shell comes from the server's own record.

**Tech Stack:** Node 22 ESM (plain `.js` server, factories with injected dependencies), Fastify, TypeScript web client bundled by Vite, vitest (`environment: 'node'`, no DOM), Playwright, tmux 3.x on the boxes.

**Spec:** `docs/superpowers/specs/2026-12-18-layout-manager-design.md`. Read it before any task: this plan argues from it and does not repeat its reasons.

## Global Constraints

- **Worktree.** Work in a worktree made with `git worktree add .claude/worktrees/layout-manager -b feat/layout-manager HEAD` (a worktree made by name branches from origin). The spec and this plan are untracked files in the main checkout: Task 1 copies them in. Run `npm ci` in the worktree for its own `node_modules`; `git status` must never show `node_modules` before a `git add`. Never run `npm run build` in the main checkout.
- **End-to-end runs.** A worktree has no `dist/`: `npm run build` there first. Port 7438 is shared with other sessions on this machine: before a run, `ss -ltnp | grep 7438` must show nothing. If something is listening and it is not a server this session started, do not stop it: change 7438 to a free port in `playwright.config.ts` and `test/e2e/global-setup.js` for the run, and `git checkout --` both files after.
- **tmux isolation.** No test and no manual check may run a tmux command against the machine's default server. Real-tmux tests use `createWorkerBench` (`test/helpers/workerBench.js`) or `setupLocalBox` (`test/helpers/localBox.js`) only.
- **TDD, real code.** Failing test first. No mocks of the code under test: server modules are factories with injected dependencies; a fake is a recording stand-in for a transport (`execCommand`, `run`), never for the logic.
- **vitest traps.** No DOM in vitest: DOM halves are tested by Playwright. Never put a bare RegExp as a value inside `toMatchObject`; use `expect.stringMatching`.
- **tmux targets are exact:** `=<session>`, `=<session>:<number>` (window creation only), `=<session>:@<id>`. Never a bare name or bare id.
- **Validate, never rewrite.** Session names pass `SESSION_NAME_RE` (`/^[A-Za-z0-9_-]{1,64}$/`), window ids `WINDOW_ID_RE`, slot keys are one of `p1 p2 p3 p4`. A builder validates every argument again and throws.
- **The arrangement string rule** (one validator, three places: parse, store read, before quoting): at most `1024` characters; `^[0-9a-f]{4},[0-9]+x[0-9]+,[0-9]+,[0-9]+[0-9x,{}\[\]]*$`; parses with balanced brackets; cell count equals the pane count; at most `32` panes. The string never appears in an HTTP response.
- **Limits:** 50 layouts; name 1 to 48 characters after trimming, no control characters, unique with case ignored; pending check and seen hold end at `HOLD_MAX_MS` (60 000 ms).
- **Routes are for a browser session only.** Nothing is added to `DEVICE_ALLOWED_ROUTES` (server.js) or to the MCP `ROUTES` (src/mcp/apiClient.js).
- **Web:** every fetch through `http.ts` (`jsonFetch`, `jsonBody`); anything that came from a box or another browser is written with `textContent`; new CSS uses existing theme tokens only (`test/styleTokens.test.js`); text in a preview is at least 11px.
- **Nothing a select does creates, resizes, rearranges or kills anything on a box,** and nothing writes `box.sessionName`.
- **Docs travel with the code.** A task that adds a module, a route or a persisted file adds its entry to the matching file in `docs/architecture/` in the same commit.
- **Public repo.** Tests and docs use placeholders (`web01`, `api`, `192.168.1.10`), never a real host, address or name.
- Conventional commits (`feat(layouts): …`, `test(layouts): …`, `docs(layouts): …`).

## Review Focus

Inputs the spec implies and that are most likely to bite. Each is pinned by a test in the named task.

1. **A create key pressed twice, or after the thing came back by itself.** The second answer is 409 `nothing to create`; the operator sees no error and the pane is judged again. Tasks 6 and 14.
2. **A layout deleted in another browser while this manager is open.** A click on its card finds it gone from a fresh list; the manager says the layout no longer exists and shows the fresh list. Task 11.
3. **A box whose pane listing is incomplete (400 panes or more) or absent.** The pane count is unknown, so no "fewer panes" notice is ever raised from it. Task 9.
4. **Selecting the layout that is already on the stage.** No pane reconnects, no Previous stage card appears, the windows are still put in front. Tasks 8, 11, 12 and 13.
5. **A name that differs from an existing one only by case or surrounding spaces, or that carries a control character or a newline.** Refused with the clash or the characters message, never stored. Task 3.

## File Structure

Server (`src/server/`):

| File | Responsibility |
|---|---|
| `tmuxLayout.js` (new) | The arrangement string rule and its parser into a drawable shape. Pure. |
| `stageTree.js` (new) | The server's copy of the stage split-tree validator, with slot leaves. Pure. |
| `layoutStore.js` (new) | `data/layouts.json`: validation, caps, names, CRUD, `publicLayout`. |
| `layoutRead.js` (new) | Allowlisting parser of the save's read (`__LAY__` rows). Pure. |
| `boxActions.js` (modify) | Three builders: read, window create, splits restore. |
| `status.js` (modify) | Export `cleanWindowName`. |
| `localShellActions.js` (modify) | Host Shell twins: `readLayout`, `newWindow`, `restoreSplits`. |
| `layoutActions.js` (new) | `capture` (read the boxes at save) and `create` (one box-side action). |
| `server.js`, `index.js` (modify) | Five routes; wiring. |

Web (`src/web/`):

| File | Responsibility |
|---|---|
| `layouts.ts` (new) | Types and the fetch layer. |
| `layoutsView.ts` (new) | Pure: draft of the stage, `ON STAGE` comparison, select plan, live read, verdicts, words, card and preview models, Previous stage codec. |
| `agentJump.ts` (modify) | Seen hold: a pending entry that learns its window later. |
| `layoutsModal.ts` (new) | The manager (DOM). |
| `layoutNotice.ts` (new) | The header chip and its popover (DOM). |
| `paneHeader.ts` (modify) | A `noticeSlot` in the header. |
| `main.ts`, `style.css`, `api.ts` (modify) | The key, the select, the checks, Previous stage, notices; styles; `Status.panes`. |

Tests: `test/tmuxLayout.test.js`, `test/stageTree.test.js`, `test/layoutStore.test.js`, `test/layoutBuilders.test.js`, `test/layoutTmux.integration.test.js`, `test/layoutActions.test.js`, `test/layoutRoutes.test.js`, `test/layoutsView.test.js`, `test/e2e/layouts.spec.ts`, plus additions to `test/localShellActions.test.js`, `test/agentJump.test.js`, `test/webHttp.test.js`.

---

### Task 1: The arrangement string rule (`tmuxLayout.js`)

**Files:**
- Create: `src/server/tmuxLayout.js`
- Test: `test/tmuxLayout.test.js`
- Add to the branch: `docs/superpowers/specs/2026-12-18-layout-manager-design.md`, `docs/superpowers/plans/2026-12-19-layout-manager.md`

**Interfaces:**
- Produces:
  - `LAYOUT_MAX_LEN = 1024`, `LAYOUT_MAX_PANES = 32`, `LAYOUT_RE` (the regex in Global Constraints)
  - `parseWindowLayout(layout, panes)` returns a shape or `null`. A shape is `true` (one pane) or `{ dir: 'row' | 'column', sizes: number[], children: shape[] }`.
  - `isWindowLayout(layout, panes)` returns `parseWindowLayout(layout, panes) !== null`.

- [ ] **Step 1: Bring the spec and the plan onto the branch**

Copy both files from the main checkout (`/opt/tmuxifier/docs/superpowers/…`) into the same paths in the worktree.

```bash
git add docs/superpowers/specs/2026-12-18-layout-manager-design.md docs/superpowers/plans/2026-12-19-layout-manager.md
git commit -m "docs(layouts): design and implementation plan"
```

- [ ] **Step 2: Write the failing tests**

```js
import { test, expect } from 'vitest';
import { parseWindowLayout, isWindowLayout, LAYOUT_MAX_LEN, LAYOUT_MAX_PANES } from '../src/server/tmuxLayout.js';

const THREE = '21be,200x50,0,0{100x50,0,0,0,99x50,101,0[99x25,101,0,1,99x24,101,26,2]}';

test('a three-pane arrangement parses into a row holding a column', () => {
  expect(parseWindowLayout(THREE, 3)).toEqual({
    dir: 'row', sizes: [0.5025, 0.4975],
    children: [true, { dir: 'column', sizes: [0.5102, 0.4898], children: [true, true] }],
  });
});
test('one pane is a leaf, and a plain column keeps its proportions', () => {
  expect(parseWindowLayout('ac9d,200x50,0,0,0', 1)).toBe(true);
  expect(parseWindowLayout('a8ad,200x50,0,0[200x12,0,0,0,200x12,0,13,4,200x24,0,26,3]', 3))
    .toEqual({ dir: 'column', sizes: [0.25, 0.25, 0.5], children: [true, true, true] });
});
test('the cell count must equal the pane count, and the count must be a whole number from 1 to 32', () => {
  for (const n of [2, 4, 0, 33, 3.5, '3', null, undefined]) expect(parseWindowLayout(THREE, n)).toBeNull();
  expect(LAYOUT_MAX_PANES).toBe(32);
});
test('anything that is not an arrangement is refused', () => {
  const bad = ['abcd,10x10,0,0;touch /tmp/x', '21be,200x50,0,0{100x50,0,0,0', '21BE,200x50,0,0,0', '200x50,0,0,0',
    "21be,200x50,0,0,0'", THREE + '}', '', 42, null, undefined, 'a'.repeat(LAYOUT_MAX_LEN + 1)];
  for (const s of bad) expect(isWindowLayout(s, 1)).toBe(false);
});
test('the length limit is 1024 characters, whatever the grammar says', () => {
  const padded = (n) => `ac9d,${'0'.repeat(n - 17)}200x50,0,0,0`;   // a valid one-pane string of n characters
  expect(LAYOUT_MAX_LEN).toBe(1024);
  expect(padded(1024)).toHaveLength(1024);
  expect(isWindowLayout(padded(1024), 1)).toBe(true);
  expect(isWindowLayout(padded(1025), 1)).toBe(false);
});
```

- [ ] **Step 3: Run them and see them fail**

Run: `npx vitest run test/tmuxLayout.test.js`
Expected: FAIL, cannot find module `tmuxLayout.js`.

- [ ] **Step 4: Implement `parseWindowLayout` and `isWindowLayout`**

Grammar after the four hex digits and a comma: a cell is `<w>x<h>,<x>,<y>` followed by exactly one of `,<pane id digits>` (a leaf), `{cell,cell…}` (a row: children side by side, sizes by width) or `[cell,cell…]` (a column: sizes by height). A split has at least two children. `sizes` are each child's width or height over their sum, rounded to four decimals. Nothing may follow the root cell. A recursive-descent parser over an index; no `eval`, no regex beyond `LAYOUT_RE` as the first gate.

- [ ] **Step 5: Run them and see them pass**

Run: `npx vitest run test/tmuxLayout.test.js`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/server/tmuxLayout.js test/tmuxLayout.test.js
git commit -m "feat(layouts): the tmux arrangement string rule and its parser"
```

---

### Task 2: The server's stage tree validator (`stageTree.js`)

**Files:**
- Create: `src/server/stageTree.js`
- Test: `test/stageTree.test.js`

**Interfaces:**
- Produces:
  - `LAYOUT_SLOTS = Object.freeze(['p1', 'p2', 'p3', 'p4'])`, `MIN_RATIO = 0.2`
  - `sanitizeStageTree(node, slots = LAYOUT_SLOTS)` returns the normalized tree or `null`. A tree is a slot key or `{ orientation: 'row' | 'column', children: tree[], ratios: number[] }`.
  - `leavesOf(tree)` returns the slot keys in depth-first order.

- [ ] **Step 1: Write the failing tests**

```js
import { test, expect } from 'vitest';
import { sanitizeStageTree, leavesOf, LAYOUT_SLOTS, MIN_RATIO } from '../src/server/stageTree.js';
import { restore, MIN_RATIO as WEB_MIN_RATIO } from '../src/web/stageLayout.ts';

const row = (children, ratios) => ({ orientation: 'row', children, ratios });
const col = (children, ratios) => ({ orientation: 'column', children, ratios });
const web = (root) => restore(JSON.stringify({ v: 3, root, focusedId: null, sessions: {} }), [...LAYOUT_SLOTS]).root;

test('the server normalizes a tree exactly as the web client does', () => {
  const cases = [
    'p1',
    row(['p1', 'p2'], [0.5, 0.5]),
    row(['p1', col(['p2', 'p3'], [0.3, 0.7])], [0.4, 0.6]),
    row(['p1', row(['p2', 'p3'], [0.5, 0.5])], [0.5, 0.5]),   // a same-way child merges into its parent
    row(['p1'], [1]),                                          // one child collapses
    row(['p1', 'p2'], [0.9, 0.1]),                             // a ratio under the floor falls back to even
    row(['p1', 'p2'], 'nope'),
  ];
  for (const c of cases) expect(sanitizeStageTree(c)).toEqual(web(c));
  expect(MIN_RATIO).toBe(WEB_MIN_RATIO);
});
test('only slot keys are leaves, each at most once, and at most four', () => {
  expect(sanitizeStageTree('web01#1')).toBeNull();
  expect(sanitizeStageTree(row(['p1', 'p1'], [0.5, 0.5]))).toBeNull();
  expect(sanitizeStageTree(row(['p1', 'p5'], [0.5, 0.5]))).toBeNull();
});
test('a shape that is not a tree is refused', () => {
  for (const bad of [null, undefined, 42, {}, { orientation: 'diagonal', children: ['p1', 'p2'] }, row([], [])]) {
    expect(sanitizeStageTree(bad)).toBeNull();
  }
});
test('leavesOf walks depth first', () => {
  expect(leavesOf(sanitizeStageTree(row(['p2', col(['p1', 'p3'], [0.5, 0.5])], [0.5, 0.5])))).toEqual(['p2', 'p1', 'p3']);
});
```

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run test/stageTree.test.js`
Expected: FAIL, cannot find module `stageTree.js`.

- [ ] **Step 3: Implement the two functions**

Port `sanitize` and `normalize` from `src/web/stageLayout.ts` (same rules, same rounding to four decimals), adding the slot checks. The header comment names the web file as the twin and this test as the pin, the way `terminalOwnsSession` names `duplicateSession.ts`.

- [ ] **Step 4: Run them and see them pass**

Run: `npx vitest run test/stageTree.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/server/stageTree.js test/stageTree.test.js
git commit -m "feat(layouts): the server's copy of the stage tree validator, pinned to the client's"
```

---

### Task 3: The store (`layoutStore.js`)

**Files:**
- Create: `src/server/layoutStore.js`
- Modify: `docs/architecture/data-files.md` (a row), `docs/architecture/boxes-ssh-tmux.md` (entries for `tmuxLayout.js`, `stageTree.js`, `layoutStore.js`)
- Test: `test/layoutStore.test.js`

**Interfaces:**
- Consumes: `sanitizeStageTree`, `leavesOf` (Task 2); `parseWindowLayout`, `isWindowLayout` (Task 1); `SESSION_NAME_RE` (`sshCommand.js`); `readJson`, `writeJson` (`jsonFile.js`).
- Produces:
  - `MAX_LAYOUTS = 50`, `MAX_LAYOUT_NAME = 48`
  - `normalizeStage({ root, focused, panes })` returns `{ root, focused, panes: { [slot]: { box, session } } }` or throws. `panes` must have exactly the tree's leaves as keys; `box` matches `/^[A-Za-z0-9_-]{1,128}$/`; `session` passes `SESSION_NAME_RE`; a `focused` that is not a leaf becomes the first leaf.
  - `publicLayout(record)` returns the record with each pane's `splits` as `{ panes, shape }` (the parsed shape) or `null`. The `layout` string is never in its result.
  - `createLayoutStore({ dataDir })` returns:
    - `listLayouts()`: records in name order (case ignored, then id).
    - `getLayout(id)`: a record or `null`.
    - `precheck({ name, exceptId, adding })`: resolves the trimmed name (or `undefined` when `name` is `undefined`); throws for a bad or taken name, and for the cap when `adding`.
    - `addLayout({ name, root, focused, panes })`: `panes` are captured panes (below); resolves the record.
    - `updateLayout(id, { name, stage })`: either key may be absent; `stage` is `{ root, focused, panes }` with captured panes.
    - `removeLayout(id)`: an unknown id is a no-op.
  - A record: `{ id: 'ly-<uuid>', name, createdAt, updatedAt, root, focused, panes: { [slot]: { box, boxName, session, window, splits } } }`. `boxName` is a string of at most 80 characters with control characters removed. `window` is `null` or `{ index: integer 0..999999, name: string of at most 64 }`. `splits` is `null`, or `{ panes: integer 1..32, layout }` where `isWindowLayout(layout, panes)`; `splits` is forced to `null` when `window` is `null`.
  - Every throw is `Object.assign(new Error(message), { status })` with exactly these pairs: 400 `layout name is required`; 400 `layout name must be at most 48 characters`; 400 `layout name has characters that cannot be used`; 409 ``a layout named "<name>" already exists``; 409 `at most 50 layouts`; 404 `layout not found`; 400 `invalid layout`.
  - File: `<dataDir>/layouts.json`, `{ version: 1, layouts: [...] }`, written `0o600`. Mutations go through one promise queue, as `fleetScriptsStore.js` does.

- [ ] **Step 1: Write the failing tests**

```js
import { test, expect, beforeEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createLayoutStore, normalizeStage, publicLayout, MAX_LAYOUTS } from '../src/server/layoutStore.js';

const THREE = '21be,200x50,0,0{100x50,0,0,0,99x50,101,0[99x25,101,0,1,99x24,101,26,2]}';
const pane = (over = {}) => ({ box: 'b1', boxName: 'web01', session: 'api', window: { index: 2, name: 'logs' }, splits: { panes: 3, layout: THREE }, ...over });
const one = (name, over = {}) => ({ name, root: 'p1', focused: 'p1', panes: { p1: pane(over) } });
let dir, store;
beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tmuxifier-layouts-')); store = createLayoutStore({ dataDir: dir }); });

test('an absent file reads as an empty list', async () => { expect(await store.listLayouts()).toEqual([]); });

test('a layout round-trips through the file, which is written 0o600', async () => {
  const rec = await store.addLayout(one('Morning'));
  expect(rec.id).toMatch(/^ly-/);
  expect(rec.panes.p1).toEqual(pane());
  expect(await createLayoutStore({ dataDir: dir }).listLayouts()).toEqual([rec]);
  expect((await fs.stat(path.join(dir, 'layouts.json'))).mode & 0o777).toBe(0o600);
});

test('names are trimmed, capped at 48, free of control characters and unique with case ignored', async () => {
  await store.addLayout(one('  Morning '));
  expect((await store.listLayouts())[0].name).toBe('Morning');
  await expect(store.precheck({ name: 'morning', adding: true })).rejects.toMatchObject({ status: 409, message: 'a layout named "morning" already exists' });
  await expect(store.precheck({ name: ' MORNING  ', adding: true })).rejects.toMatchObject({ status: 409 });
  await expect(store.precheck({ name: '   ', adding: true })).rejects.toMatchObject({ status: 400, message: 'layout name is required' });
  await expect(store.precheck({ name: 'a'.repeat(49), adding: true })).rejects.toMatchObject({ status: 400, message: 'layout name must be at most 48 characters' });
  for (const bad of ['two\nlines', 'bell\u0007', 'flip\u202e']) {
    await expect(store.precheck({ name: bad, adding: true })).rejects.toMatchObject({ status: 400, message: 'layout name has characters that cannot be used' });
  }
});

test('a rename may keep its own name, and the cap is 50', async () => {
  const rec = await store.addLayout(one('Morning'));
  expect(await store.precheck({ name: 'MORNING', exceptId: rec.id })).toBe('MORNING');
  for (let i = 1; i < MAX_LAYOUTS; i++) await store.addLayout(one(`L${i}`));
  await expect(store.precheck({ name: 'one more', adding: true })).rejects.toMatchObject({ status: 409, message: 'at most 50 layouts' });
  await expect(store.addLayout(one('one more'))).rejects.toMatchObject({ status: 409 });
});

test('update renames, replaces the stage, or both; an unknown id is 404; remove is silent', async () => {
  const rec = await store.addLayout(one('Morning'));
  const renamed = await store.updateLayout(rec.id, { name: 'Evening' });
  expect(renamed.name).toBe('Evening');
  expect(renamed.panes).toEqual(rec.panes);
  const replaced = await store.updateLayout(rec.id, { stage: { root: 'p1', focused: 'p1', panes: { p1: pane({ session: 'web', window: null }) } } });
  expect(replaced.panes.p1).toMatchObject({ session: 'web', window: null, splits: null });
  await expect(store.updateLayout('ly-nope', { name: 'x' })).rejects.toMatchObject({ status: 404, message: 'layout not found' });
  await store.removeLayout('ly-nope');
  await store.removeLayout(rec.id);
  expect(await store.listLayouts()).toEqual([]);
});

test('the list is in name order with case ignored', async () => {
  for (const n of ['deploy', 'Agents', 'morning']) await store.addLayout(one(n));
  expect((await store.listLayouts()).map((l) => l.name)).toEqual(['Agents', 'deploy', 'morning']);
});

test('a bad arrangement on disk reads as no splits; a record that is not a layout is left out', async () => {
  const rec = await store.addLayout(one('Morning'));
  const file = path.join(dir, 'layouts.json');
  const raw = JSON.parse(await fs.readFile(file, 'utf8'));
  raw.layouts[0].panes.p1.splits.layout = "x';touch /tmp/x;'";
  raw.layouts.push({ id: 'ly-bad', name: 'Bad', root: 'web01#1', focused: 'p1', panes: {} });
  await fs.writeFile(file, JSON.stringify(raw));
  const list = await createLayoutStore({ dataDir: dir }).listLayouts();
  expect(list.map((l) => l.id)).toEqual([rec.id]);
  expect(list[0].panes.p1.splits).toBeNull();
});

test('normalizeStage wants one pane entry per leaf, a safe session and a plain box id', () => {
  const ok = { root: { orientation: 'row', children: ['p1', 'p2'], ratios: [0.5, 0.5] }, focused: 'p9', panes: { p1: { box: 'b1', session: 'api' }, p2: { box: '__local__', session: 'local' } } };
  expect(normalizeStage(ok).focused).toBe('p1');
  for (const bad of [{ ...ok, panes: { p1: ok.panes.p1 } }, { ...ok, panes: { ...ok.panes, p3: ok.panes.p1 } },
    { ...ok, panes: { ...ok.panes, p1: { box: 'b1', session: 'my session' } } }, { ...ok, panes: { ...ok.panes, p1: { box: 'b/1', session: 'api' } } },
    { ...ok, root: 'web01#1' }, null]) {
    expect(() => normalizeStage(bad)).toThrow('invalid layout');
  }
});

test('publicLayout carries the parsed shape and never the string', async () => {
  const pub = publicLayout(await store.addLayout(one('Morning')));
  expect(pub.panes.p1.splits).toEqual({ panes: 3, shape: { dir: 'row', sizes: [0.5025, 0.4975], children: [true, { dir: 'column', sizes: [0.5102, 0.4898], children: [true, true] }] } });
  expect(JSON.stringify(pub)).not.toContain('21be');
});
```

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run test/layoutStore.test.js`
Expected: FAIL, cannot find module `layoutStore.js`.

- [ ] **Step 3: Implement the store**

Follow `src/server/fleetScriptsStore.js` for the file, the queue and the fallback read. One private `cleanRecord(raw)` returns a normalized record or `null` and is used both on write and on every read. The control-character test for names is `/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/`.

- [ ] **Step 4: Run them and see them pass**

Run: `npx vitest run test/layoutStore.test.js`
Expected: PASS.

- [ ] **Step 5: Add the doc entries**

`docs/architecture/data-files.md`, in the table: `| \`layouts.json\` | Saved stage layouts: split, box ids and the names they had, session and window names, tmux arrangement strings | plaintext by design |`. `docs/architecture/boxes-ssh-tmux.md`: a "Layouts" group with one entry each for `tmuxLayout.js`, `stageTree.js` and `layoutStore.js` (what it is, its limits, the test that pins it).

- [ ] **Step 6: Commit**

```bash
git add src/server/layoutStore.js test/layoutStore.test.js docs/architecture/data-files.md docs/architecture/boxes-ssh-tmux.md
git commit -m "feat(layouts): the layout store"
```

---

### Task 4: The box-side scripts and the parser of the read

**Files:**
- Modify: `src/server/boxActions.js` (three builders, beside `buildSelectWindowRemote`), `src/server/status.js` (export `cleanWindowName`), `docs/architecture/boxes-ssh-tmux.md`
- Create: `src/server/layoutRead.js`
- Test: `test/layoutBuilders.test.js`, `test/layoutTmux.integration.test.js`

**Interfaces:**
- Consumes: `isWindowLayout` (Task 1); `tmuxBinPreamble`, `shSingleQuote`, `SESSION_NAME_RE`, `WINDOW_ID_RE` (already in `boxActions.js`).
- Produces, in `boxActions.js`:
  - `LAYOUT_ROW_FMT = '#{session_name}:#{window_index}:#{window_id}:#{window_active}:#{window_panes}:#{window_layout}:#{window_name}'`
  - `LAYOUT_READ_DONE = '__LAY_DONE__'`
  - `buildReadLayoutRemote(sessions)`: `sessions` is an array of 1 to 4 names, each passing `SESSION_NAME_RE`; throws otherwise. Read-only.
  - `buildNewWindowRemote(session, index)`: `index` is an integer 0..999999; throws otherwise.
  - `buildRestoreSplitsRemote(session, windowId, { add, panes, layout })`: `add` an integer 1..31, `panes` an integer 2..32, `isWindowLayout(layout, panes)`; throws otherwise.
- Produces, in `layoutRead.js`:
  - `parseLayoutRows(stdout)` returns `{ done: boolean, rows: [{ session, index, id, active, panes, layout, name }] }`. `layout` is the string, or `null` when it fails the rule. At most 200 rows.
  - `frontWindow(rows, session)` returns `{ window: { index, name }, splits: { panes, layout } | null }` for that session's active row, or `null` when the session has no row.

- [ ] **Step 1: Write the failing unit tests** (`test/layoutBuilders.test.js`)

```js
import { test, expect } from 'vitest';
import { buildReadLayoutRemote, buildNewWindowRemote, buildRestoreSplitsRemote, LAYOUT_READ_DONE } from '../src/server/boxActions.js';
import { parseLayoutRows, frontWindow } from '../src/server/layoutRead.js';

const THREE = '21be,200x50,0,0{100x50,0,0,0,99x50,101,0[99x25,101,0,1,99x24,101,26,2]}';

test('the read lists each named session by exact target and ends with its marker', () => {
  const s = buildReadLayoutRemote(['api', 'web']);
  expect(s).toContain("list-windows -t '=api' -F '__LAY__ ");
  expect(s).toContain("list-windows -t '=web' -F '__LAY__ ");
  expect(s.trimEnd().endsWith(`echo ${LAYOUT_READ_DONE}`)).toBe(true);
  expect(s).not.toMatch(/new-|kill-|split-|select-|send-keys/);
});
test('the creating scripts use exact targets and never swallow a failure', () => {
  expect(buildNewWindowRemote('api', 2)).toContain("new-window -t '=api:2'");
  const r = buildRestoreSplitsRemote('api', '@7', { add: 2, panes: 3, layout: THREE });
  expect(r.match(/split-window -d -t '=api:@7'/g)).toHaveLength(2);
  expect(r.match(/select-layout -t '=api:@7' tiled/g)).toHaveLength(2);
  expect(r.trimEnd().endsWith(`select-layout -t '=api:@7' '${THREE}'`)).toBe(true);
  for (const s of [buildNewWindowRemote('api', 2), r]) expect(s).not.toContain('|| true');
});
test('every builder refuses a bad argument and rewrites nothing', () => {
  for (const bad of ['', 'my session', "web'", 'web:1', 'a'.repeat(65), 42, null, undefined]) {
    expect(() => buildReadLayoutRemote([bad])).toThrow();
    expect(() => buildNewWindowRemote(bad, 1)).toThrow();
    expect(() => buildRestoreSplitsRemote(bad, '@1', { add: 1, panes: 2, layout: THREE })).toThrow();
  }
  expect(() => buildReadLayoutRemote([])).toThrow();
  expect(() => buildReadLayoutRemote(['a', 'b', 'c', 'd', 'e'])).toThrow();
  for (const bad of [-1, 1.5, '2', 1000000, null]) expect(() => buildNewWindowRemote('api', bad)).toThrow();
  for (const bad of ['7', '@1;rm -rf /', "@1'", 42]) expect(() => buildRestoreSplitsRemote('api', bad, { add: 2, panes: 3, layout: THREE })).toThrow();
  for (const o of [{ add: 0, panes: 3, layout: THREE }, { add: 32, panes: 3, layout: THREE }, { add: 2, panes: 4, layout: THREE },
    { add: 2, panes: 3, layout: "x';touch /tmp/x;'" }, {}]) expect(() => buildRestoreSplitsRemote('api', '@7', o)).toThrow();
});
test('the parser allowlists every field, keeps a row whose arrangement fails without it, and reports the marker', () => {
  const out = [
    `__LAY__ api:0:@0:0:1:ac9d,200x50,0,0,0:zsh`,
    `__LAY__ api:2:@4:1:3:${THREE}:logs: tail`,
    `__LAY__ api:3:@5:0:2:not-a-layout:odd`,
    `__LAY__ api:x:@6:0:1:ac9d,200x50,0,0,0:bad index`,
    `__LAY__ my session:1:@7:0:1:ac9d,200x50,0,0,0:bad session`,
    `__LAY__ api:4:7:0:1:ac9d,200x50,0,0,0:bad id`,
    'noise', LAYOUT_READ_DONE,
  ].join('\n');
  const { done, rows } = parseLayoutRows(out);
  expect(done).toBe(true);
  expect(rows.map((r) => r.index)).toEqual([0, 2, 3]);
  expect(rows[1]).toEqual({ session: 'api', index: 2, id: '@4', active: true, panes: 3, layout: THREE, name: 'logs: tail' });
  expect(rows[2].layout).toBeNull();
  expect(frontWindow(rows, 'api')).toEqual({ window: { index: 2, name: 'logs: tail' }, splits: { panes: 3, layout: THREE } });
  expect(frontWindow(rows, 'web')).toBeNull();
  expect(parseLayoutRows('__LAY__ api:0:@0:1:1:ac9d,200x50,0,0,0:zsh').done).toBe(false);
});
```

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run test/layoutBuilders.test.js`
Expected: FAIL, the builders and `layoutRead.js` do not exist.

- [ ] **Step 3: Implement the builders and the parser**

Each script is `[...tmuxBinPreamble(), …].join('\n')`. No shell loop: the restore script writes its lines out, `add` times the pair below, then the saved arrangement.

```sh
"$TMUX_BIN" split-window -d -t '=<session>:@<id>'
"$TMUX_BIN" select-layout -t '=<session>:@<id>' tiled
```

The `tiled` step after each split gives the next split room in a small window. The preamble's `set -eu` is what ends a creating script at its first failure: a split that fails must never reach the last `select-layout`, which tmux accepts with fewer panes than cells (spec, measured fact 4). The read is, per session, `"$TMUX_BIN" list-windows -t '=<session>' -F '__LAY__ <LAYOUT_ROW_FMT>' 2>/dev/null || true` (a session that is not there must not end the script before its marker), then `echo __LAY_DONE__`. The parser splits a row on `:`; fields 0 to 5 are session, index (`/^\d{1,6}$/`), id, active (`0` or `1`), panes (`/^\d{1,4}$/`), arrangement; the name is the rest joined by `:` and passed through `cleanWindowName`.

- [ ] **Step 4: Run them and see them pass**

Run: `npx vitest run test/layoutBuilders.test.js`
Expected: PASS.

- [ ] **Step 5: Write the failing integration test** (`test/layoutTmux.integration.test.js`)

Use `createWorkerBench({ defaultShell: 'bash' })` as `test/paneFocus.integration.test.js` does (`b.tmux(...)` runs tmux on the bench's private server, `b.run('sh', script)` runs a builder's script and returns `{ code, stdout }`, `afterEach` cleans every bench). Fixture: session `api` (`new-session -d -s api -x 200 -y 50 'sleep 600'`), split to three panes; a second session `api2`.

```js
test('the read returns the window in front with its count and arrangement, and only for the session named', () => {
  const { rows, done } = parseLayoutRows(f.b.run('sh', buildReadLayoutRemote(['api'])).stdout);
  expect(done).toBe(true);
  expect(rows.every((r) => r.session === 'api')).toBe(true);
  expect(frontWindow(rows, 'api').splits.panes).toBe(3);
});
test('a session that is not there reads as no rows, with the marker', () => {
  expect(parseLayoutRows(f.b.run('sh', buildReadLayoutRemote(['nope'])).stdout)).toEqual({ done: true, rows: [] });
});
test('a window is created at its number and put in front, refused when the number is taken, and never in a session that only prefixes', () => {
  const api2 = f.out('list-windows', '-t', '=api2', '-F', '#{window_index}');
  expect(f.b.run('sh', buildNewWindowRemote('api', 5)).code).toBe(0);
  expect(f.out('display-message', '-p', '-t', '=api:', '#{window_index}')).toBe('5');
  expect(f.out('list-windows', '-t', '=api2', '-F', '#{window_index}')).toBe(api2);   // api is never api2
  expect(f.b.run('sh', buildNewWindowRemote('api', 5)).code).not.toBe(0);
  const before = f.out('list-windows', '-a', '-F', '#{session_name}:#{window_index}');
  expect(f.b.run('sh', buildNewWindowRemote('ap', 7)).code).not.toBe(0);
  expect(f.out('list-windows', '-a', '-F', '#{session_name}:#{window_index}')).toBe(before);
});
test('splits are restored to the saved count and arrangement after panes are killed', () => {
  const saved = frontWindow(parseLayoutRows(f.b.run('sh', buildReadLayoutRemote(['api'])).stdout).rows, 'api').splits;
  // kill two of the three panes, then restore
  expect(f.b.run('sh', buildRestoreSplitsRemote('api', f.win, { add: 2, panes: 3, layout: saved.layout })).code).toBe(0);
  const now = frontWindow(parseLayoutRows(f.b.run('sh', buildReadLayoutRemote(['api'])).stdout).rows, 'api').splits;
  expect(now.panes).toBe(3);
  expect(parseWindowLayout(now.layout, 3)).toEqual(parseWindowLayout(saved.layout, 3));
});
test('six panes come back in an 80x24 window', () => { /* session `small` -x 80 -y 24, six panes laid out `tiled`; save; kill five; restore add 5; expect code 0 and panes 6 */ });
test('the saved arrangement scales to a window of another size', () => { /* resize-window -x 120 -y 40 first; expect the same dirs and child counts, each size within 0.03 */ });
```

- [ ] **Step 6: Run it, fix what real tmux disagrees with, see it pass**

Run: `npx vitest run test/layoutTmux.integration.test.js`
Expected: PASS. If tmux refuses a form the unit tests pinned, change the builder and its unit test together and say so in the commit body.

- [ ] **Step 7: Doc entries and commit**

`docs/architecture/boxes-ssh-tmux.md`: the three builders under `boxActions.js` (targets, what each refuses, the tmux facts they rest on: spec section "Measured on tmux 3.6") and an entry for `layoutRead.js`.

```bash
git add src/server/boxActions.js src/server/status.js src/server/layoutRead.js test/layoutBuilders.test.js test/layoutTmux.integration.test.js docs/architecture/boxes-ssh-tmux.md
git commit -m "feat(layouts): box-side scripts for the read, a window and the splits"
```

---

### Task 5: The Host Shell's twins

**Files:**
- Modify: `src/server/localShellActions.js`, `docs/architecture/boxes-ssh-tmux.md`
- Test: `test/localShellActions.test.js` (append; use the file's own `recordingActions` helper)

**Interfaces:**
- Consumes: the three builders (Task 4); the factory's `run`, `cwd`, `env`, `localSession`.
- Produces, on the object `createLocalShellActions` returns:
  - `readLayout()` resolves `{ ok: true, stdout }` or `{ ok: false, error }`; timeout 8000.
  - `newWindow({ index })` and `restoreSplits({ windowId, add, panes, layout })` resolve `{ ok: true }` or `{ ok: false, error }`; timeout 15000.
  - `error` is the trimmed stderr or stdout, at most 300 characters, else `failed to read layout`, `failed to create window`, `failed to restore splits`.

- [ ] **Step 1: Write the failing tests**

```js
test('the Host Shell reads, creates a window and restores splits in its own session only', async () => {
  const { actions, calls } = recordingActions();
  expect(await actions.readLayout()).toEqual({ ok: true, stdout: '' });
  expect(await actions.newWindow({ index: 3 })).toEqual({ ok: true });
  expect(await actions.restoreSplits({ windowId: '@2', add: 1, panes: 2, layout: 'b65d,80x24,0,0{40x24,0,0,0,39x24,41,0,1}' })).toEqual({ ok: true });
  expect(calls[0].script).toContain("list-windows -t '=local'");
  expect(calls[1].script).toContain("new-window -t '=local:3'");
  expect(calls[2].script).toContain("split-window -d -t '=local:@2'");
  expect(calls.map((c) => c.opts.timeout)).toEqual([8000, 15000, 15000]);
});
test('a failed script is an error with a bounded message, and a bad argument rejects', async () => {
  const { actions } = recordingActions({ code: 1, stdout: '', stderr: `create window failed: index 3 in use${'x'.repeat(400)}` });
  const r = await actions.newWindow({ index: 3 });
  expect(r.ok).toBe(false);
  expect(r.error.length).toBeLessThanOrEqual(300);
  expect((await recordingActions({ code: 1, stdout: '', stderr: '' }).actions.restoreSplits({ windowId: '@2', add: 1, panes: 2, layout: 'b65d,80x24,0,0{40x24,0,0,0,39x24,41,0,1}' })).error).toBe('failed to restore splits');
  await expect(actions.newWindow({ index: -1 })).rejects.toThrow();
});
```

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run test/localShellActions.test.js`
Expected: FAIL, `actions.readLayout is not a function`.

- [ ] **Step 3: Implement the three methods** beside `selectWindow`, in its style.

- [ ] **Step 4: Run them and see them pass**

Run: `npx vitest run test/localShellActions.test.js`
Expected: PASS.

- [ ] **Step 5: Doc entry and commit**

```bash
git add src/server/localShellActions.js test/localShellActions.test.js docs/architecture/boxes-ssh-tmux.md
git commit -m "feat(layouts): the Host Shell's read, window and splits"
```

---

### Task 6: Capture and create (`layoutActions.js`)

**Files:**
- Create: `src/server/layoutActions.js`
- Modify: `docs/architecture/boxes-ssh-tmux.md`
- Test: `test/layoutActions.test.js`

**Interfaces:**
- Consumes: `buildReadLayoutRemote`, `buildNewWindowRemote`, `buildRestoreSplitsRemote`, `buildEnsureSessionRemote` (`boxActions.js`); `parseLayoutRows`, `frontWindow` (Task 4); `isWorkerSession` (`agentWorkerRules.js`); a layout store (Task 3); `boxStore.getBox(id)`; `boxActions.execCommand(box, script, { timeoutMs })` resolving `{ code, stdout, stderr }`; the Host Shell twins (Task 5); `setupManager.currentForBox(id)`; `statusPoller.probeOne(id)`, `statusPoller.refreshAgents(id)`.
- Produces:
  - `LAYOUT_CREATE_KINDS = Object.freeze(['session', 'window', 'splits'])`
  - `createLayoutActions({ boxStore, layoutStore, boxActions, localShellActions, setupManager = null, statusPoller = null, localBoxId, localSession, readTimeoutMs = 8000 })` returns `{ capture, create }`.
  - `capture(panes)`: `panes` is `{ [slot]: { box, session } }`. Resolves `{ panes: { [slot]: { box, boxName, session, window, splits } }, unread: string[] }`. Throws `Object.assign(new Error('box not found'), { status: 400 })` for a box that is neither in the store nor the Host Shell.
    - One read per distinct box, in parallel, each with `timeoutMs: readTimeoutMs`. `boxName` is the box's `label`; `Host Shell` for the Host Shell, whose `session` is always `localSession` whatever was sent.
    - A read that throws, exits non-zero or lacks the done marker, and a session with no row, leave `window` and `splits` as `null` and put the slot in `unread`.
  - `create(layoutId, slot, what)` resolves `{ status, body }`, in this order of checks:

| Condition | status | body |
|---|---|---|
| `what` not one of the three | 400 | `{ error: 'unknown action' }` |
| no such layout | 404 | `{ error: 'layout not found' }` |
| no such slot in it | 404 | `{ error: 'pane not found' }` |
| the box is not in the store (and is not the Host Shell) | 409 | `{ error: 'box is no longer in Tmuxifier' }` |
| that box's setup job is `running` | 409 | `{ error: 'box setup is still running' }` |
| `session` for the Host Shell | 400 | `{ error: 'the Host Shell session is not created here' }` |
| `session` for a worker's name | 400 | `{ error: 'a worker session is started by the worker starter' }` |
| the read fails | 502 | `{ error: 'box did not answer' }` |
| `session`: the session has rows | 409 | `{ error: 'nothing to create' }` |
| `window` or `splits`: the session has no row | 409 | `{ error: 'session first' }` |
| `window`: nothing recorded, or a window has that number | 409 | `{ error: 'nothing to create' }` |
| `splits`: nothing recorded | 409 | `{ error: 'nothing to create' }` |
| `splits`: no window has that number | 409 | `{ error: 'window first' }` |
| `splits`: the window has at least as many panes as saved | 409 | `{ error: 'nothing to create' }` |
| the script exits non-zero | 502 | `{ error: <stderr or stdout, trimmed, at most 300> or 'failed' }` |
| done | 200 | `{ ok: true, what }` |

    - The setup gate is the session route's own test: `setupManager?.currentForBox(box.id)?.status === 'running'`.
    - Scripts: `session` runs `buildEnsureSessionRemote(session, box.startupCommand)` with `timeoutMs: 20000`, after testing the stored name against `SESSION_NAME_RE` once more (that builder rewrites a bad name where the others throw; a failure is 400 `invalid layout`); `window` runs `buildNewWindowRemote(session, window.index)`; `splits` runs `buildRestoreSplitsRemote(session, row.id, { add: saved - live, panes: saved, layout })`, the last two with `timeoutMs: 15000`. The Host Shell uses its twins.
    - After a 200: `statusPoller.probeOne(box.id)` for a box, `statusPoller.refreshAgents(localBoxId)` for the Host Shell; a failure there is swallowed.

- [ ] **Step 1: Write the failing tests**

A recording `execCommand` answers by what the script is: a read returns `rowsFor(box)` plus the done marker; anything else returns `{ code: 0, stdout: '', stderr: '' }` unless the test says otherwise. The store is a real `createLayoutStore` on a temp dir. `boxStore` is `{ getBox: async (id) => boxes[id] ?? null }`.

```js
test('capture reads each box once and records the window in front and its splits', async () => {
  const r = await h.actions.capture({ p1: { box: 'b1', session: 'api' }, p2: { box: 'b1', session: 'web' }, p3: { box: '__local__', session: 'anything' } });
  expect(h.reads('b1')).toHaveLength(1);
  expect(r.panes.p1).toEqual({ box: 'b1', boxName: 'web01', session: 'api', window: { index: 2, name: 'logs' }, splits: { panes: 3, layout: THREE } });
  expect(r.panes.p3).toMatchObject({ box: '__local__', boxName: 'Host Shell', session: 'local' });
  expect(r.unread).toEqual([]);
});
test('a box that does not answer, a read without its marker and a session that is not there are saved without window or splits', async () => {
  // b2: execCommand rejects; b3: stdout lacks the marker; b1/nope: no row
  const r = await h.actions.capture({ p1: { box: 'b2', session: 'api' }, p2: { box: 'b3', session: 'api' }, p3: { box: 'b1', session: 'nope' } });
  for (const s of ['p1', 'p2', 'p3']) expect(r.panes[s]).toMatchObject({ window: null, splits: null });
  expect(r.unread.sort()).toEqual(['p1', 'p2', 'p3']);
});
test('capture refuses a box that is not in Tmuxifier', async () => {
  await expect(h.actions.capture({ p1: { box: 'gone', session: 'api' } })).rejects.toMatchObject({ status: 400, message: 'box not found' });
});
test('create runs exactly one script, built from the stored record', async () => {
  // layout: p1 on b1, session api, window 2 "logs", 3 panes; live: api has window 2 with 1 pane, id @4
  expect(await h.actions.create(id, 'p1', 'splits')).toEqual({ status: 200, body: { ok: true, what: 'splits' } });
  expect(h.writes('b1')).toEqual([buildRestoreSplitsRemote('api', '@4', { add: 2, panes: 3, layout: THREE })]);
  expect(h.probed).toEqual(['b1']);
});
test('each refusal of the table, in its order', async () => { /* one expect per row of the table above, asserting status and body with toEqual, and that no write was run */ });
test('a second press finds nothing to create', async () => {
  // live: api already has window 2 with 3 panes
  expect(await h.actions.create(id, 'p1', 'splits')).toEqual({ status: 409, body: { error: 'nothing to create' } });
  expect(await h.actions.create(id, 'p1', 'window')).toEqual({ status: 409, body: { error: 'nothing to create' } });
  expect(h.writes('b1')).toEqual([]);
});
test('a worker name and the Host Shell session are never created', async () => { /* 400 with the two messages; no script run */ });
test('tmux saying no is a 502 with its own words, bounded', async () => { /* execCommand answers { code: 1, stderr: 'create window failed: index 2 in use' } */ });
```

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run test/layoutActions.test.js`
Expected: FAIL, cannot find module `layoutActions.js`.

- [ ] **Step 3: Implement `createLayoutActions`**

One private `readBox(boxOrNull, sessions)` returns `{ ok, rows }` for a box or the Host Shell, and is the only place a read is run. `create` walks the table top to bottom.

- [ ] **Step 4: Run them and see them pass**

Run: `npx vitest run test/layoutActions.test.js`
Expected: PASS.

- [ ] **Step 5: Doc entry and commit**

```bash
git add src/server/layoutActions.js test/layoutActions.test.js docs/architecture/boxes-ssh-tmux.md
git commit -m "feat(layouts): read the boxes at save, and one create action per pane"
```

---

### Task 7: Routes and wiring

**Files:**
- Modify: `src/server/server.js` (five routes, beside the fleet scripts routes), `src/server/index.js`, `docs/architecture/server-routes.md` (a **Layouts** bullet after **tmux**), `docs/architecture/server-core.md` (the `index.js` entry, if it lists what the entrypoint wires)
- Test: `test/layoutRoutes.test.js`

**Interfaces:**
- Consumes: `createLayoutStore`, `normalizeStage`, `publicLayout` (Task 3); `createLayoutActions` (Task 6); `LOCAL_BOX_ID` (`localAgent.js`).
- Produces: `buildServer({ …, layoutStore = null, layoutActions = null })` and these routes, all with `{ preHandler: requireAuth }`. With either dependency `null` each answers 503 `{ error: 'layouts unavailable' }`. A thrown error becomes `reply.code(e.status || 400).send({ error: e.message })`.

| Route | Body | Answers |
|---|---|---|
| `GET /api/layouts` | | 200 `publicLayout[]` |
| `POST /api/layouts` | `{ name, root, focused, panes }` | 201 `{ layout, unread }` |
| `PATCH /api/layouts/:id` | `{ name?, stage?: { root, focused, panes } }` | 200 `{ layout, unread }` (`unread` is `[]` with no `stage`); 404 first for an unknown id |
| `DELETE /api/layouts/:id` | | 200 `{ ok: true }` |
| `POST /api/layouts/:id/panes/:slot/create` | `{ what }` | whatever `layoutActions.create` resolves, as status and body |

  `POST` order: `precheck({ name, adding: true })`, `normalizeStage(body)`, `capture(stage.panes)`, `addLayout`. `PATCH` order: the 404, `precheck({ name, exceptId })`, then for a `stage` `normalizeStage` and `capture`, then `updateLayout`.
- `index.js`, before `buildServer(...)`: `const layoutStore = createLayoutStore({ dataDir: config.dataDir });` and `const layoutActions = createLayoutActions({ boxStore: store, layoutStore, boxActions, localShellActions, setupManager, statusPoller, localBoxId: LOCAL_BOX_ID, localSession: 'local' });`, both passed to `buildServer`.

- [ ] **Step 1: Write the failing tests**

Build the app as `test/fleetScriptRoutes.test.js` does (`buildServer({ config, store, sessions, statusChecker, layoutStore, layoutActions })`, `login()` returning the cookie), with a real box in the store, a real `createLayoutStore`, and `createLayoutActions` over a recording `execCommand` (as in Task 6).

```js
const LAYOUT_ROUTES = [['GET', '/api/layouts'], ['POST', '/api/layouts'], ['PATCH', '/api/layouts/x'], ['DELETE', '/api/layouts/x'], ['POST', '/api/layouts/x/panes/p1/create']];

test('every layout route wants a login', async () => {
  for (const [method, url] of LAYOUT_ROUTES) {
    expect((await app.inject({ method, url })).statusCode).toBe(401);
  }
});
test('a device token is refused on every layout route', async () => {
  // enroll a device as test/sessionRoutes.test.js does (deviceStore injected)
  for (const [method, url] of LAYOUT_ROUTES) {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, payload: {} });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: 'browser session required' });
  }
});
test('the device allowlist and the MCP route table name no layout route', async () => {
  const src = await fs.readFile(new URL('../src/server/server.js', import.meta.url), 'utf8');
  const block = /const DEVICE_ALLOWED_ROUTES = Object\.freeze\(new Set\(\[([\s\S]*?)\]\)\);/.exec(src)[1];
  expect(block.split('\n').length).toBeGreaterThan(10);
  expect(block).not.toContain('/api/layouts');
  const { ROUTES } = await import('../src/mcp/apiClient.js');
  expect(JSON.stringify(ROUTES)).not.toContain('layouts');
});
test('a save reads the box, stores the layout and answers with shapes, never the string', async () => {
  const res = await post('/api/layouts', { name: 'Morning', root: 'p1', focused: 'p1', panes: { p1: { box: boxId, session: 'api' } } });
  expect(res.statusCode).toBe(201);
  expect(res.json().layout.panes.p1).toMatchObject({ box: boxId, session: 'api', window: { index: 2, name: 'logs' }, splits: { panes: 3 } });
  expect(res.json().unread).toEqual([]);
  expect(res.body).not.toContain('21be');
  expect((await get('/api/layouts')).body).not.toContain('21be');
});
test('a taken name is 409, a bad tree or an unknown box is 400, and neither reads a box for the name', async () => {
  // second save named 'morning' -> 409 and the recording execCommand saw no further read
  // root 'web01#1' -> 400 { error: 'invalid layout' }; box 'gone' -> 400 { error: 'box not found' }
});
test('PATCH renames without reading a box, replaces the stage by reading again, and 404s an unknown id', async () => {});
test('DELETE removes it, and create passes the action\'s status and body through', async () => {
  // create on a deleted id -> 404 { error: 'layout not found' }
});
```

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run test/layoutRoutes.test.js`
Expected: FAIL, the routes answer 404.

- [ ] **Step 3: Add the routes and the wiring**

- [ ] **Step 4: Run them, and the whole server suite, and see them pass**

Run: `npx vitest run test/layoutRoutes.test.js test/deviceRoutes.test.js test/mcpApiClient.test.js`
Expected: PASS.

- [ ] **Step 5: Doc entry and commit**

`docs/architecture/server-routes.md`: a **Layouts** bullet with the five routes, the order of checks, the status codes, "browser session only", and the rule that the create request carries ids only.

```bash
git add src/server/server.js src/server/index.js test/layoutRoutes.test.js docs/architecture/server-routes.md
git commit -m "feat(layouts): the layout routes"
```

---

### Task 8: Web types, the fetch layer, and the plan of a select

**Files:**
- Create: `src/web/layouts.ts`, `src/web/layoutsView.ts`
- Modify: `src/web/api.ts` (`Status.panes`), `test/webHttp.test.js` (the new layer in the per-layer 401 check), `docs/architecture/web-client.md`
- Test: `test/layoutsView.test.js`

**Interfaces:**
- Consumes: `jsonFetch`, `jsonBody` (`http.ts`); `PaneNode`, `panesOf`, `isSplit`, `boxOfInstance`, `instanceId`, `ordinalOfInstance`, `undockPane` (`stageLayout.ts`); `LOCAL_BOX`, `LOCAL_SESSION` (`agentSwitcherList.ts`).
- Produces, in `layouts.ts`:

```ts
export type LayoutShape = true | { dir: 'row' | 'column'; sizes: number[]; children: LayoutShape[] };
export interface LayoutPane { box: string; boxName: string; session: string; window: { index: number; name: string } | null; splits: { panes: number; shape: LayoutShape | null } | null }
export interface Layout { id: string; name: string; createdAt: number; updatedAt: number; root: PaneNode; focused: string; panes: Record<string, LayoutPane> }
export interface LayoutDraft { root: PaneNode; focused: string; panes: Record<string, { box: string; session: string }> }
export interface LayoutSaved { layout: Layout; unread: string[] }
export type LayoutCreateKind = 'session' | 'window' | 'splits';
export const layoutsApi: {
  list(): Promise<Layout[]>;
  save(name: string, draft: LayoutDraft): Promise<LayoutSaved>;
  update(id: string, patch: { name?: string; stage?: LayoutDraft }): Promise<LayoutSaved>;
  remove(id: string): Promise<{ ok: boolean }>;
  create(id: string, slot: string, what: LayoutCreateKind): Promise<{ ok: boolean; what: LayoutCreateKind }>;
};
```

- Produces, in `api.ts`: `export interface TmuxPaneRow { session: string; windowId: string; pane: string; index: number; active: boolean; zoomed: boolean; cmd: string }` and `panes?: TmuxPaneRow[]` on `Status`.
- Produces, in `layoutsView.ts`:

```ts
export const SLOTS: readonly ['p1', 'p2', 'p3', 'p4'];
export function draftOfStage(root: PaneNode | null, focusedId: string | null, sessionOf: (iid: string) => string): LayoutDraft | null;
export function stageMatches(layout: Pick<Layout, 'root' | 'panes'>, root: PaneNode | null, sessionOf: (iid: string) => string): boolean;
export interface SelectInput { layout: Pick<Layout, 'root' | 'focused' | 'panes'>; knownBoxes: string[]; docked: string[]; parked: string[]; sessionOf(iid: string): string }
export interface SelectPlan {
  root: PaneNode | null;                 // the layout's tree with pane ids for leaves; null when no box is left
  focusedId: string | null;
  assign: Record<string, { iid: string; session: string; reset: boolean }>;   // by slot
  dropped: string[];                     // slots whose box is gone
  release: string[];                     // docked panes that leave the stage
}
export function planSelect(i: SelectInput): SelectPlan;
```

  Rules of `planSelect`. Slots are taken in depth-first order, no pane is used twice, and there are two passes so that a pane already on a wanted session is never taken by a slot that would reconnect it:
  - Pass 1, every slot: the Host Shell is always `instanceId(LOCAL_BOX, 1)`, `reset: false` (a second Host Shell slot is dropped); any other slot takes a pane of its box that is already on the wanted session, docked before parked, lowest ordinal first, `reset: false`.
  - Pass 2, the slots still without a pane: any other pane of that box not yet taken, docked before parked, lowest ordinal, `reset: true`; else `instanceId(box, n)` with the lowest ordinal no docked, parked or assigned pane of the box holds, `reset: false`.

  `draftOfStage` gives slots in depth-first order and always sends `LOCAL_SESSION` for the Host Shell. `stageMatches` compares orientation, nesting, leaf order, and each leaf's box and session (the box alone for the Host Shell); ratios are ignored.

- [ ] **Step 1: Write the failing tests**

```js
import { test, expect } from 'vitest';
import { draftOfStage, stageMatches, planSelect, SLOTS } from '../src/web/layoutsView.ts';

const row = (children, ratios = children.map(() => 1 / children.length)) => ({ orientation: 'row', children, ratios });
const col = (children, ratios = children.map(() => 1 / children.length)) => ({ orientation: 'column', children, ratios });
const P = (box, session) => ({ box, boxName: box, session, window: null, splits: null });
const sessionsOf = (m) => (iid) => m[iid];

test('a draft names slots in reading order and records every pane\'s session', () => {
  const d = draftOfStage(row(['a#1', col(['b#1', '__local__#1'])], [0.6, 0.4]), 'b#1', sessionsOf({ 'a#1': 'api', 'b#1': 'web', '__local__#1': 'web' }));
  expect(d).toEqual({ root: row(['p1', col(['p2', 'p3'])], [0.6, 0.4]), focused: 'p2',
    panes: { p1: { box: 'a', session: 'api' }, p2: { box: 'b', session: 'web' }, p3: { box: '__local__', session: 'local' } } });
  expect(draftOfStage(null, null, () => 'web')).toBeNull();
  expect(SLOTS).toEqual(['p1', 'p2', 'p3', 'p4']);
});
test('ON STAGE compares shape, boxes and sessions, and ignores divider positions', () => {
  const layout = { root: row(['p1', 'p2'], [0.5, 0.5]), panes: { p1: P('a', 'api'), p2: P('b', 'web') } };
  const s = sessionsOf({ 'a#1': 'api', 'b#2': 'web' });
  expect(stageMatches(layout, row(['a#1', 'b#2'], [0.7, 0.3]), s)).toBe(true);
  expect(stageMatches(layout, col(['a#1', 'b#2']), s)).toBe(false);
  expect(stageMatches(layout, row(['b#2', 'a#1']), s)).toBe(false);
  expect(stageMatches(layout, row(['a#1', 'b#2']), sessionsOf({ 'a#1': 'web', 'b#2': 'web' }))).toBe(false);
  expect(stageMatches(layout, 'a#1', s)).toBe(false);
  expect(stageMatches(layout, null, s)).toBe(false);
});
test('a select of the layout already on the stage reuses every pane and releases none', () => {
  const layout = { root: row(['p1', 'p2']), focused: 'p2', panes: { p1: P('a', 'api'), p2: P('b', 'web') } };
  const plan = planSelect({ layout, knownBoxes: ['a', 'b'], docked: ['a#1', 'b#1'], parked: [], sessionOf: sessionsOf({ 'a#1': 'api', 'b#1': 'web' }) });
  expect(plan).toEqual({ root: row(['a#1', 'b#1']), focusedId: 'b#1', dropped: [], release: [],
    assign: { p1: { iid: 'a#1', session: 'api', reset: false }, p2: { iid: 'b#1', session: 'web', reset: false } } });
});
test('a pane on the wanted session is reused before one that must reconnect, and docked before parked', () => {
  const layout = { root: 'p1', focused: 'p1', panes: { p1: P('a', 'api') } };
  const s = sessionsOf({ 'a#1': 'web', 'a#2': 'api', 'a#3': 'api' });
  expect(planSelect({ layout, knownBoxes: ['a'], docked: ['a#1'], parked: ['a#3', 'a#2'], sessionOf: s }).assign.p1).toEqual({ iid: 'a#2', session: 'api', reset: false });
  expect(planSelect({ layout, knownBoxes: ['a'], docked: ['a#1'], parked: [], sessionOf: s }).assign.p1).toEqual({ iid: 'a#1', session: 'api', reset: true });
});
test('two panes of one box get two panes, the second a new ordinal', () => {
  const layout = { root: row(['p1', 'p2']), focused: 'p1', panes: { p1: P('a', 'api'), p2: P('a', 'web') } };
  const plan = planSelect({ layout, knownBoxes: ['a'], docked: ['a#1'], parked: [], sessionOf: sessionsOf({ 'a#1': 'web' }) });
  expect(plan.assign).toEqual({ p1: { iid: 'a#2', session: 'api', reset: false }, p2: { iid: 'a#1', session: 'web', reset: false } });
});
test('a box that is gone is left out, the split closes up, and what is left on the stage is released', () => {
  const layout = { root: row(['p1', col(['p2', 'p3'])]), focused: 'p2', panes: { p1: P('a', 'api'), p2: P('gone', 'x'), p3: P('__local__', 'local') } };
  const plan = planSelect({ layout, knownBoxes: ['a', '__local__'], docked: ['z#1'], parked: [], sessionOf: sessionsOf({ 'z#1': 'web' }) });
  expect(plan.root).toEqual(row(['a#1', '__local__#1']));
  expect(plan.dropped).toEqual(['p2']);
  expect(plan.focusedId).toBe('a#1');
  expect(plan.release).toEqual(['z#1']);
  expect(planSelect({ layout: { root: 'p1', focused: 'p1', panes: { p1: P('gone', 'x') } }, knownBoxes: [], docked: [], parked: [], sessionOf: () => 'web' }))
    .toMatchObject({ root: null, focusedId: null, dropped: ['p1'] });
});
```

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run test/layoutsView.test.js`
Expected: FAIL, cannot find module `layoutsView.ts`.

- [ ] **Step 3: Implement `layouts.ts`, the `Status` field and the three pure functions**

- [ ] **Step 4: Add the layer to `test/webHttp.test.js`**

In the test that makes one plain read per fetch layer and expects the shared 401 handler to fire, add `layoutsApi.list()`.

- [ ] **Step 5: Run the tests and the typecheck**

Run: `npx vitest run test/layoutsView.test.js test/webHttp.test.js && npm run typecheck`
Expected: PASS, no type errors.

- [ ] **Step 6: Doc entry and commit**

`docs/architecture/web-client.md`: a "Layouts" group naming `layouts.ts` and `layoutsView.ts`.

```bash
git add src/web/layouts.ts src/web/layoutsView.ts src/web/api.ts test/layoutsView.test.js test/webHttp.test.js docs/architecture/web-client.md
git commit -m "feat(layouts): web types, fetch layer and the plan of a select"
```

---

### Task 9: Verdicts, words and the card model (`layoutsView.ts`)

**Files:**
- Modify: `src/web/layoutsView.ts`
- Test: `test/layoutsView.test.js` (append)

**Interfaces:**
- Consumes: `Status`, `TmuxPaneRow`, `PanePlace` (`api.ts`); `isDuplicateSessionName` (`duplicateSession.ts`); the types of Task 8.
- Produces:

```ts
export const WORKER_SESSION_RE: RegExp;   // the same source as the server's WORKER_SESSION_RE
export interface LiveWindow { id: string; index: number; active: boolean; panes: number | null }
export interface LiveBox { sessions: string[]; windowsOf(session: string): LiveWindow[] }
export function liveOfStatus(status: Status | undefined): LiveBox | null;                         // null: no answer
export function liveOfLocal(places: Record<string, PanePlace> | undefined): LiveBox | null;       // the Host Shell, from panePlaces()
export type Notice =
  | { kind: 'session'; session: string; on: string; worker: boolean }
  | { kind: 'window'; session: string; index: number; name: string }
  | { kind: 'splits'; live: number; saved: number };
export interface Verdict { pending: boolean; select: string | null; notice: Notice | null }
export function judgePane(saved: LayoutPane, live: LiveBox | null, ctx: { configured: string; local: boolean }): Verdict;
export function noticeChip(n: Notice): string;
export function noticeSentence(n: Notice): string;
export function noticeKey(n: Notice): { what: LayoutCreateKind; label: string } | null;
export interface CardModel { id: string; name: string; meta: string; goneBoxes: string[]; selectable: boolean }
export function cardOf(layout: Layout, boxes: { id: string; label: string }[], nowMs: number): CardModel;
export type PreviewNode =
  | { kind: 'split'; orientation: 'row' | 'column'; ratios: number[]; children: PreviewNode[] }
  | { kind: 'cell'; slot: string; title: string; sub: string; gone: boolean; shape: LayoutShape | null };
export function previewOf(layout: Pick<Layout, 'root' | 'panes'>, labelOf: (boxId: string) => string | null): PreviewNode;
export function agoText(thenMs: number, nowMs: number): string;
export function unreadLine(names: string[]): string;
export function droppedLine(layoutName: string, goneNames: string[], opened: number, total: number): string;
```

  Rules:
  - `liveOfStatus`: `null` unless `status.reachable`. A window's `panes` is the count of `status.panes` rows with its session and window id, or `null` when `status.panes` is absent.
  - `liveOfLocal`: `null` without a map. Sessions are `[LOCAL_SESSION]`; windows are grouped from the entries of that session; a window is `active` when any of its entries is `visible`.
  - `judgePane`, in order: no `live` gives `pending`. The session is not live: nothing for the Host Shell, for the box's configured session and for a duplicate pane's name (`isDuplicateSessionName(configured, session)`); otherwise the `session` notice. No recorded window: nothing. No live window with that number: the `window` notice. Otherwise `select` is the window's id unless it is in front, and the `splits` notice is raised when a count is known and is under the saved one.
  - Words, exactly:

| Notice | Chip | Sentence | Key |
|---|---|---|---|
| session | `api gone` | `api is not on this box. This pane is on web.` | `Create api` (`session`) |
| session, a worker's name | `worker-api-1 gone` | `worker-api-1 has ended. This pane is on web.` | none |
| window | `window 2 gone` | `Window 2 (logs) is not in api.` (no name: `Window 2 is not in api.`) | `New window` (`window`) |
| splits | `1 of 3 panes` | `This window had 3 panes. It has 1 now.` | `Restore splits` (`splits`) |

  - `agoText`: under a minute `just now`; under an hour `N min ago`; under a day `N h ago`; under two days `yesterday`; under 14 days `N days ago`; under 365 days `N weeks ago`; else `over a year ago`.
  - `cardOf().meta`: `4 panes · 3 boxes · saved 2 days ago`; with boxes gone, `2 panes · 1 box left · saved 3 weeks ago`; with every box gone, `2 panes · no box left · saved 3 weeks ago`. Singular `1 pane`, `1 box`. `selectable` is false only when every box is gone.
  - `previewOf` cell: `title` is the live label, the saved `boxName` for a box that is gone, `Host Shell` for the Host Shell; `sub` is `api › 2 logs`, `api › 2` with no window name, `api` with no window, empty for the Host Shell with no window.
  - `unreadLine(['lab02'])` is `lab02 did not answer. Its window and splits were not recorded.`; with several, `lab02, db01 did not answer. Their windows and splits were not recorded.`
  - `droppedLine('Old lab', ['lab01'], 1, 2)` is `Old lab: lab01 is no longer in Tmuxifier. 1 of 2 panes opened.`; with several names, `are no longer`.

- [ ] **Step 1: Write the failing tests**

```js
const SAVED = { box: 'a', boxName: 'web01', session: 'api', window: { index: 2, name: 'logs' }, splits: { panes: 3, shape: null } };
const status = (over = {}) => ({ reachable: true, tmux: true,
  sessions: [{ name: 'api', windows: 2, windowList: [{ id: '@1', index: 0, name: 'zsh', active: true }, { id: '@4', index: 2, name: 'logs', active: false }] }, { name: 'web', windows: 1, windowList: [{ id: '@0', index: 0, name: 'zsh', active: true }] }],
  panes: [{ session: 'api', windowId: '@1', pane: '%1', index: 0, active: true, zoomed: false, cmd: 'zsh' }, { session: 'api', windowId: '@4', pane: '%5', index: 0, active: true, zoomed: false, cmd: 'tail' }],
  ...over });
const ctx = { configured: 'web', local: false };

test('no answer is pending; an unreachable box is no answer', () => {
  expect(judgePane(SAVED, liveOfStatus(undefined), ctx)).toEqual({ pending: true, select: null, notice: null });
  expect(liveOfStatus({ reachable: false })).toBeNull();
});
test('the saved window is put in front, and fewer panes than saved raise the splits notice', () => {
  expect(judgePane(SAVED, liveOfStatus(status()), ctx)).toEqual({ pending: false, select: '@4', notice: { kind: 'splits', live: 1, saved: 3 } });
});
test('a window already in front is not selected, and as many panes or more raise nothing', () => {
  const s = status();
  s.sessions[0].windowList = [{ id: '@4', index: 2, name: 'logs', active: true }];
  s.panes = [1, 2, 3, 4].map((n) => ({ session: 'api', windowId: '@4', pane: `%${n}`, index: n, active: n === 1, zoomed: false, cmd: 'zsh' }));
  expect(judgePane(SAVED, liveOfStatus(s), ctx)).toEqual({ pending: false, select: null, notice: null });
});
test('an unknown pane count never raises the splits notice', () => {
  expect(judgePane(SAVED, liveOfStatus(status({ panes: undefined })), ctx)).toEqual({ pending: false, select: '@4', notice: null });
});
test('a missing window, and a missing session of each kind', () => {
  expect(judgePane({ ...SAVED, window: { index: 7, name: 'gone' } }, liveOfStatus(status()), ctx).notice).toEqual({ kind: 'window', session: 'api', index: 7, name: 'gone' });
  const live = liveOfStatus(status());
  expect(judgePane({ ...SAVED, session: 'old' }, live, ctx)).toEqual({ pending: false, select: null, notice: { kind: 'session', session: 'old', on: 'web', worker: false } });
  expect(judgePane({ ...SAVED, session: 'worker-api-1' }, live, ctx).notice).toMatchObject({ kind: 'session', worker: true });
  expect(judgePane({ ...SAVED, session: 'web-2' }, live, ctx)).toEqual({ pending: false, select: null, notice: null });   // the terminal creates it
  expect(judgePane({ ...SAVED, session: 'web' }, liveOfStatus(status({ sessions: [] })), ctx).notice).toBeNull();
});
test('the Host Shell is judged from its pane places and never loses its session', () => {
  const place = (windowId, windowIndex, visible) => ({ session: 'local', windowId, windowIndex, windowName: 'zsh', paneIndex: 0, visible, focused: false, attached: true });
  const live = liveOfLocal({ '%1': place('@0', 0, true), '%2': place('@3', 1, false), '%3': place('@3', 1, false) });
  const saved = { box: '__local__', boxName: 'Host Shell', session: 'local', window: { index: 1, name: 'zsh' }, splits: { panes: 3, shape: null } };
  expect(judgePane(saved, live, { configured: 'local', local: true })).toEqual({ pending: false, select: '@3', notice: { kind: 'splits', live: 2, saved: 3 } });
  expect(liveOfLocal(undefined)).toBeNull();
});
test('the words of each notice', () => { /* one expect per cell of the words table, with toBe; noticeKey of a worker session is null */ });
test('the worker name rule is the server\'s', async () => {
  const { WORKER_SESSION_RE: server } = await import('../src/server/agentWorkerRules.js');
  expect(WORKER_SESSION_RE.source).toBe(server.source);
});
test('a card counts panes and boxes, names the boxes that are gone, and shows a renamed box by its name today', () => {
  const layout = { id: 'ly-1', name: 'Old lab', createdAt: 0, updatedAt: 0, root: row(['p1', 'p2']), focused: 'p1',
    panes: { p1: { ...SAVED, box: 'gone', boxName: 'lab01' }, p2: { ...SAVED, box: 'a', boxName: 'old-name' } } };
  const boxes = [{ id: 'a', label: 'web01' }];
  expect(cardOf(layout, boxes, 3 * 7 * 86400000)).toEqual({ id: 'ly-1', name: 'Old lab', meta: '2 panes · 1 box left · saved 3 weeks ago', goneBoxes: ['lab01'], selectable: true });
  const pv = previewOf(layout, (id) => boxes.find((b) => b.id === id)?.label ?? null);
  expect(pv.children[0]).toMatchObject({ kind: 'cell', slot: 'p1', title: 'lab01', gone: true });
  expect(pv.children[1]).toMatchObject({ kind: 'cell', slot: 'p2', title: 'web01', sub: 'api › 2 logs', gone: false });
});
test('agoText, unreadLine and droppedLine', () => { /* one expect per form listed in the rules, with toBe */ });
```

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run test/layoutsView.test.js`
Expected: FAIL, the new exports are undefined.

- [ ] **Step 3: Implement them**

- [ ] **Step 4: Run them and the typecheck**

Run: `npx vitest run test/layoutsView.test.js && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/web/layoutsView.ts test/layoutsView.test.js
git commit -m "feat(layouts): verdicts, notice words and the card model"
```

---

### Task 10: A seen hold that learns its window later (`agentJump.ts`)

**Files:**
- Modify: `src/web/agentJump.ts`, `docs/architecture/web-client.md` (the `agentJump.ts` entry)
- Test: `test/agentJump.test.js` (append)

**Interfaces:**
- Produces, on `SeenHold`:
  - `beginPending(boxId: string): number` adds an entry with no cover. It holds the box until it is settled or cancelled.
  - `setWindow(boxId: string, jump: number, session: string, windowId: string): void` gives an unsettled pending entry the cover a `beginWindow` entry has; it may be called again while the entry is unsettled; on an unknown or settled entry it does nothing.
  - `settle` on a pending entry that never got a window is covered by the first series fetched after it, whatever `ok` was.

- [ ] **Step 1: Write the failing tests**

```js
test('a pending hold holds the box with nothing to wait for, and cancel releases it', () => {
  const h = createSeenHold();
  const j = h.beginPending('b');
  h.applied('b', h.fetchStarted(), () => ({}), 1000);
  expect(h.held('b')).toBe(true);
  h.cancel('b', j);
  expect(h.held('b')).toBe(false);
});
test('a pending hold given its window and settled is covered as a window pick is', () => {
  const h = createSeenHold();
  const j = h.beginPending('b');
  h.setWindow('b', j, 'api', '@4');
  h.settle('b', j, true, 1000);
  const elsewhere = { '%1': { session: 'api', windowId: '@1', windowIndex: 0, windowName: 'zsh', paneIndex: 0, visible: true, focused: true, attached: true } };
  h.applied('b', h.fetchStarted(), () => elsewhere, 1100);
  expect(h.held('b')).toBe(true);                       // the window being left is still in front
  const arrived = { '%5': { ...elsewhere['%1'], windowId: '@4', windowIndex: 2 } };
  h.applied('b', h.fetchStarted(), () => arrived, 1200);
  expect(h.held('b')).toBe(false);
});
test('a pending hold settled without a window is covered by the first later series', () => {
  const h = createSeenHold();
  const j = h.beginPending('b');
  h.settle('b', j, true, 1000);
  h.applied('b', h.fetchStarted(), () => ({ '%1': { session: 'api', windowId: '@1', windowIndex: 0, windowName: '', paneIndex: 0, visible: true, focused: true, attached: true } }), 1100);
  expect(h.held('b')).toBe(false);
});
test('setWindow on an unknown or a settled entry changes nothing, and the cap still ends a hold', () => {
  const h = createSeenHold();
  h.setWindow('b', 99, 'api', '@4');
  expect(h.held('b')).toBe(false);
  const j = h.beginPending('b');
  h.setWindow('b', j, 'api', '@4');
  h.settle('b', j, true, 1000);
  h.setWindow('b', j, 'web', '@9');
  const stuck = { '%1': { session: 'api', windowId: '@1', windowIndex: 0, windowName: '', paneIndex: 0, visible: true, focused: true, attached: true } };
  h.applied('b', h.fetchStarted(), () => stuck, 1000 + HOLD_MAX_MS - 1);
  expect(h.held('b')).toBe(true);
  h.applied('b', h.fetchStarted(), () => stuck, 1000 + HOLD_MAX_MS);
  expect(h.held('b')).toBe(false);
});
```

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run test/agentJump.test.js`
Expected: FAIL, `h.beginPending is not a function`.

- [ ] **Step 3: Implement the two methods**

The cover of an entry becomes `Cover | null`. `covered()` treats a settled entry with no cover as covered. Extend the header comment with the layout select as the third kind of hold.

- [ ] **Step 4: Run the whole file and see it pass**

Run: `npx vitest run test/agentJump.test.js`
Expected: PASS, the existing tests included.

- [ ] **Step 5: Commit**

```bash
git add src/web/agentJump.ts test/agentJump.test.js docs/architecture/web-client.md
git commit -m "feat(layouts): a seen hold that learns its window after the repaint"
```

---

### Task 11: The manager, the Layouts key and the select

**Files:**
- Create: `src/web/layoutsModal.ts`, `test/e2e/layouts.spec.ts`
- Modify: `src/web/main.ts` (the key in the sidebar template after `#events`, its handler, `applyLayout`), `src/web/style.css`, `docs/architecture/web-client.md`

**Interfaces:**
- Consumes: `layoutsApi` and the types (Task 8); `draftOfStage`, `stageMatches`, `planSelect`, `cardOf`, `previewOf`, `unreadLine`, `droppedLine` (Tasks 8, 9); `openModal`, `el` (`dom.ts`); `registerModal` (`modalRegistry.ts`); `armReduce`, `IDLE`, `ARM_MS` (`arming.ts`); in `main.ts`: `stageRoot`, `focusedPaneId`, `paneSessions`, `tabs`, `allBoxes`, `paneAgentSession`, `boxFor`, `closeTab`, `repaintStage`, `showToast`, `statusOf` (`http.ts`).
- Produces, in `layoutsModal.ts`:

```ts
export interface PreviousCard { root: PaneNode; sessions: Record<string, string>; before: string | null }
export interface LayoutsHooks {
  boxes(): { id: string; label: string }[];
  stageDraft(): LayoutDraft | null;
  matches(layout: Layout): boolean;
  previous(): PreviousCard | null;          // Task 12 supplies it; null until then
  onSelect(layout: Layout): void;
  onSelectPrevious(): void;
  toast(message: string, kind?: 'info' | 'error'): void;
}
export function openLayoutsManager(hooks: LayoutsHooks): { close(): void };
```

  DOM contract (the end-to-end tests and later tasks rely on these):

| Element | Selector | Notes |
|---|---|---|
| The window | `.modal.layouts-modal` | head `h2` "Layouts", `button.pve-close[aria-label="Close layouts"]` |
| Name field, save key | `input.layouts-name[aria-label="Layout name"]`, `button.layouts-save-key` | Enter in the field saves; the key is disabled while the stage or the name is empty |
| Status line | `.layouts-line[role="status"]` | errors and the lines of `unreadLine` |
| Grid | `.layouts-grid` | scrolls; cards in the order the server gives |
| Card | `.layout-card[data-layout-id]` | `.on-stage` class when `matches`; the name in `.layout-name` |
| Select | `button.layout-pick[aria-label="Open layout <name>"]` | wraps the name, chips, preview and meta; when not selectable it is disabled and its `title` is `None of its boxes is in Tmuxifier any more.` |
| Chips | `.layout-chip.on-stage` ("ON STAGE"), `.layout-chip.gone` ("1 BOX GONE" / "N BOXES GONE") | |
| Preview | `.layout-prev` with `.layout-cell[data-slot]`, `.layout-cell.gone` | cell text in `.layout-cell-title`, `.layout-cell-sub`; tmux splits as `.layout-cell-split` lines |
| Meta | `.layout-meta` | |
| Edit, delete | `button.layout-edit[aria-label="Edit <name>"]`, `button.layout-del[aria-label="Delete <name>"]` | armed: class `armed`, text `Delete?`, `aria-label="Confirm delete <name>"` |
| Edit form | `input.layout-rename`, `button.layout-replace`, `button.layout-cancel`, `button.layout-commit` | Replace is disabled while the stage is empty; it redraws the card's preview from the stage (box and session only); nothing is written before Save |

  Behaviour: the list is fetched on open and after every write. A select fetches the list again and uses the record of that id from the fresh list: it calls `hooks.onSelect(record)` and closes the window. If the id is not in the fresh list, or the save of an edit answers 404, the status line reads `That layout no longer exists.` and the fresh list is shown. Any other error shows its message there. Every name, label and session is set with `textContent`. Escape and the close key close the window and focus returns to `#layouts`.

- Produces, in `main.ts`:
  - `#layouts`: `<button id="layouts" type="button" class="layouts-btn" title="Saved layouts of the stage">Layouts</button>`.
  - `function applyLayout(layout: Layout): void`:
    1. `plan = planSelect({ layout, knownBoxes: [...allBoxes ids, LOCAL_BOX], docked: panesOf(stageRoot), parked: tabs keys not docked, sessionOf: paneAgentSession })`.
    2. `plan.root === null`: `showToast(\`${layout.name}: none of its boxes is in Tmuxifier any more.\`, 'error')` and return.
    3. For each pane of `plan.release`: `closeTab(iid, { keepPane: true, release: true })`, then `paneSessions.delete(iid)`.
    4. For each assignment: if `reset` and a tab exists, `closeTab(iid, { keepPane: true })`; then the override is deleted when the session is the box's configured one (or the pane is the Host Shell) and set otherwise.
    5. `stageRoot = plan.root; focusedPaneId = plan.focusedId; repaintStage();`
    6. If `plan.dropped.length`: `showToast(droppedLine(...))`, the names being the saved `boxName`s.
  - The hooks given to `openLayoutsManager`: `stageDraft: () => draftOfStage(stageRoot, focusedPaneId, paneAgentSession)`, `matches: (l) => stageMatches(l, stageRoot, paneAgentSession)`, `previous: () => null`, `onSelect: applyLayout`.

- CSS (tokens only): `.modal.layouts-modal { width: min(760px, 92vw); max-height: 86vh; }` with the grid as the scrolling part; two cards a row, one below 560px of modal width; `.layout-cell` text at least 11px with `text-overflow: ellipsis`; the commit style on `.layouts-save-key` only. `#layouts` joins `.fleet-actions`: it spans the row when the Proxmox key is shown, and the existing rule that widens Events when Proxmox is hidden applies at phone width only. Inside `@media (max-width: 720px)`: `#layouts { display: none; }`.

- [ ] **Step 1: Write the failing end-to-end tests** (`test/e2e/layouts.spec.ts`)

Helpers follow `test/e2e/paneSessionFallback.spec.ts` (`login`, `promptIn`, `run`) and `test/e2e/agentSwitcher.spec.ts` (a pane's session read from `.session-picker-row.current[data-key]`, the stage layout cleared with `localStorage.removeItem('tmuxifier.stageLayout')`). Boxes `localhost` and `db-primary` are two names for one fixture tmux server. Every test deletes the layouts it made in a `finally` (`page.request.delete('/api/layouts/<id>')`).

```ts
test('save a two-pane stage, empty it, and one click brings both panes back', async ({ page }) => {
  await login(page);
  await page.locator('.box .name', { hasText: 'localhost' }).click();
  await page.getByRole('button', { name: 'Dock beside current terminal — db-primary' }).click();
  await expect(page.locator('.stage-pane')).toHaveCount(2);
  await page.click('#layouts');
  await page.fill('.layouts-name', 'Morning');
  await page.click('.layouts-save-key');
  const card = page.locator('.layout-card', { has: page.locator('.layout-name', { hasText: /^Morning$/ }) });
  await expect(card.locator('.layout-chip.on-stage')).toBeVisible();
  await expect(card.locator('.layout-cell')).toHaveCount(2);
  await page.click('.pve-close');
  await page.click('#home');
  await expect(page.locator('.stage-pane')).toHaveCount(0);
  await page.click('#layouts');
  await card.locator('.layout-pick').click();
  await expect(page.locator('.modal.layouts-modal')).toHaveCount(0);
  await expect(page.locator('.stage-pane')).toHaveCount(2);
});
test('a select releases the panes that leave the stage', async ({ page }) => {
  // save a one-pane layout of localhost; dock db-primary beside it; select the layout:
  // one .stage-pane, and no .term left in .stage-parking for db-primary
});
test('selecting the layout already on the stage reconnects nothing', async ({ page }) => {
  // type `echo KEEP_$((40+2))` in the pane; select the ON STAGE layout; the pane still shows KEEP_42
});
test('rename, replace with the current stage, and an armed delete', async ({ page }) => {
  // ✎ -> rename to Evening -> Save: the card reads Evening
  // dock a second pane, ✎ -> Replace with current stage -> Save: the card has two cells
  // ✕ once: text "Delete?"; ✕ again: the card is gone and GET /api/layouts has no Evening
});
test('a layout deleted elsewhere is reported and the list reloads', async ({ page }) => {
  // with the manager open, page.request.delete the layout, click its card:
  // .layouts-line reads "That layout no longer exists." and the card is gone
});
test('the Layouts key is hidden at phone width', async ({ page }) => {
  await login(page);
  await page.setViewportSize({ width: 600, height: 900 });
  await expect(page.locator('#layouts')).toBeHidden();
});
```

- [ ] **Step 2: Build in the worktree and see them fail**

Run (after the port check of Global Constraints): `npm run build && npx playwright test test/e2e/layouts.spec.ts --project=desktop`
Expected: FAIL, `#layouts` is not found.

- [ ] **Step 3: Implement the manager, the key, `applyLayout` and the styles**

- [ ] **Step 4: Typecheck, unit tests, build and the spec**

Run: `npm run typecheck && npx vitest run test/styleTokens.test.js test/themes.test.js test/phoneMode.test.js && npm run build && npx playwright test test/e2e/layouts.spec.ts --project=desktop`
Expected: PASS.

- [ ] **Step 5: Doc entry and commit**

```bash
git add src/web/layoutsModal.ts src/web/main.ts src/web/style.css test/e2e/layouts.spec.ts docs/architecture/web-client.md
git commit -m "feat(layouts): the manager, the Layouts key and the select"
```

---

### Task 12: Previous stage

**Files:**
- Modify: `src/web/layoutsView.ts`, `src/web/layoutsModal.ts`, `src/web/main.ts`, `src/web/style.css`
- Test: `test/layoutsView.test.js`, `test/e2e/layouts.spec.ts` (append to both)

**Interfaces:**
- Consumes: `serialize`, `restore` (`stageLayout.ts`); `applyLayout` and the hooks (Task 11).
- Produces, in `layoutsView.ts`:

```ts
export const PREVIOUS_STAGE_KEY = 'tmuxifier.previousStage';
export function encodePrevious(payload: string, before: string | null): string;       // payload: stageLayout.serialize output
export function decodePrevious(raw: string | null, knownBoxes: string[]): { root: PaneNode; focusedId: string | null; sessions: Record<string, string>; before: string | null } | null;
export function sameArrangement(a: { root: PaneNode | null; sessions: Record<string, string> }, b: { root: PaneNode | null; sessions: Record<string, string> }): boolean;
export function previousMeta(paneCount: number, before: string | null): string;       // '2 panes · before Morning' | '2 panes · before the dashboard'
```

  `decodePrevious` returns `null` for nothing stored, for what does not parse, and when no box of it is left (it prunes through `restore`). `sameArrangement` compares the tree with ratios ignored and the sessions of its leaves.
- Produces, in `main.ts`:
  - `keepPrevious(before: string | null): void`: nothing when the stage is empty; else writes `encodePrevious(serialize(stageRoot, focusedPaneId, <overrides of docked panes>), before)` to `sessionStorage`, inside try/catch as `terminal.ts` wraps its own.
  - `applyLayout` calls `keepPrevious(layout.name)` first, unless `stageMatches(layout, …)`.
  - The `#home` handler calls `keepPrevious(null)` before it empties the stage.
  - `applyPrevious(): void`: decode; `keepPrevious(null)` for what is on the stage if it differs; release the docked panes that are not in it; set `stageRoot`, `focusedPaneId` and the overrides as the boot restore does (a pane whose tab is attached to another session is reset with `closeTab(iid, { keepPane: true })`); repaint. No checks, no notices.
  - The `previous` hook returns the decoded value, or `null` when it is `sameArrangement` as the stage.
- Produces, in `layoutsModal.ts`: a first card `.layout-card.previous` with the name `Previous stage`, a preview whose cells show the box label and the session, `.layout-meta` from `previousMeta`, a `button.layout-pick[aria-label="Open previous stage"]`, and no edit or delete key.

- [ ] **Step 1: Write the failing unit tests**

```js
test('the previous stage round-trips, prunes boxes that are gone, and is nothing when none is left', () => {
  const payload = JSON.stringify({ v: 3, root: { orientation: 'row', children: ['a#1', 'gone#1'], ratios: [0.5, 0.5] }, focusedId: 'gone#1', sessions: { 'a#1': 'api' } });
  expect(decodePrevious(encodePrevious(payload, 'Morning'), ['a'])).toEqual({ root: 'a#1', focusedId: 'a#1', sessions: { 'a#1': 'api' }, before: 'Morning' });
  expect(decodePrevious(encodePrevious(payload, null), [])).toBeNull();
  for (const raw of [null, '', 'not json', '{}']) expect(decodePrevious(raw, ['a'])).toBeNull();
});
test('two arrangements are the same when shape and sessions are, whatever the dividers', () => {
  const a = { root: { orientation: 'row', children: ['a#1', 'b#1'], ratios: [0.5, 0.5] }, sessions: { 'a#1': 'api' } };
  expect(sameArrangement(a, { ...a, root: { ...a.root, ratios: [0.7, 0.3] } })).toBe(true);
  expect(sameArrangement(a, { ...a, sessions: {} })).toBe(false);
  expect(sameArrangement(a, { root: null, sessions: {} })).toBe(false);
});
test('the words under the card', () => {
  expect(previousMeta(2, 'Morning')).toBe('2 panes · before Morning');
  expect(previousMeta(1, null)).toBe('1 pane · before the dashboard');
});
```

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run test/layoutsView.test.js`
Expected: FAIL, the new exports are undefined.

- [ ] **Step 3: Implement the four pure functions; see them pass**

Run: `npx vitest run test/layoutsView.test.js`
Expected: PASS.

- [ ] **Step 4: Write the failing end-to-end tests**

```ts
test('the logo keeps the stage as Previous stage, a click puts it back, and a reload keeps the card', async ({ page }) => {
  // dock two panes; #home; #layouts: .layout-card.previous shows two cells and "2 panes · before the dashboard"
  // reload; #layouts: the card is still there; click it: two .stage-pane, and the card is gone from the manager
});
test('selecting a layout keeps what it replaced, and selecting Previous stage swaps the two', async ({ page }) => {
  // save a one-pane layout "Solo"; dock a second pane; select Solo: one pane, and the Previous card reads "2 panes · before Solo"
  // select Previous stage: two panes, and the Previous card now holds one pane
});
test('selecting the layout already on the stage leaves no Previous stage card', async ({ page }) => {});
```

- [ ] **Step 5: Implement the wiring, the card and its styles; run the spec**

Run: `npm run typecheck && npm run build && npx playwright test test/e2e/layouts.spec.ts --project=desktop`
Expected: PASS, Task 11's tests included.

- [ ] **Step 6: Commit**

```bash
git add src/web/layoutsView.ts src/web/layoutsModal.ts src/web/main.ts src/web/style.css test/layoutsView.test.js test/e2e/layouts.spec.ts
git commit -m "feat(layouts): the Previous stage card, fed by a select and by the logo" -m "Refs #30"
```

---

### Task 13: The check of each pane: the saved window in front, under a seen hold

**Files:**
- Modify: `src/web/main.ts`
- Test: `test/e2e/layouts.spec.ts` (append)

**Interfaces:**
- Consumes: `judgePane`, `liveOfStatus`, `liveOfLocal` (Task 9); `seenHold.beginPending`, `setWindow`, `settle`, `cancel` (Task 10); `HOLD_MAX_MS` (`agentJump.ts`); in `main.ts`: `freshProbe.refresh(boxId)`, `latestStatus`, `placesOf(boxId)`, `api.selectWindow(box, session, windowId)`, `api.localSelectWindow(windowId)`, `pollStatusAfter`, `pollHealth`; `statusOf` (`http.ts`).
- Produces, in `main.ts`:
  - `interface LayoutCheck { layoutId: string; slot: string; saved: LayoutPane; hold: number; until: number; busy: boolean }` and `const layoutChecks = new Map<string, LayoutCheck>()` keyed by pane id.
  - In `applyLayout`, **before** `repaintStage()`: `clearLayoutChecks()` (cancels every hold, empties the map, clears the timer), then for each assignment a check with `hold: seenHold.beginPending(box)` and `until: Date.now() + HOLD_MAX_MS`. After the repaint: `freshProbe.refresh(box)` for each distinct box, each followed by `runLayoutChecks()`; for the Host Shell `pollHealth()` then `runLayoutChecks()`. One `setTimeout(runLayoutChecks, HOLD_MAX_MS)`.
  - `runLayoutChecks(): void`, for each check in the order they were made, skipping a box that has a `busy` check (one window route per box at a time, in the order the holds were begun: the seen hold's supersede rule assumes a box runs its selects in that order):
    - the pane is no longer docked, or `paneAgentSession(iid)` is no longer the saved session: `seenHold.cancel`, delete;
    - `Date.now() >= until`: `seenHold.cancel`, delete;
    - `v = judgePane(saved, live, { configured, local })`, `live` being `liveOfStatus(latestStatus[box])` or, for the Host Shell, `liveOfLocal(placesOf(LOCAL_BOX))`;
    - `v.pending`: leave it;
    - `v.select`: mark `busy`, `seenHold.setWindow(box, hold, session, v.select)`, call the window route. Success: `seenHold.settle(box, hold, true, Date.now())`, `void pollStatusAfter()`, delete. A 409: clear `busy` and leave the check pending. Any other failure: `seenHold.cancel`, delete;
    - no select: `seenHold.cancel`, delete. `v.notice` is handed to Task 14 (`raiseLayoutNotice`, a no-op in this task).
  - `runLayoutChecks()` is also called where a status snapshot is applied (`pollStatusOnce`, the fresh probe's callback) and where a health series is applied.
  - `clearLayoutChecks()` is called by `teardownWorkspace`. A check is dropped, with its hold cancelled, when the operator picks a session or a window in that pane's dropdown (`selectTarget`, `createPaneSession`) and when the pane is undocked or replaced.

- [ ] **Step 1: Write the failing end-to-end tests**

`onBox`, `buildAgentPanes`, `resetAgentPanes` and `writePaneMarker` come from `test/e2e/agentPaneBox.ts`; read how `test/e2e/agentSwitcher.spec.ts` uses them.

```ts
test('a select puts the saved window in front, also when the layout is already on the stage', async ({ page }) => {
  // on the box: a session with windows 0 and 1; window 1 in front; open it in a pane; save "Win"
  // put window 0 in front with onBox(`tmux select-window -t '=<session>:0'`); select "Win" (its card reads ON STAGE)
  await expect.poll(() => onBox(`tmux display-message -p -t '=${session}:' '#{window_index}'`).trim(), { timeout: 20000 }).toBe('1');
  // put window 0 in front again; #home; select "Win": window 1 is in front again
});
test('a select does not mark a finished turn in the window it leaves as seen', async ({ page }) => {
  // buildAgentPanes(session): window `api` (one agent pane) and window `front`
  // save a layout with `front` in front; put `api` in front; writePaneMarker(session, one.pane, 'done', epoch, cause)
  // #home; select the layout; wait until `front` is in front (as above)
  // then, 5 s later, GET /api/health/series?box=<id>: the newest sample's agents[one.pane].state is still 'done'
});
```

- [ ] **Step 2: Build and see them fail**

Run: `npm run build && npx playwright test test/e2e/layouts.spec.ts --project=desktop -g "saved window|finished turn"`
Expected: FAIL, the window stays at 0.

- [ ] **Step 3: Implement the checks**

- [ ] **Step 4: Run the spec and the agent specs that share the hold**

Run: `npm run typecheck && npm run build && npx playwright test test/e2e/layouts.spec.ts test/e2e/agentSwitcher.spec.ts --project=desktop`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/web/main.ts test/e2e/layouts.spec.ts
git commit -m "feat(layouts): a select puts each saved window in front, under a seen hold"
```

---

### Task 14: Notices and the three keys

**Files:**
- Create: `src/web/layoutNotice.ts`
- Modify: `src/web/paneHeader.ts` (a slot), `src/web/main.ts`, `src/web/style.css`, `DESIGN.md` (Components: the header notice), `docs/architecture/web-client.md`
- Test: `test/e2e/layouts.spec.ts` (append), `test/paneHeader.test.js` only if it pins the header's returned keys

**Interfaces:**
- Consumes: `Notice`, `noticeChip`, `noticeSentence`, `noticeKey`, `judgePane` (Task 9); `layoutsApi.create` (Task 8); `layoutChecks`, `runLayoutChecks` (Task 13); `switchPaneSession`, `paneSessionGone`, `freshProbe`, `pollHealth`, `statusOf`.
- Produces:
  - `buildPaneHeader(...)` also returns `noticeSlot: HTMLElement` (`span.pane-notice-slot`, the first child of `.pane-header-actions`).
  - `layoutNotice.ts`: `buildLayoutNotice(n: Notice, actions: { onKey?: () => Promise<void>; onDismiss(): void }): { el: HTMLElement; destroy(): void }`.

| Element | Selector | Notes |
|---|---|---|
| Chip | `button.pane-notice[aria-expanded]` | text `noticeChip(n)` |
| Popover | `.pane-notice-pop[role="dialog"]` | opened by the chip; closed by Escape and by a click outside |
| Sentence | `.pane-notice-text` | `textContent` of `noticeSentence(n)` |
| Key | `button.pane-notice-key` | label from `noticeKey(n)`; absent when that is `null`; disabled while its promise is out |
| Dismiss | `button.pane-notice-dismiss[aria-label="Dismiss"]` | |

  - `main.ts`:
    - `const paneNotices = new Map<string, { notice: Notice; layoutId: string; slot: string; saved: LayoutPane }>()`, mounted into each header's `noticeSlot` by `headerFor` and by `syncPaneNotices()` after a change. No repaint is needed to show or clear one.
    - `raiseLayoutNotice(iid, check, notice)` sets the entry. For a `session` notice, if the pane still holds the override, it then takes the pane to the box's own session the way `paneSessionGone` does, without the corner message.
    - `paneSessionGone(iid)`: when `layoutChecks.has(iid)`, it raises the `session` notice (worker by `WORKER_SESSION_RE`) in place of the corner message, cancels the check's hold and deletes the check. Without a check it is unchanged.
    - The key: `await layoutsApi.create(layoutId, slot, what)`. A rejection whose status is 409 and whose message is `nothing to create` counts as done. Any other rejection: `showToast(message, 'error')`, the notice stays. When done: for `session`, if the pane is still docked, `switchPaneSession(iid, saved.session)`; then `await freshProbe.refresh(box)` (the Host Shell: `await pollHealth()`), judge again with `judgePane`, call the window route if it says `select`, and set the next notice or clear it.
    - A notice is cleared when its pane is no longer docked (pruned in `repaintStage`), when the operator picks a session or window in that pane's dropdown, when another layout is selected, on dismiss, and in `teardownWorkspace`.
- CSS (tokens only): `.pane-notice` is a lit chip in the commit colour (a wash of `--commit` with `--commit` text, as the `done` agent chip is built); `.pane-notice-pop` is a small panel anchored under the chip, above the terminal, never resizing it.

- [ ] **Step 1: Write the failing end-to-end tests**

```ts
test('a session that ended gives a notice, and Create puts the pane on a new session of that name', async ({ page }) => {
  // a spare session `layoute2e` on the box; point the pane at it; save "Spare"; #home
  // kill it with onBox(`tmux kill-session -t '=layoute2e'`); select "Spare"
  const pane = page.locator('.stage-pane').first();
  await expect(pane.locator('.pane-notice')).toHaveText('layoute2e gone', { timeout: 20000 });
  await expect(page.locator('.toast')).toHaveCount(0);
  await pane.locator('.pane-notice').click();
  await expect(pane.locator('.pane-notice-text')).toHaveText(/^layoute2e is not on this box\. This pane is on .+\.$/);
  await pane.locator('.pane-notice-key').click();
  await expect(pane.locator('.session-picker-row.current')).toHaveAttribute('data-key', /^[ws]:layoute2e(:|$)/, { timeout: 20000 });
  await expect(pane.locator('.pane-notice')).toHaveCount(0);
});
test('a missing window gives a notice, and New window creates it at its number', async ({ page }) => {
  // save with window 1 in front; kill window 1 on the box; select: chip "window 1 gone"; key "New window";
  // then `tmux display-message -p -t '=<session>:' '#{window_index}'` is 1 and the chip is gone
});
test('fewer tmux panes give a notice, and Restore splits puts the count back', async ({ page }) => {
  // save a window split in three; kill two panes on the box; select: chip "1 of 3 panes"; key "Restore splits";
  // then `tmux display-message -p -t '=<session>:' '#{window_panes}'` is 3 and the chip is gone
});
test('a key pressed after the thing is already back is not an error', async ({ page }) => {
  // as the splits test, but before pressing the key re-create the panes on the box with onBox(split-window ...):
  // pressing "Restore splits" shows no .toast-error and the chip goes
});
test('a notice does not survive a reload, and a dismissed one is gone', async ({ page }) => {});
```

- [ ] **Step 2: Build and see them fail**

Run: `npm run build && npx playwright test test/e2e/layouts.spec.ts --project=desktop -g "notice|not an error"`
Expected: FAIL, `.pane-notice` is not found.

- [ ] **Step 3: Implement the slot, the notice, the wiring and the styles**

- [ ] **Step 4: Run every check**

Run: `npm run typecheck && npx vitest run test/paneHeader.test.js test/styleTokens.test.js && npm run build && npx playwright test test/e2e/layouts.spec.ts test/e2e/paneSessionFallback.spec.ts test/e2e/paneSessionCreate.spec.ts --project=desktop`
Expected: PASS. The fallback spec still sees the corner message for a pane no layout put there.

- [ ] **Step 5: Doc entries and commit**

`DESIGN.md`, Components: the header notice (a lit chip in the action colour that opens a one-sentence popover with one key). `docs/architecture/web-client.md`: `layoutNotice.ts`, and the notice's lifetime under the Layouts group.

```bash
git add src/web/layoutNotice.ts src/web/paneHeader.ts src/web/main.ts src/web/style.css test/e2e/layouts.spec.ts DESIGN.md docs/architecture/web-client.md
git commit -m "feat(layouts): notices on the pane header and the three create keys"
```

---

### Task 15: The guides, the map, and the whole suite

**Files:**
- Modify: `docs/terminal.md`, `README.md`, `CLAUDE.md`, `AGENTS.md`

- [ ] **Step 1: Write the Layouts section of `docs/terminal.md`**

After "Split terminals" and its subsections: the manager and how to save; what a select does to each pane (the spec's table, in the guide's own prose); the notices and their keys; Previous stage; that panes leaving the stage are closed and why; and the limits, each stated plainly, from the spec's "Limits the guide states plainly" plus: a reload restores the browser's one saved arrangement; the key is hidden at phone width; the phone app and the MCP server have no layouts. Change the two sentences in the guide that say the logo click loses the arrangement, if any do.

- [ ] **Step 2: `README.md`, `CLAUDE.md`, `AGENTS.md`**

`README.md`: two or three sentences in the terminal feature section, linking to the guide. `CLAUDE.md` and `AGENTS.md` (kept the same): under "Boxes, SSH, tmux, terminals" a line for `layoutStore.js` / `layoutActions.js` / `layoutRead.js` / `tmuxLayout.js` / `stageTree.js`; under the web client map a "Layouts" line for `layouts.ts`, `layoutsView.ts`, `layoutsModal.ts`, `layoutNotice.ts`; in the `server.js` route groups, "layouts"; in "Load-bearing rules", one rule:

> **A layout select creates nothing, and a create key carries ids only.** A select reopens what exists and puts a window in front; sessions, windows and splits are made only by the three layout keys, each from the server's own record, never from the request, and never under a worker's name. The arrangement string is held to one rule when read, when stored and immediately before it is quoted, and is never sent to the browser.

- [ ] **Step 3: Run everything**

Run: `npm test`
Expected: typecheck clean, every vitest file passes.

Run: `ss -ltnp | grep 7438` (expect nothing), then `npm run build && npm run test:e2e`
Expected: PASS, apart from the failures the main branch already has (compare against a run of the same specs on `main` before calling one new).

- [ ] **Step 4: Commit**

```bash
git add docs/terminal.md README.md CLAUDE.md AGENTS.md
git commit -m "docs(layouts): the guide, the README and the map"
```
