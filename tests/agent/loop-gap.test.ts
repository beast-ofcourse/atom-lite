// Reason: spec — fast-agent-loop ticket 02: median tool-end→next-request gap < 10 ms at seeded-history scale.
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

process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), "atom-gap-xdg-"));

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

test(
  `median tool-end→next-request gap < ${LOOP_GAP_BUDGET_MS} ms across ` +
    `${LOOP_GAP_STEPS} tool steps with ${LOOP_GAP_SEED_MESSAGES} seeded messages`,
  async () => {
    const { gaps } = await measureLoopGap({
      workspace: REPO_ROOT,
      steps: LOOP_GAP_STEPS,
      seedMessages: LOOP_GAP_SEED_MESSAGES,
    });

    assert.ok(
      gaps.length >= 10,
      `need >=10 tool steps, got ${gaps.length}` +
        `\nper-step gaps:\n${formatPerStep(gaps)}`,
    );

    const medianGap = median(gaps);
    const maxGap = Math.max(...gaps);
    const summary =
      `median=${medianGap.toFixed(3)} ms max=${maxGap.toFixed(3)} ms ` +
      `budget=${LOOP_GAP_BUDGET_MS} ms steps=${gaps.length}` +
      `\nper-step gaps:\n${formatPerStep(gaps)}`;

    assert.ok(
      medianGap < LOOP_GAP_BUDGET_MS,
      `median tool-end→next-request gap ${medianGap.toFixed(3)} ms ` +
        `not < ${LOOP_GAP_BUDGET_MS} ms\n${summary}`,
    );
  },
);

function formatPerStep(gaps: number[]): string {
  return gaps.map((g, i) => `  step ${i + 1}: ${g.toFixed(3)} ms`).join("\n");
}
