# A Box That Stays Answerable While It Works: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An agent given long work by message hands it to a subagent on a fitting model and effort, and still takes messages while it runs. The sender can choose the model and effort too.

**Architecture:** The hook marks "turn over, background work running" as `working:delegated`; one hub function lets such a pane take mail. The wake text and the skill tell the agent when and how to delegate. A sender's `--model`/`--effort` are lookup keys: launch flags for an agent the send starts, a line in the wake for one already running.

**Tech Stack:** POSIX sh (hook, `tmx`), Node ESM, TypeScript client, vitest, Playwright, the test box for the live walk.

**Spec:** `docs/superpowers/specs/2026-12-22-mail-orchestrator-design.md`

## Global Constraints

- The marker's state stays `working`; only the cause is new: `delegated`.
- `blocked` holds mail, always.
- Models: `haiku`, `sonnet`, `opus`. Efforts: `low`, `medium`, `high`. Closed lists, own-key or `includes` lookup; the start script receives the list's entry, never the sender's text.
- Mail is never typed into a terminal; no text goes to a running agent but through its waiter.
- Only the peer's side of a thread is told to delegate. No wording claims to override a box's own rules.
- The hook spends no new fork on the `unblock` fast path (marker not `blocked`).
- Box-side snippets run under sh, bash, zsh and dash.
- Work in the worktree; no `npm run build` in the main checkout; placeholders only (`orders`, `billing`); unreleased code goes to the test box only.

## Review Focus

- A main agent's own dialog (empty owner) when `stop` arrives: overwritten as today, never kept as a subagent's (Task 1).
- Two subagents, one blocked, the other finishing or calling tools: the block stays until its own agent clears it (Task 1).
- A session with one delegated pane that has no waiter: the sender reads `not listening`, not plain `queued` (Task 2).
- A stored `ask` this build does not know (edited file, later release rolled back): the field is dropped, the thread still loads (Task 3).
- A bare send with a choice that joins a start already under way: the choice goes to the subagent line, and is not reported as the new agent's own (Task 3).

---

### Task 1: The marker says "turn over, work running"

**Files:**
- Modify: `src/server/assets/tmuxifier-agent-hook.sh` (header, `cur_state`, `stop`, the block record, `unblock`), `src/server/status.js` (`AGENT_MARK_CAUSES`), `src/web/api.ts` (`AgentCause`)
- Modify: `docs/architecture/setup-and-agent-stacks.md`, `docs/architecture/status-and-health.md`
- Test: `test/agentPaneMarks.test.js`, `test/agentHooksReplay.test.js`, `test/agentHooksNestedReplay.test.js`, `test/agentMailWakeReplay.test.js`, `test/healthHistory.test.js`

**Interfaces:**
- Produces: marker `<session>:working:<epoch>:delegated:<pane>`; pane marks `{ state: 'working', cause: 'delegated' }`. `blocked/<key>` gains an optional second line, `over`: the main turn had ended when, or since, the block was raised.

- [ ] **Step 1: Write the failing hook tests** in `test/agentPaneMarks.test.js` with its `b.run(event, pane, json)` bench. Marker after each sequence:

| Sequence (`A`, `B` are subagent ids) | Marker |
|---|---|
| `subagent-start A`, `stop` | `working/delegated` |
| `pretool` with `run_in_background`, `stop` | `working/delegated` |
| `stop` with nothing running | `ready/stop` |
| `subagent-start A`, `stop`, resume `prompt` | `working/resume` |
| `subagent-start A`, `permission` from A, `stop` | `blocked/permission` |
| ... then `unblock` from A | `working/delegated` |
| `subagent-start A`, `stop`, `permission` from A, `unblock` from A | `working/delegated` |
| `subagent-start A`, `permission` from A, `unblock` from A (turn still running) | `working/unblock` |
| `subagent-start A`, `subagent-start B`, `permission` from A, `stop`, `unblock` from B, `subagent-stop B` | `blocked/permission` |
| `subagent-start A`, `permission` with no agent id, `stop` | `working/delegated` |
| `subagent-start A`, `permission` from A, `subagent-stop A`, `stop` | `ready/stop` |

