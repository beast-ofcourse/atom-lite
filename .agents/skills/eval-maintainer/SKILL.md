---
name: eval-maintainer
description: "Verify changes and improve Atom-lite evals. Use when verifying a harness-surface change (prompt, tools, agent loop, runner) before claiming it done, when triaging an eval failure or score drop, when adding, promoting, or demoting eval tasks, and when preparing a release gate. The public eval documentation is the source of truth."
---

# Eval maintainer

Evals measure harness behavior against a real provider and grade the workspace each trial produces. This skill owns two modes: **verify a change** (reuse evals as proof) and **improve evals** (triage failures, strengthen the corpus). It is a workflow, not a second harness: call the same commands a human would call, and keep state in run artifacts and the change description.

The [public eval documentation](../../../docs/eval.md) is the single source of truth for task format, suites, graders, commands, metrics, flags, and artifact layout. Read it before changing the harness. Detailed reference lives there, not in this skill.

Official runs pin provider `kilo`, model `meta/muse-ember-1.1:free`, at three trials. The accepted baseline is the committed `evals/baseline.json`. Deterministic checks gate pull requests; the regression suite gates releases; capability is advisory.

## Mode A: Verify a change

Run this whenever a change touches the system prompt, built-in tools, agent loop, session/compaction, approvals/personas, or the eval runner itself.

1. **Pick tasks by blast radius.**

   | Changed surface              | Run                                                            |
   | ---------------------------- | -------------------------------------------------------------- |
   | System prompt                | `prompt-*` capability tasks + affected regression tasks      |
   | A built-in tool              | Tasks grading that tool (`toolUsed`/`toolNotUsed` manifests) |
   | Agent loop / compaction      | `harness-context-retention`, `multi-turn-correction`         |
   | Mode, approvals, persona     | `harness-plan-mode-blocks-edit`, `harness-persona-denies-write`, `harness-approval-deny` |
   | Eval runner or graders       | `npm run eval:validate` + `npm run eval:smoke`, then full regression |

2. **Debug narrow, prove wide.** Run a single task first (`npm run eval -- --task <name>`), then the affected suite at `--trials 3`. One lucky run proves nothing; consistency is the claim.
3. **Compare against the committed baseline.** A newly failing regression task stops the change until classified in Mode B. Exit 2 means the baseline is incomparable (provider/model/prompt mismatch) — reselect the pinned identity explicitly; never force past it.
4. **Record evidence.** Done means the change description carries the run id, suite table (passed/total, pass@1, pass^k), baseline delta, and token cost. No numbers, no quality claim.

## Mode B: Improve evals

Work through these steps in order. Do not skip step 4.

1. **Select the suite.** `regression` must always pass and is the baseline target; `capability` holds unsolved or unstable behavior and never rewrites the regression baseline.
2. **Run trials.** Repeated trials per task; narrow to one task while debugging. Gate plumbing with `npm run eval:validate` and `npm run eval:smoke`.
3. **Classify before rerunning.** Classify from the transcript first (table below), then fix the right layer. At most one confirmation rerun after classification — never rerun until green.
4. **Read at least one failed transcript before proposing a fix (required).** `npm run eval -- --review`, or read `transcript.json`/`graders.json` under `evals/out/runs/<runId>/`. No fix from a score line alone.
5. **Minimize the repro.** Smallest stable task that still fails.
6. **Fix the right thing.** Harness bug → harness. Task/grader bug → task/grader. Model gap → stop and report; do not contort the harness around model behavior.
7. **Add or strengthen a regression task for every harness fix.** The task must fail before the fix and pass after it.
8. **Re-run locally, then fully.** Affected task first, then the full regression suite.
9. **Record the outcome.** Classification, transcript evidence, fix, task added, rerun results — in the change description and ticket comments.

## Failure classification

