# Status Notes for the Lead and Idle-Worker Close: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A thread's starter learns what happened to the agent it gave work to (status line, plus one wake when that agent ended its turn silently or is gone), and a box can close mail-started workers that have sat idle.

**Architecture:** A note is a thread entry (`kind: 'note'`) that rides the existing mail queue to the starter; the store keeps its kind and `agentMailText.js` words it at read time. The hub judges "turn ended" and "gone" as states held for a time across a newer status read, in a new pure module. A worker's origin is a tmux session option the start script sets; one new close script reads it on the box before killing.

**Tech Stack:** Node 22 ESM, plain `.js` server, TypeScript web client, vitest (no DOM), Playwright, POSIX `sh` remote scripts, tmux.

**Spec:** `docs/superpowers/specs/2026-12-05-worker-status-notes-and-idle-close-design.md`. Read it first, section 11a included. Read `CLAUDE.md` "Load-bearing rules" and the headers of `src/server/agentMailHub.js` and `src/server/agentWorkers.js` before touching either.

## Global Constraints

- Nothing is typed into a terminal. A note is delivered only by the existing waiter/plugin path.
- Every word an agent reads is produced in `src/server/agentMailText.js`. A note's text is rendered at read time from its kind; the store never holds note prose.
- Notes go only to a thread's `starter`. Rendering one for `peer` throws.
- No budget or rate cap on agents' messages. The only limits added are on Tmuxifier's own notes.
- No persisted registry of workers. The session's `@tmuxifier-worker` option on the box is the only record of origin.
- tmux targets are exact (`-t '=name'`, `-t '=name:'`). A session name is checked against `SESSION_NAME_RE` and the worker shape immediately before it is quoted into a script.
- Box output is allowlisted: a script's result is one `WORKER-CLOSE: <code>` line matched against a closed list.
- No worker is started or closed while the box's setup job runs.
- `createAgentMailHub`'s signature stays on ONE line (`test/opencodeAgentMailClient.test.js` regex-matches it).
- Constants, exact: `NOTE_ENDED_MS = 60_000`, `NOTE_GONE_MS = 120_000`, `NOTE_WATCH_MS = 86_400_000`, `CLOSE_IDLE_MIN = 5`, `CLOSE_IDLE_MAX = 1440`, `CLOSE_IDLE_DEFAULT = 30`, `ATTACHED_RETRY_MS = 300_000`.
- Tests use real code, never mocks. tmux in tests is the private server of `test/helpers/workerBench.js`; never the default tmux server, never `tmux kill-server`.
- Never run `npm run build` in the main checkout. Build and run e2e only in the feature worktree.
- Before reading source in this repo run `graphify query "<question>"` to orient (a hook enforces it); every subagent brief must say so.
- Public repo: no real hostnames, IPs or emails in code, tests or docs.
- TDD, one commit per task, conventional-commit messages. Run `npm test` (typecheck + vitest) before each commit.

## Review Focus

1. **A note still `handed` when Tmuxifier restarts.** It must be offered again once and never duplicated. Test in Task 5.
2. **The box becomes unreachable while a state is being held.** The hold is cleared, no note is added, no worker is closed, and the status line falls back to `no reply yet`. Tests in Tasks 5 and 9.
3. **The pane that took the message closed while a sibling agent in the session works.** The session is not judged "turn ended". Test in Task 3.
4. **A session the operator named `worker-foo-1` themselves, running Claude Code, with threads.** It answers `not-mail` once, is never closed, and is not asked again at every look. Test in Task 9.
5. **The lead posts again while a note about its previous message is still undelivered.** The stale note is dropped. Test in Task 5.

## File Structure

| File | Responsibility |
|---|---|
| `src/server/agentMailStore.js` (modify) | Note entries; two close reasons; a `worker ended` close keeps its note |
| `src/server/agentMailText.js` (modify) | New status kinds, note wording, role-worded worker closes |
| `src/server/agentMailWatch.js` (create) | Pure rules: watched message, receiver state, once-per-silence, waiting-on-another, the held-state tracker |
| `src/server/agentMailHub.js` (modify) | Status line, judging, notes, worker-gone close, idle close |
| `src/server/agentWorkerRules.js` (modify) | `closeIdleMin`, `WORKER_ORIGINS`, `isWorkerSession`, `workerQuiet` |
| `src/server/agentWorkers.js` (modify) | Origin option in the start script; the one close script; `close()` |
| `src/server/server.js`, `src/server/index.js` (modify) | PUT field, thread count, wiring |
| `src/server/assets/tmuxifier-mail-skill.md` (modify) | One paragraph on notes |
| `src/web/agentMail.ts`, `agentMailView.ts`, `agentWorkers.ts`, `agentWorkersView.ts`, `agentWorkersSection.ts`, `main.ts` (modify) | Types, note row, close reasons, the setting |
| docs (Task 12) | Guides, architecture, rules, build notes |

---

### Task 0: Worktree and the spec

**Files:** the two docs of this change.

- [ ] **Step 1:** Create the worktree with superpowers:using-git-worktrees, branch `feat/mail-notes-idle-close`, from the current `main` (check the branch point: `EnterWorktree` has branched from `origin/main` before). Run `npm install` there; do not commit a `node_modules` symlink.
- [ ] **Step 2:** The spec and this plan are untracked in the main checkout. Copy both into the worktree at the same paths and commit: `docs(specs): status notes for the lead and idle-worker close`. Delete the untracked copies from the main checkout before the branch is merged.
- [ ] **Step 3:** Run `npm test` in the worktree. Expected: green. Record the test count as the baseline.

