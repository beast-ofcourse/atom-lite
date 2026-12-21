# Findings: Terminal-Bench evaluation of Atom-lite

Historical experiment record from the Terminal-Bench 2.0 phase (these findings
predate the move to Terminal-Bench 2.1). Empirical record of what the harness
does well and where it loses. Every claim cites the recording or source line it
came from. Recordings and per-job metrics live in
`.scratch/terminal-bench-eval/` (gitignored).

Model under test: `subq/subq-savant-1.4`. Benchmark: Terminal-Bench 2.0 via
Harbor 0.30.0, rootless Podman. Task timeout enforced by Harbor: 900 s agent
phase per task (setup excluded), doubled with `TIMEOUT_MULTIPLIER=2`.

## Scoreboard (2026-12-20)

| Task                                  | Reward        | Duration | Turns | Output tokens |
| ------------------------------------- | ------------- | -------- | ----- | ------------- |
| regex-log                             | 1.0           | 346 s    | -     | 7.6k          |
| regex-log (minimal prompt, E2)        | 1.0           | 491 s    | 7     | 11.4k         |
| nginx-request-logging                 | 1.0           | 245 s    | 12    | 3.2k          |
| fix-git                               | 1.0           | 429 s    | 9     | 2.9k          |
| sqlite-db-truncate                    | 1.0           | 466 s    | 7     | 14.1k         |
| openssl-selfsigned-cert               | 1.0           | 175 s    | 10    | 5.7k          |
| log-summary-date-ranges               | 1.0           | 164 s    | 6     | 2.0k          |
| raman-fitting                         | 0.0 timeout   | 1002 s   | 17    | 45.5k         |
| raman-fitting (time budget 780 s, E3) | 0.0 delivered | 576 s    | 15    | 22.3k         |
| raman-fitting (time budget 780 s, E4) | 0.0 delivered | 696 s    | 18    | 41.9k         |
| raman-fitting (2x timeout)            | 0.0 timeout   | 1943.7 s | 30    | 101.0k        |
| largest-eigenval                      | 0.0 timeout   | 1022 s   | 20    | 60.2k         |
| largest-eigenval (2x timeout)         | 1.0 PASS      | 1609 s   | 73    | 105.5k        |
| largest-eigenval (time budget 780 s)  | 1.0 PASS      | 793 s    | 36    | 47.8k         |
| llm-inference-batching-scheduler      | 0.0 timeout   | 2093 s   | 29    | 145.5k        |

Oracle on regex-log: 1.0, so sandbox and verifier are sound.

## Finding 1 - Timeouts are model-time bound; extra time flips some tasks

Wall time decomposes into model generation and tool execution. From the
`usage` records (`elapsedMs` is the model call time):

| Task                             | Wall   | Model time | Share | Turn max output      |
| -------------------------------- | ------ | ---------- | ----- | -------------------- |
| largest-eigenval                 | 1022 s | 707 s      | 69%   | 13.4k tokens (143 s) |
| llm-inference-batching-scheduler | 2093 s | 1533 s     | 73%   | 14.2k tokens (154 s) |
| raman-fitting                    | 1002 s | 773 s      | 77%   | 16.4k tokens (287 s) |
| raman-fitting-t2                 | 1944 s | 1694 s     | 87%   | 12.2k tokens (186 s) |

Doubling the budget produced more work, and the outcome split:

- raman-fitting: 17 turns / 45.5k output at 900 s -> 30 turns / 101k at 1800 s,
  still timed out without writing `/app/results.json`.
- largest-eigenval: PASSED (reward 1.0) at 1609 s, 73 turns, 105k output,
  1340 s model time, largest single turn 22.6k tokens. At 1x it never even
  wrote `/app/eigen.py`; at 2x it wrote and edited `/app/eigen_core.c` 7 times
  and passed the verifier.

So at least one timeout was purely a time-budget shortfall, not a capability
limit, and one was not. Nothing in the harness tells the agent how much time
remains (Finding 7), so it cannot tell the two situations apart either.

## Finding 2 - Largest-eigenval: 20 turns, never wrote the deliverable

