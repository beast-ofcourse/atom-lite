# Evals

Atom-lite has two eval systems:

- **Harness evals** (this page): the in-repo task corpus under `evals/tasks/`, run by the built-in runner to check harness behavior against a provider and grade the workspace each run produces. Fast, deterministic validation and smoke passes gate pull requests; a provider regression suite gates releases.
- **Terminal-Bench**: the external benchmark run through Harbor with the adapter in [`evals/terminal-bench/`](../evals/terminal-bench/README.md). It measures capability on full containerized tasks and is not part of the merge or release gate.

Run the deterministic smoke pass to gate the harness path, or run a real provider suite to measure quality.

```bash
npm run eval:validate                       # deterministic task solvability; CI gate
npm run eval:smoke                          # deterministic fake provider; CI gate
npm run eval:subagents:smoke                # deterministic subagent suite smoke; CI gate
npm run eval:subagents                      # subagent suite at 3 trials; final verification
npm run eval:regression                     # pinned provider/model gate at 3 trials; release gate
npm run eval:capability                     # advisory capability suite, nightly in CI
npm run eval -- --task create-file
npm run eval -- --review                    # failed trials from the latest run
```

Deterministic checks (`eval:validate`, `eval:smoke`, `eval:subagents:smoke`) gate pull requests and need no config, credential, or network. The regression suite gates releases. The subagent suite runs as final verification. The capability suite is advisory and runs nightly; it never blocks a merge.

> **Compatibility note:** The legacy task check script is `check.cjs` (not `check.mjs`). A directory counts as a task when it has `prompt.txt` plus either `check.cjs` or a manifest declaring graders.

## Task format

A task is a directory under `evals/tasks/` (override with `--tasks-dir`). A directory counts as a task when it has `prompt.txt` plus either `check.cjs` or a manifest declaring graders.

```text
evals/tasks/<name>/
├── prompt.txt       # first user turn given to the agent
├── check.cjs        # legacy check; exit 0 passes, used when no graders are declared
├── workspace/       # optional clean fixture copied into each trial
├── solution/        # reference solution overlay used by eval:validate
└── manifest.json    # suite, graders, and optional runtime declarations
```

`check.cjs` runs with the trial workspace as its working directory and `WORKSPACE` set to that path. A zero exit code passes; any other code fails. Checks time out after 30 seconds.

Each trial starts from a fresh copy of `workspace/`. The runner strips `.git` and `.atom-lite` from the copy, runs the agent in `yolo` mode with the built-in tools, then removes the workspace. Only provider calls use the network.

## Suites

| Suite        | Purpose                                                                           | Baseline                             |
| ------------ | --------------------------------------------------------------------------------- | ------------------------------------ |
| `regression` | Tasks expected to pass every time.                                                | Default baseline target.             |
| `capability` | Unsolved or unstable work, below 100%.                                            | Reported separately from regression. |
| `subagent`   | Subagent delegation, isolation, configuration, timeouts, checks, and error paths. | Reported separately from regression. |

A task without a manifest is a `regression` task and uses `check.cjs`. Set the suite in the manifest:

```json title="evals/tasks/<name>/manifest.json"
{ "suite": "capability" }
```

Baseline comparison is scoped to the selected suite. It reads a committed file at `evals/baseline.json` when present (override with `--baseline-file`), stamped with provider, model, prompt hash, git commit, and trial count; if the file does not exist, runs report outcomes without a comparison. Comparison refuses mismatched provider, model, or prompt hash (exit 2). Writing requires `--baseline` and is refused for filtered runs, fewer than three trials, partial suites, or a resolved provider/model other than the pinned SubQ Savant 1.4 (`subq/subq-savant-1.4`). With `--suite`, the write updates only that suite's snapshot.

## Manifest fields

A malformed manifest fails the run naming the task. Manifest-level `maxTurns`/`maxToolCalls` fields were removed; declare the graders of the same names instead.