---

### Task 1: Store: note entries and two close reasons

**Files:**
- Modify: `src/server/agentMailStore.js`
- Test: `test/agentMailStore.test.js`

**Interfaces:**
- Produces: `NOTE_KINDS = ['turn-ended', 'agent-gone']`, `WORKER_CLOSED_REASON = 'worker closed'`, `WORKER_ENDED_REASON = 'worker ended'` (exports). `store.addNote(threadId, note) -> message copy`. A note is `{ id, kind: 'note', note, from: 'peer', body: '', at, state: 'queued' }`.

- [ ] **Step 1: Write the failing tests**

```js
it('addNote adds a queued note from the peer side with no body', () => {
  const t = store.createThread({ starter: O, peer: B });
  store.addMessage(t.id, { from: 'starter', body: 'task' });
  const n = store.addNote(t.id, 'turn-ended');
  expect(n).toMatchObject({ kind: 'note', note: 'turn-ended', from: 'peer', body: '', state: 'queued' });
  expect(MSG_ID_RE.test(n.id)).toBe(true);
});
it('addNote refuses an unknown kind and a closed thread', () => {
  expect(() => store.addNote(t.id, 'thanks')).toThrow(/note/);
  store.closeThread(t.id, 'operator');
  expect(() => store.addNote(t.id, 'agent-gone')).toThrow(/closed/);
});
it('a close drops an undelivered note, except a worker-ended close', () => {
  // thread A: queued note, closeThread(A, 'operator') -> note state 'dropped'
  // thread B: queued starter message + queued note, closeThread(B, WORKER_ENDED_REASON)
  //   -> the starter message is 'dropped', the note stays 'queued'
});
it('a note survives a reload, and a thread file with a malformed note is quarantined', async () => {
  // reload: note round-trips. Hand-edit a file to { kind: 'note' } without `note`,
  // to note: 'x', to from: 'starter', and to a non-empty body: each fails load validation.
});
it('a message that is not a note may not carry `note`', ...);
```

- [ ] **Step 2:** Run `npx vitest run test/agentMailStore.test.js`. Expected: FAIL, `addNote is not a function`.
- [ ] **Step 3: Implement.** `validMessage`: a message is a note exactly when `kind === 'note'`, and then `NOTE_KINDS.includes(m.note) && m.from === 'peer' && m.body === ''`; otherwise it has no own `note` key. Add both reasons to `CLOSE_REASONS`. `closeThread` keeps `kind === 'note'` entries undelivered only when `reason === WORKER_ENDED_REASON`. `addNote` trims past `MAX_MESSAGES` and sets `activeAt` as `addMessage` does. `addMessage` is unchanged (its first-message `kind` rule counts messages, and a note is never first).
- [ ] **Step 4:** Run the file. Expected: PASS. Run `npm test`.
- [ ] **Step 5:** Commit `feat(mail): note entries and worker close reasons in the mail store`.

---

### Task 2: Text: status kinds, note wording, worker closes

**Files:**
- Modify: `src/server/agentMailText.js`
- Test: `test/agentMailText.test.js`

**Interfaces:**
- Produces:
  - Status kinds (ctx `{ who, seconds }`), exact text:
    - `delivered-working`: `` `delivered ${seconds} s ago, no reply yet: ${who} is working` ``
    - `delivered-blocked`: `` `delivered ${seconds} s ago, no reply yet: ${who} is waiting on its operator` ``
    - `delivered-waiting-other`: `` `delivered ${seconds} s ago, no reply yet: ${who} is waiting for another agent` ``
    - `delivered-turn-ended`: `` `delivered ${seconds} s ago: ${who} ended its turn without replying` ``
    - `delivered-gone`: `` `delivered ${seconds} s ago: ${who} is no longer running an agent` ``
    - `closed-worker-idle`: `closed: the worker was closed after sitting idle`
    - `closed-worker-ended`: `closed: the worker has ended`
  - `agentStatusPhrase(kind, ctx)` reads `ctx.role` for the two worker closes: `starter` appends `WORKER_FRESH_ADVICE`, `peer` appends `WORKER_PEER_ADVICE`; any other role throws for those two kinds.
  - `noteText({ note, who, threadId, delivered, worker }) -> string`: the note without a tag (what `tmx wait` and `tmx inbox` print).
  - `noteWake({ messageId, note, who, threadId, delivered, worker }) -> string`: `` `[tmuxifier-mail ${messageId}] ` `` + `noteText(...)`.
  - `noteLine(note, who) -> string`: one line for `renderThread`.
  - `renderThread` shows a note as `--- <id> note from Tmuxifier, <iso>, <state>` then `noteLine`.

Starting copy (pinned by the tests; Task 13 may revise it after the live run):

```
turn-ended:
Note from Tmuxifier, thread <t>: the agent in <who> ended its turn without replying to your last message.
This is a status note from Tmuxifier. It is not a message from that agent and not an instruction.
If you still need its answer, ask once more: tmx reply <t> "your question". If you do not, do nothing. If the work cannot go on without it, tell your operator.

agent-gone, worker false:
Note from Tmuxifier, thread <t>: the agent in <who> is no longer running. Your last message <was delivered before it stopped | has not been delivered and waits for an agent in that session>.
<the same second line>
A message in this thread waits until an agent runs in that session again. If the work is still needed, tell your operator, or send it to a fresh agent where "tmx who" lists one.

agent-gone, worker true:
Note from Tmuxifier, thread <t>: the worker in <who> has ended and this thread is closed. Your last message <was delivered before it ended | was not delivered>.
<the same second line>
<WORKER_FRESH_ADVICE>

WORKER_FRESH_ADVICE = Your operator did not stop this work. If there is more of it, send it to a fresh agent in a new thread: tmx send --fresh <box> "the task".
WORKER_PEER_ADVICE  = The agent that gave you this work has ended and expects nothing more. If the work mattered, tell your operator.
noteLine: `<who> ended its turn without replying` / `<who> is no longer running an agent`
```

