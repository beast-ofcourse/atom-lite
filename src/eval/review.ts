import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { formatGraderLine } from "./graders.js";
import type { GraderResult } from "./graders.js";
import type { EvalReport } from "./types.js";

/** One failed trial surfaced by a review, with its transcript and grader detail. */
export interface ReviewedFailure {
  name: string;
  trialIndex?: number;
  transcript: any[];
  graders: GraderResult[];
  checkOutput?: string;
  error?: string;
}

export interface ReviewResult {
  runId: string;
  failed: ReviewedFailure[];
}

export interface ReviewOptions {
  outDir: string;
  /** Run id to review; defaults to the most recent run in the output directory. */
  runId?: string;
  /** Receives one compact line per emitted record. */
  printer?: (line: string) => void;
}

function readJson<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function resolveRunId(outDir: string, requested?: string): string | undefined {
  if (requested) return requested;
  const pointer = readJson<{ runId: string }>(join(outDir, "latest.json"));
  if (pointer?.runId) return pointer.runId;
  // Fall back to the most recently created run directory.
  try {
    const runsRoot = join(outDir, "runs");
    const dirs = readdirSync(runsRoot)
      .filter((n) => {
        try {
          return statSync(join(runsRoot, n)).isDirectory();
        } catch {
          return false;
        }
      })
      .sort();
    return dirs[dirs.length - 1];
  } catch {
    return undefined;
  }
}

/**
 * Select failed trials from a stored run and print a compact review of each
 * one's transcript and grader detail. The selection is driven by the persisted
 * outcome snapshot; presentation is delegated to the printer and is not part
 * of the contract.
 */
export async function reviewEval(
  options: ReviewOptions,
): Promise<ReviewResult> {
  const runId = resolveRunId(options.outDir, options.runId);
  if (!runId) {
    throw new Error(`no eval run found in ${options.outDir}`);
  }
  const runDir = join(options.outDir, "runs", runId);
  const report = readJson<EvalReport>(join(runDir, "report.json"));
  if (!report) {
    throw new Error(`eval run ${runId} has no report.json`);
  }

  const failed: ReviewedFailure[] = [];
  for (const task of report.tasks) {
    if (task.pass) continue;
    const label =
      (task.trialCount ?? 1) > 1
        ? `${task.name}--trial-${task.trialIndex}`
        : task.name;
    const trialDir = join(runDir, "trials", label);
    const transcript = readJson<any[]>(join(trialDir, "transcript.json")) ?? [];
    const detail = readJson<{
      graders: GraderResult[];
      checkOutput?: string;
      error?: string;
    }>(join(trialDir, "graders.json"));
    const failure: ReviewedFailure = {
      name: task.name,
      trialIndex: task.trialIndex,
      transcript,
      graders: detail?.graders ?? task.graders ?? [],
      checkOutput: detail?.checkOutput ?? task.checkOutput,
      error: detail?.error ?? task.error,
    };
    failed.push(failure);

    const emit = options.printer ?? (() => {});
    emit(`FAILED ${label}`);
    for (const g of failure.graders) {
      emit(`  ${formatGraderLine(g)}`);
    }
    if (failure.error) emit(`  error: ${failure.error}`);
    if (failure.checkOutput) emit(`  checkOutput: ${failure.checkOutput}`);
    for (const m of transcript) {
      emit(`  ${JSON.stringify(m)}`);
    }
  }

  return { runId, failed };
}
