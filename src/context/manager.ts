import type {
  Message,
  AgentLimits,
  ModelRequest,
  ModelVariant,
  ToolCall,
  ToolDefinition,
} from "../types.js";
import type { ProviderAdapter } from "../providers/types.js";
import { retryOneShot } from "../providers/retry.js";
import { realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import {
  collectInstructionSources,
  collectInstructionSourcesAsync,
  defaultWarning,
  existingInstructionPaths,
  INSTRUCTION_NAMES,
  renderInstructionSource,
  resolveConfiguredInstructionPatterns,
  statSignature,
  statSignatureAsync,
  type CollectInstructionSourcesOptions,
  type ConfiguredInstructions,
  type InstructionSource,
} from "./instructions.js";
import {
  DefaultSkillRegistry,
  skillCacheSignatureAsync,
} from "../skills/registry.js";
import { estimateMessageTokens, stripNonWireFields } from "./budget.js";
import { userConfigDir } from "../config/paths.js";
import {
  recordModelUsage,
  type UsageAttribution,
  type UsageLedger,
} from "../usage/ledger.js";
import {
  attributeSummaryMessages,
  measureAttributionTotals,
  rememberMessageLayout,
  type AttributionCategory,
  type MessageAttribution,
} from "./attribution.js";
import { summarizeCacheProfile } from "./cache-diagnostics.js";
import { DEFAULT_CACHE_TTL_MS, resolveCacheTtlMs } from "../providers/cache.js";
import { resolveCompactionPolicy } from "./compaction-policy.js";
import {
  currentInstructionTexts,
  latestInstructionSources,
  renderedInstructionTexts,
  type InstructionBaselineState,
} from "./instruction-baseline.js";
import {
  buildSummaryPrompt,
  CHECKPOINT_SCHEMA_VERSION,
  CONTEXT_SUMMARY_PREFIX,
  hasAllSummaryHeadings,
  isOverflowError,
  PROVIDER_CHECKPOINT_PREFIX,
  resolveReserve,
  SHRINK_STEPS,
  splitRecentTail,
  summaryNudge,
  thresholdFromReserve,
  withOlder,
  type MemoryCheckpoint,
  type Reserve,
} from "./checkpoint.js";

export type { CompactionStrategy, MemoryCheckpoint } from "./checkpoint.js";
export { SUMMARY_HEADINGS } from "./checkpoint.js";

export interface ContextManagerOptions {
  systemPrompt: string;
  maxInputTokens: number | null;
  reserveOutputTokens: number;
  compactAtPercent: number;
  maxProjectInstructionBytes: number;
  provider: ProviderAdapter;
  model: string;
  userInstructionsPath?: string;
  userMemoryPath?: string;
  /** Configured instruction entries from config (paths, globs, or http(s) URLs). */
  instructions?: string[];
  /** Instruction entries that came from project config and must stay workspace-confined. */
  projectInstructions?: readonly string[];
  /** Pre-fetched content for configured instruction URLs, keyed by URL. */
  instructionUrlContent?: ReadonlyMap<string, string>;
  /** Home directory used to expand `~/` in configured instructions; defaults to os.homedir(). */
  instructionHomeDir?: string;
  /** Receives non-fatal instruction warnings (missing files, read errors). */
  onInstructionWarning?: (message: string) => void;
  compactEveryNTurns?: number;
  /** Optional cheaper summarizer model. Unset means use the active model. */
  compactionModel?: string | null;
  /** Optional per-call usage ledger. Inert when absent. */
  usageLedger?: UsageLedger;
  /** Token budget for the retained recent tail beside a checkpoint. */
  keepTokens?: number;
  /** Compaction reserve: percent string such as "15%", or token count. */
  buffer?: string | number | null;
  /** Write a summary ahead of the trigger and swap it in when due. */
  background?: boolean;
  /** Resolved compaction policy. Auto uses native only when advertised. */
  compactionStrategy?: "auto" | "summary" | "native";
  /** Optional lifecycle callback for compaction start and failure. */
  onCompactionLifecycle?: (
    phase: "started" | "failed",
    detail: { model: string; strategy: string; reason?: string },
  ) => void;
  /** Observes provider calls issued for summaries and native compaction. */
  onModelRequest?: ModelRequestObserver;
  /** Prompt-cache layout mode. Off preserves the original message order. */
  cacheMode?: "off" | "automatic" | "explicit";
}

/** Start and end hooks around a model call issued by the context manager. */
export interface ModelRequestObserver {
  onStart(request: ModelRequest): void | Promise<void>;
  onEnd(): void;
}

/** State the runtime injects every turn and feeds into the summarizer. */
export interface ContextStaticState {
  /** Rendered goal contract (statement, criteria, phase, constraints). */
  goal?: string | null;
  /** Volatile per-criterion verification status and open review findings. */
  goalStatus?: string | null;
  /** Active file paths from recent tool calls, kept across compaction. */
  files?: string | null;
  /** Rendered time-budget reminder for the current turn. */
  time?: string | null;
  /** Rendered MCP server list for the direct surface; appended to the per-request tail to preserve the cached prefix. */
  mcpServers?: string | null;
  /** Full MCP server instructions; appended to the per-request tail. */
  mcpInstructions?: string | null;
  /** Rendered bash-only instruction; appended to the per-request tail to preserve the cached prefix. */
  bashOnly?: string | null;
  /** One-shot model-facing hint naming tools just re-enabled through /tools. */
  enabledTools?: string | null;
  /** Model-facing hint naming user-disabled tools (/tools); appended to the per-request tail and never stored in history. */
  disabledTools?: string | null;
  /** Structured source for the one-shot post-compaction instruction. */
  continuation?: {
    statement: string;
    criteria: string[];
    nextAction: string;
  } | null;
}

/** Cache-relevant shape of the last real request, replayed by summarizer calls. */
export type SummaryRequestShape = Pick<
  ModelRequest,
  "sessionId" | "tools" | "variant" | "options"
>;

function cacheShapeFields(
  shape: SummaryRequestShape,
): Pick<ModelRequest, "sessionId" | "tools" | "variant" | "options"> {
  return {
    ...(shape.sessionId !== undefined ? { sessionId: shape.sessionId } : {}),
    ...(shape.tools !== undefined ? { tools: shape.tools } : {}),
    ...(shape.variant !== undefined ? { variant: shape.variant } : {}),
    ...(shape.options !== undefined ? { options: shape.options } : {}),
  };
}

/** Build the one-shot instruction that follows a compaction. */
export function renderContinuation(
  input: NonNullable<ContextStaticState["continuation"]>,
): string {
  return [
    "Continuation after compaction:",
    `Goal: ${input.statement || "(none)"}`,
    `Success criteria: ${input.criteria.length ? input.criteria.join("; ") : "(none declared)"}`,
    `Next action: ${input.nextAction || input.statement || "(none)"}`,
    "Continue this work now. Do not redo completed work or re-ask requests that are already satisfied.",
  ].join("\n");
}

const DEFAULT_MAX_INPUT = 128000;

const TRUNCATION_MARKER = "\n[TRUNCATED: message exceeded context budget]";

/**
 * Provider-bound builds keep only the newest tool results verbatim. Every
 * later provider request re-sends the whole history, so an unbounded window
 * makes cost grow quadratically with the number of steps: two 30KB fetches per
 * step cost more than the work itself. Retention steps down instead, oldest
 * first, and each step-down only rewrites messages near the tail so the cached
 * prefix survives.
 */
const PROVIDER_TOOL_RESULT_WINDOW = 8;
const PROVIDER_FULL_RESULTS = 2;
const PROVIDER_RESULT_HEAD_CHARS = 1200;
const PROVIDER_OLD_RESULT_HEAD_CHARS = 300;
const PROVIDER_ARG_STRING_CHARS = 200;
const PROVIDER_ARG_HEAD_CHARS = 120;
// The newest read of each file stays verbatim so the model does not re-read
// files whose content was elided. Bounded so many large reads cannot crowd
// out the rest of the context.
const PROVIDER_PINNED_READS = 8;
const PROVIDER_PINNED_READ_CHARS = 120_000;
// The trim frontier advances only after this many new tool results, so the
// cached prefix is not truncated near the tail on every step. Every change to
// the frontier re-bills the suffix once; the cost is bounded by the recent
// window, not the whole history, so a small quantum keeps the verbatim tail
// short while still freezing three of every four steps.
const PROVIDER_ELISION_QUANTUM = 4;
function omittedMarker(omitted: number): string {
  return `\n[... ${omitted} chars omitted from provider context; full output remains in session history]`;
}

function keepHead(text: string, keep: number): string {
  if (text.length <= keep) return text;
  return text.slice(0, keep) + omittedMarker(text.length - keep);
}

/**
 * Tool arguments can be as large as the file they write, and every later
 * request repeats them. Keep short arguments (paths, commands, patterns) and
 * replace only the bulk, so the model still sees what each call did.
 */
function elideBulkArguments(call: ToolCall): ToolCall {
  let changed = false;
  const args: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(call.arguments ?? {})) {
    if (typeof value === "string" && value.length > PROVIDER_ARG_STRING_CHARS) {
      args[key] = keepHead(value, PROVIDER_ARG_HEAD_CHARS);
      changed = true;
    } else {
      args[key] = value;
    }
  }
  return changed ? { ...call, arguments: args } : call;
}