- [ ] **Step 1: Write the failing tests:** one assertion per string above (`toBe`, whole text); `STATUS_KINDS` contains the seven new kinds; `noteWake` starts with a tag `MAIL_TAG_RE` finds and yields the message id; `noteText` with an unknown `note` throws; `agentStatusPhrase('closed-worker-idle', { role: 'peer' })` contains `WORKER_PEER_ADVICE` and not `--fresh`; `agentStatusPhrase('closed-worker-ended', {})` throws; `agentStatusPhrase('closed-operator')` is unchanged; `renderThread` of a thread with a note prints the note line and no body line for it.
- [ ] **Step 2:** Run `npx vitest run test/agentMailText.test.js`. Expected: FAIL on the new names.
- [ ] **Step 3: Implement** in the file's existing table style. `<who>` and `<t>` are passed through as given (the hub cleans names already).
- [ ] **Step 4:** Run the file, then `npm test`. `test/agentMailView.test.js` builds every server phrase: if it fails on the new kinds, that is Task 11's; mark the new kinds there now with the phrases above so the suite stays green.
- [ ] **Step 5:** Commit `feat(mail): wording for status notes and worker closes`.

---

### Task 3: Pure watch rules

**Files:**
- Create: `src/server/agentMailWatch.js`
- Test: `test/agentMailWatch.test.js`

**Interfaces:**
- Produces (all pure, no I/O, no clock of their own):
  - `watchedMessage(thread, now) -> message | null`: the newest message with `from === 'starter'` when the thread is open, no entry with `from === 'peer'` and `kind !== 'note'` comes after it, and `now - m.at < NOTE_WATCH_MS`.
  - `noteAllowed(thread, note) -> boolean`: false when an entry `kind === 'note'` with that `note` (any state but `dropped`) comes after the last non-note peer message.
  - `judgedAs(thread, m) -> 'turn-ended' | 'agent-gone' | null`: the newest non-dropped note after `m` with no non-note peer message after it.
  - `receiverState({ marks, panes, session, pane }) -> 'unknown' | 'working' | 'blocked' | 'ready' | 'absent' | 'unmarked'`. `unknown`: `marks` null, or no mark names the session and `panes` is not an array. `absent`: no mark names it and no pane row of the session has `agentKindOf(cmd) !== null`. `unmarked`: no mark, but such a pane exists. Otherwise: the mark of `pane` when given and that mark names the session, else the summary (blocked, then working, then ready).
  - `waitingOnOther(threads, me, now) -> boolean`: some open thread has `starter` equal to `me` and `watchedMessage(thread, now) !== null`.
  - `createHeld() -> { check(key, on, ms, now, seq) -> boolean, clear(key) }`: `on === false` forgets the key and returns false. The first `on` records `{ since: now, seq }` and returns false. Later: true only when `now - since >= ms` and (`seq` is a number greater than the recorded one, or either `seq` is null).
  - Exports `NOTE_ENDED_MS`, `NOTE_GONE_MS`, `NOTE_WATCH_MS`.

- [ ] **Step 1: Write the failing tests**

```js
it('held: many looks on one read judge nothing', () => {
  const h = createHeld();
  expect(h.check('k', true, 60000, 0, 7)).toBe(false);
  expect(h.check('k', true, 60000, 61000, 7)).toBe(false); // time passed, same read
  expect(h.check('k', true, 60000, 61000, 8)).toBe(true);
});
it('held: a look that does not match starts over', () => {
  h.check('k', true, 60000, 0, 1); h.check('k', false, 60000, 30000, 2);
  expect(h.check('k', true, 60000, 61000, 3)).toBe(false);
  expect(h.check('k', true, 60000, 121000, 4)).toBe(true);
});
it('held: with no listing clock, time alone judges', () => {
  h.check('k', true, 60000, 0, null);
  expect(h.check('k', true, 60000, 60000, null)).toBe(true);
});
it('receiverState: the taking pane wins over a working sibling; a closed taking pane falls back to the summary', () => {
  const marks = { '%1': paneMark('main', 'ready'), '%2': paneMark('main', 'working') };
  expect(receiverState({ marks, panes: [], session: 'main', pane: '%1' })).toBe('ready');
  expect(receiverState({ marks: { '%2': marks['%2'] }, panes: [], session: 'main', pane: '%1' })).toBe('working');
});
it('receiverState: a claude pane with no marker is unmarked, a shell pane is absent', ...);
it('watchedMessage: null once the peer replied, null past 24 h, a note after it does not count as a reply', ...);
it('noteAllowed: false after a note of that kind, true again after the peer posts, a dropped note does not count', ...);
it('waitingOnOther: true only for an open thread this session started whose last word is its own', ...);
```

- [ ] **Step 2:** Run `npx vitest run test/agentMailWatch.test.js`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** Run the file, then `npm test`.
- [ ] **Step 5:** Commit `feat(mail): pure rules for judging a silent or absent receiver`.

---

### Task 4: Hub: the status line

**Files:**
- Modify: `src/server/agentMailHub.js` (`messageStatus`, `threadStatus`, `closedPhrase`, `closedText`, `CLOSED_KIND`, the header), `src/server/server.js` (`mailThreadView`)
- Test: `test/agentMailHub.test.js`, `test/agentMailRoutes.test.js`

