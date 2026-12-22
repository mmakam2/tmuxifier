# Finished Threads in the Messages Drawer: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The Messages drawer groups threads into In progress and Finished, and a delivered report reads as a report.

**Architecture:** One pure rule in `agentMailWatch.js` derives a thread's phase from what is stored. The hub words the operator's phrase with it, the thread-list route sends it, and the drawer groups by it. Nothing new is stored.

**Tech Stack:** Node ESM (`.js`), TypeScript client, vitest (`environment: 'node'`), Playwright.

**Spec:** `docs/superpowers/specs/2026-12-22-mail-finished-threads-design.md`

## Global Constraints

- The cutoff is two hours: `FINISHED_AFTER_MS = 7_200_000`; exactly two hours is finished.
- No stored thread state is added; no code that asks open/closed changes its answer.
- No phrase a participant (`'starter'` / `'peer'`) reads changes; nothing under `src/server/assets/` changes.
- Notes (`kind: 'note'`) are never a thread's newest message.
- Text reaches the DOM through `el()` children / `textContent` only.
- Work in the worktree. Never run `npm run build` in the main checkout. Placeholders only in docs and tests (`orders`, `billing`).

## Review Focus

- A report whose record has no `deliveredAt`: aged from `at`, never NaN or stuck in progress (Task 1).
- A `deliveredAt` later than now (the clock stepped back): stays in progress and reads `just now` (Tasks 1, 2).
- A note written after the starter's last message: the thread stays in progress, it is not a report (Task 1).
- The focused row changes group on a poll: it keeps keyboard focus and the list keeps its scroll (Task 2).
- Every thread finished, or none: the empty group's heading is absent, not `In progress (0)` (Task 2).

---

### Task 1: The rule, the operator's phrase and the route

