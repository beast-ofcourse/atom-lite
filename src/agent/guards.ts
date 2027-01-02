import type { Message, ToolCall } from "../types.js";

export const INTERRUPTED_TOOL_RESULT =
  "INTERRUPTED: tool call did not complete before the previous turn ended.";
export const MAX_STOP_GATE_NUDGES = 2;
export const DEFAULT_MAX_CONSECUTIVE_REPEATS = 3;
export const DEFAULT_MAX_CYCLE_REPEATS = 3;
export const DEFAULT_MAX_LOOP_BLOCKS = 2;

const DEFAULT_CUMULATIVE_FAILURE_THRESHOLD = 3;
const HISTORY_WINDOW_SIZE = 18;
const CYCLE_PERIODS = [2, 3] as const;
const EXACT_REPEAT_ERROR_MESSAGE =
  "REPEATED_TOOL_CALL: identical call repeated without progress; change your approach.";

// A failed exploratory read or a rejected goal completion is not evidence the
// deliverable is unfinished; failures that change or check the environment are.
const STOP_GATE_TOOLS = new Set(["bash", "write", "edit"]);

// Explicit test-summary lines, not stray words: an agent grepping for "FAIL"
// or reading a log must not be nudged, but a check that ended with failures
// must be. One pattern per common runner output shape.
const FAILING_CHECK_PATTERNS: readonly RegExp[] = [
  /\bpass(?:ed)?[=:]\s*\d+[\s,;]+fail(?:ed)?[=:]\s*[1-9]\d*/i,
  /\b[1-9]\d* failed\b[^.]*\b\d+ passed\b/i,
  /\b\d+ passed\b[^.]*\b[1-9]\d* failed\b/i,
  /^\s*# fail [1-9]\d*/,
  /^\s*FAILED\s/,
  /^\s*not ok \d+/,
  /^\s*--- FAIL/,
  /^\s*FAIL\s+\S/,
];

// A policy refusal is a decision, not a failure to repair: the model already
// has the message and retrying the same call changes nothing.
const POLICY_REFUSAL_PATTERN =
  /APPROVAL_REQUIRED|PERMISSION_DENIED|PERMISSION_REQUIRED|PATH_OUTSIDE_WORKSPACE|Plan mode is active|blocked by extension/;

/** Short, readable head of a failed tool result for the stop-gate nudge. */
export function compactToolFailure(content: string): string {
  const head = content.split("\n").slice(0, 8).join("\n");
  return head.length > 500 ? `${head.slice(0, 500)}\n…` : head;
}

/** The first line of a successful command's output that reports failures. */
export function firstFailingCheck(output: string): string | null {
  for (const line of output.split("\n")) {
    if (FAILING_CHECK_PATTERNS.some((pattern) => pattern.test(line))) {
      return line.trim().slice(0, 300);
    }
  }
  return null;
}

/**
 * Evidence that the last tool result leaves the work unverified: a failed
 * call that changed or checked the environment, or a successful bash run whose
 * output reports failing tests.
 */
export function stopGateEvidence(result: {
  name: string;
  content?: unknown;
  isError?: boolean;
}): string | null {
  const content = result.content;
  if (typeof content !== "string") return null;
  if (result.isError) {
    if (!STOP_GATE_TOOLS.has(result.name)) return null;
    if (POLICY_REFUSAL_PATTERN.test(content)) return null;
    if (result.name === "bash") {
      // bash reports a real failure as a non-zero `exit_code:`; a missing
      // line means the command never ran, and an abort is not a failure.
      const code = /^exit_code: (\S+)/m.exec(content)?.[1];
      if (!code || code === "0" || /^cancelled: true/m.test(content)) {
        return null;
      }
    }
    return compactToolFailure(content);
  }
  if (result.name !== "bash") return null;
  return firstFailingCheck(content);
}

/**
 * Keep both ends of an oversized tool result. The head carries the command,
 * file header, or first hits; the tail carries the failures, test summary, or
 * last lines — the part the model would otherwise re-run the tool to see.
 * The limit is a byte cap, so non-ASCII output is measured in bytes too.
 */
