// Reason: spec — fast-agent-loop ticket 02: best median tool-end→next-request gap < 10 ms at seeded-history scale.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  measureLoopGap,
  LOOP_GAP_BUDGET_MS,
  LOOP_GAP_SEED_MESSAGES,
  LOOP_GAP_STEPS,
} from "../../scripts/loop-gap-scenario.mjs";

const REPO_ROOT = join(import.meta.dirname, "../..");
const LOOP_GAP_RUNS = 3;

process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), "atom-gap-xdg-"));

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

test(
  `best (minimum) median across ${LOOP_GAP_RUNS} runs of ` +
    `median tool-end→next-request gap < ${LOOP_GAP_BUDGET_MS} ms across ` +
    `${LOOP_GAP_STEPS} tool steps with ${LOOP_GAP_SEED_MESSAGES} seeded messages`,
  async () => {
    const runs: number[][] = [];
    // Load only adds delay, never removes it; best per-run median rejects contended runs.
    for (let runIndex = 0; runIndex < LOOP_GAP_RUNS; runIndex++) {
      const { gaps } = await measureLoopGap({
        workspace: REPO_ROOT,
        steps: LOOP_GAP_STEPS,
        seedMessages: LOOP_GAP_SEED_MESSAGES,
      });
      runs.push(gaps);
    }

    for (let runIndex = 0; runIndex < runs.length; runIndex++) {
      const gaps = runs[runIndex];
      assert.ok(
        gaps.length >= 10,
        `run ${runIndex + 1}: need >=10 tool steps, got ${gaps.length}` +
          `\nper-step gaps:\n${formatPerStep(gaps)}`,
      );
    }

    const runMedians = runs.map(median);
    const winningRunIndex = runMedians.indexOf(Math.min(...runMedians));
    const winningGaps = runs[winningRunIndex];
    const bestMedian = runMedians[winningRunIndex];
    const maxGap = Math.max(...winningGaps);
    const summary =
      `bestMedian=${bestMedian.toFixed(3)} ms ` +
      `max=${maxGap.toFixed(3)} ms ` +
      `winningRun=${winningRunIndex + 1}/${runs.length} ` +
      `budget=${LOOP_GAP_BUDGET_MS} ms steps=${winningGaps.length}` +
      `\nall run medians:\n${formatRunMedians(runMedians, winningRunIndex)}` +
      `\nwinning run per-step gaps:\n${formatPerStep(winningGaps)}`;

    assert.ok(
      bestMedian < LOOP_GAP_BUDGET_MS,
      `best (minimum) median tool-end→next-request gap ` +
        `${bestMedian.toFixed(3)} ms across ${runs.length} runs ` +
        `not < ${LOOP_GAP_BUDGET_MS} ms\n${summary}`,
    );
  },
);

function formatPerStep(gaps: number[]): string {
  return gaps.map((g, i) => `  step ${i + 1}: ${g.toFixed(3)} ms`).join("\n");
}

function formatRunMedians(medians: number[], winningRunIndex: number): string {
  return medians
    .map(
      (m, i) =>
        `  run ${i + 1}: ${m.toFixed(3)} ms` +
        (i === winningRunIndex ? " (winning)" : ""),
    )
    .join("\n");
}
