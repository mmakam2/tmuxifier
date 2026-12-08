# A Reused Worker Name Is No Side of the Old Threads: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When the worker starter hands a `worker-<project>-<n>` name out again, the new holder stops being a participant of every mail thread that named the earlier holder (issue #44).

**Architecture:** The starter reports each successful start through one injected callback. The hub answers by marking that name's side `gone` on every thread naming it (a flag stored on the thread's own participant), and `sideOf` and the `naming` index skip a gone side. Server-only: nothing on a box changes.

**Tech Stack:** Node ESM, vitest, the real stores and the real starter on the worker bench (`test/helpers/agentMailHarness.js`, `test/helpers/workerBench.js`).

**Spec:** `docs/superpowers/specs/2026-12-08-worker-name-reuse-design.md`

## Global Constraints

- No change to `src/server/assets/tmuxifier-mail.sh`, the start or close script, or anything a box runs.
- No server-side list of workers: the only new persisted thing is `gone: true` on a thread participant.
- `onStarted` and `workerStarted` are synchronous and can never fail or delay a start: a throw is caught and logged.
- `createAgentMailHub`'s signature stays on one line (a test regex-matches it).
- Tests use the real stores and starter, no mocks. A regex inside `toMatchObject` matches anything: assert strings with `toBe`/`toMatch`.
- Run git and npm as the service user (`runuser -l tmuxifier -c 'cd <worktree> && …'`); never `git add -A` (the worktree has a `node_modules` symlink).
- `npm run build` only in the worktree, never in the main checkout.

## Review Focus

