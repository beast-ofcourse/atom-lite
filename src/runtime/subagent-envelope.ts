import type { SubagentIsolation } from "./subagent-contract.js";

export interface SubagentCommandEvidence {
  command: string;
  exitCode: number | null;
  durationMs: number;
  output: string;
}

export interface SubagentCheckResult {
  command?: string;
  paths?: string[];
  passed: boolean;
  exitCode?: number | null;
  durationMs: number;
  output?: string;
  missingPaths?: string[];
}

export interface SubagentUsageSummary {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  total: number;
  costUsd?: number;
}

export type SubagentWorktreeEnvelopeState =
  "clean" | "pending" | "applied" | "discarded";

export interface SubagentEnvelope {
  taskId: string;
  status: "completed" | "failed" | "cancelled" | "lost";
  agent: string;
  model: string;
  isolation: SubagentIsolation;
  summary: string;
  data?: unknown;
  verified: boolean;
  checks: SubagentCheckResult[];
  evidence: {
    commands: SubagentCommandEvidence[];
    changedFiles: string[];
    diffPath?: string;
  };
  worktree?: {
    state: SubagentWorktreeEnvelopeState;
    path: string;
    patchPath?: string;
  };
  usage: SubagentUsageSummary;
  childSessionId?: string;
  childSessionPath?: string;
  error?: { code: string; message: string; details?: unknown };
}

export interface SubagentTaskRecordLike {
  id: string;
  type: string;
  agent?: string;
  model?: string;
  envelope?: SubagentEnvelope;
  metadata?: Record<string, unknown>;
  childSessionID?: string;
}

const OUTPUT_CAP = 30_000;

function bound(text: string, cap = OUTPUT_CAP): string {
  if (Buffer.byteLength(text, "utf8") <= cap) return text;
  const slice = Buffer.from(text, "utf8").subarray(0, cap).toString("utf8");
  return `${slice}\n[output truncated]`;
}

export function formatSubagentTaskOutput(envelope: SubagentEnvelope): string {
  const lines = [
    `Subagent ${envelope.taskId}: ${envelope.status}`,
    `agent: ${envelope.agent}`,
    `model: ${envelope.model}`,
    `isolation: ${envelope.isolation}`,
    `verification: ${envelope.verified ? "verified" : "unverified"}`,
  ];
  if (envelope.summary) lines.push(`summary: ${envelope.summary}`);
  if (envelope.checks.length > 0) {
    const passed = envelope.checks.filter((check) => check.passed).length;
    lines.push(`checks: ${passed}/${envelope.checks.length} passed`);
  }
  const changed = envelope.evidence.changedFiles;
  lines.push(`changed files: ${changed.length}`);
  for (const path of changed.slice(0, 20)) lines.push(`  - ${path}`);
  if (changed.length > 20) lines.push(`  ... ${changed.length - 20} more`);
  if (envelope.worktree) {
    lines.push(
      `worktree: ${envelope.worktree.state} at ${envelope.worktree.path}`,
    );
    if (envelope.worktree.patchPath) {
      lines.push(`patch: ${envelope.worktree.patchPath}`);
    }
  } else if (envelope.evidence.diffPath) {
    lines.push(`patch: ${envelope.evidence.diffPath}`);
  }
  if (envelope.childSessionId) {
    lines.push(
      `child session: ${envelope.childSessionId}${
        envelope.childSessionPath ? ` (${envelope.childSessionPath})` : ""
      }`,
    );
  }
  const usage = envelope.usage;
  lines.push(
    `usage: input=${usage.input} output=${usage.output} total=${usage.total}${
      usage.costUsd !== undefined ? ` cost=$${usage.costUsd.toFixed(6)}` : ""
    }`,
  );
  if (envelope.error) {
    lines.push(`error: ${envelope.error.code}: ${envelope.error.message}`);
  }
  return bound(lines.join("\n"));
}

export function formatSubagentCompletionNotice(
  taskId: string,
  envelope: SubagentEnvelope,
): string {
  const changed = envelope.evidence.changedFiles.length;
  const worktree = envelope.worktree?.state ?? "none";
  const error = envelope.error ? `, error=${envelope.error.code}` : "";
  return (
    `[background task completed] Task ${taskId} (subagent) finished with status ${envelope.status}: ` +
    `agent=${envelope.agent}, verification=${
      envelope.verified ? "verified" : "unverified"
    }, changedFiles=${changed}, worktree=${worktree}${error}. ` +
    "Use the task tool (status/output/wait) for the envelope; apply or discard a pending worktree explicitly."
  );
}

export function lostSubagentEnvelope(
  record: Pick<
    SubagentTaskRecordLike,
    "id" | "agent" | "model" | "metadata" | "childSessionID"
  >,
): SubagentEnvelope {
  const isolation = record.metadata?.isolation;
  return {
    taskId: record.id,
    status: "lost",
    agent: record.agent ?? "worker",
    model: record.model ?? "default",
    isolation:
      isolation === "worktree" ||
      isolation === "readonly" ||
      isolation === "shared"
        ? isolation
        : "worktree",
    summary: "",
    verified: false,
    checks: [],
    evidence: { commands: [], changedFiles: [] },
    usage: { input: 0, output: 0, total: 0 },
    ...(record.childSessionID ? { childSessionId: record.childSessionID } : {}),
    error: {
      code: "PROCESS_LOST_ON_RESTART",
      message:
        "Subagent process stopped before the task finished; work was not replayed.",
    },
  };
}

export function isSubagentEnvelope(value: unknown): value is SubagentEnvelope {
  if (!value || typeof value !== "object") return false;
  const envelope = value as Partial<SubagentEnvelope>;
  return (
    typeof envelope.taskId === "string" &&
    typeof envelope.status === "string" &&
    typeof envelope.agent === "string" &&
    typeof envelope.model === "string" &&
    typeof envelope.summary === "string" &&
    typeof envelope.verified === "boolean"
  );
}
