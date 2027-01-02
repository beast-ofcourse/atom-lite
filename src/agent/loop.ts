import type {
  AgentRuntimeOptions,
  AgentSession,
  ContextUsage,
  SessionEventLike,
  TurnTiming,
  TurnStepTiming,
} from "./types.js";
import { DEFAULT_LIMITS } from "../types.js";
import type {
  Message,
  AgentLimits,
  ModelVariant,
  ToolCall,
  ToolDefinition,
} from "../types.js";
import { DEFAULT_VARIANT_ID } from "../providers/model-catalog.js";
import {
  delay,
  ProviderRetryPolicy,
  withProviderRetry,
  type ProviderRetryOptions,
} from "../providers/retry.js";
import { toProviderError } from "../providers/provider-error.js";
import type {
  Tool,
  ToolContext,
  ToolResult,
  ToolSearchOutcome,
} from "../tools/types.js";
import { createCodeModeTool } from "../tools/codemode.js";
import {
  normalizeCodeModeSurface,
  selectBashOnlyTools,
  selectProviderTools,
  type CodeModeSurface,
} from "../codemode/selection.js";
import {
  rankEntries,
  searchWords,
  splitWords,
  type RankEntry,
} from "../codemode/ranking.js";
import { effectiveExposure, isLoadableExposure } from "../tools/exposure.js";
import {
  disabledToolsHint,
  enabledToolsHint,
  toolDisabledMessage,
} from "../tools/user-disabled.js";
import {
  firstInvalidParameterName,
  toolParameterEntries,
  type ToolParameterEntry,
} from "../tools/tool-parameters.js";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { executeToolBatch } from "../runtime/scheduler.js";
import {
  BASH_ONLY_INSTRUCTION,
  resolveShellToolName,
} from "../runtime/modes.js";
import {
  matchDisabledAlias,
  repairToolInput,
  resolveToolAlias,
  withToolRepairNote,
} from "../runtime/tool-input-repair.js";
import { LockManager } from "../runtime/locks.js";
import {
  touchFile as touchLspFile,
  getDiagnostics as getLspDiagnostics,
} from "../lsp/index.js";
import {
  ContextManager,
  type SummaryRequestShape,
} from "../context/manager.js";
import { isOverflowError } from "../context/checkpoint.js";
import { estimateMessageTokens } from "../context/budget.js";
import { discoverInstructionPaths } from "../context/instructions.js";
import { CacheWarmer } from "../context/warming.js";
import { CacheFingerprintTracker } from "../context/cache-diagnostics.js";
import {
  foldInstructionBaseline,
  initialBaseline,
  latestInstructionSources,
  recordInstructionChange,
  renderedInstructionTexts,
  type InstructionBaselineState,
} from "../context/instruction-baseline.js";
import {
  diffInstructionSources,
  renderInstructionUpdate,
} from "../context/instruction-deltas.js";
import {
  DEFAULT_SYSTEM_PROMPT,
  withRuntimeEnvironment,
} from "./system-prompt.js";
import { defaultShell, shellDisplayName } from "../security/process.js";
import {
  BackgroundTaskManager,
  type BackgroundTask,
  type ForegroundShellHost,
} from "../runtime/background-tasks.js";
import { formatSubagentCompletionNotice } from "../runtime/subagent-envelope.js";
import {
  GoalStore,
  checkGoalCompletion,
  type GoalState,
} from "../runtime/goal.js";
import {
  buildGoalReviewPacket,
  collectChangeEvidence,
  computeWorkFingerprint,
  parseGoalVerdict,
  validateGoalVerdict,
  type GoalReviewerSpawner,
  type ValidatedGoalVerdict,
} from "../runtime/goal-review.js";
import { modelRequestOptions, runModelTurn } from "./model-turn.js";
import { costForUsage } from "../usage/pricing.js";
import { eventToMessage, type SessionEvent } from "../sessions/events.js";
import {
  contextMessagesFromEntries,
  isBranchSummaryEntry,
  isCustomMessageEntry,
} from "../sessions/tree.js";
import {
  sessionSelectionFromEvents,
  type SessionSelection,
} from "../sessions/history.js";
import { TurnRecorder } from "./turn-recorder.js";
import type { TelemetryEmitter } from "../telemetry/client.js";
import {
  classifyError,
  type ErrorClass,
  type ToolVia,
} from "../telemetry/events.js";
import type { AgentPersona } from "../agents/registry.js";
import { composePersonaSystemPrompt } from "../agents/persona.js";
import type { AtomEvent } from "../extensions/types.js";

/** The minimal session surface the runtime needs to append state events. */
type EventSession = Pick<AgentSession, "appendEvent">;

/** Cache-relevant settings captured when a real request is dispatched. */
interface RequestSettingsSnapshot {
  sessionId?: string;
  model: string;
  tools: ToolDefinition[];
  variant?: ModelVariant;
  options: Record<string, unknown>;
}

/** Optional handler probe a dispatch function may carry so callers can skip
 * wrapping entirely when no extension handles an event. */
export interface ExtensionDispatchProbe {
  hasHandler?: (event: AtomEvent) => boolean;
}

type ExtensionDispatchFn = ((
  event: AtomEvent,
  payload: unknown,
) => Promise<unknown[]> | unknown[]) &
  ExtensionDispatchProbe;

type DispatchDecision = {
  continue?: unknown;
  block?: unknown;
  terminate?: unknown;
  input?: unknown;
};

const INTERRUPTED_TOOL_RESULT =
  "INTERRUPTED: tool call did not complete before the previous turn ended.";
const LSP_DIAGNOSTICS_TOTAL_BUDGET_MS = 1000;
const MAX_GOAL_REVIEW_ROUNDS = 2;
const MAX_STOP_GATE_NUDGES = 2;
// A failed exploratory read or a rejected goal completion is not evidence the
// deliverable is unfinished; failures that change or check the environment are.
const STOP_GATE_TOOLS: Record<string, true> = {
  bash: true,
  write: true,
  edit: true,
};

/** Short, readable head of a failed tool result for the stop-gate nudge. */
function compactToolFailure(content: string): string {
  const head = content.split("\n").slice(0, 8).join("\n");
  return head.length > 500 ? `${head.slice(0, 500)}\n…` : head;
}

// Explicit test-summary lines, not stray words: an agent grepping for "FAIL"
// or reading a log must not be nudged, but a check that ended with failures
// must be. One pattern per common runner output shape.
const FAILING_CHECK_PATTERNS: RegExp[] = [
  /\bpass(?:ed)?[=:]\s*\d+[\s,;]+fail(?:ed)?[=:]\s*[1-9]\d*/i,
  /\b[1-9]\d* failed\b[^.]*\b\d+ passed\b/i,
  /\b\d+ passed\b[^.]*\b[1-9]\d* failed\b/i,
  /^\s*# fail [1-9]\d*/,
  /^\s*FAILED\s/,
  /^\s*not ok \d+/,
  /^\s*--- FAIL/,
  /^\s*FAIL\s+\S/,
];

/** The first line of a successful command's output that reports failures. */
function firstFailingCheck(output: string): string | null {
  for (const line of output.split("\n")) {
    if (FAILING_CHECK_PATTERNS.some((pattern) => pattern.test(line))) {
      return line.trim().slice(0, 300);
    }
  }
  return null;
}

// A policy refusal is a decision, not a failure to repair: the model already
// has the message and retrying the same call changes nothing.
const POLICY_REFUSAL_PATTERN =
  /APPROVAL_REQUIRED|PERMISSION_DENIED|PERMISSION_REQUIRED|PATH_OUTSIDE_WORKSPACE|Plan mode is active|blocked by extension/;

/**
 * Evidence that the last tool result leaves the work unverified: a failed
 * call that changed or checked the environment, or a successful bash run whose
 * output reports failing tests.
 */
function stopGateEvidence(result: {
  name: string;
  content?: unknown;
  isError?: boolean;
}): string | null {
  const content = result.content;
  if (typeof content !== "string") return null;
  if (result.isError) {
    if (!STOP_GATE_TOOLS[result.name]) return null;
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
function truncateToolOutput(content: string, limit: number): string {
  if (Buffer.byteLength(content, "utf8") <= limit) return content;
  const buf = Buffer.from(content, "utf8");
  const noticeReserve = 80;
  if (limit <= noticeReserve) {
    let headEnd = Math.max(0, Math.min(limit, buf.length));
    while (headEnd > 0 && (buf[headEnd] & 0xc0) === 0x80) headEnd--;
    return buf.subarray(0, headEnd).toString("utf8");
  }
  let headBytes = Math.ceil((limit - noticeReserve) * 0.6);
  let tailBytes = limit - noticeReserve - headBytes;
  for (;;) {
    let headEnd = headBytes;
    while (headEnd > 0 && (buf[headEnd] & 0xc0) === 0x80) headEnd--;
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

function goalReviewExhaustedText(rounds: number, summary?: string): string {
  return `\n\nGoal not verified: independent review did not pass after ${rounds} round(s)${summary ? ` — ${summary}` : ""}. The goal remains active. Run /goal resume to re-verify, /goal complete to accept as-is, or /goal clear to drop it.`;
}

function formatGoalReviewFindings(verdict: ValidatedGoalVerdict): string {
  const lines: string[] = [];
  if (verdict.reason) lines.push(`Reason: ${verdict.reason}`);
  for (const finding of verdict.findings) {
    const where = finding.file
      ? `${finding.file}${finding.line ? `:${finding.line}` : ""}`
      : "workspace";
    lines.push(
      `[${finding.severity}] ${where}: ${finding.issue}${finding.fix ? ` Fix: ${finding.fix}` : ""}`,
    );
  }
  for (const criterion of verdict.criteria) {
    if (!criterion.met) lines.push(`Unmet criterion: ${criterion.criterion}`);
  }
  if (lines.length === 0)
    lines.push(verdict.summary || "No findings supplied.");
  return lines.join("\n");
}

/** Fill in synthetic tool results for tool calls left dangling in history. */
function repairDanglingToolCalls(messages: Message[]): {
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

/**
 * Events on the session's active root-to-leaf path, when the session
 * exposes a projection. Legacy session doubles without one return
 * undefined so callers can preserve their existing behaviour.
 */
export function activeSessionEvents(
  session: unknown,
): SessionEventLike[] | undefined {
  const events = (session as { events?: unknown } | undefined)?.events;
  if (Array.isArray(events)) return events as SessionEventLike[];
  const getActivePath = (session as { getActivePath?: unknown } | undefined)
    ?.getActivePath;
  if (typeof getActivePath === "function") {
    try {
      const path = (getActivePath as () => unknown).call(session);
      if (Array.isArray(path)) return path as SessionEventLike[];
    } catch {
      // A throwing projection must not break restore; callers fall back
      // to the session's live messages.
      return undefined;
    }
  }
  return undefined;
}

/** Find the newest event of a given type without copying the event log. */
function latestEvent(
  session: unknown,
  type: string,
): SessionEventLike | undefined {
  const events = activeSessionEvents(session);
  if (!events) return undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]?.type === type) return events[i];
  }
  return undefined;
}

function parseInstructionLabel(
  text: string,
): { key: string; content: string } | undefined {
  const prefix = "Instructions from: ";
  if (!text.startsWith(prefix)) return undefined;
  const newline = text.indexOf("\n");
  if (newline === -1) return undefined;
  const key = text.slice(prefix.length, newline);
  if (key === "") return undefined;
  return { key, content: text.slice(newline + 1) };
}

function isContextMarkerEntry(event: SessionEventLike): boolean {
  return (
    isBranchSummaryEntry(event as SessionEvent) ||
    isCustomMessageEntry(event as SessionEvent)
  );
}

function sameMessage(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

/** Whether `candidates` contains `messages` in order (greedy match). */
function containsMessages(candidates: Message[], messages: Message[]): boolean {
  let matched = 0;
  for (const message of candidates) {
    if (matched < messages.length && sameMessage(message, messages[matched])) {
      matched += 1;
    }
  }
  return matched === messages.length;
}

/** Live messages with branch-summary and custom-message markers merged in
 * path order. Returns the live array untouched when there is nothing to merge. */
function mergeContextMarkers(
  events: SessionEvent[],
  messages: Message[],
): Message[] {
  if (!events.some(isContextMarkerEntry)) return messages;
  const merged: Message[] = [];
  let index = 0;
  for (const event of events) {
    if (isContextMarkerEntry(event)) {
      merged.push(...contextMessagesFromEntries([event]));
      continue;
    }
    const message = eventToMessage(event);
    if (message) {
      merged.push(index < messages.length ? messages[index++] : message);
    }
  }
  while (index < messages.length) merged.push(messages[index++]);
  return merged;
}

/**
 * Model-context history for a session: live messages plus branch-summary
 * and custom-message markers from the active path, in path order. The
 * store's `getContextMessages()` is used only when it still agrees with
 * the live messages (some callers replace or repair `session.messages`
 * directly); otherwise markers are merged into the live messages so
 * those edits are never lost. Sessions without any tree surface simply
 * return their live messages.
 */
export function sessionContextMessages(session: unknown): Message[] {
  const live = (session as { messages?: unknown } | undefined)?.messages;
  const messages = Array.isArray(live) ? (live as Message[]) : [];
  const events = activeSessionEvents(session) as SessionEvent[] | undefined;
  const getContextMessages = (
    session as { getContextMessages?: unknown } | undefined
  )?.getContextMessages;

  if (events) {
    const fromEvents = contextMessagesFromEntries(events);
    let messageEvents = 0;
    for (const event of events) {
      if (eventToMessage(event) !== null) messageEvents += 1;
    }
    const markerCount = Math.max(0, fromEvents.length - messageEvents);
    const expected = messages.length + markerCount;
    if (
      fromEvents.length !== expected ||
      !containsMessages(fromEvents, messages)
    ) {
      // The store projects these same events, so a projection that disagrees
      // with them cannot be returned; skip rebuilding it.
      return mergeContextMarkers(events, messages);
    }
    if (typeof getContextMessages === "function") {
      try {
        const projected = (getContextMessages as () => unknown).call(session);
        if (
          Array.isArray(projected) &&
          projected.length === expected &&
          containsMessages(projected as Message[], messages)
        ) {
          return projected as Message[];
        }
      } catch {
        // Fall through to merging markers into the live messages.
      }
    }
    return mergeContextMarkers(events, messages);
  }

  if (typeof getContextMessages === "function") {
    try {
      const projected = (getContextMessages as () => unknown).call(session);
      if (
        Array.isArray(projected) &&
        containsMessages(projected as Message[], messages)
      ) {
        return projected as Message[];
      }
    } catch {
      // Fall through to the live messages.
    }
  }
  return messages;
}

export interface SessionCompactionMemory {
  summary: string;
  coveredCount: number;
  checkpoint: import("../context/manager.js").MemoryCheckpoint | null;
}

/**
 * Latest compaction checkpoint on the active path, with coverage
 * recomputed in model-context coordinates (branch-summary markers count
 * as messages). A checkpoint stored against `session.messages` counts
 * therefore still slices the context history at the right place after
 * navigation. Returns null when the active path carries no compaction.
 */
export function sessionCompactionMemory(
  session: unknown,
): SessionCompactionMemory | null {
  const events = activeSessionEvents(session);
  if (!events) return null;
  let index = -1;
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]?.type === "context_compacted") {
      index = i;
      break;
    }
  }
  if (index < 0) return null;
  const latest = events[index];
  const summary = typeof latest.summary === "string" ? latest.summary : null;
  if (!summary) return null;
  const context = sessionContextMessages(session);
  const stored =
    typeof latest.coveredCount === "number" &&
    Number.isFinite(latest.coveredCount)
      ? Math.max(0, Math.floor(latest.coveredCount))
      : undefined;
  const before = events.slice(0, index) as SessionEvent[];
  const eventsDescribePath =
    typeof (session as { getContextMessages?: unknown } | undefined)
      ?.getContextMessages === "function" ||
    before.some((e) => eventToMessage(e) !== null || isContextMarkerEntry(e));
  const covered = eventsDescribePath
    ? contextMessagesFromEntries(before).length
    : (stored ?? 0);
  const coveredCount = Math.min(covered, context.length);
  const checkpoint =
    latest.schemaVersion === 1
      ? {
          ...(latest as unknown as import("../context/manager.js").MemoryCheckpoint),
          coveredCount,
        }
      : null;
  return { summary, coveredCount, checkpoint };
}