- [ ] **Step 2: Change the pinned expectations** that a `Stop` with live background work writes `working/prompt` to `working/delegated`: `agentHooksReplay.test.js` line 35, `agentHooksNestedReplay.test.js` line 37, `agentMailWakeReplay.test.js` lines 28, 33 and 42 (fixture line numbers). A resume or prompt line keeps its value. Add to `test/healthHistory.test.js`: `deriveAgentState({ state: 'working', cause: 'delegated', ts: 5 }, 9)` is `'working'`, and `delegated` to `ready/stop` gives one done event.

- [ ] **Step 3: Run them.** `npx vitest run test/agentPaneMarks.test.js test/agentHooksReplay.test.js test/agentHooksNestedReplay.test.js test/agentMailWakeReplay.test.js test/healthHistory.test.js`. Expected: FAIL, `working/prompt` where `working/delegated` is expected.

- [ ] **Step 4: Implement.** `cur_state` also sets `CUR_CAUSE`. `stop`: with live tokens and a marker `blocked` whose record names a subagent (first line not empty), write `over` as the record's second line and exit 0 leaving the marker; with live tokens otherwise, `working/delegated`; else `ready/stop`. Writing a block for a subagent adds `over` when the marker was `working/delegated`, or already blocked with `over`. `unblock` by the owner writes `working/delegated` when the record says `over`, else `working/unblock`. Update the header's vocabulary and dispatch paragraphs.

- [ ] **Step 5: Run Step 3's command, then** `npx vitest run test/agentHook test/claudeAgentHooks test/agentPane test/status`. Expected: PASS.

- [ ] **Step 6: Commit** `feat(agents): a turn that ended with work still running says so`

### Task 2: Mail reaches a delegated pane

**Files:**
- Modify: `src/server/agentMailHub.js` (`paneReady`, `queuedStatus`, `who`, header), `CLAUDE.md`, `AGENTS.md` (the "never typed into a terminal" rule), `docs/architecture/agent-mail-and-workers.md`
- Test: `test/agentMailHubDelivery.test.js`, `test/agentMailHub.test.js`, `test/agentMailHubNotes.test.js`, `test/agentMailHubWorkers.test.js`

**Interfaces:**
- Consumes: pane marks with cause `delegated` (Task 1).
- Produces: `takesMail(mark) -> boolean` in `agentMailWatch.js`: `ready`, or `working` with cause `delegated`.

- [ ] **Step 1: Write the failing tests:**
  - `takesMail`: true for `ready/stop`, `ready/start`, `working/delegated`; false for `working/prompt`, `working/resume`, `working/unblock`, `blocked/permission`, `null`.
  - A message to a pane marked `working/delegated` with a held waiter is handed at once; one marked `working/prompt` holds it, and hands it when the marker becomes `working/delegated`.
  - Sent text for a delegated pane without a waiter: `queued: billing/main is not listening`.
  - `tmx who` row: `billing/main  working (can answer), listening`; `working/prompt` stays `working`.
  - Notes: a delivered message whose receiver stays `working/delegated` past `NOTE_ENDED_MS` earns no `turn-ended` note; it does 60 s after `ready/stop`.
  - Workers: an idle close is not started for a worker whose pane is `working/delegated`.
