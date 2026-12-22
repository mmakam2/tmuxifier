# A box that stays answerable while it works: design

Status: approved by the operator on 2026-12-22, with one addition, section 6: the agent that sends
the work may also choose the model and effort on the receiving side. The direction (an orchestrator
per box that hands long work to subagents inside its own session, and picks each one's model and
effort) is the operator's.

## Intent

An agent given long work over agent messaging cannot answer the agent that gave it: it is mid-turn
until the work is done. The lead asks "how is it going?" and hears nothing. The box's main agent
should take the request, hand long work to a background subagent, end its turn, and stay free to
answer, while the subagent runs on a model and effort that fit the work.

## What was measured (one trial, Claude Code 2.1.354, two delegating sessions and one control)

- Told to delegate, a session replied "started" in 5-7 s and ended its turn in 16-17 s. The control
  was busy for 322 s and read the question at 326 s.
- The question still stayed queued for the delegating sessions. A turn that ends with a subagent
  running is written `working:prompt`, the same as a running turn, and mail goes only to a `ready`
  pane. With the marker set by hand, the question arrived in 1 s and was answered in 4-5 s; the
  subagent carried on and its result was right.
- The session could not say how far the work was: a subagent reports only at the end.

## Goals

- Mail reaches an agent whose turn is over, also while its subagent or background shell runs.
- An agent given long work replies that it started, delegates, answers questions, and sends one
  checked final report.
- It picks a model and an effort for each subagent.
- The agent that sends the work can choose them for the receiving side.
- "How is it going?" gets a real answer.

## Non-goals

- Subagents for work the operator types in the pane. The rules are for work that arrives by message.
- New tmux sessions. Workers already do that, and stay the choice for independent work.
- A Tmuxifier setting for models, or a list of subagents in the web app.
- Codex, pi and agy, which take no agent mail.

## Anti-goals

- Handing mail to a pane in the middle of a turn, or while a dialog is open in it.
- A pane that reads finished while its subagent works: no early "done" notification, and no idle
  close of a worker.
- Running up cost unasked: the orchestrator never picks a model above the session's own by itself.
- Anything a lead typed reaching a shell, or anything being typed into a running agent.

## Approaches

1. **A new cause on the marker, `working:delegated` (chosen).** The state stays `working`, so the
   dashboard, notifications, the app and the worker idle close behave as today. Only mail delivery
   learns that this kind of working can take a message.
2. **A fourth state.** Cleaner to read, but every consumer (web, Android app, MCP, health history)
   must learn it, for nothing the operator would see.
3. **Write `ready` when the turn ends.** No new vocabulary, but it brings back the false "done"
   notifications the background-work gate was built to stop, and lets a worker be closed mid-task.

## Design

### 1. The marker (`tmuxifier-agent-hook.sh`, `status.js`)

- `stop` with background work outstanding writes `working:delegated` in place of `working:prompt`.
  Everything that starts a turn overwrites it, as now.
- `delegated` joins `AGENT_MARK_CAUSES`.
- **A subagent's permission prompt survives the end of the main turn.** Today `stop` writes over it
  and the operator stops seeing `blocked`. With delegation that order becomes common. `stop` leaves a
  block that a subagent raised and records that the turn is over; when the block clears, the marker
  goes to `working:delegated`, not `working:unblock`.
- The busy tokens and their expiry stay as they are.

### 2. Delivery (`agentMailHub.js`)

- A pane takes mail when its marker is `ready`, or `working` with cause `delegated`. One function
  says so, and delivery and the status line both ask it.
- `blocked` still holds mail, a subagent's dialog included: it is open in that pane.
- A message such a pane can take reads `queued`, no longer `queued: ... is working`. `tmx who` shows
  the session as `working (can answer)`.