1. A hub rebuilt on the same store (a restart) must refuse the new holder exactly as the first hub did: the flag, not memory, carries it.
2. The lead's side of the same thread must be untouched: it still reads the closed thread and fetches the worker's files.
3. A thread where both sides are workers of one box, or name the same session: only the side that names the handed-out name goes.
4. An open thread that still names the name at hand-out (the reservation's read failed) must not be left open with a side nobody holds.
5. A name's stale `not-mail` memory must not stop the new holder's idle close.

Each has its test in Task 3 (1, 2, 4, 5) or Task 1 (3: `sideGone` marks one side).

## File Structure

- `src/server/agentMailStore.js`: the `gone` flag on a participant, `sideGone`, validation.
- `src/server/agentWorkers.js`: `onStarted`.
- `src/server/agentMailHub.js`: `workerStarted`, `sideOf`, `indexNaming`, the header.
- `src/server/index.js`, `test/helpers/agentMailHarness.js`: the wiring.
- Tests: `test/agentMailStore.test.js`, `test/agentWorkers.test.js`, `test/agentMailHubWorkers.test.js`.
- Docs: `CLAUDE.md`, `AGENTS.md`, `docs/architecture/agent-mail-and-workers.md`, `docs/architecture/data-files.md`, `docs/agent-messaging.md`.

---

### Task 1: Store: a side that is gone

**Files:** Modify `src/server/agentMailStore.js`; Test `test/agentMailStore.test.js`.

**Interfaces:**
- Produces: `store.sideGone(threadId: string, side: 'starter' | 'peer'): boolean`. True when it set the flag; false for an unknown thread, a side that is neither word, or a side already gone (nothing is written then). A stored participant is `{ boxId, session }` or `{ boxId, session, gone: true }`.

- [ ] **Step 1: Failing tests**, in a new `describe('agentMailStore: a side that is gone')`:
  - `sideGone(id, 'peer')` returns true; `thread(id).peer` is `{ boxId, session, gone: true }` and `thread(id).starter` has no own `gone`; a second call returns false.
  - After the store's writes settle, a second store on the same directory reads the flag back.
  - `sideGone('t-nope', 'peer')`, `sideGone(id, 'other')` return false and change nothing.
  - A thread file whose participant has `gone: false`, or `gone: 'yes'`, is not loaded (as any invalid thread file).
  - `createThread({ starter: { ...O, gone: true }, peer })` stores a starter with no `gone`.
- [ ] **Step 2:** `npx vitest run test/agentMailStore.test.js` fails on `sideGone is not a function`.
- [ ] **Step 3:** Implement. `validThread` uses a thread-only participant test: `isParticipant(p) && (!Object.hasOwn(p, 'gone') || p.gone === true)`. `cleanParticipant` is unchanged. Add a paragraph to the file's header.
- [ ] **Step 4:** The file's tests pass.
- [ ] **Step 5:** Commit `feat(mail): a thread side can be marked gone`.

### Task 2: Starter: report a start

**Files:** Modify `src/server/agentWorkers.js`; Test `test/agentWorkers.test.js`.

**Interfaces:**
- Produces: `createAgentWorkers({ …, onStarted = null })`. `onStarted(boxId: string, session: string)` is called once per start whose script answered `started`, after the answer and before `start` resolves; its return value is ignored.

- [ ] **Step 1: Failing tests:** a start that answers `started` calls it once with `(box.id, 'worker-api-1')`; an `exists` then `started` pair calls it once, with the second name; `no-dir`, `worker-cap` and a failed script never call it; an `onStarted` that throws leaves `start` resolving `{ ok: true, session }` and logs one line.
- [ ] **Step 2:** They fail (never called).
- [ ] **Step 3:** Implement in `startNow`, inside a try/catch that logs `[tmuxifier] agent workers: …`. Add the paragraph to the header beside `mailNames`.
- [ ] **Step 4:** The file's tests pass.
- [ ] **Step 5:** Commit `feat(workers): the starter reports each start`.

### Task 3: Hub: the new holder is no side

**Files:** Modify `src/server/agentMailHub.js`, `src/server/index.js`, `test/helpers/agentMailHarness.js`; Test `test/agentMailHubWorkers.test.js`.

**Interfaces:**
- Consumes: `store.sideGone` (Task 1), `onStarted` (Task 2).
- Produces: `hub.workerStarted(boxId: string, session: string): void`, synchronous, never throws, a no-op unless `isWorkerSession(session)`.

- [ ] **Step 1: Failing tests**, in a new `describe('agentMailHub: a worker name handed out again')` on a harness with workers on box `b` (as the idle-close block builds it):
  - **peer side:** O sends `--fresh`, the worker `worker-api-1` takes the task, replies with a file and its session is killed on the bench; two looks `NOTE_GONE_MS` apart close the thread `worker ended`; O reads it (nothing is live). A second `--fresh` send gets `worker-api-1` again. Then `hub.read(W, oldThread)` and `hub.fetchFile(W, fileId)` are refused with `refusalText('not-a-participant')`, `store.thread(old).peer.gone` is `true`, `hub.read(O, oldThread)` is ok and `hub.fetchFile(O, fileId)` is ok.
  - **starter side:** a worker that started a thread to `billing/main` (W as starter, B replied with a file), ended, name handed out again: the new holder's `read` and `fetchFile` are refused; B's `read` is ok.
  - **after a restart:** `w.makeHub()` on the same store refuses the new holder's `read` of the old thread.
  - **the new thread works:** the second send's own thread is delivered to the new holder's waiter, and `read` by it is ok.
  - **an open thread at hand-out:** with a thread open to `worker-api-1` and no session of that name on the bench, `hub.workerStarted('b', 'worker-api-1')` closes it `worker ended` and marks the peer gone.
  - **not a worker name:** `hub.workerStarted('b', 'main')` changes no thread.
  - **stale `not-mail`:** an operator-started `worker-api-1` whose idle close answered `not-mail` is killed and the name is handed to a mail-started worker before any look; that worker is closed after its idle time.
- [ ] **Step 2:** They fail (`workerStarted is not a function`; the reads succeed).
- [ ] **Step 3:** Implement: `sideOf` skips `thread[side].gone === true`; `indexNaming` skips a gone side; `workerStarted` as the spec's "The hub" section orders it (live threads end through `workerGone` first, then every side naming the name is marked, the thread leaves `naming` and `pending` for that name, then the name's `quietSince`, `notMail`, `attachedAt`, `closeFailed` entries and its gone hold are cleared); export it. Header: the `caller` list line and a paragraph under "A worker that is gone".
- [ ] **Step 4:** Wire it: `index.js` `onStarted: (id, session) => agentMail?.hub.workerStarted(id, session)`; the harness `onStarted: (id, session) => h.hub?.workerStarted(id, session)`.
- [ ] **Step 5:** `npx vitest run test/agentMailHub*.test.js test/agentWorkers*.test.js test/agentMailStore.test.js` passes.
- [ ] **Step 6:** Commit `fix(mail): a reused worker name is no side of the old worker's threads`.

### Task 4: Docs and the full suite

**Files:** `CLAUDE.md`, `AGENTS.md`, `docs/architecture/agent-mail-and-workers.md`, `docs/architecture/data-files.md` (if it lists thread fields), `docs/agent-messaging.md`.

- [ ] **Step 1:** The worker rule in `CLAUDE.md` and `AGENTS.md` gains one sentence: when a name is handed out again, the threads that named its last holder name nobody on that side. The area file gets `workerStarted`, `onStarted` and `sideGone`. The guide's limits list gets the spec's three limits.
- [ ] **Step 2:** `npm test` (typecheck + vitest) passes, apart from failures that also fail on `main`.
- [ ] **Step 3:** Commit `docs(mail): a reused worker name and the old worker's threads`.
- [ ] **Step 4:** Stop. Deploying the candidate to the live app, merging and the release checklist run only on the operator's word.
