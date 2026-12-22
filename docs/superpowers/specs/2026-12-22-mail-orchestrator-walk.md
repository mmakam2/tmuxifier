# Long work over agent messaging: live walk

Date: 2026-12-22. Record of the runs in `../plans/2026-12-22-mail-orchestrator.md` (Task 6) against
the design in `2026-12-22-mail-orchestrator-design.md`.

## Setup

- A private Tmuxifier from this branch, on its own port and data folder. Two throwaway "boxes"
  (`orders`, `billing`) on the test box: each its own `sshd`, home folder and tmux server, with a
  setup job run from the branch, so the hook, `tmx`, skill and plugin were the branch's.
- Receivers: Claude Code 2.1.355 on Opus 5.6 at medium effort, `--permission-mode auto` unless said
  otherwise, and OpenCode 2.3.2 on a free model. The sender was a script running the real `tmx` from
  a pane with a hand-written agent state, so that the timing was the receiver's alone. No test
  looked at whether an agent chooses `--model` by itself when it sends.

## Runs

| # | Case | Runs | Outcome |
|---|---|---|---|
| 1 | Five scripts of 55 s each, "How is it going?" at 75 s | 3 | **Pass, 3 of 3.** "Started" 5 to 6 s after the send, naming the model and effort. The question answered 3 to 4 s after it was asked, from the progress file. One report, checked, with the right sum |
| 2 | A one-line question | 2 | **Pass.** Answered in 3 to 4 s, no subagent |
| 3a | Fixed steps, no model asked for | 9 | **Pass.** `haiku`, `low` in every subagent call |
| 3b | A bug with an unclear cause | 5 | **Failed first, 0 of 2; 3 of 3 after a change of wording.** See finding 1. After it: own model (Opus), `high` |
| 4a | `--model sonnet --effort high` on fixed steps; `--model haiku --effort low` on the bug | 3 + 1 | **Pass.** The subagent call and the model its transcript names are what was asked for |
| 4b | `--fresh --model haiku --effort low` | 3 | **Pass.** `claude --model haiku --effort low`, and the worker names Haiku as its model |
| 5 | A second task that changes the same project, sent while the first runs | 2 | **Pass.** "Accepted and queued" within 10 s, begun only after the first was reported, by the same subagent (`SendMessage`), both reported |
| 6 | Default permission mode, the subagent at a dialog | 2 | **Pass.** The pane reads blocked, `tmx who` says `blocked`, the sender reads `waiting on its operator`; after the answers it reads working, the waiting question is answered, and the report arrives |

## Findings, and what changed

1. **A debugging task was done in the main turn.** Both first agents called the fix "short enough to
   do here", worked 2.5 minutes or more in one turn, never said they had started, and could not
   have answered. `DELEGATE` and the skill now name debugging, building and testing as long work.
   Three of three delegated after it.
2. **"Started" silenced the notes.** A reply ends the watch over the lead's message, so a session
   that died, or went quiet, after its "started" left the lead waiting with nothing to wake it. With
   this feature that is the usual order of things, and the design did not see it. New:
   `tmx reply --progress`, which the skill and `DELEGATE` ask for. Such a reply does not end the
   watch, the lead's line reads `no report yet`, and the thread does not count as finished.
3. **The main agent repaired a small model's work in its own turn** for more than three minutes (case
   4a on the bug). The skill now says to hand it to a subagent one row down, and to run a check that
   takes minutes in the background.
4. **An approved command reads blocked until it ends** (known behaviour of the hook: nothing tells it
   that a dialog was answered). For a subagent it means that messages wait as long. In the guide.