- The "ended its turn without replying" note is still not sent while a subagent runs.
- The load-bearing rule in `CLAUDE.md`/`AGENTS.md` ("only while that waiter's pane's marker reads
  `ready`") is rewritten to match.

### 3. OpenCode (`tmuxifier-opencode-agent.js`)

The plugin derives the same cause when the session is not executing but a child session or shell is,
and holds its wait in that state. **Not verified:** that OpenCode has subagents that outlive the
parent's turn, and that a queued item starts a turn then. The first task checks both on the test box.
If either fails, this part ships only as far as it holds, and the guide says so. OpenCode takes a
subagent's model from its definition, as far as is known, so rule 6 below is worded "if your tools
let you".

### 4. What the agent is told

The wake text of a task and of a follow-up (the peer's side only) gains one sentence: work of more
than a minute or two goes to a background subagent so the agent stays free to answer, and the
`tmuxifier-mail` skill says how. The skill gains a section, "Work that takes a while", and its
description says it also covers work received. The rules:

1. **Short work: do it yourself.** Up to a minute or two, or when the answer depends on this
   conversation.
2. **Longer work:** reply that it started, saying what runs and on which model and effort. Start a
   background subagent, then end the turn. Do not wait for it.
3. **Brief it fully.** It sees this machine's rules but not the conversation or the message. Give it
   the task, the limits, and what to hand back. It does not use `tmx`: only the main agent replies.
4. **One writer per project.** Work that changes a project waits for the subagent already changing
   it. Read-only work may run beside it. A follow-up goes to the subagent that has the context.
5. **Progress file.** Give it a file outside the project (the session's scratchpad or the temp
   directory) in which it keeps what is done, what is left and what is in the way. Read it when asked.
6. **Model and effort**, below.
7. **Check, then report.** Look at the result yourself, then send one report.
8. Independent work that should outlive this session belongs to a new worker, which is the lead's to
   start (`tmx send --fresh`).

A box's own rules still win over all of this.

### 5. Model and effort

The skill asks for this explicitly, because Claude Code sets a subagent's effort per call only when
the operator or a skill says so. The choice follows how much judgement the work needs and what a
mistake would cost, never how long it takes:

| The work | Model | Effort |
|---|---|---|
| Fixed steps, nothing to decide: run, collect, list, convert | `haiku` | `low` |
| Well described, and a test or check shows whether it is right | `sonnet` | `medium` |
| Unclear cause, design, security, or hard to undo | the session's own (leave the model out) | `high` |

- **The session's own model is the ceiling** for the orchestrator's own choice. The operator chose it.
  The operator, the machine's own rules, or the agent that sent the work (section 6) can raise it.
- **In doubt, leave both out:** the subagent then runs on the session's defaults.
- **If a result fails the check, go one row down the table**, never the same choice twice.
- **If a model is refused, start again without one.** Boxes on the shared login token do not see
  every model.
- Names are aliases, never full model ids, so the table does not age with each release.

From the Claude Code docs: a per-call model beats the subagent's definition and
`CLAUDE_CODE_SUBAGENT_MODEL`; per-call effort needs 2.1.292; `CLAUDE_CODE_EFFORT_LEVEL` on a box
overrides it; an effort a model lacks drops to the nearest one below.

### 6. The sender chooses

`tmx send [--model haiku|sonnet|opus] [--effort low|medium|high] ...`, either or both, with or without
`--fresh`. What it does depends on where the message goes, because a model is set when an agent starts
and Tmuxifier types nothing into a running one:

- **The send starts a new agent:** the agent itself is started with them
  (`claude --model opus --effort high`).
- **The message goes to an agent already running:** that session keeps its own model. The message
  carries the choice, the wake text states it, and the agent gives it to the subagent that does the
  work. A short task it does itself runs on its own model.

- The words are lookup keys into two closed lists on the server. What reaches the start script is the
  list's own entry, never the sender's text. This widens the load-bearing rule "a lead names a box and
  at most a project" by two more keys, and nothing else about it.
- The choice may go above the receiving session's model, up to `opus` and `high`. `fable`, `xhigh` and
  `max` are not offered: they cost the most, and Fable needs usage credits. Only agents the operator
  allowed to message the box can ask.
- It is for the first message of a thread. Later parts say it in words.
- It is kept with the message, and shown by `tmx read` and in the Messages drawer.
- The skill gives the sender the same table, and the same advice: in doubt, leave both out.

## Rollout

Boxes need a setup rerun for the hook, `tmx`, the skill and the plugin. Until then a box behaves as today:
its mail waits while a subagent runs. The wake sentence comes from the server and applies at once.

## Testing

- Unit: marker parsing, the one delivery rule, status words, wording by side of the thread.
- Hook: replays of the recorded traces, which already hold a turn ending with a subagent running,
  plus the subagent-block order.
- Live on the test box, with real `tmx` mail: the trial again with no marker set by hand; a short
  question (it must not delegate); a mechanical task and a hard one (which model and effort were
  asked for, read from the session's transcript); a subagent stopped at a permission prompt; two
  tasks for one project; a sender's choice to a new agent and to a running one; OpenCode. Three runs of each, because these are habits, not code.

## Known limits

- Rules 1-8 are instructions. Agents follow them most of the time, not always.
- A subagent is expected to end with its session. The docs do not say, so the live test checks it.
- A box whose Claude Code does not know `--effort` cannot start an agent with one: the send's thread
  closes with "the new agent did not start".
- Past two hours a subagent's busy token expires and the pane can read finished while it still runs.
  Mail is unaffected.