/** Provider cache affinity: a fork or child session shares its source's cache. */
export function sessionAffinityId(session: {
  id?: string;
  parentSession?: string;
}): string | undefined {
  return session.parentSession ?? session.id;
}

/** Provider/model/variant selection last recorded on the active path. */
export function sessionSelectionForSession(session: unknown): SessionSelection {
  const events = activeSessionEvents(session) ?? [];
  return sessionSelectionFromEvents(events);
}

export class AgentRuntime {
  private provider: AgentRuntimeOptions["provider"];
  private model: string;
  private readonly initialModel: string;
  private workspace: string;
  private approvals: AgentRuntimeOptions["approvals"];
  private questions: AgentRuntimeOptions["questions"];
  private web: AgentRuntimeOptions["web"];
  private shell: AgentRuntimeOptions["shell"];
  private formatter: AgentRuntimeOptions["formatter"];
  private readonly promptShell: string;
  private mode: "plan" | "yolo";
  private bashOnly: boolean;
  private codeModeCatalog: string | null = null;
  private maxTokensPerSession: number | null;
  private maxTokensPerTurn: number | null;
  private timeBudgetSec: number | null;
  private deadline: number | null = null;
  private totalTokensUsed: number;
  private contextManager: ContextManager;
  private pendingCompactionFailure: {
    model: string;
    strategy: string;
  } | null = null;
  /** System prompt without host environment or persona, used when recomposing. */
  private rawSystemPrompt: string;
  /** System prompt without any persona body, used when recomposing. */
  private baseSystemPrompt: string;
  private persona: AgentPersona | undefined;
  private onEvent: AgentRuntimeOptions["onEvent"];
  private streamToolDiffs: boolean;
  private tools: AgentRuntimeOptions["tools"];
  private effort: string;
  private reasoning: string;
  private variantId: string;
  private variants: ModelVariant[];
  private bashConcurrency: "serial" | "parallel";
  private toolMap: Map<string, AgentRuntimeOptions["tools"][number]> =
    new Map();
  private codeModeContext: ToolContext | null = null;
  private codeModeOptionsValue: AgentRuntimeOptions["codeMode"];
  private limits: AgentLimits;
  private extensionDispatch: ExtensionDispatchFn | undefined;
  private retryOptions: Partial<ProviderRetryOptions> | undefined;
  private usageLedger: AgentRuntimeOptions["usageLedger"];
  private lockManager: LockManager;
  private steeringQueue: string[] | undefined;
  private telemetry: TelemetryEmitter | undefined;
  private subagentStartContext: AgentRuntimeOptions["subagentStartContext"];
  private usageSessionId: string | undefined;
  private usageAttribution: AgentRuntimeOptions["usageAttribution"];
  private turnToolRuns = 0;
  private turnActive = false;

  private contextWindow: number | undefined;
  private contextUsed: number | undefined;
  private cumulativeInput = 0;
  private cumulativeOutput = 0;
  private cumulativeCacheRead = 0;
  private cumulativeCacheWrite = 0;
  private cumulativeCost = 0;
  private latestCacheHitRate: number | undefined;
  private cumulativeCacheHitRate: number | undefined;
  private supportsVision: boolean | undefined;
  private backgroundTasks: BackgroundTaskManager | undefined;
  private foregroundShellHost: ForegroundShellHost | undefined;
  private currentSession?: Pick<
    AgentSession,
    "appendMessage" | "appendEvent" | "id" | "parentSession"
  >;
  private goalStore: GoalStore;
  private goalReviewer: GoalReviewerSpawner | undefined;
  private turnChangedPaths = new Set<string>();
  private turnBashCommands: string[] = [];
  private turnIndex = 0;
  private goalStoreInjected: boolean;
  private warmer: CacheWarmer | null = null;
  private lastRequestSettings: RequestSettingsSnapshot | null = null;
  private readonly cacheTracker = new CacheFingerprintTracker();
  private loadedToolNames = new Set<string>();
  private disabledToolNames = new Set<string>();
  private previousDisabledTools: string[] | null = null;
  private pendingEnabledTools = new Set<string>();
  private getDisabledToolsExternal: (() => readonly string[]) | undefined;
  private pendingToolChangeDetail: string | undefined;
  private toolsetVersion = 0;
  private toolDefinitionTokens = 0;
  private providerToolsCache: {
    version: number;
    surface: CodeModeSurface;
    availability: string;
    source: AgentRuntimeOptions["tools"];
    tools: AgentRuntimeOptions["tools"];
  } | null = null;
  private dispatchToolMapCache: {
    version: number;
    toolMap: Map<string, AgentRuntimeOptions["tools"][number]>;
    map: Map<string, AgentRuntimeOptions["tools"][number]>;
  } | null = null;

  constructor(options: AgentRuntimeOptions) {
    this.provider = options.provider;
    this.model = options.model ?? options.provider.model ?? "default";
    this.initialModel = this.model;
    this.workspace = options.workspace ?? process.cwd();
    this.approvals = options.approvals;
    this.questions = options.questions;
    this.web = options.web;
    this.shell = options.shell;
    this.formatter = options.formatter;
    this.promptShell = options.shell?.shellPath
      ? shellDisplayName(options.shell)
      : defaultShell();
    this.codeModeOptionsValue = options.codeMode;
    this.disabledToolNames = new Set(options.disabledTools ?? []);
    this.getDisabledToolsExternal = options.getDisabledTools;
    this.mode = options.mode ?? "yolo";
    this.bashOnly = options.bashOnly === true;
    this.maxTokensPerSession = options.maxTokensPerSession ?? null;
    this.maxTokensPerTurn = options.maxTokensPerTurn ?? null;
    this.timeBudgetSec = options.timeBudgetSec ?? null;
    this.totalTokensUsed = 0;
    this.onEvent = options.onEvent;
    this.streamToolDiffs = options.streamToolDiffs === true;
    this.tools = options.tools;
    this.effort = options.effort ?? "medium";
    this.reasoning = options.reasoning ?? options.effort ?? "medium";
    this.variantId = options.variant ?? DEFAULT_VARIANT_ID;
    this.variants = options.variants ?? [];
    this.bashConcurrency = options.bashConcurrency ?? "parallel";
    this.contextManager =
      options.contextManager ??
      new ContextManager({
        systemPrompt: options.systemPrompt ?? DEFAULT_SYSTEM_PROMPT,
        maxInputTokens: null,
        reserveOutputTokens: 4096,
        compactAtPercent: 85,
        maxProjectInstructionBytes: 30000,
        provider: options.provider,
        model: options.model ?? options.provider.model ?? "default",
        usageLedger: options.usageLedger,
        keepTokens: options.keepTokens,
        instructions: options.instructions,
        instructionUrlContent: options.instructionUrlContent,
        buffer: options.buffer,
        background: options.background,
        compactionStrategy: options.compactionStrategy,
        cacheMode: options.cacheMode,
      });
    this.contextManager.setCompactionLifecycleCallback((phase, detail) => {
      if (phase === "started") {
        this.onEvent?.({ type: "context_compaction_started", ...detail });
      } else {
        this.pendingCompactionFailure = {
          model: detail.model,
          strategy: detail.strategy,
        };
      }
    });
    this.rawSystemPrompt =
      options.systemPrompt ?? this.contextManager.getSystemPrompt();
    this.baseSystemPrompt = withRuntimeEnvironment(
      this.rawSystemPrompt,
      this.workspace,
      this.promptShell,
    );
    this.contextManager.setSystemPrompt(this.baseSystemPrompt);
    this.persona = options.persona;
    if (this.persona) {
      this.contextManager.setSystemPrompt(
        composePersonaSystemPrompt(this.baseSystemPrompt, this.persona),
      );
    }
    this.backgroundTasks =
      options.backgroundTasks === null
        ? undefined
        : (options.backgroundTasks ?? new BackgroundTaskManager());
    this.foregroundShellHost =
      options.foregroundShellHost ?? this.backgroundTasks;
    this.backgroundTasks?.setOnComplete((t) =>
      this.notifyBackgroundCompletion(t),
    );

    this.setTools(options.tools);
    this.limits = { ...DEFAULT_LIMITS, ...(options.limits ?? {}) };
    this.extensionDispatch = options.extensionDispatch;
    this.retryOptions = options.retry;
    this.usageLedger = options.usageLedger;
    this.lockManager = options.lockManager ?? new LockManager();
    this.steeringQueue = options.steeringQueue;
    this.telemetry = options.telemetry;
    this.subagentStartContext = options.subagentStartContext;
    this.usageSessionId = options.usageSessionId;
    this.usageAttribution = options.usageAttribution;
    this.contextWindow = options.contextWindow;
    this.supportsVision = options.supportsVision;
    this.goalStore = options.goalStore ?? new GoalStore();
    this.goalStoreInjected = options.goalStore !== undefined;
    this.goalReviewer = options.goalReviewer;
    this.contextManager.setModelContextWindow(options.contextWindow);
    if (options.allowWarming !== false) {
      this.warmer = new CacheWarmer({
        provider: this.provider,
        warming: options.warming,
      });
      this.contextManager.setModelRequestObserver({
        onStart: (request) => this.warmer?.beginRequest(request),
        onEnd: () => {
          void this.warmer?.endRequest();
        },
      });
    }
  }

  private notifyBackgroundCompletion(t: BackgroundTask): void {
    this.onEvent?.({
      type: "background_task_complete",
      id: t.id,
      kind: t.type,
      status: t.status,
      exitCode: t.exitCode,
    });
    // Cancelled jobs need no steering notice: a task-tool cancel already
    // reported itself to the model, and abort-path cancelAll would
    // otherwise inject one stale notice per job into the next turn.
    if (t.status === "cancelled") return;
    const notice = t.envelope
      ? formatSubagentCompletionNotice(t.id, t.envelope)
      : `[background task completed] Task ${t.id} (${t.type}) finished with status ${t.status} (exit ${t.exitCode ?? "null"}). Output:\n${t.output}\nContinue only if the result changes what you are doing; otherwise answer the user.`;
    if (this.steeringQueue) this.steeringQueue.push(notice);
    else
      this.currentSession?.appendMessage({
        role: "system",
        content: notice,
      });
  }

  switchModel(provider: AgentRuntimeOptions["provider"], model?: string): void {
    this.warmer?.reset();
    this.provider = provider;
    if (model) this.model = model;
    this.warmer?.setProvider(provider);
    this.contextManager.setProvider(provider, this.model);
    // The new model has a fresh window; usage from the old one is meaningless.
    this.contextUsed = undefined;
    this.onEvent?.({
      type: "model_switched",
      provider: provider.id,
      model: this.model,
    });
    this.emitContextUsage();
  }

  /** Point subsequent tools and approvals at a different workspace. */
  setWorkspace(workspace: string): void {
    this.workspace = workspace;
    this.baseSystemPrompt = withRuntimeEnvironment(
      this.rawSystemPrompt,
      workspace,
      this.promptShell,
    );
    this.contextManager.setSystemPrompt(
      composePersonaSystemPrompt(this.baseSystemPrompt, this.persona),
    );
  }

  /** Update the context window for the selected model (metadata may arrive late). */
  setContextWindow(window: number | undefined): void {
    const next =
      typeof window === "number" && Number.isFinite(window) && window > 0
        ? Math.floor(window)
        : undefined;
    if (next === this.contextWindow) return;
    this.contextWindow = next;
    this.contextManager.setModelContextWindow(next);
    this.emitContextUsage();
  }

  setSupportsVision(value: boolean | undefined): void {
    this.supportsVision = value;
  }

  getContextUsage(): ContextUsage {
    const used = this.contextUsed;
    const window = this.contextWindow;
    const tokens = used ?? null;
    const contextWindow = window ?? null;
    const percent =
      typeof used === "number" && typeof window === "number" && window > 0
        ? (used / window) * 100
        : null;
    return {
      used,
      window,
      tokens,
      contextWindow,
      percent,
    };
  }

  getCumulativeUsage() {
    return {
      input: this.cumulativeInput,
      output: this.cumulativeOutput,
      cacheRead: this.cumulativeCacheRead,
      cacheWrite: this.cumulativeCacheWrite,
      cost: this.cumulativeCost,
      cacheHitRate: this.latestCacheHitRate,
      cumulativeCacheHitRate: this.cumulativeCacheHitRate,
    };
  }

  /** Reset per-session context usage (e.g. when starting a new session). */
  resetContextUsage(): void {
    this.warmer?.reset();
    this.cacheTracker.reset();
    this.deadline = null;
    this.contextUsed = undefined;
    this.totalTokensUsed = 0;
    this.cumulativeInput = 0;
    this.cumulativeOutput = 0;
    this.cumulativeCacheRead = 0;
    this.cumulativeCacheWrite = 0;
    this.cumulativeCost = 0;
    this.latestCacheHitRate = undefined;
    this.cumulativeCacheHitRate = undefined;
    this.contextManager.setSessionMemory(null);
    this.contextManager.cancelBackgroundCompaction();
    this.contextManager.resetUsage();
    this.emitContextUsage();
  }

  private emitContextUsage(): void {
    const usage = this.getContextUsage();
    this.onEvent?.({
      type: "context_usage",
      used: this.contextUsed,
      window: this.contextWindow,
      tokens: usage.tokens,
      contextWindow: usage.contextWindow,
      percent: usage.percent,
    });
  }

  private emitCompactionFailure(reason: string): void {
    const detail = this.pendingCompactionFailure;
    this.pendingCompactionFailure = null;
    this.onEvent?.({
      type: "context_compaction_failed",
      model: detail?.model ?? this.model,
      strategy: detail?.strategy ?? "summary",
      reason,
    });
  }

  setVariant(id: string): void {
    this.variantId = id;
  }

  setVariants(variants: ModelVariant[]): void {
    this.variants = variants;
  }

  getVariant(): string {
    return this.variantId;
  }

  setEffort(effort: string): void {
    this.effort = effort;
    this.reasoning = effort;
    this.variantId = effort;
  }

  setReasoning(reasoning: string): void {
    this.reasoning = reasoning;
    this.effort = reasoning;
    this.variantId = reasoning;
  }

  private currentVariant(): ModelVariant | undefined {
    return this.variants.find((variant) => variant.id === this.variantId);
  }

  private currentRequestOptions(): Record<string, unknown> {
    return modelRequestOptions({
      effort: this.effort,
      reasoning: this.reasoning,
      temperature: this.persona?.temperature,
    });
  }