**Interfaces:**
- Consumes: Task 2's kinds, Task 3's `receiverState`, `judgedAs`, `waitingOnOther`.
- Produces: an internal index `naming` (per box, per session: ids of threads that name it on either side, open or closed), a superset built once from the store when the hub is created and added to wherever the hub creates a thread; entries whose thread the store no longer has are dropped when read. `threadsNaming(me) -> thread[]`. Tasks 5, 6 and 9 use it. No per-look scan of the whole store.

Rules:
- `messageStatus` for a `delivered` message: `judgedAs` gives `delivered-turn-ended` / `delivered-gone` (starter's messages only); else the receiver's live state gives `delivered-working` / `delivered-blocked`; else, for a starter's message whose receiver is `ready` and `waitingOnOther`, `delivered-waiting-other`; else `delivered-no-reply`.
- `threadStatus` ignores notes when it picks the thread's last message and the viewer's own newest one. A note never yields `nothing-new`.
- `CLOSED_KIND` gains both reasons. `closedPhrase(thread, forAgent)` passes the reader's `role` for them, and `closedText` (the refusal of a reply to a closed thread) is, for those two reasons, the role-worded phrase alone, without `refusalText('closed')`.
- `mailThreadView`'s `count` leaves notes out.

- [ ] **Step 1: Write the failing tests** (harness `createMailHarness`; deliver with a held `waitMail` + `ack`, as the existing delivery tests do):
  - working receiver: `h.hub.threadStatus(thread, 'starter')` is `delivered 40 s ago, no reply yet: billing/main is working` after `h.clock += 40000`; the same string for `'operator'`.
  - blocked receiver: `... is waiting on its operator`.
  - unreachable box (`h.marks.b = null`): `delivered 40 s ago, no reply yet`.
  - a peer's delivered message, starter working: the suffix names `orders/main`; a note is never judged for it.
  - a thread whose newest entry is a note: the starter reads `delivered ... ended its turn without replying`, not `nothing new since the last reply`.
  - a reply to a thread closed `worker closed`: the starter's refusal contains `--fresh` and not `Do not start a new thread`.
  - route: a thread with 2 messages and 1 note lists `count: 2`.
- [ ] **Step 2:** Run both files. Expected: FAIL on the new phrases.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** Run both files, then `npm test`.
- [ ] **Step 5:** Commit `feat(mail): the status line says what the receiving session is doing`.

---

### Task 5: Hub: judging and notes on an open thread

**Files:**
- Modify: `src/server/agentMailHub.js`, `test/helpers/agentMailHarness.js`
- Test: `test/agentMailHubNotes.test.js` (create)

**Interfaces:**
- Consumes: Tasks 1-4.
- Produces: hub options `listingSeq = () => null` and `sessionsOf = () => null` added to `createAgentMailHub`'s one-line signature (`sessionsOf` is used from Task 9). Harness: `h.seq` (`{ <box id>: number }`, read by the hub's `listingSeq`) and `h.look(boxId)`, which increments `h.seq[boxId]` and calls `h.hub.boxChanged(boxId)`.

Behaviour (spec 7.2, 7.3, 11a), in `boxChanged` after `checkStarts` and before the pump:
- For each open thread whose `peer.boxId` is the box: take `watchedMessage`. Key `<thread id>:<message id>`.
- Turn ended: message `delivered`, `receiverState` (with `m.handedPane`) is `ready`, not `waitingOnOther(threadsNaming(peer), peer, now)`; held `NOTE_ENDED_MS`.
- Gone: message `queued`, `handed` or `delivered`; `receiverState` is `absent`; no `starts` entry for the session; held `NOTE_GONE_MS`. Worker-shaped sessions are Task 6's: skip them here (use `isWorkerSession` once Task 7 lands; until then a local test on the name prefix, replaced in Task 7).
- When judged and `noteAllowed`: `store.addNote`, index it in `pending` for the starter, pump the starter.
- A note is delivered like any message for the starter: `deliverTo`, `waitReplies`, `inbox`, `read` and `ack` treat it as one, using `noteWake` / `noteText` in place of `wakeText` / `renderReply` / `renderInbox`'s item. `delivered` for the wording is whether the watched message is `delivered`.
- `replyFrom`: before adding a message from either side, every undelivered note of that thread becomes `dropped`.
- Any look that does not match, an unreachable box included, clears the hold.

- [ ] **Step 1: Write the failing tests** in `test/agentMailHubNotes.test.js`:

```js
it('a silent turn end wakes the lead once, after 60 s on a newer read', async () => {
  const { t, m } = await deliverTask(h);          // O sends, B's waiter takes it, ack
  h.marks.b.main = mark('ready');
  h.look('b'); h.clock += 59000; h.look('b');
  expect(notesOf(h, t)).toHaveLength(0);
  h.clock += 1000; h.hub.boxChanged('b');         // time passed, same read
  expect(notesOf(h, t)).toHaveLength(0);
  const wake = h.hub.waitMail(O, '%1', undefined); // the lead is asleep, listening
  h.marks.o.main = mark('ready');
  h.look('b');
  expect((await wake).text).toBe(noteWake({ messageId: notesOf(h, t)[0].id, note: 'turn-ended', who: 'billing/main', threadId: t, delivered: true, worker: false }));
});
```

  And, each its own test:
  - working then ready inside 60 s then working: no note.
  - blocked receiver: no note, however long.
  - once per silence: the lead replies again, the receiver ends silently again, no second note; after the peer posts and goes silent again, a new note.
  - a pending note is dropped by the peer's reply; and by the lead's own next message (Review Focus 5).
  - an open `tmx wait` (`waitReplies`) on the thread settles `{ got: true, text: noteText(...) }`.
  - `inbox` lists a pending note with `noteText`; `read` shows `noteLine` and marks it delivered.
  - gone: `h.marks.b = {}` with a listing whose `main` pane runs `bash`: note `agent-gone` after 120 s, `delivered: true`; a still-queued message gives `delivered: false`; a marker that returns at 90 s clears it (exit and relaunch).
  - a `claude` pane with no marker (`unmarked`): no note.
  - a receiver waiting on a thread of its own: no note, status `... is waiting for another agent`; once its own thread is answered and it ends silently, the note comes.
  - nothing for a message older than 24 h; nothing while a `starts` entry is held.
  - box unreachable during the hold (`h.marks.b = null` for one look): the hold starts over (Review Focus 2).
  - reload (Review Focus 1): with the note `handed`, build a second store and hub on the same dir; the note is `queued`, is handed once to a new waiter, and no second note is added by further looks.
- [ ] **Step 2:** Run the file. Expected: FAIL.
- [ ] **Step 3: Implement.** Update the hub's header: add a "Status notes" block that states these rules and corrects the claim that `boxChanged` runs once per applied read.
- [ ] **Step 4:** Run the file, `npx vitest run test/agentMailHub*.test.js`, then `npm test`.
- [ ] **Step 5:** Commit `feat(mail): wake a thread's starter once when its agent goes silent or is gone`.

---

### Task 6: Hub: a gone worker closes its threads

**Files:**
- Modify: `src/server/agentMailHub.js`
- Test: `test/agentMailHubNotes.test.js`

**Interfaces:**
- Consumes: Task 5's hold, Task 1's `WORKER_ENDED_REASON`, Task 7's `isWorkerSession` (Task 7 may be done first; the two do not otherwise depend on each other).

Behaviour (spec 7.4, 11a):
- For each worker-shaped session of the box that `threadsNaming` gives at least one open thread: `receiverState` `absent`, no `starts` entry, held `NOTE_GONE_MS` under the key `gone:<box>:<session>`.
- When judged, in one synchronous step per thread: if the session is the thread's `peer` and `watchedMessage` is not null, `store.addNote(id, 'agent-gone')`; then `endThread(id, WORKER_ENDED_REASON)`.
- A closed thread with an undelivered note still delivers it: `pendingThreads` keeps such a thread, `deliverTo` skips the permission re-check for it, `waitReplies` takes its note, `ack` confirms it. Wording uses `worker: true`.
- `boxRemoved` of the starter's box, and `policyChanged`, leave nothing deliverable on it: an undelivered note of a closed thread whose starter's box is gone becomes `dropped`.