/** Per-attempt ceiling for a summarizer/native-compaction provider call. */
const SUMMARIZER_TIMEOUT_MS = 120_000;

// No skill freshness window: an edited, added, or removed SKILL.md must land
// on the next build. The exact sync signature measured faster than the async
// stat sweep at ~150 skills (2.1ms vs 3.6ms), so the per-build check uses it;
// only a signature change pays for a registry rescan.

function workspaceKey(workspace: string): string {
  const absolute = resolve(workspace);
  try {
    return realpathSync(absolute);
  } catch {
    return absolute;
  }
}

interface InstructionPaths {
  userPath: string;
  userMemoryPath: string;
  configured: ConfiguredInstructions;
  discovered: string[];
  paths: string[];
}

export class ContextManager {
  private opts: ContextManagerOptions;
  private instructionCache?: {
    signature: string;
    sources: Map<string, string>;
  };
  private discoveredInstructionPaths = new Map<string, string[]>();
  private instructionWarnings = new Set<string>();
  private promptSuffix: string | null = null;
  /** Provider-bound messages of the current build, reused as the summary prefix. */
  private summaryPrefix: Message[] | null = null;
  /** Cache-relevant shape of the last real request, so the summary matches. */
  private summaryShape: SummaryRequestShape = {};
  /** Timestamp of the last build/request, for cache-lifetime checks. */
  private lastRequestAt: number | null = null;
  /** A provider/model switch makes the next precompute a cold write. */
  private modelSwitched = false;
  private skillCache?: {
    workspace: string;
    signature: string;
    index: string;
  };
  private systemMessageCache = new Map<string, Message>();
  private instructionState: InstructionBaselineState | null = null;
  private modelContextWindow: number | undefined;
  private compactedThisBuild = false;
  private toolTokenOverhead = 0;
  private lastReportedUsage: number | undefined;
  private lastBuildTokens = 0;
  private lastMessages: Message[] | null = null;
  private lastAttribution: MessageAttribution | null = null;
  private forceCompact = false;
  private buildCount = 0;
  private sessionMemory: string | null = null;
  private sessionMemoryCount = 0;
  private checkpoint: MemoryCheckpoint | null = null;
  private lastCompactionSummary: string | null = null;
  private lastCompactionCoveredCount = 0;
  private lastCompactionCheckpoint: MemoryCheckpoint | null = null;
  private lastCompactionFailure: string | null = null;
  private backgroundTask: Promise<void> | null = null;
  private backgroundAbort: AbortController | null = null;
  private activeCompactionCount = 0;
  private precomputed: {
    anchorIndex: number;
    anchorCount: number;
    tailLimit: number;
    model: string;
    summary: string;
    coveredTokens: number;
    anchorLast: Message;
  } | null = null;
  private cycleStartTokens = 0;
  private backgroundFailures = 0;
  private lastCompactionFailureTokens: number | null = null;
  private buildTokenTotal = 0;
  private compactEveryNTurns = 0;
  private reserve: Reserve;
  private staticContext: ContextStaticState | null = null;
  private pendingContinuation: string | null = null;
  private usageContext: {
    sessionId: string;
    requestId: string;
  } & UsageAttribution = {
    sessionId: "",
    requestId: "",
  };
  private modelRequestObserver: ModelRequestObserver | undefined;

  constructor(opts: ContextManagerOptions) {
    this.opts = opts;
    this.compactEveryNTurns = opts.compactEveryNTurns ?? 0;
    this.reserve = resolveReserve(opts.compactAtPercent, opts.buffer);
    this.modelRequestObserver = opts.onModelRequest;
  }

  setProvider(provider: ProviderAdapter, model?: string): void {
    const previousProvider = this.opts.provider.id;
    const previousModel = this.opts.model;
    this.cancelBackgroundCompaction();
    this.opts.provider = provider;
    if (model) this.opts.model = model;
    this.precomputed = null;
    if (provider.id !== previousProvider || this.opts.model !== previousModel) {
      this.modelSwitched = true;
      this.lastRequestAt = null;
      this.lastMessages = null;
      this.lastAttribution = null;
    }
    if (!this.isCheckpointPortable()) {
      this.sessionMemory = null;
      this.sessionMemoryCount = 0;
      this.checkpoint = null;
    }
  }

  private isCheckpointPortable(checkpoint = this.checkpoint): boolean {
    if (!checkpoint || checkpoint.strategy !== "native" || !checkpoint.native) {
      return true;
    }
    return (
      checkpoint.native.model === this.opts.model &&
      checkpoint.native.provider === this.opts.provider.id
    );
  }

  /** Wait for an in-flight background summary, for callers that need the swap now. */
  async awaitBackground(): Promise<void> {
    await this.backgroundTask;
  }

  /** True while a foreground or background compaction summary is running. */
  isCompactionInProgress(): boolean {
    return this.activeCompactionCount > 0 || this.backgroundTask !== null;
  }

  /** Abort an in-flight background summary (session/model switch, cancel). */
  cancelBackgroundCompaction(): void {
    this.backgroundAbort?.abort();
    this.backgroundAbort = null;
    this.backgroundFailures = 0;
  }

  private summarizerSignal(signal?: AbortSignal): AbortSignal {
    const timeout = AbortSignal.timeout(SUMMARIZER_TIMEOUT_MS);
    if (!signal) return timeout;
    return AbortSignal.any([signal, timeout]);
  }