export function truncateToolOutput(content: string, limit: number): string {
  if (Buffer.byteLength(content, "utf8") <= limit) return content;
  const buf = Buffer.from(content, "utf8");
  const noticeReserve = 80;
  if (limit <= noticeReserve) {
    let headEnd = Math.max(0, Math.min(Math.floor(limit), buf.length));
    while (
      headEnd > 0 &&
      headEnd < buf.length &&
      (buf[headEnd] & 0xc0) === 0x80
    )
      headEnd--;
    return buf.subarray(0, headEnd).toString("utf8");
  }
  let headBytes = Math.ceil((limit - noticeReserve) * 0.6);
  let tailBytes = limit - noticeReserve - headBytes;
  for (;;) {
    let headEnd = headBytes;
    while (
      headEnd > 0 &&
      headEnd < buf.length &&
      (buf[headEnd] & 0xc0) === 0x80
    )
      headEnd--;
    let tailStart = buf.length - tailBytes;
    while (tailStart < buf.length && (buf[tailStart] & 0xc0) === 0x80)
      tailStart++;
    const head = buf.subarray(0, headEnd).toString("utf8");
    const tail = buf.subarray(tailStart).toString("utf8");
    const notice = `\n[OUTPUT_TRUNCATED: ${content.length - head.length - tail.length} chars omitted from the middle]\n`;
    const result = head + notice + tail;
    if (Buffer.byteLength(result, "utf8") <= limit) return result;
    headBytes = Math.floor(headBytes * 0.8);
    tailBytes = Math.floor(tailBytes * 0.8);
  }
}

/** Fill in synthetic tool results for tool calls left dangling in history. */
export function repairDanglingToolCalls(messages: Message[]): {
  messages: Message[];
  changed: boolean;
} {
  let dangling = false;
  for (let i = 0; i < messages.length && !dangling; i++) {
    const message = messages[i];
    if (message.role !== "assistant") continue;
    const calls = message.toolCalls ?? [];
    if (calls.length === 0) continue;
    const answered = new Set<string>();
    let j = i + 1;
    while (j < messages.length) {
      const toolMessage = messages[j];
      if (toolMessage.role !== "tool") break;
      answered.add(toolMessage.toolCallId);
      j++;
    }
    if (calls.some((call) => !answered.has(call.id))) dangling = true;
    else i = j - 1;
  }
  if (!dangling) return { messages, changed: false };
  const repaired: Message[] = [];
  let changed = false;
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    repaired.push(message);
    if (message.role !== "assistant") continue;
    const calls = message.toolCalls ?? [];
    if (calls.length === 0) continue;
    const contiguous: Message[] = [];
    const answered = new Set<string>();
    let j = i + 1;
    while (j < messages.length && messages[j].role === "tool") {
      const toolMessage = messages[j];
      if (toolMessage.role === "tool") {
        answered.add(toolMessage.toolCallId);
        contiguous.push(toolMessage);
      }
      j++;
    }
    for (const toolMessage of contiguous) repaired.push(toolMessage);
    for (const call of calls) {
      if (answered.has(call.id)) continue;
      changed = true;
      repaired.push({
        role: "tool",
        toolCallId: call.id,
        name: call.name,
        content: INTERRUPTED_TOOL_RESULT,
        isError: true,
      });
    }
    i = j - 1;
  }
  return { messages: repaired, changed };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function serializeCanonical(value: unknown, seen: Set<object>): string {
  if (value === null) return "null";
  if (typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? JSON.stringify(value) : "null";
  }
  if (typeof value === "bigint") {
    return JSON.stringify({ $bigint: value.toString() });
  }
  if (typeof value !== "object") {
    return "null";
  }

  if (seen.has(value)) return JSON.stringify("[Circular]");
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const items: string[] = [];
      for (let i = 0; i < value.length; i++) {
        items.push(serializeCanonical(value[i], seen));
      }
      return `[${items.join(",")}]`;
    }
    if (value instanceof Date) {
      return JSON.stringify(
        Number.isNaN(value.getTime()) ? null : value.toISOString(),
      );
    }
    if (value instanceof RegExp) {
      return JSON.stringify({ $regexp: value.toString() });
    }
    if (value instanceof Error) {
      return JSON.stringify({ $error: value.name, message: value.message });
    }
    if (value instanceof Map) {
      const entries = Array.from(value.entries())
        .map(
          ([k, v]) =>
            [serializeCanonical(k, seen), serializeCanonical(v, seen)] as const,
        )
        .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
      return `{"$map":[${entries.map(([k, v]) => `[${k},${v}]`).join(",")}]}`;
    }
    if (value instanceof Set) {
      const items = Array.from(value.values())
        .map((v) => serializeCanonical(v, seen))
        .sort();
      return `{"$set":[${items.join(",")}]}`;
    }
    if (!isPlainObject(value)) {
      const maybeToJson = (value as { toJSON?: unknown }).toJSON;
      if (typeof maybeToJson === "function") {
        try {
          const converted = (maybeToJson as () => unknown).call(value);
          if (converted !== value) {
            return serializeCanonical(converted, seen);
          }
        } catch {
          // Fall through to enumerable own properties.
        }
      }
    }
    const keys = Object.keys(value).sort();
    const parts: string[] = [];
    for (const key of keys) {
      let prop: unknown;
      try {
        prop = (value as Record<string, unknown>)[key];
      } catch {
        parts.push(`${JSON.stringify(key)}:${JSON.stringify("[Unreadable]")}`);
        continue;
      }
      if (
        prop === undefined ||
        typeof prop === "function" ||
        typeof prop === "symbol"
      ) {
        continue;
      }
      parts.push(`${JSON.stringify(key)}:${serializeCanonical(prop, seen)}`);
    }
    return `{${parts.join(",")}}`;
  } finally {
    seen.delete(value);
  }
}