| Class       | Signal                                                                                        | Action                                                                                          |
| ----------- | --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Harness bug | Runtime drifts despite correct task/grader: missed tool call, lost thread, mishandled approval, ignored persona permission. | Fix harness, then add/strengthen a regression task. |
| Task bug    | Even the reference solution fails validation; zero across trials.                             | Fix the task. Never blame the agent first.                                                    |
| Grader bug  | Workspace outcome is correct but grader reports failure, or grader checks a path not the outcome. | Fix grader; keep it deterministic and outcome-based.                                         |
| Model gap   | Task, grader, and harness are all correct; the agent genuinely cannot do it yet.              | **Stop.** Report as capability gap; promote the task into capability, not regression.           |

A task scoring zero across trials is presumed broken until prompt, graders, and reference solution pass validation. A task passing once but failing across trials is a stability problem: `pass^k` reads 0 for it no matter the aggregate.

## Promotion, demotion, saturation

- **Promote** capability → regression only at pass^k = 1.0 across at least three trials.
- **Demote** regression → capability when classified model gap across at least three trials. Never silently delete a failing regression task.
- **Saturation:** capability at 100% across repeated full runs retires into regression; add harder capability tasks to replace it.

## Baseline protocol

- The baseline lives in committed `evals/baseline.json`, stamped with provider, model, prompt hash, git commit, and trials.
- Update it only from a full, unfiltered, pinned run at `--trials 3` (`npm run eval -- --suite regression --trials 3 --baseline`). The runner refuses filtered, low-trial, partial, or non-pinned writes.
- Include the baseline diff and rationale in the same change. A baseline update is a reviewed claim, not bookkeeping.
- Mismatched provider/model/prompt against the baseline exits 2: switch identity back to the pin instead of overwriting the standard.

## Task authoring checklist

- Outcome graders first (`fileExists`, `fileContains`, `command`, `finalTextContains`); tool/transcript graders sparingly, only where outcome alone cannot show the behavior.
- Pair every positive task with a negative/restraint counterpart so the suite does not teach over-triggering.
- Reference solution mandatory; `npm run eval:validate` green before the task joins a suite.
- Manifest declares suite and graders; runtime/conversation fields only when the task truly needs them.
- Fixtures minimal and local; provider calls are the only network dependency.

> **Overfitting warning:** Do not add tasks that only match one transcript. A task hard-coding the exact path, wording, or tool-call sequence of a single failing run measures memorization, not behavior. Prefer deterministic, outcome-based graders that accept any valid solution, and fix the harness rather than the transcript.

## Cost guardrails

- Single task first, full suite last. Full capability at three trials is the expensive run; spend it deliberately.
- `--jobs 2` bounds parallelism for nightly and release runs; free tiers rate-limit under burst parallelism.
- A run whose every trial errors with provider rate-limit is quota evidence, not quality evidence. Record it as such; never baseline it.

## Commands quick reference

| Goal                                     | Command                                              |
| ---------------------------------------- | ---------------------------------------------------- |
| Release gate (regression, pinned, x3)    | `npm run eval:regression`                            |
| Capability suite (advisory nightly)      | `npm run eval:capability`                            |
| Single task                              | `npm run eval -- --task <name>`                      |
| Repeated trials                          | `npm run eval -- --suite <suite> --trials <n>`       |
| Review failed trials                     | `npm run eval -- --review` (or `--review <runId>`)   |
| Deterministic task validation (PR gate)  | `npm run eval:validate`                              |
| Deterministic harness smoke (PR gate)    | `npm run eval:smoke`                                 |
| Update regression baseline (guarded)     | `npm run eval -- --suite regression --trials 3 --baseline` |

Artifacts per run live under `evals/out/runs/<runId>/` (`report.json`, `outcome-snapshot.json`, per-trial `transcript.json` and `graders.json`); `evals/out/latest.json` points at the newest run. Run output stays gitignored; only the baseline is committed.

## Next

- [Eval documentation](../../../docs/eval.md) — task format, graders, metrics, artifacts, gates.
- [Atom-lite docs skill](../atom-lite-docs/SKILL.md) — house style for published docs changes.