Tool-call sequence of `atom-lite-largest-eigenval/.../agent/atom-lite.jsonl`:
turns 1-8 are introspection (`read /app/eval.py` x3, `nm -D ... | grep dgeev`
on the same numpy shared library x6 across turns 6, 7, 10, 11, 12, 14), turns
9-20 prototype in `/tmp/work` and `/app`, but no `write`/`edit` ever targets
`/app/eigen.py`. The model re-derives the same facts because earlier tool
results were elided from its context (Finding 4).

## Finding 3 - Scheduler: 8 re-reads of one file

`atom-lite-llm-inference-batching-scheduler`: `cost_model.py` read 8 times,
`baseline_packer.py` 3 times, `harness.py` 2 times. Prompt size oscillates
9.4k-16.5k tokens across 29 turns while total output reaches 145.5k. The
harness itself instructs "Never re-read a file you already have"
(`src/agent/system-prompt.ts:25`), yet the provider-bound history no longer
contains those files after a few turns.

## Finding 4 - Elision is count-based and ignores the context budget

`src/context/manager.ts:130-141`: after 8 tool results, only the newest 2 are
sent verbatim; the next 6 keep 1200 chars; everything older keeps 300 chars.
The trigger is a count, independent of the context budget.

Meanwhile the budget is effectively unbounded for this model:
`api.subq.ai/v1/models` returns only `id` for `subq-savant-1.4` (no context
length), there is no subq entry in `KNOWN_WINDOWS`
(`src/providers/context-window.ts:93-114`), so `budget()` returns 10,000,000
(`src/context/manager.ts:727-735`) and compaction never fires. Result: history
is aggressively elided while compaction (which preserves state in a summary)
never runs.

Elision is a deliberate cost optimization (commit c6fae68: 54.1M -> 14.0M
provider-bound chars over 49 sessions), and it is active even in the passing
runs (`fix-git` 9 tool results, `sqlite-db-truncate` 9, `nginx` 11). So it is
not fatal alone, but it is the mechanism that forces re-reads on long tasks.

Status: hypothesis that a budget-aware retention policy reduces re-reads and
helps long tasks. Needs an A/B run before any change ships.

## Finding 5 - Recordings are incomplete (verifiability gap)

The adapter runs the CLI with `--no-session` and `--mode json`
(`evals/terminal-bench/atom_lite_agent.py:147`). In JSON mode the CLI streamed
only `message_end` (assistant messages, `src/cli/app.ts:893`) and `usage`
(`src/cli/app.ts:1080-1086`); tool calls and tool results never reached the
stream (documented contract: `docs/cli.md:145-149`). With `--no-session` no
session log exists either, so the tool outputs of every trial were lost. That
is why Findings 2-4 are argued from call sequences and prompt sizes instead of
the actual tool outputs.

Fixed: the JSON stream now also carries `tool_call` and `tool_result` records
(`src/cli/app.ts`), documented in `docs/cli.md`, covered by the e2e test
`--mode json streams tool call and tool result records`
(`tests/e2e/tool-loop-flow.test.ts`, passes 3/3 in that file). The subagent
example ignores unknown record types, so the addition is backward compatible.

## Finding 6 - Metrics tooling records in-progress jobs as empty

`metrics.py` summarized any job directory that had a `result.json`, including
one still running. The `atom-lite-raman-fitting-t2` summary was written at
17:36 while the job was live ("finished: None", "Passed 0/0"). Harmless but
misleading in the record.

Fixed: `metrics.py` skips jobs whose `result.json` has no `finished_at`, and it
now always rebuilds `summary.md` from every recorded job JSON instead of only
when several jobs are passed in one invocation. Verified with a probe job
directory (`skipping live-job: job has not finished yet`, exit 0) and the
rebuilt summary (14 atom-lite jobs, including the finished t2 run).

## Finding 7 - No time-budget awareness

Nothing in the harness tells the agent how much time remains: no deadline is
tracked anywhere in `src/` (only per-tool and per-request timeouts exist), and
the system prompt says nothing about pacing. Every timeout above was "explore
until killed" (Finding 1).

Change under evaluation: `--time-budget SECONDS` (CLI) / `timeBudgetSec`
(runtime option). The deadline is armed on the first turn, and each request
gets a trailing system line after the history (cache-prefix safe):