  private currentRequestSettings(
    session: { id?: string; parentSession?: string },
    tools: ToolDefinition[],
  ): RequestSettingsSnapshot {
    return {
      sessionId: sessionAffinityId(session),
      model: this.model,
      tools,
      variant: this.currentVariant(),
      options: this.currentRequestOptions(),
    };
  }

  private summaryShapeFrom(
    settings: RequestSettingsSnapshot,
  ): SummaryRequestShape {
    return {
      sessionId: settings.sessionId,
      tools: settings.tools,
      variant: settings.variant,
      options: settings.options,
    };
  }

  /** Snapshot the cache-relevant settings of the real request being dispatched. */
  private captureRequestSettings(
    session: { id?: string; parentSession?: string },
    tools: ToolDefinition[],
  ): void {
    const snapshot = this.currentRequestSettings(session, tools);
    this.lastRequestSettings = snapshot;
    this.contextManager.setSummaryShape(this.summaryShapeFrom(snapshot));
  }

  /**
   * Summary shape reuses the last real request's snapshot only while it matches
   * this session and model; otherwise it falls back to current settings.
   */
  private summaryRequestShape(
    session: { id?: string; parentSession?: string },
    tools: ToolDefinition[],
  ): SummaryRequestShape {
    const snapshot = this.lastRequestSettings;
    if (
      snapshot &&
      snapshot.sessionId === sessionAffinityId(session) &&
      snapshot.model === this.model
    ) {
      return this.summaryShapeFrom(snapshot);
    }
    return this.summaryShapeFrom(this.currentRequestSettings(session, tools));
  }

  private async beginWarming(
    messages: Message[],
    tools: ToolDefinition[],
    session: { id?: string; parentSession?: string },
  ): Promise<void> {
    await this.warmer?.beginRequest({
      model: this.model,
      messages,
      tools,
      variant: this.currentVariant(),
      options: this.currentRequestOptions(),
      sessionId: sessionAffinityId(session),
    });
  }

  setMode(mode: "plan" | "yolo"): void {
    this.mode = mode;
  }

  getMode(): "plan" | "yolo" {
    return this.mode;
  }

  setBashOnly(enabled: boolean): void {
    const next = enabled === true;
    if (this.bashOnly === next) return;
    this.bashOnly = next;
    this.applyCodeModeCatalog();
    this.pendingToolChangeDetail = "bash-only";
    this.refreshToolTokenOverhead();
  }

  getBashOnly(): boolean {
    return this.bashOnly;
  }

  /**
   * Switch the active persona without touching conversation history. The next
   * context build picks up the recomposed system prompt, temperature, and
   * permission policy.
   */
  setPersona(persona: AgentPersona | undefined): void {
    this.persona = persona;
    this.contextManager.setSystemPrompt(
      composePersonaSystemPrompt(this.baseSystemPrompt, persona),
    );
  }

  /** Force the next context build to rescan AGENTS.md and skills from disk. */
  invalidateContextCaches(): void {
    this.contextManager.invalidateCaches();
  }

  /** Register instruction files found beside a path the agent just read. */
  noteReadPath(readPath: string): void {
    try {
      const discovered = discoverInstructionPaths(this.workspace, readPath);
      this.contextManager.noteDiscoveredInstructions(
        discovered,
        this.workspace,
      );
    } catch {
      // Discovery is best effort; a read must not fail because of it.
    }
  }

  getPersona(): AgentPersona | undefined {
    return this.persona;
  }

  registerJobRecovery(
    kind: import("../runtime/background-tasks.js").JobKind,
    recoverer: import("../runtime/background-tasks.js").JobRecoverer,
  ): void {
    this.backgroundTasks?.registerRecovery(kind, recoverer);
  }

  setSteeringQueue(queue: string[]): void {
    this.steeringQueue = queue;
  }

  /** Code Mode catalog block appended to the system prompt (null clears it). */
  setCodeModeCatalog(text: string | null): void {
    this.codeModeCatalog = text;
    this.applyCodeModeCatalog();
  }

  private applyCodeModeCatalog(): void {
    this.contextManager.setPromptSuffix(
      this.bashOnly ? null : this.codeModeCatalog,
    );
  }

  getLoadedTools(): ReadonlySet<string> {
    return this.loadedToolNames;
  }

  activateTools(names: readonly string[]): string[] {
    const added: string[] = [];
    const seen = new Set<string>();
    for (const name of names) {
      if (seen.has(name)) continue;
      seen.add(name);
      if (this.loadedToolNames.has(name)) continue;
      if (this.isToolDisabled(name)) continue;
      const tool = this.toolMap.get(name);
      if (!tool) continue;
      if (!isLoadableExposure(effectiveExposure(tool))) continue;
      added.push(name);
    }
    if (added.length === 0) return [];
    for (const name of added) this.loadedToolNames.add(name);
    this.currentSession?.appendEvent?.({
      type: "tool_loaded",
      names: [...added],
    });
    this.pendingToolChangeDetail = "tool_search";
    // setTools rebuilds the Code Mode tool against the new loaded set and
    // bumps toolsetVersion, invalidating the provider and dispatch caches.
    this.setTools(this.tools);
    return added;
  }

  searchAndActivateTools(query: string, limit: number): ToolSearchOutcome {
    const providerToolNames = new Set(
      this.providerTools().map((tool) => tool.definition.name),
    );
    const candidates = this.tools.filter((tool) => {
      if (this.isToolDisabled(tool.definition.name)) return false;
      if (!isLoadableExposure(effectiveExposure(tool))) return false;
      return !providerToolNames.has(tool.definition.name);
    });
    const entries = candidates.map((tool, position) => {
      const name = tool.definition.name;
      const segments = name
        .split(/\.|__/)
        .filter((segment) => segment.length > 0);
      const localName = segments.at(-1) ?? name;
      const parameterEntries = toolParameterEntries(tool);
      const entry: RankEntry & {
        tool: Tool;
        parameterEntries: ToolParameterEntry[];
      } = {
        key: name,
        name: localName,
        position,
        nameLength: splitWords(localName).length,
        tool,
        parameterEntries,
        text: () => ({
          namespace: segments.slice(0, -1),
          name: [localName],
          description: [tool.definition.description],
          parameters: parameterEntries.flatMap((parameter) =>
            parameter.description === undefined
              ? [parameter.name]
              : [parameter.name, parameter.description],
          ),
          namespaceDescription: tool.mcpServer?.description
            ? [tool.mcpServer.description]
            : [],
        }),
      };
      return entry;
    });
    const trimmedQuery = query.trim();
    const hasTerms = searchWords(trimmedQuery).length > 0;
    let ranked: typeof entries;
    if (hasTerms) {
      ranked = rankEntries(entries, trimmedQuery, entries);
    } else {
      const normalized = trimmedQuery.toLowerCase();
      ranked = entries
        .filter(
          (entry) =>
            entry.name.toLowerCase() === normalized ||
            entry.key.toLowerCase() === normalized,
        )
        .sort((left, right) =>
          left.key < right.key ? -1 : left.key > right.key ? 1 : 0,
        );
    }
    if (ranked.length === 0) return { loaded: [], skipped: [] };
    const skipped: ToolSearchOutcome["skipped"] = [];
    const selected: Array<{ name: string; description: string }> = [];
    for (const entry of ranked) {
      if (selected.length >= limit) break;
      const invalidParameter = firstInvalidParameterName(
        entry.parameterEntries,
      );
      if (invalidParameter !== undefined) {
        skipped.push({ name: entry.key, parameter: invalidParameter });
        continue;
      }
      selected.push({
        name: entry.key,
        description: entry.tool.definition.description,
      });
    }
    const added = new Set(
      this.activateTools(selected.map((entry) => entry.name)),
    );
    const loaded = selected
      .filter((entry) => added.has(entry.name))
      .map((entry) => ({
        name: entry.name,
        description: entry.description,
      }));
    return { loaded, skipped };
  }

  /**
   * Rebuild the loaded-tool set from `tool_loaded` events on the active path.
   * Sessions without an active-path projection keep the current set.
   */
  restoreLoadedTools(session: unknown): void {
    const events = activeSessionEvents(session);
    if (!events) return;
    const next = new Set<string>();
    for (const event of events) {
      if (event?.type !== "tool_loaded") continue;
      const names = (event as { names?: unknown }).names;
      if (!Array.isArray(names)) continue;
      for (const name of names) {
        if (typeof name === "string" && name) next.add(name);
      }
    }
    if (
      next.size === this.loadedToolNames.size &&
      [...next].every((name) => this.loadedToolNames.has(name))
    ) {
      return;
    }
    this.loadedToolNames.clear();
    for (const name of next) this.loadedToolNames.add(name);
    this.setTools(this.tools);
  }

  /** Tools offered to the model directly; hidden tools stay callable from Code Mode scripts. */
  providerTools(): AgentRuntimeOptions["tools"] {
    const surface = this.codeModeSurface();
    const availability = this.toolAvailabilityKey();
    const cache = this.providerToolsCache;
    if (
      cache &&
      cache.version === this.toolsetVersion &&
      cache.surface === surface &&
      cache.availability === availability &&
      cache.source === this.tools
    ) {
      return cache.tools;
    }
    const tools = this.selectOfferedTools(this.tools, surface).filter((tool) =>
      this.toolAvailable(tool.definition.name),
    );
    this.providerToolsCache = {
      version: this.toolsetVersion,
      surface,
      availability,
      source: this.tools,
      tools,
    };
    return tools;
  }

  private selectOfferedTools(
    tools: AgentRuntimeOptions["tools"],
    surface: CodeModeSurface,
  ): AgentRuntimeOptions["tools"] {
    return this.bashOnly
      ? selectBashOnlyTools(tools)
      : selectProviderTools(tools, surface, this.loadedToolNames);
  }

  /**
   * The question bridge exists only in interactive clients. The goal tool
   * stays advertised for the whole session: hiding it until a goal exists
   * would rewrite the leading tool declaration mid-session and invalidate
   * the cached prefix. Calling it without a goal returns GOAL_NOT_SET.
   */
  private toolAvailable(name: string): boolean {
    if (this.isToolDisabled(name)) return false;
    if (name === "question") return this.questions !== undefined;
    return true;
  }

  private toolAvailabilityKey(): string {
    return `${this.questions ? "ask" : ""}|${this.getDisabledTools().join(",")}`;
  }

  /** Whether the configured dispatch has a handler for `event`. Absent a
   * handler probe on the dispatch function, assume yes and let the call
   * itself take the fast path. */
  private extensionHasHandler(event: AtomEvent): boolean {
    const dispatch = this.extensionDispatch;
    if (!dispatch) return false;
    return dispatch.hasHandler ? dispatch.hasHandler(event) : true;
  }

  private dispatchExtension(
    event: AtomEvent,
    payload: unknown,
  ): Promise<unknown[]> | unknown[] | undefined {
    if (!this.extensionDispatch || !this.extensionHasHandler(event)) {
      return undefined;
    }
    return this.extensionDispatch(event, payload);
  }

  /** Tool map emitting tool_execution_start/end, memoized per toolset
   * version. Returns the bare tool map when dispatch cannot observe
   * executions, so no wrappers are built in that case. */
  private dispatchToolMap(): Map<string, AgentRuntimeOptions["tools"][number]> {
    if (
      !this.extensionDispatch ||
      (!this.extensionHasHandler("tool_execution_start") &&
        !this.extensionHasHandler("tool_execution_end"))
    ) {
      return this.toolMap;
    }
    const cache = this.dispatchToolMapCache;
    if (
      cache &&
      cache.version === this.toolsetVersion &&
      cache.toolMap === this.toolMap
    ) {
      return cache.map;
    }
    const wrapped = new Map(this.toolMap);
    for (const [name, tool] of this.toolMap) {
      wrapped.set(name, {
        ...tool,
        execute: async (call: ToolCall, ctx2: ToolContext) => {
          await this.dispatchExtension("tool_execution_start", {
            type: "tool_execution_start",
            toolCallId: call.id,
            name: call.name,
            args: call.arguments,
          });
          let result: ToolResult;
          try {
            result = await tool.execute(call, ctx2);
          } catch (err) {
            result = {
              toolCallId: call.id,
              name: call.name,
              content: `COMMAND_FAILED: ${err instanceof Error ? err.message : String(err)}`,
              isError: true,
            };
          }
          await this.dispatchExtension("tool_execution_end", {
            type: "tool_execution_end",
            toolCallId: call.id,
            name: call.name,
            result,
            isError: result?.isError,
          });
          return result;
        },
      });
    }
    this.dispatchToolMapCache = {
      version: this.toolsetVersion,
      toolMap: this.toolMap,
      map: wrapped,
    };
    return wrapped;
  }

  private directCallToolMap(): Map<
    string,
    AgentRuntimeOptions["tools"][number]
  > {
    const wrapped = this.dispatchToolMap();
    const visible = new Map<string, AgentRuntimeOptions["tools"][number]>();
    const bashOnlyShell = this.bashOnly
      ? resolveShellToolName(wrapped.keys())
      : undefined;
    for (const [name, tool] of wrapped) {
      if (name === bashOnlyShell) {
        visible.set(name, tool);
        continue;
      }
      const exposure = effectiveExposure(tool);
      if (exposure === "hidden") continue;
      if (isLoadableExposure(exposure) && !this.loadedToolNames.has(name)) {
        continue;
      }
      visible.set(name, tool);
    }
    return visible;
  }

  codeModeSurface(): CodeModeSurface {
    if (this.codeModeOptionsValue?.enabled === false) return "direct";
    return normalizeCodeModeSurface(this.codeModeOptionsValue?.mode);
  }

  /** Switch the Code Mode surface live; rebuilds the toolset so the
   * catalog suffix and provider tool list follow on the next turn. */
  setCodeModeMode(mode: CodeModeSurface): void {
    this.codeModeOptionsValue = {
      ...(this.codeModeOptionsValue ?? {}),
      enabled: true,
      mode,
    };
    this.setTools(this.tools);
  }

  getCodeModeContext(): ToolContext | null {
    return this.codeModeContext;
  }

  setCodeModeContext(ctx: ToolContext): void {
    this.codeModeContext = ctx;
  }