- [ ] **Step 2: Run** `npx vitest run test/agentMailHub test/agentMailWatch`. Expected: FAIL on the hand-off, the status and the `who` row; the notes and workers tests pass already (they pin what must not change).
- [ ] **Step 3: Implement.** `paneReady` asks `takesMail`. `queuedStatus` skips `queued-working` when a pane of the session is marked delegated, and falls to the waiter check. `who` words a `working` session with a delegated pane as `working (can answer)`.
- [ ] **Step 4: Rewrite the rule** in `CLAUDE.md` and `AGENTS.md`: "only while **that waiter's pane's** marker reads `ready`, or `working` with cause `delegated` (its turn is over and only background work runs); a running turn or a block keeps it `queued`".
- [ ] **Step 5: Run Step 2's command.** Expected: PASS.
- [ ] **Step 6: Commit** `feat(mail): a message reaches an agent whose subagent is still working`

### Task 3: The sender chooses a model and effort

**Files:**
- Modify: `src/server/agentWorkerRules.js`, `src/server/agentWorkers.js`, `src/server/agentMailListener.js`, `src/server/agentMailHub.js`, `src/server/agentMailStore.js`, `src/server/agentMailText.js`, `src/server/assets/tmuxifier-mail.sh`
- Modify: `src/server/server.js` (thread messages, if the view copies fields), `src/web/agentMail.ts`, `src/web/agentMailView.ts`, `src/web/main.ts`
- Modify: `CLAUDE.md`, `AGENTS.md` (the worker script rule), `docs/architecture/{agent-mail-and-workers,server-routes,data-files,web-client}.md`
- Test: `test/agentWorkerRules.test.js`, `test/agentWorkers.test.js`, `test/agentWorkerScript.integration.test.js`, `test/agentMailListener.test.js`, `test/agentMailHubWorkers.test.js`, `test/agentMailStore.test.js`, `test/agentMailText.test.js`, `test/agentMailTmx.test.js`, `test/agentMailRoutes.test.js`, `test/agentMailView.test.js`, `test/e2e/agentMail.spec.ts`

**Interfaces:**
- Produces, in `agentWorkerRules.js`: `AGENT_MODELS = ['haiku','sonnet','opus']`, `AGENT_EFFORTS = ['low','medium','high']` (frozen).
- `buildWorkerStartRemote({ ..., model, effort })` and `workers.start(box, { ..., model, effort })`; absent means no flag.
- `hub.send(caller, target, body, { fresh, files, model, effort })`.
- Stored on the message: `ask: { model?, effort?, via: 'launch' | 'subagent' }`, absent when neither was given. `store.addMessage(id, { ..., ask })`.
- `wakeText`/`renderInbox` items take `ask`; `askWords(ask) -> 'opus, high effort' | 'opus' | 'high effort'`.
- Listener fields `model`, `effort` on `POST /v1/threads`.

- [ ] **Step 1: Write the failing tests:**
  - Script: `{ model: 'opus', effort: 'high' }` launches `exec claude --model opus --effort high`; one alone gives one flag; neither gives today's bytes exactly; `model: 'fable'`, `'opus; id'`, `['opus']`, `'__proto__'` and `effort: 'max'` throw. The integration test runs the script with a `claude` stub that records its arguments, in every shell pairing.
  - Listener: a value outside the lists is 400 (`model is not one of haiku, sonnet, opus`); a repeated field is 400 as for others.
  - Hub: a send that starts a worker passes both to `workers.start` and stores `via: 'launch'`; to a running session it starts nothing and stores `via: 'subagent'`; a bare send joining a start under way stores `via: 'subagent'`; without either, no `ask`.
  - Store: `ask` survives a reload; a record with `ask: { model: 'gpt' }`, `ask: 'x'` or an unknown `via` loads with the field dropped and the thread kept.
  - Text: a `via: 'subagent'` task wake holds, after the task lines, `That agent asks for this work to run on opus, high effort: start your subagent with exactly that, for this work only.`; `via: 'launch'` adds no line; the starter's side never sees one. `tmx read` heads the message with `runs on opus, high effort` (launch) or `asked for opus, high effort` (subagent).
  - `tmx`: `--model`/`--effort` in any order with the other options, before the target; a missing or unlisted value and a repeat are one-line refusals with no request; after the target, `options come before the target`; a message text that merely starts with `--model` is still text.
  - Drawer: the message's head shows the same words as `tmx read`, by `textContent`.