- `Time budget: <left>s of <total>s remaining. Deliver a working result before the budget runs out.`
- when 20% or less is left: `... The budget is nearly spent: stop exploring and deliver the result now.`

Covered by `tests/agent/time-budget.test.ts` (3 tests) and the e2e
`--time-budget reaches the provider request`, which asserts the reminder is
part of the actual HTTP request body. The Terminal-Bench adapter forwards
`ATOM_LITE_TIME_BUDGET` as the flag.

A/B plan: raman-fitting with `ATOM_LITE_TIME_BUDGET=780` against the recorded
baseline (timeout at 1002 s, 17 turns, 45.5k output, no `/app/results.json`).

## Finding 8 - System prompt prescribed tool choice instead of tool mechanics

The prompt spent tokens telling the model _when_ to use which tool (an
`Investigation:` block: "prefer the cheapest sufficient tool", "use LSP when
enabled", "use Code Mode when one script replaces several", plus a "Good fits"
list), which duplicates what the tool schemas already say and biases the model
away from direct calls when a heuristic is wrong for the task.

Rewrite (`src/agent/system-prompt.ts`) keeps only rules and mechanics: the
work loop, change/verification/security rules, and one line per tool covering
what it does and the non-obvious contract (read cursor, edit replaces exact
text, `cd` does not persist, `background:true` never needs polling, LSP needs
the server enabled, Code Mode's `tools.<name>` / `Promise.allSettled` / compact
return). The `\n\nTools:` persona marker and the explanation/image sections
stay.

Measured: 3622 -> 2918 characters, 531 -> 431 words (-19%). Covered by
`tests/agents/permissions.test.ts` (prompt rules, persona split, Code Mode
mechanics) and `tests/agent/persona-runtime.test.ts`.

## Finding 9 - bash warns "shell-based file editing" on every python heredoc

`src/tools/bash.ts:472` matched `python[0-9.]*\s+-\s*<<`, so running an inline
test script (`python - <<'PY' ... PY`) appended
`warning: shell-based file editing detected; prefer the edit/write tools for
diffable changes` to the tool result. In `atom-lite-largest-eigenval-tb780`
20 of 37 tool results carried the warning, and all 20 were python heredocs;
many benchmark agents test with inline python, so this is a false positive on
the normal path, not an edge case.

Fixed: removed the python-heredoc branch from the detection regex (a script
run through stdin is execution, not the `sed -i`/`cat >` file-rewrite pattern
the warning targets). Added
`tests/tools/tools.test.ts: bash does not flag python heredoc scripts as file
editing`; `tests/tools/tools.test.ts` passes 21/21.

## Experiments

Each experiment changes one harness variable and keeps the rest fixed; the
baseline is the recorded run of the same task with the same model.

### E1 - time-budget reminder, largest-eigenval, 1x timeout

- Command: `ATOM_LITE_TIME_BUDGET=780 TB_JOB_SUFFIX=tb780 ./run.sh agent largest-eigenval`
- Baseline: `atom-lite-largest-eigenval` - timeout at 1022 s, 20 turns, no
  `/app/eigen.py` written. (It passes at 2x: 1609 s.)
- Hypothesis: knowing the remaining time stops the investigation loop and gets
  a working solution written inside 900 s.
- Verification: `--time-budget 780` is on the container command line
  (checked in `trial.log`).
- Result: **PASS**, reward 1.0, 792.9 s wall, 36 turns, 47.8k output, 591 s
  model time. Baseline 1x: timeout at 1022 s, 20 turns, 60.2k output, no
  `/app/eigen.py` written. It wrote and edited `/app/eigen.py` 4 times (2
  writes, 2 edits). The earlier double-counted mix (bash 54, read 12, ...) was
  an analyzer bug now fixed: it counted both `message_end.toolCalls` and
  `tool_call` records. Correct mix: bash 27, read 6, write 2, edit 2, with 5
  non-zero exits. Recording contains 37 `tool_call` and 37 `tool_result`
  records, the first live job with the Finding 5 recording fix.

### E2 - minimal system prompt, regex-log, 1x timeout, no time budget