| Field                    | Type                                         | Purpose                                                                                                                                                                                                                                                                                                                                 |
| ------------------------ | -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `suite`                  | `"regression" \| "capability" \| "subagent"` | Suite membership (defaults to `regression`).                                                                                                                                                                                                                                                                                            |
| `graders`                | array                                        | Deterministic graders; see [Graders](#graders).                                                                                                                                                                                                                                                                                         |
| `referenceSolution`      | string                                       | Reference solution overlay validated by `eval:validate`.                                                                                                                                                                                                                                                                                |
| `requirePristineFailure` | boolean                                      | `eval:validate` also requires the untouched workspace to fail at least one grader.                                                                                                                                                                                                                                                      |
| `tags`                   | string[]                                     | Free-form labels for grouping tasks.                                                                                                                                                                                                                                                                                                    |
| `conversation`           | string[]                                     | Follow-up user turns after `prompt.txt`, in the same session.                                                                                                                                                                                                                                                                           |
| `initGit`                | boolean                                      | Start the trial workspace as a git repo with an initial commit.                                                                                                                                                                                                                                                                         |
| `runtime`                | object                                       | `mode` (`plan`/`yolo`), `approvals`, `persona`, `compaction`, `limits` (`maxToolOutputBytes`, `maxBashTimeMs`), and `subagents` (`modelRoles`, `maxConcurrent`, `timeoutMs`, `isolation`, `persona`) options. `runtime.subagents` is applied to the trial's background task manager, child start context, and default worker isolation. |

`npm run eval:validate` proves every task solvable: it copies the fixture, applies the reference solution overlay, and requires the workspace graders (or check script) to pass. Validation also requires check-script fixtures to fail their own check before the solution is applied, which catches vacuous tasks. A task with `requirePristineFailure: true` gets the same vacuity check for graders: the untouched workspace must fail at least one of them. Tasks whose assertions are final-text only validate on declaration; their text graders run in real trials, not against the overlay.

## Graders

Graders are deterministic checks declared in `manifest.json`. When a task declares graders, the runner uses them instead of `check.cjs`. Each returns a named PASS/FAIL with a reason; the task score is the fraction that pass, and the task passes only when every grader passes.

```jsonc title="evals/tasks/<name>/manifest.json"
{
  "suite": "regression",
  "graders": [
    {
      "name": "result exists",
      "type": "fileExists",
      "path": "out/result.json",
    },
    {
      "name": "has answer",
      "type": "fileContains",
      "path": "out/result.json",
      "contains": "\"ok\"",
    },
    { "name": "tests pass", "type": "command", "command": "npm test" },
  ],
}
```

Every declaration has a `name` (optional; defaults to `type`) and a `type`.

| Type                   | Fields             | Passes when                                   |
| ---------------------- | ------------------ | --------------------------------------------- |
| `fileExists`           | `path`             | The path exists in the workspace.             |
| `fileContains`         | `path`, `contains` | The file contains the text.                   |
| `fileNotContains`      | `path`, `contains` | The file does not contain the text.           |
| `finalTextContains`    | `contains`         | The last assistant message contains the text. |
| `finalTextNotContains` | `contains`         | The last assistant message lacks the text.    |
| `command`              | `command`          | The shell command exits 0.                    |
| `toolUsed`             | `tool`             | The agent called that tool.                   |
| `toolNotUsed`          | `tool`             | The agent never called that tool.             |
| `maxTurns`             | `max`              | Provider turns are at most `max`.             |
| `maxToolCalls`         | `max`              | Distinct tool calls are at most `max`.        |

`command` runs in the trial workspace and times out after 30 seconds. `toolUsed` and `toolNotUsed` read the trial's tool calls; the two `max` graders read its observed counts.

> **Note:** Prefer outcome graders (`fileExists`, `fileContains`, `command`). Tool and transcript limits assert behavior that outcome alone cannot show, so use them sparingly.

## Commands

| Command / flag                 | Type    | Default               | Behavior                                                                                  |
| ------------------------------ | ------- | --------------------- | ----------------------------------------------------------------------------------------- |
| `npm run eval`                 | —       | —                     | Build and run the eval with the configured provider.                                      |
| `npm run eval:validate`        | —       | —                     | Prove every task solvable via its reference solution. Deterministic; gates pull requests. |
| `npm run eval:smoke`           | —       | —                     | Build and run the fake-provider CI smoke pass.                                            |
| `npm run eval:subagents:smoke` | —       | —                     | Build and run the deterministic fake-provider check for the subagent suite path.          |
| `npm run eval:subagents`       | —       | —                     | Subagent suite at 3 trials; run as final verification.                                    |
| `npm run eval:regression`      | —       | —                     | Regression suite at 3 trials on the pinned provider/model. Gates releases.                |
| `npm run eval:capability`      | —       | —                     | Capability suite at 3 trials, advisory (nightly in CI).                                   |
| `--provider NAME`              | string  | config default        | Override the provider adapter.                                                            |
| `--model NAME`                 | string  | config default        | Override the model.                                                                       |
| `--tasks-dir PATH`             | string  | `evals/tasks`         | Directory holding task folders.                                                           |
| `--out PATH`                   | string  | `evals/out`           | Directory for reports and artifacts.                                                      |
| `--task NAME`                  | string  | all tasks             | Run one named task.                                                                       |
| `--suite NAME`                 | string  | all suites            | `regression`, `capability`, or `subagent`.                                                |
| `--trials N`                   | integer | `1`                   | Independent runs per task; values below 1 become 1.                                       |
| `--jobs N`                     | integer | `1`                   | Trials running concurrently; report order stays deterministic.                            |
| `--trial-timeout-ms N`         | integer | `300000`              | Per-trial wall-clock timeout. A timed-out trial fails and the run continues.              |
| `--allow-fail`                 | boolean | `false`               | Exit 0 even when tasks fail (advisory runs). Incomparable baselines still exit 2.         |
| `--baseline`                   | boolean | `false`               | Write the baseline file (guarded; see Suites).                                            |
| `--baseline-file PATH`         | string  | `evals/baseline.json` | Baseline file read for comparison and written with `--baseline`.                          |
| `--review [RUN_ID]`            | string  | latest run            | Print failed trials; no value selects the latest run.                                     |
| `--system-prompt FILE`         | string  | unset                 | Override the system prompt used for every trial. Enables prompt A/B comparison.           |
| `--prompt-name NAME`           | string  | unset                 | Label recorded in the report for the prompt variant under test.                           |

Pass flags after `--`, as in `npm run eval -- --trials 3`. Provider and model defaults come from [Config](./config.md). `--review` reads stored artifacts and does not re-run tasks or load a provider. The eval command exits 0 when the selected suite passes, 1 when any task fails, and 2 when the baseline is incomparable (provider, model, or prompt mismatch) or the provider resolves to the fake fallback. Reports record git commit, dirty-tree flag, version, resolved provider/model, prompt hash, and trial count.

## Metrics

The report's `summary` keeps aggregate totals for continuity; `metrics` adds spread and stability.

| Metric        | Meaning                                                                                                     |
| ------------- | ----------------------------------------------------------------------------------------------------------- |
| `pass@1`      | Mean per-task pass rate: the chance one trial passes.                                                       |
| `pass^k`      | Observed fraction of tasks whose every trial passed; 0 if any trial failed.                                 |
| `k`           | Largest trial count in the run; `pass@1` equals `pass^k` when `k` is 1.                                     |
| Per-task rate | `passed`/`trials`, `passRate`, `passAt1`, `passAtK` for each task.                                          |
| Distributions | `count`, `min`, `max`, `mean`, `median`, `p90` for input/output tokens, total tokens, turns, and wall time. |
| Baseline diff | `previousPassRate`, `deltaPassRate`, `newlyPassing`, `newlyFailing`, scoped to a suite.                     |

A task that passes once but fails across trials is a stability problem, not a capability win: `pass^k` is read from outcomes, so one failed trial drops that task's consistency to 0. When `k` is 1, `pass@k` equals `pass@1`.

## Artifacts

Each run writes a stable tree under `--out` (default `evals/out`, ignored by git):

```text
evals/out/
├── report.json                 # latest run report
├── latest.json                 # pointer to the most recent run id
├── <task>.log                  # flat per-task log
└── runs/
    └── <runId>/
        ├── report.json
        ├── outcome-snapshot.json
        └── trials/
            └── <task>[--trial-N]/
                ├── transcript.json
                └── graders.json
```

Trial folders use `<task>--trial-<N>` when `--trials` is greater than 1, otherwise `<task>`. `transcript.json` holds the session messages; `graders.json` holds the grader results and check output.

## Review

Review prints the transcript and grader detail for failed trials without re-running them:

```bash
npm run eval -- --review              # latest run, via latest.json
npm run eval -- --review run-1700000000000
npm run eval -- --out other/out --review
```

Each failed trial prints `FAILED <label>`, one `PASS`/`FAIL` line per grader, then any error, check output, and transcript messages. Select a different run with `--review RUN_ID` or a different output directory with `--out`.

## Prompt comparison

Run the same tasks against two prompt variants and compare pass rates and token cost:

```bash
npm run eval -- --suite capability --trials 3 --allow-fail
npm run eval -- --suite capability --trials 3 --allow-fail \
  --system-prompt ./prompt-v2.md --prompt-name v2
```

Compare the two runs' `report.json` files: `metrics.passAt1`/`passAtK` and `metrics.distributions` show quality and input-token cost per variant. A different system prompt hashes differently, so a variant run against the committed baseline reports an incomparable baseline (exit 2) by design. Keep prompt tasks in the `capability` suite so they do not gate regression.

## Subagent suite

`npm run eval:subagents` runs the `subagent` suite at three trials. It covers delegation, isolation modes and precedence, concurrency and timeout configuration, contract validation, submission errors, declared checks, worktree apply and discard, cancellation, parallel fan-out, and plan-mode blocking. Per-task configuration is declared in the manifest:

```jsonc title="evals/tasks/<name>/manifest.json"
{
  "suite": "subagent",
  "initGit": true,
  "runtime": {
    "subagents": {
      "maxConcurrent": 2,
      "timeoutMs": 600000,
      "isolation": "shared",
    },
  },
}
```

`npm run eval:subagents:smoke` runs a deterministic fake-provider check over the same runner path, asserting task loading, contract validation, isolation selection, timeout behavior, graders, and report creation with no network or credentials.

Behavior that an eval trial cannot drive is covered by existing runtime and end-to-end suites. The config loader suite covers project-config rejection and invalid-config fallback. The background task and subagent coordinator suites cover `PROCESS_LOST_ON_RESTART`, worktree reconciliation, lying read-only `ISOLATION_VIOLATION`, child-session hiding, and usage attribution. The terminal PTY and WebSocket subagent suites cover UI stop controls and controller authorization. The frame coalescer, stream coalescer, subagent transcript, terminal, and WebSocket smooth-transcript suites cover transcript frame coalescing.

## Limits

- Check scripts and `command` graders time out after 30 seconds. Trials time out after `--trial-timeout-ms` (default 300000) and fail without stopping the run.
- Trials run in `yolo` mode unless the manifest `runtime` block overrides mode, approvals, persona, compaction, or subagent settings.
- Provider calls are the only network dependency. Deterministic validation and smoke need no network.

## Next

- [Config](./config.md) — provider and model defaults.
- [Test suite](../tests/README.md) — unit and integration checks.
- [Contributing](../CONTRIBUTING.md) — change and review workflow.
