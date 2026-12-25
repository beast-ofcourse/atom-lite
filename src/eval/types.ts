import type { FormatterConfig } from "../config/schema.js";
import type { ProviderAdapter } from "../providers/types.js";
import type { GraderResult } from "./graders.js";
import type { EvalMetrics } from "./metrics.js";

export const EVAL_SUITES = ["regression", "capability", "subagent"] as const;

export type EvalSuite = (typeof EVAL_SUITES)[number];

export function isEvalSuite(value: unknown): value is EvalSuite {
  return (
    typeof value === "string" &&
    (EVAL_SUITES as readonly string[]).includes(value)
  );
}

export interface EvalTaskResult {
  name: string;
  suite: EvalSuite;
  pass: boolean;
  /** Fraction of declared graders that passed (0..1). Legacy: 0 or 1. */
  score: number;
  /** Per-grader outcomes. Empty for legacy check-script tasks. */
  graders: GraderResult[];
  turns: number;
  inputTokens: number;
  outputTokens: number;
  wallMs: number;
  error?: string;
  checkOutput?: string;
  /** 1-based trial index; present only when the run uses more than one trial. */
  trialIndex?: number;
  /** Total trials configured per task; present only when greater than one. */
  trialCount?: number;
}

export interface EvalReport {
  runId: string;
  suite: EvalSuite | "all";
  provider: string;
  model: string;
  /** Optional label identifying the system prompt variant used for this run. */
  promptName?: string;
  startedAt: string;
  finishedAt: string;
  gitCommit: string | null;
  gitDirty: boolean | null;
  version: string;
  promptHash: string;
  trials: number;
  tasks: EvalTaskResult[];
  metrics: EvalMetrics;
  summary: {
    total: number;
    passed: number;
    failed: number;
    passRate: number;
    totalTurns: number;
    totalInputTokens: number;
    totalOutputTokens: number;
    wallMs: number;
  };
  baselineComparison?: {
    previousPassRate: number;
    deltaPassRate: number;
    newlyPassing: string[];
    newlyFailing: string[];
    /** The suite this comparison was scoped to. */
    suite: EvalSuite | "all";
    comparable: boolean;
    mismatch?: string[];
  };
}

export interface RunEvalOptions {
  provider: ProviderAdapter;
  model?: string;
  tasksDir: string;
  taskFilter?: string;
  suite?: EvalSuite;
  outDir?: string;
  writeBaseline?: boolean;
  /** Explicit baseline file. When set, baseline writes are guarded by the pin rules. */
  baselineFile?: string;
  /** Independent runs per selected task. Defaults to 1 (legacy behavior). */
  trials?: number;
  /** Per-trial wall-clock timeout in ms. Defaults to DEFAULT_TRIAL_TIMEOUT_MS. */
  trialTimeoutMs?: number;
  /** Max trials running concurrently. Defaults to 1 (sequential). */
  jobs?: number;
  /** Partial limits override; defaults to the harness DEFAULT_LIMITS. */
  limits?: Partial<import("../types.js").AgentLimits>;
  /**
   * Override the system prompt used for every trial. Defaults to the agent's
   * built-in prompt. Used to compare prompt variants against the same tasks.
   */
  systemPrompt?: string;
  /** Optional label recorded in the report for prompt comparisons. */
  promptName?: string;
  /** Code Mode surface override for every trial (`direct` when unset). */
  codeModeMode?: "direct" | "hybrid" | "execute";
  /** Formatter settings passed to every trial runtime. Off when unset. */
  formatter?: FormatterConfig;
  onProgress?: (msg: string) => void;
}