  private throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) throw new Error("USER_CANCELLED");
  }

  setModelContextWindow(window: number | undefined): void {
    this.modelContextWindow = window;
  }

  setCompactionLifecycleCallback(
    callback: NonNullable<ContextManagerOptions["onCompactionLifecycle"]>,
  ): void {
    this.opts.onCompactionLifecycle = callback;
  }

  getSystemPrompt(): string {
    return this.opts.systemPrompt;
  }

  /** Extra trailing block appended after the base prompt and skill index (e.g. Code Mode catalog). */
  setPromptSuffix(suffix: string | null): void {
    this.promptSuffix = suffix;
  }

  /** Cache-relevant shape of the last real request, replayed by summarizer calls. */
  setSummaryShape(shape: SummaryRequestShape): void {
    this.summaryShape = { ...shape };
  }

  setModelRequestObserver(observer: ModelRequestObserver | undefined): void {
    this.modelRequestObserver = observer;
  }

  setSystemPrompt(prompt: string): void {
    this.opts.systemPrompt = prompt;
  }

  /** Register instruction files discovered beside reads. Returns true when any path is new. */
  noteDiscoveredInstructions(paths: string[], workspace?: string): boolean {
    const scope = workspace === undefined ? "" : workspaceKey(workspace);
    const existing = this.discoveredInstructionPaths.get(scope) ?? [];
    let added = false;
    for (const path of paths) {
      if (existing.includes(path)) continue;
      existing.push(path);
      added = true;
    }
    if (added) this.discoveredInstructionPaths.set(scope, existing);
    return added;
  }

  private instructionHomeDir(): string {
    return this.opts.instructionHomeDir ?? homedir();
  }

  private reportInstructionWarning(message: string): void {
    if (this.instructionWarnings.has(message)) return;
    this.instructionWarnings.add(message);
    (this.opts.onInstructionWarning ?? defaultWarning)(message);
  }

  private instructionPaths(workspace: string): InstructionPaths {
    const userDir = this.opts.userInstructionsPath
      ? dirname(this.opts.userInstructionsPath)
      : userConfigDir();
    const userPath =
      this.opts.userInstructionsPath ?? join(userDir, "AGENTS.md");
    const userMemoryPath =
      this.opts.userMemoryPath ?? join(userDir, "MEMORY.md");
    const configured = resolveConfiguredInstructionPatterns(
      this.opts.instructions ?? [],
      workspace,
      this.instructionHomeDir(),
      (message) => this.reportInstructionWarning(message),
      this.opts.projectInstructions ?? [],
    );
    const discovered = [
      ...(this.discoveredInstructionPaths.get("") ?? []),
      ...(this.discoveredInstructionPaths.get(workspaceKey(workspace)) ?? []),
    ];
    return {
      userPath,
      userMemoryPath,
      configured,
      discovered,
      paths: [
        userPath,
        userMemoryPath,
        ...INSTRUCTION_NAMES.map((name) => join(workspace, name)),
        ...configured.paths,
        ...discovered,
      ],
    };
  }

  private instructionSignature(
    workspace: string,
    resolved: InstructionPaths,
    stats: string,
  ): string {
    return JSON.stringify([
      workspace,
      this.opts.maxProjectInstructionBytes,
      this.opts.instructions ?? [],
      this.opts.projectInstructions ?? [],
      resolved.userPath,
      resolved.userMemoryPath,
      resolved.configured.paths,
      resolved.configured.urls,
      resolved.discovered,
      [...(this.opts.instructionUrlContent?.entries() ?? [])],
      stats,
    ]);
  }

  private previousInstructionSources():
    ReadonlyMap<string, string> | undefined {
    const previous = new Map<string, string>();
    const fromState = this.instructionState
      ? latestInstructionSources(this.instructionState)
      : undefined;
    if (fromState) {
      for (const [key, content] of Object.entries(fromState)) {
        previous.set(key, content);
      }
    }
    if (this.instructionCache) {
      for (const [key, content] of this.instructionCache.sources) {
        previous.set(key, content);
      }
    }
    return previous.size === 0 ? undefined : previous;
  }

  private instructionCollectOptions(
    resolved: InstructionPaths,
  ): CollectInstructionSourcesOptions {
    return {
      maxBytes: this.opts.maxProjectInstructionBytes,
      userInstructionsPath: resolved.userPath,
      userMemoryPath: resolved.userMemoryPath,
      discoveredPaths: resolved.discovered,
      configured: resolved.configured,
      urlContent: this.opts.instructionUrlContent,
      previous: this.previousInstructionSources(),
      onWarning: (message) => this.reportInstructionWarning(message),
    };
  }

  private renderInstructionSources(
    sources: ReadonlyMap<string, string>,
  ): string[] {
    return [...sources].map(([key, content]) =>
      renderInstructionSource(key, content),
    );
  }

  private cacheInstructionSources(
    signature: string,
    sources: readonly InstructionSource[],
  ): Map<string, string> {
    const map = new Map<string, string>();
    for (const source of sources) {
      map.set(source.key, source.content);
    }
    this.instructionCache = { signature, sources: map };
    return map;
  }

  /** Instruction files that exist and load for `workspace`, in load order. */
  loadedInstructionPaths(workspace: string): string[] {
    return existingInstructionPaths(this.instructionPaths(workspace).paths);
  }

  private currentInstructionSources(workspace: string): Map<string, string> {
    const resolved = this.instructionPaths(workspace);
    const signature = this.instructionSignature(
      workspace,
      resolved,
      statSignature(resolved.paths),
    );
    if (this.instructionCache?.signature === signature) {
      return this.instructionCache.sources;
    }
    const sources = collectInstructionSources(
      workspace,
      this.instructionCollectOptions(resolved),
    );
    return this.cacheInstructionSources(signature, sources);
  }

  /** Current sources and labelled texts for `workspace`, from one collection. */
  getInstructions(workspace: string): {
    sources: Map<string, string>;
    texts: string[];
  } {
    const sources = new Map(this.currentInstructionSources(workspace));
    return { sources, texts: this.renderInstructionSources(sources) };
  }

  /** Current ordered instruction sources for `workspace`, cached by disk stat. */
  getInstructionSources(workspace: string): Map<string, string> {
    return new Map(this.currentInstructionSources(workspace));
  }

  /** Current instruction text from disk, labelled per source, cached by disk stat. */
  getInstructionTexts(workspace: string): string[] {
    return this.getInstructions(workspace).texts;
  }

  async getInstructionTextsAsync(workspace: string): Promise<string[]> {
    const resolved = this.instructionPaths(workspace);
    const signature = this.instructionSignature(
      workspace,
      resolved,
      await statSignatureAsync(resolved.paths),
    );
    if (this.instructionCache?.signature === signature) {
      return this.renderInstructionSources(this.instructionCache.sources);
    }
    const sources = await collectInstructionSourcesAsync(
      workspace,
      this.instructionCollectOptions(resolved),
    );
    const map = this.cacheInstructionSources(signature, sources);
    return this.renderInstructionSources(map);
  }

  private async skillIndexAsync(workspace: string): Promise<string> {
    const signature = await skillCacheSignatureAsync(workspace);
    const cached = this.skillCache;
    if (cached?.workspace === workspace && cached.signature === signature) {
      return cached.index;
    }
    const registry = await DefaultSkillRegistry.createAsync(workspace);
    const index = registry.indexText(workspace);
    this.skillCache = { workspace, signature, index };
    return index;
  }

  setInstructionState(state: InstructionBaselineState | null): void {
    this.instructionState = state;
  }

  getInstructionState(): InstructionBaselineState | null {
    return this.instructionState;
  }

  /** Drop cached instruction and skill indexes so the next build rescans disk. */
  invalidateCaches(): void {
    this.instructionCache = undefined;
    this.skillCache = undefined;
    this.systemMessageCache.clear();
  }

  private cachedSystemMessage(content: string): Message {
    const hit = this.systemMessageCache.get(content);
    if (hit) return hit;
    if (this.systemMessageCache.size >= 8) this.systemMessageCache.clear();
    const message: Message = { role: "system", content };
    this.systemMessageCache.set(content, message);
    return message;
  }

  private finishBuild(messages: Message[], total: number): number {
    const budget = this.budget();
    if (total <= budget) return total;
    this.truncateLargestMessage(
      messages,
      Math.max(0, budget - this.toolTokenOverhead),
    );
    return (
      messages.reduce((s, m) => s + estimateMessageTokens(m), 0) +
      this.toolTokenOverhead
    );
  }

  setToolTokenOverhead(overhead: number): void {
    if (typeof overhead === "number" && overhead >= 0)
      this.toolTokenOverhead = Math.floor(overhead);
  }

  /** Correlation ids for the next summarizer call issued by this manager. */
  setUsageContext(
    sessionId: string,
    requestId: string,
    attribution?: UsageAttribution,
  ): void {
    this.usageContext = { sessionId, requestId, ...(attribution ?? {}) };
  }

  private rememberLayout(
    messages: Message[],
    categories: AttributionCategory[],
    prefixEnd: number,
    compacted: boolean,
  ): void {
    rememberMessageLayout(messages, {
      categories,
      prefixEnd,
      toolTokenOverhead: this.toolTokenOverhead,
      compacted,
    });
    this.lastMessages = messages;
    this.lastAttribution = null;
  }

  noteUsage(used: number): void {
    if (typeof used === "number" && used > 0) this.lastReportedUsage = used;
  }

  resetUsage(): void {
    this.lastReportedUsage = undefined;
    this.lastMessages = null;
    this.lastAttribution = null;
  }

  getLastAttribution(): MessageAttribution | null {
    if (!this.lastAttribution && this.lastMessages) {
      this.lastAttribution = measureAttributionTotals(this.lastMessages);
    }
    return this.lastAttribution ? { ...this.lastAttribution } : null;
  }

  getCompactionPolicy(): {
    inputBudgetTokens: number;
    scheduledAtPercent: number;
    background: boolean;
  } {
    const budget = this.budget();
    return {
      inputBudgetTokens: budget,
      scheduledAtPercent: (this.threshold() / budget) * 100,
      background: this.opts.background === true,
    };
  }

  getReserveOutputTokens(): number {
    return this.opts.reserveOutputTokens;
  }

  getLastBuildTokens(): number {
    return this.lastBuildTokens;
  }

  consumeCompaction(): boolean {
    const compacted = this.compactedThisBuild;
    this.compactedThisBuild = false;
    return compacted;
  }

  consumeCompactionSummary(): string | null {
    const summary = this.lastCompactionSummary;
    this.lastCompactionSummary = null;
    return summary;
  }

  consumeCompactionCoveredCount(): number {
    const count = this.lastCompactionCoveredCount;
    this.lastCompactionCoveredCount = 0;
    return count;
  }

  getLastCompactionCoveredCount(): number {
    return this.lastCompactionCoveredCount;
  }

  /** Versioned memory checkpoint produced by the latest compaction. */
  getLastCompactionCheckpoint(): MemoryCheckpoint | null {
    return this.lastCompactionCheckpoint;
  }

  consumeCompactionCheckpoint(): MemoryCheckpoint | null {
    const checkpoint = this.lastCompactionCheckpoint;
    this.lastCompactionCheckpoint = null;
    return checkpoint;
  }

  /** Reason the latest summary failed validation, if any. */
  consumeCompactionFailure(): string | null {
    const failure = this.lastCompactionFailure;
    this.lastCompactionFailure = null;
    return failure;
  }

  /** Replace the goal context injected into builds and summaries. */
  setStaticContext(context: ContextStaticState | null): void {
    this.staticContext = context;
  }

  /** Continuation text derived from the current static context, if any. */
  getContinuation(): string | null {
    return this.staticContext?.continuation
      ? renderContinuation(this.staticContext.continuation)
      : null;
  }

  consumeCompactionContinuation(): string | null {
    const text = this.pendingContinuation;
    this.pendingContinuation = null;
    return text;
  }

  private staticMessages(): Message[] {
    const messages: Message[] = [];
    if (this.staticContext?.goal) {
      messages.push({ role: "system", content: this.staticContext.goal });
    }
    if (this.staticContext?.goalStatus) {
      messages.push({ role: "system", content: this.staticContext.goalStatus });
    }
    if (this.staticContext?.files) {
      messages.push({
        role: "system",
        content: `Active files:\n${this.staticContext.files}`,
      });
    }
    if (this.staticContext?.time) {
      messages.push({ role: "system", content: this.staticContext.time });
    }
    if (this.staticContext?.mcpInstructions) {
      messages.push({
        role: "system",
        content: this.staticContext.mcpInstructions,
      });
    }
    if (this.staticContext?.mcpServers) {
      messages.push({
        role: "system",
        content: this.staticContext.mcpServers,
      });
    }
    if (this.staticContext?.bashOnly) {
      messages.push({
        role: "system",
        content: this.staticContext.bashOnly,
      });
    }
    if (this.staticContext?.enabledTools) {
      messages.push({
        role: "system",
        content: this.staticContext.enabledTools,
      });
    }
    if (this.staticContext?.disabledTools) {
      messages.push({
        role: "system",
        content: this.staticContext.disabledTools,
      });
    }
    return messages;
  }

  setSessionMemory(
    summary: string | null,
    coveredCount?: number,
    checkpoint?: MemoryCheckpoint | null,
  ): void {
    const nextCheckpoint = checkpoint ?? null;
    if (nextCheckpoint && !this.isCheckpointPortable(nextCheckpoint)) {
      this.sessionMemory = null;
      this.sessionMemoryCount = 0;
      this.checkpoint = null;
      return;
    }
    this.sessionMemory = summary;
    if (summary === null) {
      this.sessionMemoryCount = 0;
      this.checkpoint = null;
      return;
    }
    if (typeof coveredCount === "number" && coveredCount >= 0) {
      this.sessionMemoryCount = coveredCount;
    }
    this.checkpoint = checkpoint ?? {
      schemaVersion: CHECKPOINT_SCHEMA_VERSION,
      summary,
      coveredCount: this.sessionMemoryCount,
      coveredTokens: 0,
      keptCount: 0,
      model: this.opts.model,
      strategy: "summary",
    };
  }

  getSessionMemory(): string | null {
    return this.sessionMemory;
  }

  getSessionCheckpoint(): MemoryCheckpoint | null {
    return this.checkpoint;
  }

  setForceCompact(force: boolean): void {
    this.forceCompact = force;
  }

  getCompactEveryNTurns(): number {
    return this.compactEveryNTurns;
  }

  async compactHistory(
    _workspace: string,
    history: Message[],
    focus?: string,
    signal?: AbortSignal,
  ): Promise<string | null> {
    this.lastCompactionFailure = null;
    const covered = Math.min(this.sessionMemoryCount, history.length);
    const split = withOlder(
      splitRecentTail(
        history.slice(covered),
        this.opts.keepTokens ?? 15000,
        Math.floor(this.budget() * 0.4),
      ),
    );
    if (split.older.length === 0) return null;
    const strategy = resolveCompactionPolicy(
      { global: this.opts.compactionStrategy ?? "auto" },
      this.opts.model,
      typeof (this.opts.provider as any).compact === "function",
    );
    let checkpoint: MemoryCheckpoint;
    if (strategy === "native") {
      const native = await this.compactNative(
        history,
        this.opts.keepTokens ?? 15000,
        signal,
      );
      if (!native) return null;
      checkpoint = native;
    } else {
      const result = await this.summarize(split.older, focus, false, signal);
      if (!result) return null;
      checkpoint = {
        schemaVersion: CHECKPOINT_SCHEMA_VERSION,
        summary: result.summary,
        coveredCount: covered + split.older.length,
        coveredTokens: split.older.reduce(
          (sum, message) => sum + estimateMessageTokens(message),
          0,
        ),
        keptCount: split.keptCount,
        model: this.opts.compactionModel || this.opts.model,
        strategy: "summary",
        ...(result.usage ? { usage: result.usage } : {}),
      };
    }
    const coveredCount = checkpoint.coveredCount;
    this.sessionMemory = checkpoint.summary;
    this.sessionMemoryCount = coveredCount;
    this.checkpoint = checkpoint;
    this.lastCompactionSummary = checkpoint.summary;
    this.lastCompactionCoveredCount = coveredCount;
    this.lastCompactionCheckpoint = checkpoint;
    this.lastCompactionFailureTokens = null;
    this.pendingContinuation = this.getContinuation();
    return checkpoint.summary;
  }

  private truncateLargestMessage(
    messages: Message[],
    budgetTokens: number,
  ): void {
    const shrinkableText = (m: Message): string => {
      if (m.role === "system") return "";
      if (m.role === "tool") return m.content;
      const parts = m.content ?? [];
      return parts.map((p) => (p.type === "text" ? p.text : "")).join("");
    };
    let iterations = 0;
    while (
      messages.reduce((sum, m) => sum + estimateMessageTokens(m), 0) >
        budgetTokens &&
      iterations < 10
    ) {
      iterations++;
      let largestIndex = -1;
      let largestTokens = 0;
      for (let i = 0; i < messages.length; i++) {
        const m = messages[i];
        if (m.role === "system") continue;
        if (shrinkableText(m).length === 0) continue;
        const tokens = estimateMessageTokens(m);
        if (tokens <= largestTokens) continue;
        largestTokens = tokens;
        largestIndex = i;
      }
      if (largestIndex === -1 || largestTokens <= 0) break;
      const target = messages[largestIndex];
      if (target.role === "tool") {
        const content = target.content;
        messages[largestIndex] = {
          ...target,
          content: content.slice(0, content.length / 2) + TRUNCATION_MARKER,
        };
      } else if (target.role !== "system") {
        const text = shrinkableText(target);
        messages[largestIndex] = {
          ...target,
          content: [
            {
              type: "text",
              text: text.slice(0, text.length / 2) + TRUNCATION_MARKER,
            },
          ],
        };
      }
    }
  }

  private cacheLikelyWarm(previousRequestAt: number | null): boolean {
    if (previousRequestAt === null) return true;
    const ttl = resolveCacheTtlMs(this.opts.provider) ?? DEFAULT_CACHE_TTL_MS;
    return Date.now() - previousRequestAt < ttl;
  }

  private budget(): number {
    // If no window has been resolved yet, do not compact prematurely on the
    // 128K default; wait for the real (possibly 1M) window to arrive.
    if (
      this.opts.maxInputTokens === null &&
      this.modelContextWindow === undefined
    ) {
      return 10_000_000;
    }
    const max =
      this.opts.maxInputTokens ?? this.modelContextWindow ?? DEFAULT_MAX_INPUT;
    return Math.max(1000, max - this.opts.reserveOutputTokens);
  }

  private threshold(): number {
    return thresholdFromReserve(this.budget(), this.reserve);
  }

  private async summarize(
    older: Message[],
    focus?: string,
    silent = false,
    signal?: AbortSignal,
  ): Promise<{
    summary: string;
    usage?: { input?: number; output?: number };
  } | null> {
    this.activeCompactionCount++;
    try {
      return await this.summarizeImpl(older, focus, silent, signal);
    } finally {
      this.activeCompactionCount--;
    }
  }

  private async summarizeImpl(
    older: Message[],
    focus?: string,
    silent = false,
    signal?: AbortSignal,
  ): Promise<{
    summary: string;
    usage?: { input?: number; output?: number };
  } | null> {
    // Bound the summarizer input so a huge history cannot make the
    // summarization request itself exceed the model window.
    const capChars = Math.max(4000, Math.floor(this.budget() * 4 * 0.6));
    const maxToolChars = 4000;
    const contentText = (message: Message): string => {
      const content = (message as any).content;
      if (typeof content === "string") return content;
      if (Array.isArray(content)) {
        return content
          .map((part: any) =>
            part?.type === "text" ? String(part.text ?? "") : "",
          )
          .join("");
      }
      return "";
    };
    const isFileRead = (message: Message): boolean =>
      (message as any).role === "tool" &&
      /^read$/i.test(String((message as any).name ?? ""));

    // Drop an earlier file read when a later read already carries the same
    // content. Keep the later copy so the newest state survives.
    const seenReads = new Set<string>();
    const deduped: Message[] = [];
    for (let i = older.length - 1; i >= 0; i--) {
      const message = older[i];
      if (isFileRead(message)) {
        const text = contentText(message);
        if (text && seenReads.has(text)) {
          deduped.push({
            role: "tool",
            toolCallId: (message as any).toolCallId,
            name: "read",
            content: "[duplicate file read omitted]",
          } as any);
          continue;
        }
        if (text) seenReads.add(text);
      }
      deduped.push(message);
    }
    deduped.reverse();

    const clipped = deduped.map((m) => {
      const wire = stripNonWireFields(m);
      try {
        const json = JSON.stringify(wire);
        if (json.length <= 2000) return wire;
        if ((m as any).role === "tool") {
          const text = contentText(m);
          if (text.length > maxToolChars) {
            return {
              ...wire,
              content: text.slice(0, maxToolChars) + "...[truncated]",
            } as any;
          }
          return wire;
        }
        return { role: (m as any).role, content: "[truncated]" } as any;
      } catch {
        return m;
      }
    });
    let serialized = JSON.stringify(clipped);
    if (serialized.length > capChars) {
      serialized = serialized.slice(0, capChars) + "...[truncated]";
    }
    const instructionRetention = this.instructionState
      ? `Project instructions:\n${currentInstructionTexts(
          this.instructionState,
        ).join("\n\n")}`
      : null;
    const retention = [
      instructionRetention,
      this.staticContext?.goal,
      this.staticContext?.files
        ? `Active files:\n${this.staticContext.files}`
        : null,
    ]
      .filter(Boolean)
      .join("\n\n");
    const model = this.opts.compactionModel || this.opts.model;
    if (!silent) {
      this.opts.onCompactionLifecycle?.("started", {
        model,
        strategy: "summary",
      });
    }
    let usage: { input?: number; output?: number } | undefined;
    // The prefix-shaped attempt reuses the provider's cache for the
    // conversation; the serialized body below is the overflow fallback.
    const deliver = async (
      prompt: string,
      body: string,
      reusePrefix = false,
    ): Promise<string> => {
      const prefix = reusePrefix ? this.summaryPrefix : null;
      const reusingPrefix = prefix !== null && prefix.length > 0;
      const instruction: Message[] = [
        ...(retention
          ? [
              {
                role: "system" as const,
                content: `Retain this state verbatim in the summary:\n${retention}`,
              },
            ]
          : []),
        { role: "system" as const, content: prompt },
      ];
      const shape = this.summaryShape;
      const summaryReq: ModelRequest = {
        model,
        messages: reusingPrefix
          ? [...prefix, ...instruction]
          : [
              ...instruction,
              {
                role: "user" as const,
                content: [{ type: "text" as const, text: body }],
              },
            ],
        ...cacheShapeFields(shape),
        tools: reusingPrefix ? (shape.tools ?? []) : [],
        signal: this.summarizerSignal(signal),
      };
      await this.modelRequestObserver?.onStart(summaryReq);
      let resp;
      try {
        resp = await retryOneShot(
          () => this.opts.provider.generate(summaryReq),
          { signal: summaryReq.signal },
        );
      } finally {
        this.modelRequestObserver?.onEnd();
      }
      recordModelUsage(
        this.opts.usageLedger,
        {
          sessionId: this.usageContext.sessionId,
          requestId: this.usageContext.requestId,
          ...(this.usageContext.subagentTaskId
            ? { subagentTaskId: this.usageContext.subagentTaskId }
            : {}),
          ...(this.usageContext.parentSessionId
            ? { parentSessionId: this.usageContext.parentSessionId }
            : {}),
          provider: this.opts.provider.id,
          model,
          attribution: attributeSummaryMessages(summaryReq.messages),
          compacted: true,
          cacheProfile: summarizeCacheProfile(
            this.opts.provider,
            shape.sessionId,
            model,
          ),
        },
        resp.usage,
      );
      if (resp.usage) {
        usage = {
          ...(resp.usage.input !== undefined
            ? { input: resp.usage.input }
            : {}),
          ...(resp.usage.output !== undefined
            ? { output: resp.usage.output }
            : {}),
        };
      }
      return (
        resp.message.content
          ?.map((p: any) => (p.type === "text" ? p.text : ""))
          .join("") ?? ""
      );
    };
    const call = async (prompt: string): Promise<string> => {
      // With a prefix to reuse, an overflow skips the full serialized retry:
      // the request was already too large at that size, so shrink instead.
      const reuse = this.summaryPrefix !== null;
      const steps = reuse ? [...SHRINK_STEPS] : [1, ...SHRINK_STEPS];
      const attempts = [
        ...(reuse ? [{ step: 1, reusePrefix: true }] : []),
        ...steps.map((step) => ({ step, reusePrefix: false })),
      ];
      for (const [index, attempt] of attempts.entries()) {
        this.throwIfAborted(signal);
        const body =
          attempt.step === 1
            ? serialized
            : serialized.slice(
                0,
                Math.floor(serialized.length * attempt.step),
              ) + "...[truncated]";
        try {
          return await deliver(prompt, body, attempt.reusePrefix);
        } catch (error) {
          if (!isOverflowError(error) || index === attempts.length - 1)
            throw error;
        }
      }
      return "";
    };
    const previous = this.checkpoint?.summary ?? null;
    let summaryText: string;
    let attempts = 0;
    while (true) {
      try {
        summaryText = await call(buildSummaryPrompt({ focus, previous }));
        if (!hasAllSummaryHeadings(summaryText)) {
          summaryText = await call(
            `${summaryNudge()}\n${buildSummaryPrompt({ focus, previous })}`,
          );
          if (!hasAllSummaryHeadings(summaryText)) {
            return this.failCompaction(
              "summary missing required headings",
              silent,
            );
          }
        }
        break;
      } catch {
        this.throwIfAborted(signal);
        if (attempts === 0) {
          attempts++;
          continue;
        }
        return this.failCompaction("summary request failed", silent);
      }
    }
    if (!summaryText) {
      return this.failCompaction("empty summary", silent);
    }
    return { summary: summaryText, usage };
  }

  private failCompaction(
    reason: string,
    silent = false,
    strategy: "summary" | "native" = "summary",
  ): null {
    if (!silent) {
      this.lastCompactionFailure = reason;
      this.lastCompactionFailureTokens = this.buildTokenTotal;
      this.opts.onCompactionLifecycle?.("failed", {
        model:
          strategy === "native"
            ? this.opts.model
            : this.opts.compactionModel || this.opts.model,
        strategy,
        reason,
      });
    }
    return null;
  }

  private async compactNative(
    history: Message[],
    keepTokens: number,
    signal?: AbortSignal,
  ): Promise<MemoryCheckpoint | null> {
    this.activeCompactionCount++;
    try {
      return await this.compactNativeImpl(history, keepTokens, signal);
    } finally {
      this.activeCompactionCount--;
    }
  }

  /** Ask the provider for an opaque checkpoint window. Never downgrades. */
  private async compactNativeImpl(
    history: Message[],
    keepTokens: number,
    signal?: AbortSignal,
  ): Promise<MemoryCheckpoint | null> {
    const compact = (this.opts.provider as any).compact;
    if (typeof compact !== "function") {
      return this.failCompaction(
        "native compaction unavailable",
        false,
        "native",
      );
    }
    this.opts.onCompactionLifecycle?.("started", {
      model: this.opts.model,
      strategy: "native",
    });
    const covered = Math.min(this.sessionMemoryCount, history.length);
    const uncovered = history.slice(covered);
    const split = splitRecentTail(
      uncovered,
      keepTokens,
      Math.floor(this.budget() * 0.4),
    );
    const messages = split.older.length > 0 ? split.older : uncovered;
    const recent = split.older.length > 0 ? split.recent : [];
    const shape = this.summaryShape;
    for (const step of [1, ...SHRINK_STEPS]) {
      this.throwIfAborted(signal);
      try {
        const compactRequest: ModelRequest = {
          model: this.opts.model,
          messages,
          ...cacheShapeFields(shape),
        };
        await this.modelRequestObserver?.onStart(compactRequest);
        let response;
        try {
          response = await compact({
            model: this.opts.model,
            messages,
            recentUserMessages: recent.filter(
              (message) => message.role === "user",
            ),
            keepTokens: Math.max(1, Math.floor(keepTokens * step)),
            signal: this.summarizerSignal(signal),
            ...cacheShapeFields(shape),
          });
        } finally {
          this.modelRequestObserver?.onEnd();
        }
        const payload =
          typeof response?.payload === "string" ? response.payload : "";
        if (!payload) {
          return this.failCompaction(
            "native compaction returned no payload",
            false,
            "native",
          );
        }
        return {
          schemaVersion: CHECKPOINT_SCHEMA_VERSION,
          summary: "[provider checkpoint]",
          coveredCount: covered + messages.length,
          coveredTokens: messages.reduce(
            (sum, message) => sum + estimateMessageTokens(message),
            0,
          ),
          keptCount: recent.length,
          model: this.opts.model,
          strategy: "native",
          native: {
            provider: this.opts.provider.id,
            model: this.opts.model,
            payload,
          },
        };
      } catch (error) {
        this.throwIfAborted(signal);
        if (!isOverflowError(error) || step === SHRINK_STEPS.at(-1)) {
          const message =
            error instanceof Error ? error.message : String(error);
          return this.failCompaction(
            `native compaction rejected: ${message}`,
            false,
            "native",
          );
        }
      }
    }
    return null;
  }

  /**
   * Tool results that should stay verbatim despite being outside the recent
   * window: the newest read of each path, unless a later write/edit to that
   * path made the read stale. Only results inside the quantized frontier are
   * considered so the cached prefix stays stable between frontier crossings.
   */
  private pinnedReadResults(history: Message[], anchor: number): Set<string> {
    const callMeta = new Map<
      string,
      { name: string; path?: string; readKey?: string }
    >();
    for (const message of history) {
      if (message.role !== "assistant" || !message.toolCalls?.length) continue;
      for (const call of message.toolCalls) {
        const path = call.arguments?.path;
        const offset = call.arguments?.offset;
        callMeta.set(call.id, {
          name: call.name,
          ...(typeof path === "string" && path
            ? {
                path,
                readKey: `${path}\u0000${typeof offset === "number" ? offset : 1}`,
              }
            : {}),
        });
      }
    }
    const latestReads = new Map<
      string,
      { id: string; path: string; seen: number; chars: number }
    >();
    const lastMutations = new Map<string, number>();
    let seen = 0;
    for (const message of history) {
      if (message.role !== "tool") continue;
      seen++;
      if (seen > anchor) break;
      const meta = callMeta.get(message.toolCallId);
      if (!meta?.path) continue;
      if (meta.name === "read") {
        if (message.images?.length) continue;
        const key = meta.readKey ?? meta.path;
        latestReads.set(key, {
          id: message.toolCallId,
          path: meta.path,
          seen,
          chars: (message.content ?? "").length,
        });
      } else if (meta.name === "write" || meta.name === "edit") {
        lastMutations.set(meta.path, seen);
      }
    }
    const pinned = new Set<string>();
    let pinnedChars = 0;
    const candidates = [...latestReads.values()].sort(
      (a, b) => b.seen - a.seen,
    );
    for (const candidate of candidates) {
      if (anchor - candidate.seen + 1 <= PROVIDER_FULL_RESULTS) continue;
      if ((lastMutations.get(candidate.path) ?? 0) > candidate.seen) continue;
      if (pinned.size >= PROVIDER_PINNED_READS) break;
      if (pinnedChars + candidate.chars > PROVIDER_PINNED_READ_CHARS) continue;
      pinned.add(candidate.id);
      pinnedChars += candidate.chars;
    }
    return pinned;
  }

  /**
   * Replace tool results beyond the recent window with a truncated head for
   * the provider-bound message list only. Session messages are never mutated.
   * The band boundary is quantized: the policy is applied as if the history
   * ended at the last multiple of the elision quantum, and everything after it
   * is sent verbatim. Between quanta the provider-bound prefix is therefore
   * byte-identical, so the provider's prompt cache survives; each crossing
   * re-bills the prefix once instead of every step.
   */
  private elideOlderToolResults(history: Message[]): Message[] {
    let toolCount = 0;
    for (const message of history) {
      if (message.role === "tool") toolCount++;
    }
    if (toolCount <= PROVIDER_TOOL_RESULT_WINDOW) return history;
    const anchor = Math.max(
      PROVIDER_TOOL_RESULT_WINDOW,
      Math.floor(toolCount / PROVIDER_ELISION_QUANTUM) *
        PROVIDER_ELISION_QUANTUM,
    );
    const pinnedReads = this.pinnedReadResults(history, anchor);
    const elidedCalls = new Set<string>();
    let seen = 0;
    const trimmed = history.map((message) => {
      if (message.role !== "tool") return message;
      seen++;
      if (seen > anchor) return message;
      // 1 = newest result at the anchor; position in the retained bands.
      const age = anchor - seen + 1;
      if (age <= PROVIDER_FULL_RESULTS) return message;
      if (pinnedReads.has(message.toolCallId)) return message;
      elidedCalls.add(message.toolCallId);
      const head =
        age <= PROVIDER_TOOL_RESULT_WINDOW
          ? PROVIDER_RESULT_HEAD_CHARS
          : PROVIDER_OLD_RESULT_HEAD_CHARS;
      let content = keepHead(message.content ?? "", head);
      // Image attachments are re-sent as base64 on every request, so they
      // follow the same age policy as text: only the newest results keep
      // them. The model has already reasoned about older ones in its replies.
      if (message.images?.length) {
        content += `\n[${message.images.length} image attachment(s) omitted from provider context]`;
      } else if (content === message.content) {
        return message;
      }
      return {
        role: "tool",
        toolCallId: message.toolCallId,
        name: message.name,
        content,
        isError: message.isError,
      } satisfies Message;
    });
    if (elidedCalls.size === 0) return trimmed;
    return trimmed.map((message) => {
      if (message.role !== "assistant" || !message.toolCalls?.length) {
        return message;
      }
      let changed = false;
      const toolCalls = message.toolCalls.map((call) => {
        if (!elidedCalls.has(call.id)) return call;
        const elided = elideBulkArguments(call);
        if (elided !== call) changed = true;
        return elided;
      });
      return changed ? { ...message, toolCalls } : message;
    });
  }

  async build(
    workspace: string,
    history: Message[],
    signal?: AbortSignal,
  ): Promise<Message[]> {
    this.compactedThisBuild = false;
    this.lastCompactionSummary = null;
    this.lastCompactionCheckpoint = null;
    this.lastCompactionFailure = null;
    this.pendingContinuation = null;
    this.summaryPrefix = null;
    const previousRequestAt = this.lastRequestAt;
    const afterModelSwitch = this.modelSwitched;
    this.lastRequestAt = Date.now();
    this.modelSwitched = false;
    const activeStrategy = resolveCompactionPolicy(
      { global: this.opts.compactionStrategy ?? "auto" },
      this.opts.model,
      typeof (this.opts.provider as any).compact === "function",
    );
    // Freshness checks run async and in parallel: the build already awaits,
    // and a sync sweep would stall the event loop (and renderer) every turn.
    const [instructions, skillIndex] = await Promise.all([
      this.instructionState
        ? Promise.resolve(renderedInstructionTexts(this.instructionState))
        : this.getInstructionTextsAsync(workspace),
      this.skillIndexAsync(workspace),
    ]);
    const base = this.promptSuffix
      ? `${this.opts.systemPrompt}\n\n${this.promptSuffix}`
      : this.opts.systemPrompt;
    const systemPrompt = base;
    const skillMessages: Message[] = skillIndex
      ? [this.cachedSystemMessage(skillIndex)]
      : [];

    this.buildCount++;
    const periodic =
      this.compactEveryNTurns > 0 &&
      this.buildCount % this.compactEveryNTurns === 0;

    // Restore persisted session memory by injecting it and trimming the
    // replayed tail, so resumed long sessions stay compact.
    let workingHistory = history;
    let memoryCoversAllHistory = false;
    if (this.sessionMemory) {
      const start = Math.min(this.sessionMemoryCount, history.length);
      this.sessionMemoryCount = start;
      if (this.checkpoint && this.checkpoint.coveredCount > start) {
        this.checkpoint = { ...this.checkpoint, coveredCount: start };
      }
      workingHistory = history.slice(start);
      if (workingHistory.length === 0) {
        // Nothing un-covered remains. Keep the last messages visible for
        // continuity, but never compact them again: that would advance
        // coveredCount past history.length and summarize messages twice.
        memoryCoversAllHistory = true;
        workingHistory = history.slice(-Math.min(6, history.length));
      }
    }

    const visibleHistory = this.elideOlderToolResults(workingHistory);

    const statics = this.staticMessages();
    const instructionMessages: Message[] = instructions.map((content) =>
      this.cachedSystemMessage(content),
    );
    const memoryMessages: Message[] = this.sessionMemory
      ? [
          {
            role: "assistant",
            content: [
              {
                type: "text",
                text:
                  this.checkpoint?.strategy === "native" &&
                  this.checkpoint.native
                    ? `${PROVIDER_CHECKPOINT_PREFIX}: ${this.checkpoint.native.payload}`
                    : `${CONTEXT_SUMMARY_PREFIX} from previous compaction:\n${this.sessionMemory}`,
              },
            ],
          },
        ]
      : [];
    const cached = this.opts.cacheMode !== "off";
    const messages: Message[] = [this.cachedSystemMessage(systemPrompt)];
    const categories: AttributionCategory[] = ["systemPrompt"];
    // Loop instead of spread: very long histories would exceed V8's
    // max-arguments limit in messages.push(...workingHistory).
    if (cached) {
      // Prefix-cache layout. A provider caches the longest leading run of
      // identical messages, and every step appends one tool result to history.
      // So only content that is stable for the whole session belongs before
      // history: project instructions and the skill index change when a file
      // is edited, while the goal/file list change every step and cost
      // one small uncached tail instead of invalidating the whole prefix.
      for (const m of instructionMessages) {
        messages.push(m);
        categories.push("projectInstructions");
      }
      for (const m of skillMessages) {
        messages.push(m);
        categories.push("staticMessages");
      }
      for (const m of memoryMessages) {
        messages.push(m);
        categories.push("sessionMemory");
      }
      for (const m of visibleHistory) {
        messages.push(m);
        categories.push("history");
      }
      for (const m of statics) {
        messages.push(m);
        categories.push("staticMessages");
      }
    } else {
      for (const m of statics) {
        messages.push(m);
        categories.push("staticMessages");
      }
      for (const m of instructionMessages) {
        messages.push(m);
        categories.push("projectInstructions");
      }
      for (const m of skillMessages) {
        messages.push(m);
        categories.push("staticMessages");
      }
      for (const m of memoryMessages) {
        messages.push(m);
        categories.push("sessionMemory");
      }
      for (const m of visibleHistory) {
        messages.push(m);
        categories.push("history");
      }
    }
    // Cached-prefix boundary: everything a provider can reuse verbatim while
    // history only grows at its tail.
    const prefixEnd = cached
      ? 1 +
        instructionMessages.length +
        skillMessages.length +
        memoryMessages.length +
        workingHistory.length
      : 0;
    const historyStart = cached
      ? 1 +
        instructionMessages.length +
        skillMessages.length +
        memoryMessages.length
      : 1 +
        statics.length +
        instructionMessages.length +
        skillMessages.length +
        memoryMessages.length;
    // The compaction request reuses exactly what a normal request would send,
    // so the provider serves its prompt from cache. Copy: compaction paths
    // splice `messages` in place below.
    this.summaryPrefix = messages.slice();
    const total =
      messages.reduce((s, m) => s + estimateMessageTokens(m), 0) +
      this.toolTokenOverhead;
    this.buildTokenTotal = total;
    const threshold = this.threshold();
    const currentBudget = this.budget();
    if (
      this.opts.background &&
      activeStrategy === "summary" &&
      this.backgroundFailures < 2 &&
      !memoryCoversAllHistory &&
      total < currentBudget &&
      !this.precomputed &&
      !this.backgroundTask &&
      !this.forceCompact &&
      !periodic &&
      !afterModelSwitch &&
      this.cacheLikelyWarm(previousRequestAt)
    ) {
      const lead = Math.min(
        60_000,
        Math.max(1, Math.floor((threshold - this.cycleStartTokens) / 2)),
      );
      if (total >= threshold - lead && workingHistory.length > 1) {
        const anchorSplit = withOlder(
          splitRecentTail(
            workingHistory,
            this.opts.keepTokens ?? 15000,
            Math.floor(currentBudget * 0.4),
          ),
        );
        if (anchorSplit.older.length > 0) {
          const anchorIndex = anchorSplit.older.length;
          const anchorLast = anchorSplit.older[anchorIndex - 1];
          const anchorCount = this.sessionMemoryCount + anchorIndex;
          const coveredTokens = anchorSplit.older.reduce(
            (sum, message) => sum + estimateMessageTokens(message),
            0,
          );
          const tailLimit = Math.floor(currentBudget * 0.4);
          const model = this.opts.compactionModel || this.opts.model;
          if (!this.backgroundAbort || this.backgroundAbort.signal.aborted) {
            this.backgroundAbort = new AbortController();
          }
          const backgroundController = this.backgroundAbort;
          const backgroundSignal = signal
            ? AbortSignal.any([backgroundController.signal, signal])
            : backgroundController.signal;
          this.backgroundTask = this.summarize(
            anchorSplit.older,
            undefined,
            true,
            backgroundSignal,
          )
            .then((result) => {
              if (result) {
                this.precomputed = {
                  anchorIndex,
                  anchorCount,
                  tailLimit,
                  model,
                  summary: result.summary,
                  coveredTokens,
                  anchorLast,
                };
              }
            })
            .catch(() => {
              if (!backgroundSignal.aborted) {
                this.backgroundFailures += 1;
              }
            })
            .finally(() => {
              this.backgroundTask = null;
            });
        }
      }
    }
    // Crossing the compaction trigger only schedules ahead; inline
    // summarization is reserved for the hard limit, forced compaction,
    // periodic compaction, and provider-overflow retry.
    const pressureFromEstimate = total >= currentBudget;
    const pressureFromUsage =
      this.lastReportedUsage !== undefined &&
      this.lastReportedUsage >= currentBudget;
    const atHardLimit =
      (pressureFromEstimate || pressureFromUsage) && workingHistory.length > 1;

    const wasForceCompact = this.forceCompact;
    if (
      memoryCoversAllHistory ||
      (!wasForceCompact && !periodic && !atHardLimit)
    ) {
      this.forceCompact = false;
      this.lastBuildTokens = this.finishBuild(messages, total);
      this.rememberLayout(messages, categories, prefixEnd, false);
      return messages;
    }
    this.forceCompact = false;

    // Keep the newest messages that fit the keep budget, bounded by 40% of the
    // usable window, and start the tail on a user message.
    const budget = this.budget();
    const split = withOlder(
      splitRecentTail(
        workingHistory,
        this.opts.keepTokens ?? 15000,
        Math.floor(budget * 0.4),
      ),
    );
    let recent = split.recent;
    const older = split.older;
    if (older.length === 0) {
      this.forceCompact = false;
      this.lastBuildTokens = this.finishBuild(messages, total);
      this.rememberLayout(messages, categories, prefixEnd, false);
      return messages;
    }

    // Skip re-paying a failed compaction until totals grow ~10%; trim to the
    // recent tail like the failure path.
    if (
      !wasForceCompact &&
      this.lastCompactionFailureTokens !== null &&
      total < this.lastCompactionFailureTokens * 1.1
    ) {
      messages.splice(
        historyStart,
        workingHistory.length,
        ...this.elideOlderToolResults(split.recent),
      );
      categories.splice(
        historyStart,
        workingHistory.length,
        ...split.recent.map(() => "history" as any),
      );
      const trimmedTotal =
        messages.reduce((s, m) => s + estimateMessageTokens(m), 0) +
        this.toolTokenOverhead;
      this.forceCompact = false;
      this.lastBuildTokens = trimmedTotal;
      this.rememberLayout(
        messages,
        categories,
        cached ? historyStart + split.recent.length : 0,
        false,
      );
      return messages;
    }

    const strategy = activeStrategy;
    let checkpoint: MemoryCheckpoint | null = null;
    let summary = "";
    let coveredCount = 0;
    if (strategy === "native") {
      checkpoint = await this.compactNative(
        history,
        this.opts.keepTokens ?? 15000,
        signal,
      );
      if (!checkpoint) {
        // Keep the recent tail instead of the full history so a failed
        // compaction does not leave an oversized request for the model.
        const keepTokens = this.opts.keepTokens ?? 15000;
        const split = withOlder(
          splitRecentTail(
            workingHistory,
            keepTokens,
            Math.floor(this.budget() * 0.4),
          ),
        );
        messages.splice(
          historyStart,
          workingHistory.length,
          ...this.elideOlderToolResults(split.recent),
        );
        categories.splice(
          historyStart,
          workingHistory.length,
          ...split.recent.map(() => "history" as any),
        );
        const trimmedTotal =
          messages.reduce((s, m) => s + estimateMessageTokens(m), 0) +
          this.toolTokenOverhead;
        this.forceCompact = false;
        this.lastBuildTokens = trimmedTotal;
        this.rememberLayout(
          messages,
          categories,
          cached ? historyStart + split.recent.length : 0,
          false,
        );
        return messages;
      }
      summary = checkpoint.summary;
      coveredCount = checkpoint.coveredCount;
      recent = workingHistory.slice(-Math.max(1, checkpoint.keptCount));
    } else {
      const held = this.precomputed;
      this.precomputed = null;
      const model = this.opts.compactionModel || this.opts.model;
      const heldTail = held ? workingHistory.slice(held.anchorIndex) : [];
      const heldTailTokens = heldTail.reduce(
        (sum, message) => sum + estimateMessageTokens(message),
        0,
      );
      const canUseHeld =
        held !== null &&
        held.model === model &&
        workingHistory[held.anchorIndex - 1] === held.anchorLast &&
        heldTailTokens <= held.tailLimit;
      let result: {
        summary: string;
        usage?: { input?: number; output?: number };
      } | null;
      let coveredTokens: number;
      if (canUseHeld && held) {
        result = { summary: held.summary };
        coveredCount = held.anchorCount;
        coveredTokens = held.coveredTokens;
      } else {
        result = await this.summarize(older, undefined, false, signal);
        if (!result) {
          // Validation failure leaves prior session memory intact, but trim
          // the older tail so the failed compaction cannot strand an
          // oversized request.
          messages.splice(
            historyStart,
            workingHistory.length,
            ...this.elideOlderToolResults(split.recent),
          );
          categories.splice(
            historyStart,
            workingHistory.length,
            ...split.recent.map(() => "history" as any),
          );
          const trimmedTotal =
            messages.reduce((s, m) => s + estimateMessageTokens(m), 0) +
            this.toolTokenOverhead;
          this.forceCompact = false;
          this.lastBuildTokens = trimmedTotal;
          this.rememberLayout(
            messages,
            categories,
            cached ? historyStart + split.recent.length : 0,
            false,
          );
          return messages;
        }
        coveredCount = this.sessionMemoryCount + older.length;
        coveredTokens = older.reduce(
          (sum, message) => sum + estimateMessageTokens(message),
          0,
        );
      }
      summary = result.summary;
      checkpoint = {
        schemaVersion: CHECKPOINT_SCHEMA_VERSION,
        summary,
        coveredCount,
        coveredTokens,
        keptCount: split.keptCount,
        model: this.opts.compactionModel || this.opts.model,
        strategy: "summary",
        ...(result.usage ? { usage: result.usage } : {}),
      };
    }
    this.lastCompactionSummary = summary;
    this.lastCompactionCheckpoint = checkpoint;
    this.sessionMemory = summary;
    this.sessionMemoryCount = coveredCount;
    this.checkpoint = checkpoint;
    this.lastCompactionCoveredCount = coveredCount;
    this.lastCompactionFailureTokens = null;
    this.compactedThisBuild = true;
    this.lastReportedUsage = undefined;
    this.cycleStartTokens = total;
    this.backgroundFailures = 0;

    const continuation = this.getContinuation();
    this.pendingContinuation = continuation;
    const checkpointText =
      checkpoint.strategy === "native"
        ? `${PROVIDER_CHECKPOINT_PREFIX}: ${checkpoint.native?.payload ?? ""}`
        : `${CONTEXT_SUMMARY_PREFIX}: ${summary}`;
    const compactedMemory: Message[] = [
      {
        role: "assistant",
        content: [{ type: "text", text: checkpointText }],
      },
      ...(continuation
        ? [{ role: "system" as const, content: continuation }]
        : []),
    ];
    const compactedStatics: Message[] = statics;
    const compactedInstructions: Message[] = instructionMessages;
    const compactedSkills: Message[] = skillMessages;
    const compacted: Message[] = [this.cachedSystemMessage(systemPrompt)];
    const compactedCategories: AttributionCategory[] = ["systemPrompt"];
    const visibleRecent = this.elideOlderToolResults(recent);
    if (cached) {
      for (const m of compactedInstructions) {
        compacted.push(m);
        compactedCategories.push("projectInstructions");
      }
      for (const m of compactedSkills) {
        compacted.push(m);
        compactedCategories.push("staticMessages");
      }
      for (const m of compactedMemory) {
        compacted.push(m);
        compactedCategories.push("sessionMemory");
      }
      for (const m of visibleRecent) {
        compacted.push(m);
        compactedCategories.push("history");
      }
      for (const m of compactedStatics) {
        compacted.push(m);
        compactedCategories.push("staticMessages");
      }
    } else {
      for (const m of compactedStatics) {
        compacted.push(m);
        compactedCategories.push("staticMessages");
      }
      for (const m of compactedInstructions) {
        compacted.push(m);
        compactedCategories.push("projectInstructions");
      }
      for (const m of compactedSkills) {
        compacted.push(m);
        compactedCategories.push("staticMessages");
      }
      for (const m of compactedMemory) {
        compacted.push(m);
        compactedCategories.push("sessionMemory");
      }
      for (const m of visibleRecent) {
        compacted.push(m);
        compactedCategories.push("history");
      }
    }
    // Final value only; the intermediate assign was dead work.
    this.lastBuildTokens =
      compacted.reduce((s, m) => s + estimateMessageTokens(m), 0) +
      this.toolTokenOverhead;
    this.rememberLayout(
      compacted,
      compactedCategories,
      cached
        ? 1 +
            compactedInstructions.length +
            compactedSkills.length +
            compactedMemory.length +
            recent.length
        : 0,
      true,
    );
    return compacted;
  }
}