/**
 * Deterministic JSON serialization of a tool-call batch that sorts object keys
 * recursively so semantically equivalent calls with different key ordering
 * produce identical signatures. Safely falls back for non-plain or circular values.
 */
export function canonicalizeToolCalls(
  calls: readonly Pick<ToolCall, "name" | "arguments">[],
): string {
  try {
    const seen = new Set<object>();
    const encoded = calls.map(
      (c) =>
        `[${JSON.stringify(c.name)},${serializeCanonical(c.arguments, seen)}]`,
    );
    return `[${encoded.join(",")}]`;
  } catch {
    return calls
      .map((c) => {
        try {
          return `${String(c.name)}:${JSON.stringify(c.arguments)}`;
        } catch {
          try {
            return `${String(c.name)}:${String(c.arguments)}`;
          } catch {
            return `${String(c.name)}:[Unserializable]`;
          }
        }
      })
      .join("|");
  }
}

export type StopGateFailure = {
  readonly tool: string;
  readonly evidence: string;
  readonly signature: string;
};

export type StopGateDecision =
  | { readonly shouldNudge: false }
  | {
      readonly shouldNudge: true;
      readonly round: number;
      readonly tool: string;
      readonly evidence: string;
      readonly prompt: string;
    };

export interface StopGateOptions {
  maxNudges?: number;
  cumulativeThreshold?: number;
}

export class StopGateTracker {
  private readonly maxNudges: number;
  private readonly cumulativeThreshold: number;
  private nudges = 0;
  private lastStopGateSignature: string | null = null;
  private pendingToolFailure: StopGateFailure | null = null;
  private turnToolFailures = 0;
  private lastTurnToolFailure: StopGateFailure | null = null;

  constructor(options?: StopGateOptions) {
    this.maxNudges = options?.maxNudges ?? MAX_STOP_GATE_NUDGES;
    this.cumulativeThreshold =
      options?.cumulativeThreshold ?? DEFAULT_CUMULATIVE_FAILURE_THRESHOLD;
  }

  recordBatchResults(
    results: readonly { name: string; content?: unknown; isError?: boolean }[],
  ): void {
    const failures: StopGateFailure[] = [];
    for (const r of results) {
      const evidence = stopGateEvidence(r);
      if (evidence !== null) {
        failures.push({
          tool: r.name,
          evidence,
          signature: `${r.name}\n${evidence}`,
        });
      }
    }
    if (failures.length > 0) {
      this.turnToolFailures += failures.length;
      const last = failures[failures.length - 1];
      this.lastTurnToolFailure = last;
      this.pendingToolFailure = last;
    } else {
      this.pendingToolFailure = null;
      this.nudges = 0;
    }
  }

  evaluateStop(): StopGateDecision {
    let failure = this.pendingToolFailure;
    if (
      !failure &&
      this.turnToolFailures >= this.cumulativeThreshold &&
      this.lastTurnToolFailure
    ) {
      failure = {
        ...this.lastTurnToolFailure,
        evidence: `${this.turnToolFailures} tool calls failed in this turn; last: ${this.lastTurnToolFailure.evidence}`,
        signature: `cumulative\n${this.lastTurnToolFailure.signature}`,
      };
    }
    if (
      failure &&
      this.nudges < this.maxNudges &&
      failure.signature !== this.lastStopGateSignature
    ) {
      this.nudges += 1;
      this.lastStopGateSignature = failure.signature;
      return {
        shouldNudge: true,
        round: this.nudges,
        tool: failure.tool,
        evidence: failure.evidence,
        prompt: `Your last ${failure.tool} call failed:\n${failure.evidence}\n\nDo not deliver yet. Diagnose the failure, fix it or change approach, and verify the result before answering. If it cannot be fixed, say so explicitly and explain why.`,
      };
    }
    return { shouldNudge: false };
  }

  reset(): void {
    this.nudges = 0;
    this.lastStopGateSignature = null;
    this.pendingToolFailure = null;
    this.turnToolFailures = 0;
    this.lastTurnToolFailure = null;
  }
}

export type LoopGuardKind = "exact_repeat" | "cycle_repeat" | "max_steps";

export type LoopGuardDecision =
  | { readonly action: "allow" }
  | {
      readonly action: "warn";
      readonly kind: LoopGuardKind;
      readonly detail: string;
      readonly toolErrorMessage: string;
      readonly blocks: number;
    }
  | {
      readonly action: "stop";
      readonly kind: LoopGuardKind;
      readonly detail: string;
      readonly toolErrorMessage?: string;
      readonly blocks: number;
    };