- [ ] **Step 2: Run** `npx vitest run test/agentWorker test/agentMail`. Expected: FAIL on each new test, nothing else.
- [ ] **Step 3: Implement** in the order rules, starter, listener, store, hub, text, `tmx`, view. `workerFor` answers whether this send began the start.
- [ ] **Step 4: Update the rule** in `CLAUDE.md` and `AGENTS.md`: a lead names a box and at most a project, a model and an effort, each a lookup key; the launch line is built from the tables' own words.
- [ ] **Step 5: Run Step 2's command, `npm run typecheck`, and** `npx playwright test test/e2e/agentMail.spec.ts`. Expected: PASS.
- [ ] **Step 6: Commit** `feat(mail): tmx send --model and --effort`

### Task 4: What the agents are told

**Files:**
- Modify: `src/server/agentMailText.js` (`WORDING.task`, `WORDING.followup`, header), `src/server/assets/tmuxifier-mail-skill.md`
- Test: `test/agentMailText.test.js`, `test/claudeAgentMail.test.js`

**Interfaces:**
- Consumes: `ask` line placement (Task 3).
- Produces: `DELEGATE` constant, the line after the ask lines and before the answer line.

- [ ] **Step 1: Write the failing tests.** Task and follow-up wakes and inbox items hold `DELEGATE`; a report and a note do not. The skill holds the heading `## Work that takes a while`, and names every entry of `AGENT_MODELS` and `AGENT_EFFORTS` and no other model.

```js
export const DELEGATE = 'If this will take more than a minute or two, reply first that you have started, hand the work to a background subagent and end your turn: you can then still answer that agent while it runs. The tmuxifier-mail skill says how, and how to choose the subagent\'s model and effort.';
```

- [ ] **Step 2: Run** `npx vitest run test/agentMailText.test.js test/claudeAgentMail.test.js`. Expected: FAIL.
- [ ] **Step 3: Add the text.** The skill's description becomes: `Use when the operator asks you to consult, ask, check with, or hand work to the agent on another box (for example "ask billing which version it runs" or "have orders run its tests"), when you need an answer that only the agent on another machine has, or when a message from another agent gives you work. Sends and receives messages between coding agents through `tmx`.` New section after "Messages you receive":

```markdown
## Work that takes a while

While you are in the middle of a turn, no message reaches you. So when another agent gives you
work that takes more than a minute or two, stay free to answer it:

1. Reply that you have started, and say which model and effort the work runs on.
2. Start a background subagent for the work, then end your turn. Do not wait for it: its result
   starts a new turn for you.
3. When it finishes, check the result yourself, then send one report.

Do short work yourself, and work that depends on what was said in this session.

- The subagent knows this machine's rules, but not this conversation or the message. Tell it the
  whole task, its limits and what to hand back. It never uses `tmx`: you do the talking.
- Give it a progress file outside the project (your scratchpad or the temp directory) and have it
  note there what is done, what is left and what is in its way. When you are asked how it is
  going, read that file and answer from it.
- One subagent at a time may change a project. Work that only reads may run beside it. More of the
  same work goes to the subagent that already knows it.
- If your tools have no background subagents, do the work yourself and say so in your first reply.

### Choosing a model and effort

Choose both for every subagent you start for this work, by how much judgement it needs and what a
mistake would cost, never by how long it takes.

| The work | Model | Effort |
|---|---|---|
| Fixed steps, nothing to decide: run, collect, list, convert | `haiku` | `low` |
| Well described, and a test or check shows whether it is right | `sonnet` | `medium` |
| Unclear cause, design, security, or hard to undo | leave it out: your own model | `high` |

- If the message asks for a model or an effort, use exactly that.
- Otherwise never go above the model you run on yourself, unless this machine's rules say so.
- In doubt, leave both out: the subagent then runs as you do.
- If its result fails your check, go one row down the table. Do not repeat the same choice.
- If a model is refused, start the subagent again without one.

### Choosing for the agent you send work to

`tmx send --model <haiku|sonnet|opus> --effort <low|medium|high> <target> "text"`, either or both.
A new agent is started with them. An agent that is already running keeps its own model, and gives
yours to the subagent that does the work. Use the same table. In doubt, leave them out.
```

  Add both options to the Commands block.
