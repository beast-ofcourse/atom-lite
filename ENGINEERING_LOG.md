# Engineering Log — Terminal-Bench optimization

## 2026-12-20 — Session start (resume)

### Repository state inspected
- Read `AGENTS.md`, `package.json`, `evals/terminal-bench/{README,findings,run,analyze,metrics}.py`,
  `.scratch/terminal-bench-eval/{spec,research,task-inventory}.md`.
- Read agent lifecycle: `src/agent/loop.ts`, `src/agent/system-prompt.ts`,
  `src/context/manager.ts`, `src/tools/bash.ts`, `src/tools/read.ts`,
  `src/agent/model-turn.ts`, `src/runtime/scheduler.ts`.
- HEAD at session start: `bed5c5c feat(agent): add time budgets, minimal prompt, and auditable eval recordings`
  (already committed by the prior session; working tree clean except untracked `AGENTS.md.save`).

### Existing baseline (model `subq/subq-savant-1.4`, Terminal-Bench 2.0 via Harbor/Podman)
Recorded in `evals/terminal-bench/metrics/summary.md` and `findings.md`:
- Passes (1.0): regex-log (346 s), nginx-request-logging (245 s), fix-git (429 s),
  sqlite-db-truncate (466 s), openssl-selfsigned-cert (175 s), log-summary-date-ranges (164 s),
  largest-eigenval with `--time-budget 780` (793 s, 36 turns, 47.8k output).
- Failures: raman-fitting (timeout at 1x/2x; delivered but wrong fit with time budget),
  largest-eigenval at 1x without budget (timeout, never wrote deliverable),
  llm-inference-batching-scheduler (timeout at 1x, 29 turns, 145.5k output, re-reads cost_model.py 8x).
- Prior fixes already landed: time budget reminder, minimal system prompt, bash python-heredoc false
  warning, JSON tool_call/tool_result recording, metrics live-job guard.

### Root causes identified for next cycle
1. `ContextManager.elideOlderToolResults` truncates every tool result after 8 calls to 1200/300 chars,
   including `read` results. Agents lose file contents and re-read the same files repeatedly
   (cost_model.py 8x, eval.py/eigen.py multiple times), wasting slow model turns.
2. System prompt does not state that independent tool calls can be issued together (parallel execution)
   and does not explicitly tell the agent to materialize a named deliverable early.
3. Time budget reminder has only two states (normal, <=20% urgent); no mid-budget convergence phase.

### Next changes under test
- Retain the newest `read` result per path verbatim in provider context (bounded by count/char budget,
  skipped if a later write/edit makes the read stale, and quantized with the existing elision frontier
  so prompt-cache prefix stability is preserved). Older duplicate reads and non-read results still elide.
- Add two concise system-prompt rules (parallel tool batching, early deliverable).
- Add a mid-budget convergence reminder at <=50% remaining.
- Add regression tests for pinned reads, stale reads, and existing elision/frontier invariants.

### Exact stopping point / next priorities
- Stop point: implementing the above changes and running typecheck/tests.
- Next after verification: run a Terminal-Bench task (scheduler or largest-eigenval) with the new runtime
  and compare turns/output/re-reads against the recorded baseline; keep `findings.md` updated.
- Long-running background jobs from the prior session may still be finishing under
  `.scratch/terminal-bench-eval/jobs/`; do not treat live jobs as finished.

## 2026-12-20 — Cycle 1: pinned reads, TB 2.1 harness, thinking-effort knob

### Harness / benchmark changes
- `src/context/manager.ts`: `elideOlderToolResults` now calls `pinnedReadResults` before
  truncating. The newest `read` result per `(path, offset)` inside the quantized frontier stays
  verbatim (max 8 pinned reads / 120k chars); older duplicate reads and stale reads (after a
  later `write`/`edit` to the same path) still elide. Quantization keeps cache-prefix stability.
- `src/agent/system-prompt.ts`: added parallel tool batching and early-deliverable rules.
- `src/agent/loop.ts`: `renderTimeBudget` now has a 50%-remaining convergence reminder between
  the normal and urgent (<=20%) states.
- `tests/context/provider-elision.test.ts`: added pinned-read, stale-read, page-pinning, and
  count-bound tests; changed existing non-read elision tests to `bash` calls.
- `tests/context/elision-frontier.test.ts`: changed non-read fixture to `bash`.
- `tests/agent/time-budget.test.ts`: added half-spent convergence reminder test.
- `evals/terminal-bench/atom_lite_agent.py`: forwards `ATOM_LITE_THINKING` as `--thinking`
  (for A/B of reasoning effort).