  async runToolForCodeMode(
    name: string,
    input: unknown,
    _cmContext: { key: string },
    atomContext: ToolContext,
    parentCallId?: string,
  ): Promise<unknown> {
    const disabledName = matchDisabledAlias(name, (candidate) =>
      this.isToolDisabled(candidate),
    );
    if (disabledName) {
      throw new Error(toolDisabledMessage(disabledName));
    }
    let tool = this.toolMap.get(name);
    let resolvedName = name;
    let aliasedFrom: string | undefined;
    if (!tool) {
      const alias = resolveToolAlias(name, this.toolMap);
      if (!alias) {
        throw new Error(`TOOL_NOT_FOUND: ${name}`);
      }
      if (this.isToolDisabled(alias.name)) {
        throw new Error(toolDisabledMessage(alias.name));
      }
      tool = alias.tool;
      resolvedName = alias.name;
      aliasedFrom = name;
    }
    // Inner ids namespaced under the parent `execute` call; can never
    // collide with direct-call ids.
    const innerId = parentCallId
      ? `${parentCallId}::inner::${_cmContext.key}`
      : _cmContext.key;
    const call = {
      id: innerId,
      name: resolvedName,
      arguments: (input ?? {}) as Record<string, unknown>,
    };
    // Arguments exactly as the model supplied them (before any rewriting).
    const modelArgs = { ...call.arguments };
    const payload = {
      type: "tool_call",
      toolCallId: call.id,
      name,
      input: call.arguments,
    };
    const emitInnerStart = async () => {
      this.onEvent?.({
        type: "tool_call",
        id: innerId,
        name,
        args: { ...modelArgs },
      });
      await this.dispatchExtension("tool_execution_start", {
        type: "tool_execution_start",
        toolCallId: innerId,
        name,
        args: { ...modelArgs },
      });
    };
    const emitInnerEnd = async (
      result: {
        content: string;
        isError?: boolean;
        diff?: string[];
        details?: unknown;
      },
      isError: boolean,
    ) => {
      this.onEvent?.({
        type: "tool_result",
        toolCallId: innerId,
        name,
        content: result.content,
        isError,
        diff: result.diff,
        details: result.details,
      });
      await this.dispatchExtension("tool_execution_end", {
        type: "tool_execution_end",
        toolCallId: innerId,
        name,
        result,
        isError,
      });
    };
    await emitInnerStart();
    const dispatchResults = await this.dispatchExtension("tool_call", payload);
    // In-place payload mutation and returned `input` both rewrite the inner call.
    if (payload.input && payload.input !== call.arguments) {
      call.arguments = payload.input as Record<string, unknown>;
    }
    // An extension's block decision applies inside scripts too; the tool
    // never runs and the script fails with the block reason.
    let blocked = false;
    let blockReason = "blocked by extension";
    for (const r of dispatchResults ?? []) {
      if (r && typeof r === "object") {
        const decision = r as DispatchDecision;
        if (decision.block) {
          blocked = true;
          if (typeof decision.block === "string") blockReason = decision.block;
        }
        if (decision.input) {
          call.arguments = decision.input as Record<string, unknown>;
        }
      }
    }
    if (blocked) {
      await emitInnerEnd({ content: blockReason, isError: true }, true);
      throw new Error(blockReason);
    }
    const repairedArgs = repairToolInput(
      call.arguments,
      tool.definition.parameters,
    );
    if (
      repairedArgs !== null &&
      typeof repairedArgs === "object" &&
      !Array.isArray(repairedArgs)
    ) {
      call.arguments = repairedArgs as Record<string, unknown>;
    }
    const innerStartedAt = Date.now();
    const results = await executeToolBatch(
      [call],
      new Map([[resolvedName, tool]]),
      // The runtime flag is current state: a detached script started before a
      // toggle must still see the bash-only gate.
      {
        ...atomContext,
        bashOnly: atomContext.bashOnly === true || this.bashOnly,
      },
      1,
      atomContext.signal,
      this.lockManager,
      this.bashConcurrency,
    );
    const result = results[0];
    if (aliasedFrom) {
      result.content = withToolRepairNote(result.content, aliasedFrom, {
        codeMode: true,
      });
    }
    this.reportToolRun(
      result.name,
      result.isError,
      Date.now() - innerStartedAt,
      "codemode",
    );
    const resultPayload = {
      type: "tool_result",
      toolCallId: result.toolCallId,
      name: result.name,
      content: result.content,
      details: result.details,
      structuredContent: result.structuredContent,
      isError: result.isError,
      usage: result.usage,
    };
    await this.dispatchExtension("tool_result", resultPayload);
    result.content = resultPayload.content ?? result.content;
    result.isError = resultPayload.isError ?? result.isError;
    result.structuredContent =
      resultPayload.structuredContent ?? result.structuredContent;
    await emitInnerEnd(
      {
        content: result.content,
        isError: result.isError,
        diff: result.diff,
        details: result.details,
      },
      result.isError === true,
    );
    if (result.images && atomContext.codeModeImages) {
      atomContext.codeModeImages.push(...result.images);
    }
    if (result.isError) {
      throw new Error(result.content);
    }
    if (result.structuredContent !== undefined) {
      return result.structuredContent;
    }
    try {
      return JSON.parse(result.content);
    } catch {
      return result.content;
    }
  }

  /** True while manual, in-turn, or background compaction is running. */
  isCompactionInProgress(): boolean {
    return this.contextManager.isCompactionInProgress();
  }

  async compactSession(
    session: AgentSession,
    focus?: string,
    signal?: AbortSignal,
  ): Promise<string | null> {
    this.restoreContextMemory(session);
    this.syncStaticContext(this.activeFiles(session));
    this.contextManager.setSummaryShape(
      this.summaryRequestShape(
        session,
        this.providerTools().map((tool) => tool.definition),
      ),
    );
    this.pendingCompactionFailure = null;
    const summary = await this.contextManager.compactHistory(
      this.workspace,
      sessionContextMessages(session),
      focus,
      signal,
    );
    this.consumeEnabledToolsHint();
    const compactFailure = this.contextManager.consumeCompactionFailure();
    if (compactFailure) {
      this.emitCompactionFailure(compactFailure);
    }
    if (summary) {
      // Manual compaction replaces the context; stale occupancy must not
      // keep pressure high and force an immediate recompaction.
      this.contextUsed = undefined;
      this.emitContextUsage();
      this.contextManager.resetUsage();
      this.contextManager.setSessionMemory(
        summary,
        this.contextManager.getLastCompactionCoveredCount(),
      );
      if (typeof session.appendEvent === "function") {
        session.appendEvent({
          type: "context_compacted",
          ...(this.contextManager.getLastCompactionCheckpoint() ?? {
            schemaVersion: 1,
            summary,
            coveredCount: this.contextManager.getLastCompactionCoveredCount(),
            coveredTokens: 0,
            keptCount: 0,
            model: this.model,
            strategy: "summary",
          }),
        });
      }
      const { sources: currentSources, texts: foldedTexts } =
        this.contextManager.getInstructions(this.workspace);
      const foldedSources = Object.fromEntries(currentSources);
      const stored = latestEvent(session, "instruction_baseline");
      const currentState =
        stored?.schemaVersion === 1 &&
        Array.isArray(stored.baseline) &&
        Array.isArray(stored.updates)
          ? (stored as unknown as InstructionBaselineState)
          : initialBaseline(
              foldedTexts,
              (session.events?.length ?? 0) + 1,
              foldedSources,
            );
      const folded = foldInstructionBaseline(
        currentState,
        foldedTexts,
        (session.events?.length ?? 0) + 1,
        foldedSources,
      );
      this.persistInstructionBaseline(folded, session);
      this.contextManager.setInstructionState(folded);
      this.mirrorContinuation(this.contextManager.getContinuation(), session);
    }
    return summary;
  }

  /**
   * Replace the event consumer. The TUI uses this at startup; the web server
   * uses it when it owns the runtime. One sink at a time, by design.
   */
  setEventSink(sink: AgentRuntimeOptions["onEvent"]): void {
    this.onEvent = sink;
  }

  /** Replace the toolset, e.g. after MCP discovery or a list_changed refresh. */
  getTools(): AgentRuntimeOptions["tools"] {
    return this.tools;
  }

  /** Sorted snapshot of the user-disabled tool names. */
  getDisabledTools(): string[] {
    const names = this.getDisabledToolsExternal?.() ?? this.disabledToolNames;
    return [...new Set(names)].sort();
  }

  /** True when the user disabled this tool through /tools. */
  isToolDisabled(name: string): boolean {
    if (this.getDisabledToolsExternal) {
      return this.getDisabledToolsExternal().includes(name);
    }
    return this.disabledToolNames.has(name);
  }

  /** Replace the user-disabled set; rebuilds the toolset on the next request. */
  setDisabledTools(names: Iterable<string>): void {
    this.disabledToolNames = new Set(names);
    this.setTools(this.tools);
  }

  setTools(tools: AgentRuntimeOptions["tools"]): void {
    const baseTools = tools.filter(
      (tool) => tool.definition.name !== "execute",
    );
    const scriptTools = baseTools.filter(
      (tool) => !this.isToolDisabled(tool.definition.name),
    );
    if (
      this.codeModeOptionsValue?.enabled !== false &&
      baseTools.length > 0 &&
      !this.isToolDisabled("execute")
    ) {
      const codeModeTool = createCodeModeTool(
        this,
        scriptTools,
        this.codeModeOptionsValue,
        this.loadedToolNames,
      );
      this.tools = [...baseTools, codeModeTool];
      this.toolMap = new Map(this.tools.map((t) => [t.definition.name, t]));
    } else {
      this.tools = [...baseTools];
      this.toolMap = new Map(this.tools.map((t) => [t.definition.name, t]));
      this.setCodeModeCatalog(null);
    }
    this.refreshToolTokenOverhead();
  }

  private refreshToolTokenOverhead(): void {
    let overhead = 0;
    let definitionTokens = 0;
    const allCounted = this.bashOnly
      ? selectBashOnlyTools(this.tools ?? [])
      : (this.tools ?? []);
    const counted = allCounted.filter(
      (tool) => !this.isToolDisabled(tool.definition.name),
    );
    for (const tool of counted) {
      const definition = tool.definition;
      if (definition != null) {
        try {
          const tokens = Math.ceil(JSON.stringify(definition).length / 4);
          overhead += tokens;
          definitionTokens += tokens;
        } catch {
          // An unserializable definition contributes no overhead.
        }
      } else {
        try {
          overhead += Math.ceil(JSON.stringify(tool).length / 4);
        } catch {
          // As above.
        }
        try {
          definitionTokens += Math.ceil(JSON.stringify(definition).length / 4);
        } catch {
          // Timing attribution counted nothing for a missing definition.
        }
      }
    }
    this.toolDefinitionTokens = definitionTokens;
    this.toolsetVersion += 1;
    this.contextManager.setToolTokenOverhead?.(overhead);
  }

  getEffort(): string {
    return this.effort;
  }

  private restoreGoal(session: unknown): void {
    const latest = latestEvent(session, "goal_updated") as
      { goal?: unknown } | undefined;
    if (!latest) return;
    if (this.goalStoreInjected) this.goalStore.replace(latest.goal);
    else this.goalStore = GoalStore.fromJSON(latest.goal);
  }

  private persistGoal(session: EventSession): void {
    if (typeof session.appendEvent !== "function") return;
    session.appendEvent({
      type: "goal_updated",
      goal: this.goalStore.toJSON(),
    });
  }

  private emitGoalState(): void {
    this.onEvent?.({ type: "goal_state", goal: this.goalStore.get() });
  }

  private commitGoal(session?: EventSession): GoalState | null {
    if (session) this.persistGoal(session);
    this.emitGoalState();
    return this.goalStore.get();
  }

  getGoal(): GoalState | null {
    return this.goalStore.get();
  }

  setGoal(statement: string, session?: EventSession): GoalState {
    this.goalStore.set(statement);
    return this.commitGoal(session)!;
  }

  setGoalCriteria(criteria: string[], session?: EventSession): GoalState {
    this.goalStore.setCriteria(criteria);
    return this.commitGoal(session)!;
  }

  setGoalConstraints(value: string, session?: EventSession): GoalState {
    this.goalStore.setConstraints(value);
    return this.commitGoal(session)!;
  }

  pauseGoal(session?: EventSession): GoalState | null {
    const before = this.goalStore.status;
    const goal = this.goalStore.pause();
    if (before !== "paused" && goal?.status === "paused") {
      this.commitGoal(session);
    }
    return goal;
  }

  resumeGoal(session?: EventSession): GoalState | null {
    const before = this.goalStore.status;
    const reviewBefore = this.goalStore.get()?.review?.state;
    const goal = this.goalStore.resume();
    if (
      (before === "paused" && goal?.status === "active") ||
      reviewBefore === "exhausted"
    ) {
      this.commitGoal(session);
    }
    return goal;
  }

  clearGoal(session?: EventSession): void {
    this.goalStore.clear();
    this.commitGoal(session);
  }

  completeGoal(
    evidence?: string,
    session?: EventSession,
    opts?: { force?: boolean },
  ): {
    ok: boolean;
    unmet: string[];
    goal: GoalState | null;
  } {
    const goal = this.goalStore.get();
    if (!goal) return { ok: false, unmet: [], goal: null };
    if (!opts?.force) {
      const check = checkGoalCompletion(goal, evidence);
      if (!check.complete) {
        return { ok: false, unmet: check.unmet, goal };
      }
    }
    const complete = this.goalStore.complete({
      provenance: opts?.force ? "forced" : "user-completed",
    });
    this.commitGoal(session);
    return { ok: true, unmet: [], goal: complete };
  }

  private buildChangeEvidence(): string {
    return collectChangeEvidence(this.workspace, [...this.turnChangedPaths]);
  }