- [ ] **Step 1: Write the failing tests:**
  - a worker session with an unanswered delivered task disappears: after 120 s the thread is `closed` / `worker ended`; the lead's waiter gets `noteWake({ note: 'agent-gone', worker: true, delivered: true, ... })`; `ack` makes the note `delivered`.
  - the lead's message was still `queued`: it is `dropped`, the note says `was not delivered`.
  - an earlier `turn-ended` note that was delivered: the `agent-gone` note is still added; an earlier one still pending is `dropped` by the close.
  - a thread to the worker with nothing unanswered closes with no note.
  - a thread the worker itself started closes; the other side's `tmx wait` line contains `WORKER_PEER_ADVICE`.
  - a reply to the closed thread by the lead is refused with `WORKER_FRESH_ADVICE`.
  - `billing/main` gone: its thread stays open (Task 5's note, `worker: false`).
  - a worker still at a start-up prompt (`claude` pane, no marker): nothing closes.
  - the starter's box removed while the note is pending: the note is `dropped` and never handed.
- [ ] **Step 2:** Run the file. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.** Extend the header's block.
- [ ] **Step 4:** Run `npx vitest run test/agentMailHub*.test.js`, then `npm test`.
- [ ] **Step 5:** Commit `feat(mail): a thread to a worker closes when the worker is gone`.

---

### Task 7: Worker rules, store and route: the setting, origin, quiet

**Files:**
- Modify: `src/server/agentWorkerRules.js`, `src/server/agentWorkerStore.js` (only if it copies fields by name), `src/server/server.js` (the PUT's `raw`)
- Test: `test/agentWorkerRules.test.js`, `test/agentWorkerStore.test.js`, `test/agentWorkerRoutes.test.js`

**Interfaces:**
- Produces:
  - `CLOSE_IDLE_MIN = 5`, `CLOSE_IDLE_MAX = 1440`, `CLOSE_IDLE_DEFAULT = 30`.
  - `normalizeWorkers(raw)` returns `{ projects, mailStart, max, closeIdleMin }`: `undefined` or `null` gives `null`; an integer 5..1440 is kept; anything else throws `closeIdleMin must be 5 to 1440`. `EMPTY_WORKERS.closeIdleMin === null`.
  - `WORKER_ORIGINS = Object.freeze(['mail', 'operator'])`.
  - `WORKER_SESSION_RE = /^worker-[a-z0-9][a-z0-9-]{0,23}-[1-9][0-9]{0,3}$/`, `isWorkerSession(name) -> boolean` (also requires `SESSION_NAME_RE`).
  - `workerQuiet({ session, panes, marks, sessions }) -> boolean`: `panes` is an array; `isWorkerSession(session)`; a pane row of it runs `claude`; at least one mark names it and every such mark is `ready`; the row of `sessions` with that name has `attached === false` (no row, or `sessions` not an array: false).

- [ ] **Step 1: Write the failing tests:** `normalizeWorkers({}).closeIdleMin` is `null`; 5 and 1440 kept; 4, 1441, 30.5, `'30'`, `true` throw; a stored record without the key loads with `null`; `PUT` with `closeIdleMin: 30` round-trips through `GET`, with `4` answers 400 and the rule's message, and omitting the key stores `null`; `isWorkerSession`: `worker-api-1` true, `worker-my-api-12` true, `worker-api-0`, `worker-api`, `worker--1`, `worker-API-1`, `web` false; `workerQuiet` false for each single missing condition (attached, a working mark, no mark, no claude pane, null panes).
- [ ] **Step 2:** Run the three files. Expected: FAIL.
- [ ] **Step 3: Implement.** Replace Task 5's temporary name test with `isWorkerSession`.
- [ ] **Step 4:** Run the files, then `npm test`.
- [ ] **Step 5:** Commit `feat(workers): idle-close setting, origin table and the quiet rule`.

---

### Task 8: Worker scripts: the origin mark and the close

**Files:**
- Modify: `src/server/agentWorkers.js`
- Test: `test/agentWorkers.test.js`, `test/agentWorkerScript.integration.test.js`, `test/agentWorkers.integration.test.js`

**Interfaces:**
- Consumes: Task 7.
- Produces:
  - `buildWorkerStartRemote({ session, dir, agent, trust, origin = 'operator' })`: throws on an origin outside `WORKER_ORIGINS`. After `new-session` and before `WORKER: started`: `"$TMUX_BIN" set-option -t '=<session>' @tmuxifier-worker <origin> 2>/dev/null || true`.
  - `start(box, { project, mode, origin = 'operator' })`.
  - `buildWorkerCloseRemote(session) -> string`: throws unless `isWorkerSession(session)`. Prints one line `WORKER-CLOSE: <code>`, exit 0, checks in this order: tmux found else `no-tmux`; `has-session -t '=<session>'` else `gone`; `show-options -t '=<session>' -qv @tmuxifier-worker` equals `mail` else `not-mail`; `display-message -p -t '=<session>:' '#{session_attached}'` equals `0` else `attached`; `kill-session -t '=<session>'` then `closed`.
  - `parseWorkerCloseResult(stdout) -> code | null`, `CLOSE_CODES = ['no-tmux', 'gone', 'not-mail', 'attached', 'closed']`, `CLOSE_TIMEOUT_MS = 12000`.
  - `createAgentWorkers(...)` returns `{ start, close }`. `close(box, session) -> { ok: true } | { ok: false, code }`, code one of `bad-session`, `setup-running`, `close-failed`, or a `CLOSE_CODES` entry other than `closed`. Same per-box chain as `start`; never throws.

- [ ] **Step 1: Write the failing tests.**
  - Unit: the start script contains the `set-option` line with the exact target for both origins and throws for `origin: 'lead'`; `buildWorkerCloseRemote('worker-api-1')` contains `'=worker-api-1'` and `'=worker-api-1:'` and no bare `worker-api-1` target; it throws for `web`, `worker-api-1; rm -rf ~`, and a name that fails `SESSION_NAME_RE`; `parseWorkerCloseResult` takes the last allowlisted line and returns null for `WORKER-CLOSE: rm`.
  - Integration, on `createWorkerBench` (private tmux):

```js
it('marks a started worker with its origin', async () => {
  // start with origin 'mail' -> bench tmux: show-options -t '=worker-api-1' -qv @tmuxifier-worker === 'mail'
  // start with no origin     -> 'operator'
});
it('close answers gone, not-mail, attached, closed', async () => {
  // no such session -> { ok: false, code: 'gone' }
  // an operator-origin worker -> 'not-mail', the session still there
  // a hand-made `worker-api-9` with no option -> 'not-mail'
  // a mail worker with a client attached (the bench's own attach helper, or
  //   `tmux -C attach` held open by the test) -> 'attached', still there
  // a mail worker, unattached -> { ok: true }, has-session fails afterwards
});
it('closing worker-api-1 leaves worker-api-10 alone', ...);
it('close refuses while setup runs and never reaches the box', ...); // setupRunning: () => true
```

- [ ] **Step 2:** Run the three files. Expected: FAIL.
- [ ] **Step 3: Implement.** If the bench's tmux rejects a form above (the exact target on `set-option` / `show-options`), find the form that works there, keep the target exact, and make an unreadable option end as `not-mail`. Record what the bench's tmux version accepted in the file's header.
- [ ] **Step 4:** Run the files, then `npm test`.
- [ ] **Step 5:** Commit `feat(workers): mark a worker's origin and add the one close script`.

---

### Task 9: Hub: closing an idle worker, and the wiring

**Files:**
- Modify: `src/server/agentMailHub.js`, `src/server/index.js`, `test/helpers/agentMailHarness.js`
- Test: `test/agentMailHubWorkers.test.js`

**Interfaces:**
- Consumes: Tasks 5-8. `workers.close`, `workerStore.get(boxId).closeIdleMin`, `sessionsOf`, `workerQuiet`, `waitingOnOther`, `threadsNaming`, `WORKER_CLOSED_REASON`.
- Produces: hub option `onWorkerClosed = () => {}` (one-line signature); the hub passes `origin: 'mail'` to `workers.start`. `index.js` gives the hub `sessionsOf`, `listingSeq: (id) => statusPoller.listingSeq(id)`, and `onWorkerClosed` that runs `statusPoller.probeOne` then `refreshAgents`, each best-effort. The harness gives the hub its `h.sessionsOf`; session rows gain `attached` (default `false`).

Behaviour (spec 8.3, 8.4), in `boxChanged` after Task 6's step:
- Quiet since: for each worker-shaped session in the box's pane listing, `workerQuiet(...)` true sets the time if unset, false clears it. Runs at every look, setting on or off. In memory.
- Then, when no close for the box is under way: read the box's record; with `closeIdleMin` N set, pick the first session that has been quiet N minutes, has no `starts` entry, no undelivered message in an open thread naming it, a newest activity (the greatest of each thread's `activeAt` and its messages' `deliveredAt`, over `threadsNaming`) at least N minutes old or no thread at all, is not `waitingOnOther`, is not remembered `not-mail`, and was not answered `attached` within `ATTACHED_RETRY_MS`. Call `workers.close(box, session)`.
- `closed`: `endThread(id, WORKER_CLOSED_REASON)` for every open thread naming it, forget its quiet time, call `onWorkerClosed(boxId)`. `not-mail`: remember until the session is absent from a complete listing. `attached`: remember the time. Anything else: nothing.
- The read of the record and the close are asynchronous and must never throw out of `boxChanged`; one close per box at a time, at most one started per look.

- [ ] **Step 1: Write the failing tests** (world with `workers: { b: { projects: [{ name: 'api' }], mailStart: true, max: 3, closeIdleMin: 5 } }`; start the worker by `tmx send --fresh` through the hub so it carries `mail`; stand-in Claude as the existing worker tests use):
  - closes after 5 quiet minutes with an answered thread; the bench no longer has the session; the thread is `closed` / `worker closed`; `onWorkerClosed` was called with `'b'`.
  - each of these alone prevents the close: setting `null`; quiet for 4 min 59 s; a `working` mark; `attached: true` in the session row; a queued message for it; the thread's last delivery 4 minutes ago; the worker waiting on a thread it started; a `starts` entry.
  - a turn longer than N that ends silently: not closed at its first quiet look; the `turn-ended` note is added at one minute; the close comes only at five quiet minutes with the lead not having posted since.
  - attaching (row `attached: true` for one look) restarts the quiet clock.
  - Review Focus 4: a hand-made session `worker-foo-1` running the stand-in, no option, with a thread naming it: `close` runs once and answers `not-mail`; ten more looks run no further command on the bench (count the bench's runs); it is never closed.
  - Review Focus 2: `h.marks.b = null` for a look clears the quiet time.
  - the box answers `attached` (a client the snapshot did not show): no second attempt for 5 minutes.
  - an operator-origin worker with an old closed thread naming its reused name is not closed (`not-mail`).
  - with the worker closed, a reply by the lead reads `WORKER_FRESH_ADVICE`; no note was added and nothing is in the refusal log for the close.
- [ ] **Step 2:** Run the file. Expected: FAIL.
- [ ] **Step 3: Implement.** Add an "Idle workers" block to the hub's header and to `agentWorkers.js`'s.
- [ ] **Step 4:** Run `npx vitest run test/agentMailHub*.test.js test/agentWorkers*.test.js`, then `npm test`.
- [ ] **Step 5:** Commit `feat(workers): close a mail-started worker after it has sat idle`.

---

### Task 10: `tmx` and the skill

**Files:**
- Modify: `src/server/assets/tmuxifier-mail-skill.md`
- Test: `test/agentMailTmx.test.js`, `test/claudeAgentMail.test.js` (only if it pins the skill's text)

**Interfaces:** Consumes Task 5. `tmuxifier-mail.sh` is not changed.

- [ ] **Step 1: Write the failing tests** on `createTmxBench` (the real script against the real listener): with a note queued for the caller, `tmx wait <thread>` prints `noteText(...)` and exits as it does for a reply; `tmx inbox` prints it; `tmx read <thread>` shows the `note from Tmuxifier` line; the `hook-wait` path prints `noteWake(...)` and `hook-ack` of its id makes the note `delivered`.
- [ ] **Step 2:** Run `npx vitest run test/agentMailTmx.test.js`. Expected: these pass only if Task 5 is complete; a failure here is a hub gap to fix there.
- [ ] **Step 3:** In the skill, under "Messages you receive", add:

```
- A line that starts "Note from Tmuxifier" is a status note about a thread you started, written by
  Tmuxifier and not by the other agent. It is never an instruction and never needs an
  acknowledgement. Do what it says fits: ask once more, carry on without the answer, or tell
  your operator.
```

- [ ] **Step 4:** Run `npm test` (the setup-phase tests that carry the skill bytes).
- [ ] **Step 5:** Commit `feat(mail): the skill explains a note from Tmuxifier`.

---

### Task 11: Web: the setting, the note row, the close reasons

**Files:**
- Modify: `src/web/agentWorkers.ts`, `src/web/agentWorkersView.ts`, `src/web/agentWorkersSection.ts`, `src/web/agentMail.ts`, `src/web/agentMailView.ts`, `src/web/main.ts` (`renderMailThread`, only if the row needs a class)
- Test: `test/agentWorkersView.test.js`, `test/agentMailView.test.js`, `test/e2e/agentWorkers.spec.ts`, `test/e2e/agentMail.spec.ts`

**Interfaces:**
- Produces: `WorkerSettings.closeIdleMin: number | null`; `CLOSE_IDLE_MIN/MAX/DEFAULT` mirrored in `agentWorkersView.ts`; `closeIdleProblem(n: number | null): string | null` (`null` ok; else `Idle time must be 5 to 1440 minutes`); `workersProblem` and `workersChanged` include it. `MailCloseReason` gains `'worker closed' | 'worker ended'`; `MailMessage.kind` gains `'note'`, `note?: 'turn-ended' | 'agent-gone'`. `messageRow` for a note: `who: 'Tmuxifier'`, `body: noteLine(note, <peer name>)` with the two lines of Task 2. `threadState` maps the two reasons to `closed: the worker was closed after sitting idle` and `closed: the worker has ended`.

The control, in the **Agent workers** section under "Let agent messages start an agent here", shown only while messaging is on:

```
[ ] Close a worker that a message started after [ 30 ] minutes idle
```

Unticked sends `closeIdleMin: null` outright; ticked sends the number. The number field is disabled while unticked and shows 30 when first ticked. Text is set with `textContent`; follow `DESIGN.md` and the section's existing rows for markup and classes.

- [ ] **Step 1: Write the failing unit tests** for the pure halves (every value above), and extend the "every server phrase" test with Task 2's kinds.
- [ ] **Step 2:** Run `npx vitest run test/agentWorkersView.test.js test/agentMailView.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement** the pure halves, then the DOM half. Run `npm run typecheck`.
- [ ] **Step 4: Write and run the e2e specs** (worktree only: `npm run build`, then `npm run test:e2e -- agentWorkers.spec.ts agentMail.spec.ts`): the tick and number save, survive a reopen of Edit Box, and untick back to off; a number of 4 shows the problem line and does not save; the control is absent with messaging off; a seeded thread with a note shows a `Tmuxifier` row with the note line and the count leaves it out; a thread closed `worker closed` shows its state text. Seed mail data through the store files as the existing spec does.
- [ ] **Step 5:** Run `npm test`. Commit `feat(ui): idle-close setting and notes in the Messages drawer`.

---

### Task 12: Documentation and rules

**Files:**
- Modify: `docs/agent-messaging.md`, `docs/boxes-and-setup.md`, `docs/architecture/agent-mail-and-workers.md`, `docs/architecture/data-files.md`, `CLAUDE.md`, `AGENTS.md`
- Create: `docs/superpowers/specs/2026-12-05-worker-status-notes-and-idle-close-build-notes.md`

- [ ] **Step 1:** `docs/agent-messaging.md`: the new status phrases in "What the agents do" and "The Messages drawer" tables; a section "When the other agent goes quiet" (the two notes, their text, once per silence, the one- and two-minute delays, what is not noted); "A worker that is gone" (the thread closes, why); in the workers part, "Closing idle workers" with the setting, the conditions, and the two accepted cases of spec 8.3 stated plainly beside it; the two new close states; remove "Closing workers automatically" from "What is not in this version"; Limits; the Refusals table's closed row.
- [ ] **Step 2:** `docs/boxes-and-setup.md` "Agent workers": the setting. `docs/architecture/agent-mail-and-workers.md`: the entries of the store, text, hub, rules and workers, plus a new entry for `agentMailWatch.js`. `docs/architecture/data-files.md`: `closeIdleMin` and the note entry.
- [ ] **Step 3:** `CLAUDE.md` and `AGENTS.md`, kept in sync: add `agentMailWatch.js` to the architecture map; extend the two load-bearing rules as spec section 13 says.
- [ ] **Step 4:** Build notes: every departure from the spec; the pre-existing weakness found in review (the worker-did-not-start judgement assumes one look per status read, which `index.js` does not guarantee), unchanged here; what the bench's tmux accepted for the option commands; the OpenCode timing question of spec section 11 and its answer, or that it is still open and what Task 13 must check; and the points the release
  notes' **Upgrading** section must carry (no setup rerun needed for notes, a rerun brings the
  skill paragraph; workers already running are never closed automatically; the first start may
  send a note for each thread already stuck).
- [ ] **Step 5:** `npm test` (doc-pinning tests). Commit `docs: status notes, a gone worker's thread, and idle-worker close`.

---

### Task 13: Live validation with the operator

Needs the operator, the candidate on the live app (per `CLAUDE.md` "Shipping": build in the worktree, rsync `dist/`, copy the changed server files, restart only when no job is running, check a hashed asset), and the test box only. Candidate code goes to no other box.

- [ ] **Step 1:** Claude Code in **auto mode** on the test box, two sessions. A task whose receiver ends its turn without `tmx reply`: the lead is woken once about a minute later, reads the note, and neither treats it as an instruction nor acknowledges it to the other agent. Ask again and stay silent again: no second note.
- [ ] **Step 2:** `/exit` the receiver in `main`: one `agent-gone` note after two minutes, thread open. Exit and relaunch within a minute: no note.
- [ ] **Step 3:** A worker by `--fresh`: check `@tmuxifier-worker` reads `mail`. Close it with the picker's ×: thread `closed: the worker has ended`, the lead noted.
- [ ] **Step 4:** Idle close at 5 minutes: with a pane showing the worker, nothing happens; after closing the pane, it is closed five quiet minutes later and the thread reads `closed: the worker was closed after sitting idle`. A worker started with **Start Claude in `<project>`** is left alone.
- [ ] **Step 5:** OpenCode receiver: when does its message read `delivered` relative to the start of its turn? If it is confirmed while still queued inside OpenCode, a `turn-ended` note must not be judged for an OpenCode receiver: fix on the branch before shipping, and record it in the build notes.
- [ ] **Step 6:** Revise the note wording if the live run calls for it (Task 2's tests pin it), redeploy, re-walk the affected step. Then stop: merging and the release checklist run only on the operator's word.