- `evals/terminal-bench/run.sh`: defaults `TB_TASKS` to `/tmp/tb21-research/terminal-bench-2-1`
  when present, else `/tmp/tb2-research`.
- `evals/terminal-bench/README.md`: updated to Terminal-Bench 2.1 and documented
  `ATOM_LITE_THINKING` and the 2.1 dataset download command.
- Downloaded official TB 2.1 dataset: 89 tasks at `/tmp/tb21-research/terminal-bench-2-1`
  (task names match TB 2.0; only `fix-git` has small Dockerfile/test changes among the 8-task
  subset).

### Verification executed
- `npm run typecheck`: passed.
- `npm test`: 2179 tests, 2176 pass, 0 fail, 3 skipped (EXIT 0).
- Targeted context/time-budget tests: 18/18 pass after adding the half-budget test.

### Experiments in flight
- E5: `TB_JOB_SUFFIX=pinread ./run.sh agent llm-inference-batching-scheduler` (TB 2.0 task,
  runtime with pinned reads + prompt + 50% reminder; default 1680s budget). Compare against
  `atom-lite-llm-inference-batching-scheduler` (1x timeout 2093s, 29 turns, 145.5k output,
  cost_model.py read 8x) and t2 (3600s timeout, 58 turns, 253k output, cost_model.py read 32x).
- E6: `ATOM_LITE_THINKING=low TB_JOB_SUFFIX=thinklow ./run.sh agent regex-log` (TB 2.1 task).
  Baseline `atom-lite-regex-log-prompt`: pass 1.0, 491s, 7 turns, 11.4k output. Hypothesis:
  lower reasoning effort cuts model time/output while preserving correctness.
- Two pre-existing background jobs from before this cycle are still running
  (`adaptive-rejection-sampler-h1`, `merge-diff-arc-agi-task-h1`); they use the older runtime.

### Cycle 1 experiment results so far
- E6 regex-log with `ATOM_LITE_THINKING=low`: **PASS** reward 1.0, wall 341.7 s vs 490.7 s
  baseline (`regex-log-prompt`), 7 turns, 9.1k output vs 11.4k, model time 103 s vs 226 s
  (largest turn 60 s vs 119 s). Halving reasoning effort roughly halved model time while
  preserving the pass. Job: `atom-lite-regex-log-thinklow`.
- Pre-existing `atom-lite-merge-diff-arc-agi-task-h1`: reward **1.0** but AgentTimeoutError at
  900 s. 13 turns, 46.1k output, 872 s model time; one turn took 448 s / 23.5k output and
  another 167 s / 8.7k output. The agent had already written the correct deliverable but was
  killed before finishing its final verification turn. Confirms default reasoning effort is
  the dominant wall-time cost.
- Pre-existing `atom-lite-adaptive-rejection-sampler-h1`: reward **0.0**, AgentTimeoutError at
  900 s. 7 turns, 58.9k output, 771 s model time; turns of 260 s / 19.1k and 477 s / 38.0k
  dominated. It installed R, wrote `ars.R`, iterated, and was still verifying when killed.
- E4 raman-fitting (tb780b) failure root cause: agent correctly inferred the Raman-shift mapping
  `1e7/x` and the peak assignments, but fit and wrote parameters in raw `x` units
  (`x0=6326.7/3745.0`, `gamma=36.5/27.3`) instead of cm^-1 (`x0~1580.3/2670.1`,
  `gamma~9.1/17.5`). Its "validation" checked only JSON keys, not units/magnitude. E3 failed
  only because it used a linear background so the constant `offset` was evaluated off-peak.
  This is fit/verification quality, not pacing.

### Cycle 2 experiments in flight
- E7 `ATOM_LITE_THINKING=low` adaptive-rejection-sampler (job suffix `thinklow`), runtime with
  latest prompt. Tests whether low effort turns the 900 s timeout into a pass.
- E8 `ATOM_LITE_THINKING=low` largest-eigenval (job suffix `thinklow`). Baseline passes with
  780 s budget in 793 s / 36 turns / 47.8k output; hypothesis: same pass with much lower model
  time and output.
- E5 scheduler pinread still running: 8+ turns, 587 s model time, read `cost_model.py` once at
  turn 2 (no re-read yet), wrote `/app/dev/packer.py`; budget 1680 s.