export interface LoopGuardOptions {
  maxConsecutiveRepeats?: number;
  maxCycleRepeats?: number;
  maxBlocks?: number;
  maxSteps?: number | null;
}

export class LoopGuard {
  private readonly maxConsecutiveRepeats: number;
  private readonly maxCycleRepeats: number;
  private readonly maxBlocks: number;
  private readonly maxSteps: number | null;
  private readonly historyLimit: number;
  private lastBatchSignature: string | null = null;
  private repeatCount = 0;
  private blocks = 0;
  private history: string[] = [];

  constructor(options?: LoopGuardOptions) {
    this.maxConsecutiveRepeats = Math.max(
      1,
      Math.floor(
        options?.maxConsecutiveRepeats ?? DEFAULT_MAX_CONSECUTIVE_REPEATS,
      ),
    );
    this.maxCycleRepeats = Math.max(
      2,
      Math.floor(options?.maxCycleRepeats ?? DEFAULT_MAX_CYCLE_REPEATS),
    );
    this.maxBlocks = Math.max(
      1,
      Math.floor(options?.maxBlocks ?? DEFAULT_MAX_LOOP_BLOCKS),
    );
    this.maxSteps = options?.maxSteps ?? null;
    this.historyLimit = Math.max(
      HISTORY_WINDOW_SIZE,
      CYCLE_PERIODS[CYCLE_PERIODS.length - 1] * this.maxCycleRepeats,
    );
  }

  checkStepBudget(step: number): LoopGuardDecision {
    if (this.maxSteps !== null && step > this.maxSteps) {
      return {
        action: "stop",
        kind: "max_steps",
        detail: `Step ${step} exceeded maximum step budget of ${this.maxSteps}.`,
        blocks: this.blocks,
      };
    }
    return { action: "allow" };
  }

  evaluateToolBatch(
    calls: readonly Pick<ToolCall, "name" | "arguments">[],
  ): LoopGuardDecision {
    if (calls.length === 0) return { action: "allow" };

    const sig = canonicalizeToolCalls(calls);
    if (sig === this.lastBatchSignature) {
      this.repeatCount += 1;
    } else {
      this.lastBatchSignature = sig;
      this.repeatCount = 0;
    }

    if (this.repeatCount >= this.maxConsecutiveRepeats) {
      const repeats = this.repeatCount;
      this.blocks += 1;
      this.repeatCount = 0;
      this.lastBatchSignature = null;
      this.history = [];
      const action = this.blocks >= this.maxBlocks ? "stop" : "warn";
      return {
        action,
        kind: "exact_repeat",
        detail: `Identical tool batch repeated ${repeats} consecutive times (threshold: ${this.maxConsecutiveRepeats}).`,
        toolErrorMessage: EXACT_REPEAT_ERROR_MESSAGE,
        blocks: this.blocks,
      };
    }

    this.history.push(sig);
    if (this.history.length > this.historyLimit) {
      this.history.splice(0, this.history.length - this.historyLimit);
    }

    const cyclePeriod = this.detectCyclePeriod();
    if (cyclePeriod !== null) {
      this.blocks += 1;
      this.repeatCount = 0;
      this.lastBatchSignature = null;
      this.history = [];
      const action = this.blocks >= this.maxBlocks ? "stop" : "warn";
      return {
        action,
        kind: "cycle_repeat",
        detail: `Oscillating cycle of ${cyclePeriod} tool calls repeated ${this.maxCycleRepeats} consecutive times.`,
        toolErrorMessage: `REPEATED_TOOL_CALL: oscillating cycle of ${cyclePeriod} tool calls repeated without progress; change your approach.`,
        blocks: this.blocks,
      };
    }

    return { action: "allow" };
  }

  reset(): void {
    this.lastBatchSignature = null;
    this.repeatCount = 0;
    this.blocks = 0;
    this.history = [];
  }

  private detectCyclePeriod(): number | null {
    const len = this.history.length;
    for (const p of CYCLE_PERIODS) {
      const span = p * this.maxCycleRepeats;
      if (len < span) continue;
      // Exact repeats are handled above; require the period to contain
      // at least two distinct entries.
      const lastEntry = this.history[len - 1];
      let allIdentical = true;
      for (let i = 1; i < p; i++) {
        if (this.history[len - 1 - i] !== lastEntry) {
          allIdentical = false;
          break;
        }
      }
      if (allIdentical) continue;

      let matches = true;
      for (let k = 0; k < span; k++) {
        if (this.history[len - 1 - k] !== this.history[len - 1 - (k % p)]) {
          matches = false;
          break;
        }
      }
      if (matches) return p;
    }
    return null;
  }
}
