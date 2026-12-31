# Goals

A goal is a durable anchor for long work: one statement, success criteria, a lifecycle status, and optional constraints. It is session state, so it survives compaction and session resume and is cleared by `/new`. When the agent tries to finish, an independent reviewer audits the work against the goal before completion is accepted.

```text
/goal set Ship the login fix
/goal criteria tests pass; docs updated
/goal constraints no new dependencies
/goal
```

Bare `/goal` prints the statement, criteria, status, and constraints.

## Fields

| Field       | Owner        | Behavior                                                                                 |
| ----------- | ------------ | ---------------------------------------------------------------------------------------- |
| Statement   | User         | One line. Set with `/goal set`.                                                          |
| Criteria    | User         | Short list. Set with `/goal criteria`; lines and `;` separate items.                     |
| Constraints | User         | Optional. Set with `/goal constraints`.                                                  |
| Status      | User or tool | `active`, `paused`, or `complete`.                                                       |
| Review      | Runtime      | Attempts, last verdict, and completion provenance (reviewed, user-completed, or forced). |

The model can read the goal through the `goal` tool but cannot rewrite the statement, criteria, or constraints.

## Lifecycle

| Command                               | Behavior                                                                                                                                                                                |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/goal set <statement>`               | Create or replace the statement, reset status to `active`, and start a turn with the statement when no turn is running. Declare criteria first if you want them checked from the start. |
| `/goal criteria <list>`               | Replace the success criteria.                                                                                                                                                           |
| `/goal constraints <text>`            | Set or clear constraints.                                                                                                                                                               |
| `/goal pause`                         | Freeze the run after in-flight tool calls finish.                                                                                                                                       |
| `/goal resume`                        | Clear pause and continue from saved state. On an active goal whose review is exhausted, rearm the review and continue.                                                                  |
| `/goal clear`                         | Remove the goal and the pause gate.                                                                                                                                                     |
| `/goal complete [--force] [evidence]` | Complete the goal yourself. This skips the reviewer; `--force` also skips the criteria gate. The completion is recorded as not reviewed.                                                |
| `/goal status`                        | Show current state, including review attempts and the last verdict.                                                                                                                     |

## Pause

Pause is a goal status, not plan mode and not the escape-key abort. The runtime checks it between model iterations: in-flight tools and the current iteration finish, then no new iteration starts. Resume continues from the saved goal without restating the task. A paused goal survives session resume.

## Completion gate

Completion has two gates. First, a cheap local check: every criterion must be named by explicit evidence. The model requests completion with the `goal` tool:

```jsonc title="tool call"
{ "action": "complete", "evidence": "CI green and README updated" }
```

Otherwise the call returns `GOAL_CRITERIA_UNMET` with the unmet criteria named, and the model keeps working.

Second, when the agent stops to finish a turn with an active goal, a hidden reviewer agent audits the workspace in a fresh session with `read`, `grep`, `glob`, web search and fetch, and guarded `bash`. It runs the project's existing test, typecheck, or build commands when they exist, and uses reading and static inspection otherwise. Destructive and state-changing commands are blocked. The transcript shows an animated "Background reviewer agent running — do not interrupt" indicator while it runs. The reviewer returns a structured verdict; only `PROMISE-DONE` — every criterion met with concrete evidence and no blocking findings — completes the goal. A `NOT-YET` verdict sends its findings back to the agent, which fixes the work and is reviewed again. At most two review rounds run per episode, and a second round only runs when the work changed. Unparseable or contradictory verdicts count as inconclusive and never pass.

If the budget runs out, the answer is delivered with a "Goal not verified" warning and the goal stays active. Run `/goal resume` to rearm the review, `/goal complete` to accept the work yourself, or `/goal clear` to drop the goal. Aborting during review cancels the reviewer, consumes no attempt, and leaves the goal active.

> **Note:** The reviewer judges criteria against command results, the workspace, and the packet it receives (goal, criteria, constraints, the agent's final claim, and change evidence). The agent's claims are untrusted. Tests and builds can write generated files, so `bash` access is guarded but is not a sandbox. Goals with no declared criteria are judged on the statement and constraints only. `status` warns about this.

Your own `/goal complete` is always available and skips the reviewer. It stays subject to the local criteria gate unless you add `--force`. Both paths record how the goal closed — reviewed, user-completed, or forced — in the panel and status output. Turns without an active goal are unchanged.

## Stop gate

Independent of goals, a final answer that comes right after a failed `bash`, `write`, or `edit` call is usually premature. Instead of delivering it, the runtime sends the failure back to the model with the tool output as evidence and asks it to diagnose, fix or change approach, and verify before answering. Three or more failed tool calls in a turn also trip the gate even if the last batch succeeded. The gate runs at most twice per turn, never for the same evidence twice, and a clean tool batch restores its budget. Failed exploratory `read`s and rejected goal completions do not trigger it. A `stop_gate_nudge` event marks each round in the transcript.

## Interface

The goal panel opens beside the transcript whenever a goal exists. It shows the statement, status, review state (attempts, last verdict, provenance), criteria, and constraints. `ctrl+j` toggles it. The browser shows the same goal state in its right-hand panel and accepts the same `/goal` subcommands; criteria may be separated by `;` or `,`, and constraints require a value. `/goal pause` and `/goal resume` are accepted while a turn runs; other goal mutators are refused while a turn runs, and all are refused for read-only viewers.

After each compaction, one continuation instruction is injected into model context and mirrored into the transcript. It names the goal, criteria, and next action, and tells the agent to continue without redoing completed work.