- Command: `TB_JOB_SUFFIX=prompt ./run.sh agent regex-log`
- Baseline: `atom-lite-regex-log` - 1.0 in 346 s, 7.6k output.
- Hypothesis: dropping tool-choice heuristics keeps the pass and does not
  increase turns or output; the prompt shrank 3622 -> 2918 chars (-19%).
- Result: **PASS**, reward 1.0, 490.7 s wall, 7 turns, 11.4k output, 226 s
  model time (recorded in the `atom-lite-regex-log-prompt` job summary). The
  baseline was 6 turns, 7.6k output, 346 s (compare `atom-lite-regex-log-5`).
  The extra turn and tokens came from the agent finding no `python` binary,
  porting its checker to `node`, and testing it; the first turn alone was 6.1k
  output in 119 s of provider time. Single run, no failure signal; the pass is
  preserved. This run predates the auto-budget in `run.sh`; it had
  `ATOM_LITE_TIME_BUDGET` unset.

### E3 - time-budget reminder, raman-fitting, 1x timeout

- Command: `TB_JOB_SUFFIX=tb780 ./run.sh agent raman-fitting` (auto budget 780 s
  from `run.sh`: task timeout 900 s minus 120 s; verified `--time-budget 780`
  in `trial.log`).
- Baselines: 1x timeout at 1002 s without `/app/results.json`; 2x timeout at
  1944 s also without `/app/results.json`.
- Result: **0.0**, but a new failure mode: the agent finished on its own in
  576 s (15 turns, 22.3k output, 294 s model time) and wrote
  `/app/results.json`. The verifier passed 2 of 3 tests; `test_2D_Peak` got
  x0=2670.27, gamma=18.09, A=12427 (all in tolerance) but offset=1060.28 vs
  expected 1239.09 (tolerance 10%). The 2D peak was fit with a linear
  baseline, so offset was evaluated at the window edge instead of the
  task's constant-offset convention. The run never hit the urgent threshold
  (finished with 26% of the budget left): it stopped because it believed the
  fit was complete, not because the reminder cut it off.
- Takeaway: budget awareness changed timeout-without-deliverable into a
  fast, nearly-correct deliverable. The remaining gap is fit validity
  (capability), not pacing.

### E4 - repeat E3 after the bash false-warning fix

- Command: `TB_JOB_SUFFIX=tb780b ./run.sh agent raman-fitting`
- Purpose: sample variance of the budgeted raman-fitting run and remove the
  20 false `shell-based file editing` warnings (Finding 9) from context.
- Result: **0.0**, delivered in 696 s (18 turns, 41.9k output, 549 s model
  time). The agent fitted in raw `x` instead of the converted Raman-shift
  axis, reporting x0=6326.7/3745.0 against expected 1580.3/2670.1; the
  verifier failed both peak tests. Zero false bash warnings in the recording
  (fix verified live).
- Conclusion: pacing is solved for raman-fitting (delivered inside 900 s in
  both E3 and E4; neither timed out), but fit correctness still fails across
  samples (E3 near-miss, E4 wrong axis). That is model capability on the task,
  not a harness defect to paper over.

## Non-findings (checked, not a harness mistake)

- Context-window overflow: the loop force-compacts and retries on provider
  overflow errors (`src/agent/loop.ts:2341-2346`), so the 10M default is
  self-correcting.
- Provider errors: none in any trial log; all failures are agent timeouts or
  verifier outcomes.

## Finding 10 - Reasoning effort dominates wall time; low effort needs verification discipline

Across the 8-task subset, `ATOM_LITE_THINKING=low` cut wall time roughly in half
and passed every task, including the two that failed at high effort:
raman-fitting (timeout at 1002 s / 45.5k output -> PASS at 520 s / 12.0k) and
adaptive-rejection-sampler (timeout at 900 s / 58.9k -> PASS at 814 s / 31.5k).
largest-eigenval, scheduler, regex-log, nginx, fix-git, sqlite and openssl all
passed with less time and fewer output tokens.

The one regression was log-summary-date-ranges: at low effort the agent
overwrote per-date buckets while aggregating files and never cross-checked its
counts (`today,ERROR,74` vs the true 370). Adding a prompt rule to cross-check
computed numbers with an independent method flipped the re-run to PASS at
110.6 s. Low effort is therefore a net win, but it trades some self-checking
for speed, which is exactly what the verification rule has to cover.
