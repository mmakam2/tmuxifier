# Long work over agent messaging: live walk

Date: 2026-12-22. Record of the runs in `../plans/2026-12-22-mail-orchestrator.md` (Task 6) against
the design in `2026-12-22-mail-orchestrator-design.md`.

## Setup

- A private Tmuxifier from this branch, on its own port and data folder. Two throwaway "boxes"
  (`orders`, `billing`) on the test box: each its own `sshd`, home folder and tmux server, with a
  setup job run from the branch, so the hook, `tmx`, skill and plugin were the branch's.
- Receivers: Claude Code 2.1.355 on Opus 5.6 at medium effort, `--permission-mode auto` unless said
  otherwise, and OpenCode 2.3.2 on a free model. Except in case 8, the sender was a script running
  the real `tmx` from a pane with a hand-written agent state, so that the timing was the receiver's
  alone.

## Runs

| # | Case | Runs | Outcome |
|---|---|---|---|
| 1 | Five scripts of 55 s each, "How is it going?" at 75 s | 3 | **Pass, 3 of 3.** "Started" 5 to 6 s after the send, naming the model and effort. The question answered 3 to 4 s after it was asked, from the progress file. One report, checked, with the right sum |
| 2 | A one-line question | 2 | **Pass.** Answered in 3 to 4 s, no subagent |
| 3a | Fixed steps, no model asked for | 18 | **Pass.** `haiku`, `low` in every subagent call, counted in the transcripts |
| 3b | A bug with an unclear cause | 5 | **Failed first, 0 of 2; 3 of 3 delegated after a change of wording** (finding 1), on the agent's own model at `high`. Those three never reported: see "Not shown" |
| 4a | `--model sonnet --effort high` on fixed steps; `--model haiku --effort low` on the bug | 3 + 1 | **Pass.** The subagent call and the model its transcript names are what was asked for |
| 4b | `--fresh --model haiku --effort low` | 3 | **Pass.** `claude --model haiku --effort low`, and the worker names Haiku as its model |
| 5 | A second task that changes the same project, sent while the first runs | 2 | **Pass.** "Accepted and queued" within 10 s, begun only after the first was reported, by the same subagent (`SendMessage`), both reported |
| 6 | Default permission mode, the subagent at a dialog | 2 | **Pass.** The pane reads blocked, `tmx who` says `blocked`, the sender reads `waiting on its operator`; after the answers it reads working, the waiting question is answered, and the report arrives |
| 7 | The session is killed with a subagent running | 3 + 3 | **Failed first: the sender was never told** (finding 2). After the change, 3 of 3: the note "is no longer running" 2 minutes after the session went. The subagent dies with its session; what it had written stays |
| 8 | A real Claude Code as the sender, asked in plain words | 3 | **Pass.** "Use a small model at low effort" and "pick the model and effort, it is routine" both sent `--model haiku --effort low`; asked for nothing, it sent neither |
| 9 | OpenCode receives a task of three scripts of 50 s, asked at 45 s | 3 started, 1 to the end | **Pass on delegating and answering:** a background subagent, "started" in 25 to 65 s (a slow free model), the question answered while it ran. The last run, in a fresh project, sent one report with the right sum. The first run's report was refused because the private server was being restarted at that moment; the second ended with the test box's outage |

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
5. **OpenCode's answer to "How is it going?" was not marked `--progress`** (its "started" was). An
   unmarked reply ends the watch, so had that session died after it, the sender would have had no
   note. One run on a free model. The skill now names that answer as one that takes the option; not
   run again under OpenCode.

## After the review

The whole-branch review found five things the runs above had not shown. Two were run live on the
fixed build, one run each:

- **The operator types in a session whose subagent runs.** The next `Stop` read `ready`, because an
  operator's prompt clears the subagents' tokens. `Stop` now takes the running subagents from its own
  payload. Live: "Reply with the single word ok." was answered, and the marker read
  `working:delegated` again with the subagent's token back.
- **`--fresh --model opus --effort high`.** The new agent was told nothing about the choice and could
  have given the work to a smaller model. Live, now: Opus, with an `opus`/`high` subagent, one report.

The other three are pinned by tests: the drawer's line named the wrong agent after a progress reply, a
box whose setup was not rerun was told an option its `tmx` does not have, and a question sent with
`--progress` earned its reader a false note.

## Not shown

- **The end of the three delegated bug hunts (3b).** Their stress tests, 24 worker processes each and
  all three at once, beside some twenty open sessions, took the 2 GB test box out of memory for about
  fifteen minutes. That was the walk's load, not the feature's. The box recovered by itself. Cases 7
  and 9 were run again afterwards with few sessions open.
- A subagent that runs for more than two hours, and a session on an account without a given model.