**Files:**
- Modify: `src/server/agentMailWatch.js` (header and exports), `src/server/agentMailText.js` (`STATUS`), `src/server/agentMailHub.js` (`threadStatus` and its header lines), `src/server/server.js` (`mailThreadView`)
- Modify: `docs/architecture/agent-mail-and-workers.md`, `docs/architecture/server-routes.md` (the agent mail group, if it lists the row's fields)
- Test: `test/agentMailWatch.test.js`, `test/agentMailText.test.js`, `test/agentMailHubDelivery.test.js`, `test/agentMailRoutes.test.js`

**Interfaces:**
- Produces: `FINISHED_AFTER_MS`; `threadPhase(thread, now) -> { phase: 'active' | 'finished', reportedAt: number | null }` from `agentMailWatch.js`; `hub.threadPhase(thread)`, the same answer at the hub's clock; status kind `'reported-back'`; `phase` and `reportedAt` on each row of `GET /api/mail/threads`.

- [ ] **Step 1: Write the failing rule tests** in `test/agentMailWatch.test.js`, with the file's `task`, `followUp`, `answer`, `note` and `thread` builders:

```js
describe('threadPhase', () => {
  const T = 1_000_000;
  const report = { ...answer('m-2', T - 5000), deliveredAt: T };
  const at = (messages, now, extra) => threadPhase(thread(messages, extra), now);

  it('a delivered report is active until two hours after its delivery, then finished', () => {
    expect(FINISHED_AFTER_MS).toBe(7_200_000);
    expect(at([task('m-1', 1), report], T + 7_199_999)).toEqual({ phase: 'active', reportedAt: T });
    expect(at([task('m-1', 1), report], T + 7_200_000)).toEqual({ phase: 'finished', reportedAt: T });
  });
  it('a report not delivered yet is active however old', () => {
    for (const state of ['queued', 'handed']) {
      expect(at([task('m-1', 1), answer('m-2', 2, state)], 90 * H)).toEqual({ phase: 'active', reportedAt: null });
    }
  });
  it('a starter message nobody answered stays active, also with a note after it', () => {
    expect(at([task('m-1', 1)], 90 * H)).toEqual({ phase: 'active', reportedAt: null });
    expect(at([task('m-1', 1), note('m-2', 'turn-ended', 2, 'delivered')], 90 * H)).toEqual({ phase: 'active', reportedAt: null });
  });
  it('a new message after a finished report makes it active again', () => {
    expect(at([task('m-1', 1), report, followUp('m-3', 90 * H)], 90 * H)).toEqual({ phase: 'active', reportedAt: null });
  });
  it('a closed thread is finished whatever its messages', () => {
    expect(at([task('m-1', 1)], 2, { state: 'closed' })).toEqual({ phase: 'finished', reportedAt: null });
    expect(at([task('m-1', 1), report], T, { state: 'closed' })).toEqual({ phase: 'finished', reportedAt: null });
  });
  it('ages a report with no deliveredAt from its own time, and one from the future is active', () => {
    expect(at([task('m-1', 1), answer('m-2', T)], T + 7_200_000)).toEqual({ phase: 'finished', reportedAt: T });
    expect(at([task('m-1', 1), report], T - 60_000)).toEqual({ phase: 'active', reportedAt: T });
  });
  it('a thread with no messages is active', () => {
    expect(at([], 5)).toEqual({ phase: 'active', reportedAt: null });
  });
});
```

- [ ] **Step 2: Write the failing phrase, hub and route tests**
  - `agentMailText.test.js`: `statusPhrase('reported-back', { who: 'billing/main', seconds: 40 })` is `'billing/main reported back'`.
  - `agentMailHubDelivery.test.js`, the test holding `// The browser's list still describes…`: the `'operator'` expectation becomes `'billing/main reported back'`; the `'peer'` and `'starter'` expectations stay as they are.
  - `agentMailRoutes.test.js`: in the `toEqual` of the list test add `phase: 'active', reportedAt: null`. In the "newest message whoever sent it" test expect `'billing/main reported back'`, and check the whole row: `phase: 'active'` with a numeric `reportedAt`; after `h.clock += 7_200_000`, `phase: 'finished'`; after the close, `phase: 'finished', reportedAt: null` and status `'closed by the operator'`.

- [ ] **Step 3: Run them to see them fail**

Run: `npx vitest run test/agentMailWatch.test.js test/agentMailText.test.js test/agentMailHubDelivery.test.js test/agentMailRoutes.test.js`
Expected: FAIL (`threadPhase is not a function`, `unknown status kind: reported-back`, the changed expectations).

- [ ] **Step 4: Implement**
  - `threadPhase(thread, now)` and `FINISHED_AFTER_MS` in `agentMailWatch.js`, described in its header like its neighbours.
  - `'reported-back': ({ who }) => `${who} reported back`` in `STATUS`, with a comment that only the operator reads it.
  - `threadStatus` in the hub: with no participant side and `reportedAt !== null`, return that phrase with `who` naming the thread's **peer**. Update the two header passages that say what the operator reads.
  - The hub gains `threadPhase(thread)`: the rule over the hub's own `now` (`server.js` has no injected clock). List it in the hub header. The route passes its result to `mailThreadView(t, status, phase)`, which spreads it into the row.

- [ ] **Step 5: Run the same command.** Expected: PASS. Then `npx vitest run test/agentMail*.test.js`: PASS, with no other expectation edited.

- [ ] **Step 6: Update the two architecture entries** (the rule beside the `agentMailWatch.js` entry; the row's fields) and commit

```bash
git add src/server test docs/architecture
git commit -m "feat(mail): the server says which threads are finished"
```

### Task 2: The two groups in the drawer

**Files:**
- Modify: `src/web/agentMail.ts` (`MailThreadSummary`), `src/web/agentMailView.ts`, `src/web/main.ts` (`renderMailThreads`), `src/web/style.css` (beside `.mail-threads`)
- Modify: `docs/agent-messaging.md` ("The Messages drawer"), `docs/architecture/web-client.md`
- Test: `test/agentMailView.test.js`, `test/e2e/agentMail.spec.ts`

**Interfaces:**
- Consumes: `phase`, `reportedAt` and the phrase `<box>/<session> reported back` from Task 1.
- Produces: `MailThreadPhase = 'active' | 'finished'`; `groupThreads(threads: readonly MailThreadSummary[]): { key: MailThreadPhase; heading: string; threads: MailThreadSummary[] }[]`.

- [ ] **Step 1: Write the failing view tests** in `test/agentMailView.test.js`, with its `thread()` builder:

```js
test('threadRow: a report carries its age, also one from the future', () => {
  const now = 10_000_000;
  const row = (reportedAt) => threadRow(thread({ status: 'billing/main reported back', phase: 'active', reportedAt }), boxes, now).status;
  expect(row(now - 720_000)).toBe('billing/main reported back 12 min ago');
  expect(row(now + 60_000)).toBe('billing/main reported back just now');
  expect(threadRow(thread({ phase: 'active', reportedAt: null }), boxes, now).status).toBe('waiting: billing/main is working');
});

test('groupThreads: in progress first, each in the given order with its count, an empty group left out', () => {
  const t = (id, phase) => thread({ id, phase, reportedAt: null });
  const view = (list) => groupThreads(list).map((g) => [g.key, g.heading, g.threads.map((x) => x.id)]);
  expect(view([t('a', 'finished'), t('b', 'active'), t('c', 'finished')])).toEqual([
    ['active', 'In progress (1)', ['b']],
    ['finished', 'Finished (2)', ['a', 'c']],
  ]);
  expect(view([t('a', 'finished')])).toEqual([['finished', 'Finished (1)', ['a']]]);
  expect(view([])).toEqual([]);
});
```

- [ ] **Step 2: Write the failing browser test** in `test/e2e/agentMail.spec.ts`, fulfilling `**/api/mail/threads` with `page.route` as the note test at line 703 does. Two threads, one per phase:
  - headings `In progress (1)` and `Finished (1)` are visible, and each row is in its own group's list;
  - focus the in-progress row, answer the next poll with it as `finished`: it is now in the Finished list, still `document.activeElement`, and no `In progress` heading remains;
  - with 60 finished threads and the list scrolled to 200, a poll that changes one row's status leaves `scrollTop` at 200.

  Update the check at line 445 from `ul.mail-threads` to `.mail-threads`.

- [ ] **Step 3: Run to see them fail**

Run: `npx vitest run test/agentMailView.test.js && npm run build && npx playwright test test/e2e/agentMail.spec.ts`
Expected: the vitest run FAILS on `groupThreads`; run the Playwright command by itself to see the new test FAIL on the heading.

- [ ] **Step 4: Implement**
  - `MailThreadSummary` gains `phase: MailThreadPhase` and `reportedAt: number | null`.
  - `threadRow` appends ` ${relAge(t.reportedAt, now)}` to the status when `reportedAt` is not null or undefined.
  - `renderMailThreads`: `.mail-threads` becomes the scrolling `div`; inside it, per group, an `h3.mail-group-head` and a `ul` labelled by it (`aria-labelledby`). The repaint signature covers the groups. The scroll and focus restore stay as they are and work across groups, because a row is found by its `data-id`.
  - Style the heading with the tokens the drawer already uses, following `DESIGN.md`; keep `.mail-refusals` and `.mail-files` as they look now.

- [ ] **Step 5: Run the Step 3 commands again, then `npm run typecheck`.** Expected: PASS. Look at the drawer in a browser in one dark and one light theme, and at phone width.

- [ ] **Step 6: Update the docs.** In the guide's Threads section: the two groups, the two-hour rule, that nothing is closed and a new message moves a thread back, the `reported back` row in the "Where it stands" table, and the limit that an unanswered question also lands in Finished after two hours. In `web-client.md`: `groupThreads` and the groups. Commit

```bash
git add src/web test docs
git commit -m "feat(ui): the Messages drawer groups threads into In progress and Finished"
```

- [ ] **Step 7: Run the whole suite:** `npm test`. Expected: PASS. Compare any failure with the known flakes before calling it unrelated.