  // The held answer cannot self-approve completion: only a validated
  // PROMISE-DONE verdict (or no review applying) releases it.
  private async runGoalReviewGate(
    session: AgentSession,
    finalText: string,
    signal: AbortSignal,
    budget: { localNudges: number },
  ): Promise<{ action: "deliver"; text: string } | { action: "continue" }> {
    const spawner = this.goalReviewer;
    const goal = this.goalStore.get();
    if (!spawner || !goal || goal.status !== "active") {
      return { action: "deliver", text: finalText };
    }
    const review = goal.review ?? { state: "armed" as const, attempts: 0 };
    if (
      review.state === "exhausted" ||
      review.state === "passed" ||
      review.state === "forced" ||
      review.state === "user-completed"
    ) {
      return { action: "deliver", text: finalText };
    }

    const local = checkGoalCompletion(
      goal,
      review.pendingEvidence ?? finalText,
    );
    if (!local.complete) {
      if (budget.localNudges < 3) {
        budget.localNudges += 1;
        session.appendMessage({
          role: "user",
          content: [
            {
              type: "text",
              text: `Goal criteria are not yet met: ${local.unmet.join("; ")}. Keep working on the goal and finish each criterion with verifiable work before stopping.`,
            },
          ],
        });
        return { action: "continue" };
      }
      return {
        action: "deliver",
        text:
          finalText +
          `\n\nGoal not complete: criteria unmet (${local.unmet.join("; ")}). The goal remains active.`,
      };
    }

    const fingerprint = computeWorkFingerprint(this.workspace, [
      ...this.turnChangedPaths,
      // Bash edits are invisible to path tracking outside git; the command
      // strings themselves distinguish changed work from restated claims.
      ...this.turnBashCommands.map((command) => `bash:${command}`),
    ]);
    const escalate = (
      round: number,
      summary?: string,
      verdict: ValidatedGoalVerdict["verdict"] = "NOT-YET",
    ) => {
      this.goalStore.requestCompletion("");
      this.goalStore.recordReview({
        state: "exhausted",
        attempts: round,
        fingerprint,
        lastVerdict: verdict,
        lastSummary: summary,
      });
      this.commitGoal(session);
      this.onEvent?.({
        type: "goal_review_verdict",
        verdict,
        round,
        summary,
        exhausted: true,
      });
      session.appendEvent?.({
        type: "goal_review",
        verdict,
        round,
        summary,
        exhausted: true,
      });
    };

    if (review.fingerprint && review.fingerprint === fingerprint) {
      escalate(review.attempts, review.lastSummary, review.lastVerdict);
      return {
        action: "deliver",
        text:
          finalText +
          goalReviewExhaustedText(review.attempts, review.lastSummary),
      };
    }
    if (review.attempts >= MAX_GOAL_REVIEW_ROUNDS) {
      escalate(review.attempts, review.lastSummary, review.lastVerdict);
      return {
        action: "deliver",
        text:
          finalText +
          goalReviewExhaustedText(review.attempts, review.lastSummary),
      };
    }

    const round = review.attempts + 1;
    this.goalStore.recordReview({
      state: "verifying",
      attempts: review.attempts,
    });
    this.commitGoal(session);
    this.onEvent?.({ type: "goal_review_started", round });

    let validated: ValidatedGoalVerdict;
    try {
      const packet = buildGoalReviewPacket({
        goal,
        finalClaim: finalText,
        changeEvidence: this.buildChangeEvidence(),
      });
      const raw = await spawner(packet, signal);
      validated = validateGoalVerdict(parseGoalVerdict(raw), goal.criteria);
    } catch (err) {
      if (signal.aborted) {
        this.goalStore.recordReview({
          state: "armed",
          attempts: review.attempts,
        });
        this.commitGoal(session);
        throw new Error("USER_CANCELLED");
      }
      validated = {
        verdict: "INCONCLUSIVE",
        criteria: [],
        findings: [],
        summary: "",
        reason: `reviewer failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (validated.verdict === "PROMISE-DONE") {
      this.goalStore.recordReview({
        state: "passed",
        attempts: round,
        fingerprint,
        lastVerdict: "PROMISE-DONE",
        lastSummary: validated.summary || undefined,
        pendingEvidence: undefined,
      });
      this.goalStore.complete({ provenance: "reviewed" });
      this.commitGoal(session);
      this.onEvent?.({
        type: "goal_review_verdict",
        verdict: "PROMISE-DONE",
        round,
        summary: validated.summary || undefined,
      });
      session.appendEvent?.({
        type: "goal_review",
        verdict: "PROMISE-DONE",
        round,
        summary: validated.summary,
        findings: validated.findings,
      });
      return {
        action: "deliver",
        text:
          finalText +
          `\n\nGoal review: PROMISE-DONE (round ${round})${validated.summary ? ` — ${validated.summary}` : ""}`,
      };
    }

    const exhausted = round >= MAX_GOAL_REVIEW_ROUNDS;
    this.goalStore.requestCompletion("");
    this.goalStore.recordReview({
      state: exhausted ? "exhausted" : "armed",
      attempts: round,
      fingerprint,
      lastVerdict: validated.verdict,
      lastSummary: validated.summary || validated.reason,
      pendingEvidence: undefined,
    });
    this.commitGoal(session);
    this.onEvent?.({
      type: "goal_review_verdict",
      verdict: validated.verdict,
      round,
      summary: validated.summary || undefined,
      reason: validated.reason,
      findings: validated.findings,
      exhausted,
    });
    session.appendEvent?.({
      type: "goal_review",
      verdict: validated.verdict,
      round,
      summary: validated.summary,
      reason: validated.reason,
      findings: validated.findings,
      exhausted,
    });
    if (exhausted) {
      return {
        action: "deliver",
        text:
          finalText +
          goalReviewExhaustedText(round, validated.summary || validated.reason),
      };
    }
    session.appendMessage({
      role: "user",
      content: [
        {
          type: "text",
          text: `Independent goal review round ${round} returned ${validated.verdict}. Fix the following, then finish again; do not merely restate the criteria.\n${formatGoalReviewFindings(validated)}`,
        },
      ],
    });
    return { action: "continue" };
  }

  /**
   * Rebuild compaction memory from the active path: a checkpoint on an
   * abandoned branch must not hide this branch's messages, and one on
   * this branch keeps its (recomputed) coverage. Sessions without an
   * events projection keep the manager's current memory.
   */
  restoreContextMemory(session: unknown): void {
    if (!activeSessionEvents(session)) return;
    const memory = sessionCompactionMemory(session);
    this.contextManager.setSessionMemory(
      memory?.summary ?? null,
      memory?.coveredCount,
      memory?.checkpoint ?? null,
    );
  }

  /**
   * Explicit state refresh when the CLI switches sessions or navigates
   * the session tree: goal, compaction memory, instruction baseline, and
   * variant selection all rebuild from the active path. A saved model on the
   * current provider is applied directly; switching providers stays with the
   * caller, which owns provider construction — use
   * `sessionSelectionForSession` for that decision.
   */
  restoreSessionState(session: unknown): void {
    const goalEvent = latestEvent(session, "goal_updated") as
      { goal?: unknown } | undefined;
    if (this.goalStoreInjected) {
      this.goalStore.replace(goalEvent?.goal ?? null);
    } else {
      this.goalStore = goalEvent
        ? GoalStore.fromJSON(goalEvent.goal)
        : new GoalStore();
    }
    const selection = sessionSelectionForSession(session);
    const hasProjection = activeSessionEvents(session) !== undefined;
    if (selection.variant) this.setVariant(selection.variant);
    else if (hasProjection) this.setVariant(DEFAULT_VARIANT_ID);
    const providerMatches =
      !selection.provider || selection.provider === this.provider.id;
    if (providerMatches) {
      const targetModel = hasProjection
        ? (selection.model ?? this.initialModel)
        : selection.model;
      if (targetModel && targetModel !== this.model) {
        this.model = targetModel;
        this.contextManager.setProvider(this.provider, this.model);
        this.contextUsed = undefined;
      }
    }
    this.restoreContextMemory(session);
    this.restoreLoadedTools(session);
    this.restoreUsageTotals(session);
    if (activeSessionEvents(session)) {
      const stored = latestEvent(session, "instruction_baseline");
      this.contextManager.setInstructionState(
        stored?.schemaVersion === 1 &&
          Array.isArray(stored.baseline) &&
          Array.isArray(stored.updates)
          ? (stored as unknown as InstructionBaselineState)
          : null,
      );
    }
    this.emitGoalState();
  }

  /** Rebuild footer totals from persisted usage events after a session switch. */
  private restoreUsageTotals(session: unknown): void {
    this.contextUsed = undefined;
    this.contextManager.resetUsage();
    const events = activeSessionEvents(session);
    if (!events) {
      this.emitContextUsage();
      return;
    }
    let input = 0;
    let output = 0;
    let cacheRead = 0;
    let cacheWrite = 0;
    let cost = 0;
    let lastUsageIndex = -1;
    let lastCompactionIndex = -1;
    let lastUsed: number | undefined;
    let lastStepCacheHitRate: number | undefined;
    for (let index = 0; index < events.length; index++) {
      const event = events[index];
      if (event?.type === "context_compacted") {
        lastCompactionIndex = index;
        continue;
      }
      if (event?.type !== "usage") continue;
      lastUsageIndex = index;
      const usage = event as {
        input?: number;
        output?: number;
        cacheRead?: number;
        cacheWrite?: number;
        cost?: number;
      };
      const stepInput = usage.input ?? 0;
      const stepOutput = usage.output ?? 0;
      const stepCacheRead = usage.cacheRead ?? 0;
      const stepCacheWrite = usage.cacheWrite ?? 0;
      input += stepInput;
      output += stepOutput;
      cacheRead += stepCacheRead;
      cacheWrite += stepCacheWrite;
      cost += usage.cost ?? 0;
      const stepPrompt = stepInput + stepCacheRead + stepCacheWrite;
      if (stepPrompt + stepOutput > 0) lastUsed = stepPrompt + stepOutput;
      if (stepPrompt > 0)
        lastStepCacheHitRate = (stepCacheRead / stepPrompt) * 100;
    }
    this.cumulativeInput = input;
    this.cumulativeOutput = output;
    this.cumulativeCacheRead = cacheRead;
    this.cumulativeCacheWrite = cacheWrite;
    this.cumulativeCost = cost;
    this.latestCacheHitRate = lastStepCacheHitRate;
    this.totalTokensUsed = input + output + cacheRead + cacheWrite;
    const prompt = input + cacheRead + cacheWrite;
    this.cumulativeCacheHitRate =
      prompt > 0 ? (cacheRead / prompt) * 100 : undefined;
    // Occupancy from before a compaction is stale; wait for the next call.
    if (lastUsed !== undefined && lastUsageIndex > lastCompactionIndex) {
      this.contextUsed = lastUsed;
      this.contextManager.noteUsage(lastUsed);
    }
    this.emitContextUsage();
  }

  /** Clear the goal for `/new`. */
  resetSessionState(session?: EventSession): void {
    this.goalStore.clear();
    if (session) this.persistGoal(session);
    this.emitGoalState();
  }

  private continuationInput(): import("../context/manager.js").ContextStaticState["continuation"] {
    const goal = this.goalStore.get();
    if (!goal) return null;
    return {
      statement: goal.statement,
      criteria: goal.criteria,
      nextAction: goal.statement,
    };
  }

  /** Recent files from tool calls, retained alongside the goal on compaction. */
  private activeFiles(session: Pick<AgentSession, "messages">): string | null {
    const messages = session.messages;
    if (!Array.isArray(messages)) return null;
    const files: string[] = [];
    for (let i = messages.length - 1; i >= 0 && files.length < 10; i--) {
      const message = messages[i];
      const toolCalls = "toolCalls" in message ? message.toolCalls : undefined;
      if (!Array.isArray(toolCalls)) continue;
      for (const call of toolCalls) {
        if (!["read", "write", "edit"].includes(call.name)) continue;
        const filePath = call.arguments?.path;
        if (
          typeof filePath === "string" &&
          filePath &&
          !files.includes(filePath)
        ) {
          files.push(filePath);
        }
        if (files.length >= 10) break;
      }
    }
    return files.length ? files.map((file) => `- ${file}`).join("\n") : null;
  }

  /**
   * Supply the goal state used by both the build and the summarizer.
   * Model-facing hint naming user-disabled tools. Rendered per request from
   * live state, never persisted to the session or shown in the transcript.
   * Also carries a one-shot notice for tools the user just re-enabled.
   */
  private syncStaticContext(files: string | null): void {
    const disabled = this.getDisabledTools();
    if (this.previousDisabledTools !== null) {
      const current = new Set(disabled);
      for (const name of this.previousDisabledTools) {
        if (!current.has(name)) this.pendingEnabledTools.add(name);
      }
      for (const name of this.pendingEnabledTools) {
        if (current.has(name)) this.pendingEnabledTools.delete(name);
      }
    }
    this.previousDisabledTools = disabled;
    this.contextManager.setStaticContext({
      goal: this.goalStore.renderForPrompt(),
      files,
      time: this.renderTimeBudget(),
      mcpServers: this.renderMcpServerList(),
      mcpInstructions: this.renderMcpInstructions(),
      bashOnly: this.bashOnly ? BASH_ONLY_INSTRUCTION : null,
      enabledTools: enabledToolsHint(this.pendingEnabledTools),
      disabledTools: disabledToolsHint(disabled),
      continuation: this.continuationInput(),
    });
  }

  /** Clear the one-shot re-enabled tools hint after a build consumes it. */
  private consumeEnabledToolsHint(): void {
    this.pendingEnabledTools.clear();
  }

  /**
   * MCP servers not fully direct, with the mechanism that reaches their tools.
   * Direct surface only: hybrid/execute cover hidden tools in the Code Mode catalog.
   */
  private renderMcpServerList(): string | null {
    if (this.codeModeSurface() !== "direct") return null;
    const servers = new Map<
      string,
      { description?: string; deferred: boolean; codemode: boolean }
    >();
    for (const tool of this.tools) {
      const metadata = tool.mcpServer;
      if (!metadata || this.isToolDisabled(tool.definition.name)) continue;
      const exposure = effectiveExposure(tool);
      const server = servers.get(metadata.name) ?? {
        deferred: false,
        codemode: false,
      };
      if (server.description === undefined && metadata.description) {
        server.description = metadata.description;
      }
      if (exposure === "deferred") server.deferred = true;
      else if (exposure === "codemode") server.codemode = true;
      servers.set(metadata.name, server);
    }
    const lines: string[] = [];
    const ordered = [...servers.entries()].sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    for (const [name, server] of ordered) {
      const mechanisms: string[] = [];
      if (server.deferred) mechanisms.push("tool_search");
      if (server.codemode) mechanisms.push("codemode");
      if (mechanisms.length === 0) continue;
      const stripped = (server.description ?? "")
        .trim()
        .replace(/\.+$/, "")
        .trim();
      const description = stripped || `MCP server ${name}`;
      lines.push(`- mcp__${name} (${mechanisms.join(", ")}): ${description}.`);
    }
    return lines.length > 0 ? `MCP servers:\n${lines.join("\n")}` : null;
  }

  /**
   * Full MCP server instructions for servers with at least one reachable
   * tool, with the Code Mode path hint for script-reachable servers.
   */
  private renderMcpInstructions(): string | null {
    const servers = new Map<
      string,
      { instructions: string; codeModePath?: string }
    >();
    for (const tool of this.tools) {
      const metadata = tool.mcpServer;
      if (!metadata?.instructions) continue;
      if (this.isToolDisabled(tool.definition.name)) continue;
      const exposure = effectiveExposure(tool);
      if (exposure === "hidden") continue;
      const entry = servers.get(metadata.name) ?? {
        instructions: metadata.instructions,
      };
      if (
        entry.codeModePath === undefined &&
        (exposure === "codemode" || exposure === "deferred")
      ) {
        const segments = tool.definition.name.split(/\.|__/).filter(Boolean);
        if (segments.length >= 3) {
          entry.codeModePath = `tools.${segments.join(".")}`;
        }
      }
      servers.set(metadata.name, entry);
    }
    if (servers.size === 0) return null;
    const ordered = [...servers.entries()].sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    const blocks = ordered.map(([name, entry]) => {
      const hint = entry.codeModePath
        ? `\nCall its tools through execute at ${entry.codeModePath}.`
        : "";
      return `<server name="${name}">\n<instructions>\n${entry.instructions}\n</instructions>${hint}\n</server>`;
    });
    return `<mcp_instructions>\n${blocks.join("\n")}\n</mcp_instructions>`;
  }

  private armTimeBudget(): void {
    if (this.deadline !== null || this.timeBudgetSec === null) return;
    this.deadline = Date.now() + this.timeBudgetSec * 1000;
  }

  /**
   * Remaining-time reminder injected at the tail of each request. Sits after
   * history so the cached prefix survives while the number stays current.
   */
  private renderTimeBudget(): string | null {
    if (this.deadline === null || this.timeBudgetSec === null) return null;
    const remaining = Math.max(
      0,
      Math.round((this.deadline - Date.now()) / 1000),
    );
    const head = `Time budget: ${remaining}s of ${this.timeBudgetSec}s remaining.`;
    if (remaining <= Math.max(30, this.timeBudgetSec * 0.2)) {
      return `${head} The budget is nearly spent: stop exploring and deliver the result now.`;
    }
    if (remaining <= this.timeBudgetSec * 0.5) {
      return `${head} Start converging: if you have not produced a working deliverable yet, create one now and iterate.`;
    }
    return `${head} Deliver a working result before the budget runs out.`;
  }

  /** Mirror the one-shot continuation into the transcript and session log. */
  private mirrorContinuation(
    text: string | null,
    session?: Pick<AgentSession, "appendMessage" | "appendEvent">,
  ): void {
    if (!text) return;
    if (session) {
      session.appendMessage({ role: "system", content: text });
      if (typeof session.appendEvent === "function") {
        session.appendEvent({
          type: "context_compacted_continuation",
          text,
        });
      }
    }
    this.onEvent?.({ type: "compaction_continuation", text });
  }

  /** Persist instruction baseline state; a failed write fails the turn. */
  private persistInstructionBaseline(
    state: InstructionBaselineState,
    session: Pick<AgentSession, "events" | "appendEvent">,
  ): void {
    if (typeof session.appendEvent !== "function") return;
    try {
      session.appendEvent({ type: "instruction_baseline", ...state });
    } catch (error) {
      throw new Error("INSTRUCTION_BASELINE_WRITE_FAILED", { cause: error });
    }
  }

  /** Freeze the first instruction set, record later changes, and render state. */
  private syncInstructionBaseline(
    session: Pick<AgentSession, "events" | "appendEvent">,
  ): InstructionBaselineState {
    const seq = (session.events?.length ?? 0) + 1;
    const stored = latestEvent(session, "instruction_baseline");
    const state =
      stored?.schemaVersion === 1 &&
      Array.isArray(stored.baseline) &&
      Array.isArray(stored.updates)
        ? (stored as unknown as InstructionBaselineState)
        : null;
    // Seed the manager with the stored sources before reading disk so a
    // non-ENOENT read error preserves the frozen content instead of looking
    // like a removal, including after a process resume.
    this.contextManager.setInstructionState(state);
    const { sources: sourceMap, texts: instructionTexts } =
      this.contextManager.getInstructions(this.workspace);
    const sources = Object.fromEntries(sourceMap);
    if (!state) {
      const initial = initialBaseline(instructionTexts, seq, sources);
      this.persistInstructionBaseline(initial, session);
      this.contextManager.setInstructionState(initial);
      return initial;
    }

    const knownSources = latestInstructionSources(state);
    const previous = new Map<string, string>();
    if (knownSources === undefined) {
      for (const text of renderedInstructionTexts(state)) {
        const labelled = parseInstructionLabel(text);
        if (labelled) {
          if (labelled.content !== "") {
            previous.set(labelled.key, labelled.content);
          }
          continue;
        }
        for (const [key, content] of sourceMap) {
          if (content !== "" && content === text) {
            previous.set(key, content);
          }
        }
      }
    } else {
      for (const [key, content] of Object.entries(knownSources)) {
        previous.set(key, content);
      }
    }
    const diff = diffInstructionSources(previous, sourceMap);
    const hasChanges =
      diff.added.length > 0 ||
      diff.changed.length > 0 ||
      diff.removed.length > 0;
    if (knownSources === undefined && !hasChanges) {
      this.contextManager.setInstructionState(state);
      return state;
    }

    const next = recordInstructionChange(state, instructionTexts, seq, {
      sources,
      text: renderInstructionUpdate(diff),
    });
    if (next !== state) {
      this.persistInstructionBaseline(next, session);
      this.contextManager.setInstructionState(next);
      if (hasChanges) {
        this.onEvent?.({
          type: "instructions_updated",
          added: diff.added.map((entry) => entry.key),
          changed: diff.changed.map((entry) => entry.key),
          removed: diff.removed.map((entry) => entry.key),
        });
      }
      return next;
    }
    this.contextManager.setInstructionState(state);
    return state;
  }

  async runAgentTurn(
    input: string,
    session: AgentSession,
    signal: AbortSignal,
    options?: {
      requestId?: string;
      queuedMs?: number;
      preflightMs?: number;
    },
  ): Promise<string> {
    const startedAt = Date.now();
    this.turnToolRuns = 0;
    this.turnActive = true;
    this.armTimeBudget();
    let outcome: "completed" | "aborted" | "error" = "completed";
    let errorClass: ErrorClass | undefined;
    try {
      return await this.runAgentTurnInner(input, session, signal, options);
    } catch (err) {
      outcome = signal.aborted ? "aborted" : "error";
      if (outcome === "error") errorClass = classifyError(err);
      throw err;
    } finally {
      this.turnActive = false;
      if (outcome === "completed" && signal.aborted) outcome = "aborted";
      this.telemetry?.turnEnd({
        outcome,
        durationMs: Date.now() - startedAt,
        errorClass,
        toolCallCount: this.turnToolRuns,
      });
      if (errorClass) this.telemetry?.error({ errorClass, source: "turn" });
      this.telemetry?.maybeHeartbeat();
    }
  }

  /** Daily-presence check for long-running hosts (the web server). */
  maybeTelemetryHeartbeat(): void {
    this.telemetry?.maybeHeartbeat();
  }

  private reportToolRun(
    tool: string,
    isError: boolean | undefined,
    durationMs: number | undefined,
    via: ToolVia,
  ): void {
    if (!this.telemetry) return;
    this.turnToolRuns++;
    this.telemetry.toolRun({
      tool,
      outcome: isError ? "error" : "ok",
      durationMs,
      via,
    });
  }

  /** Wraps the tool map to time each call; uninstrumented when telemetry is off. */
  private timedToolMap(
    base: Map<string, AgentRuntimeOptions["tools"][number]>,
  ): {
    map: Map<string, AgentRuntimeOptions["tools"][number]>;
    durations: Map<string, number>;
  } {
    const durations = new Map<string, number>();
    if (!this.telemetry) return { map: base, durations };
    const map = new Map<string, AgentRuntimeOptions["tools"][number]>();
    for (const [name, tool] of base) {
      map.set(name, {
        ...tool,
        execute: async (call, toolCtx) => {
          const startedAt = Date.now();
          try {
            return await tool.execute(call, toolCtx);
          } finally {
            durations.set(call.id, Date.now() - startedAt);
          }
        },
      });
    }
    return { map, durations };
  }

  private async runAgentTurnInner(
    input: string,
    session: AgentSession,
    signal: AbortSignal,
    options?: {
      requestId?: string;
      queuedMs?: number;
      preflightMs?: number;
    },
  ): Promise<string> {
    this.currentSession = session;
    this.turnChangedPaths.clear();
    this.turnBashCommands = [];
    const turnStartedAt = Date.now();
    const queuedMs = options?.queuedMs ?? 0;
    const reportedPreflightMs = options?.preflightMs;
    let firstBuildStartedAt: number | null = null;
    let contextBuildMs = 0;
    let serializeMs = 0;
    let preflightMs = reportedPreflightMs ?? 0;
    let modelCalls = 0;
    let firstRequestAt: number | null = null;
    let firstTokenMs: number | null = null;
    let firstToolStartMs: number | null = null;
    let toolBatchMs = 0;
    let lastBatchEndedAt: number | null = null;
    const steps: TurnStepTiming[] = [];
    let inputTokens = 0;
    let cachedInputTokens = 0;
    let outputTokens = 0;
    let turnMessages: Message[] = [];
    let postTurnMs = 0;
    let emittedTiming = false;
    // Restore any persisted session memory for resumed sessions. Coverage
    // is recomputed against the active path, so navigating to a branch
    // without (or with) a checkpoint neither loses nor inherits coverage.
    this.restoreContextMemory(session);
    this.restoreLoadedTools(session);
    this.restoreGoal(session);
    const repaired = repairDanglingToolCalls(session.messages);
    if (repaired.changed) {
      session.messages.splice(0, session.messages.length, ...repaired.messages);
    }
    const syncInstructions = (): InstructionBaselineState =>
      this.syncInstructionBaseline(session);
    let instructionState = syncInstructions();

    this.turnIndex += 1;
    // Resolve a per-turn correlation id once and reuse it for every model
    // call in the turn. Persisting it makes the request traceable after the
    // fact (session log + event consumers).
    const requestId = (options?.requestId ?? "").trim() || randomUUID();
    // The compaction summarizer issues its own model call; give it the same
    // correlation ids so it produces a ledger record too.
    this.contextManager.setUsageContext?.(
      session.id ?? "",
      requestId,
      this.usageAttribution,
    );
    session.appendEvent?.({
      type: "model_request_id",
      requestId,
      turn: this.turnIndex,
    });
    this.onEvent?.({ type: "request_id", requestId });
    const emitTurnTiming = (): void => {
      if (emittedTiming) return;
      emittedTiming = true;
      const toolDefinitionTokens = this.toolDefinitionTokens;
      const systemTokens = turnMessages
        .filter((message) => message.role === "system")
        .reduce((sum, message) => sum + estimateMessageTokens(message), 0);
      const historyTokens = turnMessages
        .filter(
          (message) => message.role === "user" || message.role === "assistant",
        )
        .reduce((sum, message) => sum + estimateMessageTokens(message), 0);
      const toolResultTokens = turnMessages
        .filter((message) => message.role === "tool")
        .reduce((sum, message) => sum + estimateMessageTokens(message), 0);
      const timing: TurnTiming = {
        turnId: this.turnIndex,
        requestId,
        modelCalls,
        queuedMs,
        preflightMs,
        contextBuildMs,
        serializeMs,
        requestSentAt: firstRequestAt,
        firstTokenMs,
        firstToolStartMs,
        toolBatchMs,
        postTurnMs,
        steps,
        fixedPromptTokens: systemTokens + toolDefinitionTokens,
        historyTokens,
        toolResultTokens,
        inputTokens,
        cachedInputTokens,
        outputTokens,
      };
      try {
        session.appendEvent?.({ type: "turn_timing", timing });
      } catch {
        // Timing is observability; never fail a turn because it could not persist.
      }
      try {
        this.onEvent?.({ type: "turn_timing", timing });
      } catch {
        // A sink error must not change the turn result.
      }
    };
    let failureRecordedForCall = false;
    const emitModelError = (
      error: unknown,
      retry: boolean,
      reason?: string,
      kind?: string,
      status?: number,
    ): void => {
      if (failureRecordedForCall) return;
      failureRecordedForCall = true;
      const payload = {
        type: "model_error" as const,
        provider: this.provider.id,
        model: this.model,
        requestId,
        turnId: this.turnIndex,
        attempt: steps.length,
        reason: reason ?? toProviderError(error).reason,
        message: error instanceof Error ? error.message : String(error),
        retry,
        ...(kind !== undefined ? { kind } : {}),
        ...(status !== undefined ? { status } : {}),
      };
      try {
        session.appendEvent?.(payload);
      } catch {}
      this.onEvent?.(payload);
    };
    this.backgroundTasks?.drainCompleted();

    const lastMessage = session.messages.at(-1);
    const repeatedPrompt =
      lastMessage?.role === "user" &&
      lastMessage.content
        .map((part) => (part.type === "text" ? part.text : ""))
        .join("") === input;
    let priorModelError: SessionEventLike | undefined;
    if (repeatedPrompt) {
      const events = activeSessionEvents(session);
      for (let i = (events?.length ?? 0) - 1; i >= 0; i--) {
        const ev = events![i];
        if (ev?.type === "model_error") {
          priorModelError = ev;
          break;
        }
        if (ev?.type === "user_message") break;
      }
    }
    session.appendMessage({
      role: "user",
      content: [{ type: "text", text: input }],
    });
    if (priorModelError) {
      try {
        session.appendEvent?.({
          type: "user_message_retry",
          retry_of: priorModelError.id ?? priorModelError.requestId,
          reason: String(
            priorModelError.reason ?? priorModelError.message ?? "",
          ),
        });
      } catch {}
    }

    await this.dispatchExtension("turn_start", { type: "turn_start" });
    let stopGateNudges = 0;
    let lastStopGateSignature: string | null = null;
    let pendingToolFailure: {
      tool: string;
      evidence: string;
      signature: string;
    } | null = null;
    let turnToolFailures = 0;
    let lastTurnToolFailure: {
      tool: string;
      evidence: string;
      signature: string;
    } | null = null;
    const goalReviewBudget = { localNudges: 0 };
    let overflowRetries = 0;
    const maxOverflowRetries = 1;
    let emptyResponses = 0;
    const maxEmptyResponses = 2;
    let errorRetries = 0;
    let modelRetryPolicy: ProviderRetryPolicy | undefined;
    let extensionContinuations = 0;
    let lastBatchSignature: string | null = null;
    let repeatCount = 0;
    let repeatedBlocks = 0;
    let budgetExceeded = false;
    let truncationContinuations = 0;
    let answerPrefix = "";
    const pendingUpdates: Promise<unknown>[] = [];
    const drainPendingUpdates = async (): Promise<void> => {
      if (pendingUpdates.length === 0) return;
      const pending = pendingUpdates.splice(0);
      if (signal.aborted) return;
      const pendingDispatch = Promise.all(pending);
      let onAbort!: () => void;
      const aborted = new Promise<void>((resolve) => {
        onAbort = resolve;
        signal.addEventListener("abort", onAbort, { once: true });
      });
      try {
        await Promise.race([pendingDispatch, aborted]);
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    };
    const dispatchAgentSettled = async (): Promise<void> => {
      await drainPendingUpdates();
      await this.dispatchExtension("agent_settled", {
        type: "agent_settled",
      });
    };
    try {
      while (true) {
        // Pause is a goal status enforced between iterations. In-flight tool
        // calls and the current iteration have already finished by this point.
        if (this.goalStore.status === "paused") {
          this.onEvent?.({ type: "goal_state", goal: this.goalStore.get() });
          await dispatchAgentSettled();
          return "GOAL_PAUSED";
        }

        // Drain any steering messages into the session before the next model turn.
        if (this.steeringQueue && this.steeringQueue.length > 0) {
          while (this.steeringQueue.length > 0) {
            const msg = this.steeringQueue.shift()!;
            session.appendMessage({
              role: "user",
              content: [{ type: "text", text: msg }],
            });
          }
        }
        if (signal.aborted) {
          this.backgroundTasks?.cancelExcept("subagent");
          throw new Error("USER_CANCELLED");
        }

        instructionState = syncInstructions();
        this.syncStaticContext(this.activeFiles(session));
        if (firstBuildStartedAt === null) {
          firstBuildStartedAt = Date.now();
          if (reportedPreflightMs === undefined) {
            preflightMs = firstBuildStartedAt - turnStartedAt;
          }
        }
        this.captureRequestSettings(
          session,
          this.providerTools().map((tool) => tool.definition),
        );
        const buildStartedAt = Date.now();
        const postBatchTailMs =
          lastBatchEndedAt === null ? 0 : buildStartedAt - lastBatchEndedAt;
        this.pendingCompactionFailure = null;
        const messages = await this.contextManager.build(
          this.workspace,
          sessionContextMessages(session),
          signal,
        );
        this.consumeEnabledToolsHint();
        const buildMs = Date.now() - buildStartedAt;
        contextBuildMs += buildMs;
        turnMessages = messages;
        await this.dispatchExtension("context_build", {
          type: "context_build",
          messages,
        });
        const failure = this.contextManager.consumeCompactionFailure();
        // A failed compaction must not strand the turn; proceed with the
        // trimmed/current context rather than re-summarizing in this step.
        if (failure) {
          this.emitCompactionFailure(failure);
        }
        if (this.contextManager.consumeCompaction()) {
          // Prefer an estimate over "unknown" so the TUI keeps showing a
          // number; the next assistant response replaces it with real usage.
          // After compaction the previous usage no longer describes the new
          // context; stay unknown until the next measured response.
          this.contextUsed = undefined;
          this.emitContextUsage();
          const summary = this.contextManager.consumeCompactionSummary();
          const coveredCount =
            this.contextManager.consumeCompactionCoveredCount();
          const checkpoint = this.contextManager.consumeCompactionCheckpoint();
          if (summary && session.appendEvent) {
            session.appendEvent({
              type: "context_compacted",
              ...(checkpoint ?? {
                schemaVersion: 1,
                summary,
                coveredCount,
                coveredTokens: 0,
                keptCount: 0,
                model: this.model,
                strategy: "summary",
              }),
            });
          }
          const { sources: currentSources, texts: foldedTexts } =
            this.contextManager.getInstructions(this.workspace);
          const foldedSources = Object.fromEntries(currentSources);
          const folded = foldInstructionBaseline(
            instructionState,
            foldedTexts,
            (session.events?.length ?? 0) + 1,
            foldedSources,
          );
          this.persistInstructionBaseline(folded, session);
          this.contextManager.setInstructionState(folded);
          instructionState = folded;
          this.mirrorContinuation(
            this.contextManager.consumeCompactionContinuation(),
            session,
          );
        }

        let response: any;
        let streamedText = "";
        let thinkingBuffer = "";
        if (this.extensionHasHandler("before_provider_request")) {
          await this.dispatchExtension("before_provider_request", {
            type: "before_provider_request",
            messages,
            tools: this.providerTools().map((t) => t.definition),
          });
        }
        const providerTools = this.providerTools();
        const providerToolDefinitions = providerTools.map((t) => t.definition);
        let modelError: unknown;
        modelCalls += 1;
        const requestStartedAt = Date.now();
        if (firstRequestAt === null) firstRequestAt = requestStartedAt;
        const step: TurnStepTiming = {
          buildMs,
          postBatchTailMs,
          requestSentOffsetMs: requestStartedAt - turnStartedAt,
          firstTokenMs: null,
        };
        steps.push(step);
        failureRecordedForCall = false;
        await this.beginWarming(messages, providerToolDefinitions, session);
        try {
          const toolChangeDetail = this.pendingToolChangeDetail;
          for await (const ev of runModelTurn({
            provider: this.provider,
            model: this.model,
            messages,
            tools: providerToolDefinitions,
            effort: this.effort,
            reasoning: this.reasoning,
            variant: this.currentVariant(),
            temperature: this.persona?.temperature,
            signal,
            requestId,
            usageLedger: this.usageLedger,
            cacheTracker: this.cacheTracker,
            toolChangeDetail,
            sessionId: sessionAffinityId(session),
            usageSessionId: this.usageSessionId,
            usageAttribution: this.usageAttribution,
            onSerialized: (elapsedMs) => {
              serializeMs += elapsedMs;
            },
            onRetry: (info) => {
              this.onEvent?.({ type: "provider_retry", ...info });
            },
          })) {
            if (
              step.firstTokenMs === null &&
              (ev.type === "assistant_delta" ||
                ev.type === "assistant_text" ||
                (ev.type === "final" && !streamedText))
            ) {
              const callFirstTokenMs = Date.now() - requestStartedAt;
              step.firstTokenMs = callFirstTokenMs;
              if (firstTokenMs === null) firstTokenMs = callFirstTokenMs;
            }
            if (ev.type === "thinking_delta") {
              thinkingBuffer += ev.text;
              this.onEvent?.({ type: "thinking_delta", text: ev.text });
            } else if (ev.type === "assistant_delta") {
              streamedText += ev.text;
              this.onEvent?.({ type: "assistant_delta", text: ev.text });
            } else if (ev.type === "assistant_text") {
              streamedText = ev.text;
              this.onEvent?.({ type: "assistant_text", text: ev.text });
            } else if (ev.type === "final") {
              response = ev.response;
              streamedText = ev.streamedText;
              if (thinkingBuffer) {
                if (response?.message && !response.message.thinking)
                  response.message.thinking = thinkingBuffer;
                if (!response?.metadata?.thinking) {
                  response.metadata = {
                    ...(response?.metadata ?? {}),
                    thinking: thinkingBuffer,
                  };
                }
              } else if (
                response?.metadata?.thinking &&
                response?.message &&
                !response.message.thinking
              ) {
                response.message.thinking = response.metadata.thinking;
              }
            }
          }
        } catch (err) {
          modelError = err;
        } finally {
          void this.warmer?.endRequest();
        }

        if (modelError) {
          if (
            isOverflowError(modelError) &&
            overflowRetries < maxOverflowRetries
          ) {
            overflowRetries++;
            emitModelError(modelError, true);
            this.contextManager.setForceCompact(true);
            modelRetryPolicy = undefined;
            continue;
          }
          if (!signal.aborted) {
            const outputStarted = Boolean(streamedText || thinkingBuffer);
            const classified = toProviderError(modelError, {
              interruptedStream: outputStarted,
            });
            modelRetryPolicy ??= new ProviderRetryPolicy(this.retryOptions);
            let decision = modelRetryPolicy.decide(classified, {
              allowRetry: classified.isRetryable,
            });
            if (!decision.exhausted) {
              const hookResults = await this.dispatchExtension(
                "provider_retry",
                {
                  type: "provider_retry",
                  attempt: decision.attempt,
                  delayMs: decision.delayMs,
                  at: decision.at,
                  ...(classified.status !== undefined
                    ? { status: classified.status }
                    : {}),
                  reason: classified.reason,
                  kind: classified.kind,
                  decision: {
                    retry: decision.retry,
                    delayMs: decision.delayMs,
                  },
                  error: {
                    kind: classified.kind,
                    message: classified.message,
                    ...(classified.status !== undefined
                      ? { status: classified.status }
                      : {}),
                  },
                },
              );
              let retryOverride: boolean | undefined;
              let delayOverride: number | undefined;
              for (const result of hookResults ?? []) {
                if (!result || typeof result !== "object") continue;
                const override = result as {
                  retry?: unknown;
                  delayMs?: unknown;
                };
                if (typeof override.retry === "boolean") {
                  retryOverride = override.retry;
                }
                if (
                  typeof override.delayMs === "number" &&
                  Number.isFinite(override.delayMs) &&
                  override.delayMs >= 0
                ) {
                  delayOverride = Math.ceil(override.delayMs);
                }
              }
              const retry = retryOverride ?? decision.retry;
              const delayMs =
                retryOverride === false
                  ? 0
                  : (delayOverride ?? decision.delayMs);
              decision = {
                ...decision,
                retry,
                delayMs,
                at: Date.now() + delayMs,
              };
            }
            emitModelError(
              modelError,
              decision.retry,
              classified.reason,
              classified.kind,
              classified.status,
            );
            if (decision.retry) {
              this.onEvent?.({
                type: "provider_retry",
                attempt: decision.attempt,
                delayMs: decision.delayMs,
                at: decision.at,
                ...(classified.status !== undefined
                  ? { status: classified.status }
                  : {}),
                reason: classified.reason,
                kind: classified.kind,
              });
              if (outputStarted) {
                try {
                  const recoveryRecorder = new TurnRecorder({
                    session,
                    onEvent: this.onEvent as
                      ((event: unknown) => void) | undefined,
                    extensionDispatch: this.extensionDispatch,
                    prices: this.usageLedger?.prices,
                    provider: this.provider.id,
                    model: this.model,
                  });
                  await recoveryRecorder.recordAssistant(
                    {
                      message: {
                        role: "assistant",
                        content: streamedText
                          ? [{ type: "text", text: streamedText }]
                          : undefined,
                        thinking: thinkingBuffer || undefined,
                      },
                      toolCalls: [],
                      finishReason: "error",
                    } as any,
                    streamedText,
                  );
                } catch {
                  throw modelError;
                }
                session.appendMessage({
                  role: "user",
                  content: [
                    {
                      type: "text",
                      text: "Your previous response was interrupted by a provider connection drop. Continue from where you stopped, concisely.",
                    },
                  ],
                });
              }
              await delay(decision.delayMs, signal);
              continue;
            }
          }
          throw modelError;
        }
        modelRetryPolicy = undefined;
        this.pendingToolChangeDetail = undefined;

        if (response) {
          response.thinkingLevel = this.reasoning;
        }
        await this.dispatchExtension("after_provider_response", {
          type: "after_provider_response",
          response,
        });
        const toolCalls: ToolCall[] = response.toolCalls?.length
          ? response.toolCalls
          : (response.message?.toolCalls ?? []);
        // An empty completion (no text, no tool calls) is a provider fault,
        // not a final answer. Retry bounded times before recording anything
        // so empty assistant messages never enter the session history.
        if (response && response.finishReason !== "error") {
          const messageText = Array.isArray(response.message?.content)
            ? response.message.content
                .map((p: any) => (p?.type === "text" ? p.text : ""))
                .join("")
            : "";
          const hasToolCalls =
            (response.toolCalls?.length ?? 0) > 0 ||
            (response.message?.toolCalls?.length ?? 0) > 0;
          if (!streamedText && !messageText && !hasToolCalls) {
            const willRetry = emptyResponses < maxEmptyResponses;
            emitModelError(
              new Error(
                "PROVIDER_EMPTY_RESPONSE: model returned no text or tool calls",
              ),
              willRetry,
              "PROVIDER_EMPTY_RESPONSE",
            );
            if (willRetry) {
              emptyResponses++;
              // Retry with a changed input: an identical request would
              // usually return the same empty completion.
              session.appendMessage({
                role: "user",
                content: [
                  {
                    type: "text",
                    text: "Your previous response was empty. Reply with either the answer or the next tool call.",
                  },
                ],
              });
              continue;
            }
            throw new Error("PROVIDER_EMPTY_RESPONSE");
          } else {
            emptyResponses = 0;
            overflowRetries = 0;
            errorRetries = 0;
          }
        }
        const recorder = new TurnRecorder({
          session,
          onEvent: this.onEvent as ((event: unknown) => void) | undefined,
          extensionDispatch: this.extensionDispatch,
          prices: this.usageLedger?.prices,
          provider: this.provider.id,
          model: this.model,
        });
        const text = await recorder.recordAssistant(response, streamedText);

        // A cut-off answer otherwise looks complete to the user.
        if (
          response.finishReason === "length" &&
          truncationContinuations === 0
        ) {
          this.onEvent?.({ type: "response_truncated", model: this.model });
        }
        if (response.finishReason === "error") {
          this.onEvent?.({
            type: "error",
            message: "response blocked by the model provider",
          });
          emitModelError(
            new Error(
              "PROVIDER_RESPONSE_ERROR: response blocked by the model provider",
            ),
            toolCalls.length === 0 && errorRetries < 1,
            "PROVIDER_RESPONSE_ERROR",
          );
        }

        if (response.usage) {
          const u = response.usage;
          const promptTokens =
            (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
          inputTokens += promptTokens;
          cachedInputTokens += u.cacheRead ?? 0;
          outputTokens += u.output ?? 0;
          const used = promptTokens + (u.output ?? 0);
          if (used > 0) {
            // The latest assistant step's prompt + generated tokens is the
            // current context occupancy (not a cumulative session total).
            this.contextUsed = used;
            this.emitContextUsage();
            this.contextManager.noteUsage?.(used);
            this.cumulativeInput += u.input ?? 0;
            this.cumulativeOutput += u.output ?? 0;
            this.cumulativeCacheRead += u.cacheRead ?? 0;
            this.cumulativeCacheWrite += u.cacheWrite ?? 0;
            const cost = costForUsage(this.provider.id, this.model, u, {
              userPrices: this.usageLedger?.prices,
            });
            if (cost !== undefined) this.cumulativeCost += cost;
            this.latestCacheHitRate =
              promptTokens > 0
                ? ((u.cacheRead ?? 0) / promptTokens) * 100
                : this.latestCacheHitRate;
            const cumulativePrompt =
              this.cumulativeInput +
              this.cumulativeCacheRead +
              this.cumulativeCacheWrite;
            this.cumulativeCacheHitRate =
              cumulativePrompt > 0
                ? (this.cumulativeCacheRead / cumulativePrompt) * 100
                : this.cumulativeCacheHitRate;
          }
          const turnTokens = used > 0 ? used : 0;
          if (
            this.maxTokensPerTurn !== null &&
            turnTokens > this.maxTokensPerTurn
          ) {
            this.onEvent?.({
              type: "budget_warning",
              scope: "turn",
              used: turnTokens,
              limit: this.maxTokensPerTurn,
            });
          }
          if (turnTokens > 0) {
            this.totalTokensUsed += turnTokens;
          }
          if (
            this.maxTokensPerSession !== null &&
            this.totalTokensUsed > this.maxTokensPerSession
          ) {
            budgetExceeded = true;
            this.onEvent?.({
              type: "budget_warning",
              scope: "session",
              used: this.totalTokensUsed,
              limit: this.maxTokensPerSession,
            });
          }
        }

        if (response.finishReason === "error" && toolCalls.length === 0) {
          if (errorRetries < 1) {
            errorRetries++;
            session.appendMessage({
              role: "user",
              content: [
                {
                  type: "text",
                  text: "Your previous response was blocked or failed at the provider. Retry the task, adjusting your approach.",
                },
              ],
            });
            continue;
          }
          throw new Error("PROVIDER_RESPONSE_ERROR");
        }
        if (
          response.finishReason === "length" &&
          toolCalls.length === 0 &&
          truncationContinuations === 0
        ) {
          truncationContinuations++;
          answerPrefix += text;
          session.appendMessage({
            role: "user",
            content: [
              {
                type: "text",
                text: "Your previous response was cut off at the output token limit. Continue from where you stopped, concisely.",
              },
            ],
          });
          continue;
        }
        if (toolCalls.length === 0) {
          // turn_end / agent_before_settle continuation handling.
          let continued = false;
          const turnResults = await this.dispatchExtension("turn_end", {
            type: "turn_end",
          });
          for (const r of turnResults ?? []) {
            if (r && typeof r === "object" && (r as DispatchDecision).continue)
              continued = true;
          }
          if (continued && extensionContinuations < 10) {
            extensionContinuations++;
            continue;
          }
          continued = false;
          const settleResults = await this.dispatchExtension(
            "agent_before_settle",
            { type: "agent_before_settle" },
          );
          for (const r of settleResults ?? []) {
            if (r && typeof r === "object" && (r as DispatchDecision).continue)
              continued = true;
          }
          if (continued && extensionContinuations < 10) {
            extensionContinuations++;
            continue;
          }
          // Stop gate: a final answer right after a failed tool result is
          // usually premature. Feed the failure back, bounded, and never for
          // the same evidence twice.
          let failure = pendingToolFailure;
          if (!failure && turnToolFailures >= 3 && lastTurnToolFailure) {
            failure = {
              ...lastTurnToolFailure,
              evidence: `${turnToolFailures} tool calls failed in this turn; last: ${lastTurnToolFailure.evidence}`,
              signature: `cumulative\n${lastTurnToolFailure.signature}`,
            };
          }
          if (
            failure &&
            stopGateNudges < MAX_STOP_GATE_NUDGES &&
            failure.signature !== lastStopGateSignature
          ) {
            stopGateNudges += 1;
            lastStopGateSignature = failure.signature;
            this.onEvent?.({
              type: "stop_gate_nudge",
              round: stopGateNudges,
              tool: failure.tool,
              evidence: failure.evidence,
            });
            session.appendMessage({
              role: "user",
              content: [
                {
                  type: "text",
                  text: `Your last ${failure.tool} call failed:\n${failure.evidence}\n\nDo not deliver yet. Diagnose the failure, fix it or change approach, and verify the result before answering. If it cannot be fixed, say so explicitly and explain why.`,
                },
              ],
            });
            continue;
          }
          if (!budgetExceeded) {
            const gate = await this.runGoalReviewGate(
              session,
              answerPrefix + text,
              signal,
              goalReviewBudget,
            );
            if (gate.action === "continue") continue;
            await dispatchAgentSettled();
            return gate.text;
          }
          await dispatchAgentSettled();
          return "TOKEN_BUDGET_REACHED";
        }

        // Emit tool_call events; allow mutation and block decisions.
        const blocked = new Set<string>();
        let terminate = false;
        for (const call of toolCalls) {
          const payload: any = {
            type: "tool_call",
            toolCallId: call.id,
            name: call.name,
            input: call.arguments,
          };
          const results = await this.dispatchExtension("tool_call", payload);
          // Apply in-place mutation.
          if (payload.input && payload.input !== call.arguments) {
            call.arguments = payload.input;
          }
          for (const r of results ?? []) {
            if (r && typeof r === "object") {
              const decision = r as DispatchDecision;
              if (decision.block) blocked.add(call.id);
              if (decision.terminate) terminate = true;
              if (decision.input)
                call.arguments = decision.input as Record<string, unknown>;
            }
          }
        }

        // Tool callbacks are synchronous: collect their dispatch promises here
        // and await them at turn settle so no update handler outlives the turn.
        const ctx = {
          workspace: this.workspace,
          mode: this.mode,
          bashOnly: this.bashOnly,
          web: this.web,
          shell: this.shell,
          formatter: this.formatter,
          supportsVision: this.supportsVision,
          backgroundTasks: this.backgroundTasks,
          ...(this.foregroundShellHost
            ? {
                registerForegroundShell: (handoff: () => boolean) =>
                  this.foregroundShellHost!.registerForegroundShell(handoff),
                adoptForegroundShell: (
                  command: string,
                  child: ReturnType<typeof import("node:child_process").spawn>,
                  priorOutput: string,
                  startedAt: number,
                ) =>
                  this.foregroundShellHost!.adopt(
                    command,
                    child,
                    priorOutput,
                    startedAt,
                    this.foregroundShellHost === this.backgroundTasks
                      ? undefined
                      : {
                          onComplete: (task: BackgroundTask) => {
                            if (!this.turnActive) return false;
                            this.notifyBackgroundCompletion(task);
                            return true;
                          },
                        },
                  ),
              }
            : {}),
          goal: this.goalStore,
          goalReviewConfigured: this.goalReviewer !== undefined,
          signal,
          maxBashTimeMs: this.limits.maxBashTimeMs,
          maxToolOutputBytes: this.limits.maxToolOutputBytes,
          onReadPath: (readPath: string) => this.noteReadPath(readPath),
          approvals: this.approvals,
          questions: this.questions,
          toolSearch: (query: string, limit: number) =>
            this.searchAndActivateTools(query, limit),
          agentPermissions: this.persona?.permissions,
          isToolDisabled: (name: string) => this.isToolDisabled(name),
          captureProducerContext: this.subagentStartContext
            ? () =>
                this.subagentStartContext?.({
                  workspace: this.workspace,
                  session: {
                    id: session.id,
                    parentSession: session.parentSession,
                    filePath: session.filePath,
                  },
                  provider: this.provider,
                  model: this.model,
                  tools: this.tools.filter(
                    (tool) => !this.isToolDisabled(tool.definition.name),
                  ),
                  mode: this.mode,
                  limits: { ...this.limits },
                  web: this.web,
                  shell: this.shell,
                  formatter: this.formatter,
                  systemPrompt: this.rawSystemPrompt,
                  instructions: [
                    ...this.contextManager.getInstructionTexts(this.workspace),
                  ],
                  goal: this.goalStore.get()
                    ? {
                        statement: this.goalStore.get()!.statement,
                        criteria: [...this.goalStore.get()!.criteria],
                      }
                    : undefined,
                  maxTokensPerTurn: this.maxTokensPerTurn,
                  supportsVision: this.supportsVision,
                  disabledTools: this.getDisabledTools(),
                  getDisabledTools: () => this.getDisabledTools(),
                })
            : undefined,
          onToolOutput: (
            call: { id: string; name: string },
            stream: "stdout" | "stderr",
            text: string,
          ) => {
            this.onEvent?.({
              type: "tool_output",
              toolCallId: call.id,
              name: call.name,
              stream,
              text,
            });
            if (!this.extensionDispatch) return;
            const updateDispatch = Promise.resolve().then(() =>
              this.dispatchExtension("tool_execution_update", {
                type: "tool_execution_update",
                toolCallId: call.id,
                name: call.name,
                stream,
                text,
              }),
            );
            pendingUpdates.push(updateDispatch);
            updateDispatch.catch(() => {});
          },
          ...(this.streamToolDiffs
            ? {
                onToolDiff: (
                  call: { id: string; name: string },
                  lines: string[],
                ) => {
                  this.onEvent?.({
                    type: "tool_diff",
                    toolCallId: call.id,
                    name: call.name,
                    lines,
                  });
                },
              }
            : {}),
        };
        this.codeModeContext = ctx;

        const wrappedToolMap = this.directCallToolMap();

        const blockedResults = new Map<string, any>();
        for (const call of toolCalls) {
          if (!blocked.has(call.id)) continue;
          const reason = "blocked by extension";
          const r = {
            toolCallId: call.id,
            name: call.name,
            content: reason,
            isError: true,
          };
          blockedResults.set(call.id, r);
          await this.dispatchExtension("tool_execution_start", {
            type: "tool_execution_start",
            toolCallId: call.id,
            name: call.name,
            args: call.arguments,
          });
          await this.dispatchExtension("tool_execution_end", {
            type: "tool_execution_end",
            toolCallId: call.id,
            name: call.name,
            result: r,
            isError: true,
          });
        }

        const execCalls = toolCalls.filter((c) => !blocked.has(c.id));
        if (execCalls.length > 0) {
          const sig = JSON.stringify(
            execCalls.map((c) => [c.name, c.arguments]),
          );
          if (sig === lastBatchSignature) repeatCount++;
          else {
            lastBatchSignature = sig;
            repeatCount = 0;
          }
          if (repeatCount >= 3) {
            repeatedBlocks++;
            for (const call of toolCalls) {
              recorder.recordToolResult({
                toolCallId: call.id,
                name: call.name,
                content:
                  "REPEATED_TOOL_CALL: identical call repeated without progress; change your approach.",
                isError: true,
              } as any);
            }
            lastBatchEndedAt = Date.now();
            repeatCount = 0;
            lastBatchSignature = null;
            if (repeatedBlocks >= 2) {
              await dispatchAgentSettled();
              return answerPrefix + text;
            }
            continue;
          }
        }
        for (const call of execCalls) {
          if (
            call.name === "bash" &&
            typeof call.arguments?.command === "string"
          ) {
            this.turnBashCommands.push(call.arguments.command);
          }
          const pathArg = call.arguments?.path;
          if (typeof pathArg === "string") {
            if (call.name === "write" || call.name === "edit") {
              this.turnChangedPaths.add(pathArg);
            }
            void touchLspFile(path.resolve(this.workspace, pathArg)).catch(
              () => {},
            );
          }
        }
        const goalStatusBeforeTools = this.goalStore.status;
        const goalReviewBeforeTools = JSON.stringify(
          this.goalStore.get()?.review ?? null,
        );
        if (firstToolStartMs === null && execCalls.length > 0) {
          firstToolStartMs = Date.now() - turnStartedAt;
        }
        const batchStartedAt = Date.now();
        const timed = this.timedToolMap(wrappedToolMap);
        const execResults = await executeToolBatch(
          execCalls,
          timed.map,
          ctx,
          this.limits.maxParallelToolCalls,
          signal,
          this.lockManager,
          this.bashConcurrency,
        );
        toolBatchMs += Date.now() - batchStartedAt;
        for (const r of execResults) {
          this.reportToolRun(
            r.name,
            r.isError,
            timed.durations.get(r.toolCallId),
            "direct",
          );
        }

        const resultMap = new Map<string, any>();
        for (const r of blockedResults.values()) resultMap.set(r.toolCallId, r);
        await Promise.all(
          execResults.map(async (r) => {
            // Emit tool_result event and allow patches.
            const payload: any = {
              type: "tool_result",
              toolCallId: r.toolCallId,
              name: r.name,
              content: r.content,
              details: r.details,
              structuredContent: r.structuredContent,
              isError: r.isError,
              usage: r.usage,
            };
            await this.dispatchExtension("tool_result", payload);
            r.content = payload.content ?? r.content;
            r.details = payload.details ?? r.details;
            r.structuredContent =
              payload.structuredContent ?? r.structuredContent;
            r.isError = payload.isError ?? r.isError;
            r.usage = payload.usage ?? r.usage;
            resultMap.set(r.toolCallId, r);
          }),
        );

        const orderedResults = toolCalls
          .map((c: any) => resultMap.get(c.id))
          .filter(Boolean);
        for (const r of orderedResults) {
          if (typeof r.content === "string") {
            r.content = truncateToolOutput(
              r.content,
              this.limits.maxToolOutputBytes,
            );
          }
        }
        // Remember the last tool result that leaves the work unverified so a
        // stop that follows it can be nudged with the actual evidence instead
        // of being accepted. A clean batch clears it and restores the budget.
        const failures = orderedResults
          .map((r) => {
            const evidence = stopGateEvidence(r);
            return evidence === null
              ? null
              : { tool: r.name, evidence, signature: `${r.name}\n${evidence}` };
          })
          .filter((entry) => entry !== null);
        if (failures.length > 0) {
          turnToolFailures += failures.length;
          lastTurnToolFailure = failures.at(-1) ?? null;
        }
        const unverified = failures.at(-1);
        if (unverified) {
          pendingToolFailure = unverified;
        } else {
          pendingToolFailure = null;
          stopGateNudges = 0;
        }
        lastBatchEndedAt = Date.now();

        emptyResponses = 0;
        overflowRetries = 0;
        errorRetries = 0;

        const diagnosticTargets = execResults.flatMap((r) => {
          const call = toolCalls.find((c) => c.id === r.toolCallId);
          const callPath = call?.arguments?.path;
          if (
            !call ||
            (call.name !== "write" && call.name !== "edit") ||
            typeof callPath !== "string"
          ) {
            return [];
          }
          return [
            {
              result: r,
              filePath: path.resolve(this.workspace, callPath),
            },
          ];
        });

        if (diagnosticTargets.length > 0) {
          let sharedTimer: ReturnType<typeof setTimeout> | undefined;
          const sharedTimeout = new Promise<string>((resolve) => {
            sharedTimer = setTimeout(
              () => resolve(""),
              LSP_DIAGNOSTICS_TOTAL_BUDGET_MS,
            );
          });

          // Diagnostics land in the result before it is recorded, so the live
          // context and the session log carry the same content. Every target
          // is bounded by the shared total budget, so awaiting them all can
          // never outlast it.
          const appendAddition = (index: number, addition: string) => {
            if (!addition) return;
            const r = diagnosticTargets[index].result;
            r.content = `${r.content}${addition}`;
          };
          const all = Promise.all(
            diagnosticTargets.map(async ({ filePath }, index) => {
              try {
                const addition = await Promise.race([
                  (async () => {
                    const diags = await getLspDiagnostics(filePath);
                    const messages = [...diags.values()]
                      .flat()
                      .map((d: any) => d.message);
                    return messages.length === 0
                      ? ""
                      : `\nLSP diagnostics:\n${messages.join("\n")}`;
                  })(),
                  sharedTimeout,
                ]);
                appendAddition(index, addition);
              } catch {
                // Best effort.
              }
            }),
          ).finally(() => clearTimeout(sharedTimer));
          await all;
        }

        for (const r of orderedResults) recorder.recordToolResult(r);

        // A tool can end the turn explicitly (submit_result): the result is
        // already in the session, so stop before the next model call.
        if (orderedResults.some((r) => r.endTurn === true)) {
          await dispatchAgentSettled();
          return answerPrefix + text;
        }

        if (
          goalStatusBeforeTools !== this.goalStore.status ||
          goalReviewBeforeTools !==
            JSON.stringify(this.goalStore.get()?.review ?? null)
        ) {
          this.persistGoal(session);
          this.emitGoalState();
        }

        if (budgetExceeded) {
          await dispatchAgentSettled();
          return "TOKEN_BUDGET_REACHED";
        }

        // A dismissed question is not model-facing output. OpenCode records
        // the tool call as aborted and ends the step; do the same so the model
        // never treats a dismissal as an answer.
        if (
          !signal.aborted &&
          orderedResults.some(
            (r: any) => r?.details?.questionDismissed === true,
          )
        ) {
          await dispatchAgentSettled();
          return answerPrefix + text;
        }

        this.backgroundTasks?.drainCompleted();

        if (terminate) {
          await dispatchAgentSettled();
          return answerPrefix + text;
        }
      }
      // The while(true) loop always returns or throws from inside; this line is unreachable but satisfies the return type.
      return "TASK_BUDGET_REACHED";
    } finally {
      if (signal.aborted) this.backgroundTasks?.cancelExcept("subagent");
      await drainPendingUpdates();
      const postTurnStartedAt = Date.now();
      try {
        await session.flush?.();
      } catch (error) {
        this.onEvent?.({
          type: "error",
          message: `session persist failed: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
      postTurnMs = Date.now() - postTurnStartedAt;
      emitTurnTiming();
    }
  }

  async generate(
    input: string,
    session: AgentSession,
    signal: AbortSignal,
    options?: { tools?: Tool[]; requestId?: string },
  ): Promise<string> {
    this.restoreContextMemory(session);
    this.restoreLoadedTools(session);
    this.restoreGoal(session);

    const requestId = (options?.requestId ?? "").trim() || randomUUID();
    this.contextManager.setUsageContext?.(
      session.id ?? "",
      requestId,
      this.usageAttribution,
    );

    this.syncStaticContext(this.activeFiles(session));

    const tools = options?.tools ?? [];
    const toolDefs = this.selectOfferedTools(tools, this.codeModeSurface())
      .filter((tool) => this.toolAvailable(tool.definition.name))
      .map((tool) => tool.definition);
    this.captureRequestSettings(session, toolDefs);

    const sessionMessages = [...sessionContextMessages(session)];
    const history: Message[] = [
      ...sessionMessages,
      { role: "user", content: [{ type: "text", text: input }] },
    ];
    const messages = await this.contextManager.build(
      this.workspace,
      history,
      signal,
    );
    this.consumeEnabledToolsHint();

    await this.beginWarming(messages, toolDefs, session);
    const { streamedText, response } = await withProviderRetry(
      async () => {
        let attemptText = "";
        let attemptResponse: {
          message?: { content?: Array<{ type: string; text?: string }> };
        } | null = null;
        try {
          const toolChangeDetail = this.pendingToolChangeDetail;
          for await (const ev of runModelTurn({
            provider: this.provider,
            model: this.model,
            messages,
            tools: toolDefs,
            effort: this.effort,
            reasoning: this.reasoning,
            variant: this.currentVariant(),
            temperature: this.persona?.temperature,
            signal,
            requestId,
            usageLedger: this.usageLedger,
            cacheTracker: this.cacheTracker,
            toolChangeDetail,
            sessionId: sessionAffinityId(session),
            usageSessionId: this.usageSessionId,
            usageAttribution: this.usageAttribution,
          })) {
            if (ev.type === "assistant_delta") {
              attemptText += ev.text;
            } else if (ev.type === "assistant_text") {
              attemptText = ev.text;
            } else if (ev.type === "final") {
              attemptResponse = ev.response as {
                message?: { content?: Array<{ type: string; text?: string }> };
              };
              attemptText = ev.streamedText || attemptText;
            }
          }
        } finally {
          void this.warmer?.endRequest();
        }
        return { streamedText: attemptText, response: attemptResponse };
      },
      {
        ...this.retryOptions,
        signal,
        onRetry: (info) => {
          this.onEvent?.({ type: "provider_retry", ...info });
        },
      },
    );
    this.pendingToolChangeDetail = undefined;
    let finalText = "";
    if (response?.message?.content) {
      const text = response.message.content
        .map((part) => (part.type === "text" ? (part.text ?? "") : ""))
        .join("");
      if (text) finalText = text;
    }
    if (!finalText) finalText = streamedText;
    return finalText;
  }
}