- [ ] **Step 4: Run Step 2's command.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(mail): agents hand long work to a subagent and stay free to answer`

### Task 5: OpenCode

**Files:**
- Modify: `src/server/assets/tmuxifier-opencode-agent.js` (`deriveState`, the part's `ready`), `test/fixtures/README-opencode-2.3-event-trace.md` (facts)
- Test: `test/opencodeAgentReducer.test.js`, `test/opencodeAgentMail.test.js`, `test/opencodeAgentReplay23.test.js`

- [ ] **Step 1: Check on the test box, before any code,** on a scratch project and server: (a) does a subagent keep running after its parent's turn ends; (b) does an item queued with `delivery: 'queue'` start a turn of the idle parent then; (c) the same with a background shell; (d) can a subagent's model be chosen per call. Record the answers as facts in the fixture README.
- [ ] **Step 2: Decide from the facts.** Neither (b) nor (c) holds: change nothing, write "Claude Code only" into the guide (Task 6), and go to Task 6. Otherwise continue for the cases that hold.
- [ ] **Step 3: Write the failing tests:** a session not executing with a running shell or working child derives `working/delegated`; executing derives today's causes; a blocked child still derives `blocked`; the mail part holds a wait in `delegated` and posts the message then, and still drops it for a session that started executing.
- [ ] **Step 4: Run** `npx vitest run test/opencode`. Expected: FAIL on the new tests.
- [ ] **Step 5: Implement, run again.** Expected: PASS, with replay expectations changed only where a turn ended with a shell or child running.
- [ ] **Step 6: Commit** `feat(opencode): mail reaches a session whose background work still runs`

### Task 6: Guide, suite and the live walk

**Files:**
- Modify: `docs/agent-messaging.md` (who may answer when, the options table, `tmx who`, "Asking for a fresh worker", limits), `README.md` if its messaging section lists the options

- [ ] **Step 1: Update the guide,** with the setup rerun and the limits of the spec.
- [ ] **Step 2: Run the whole suite** as four parallel shards (`npx vitest run --shard=N/4`), `npm run typecheck`, and the mail, workers and rail browser specs. Expected: 0 failed.
- [ ] **Step 3: Walk it on the test box** with the branch's hook, `tmx`, skill and plugin, a private Tmuxifier instance and real mail, in auto mode; three runs each:
  1. A five-minute task, "how is it going?" at 75 s. Expected: started, answered within 15 s from the progress file, one checked report.
  2. A one-line question. Expected: answered with no subagent.
  3. A mechanical task and a hard one. Expected: the table's model and effort in the transcript's subagent call.
  4. `--model haiku --effort low` to a running agent (the subagent has them) and with `--fresh` (the session has them).
  5. Two tasks that change one project. Expected: the second waits.
  6. A subagent at a permission prompt (default mode). Expected: the pane reads blocked until answered, then working, and the sender reads `waiting on its operator`.
  7. The session is ended with a subagent running. Expected: recorded, whatever happens, and the guide says it.
- [ ] **Step 4: Fix wording from what the walk shows,** rerun the affected case, and record the results in `docs/superpowers/specs/2026-12-22-mail-orchestrator-walk.md`.
- [ ] **Step 5: Remove everything the walk put on the test box.**
- [ ] **Step 6: Commit** `docs(mail): long work, subagents and choosing a model`
