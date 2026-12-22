import { createHash } from "node:crypto";
import {
  DEFAULT_CACHE_TTL_MS,
  parseCacheTtlMs,
  resolveCacheTtlMs,
} from "../providers/cache.js";
import type { ProviderAdapter } from "../providers/types.js";
import type {
  CacheMarkerFormat,
  Message,
  ModelVariant,
  TokenUsage,
  ToolDefinition,
} from "../types.js";
import {
  CONTEXT_SUMMARY_PREFIX,
  PROVIDER_CHECKPOINT_PREFIX,
} from "./checkpoint.js";
import { estimateMessageTokens } from "./budget.js";

export type CacheMissReason =
  | "first-request"
  | "model-switch"
  | "options-changed"
  | "tools-changed"
  | "system-changed"
  | "compaction"
  | "history-rewritten"
  | "idle-ttl"
  | "provider-eviction";

export interface CacheMiss {
  reason: CacheMissReason;
  detail?: string;
}

export interface CacheProfileSummary {
  markers?: CacheMarkerFormat;
  sessionHeader?: string;
  sessionKey?: string;
  ttl?: string;
  ttlMs?: number;
}

type CacheProfileProvider = Pick<
  ProviderAdapter,
  "cacheProfile" | "cacheTtlMs" | "cacheProfileFor"
>;

function effectiveCacheTtlMs(
  provider: CacheProfileProvider,
  model: string | undefined,
): number | undefined {
  if (model !== undefined && provider.cacheProfileFor) {
    return parseCacheTtlMs(provider.cacheProfileFor(model)?.ttl);
  }
  return resolveCacheTtlMs(provider);
}

export function summarizeCacheProfile(
  provider: CacheProfileProvider,
  sessionId?: string,
  model?: string,
): CacheProfileSummary {
  const profile =
    (model !== undefined ? provider.cacheProfileFor?.(model) : undefined) ??
    provider.cacheProfile;
  const ttlMs = effectiveCacheTtlMs(provider, model);
  const sessionSent =
    typeof sessionId === "string" && sessionId.trim().length > 0;
  return {
    ...(profile?.markers !== undefined ? { markers: profile.markers } : {}),
    ...(sessionSent && profile?.sessionHeader
      ? { sessionHeader: profile.sessionHeader }
      : {}),
    ...(sessionSent && profile?.sessionKey
      ? { sessionKey: profile.sessionKey }
      : {}),
    ...(profile?.ttl ? { ttl: profile.ttl } : {}),
    ...(ttlMs !== undefined ? { ttlMs } : {}),
  };
}

export interface CacheFingerprintInput {
  sessionKey?: string;
  provider: CacheProfileProvider;
  model: string;
  options?: Record<string, unknown>;
  variant?: ModelVariant;
  tools?: ToolDefinition[];
  /** Detail to attribute a tools-changed miss to, overriding the changed names. */
  toolChangeDetail?: string;
  messages: Message[];
  usage?: TokenUsage;
  /** Timestamp when the request started, before the provider response. */
  startedAt?: number;
}

interface ToolStamp {
  name: string;
  hash: string;
}

interface CacheState {
  at: number;
  model: string;
  options: Record<string, string>;
  variantHash: string;
  tools: ToolStamp[];
  leadingSystem: string[];
  conversation: string[];
  conversationSummaries: boolean[];
  prefixTokens: number;
}

const MAX_TRACKED_SESSIONS = 256;
const CACHE_DROP_THRESHOLD = 1024;
const MAX_DETAIL_NAMES = 5;
const COMPACTION_PREFIXES = [
  CONTEXT_SUMMARY_PREFIX,
  PROVIDER_CHECKPOINT_PREFIX,
];

function serializeValue(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "undefined";
  } catch {
    return "[unserializable]";
  }
}

function hashValue(value: unknown): string {
  return createHash("sha256").update(serializeValue(value)).digest("hex");
}

/**
 * Splits provider-bound messages into the leading system run and the
 * conversation up to the last non-system message. Trailing system messages
 * are volatile tail state and intentionally excluded from the cached prefix.
 */
function splitCachedPrefix(messages: Message[]): {
  leadingSystem: Message[];
  conversation: Message[];
} {
  let leadingEnd = 0;
  while (
    leadingEnd < messages.length &&
    messages[leadingEnd].role === "system"
  ) {
    leadingEnd++;
  }
  let lastNonSystem = -1;
  for (let i = messages.length - 1; i >= leadingEnd; i--) {
    if (messages[i].role !== "system") {
      lastNonSystem = i;
      break;
    }
  }
  return {
    leadingSystem: messages.slice(0, leadingEnd),
    conversation:
      lastNonSystem >= leadingEnd
        ? messages.slice(leadingEnd, lastNonSystem + 1)
        : [],
  };
}

function messageText(message: Message): string {
  if (message.role === "system" || message.role === "tool") {
    return message.content;
  }
  return (
    message.content
      ?.map((part) => (part.type === "text" ? part.text : ""))
      .join("") ?? ""
  );
}

function isCompactionSummary(message: Message): boolean {
  if (message.role !== "assistant") return false;
  const text = messageText(message).trimStart();
  return COMPACTION_PREFIXES.some((marker) => text.startsWith(marker));
}

function firstDiffIndex(
  previous: readonly string[],
  current: readonly string[],
): number {
  const length = Math.min(previous.length, current.length);
  for (let i = 0; i < length; i++) {
    if (previous[i] !== current[i]) return i;
  }
  return length;
}

function isPrefix(
  previous: readonly string[],
  current: readonly string[],
): boolean {
  if (previous.length > current.length) return false;
  return previous.every((hash, index) => current[index] === hash);
}

function arraysEqual(
  previous: readonly string[],
  current: readonly string[],
): boolean {
  return (
    previous.length === current.length &&
    firstDiffIndex(previous, current) === previous.length
  );
}

function optionHashes(
  options: Record<string, unknown> | undefined,
): Record<string, string> {
  const hashes: Record<string, string> = {};
  for (const key of Object.keys(options ?? {}).sort()) {
    hashes[key] = hashValue(options?.[key]);
  }
  return hashes;
}

function changedOptions(
  previous: Record<string, string>,
  current: Record<string, string>,
): string[] {
  const keys = new Set([...Object.keys(previous), ...Object.keys(current)]);
  return [...keys].filter((key) => previous[key] !== current[key]).sort();
}

function toolsEqual(
  previous: readonly ToolStamp[],
  current: readonly ToolStamp[],
): boolean {
  return (
    previous.length === current.length &&
    previous.every(
      (tool, index) =>
        tool.name === current[index].name && tool.hash === current[index].hash,
    )
  );
}

function changedTools(
  previous: readonly ToolStamp[],
  current: readonly ToolStamp[],
): string[] {
  const previousByName = new Map(
    previous.map((tool) => [tool.name, tool.hash]),
  );
  const currentByName = new Map(current.map((tool) => [tool.name, tool.hash]));
  const added = current
    .filter((tool) => !previousByName.has(tool.name))
    .map((tool) => `+${tool.name}`);
  const removed = previous
    .filter((tool) => !currentByName.has(tool.name))
    .map((tool) => `-${tool.name}`);
  const changed = current
    .filter((tool) => {
      const hash = previousByName.get(tool.name);
      return hash !== undefined && hash !== tool.hash;
    })
    .map((tool) => `~${tool.name}`);
  const names = [...added, ...removed, ...changed];
  if (names.length === 0) {
    for (const [index, tool] of current.entries()) {
      if (previous[index]?.name !== tool.name) names.push(`~${tool.name}`);
    }
  }
  return names.slice(0, MAX_DETAIL_NAMES);
}

function reusableTokens(
  input: CacheFingerprintInput,
  prefix: { leadingSystem: Message[]; conversation: Message[] },
): number {
  let tokens = 0;
  for (const tool of input.tools ?? []) tokens += estimateMessageTokens(tool);
  for (const message of prefix.leadingSystem) {
    tokens += estimateMessageTokens(message);
  }
  for (const message of prefix.conversation) {
    tokens += estimateMessageTokens(message);
  }
  return tokens;
}

function buildState(
  input: CacheFingerprintInput,
  prefix: { leadingSystem: Message[]; conversation: Message[] },
  at: number,
): CacheState {
  return {
    at,
    model: input.model,
    options: optionHashes(input.options),
    variantHash: hashValue(input.variant),
    tools: (input.tools ?? []).map((tool) => ({
      name: tool.name,
      hash: hashValue(tool),
    })),
    leadingSystem: prefix.leadingSystem.map((message) => hashValue(message)),
    conversation: prefix.conversation.map((message) => hashValue(message)),
    conversationSummaries: prefix.conversation.map(isCompactionSummary),
    prefixTokens: reusableTokens(input, prefix),
  };
}

/** Per-runtime cache-prefix history, bounded to the most recent sessions. */
export class CacheFingerprintTracker {
  private readonly states = new Map<string, CacheState>();

  reset(): void {
    this.states.clear();
  }

  attribute(input: CacheFingerprintInput): CacheMiss | undefined {
    const key = input.sessionKey || "(anonymous)";
    const previous = this.states.get(key);
    const at = input.startedAt ?? Date.now();
    const prefix = splitCachedPrefix(input.messages);
    const current = buildState(input, prefix, at);
    this.remember(key, current);

    if (!previous) return { reason: "first-request" };

    if (previous.model !== current.model) {
      return {
        reason: "model-switch",
        detail: `${previous.model} -> ${current.model}`,
      };
    }

    const changedOptionNames = changedOptions(
      previous.options,
      current.options,
    );
    if (previous.variantHash !== current.variantHash) {
      changedOptionNames.push("variant");
    }
    if (changedOptionNames.length > 0) {
      return {
        reason: "options-changed",
        detail: changedOptionNames.sort().join(", "),
      };
    }

    if (!toolsEqual(previous.tools, current.tools)) {
      return {
        reason: "tools-changed",
        detail:
          input.toolChangeDetail ??
          changedTools(previous.tools, current.tools).join(" "),
      };
    }

    if (!arraysEqual(previous.leadingSystem, current.leadingSystem)) {
      const index = firstDiffIndex(
        previous.leadingSystem,
        current.leadingSystem,
      );
      return {
        reason: "system-changed",
        detail: `leading system[${index}]`,
      };
    }

    if (!isPrefix(previous.conversation, current.conversation)) {
      const index = firstDiffIndex(previous.conversation, current.conversation);
      if (current.conversationSummaries[index] === true) {
        return { reason: "compaction", detail: "compaction summary present" };
      }
      return {
        reason: "history-rewritten",
        detail: `conversation[${index}]`,
      };
    }

    if (input.usage?.cacheRead !== undefined && previous.prefixTokens > 0) {
      const drop = previous.prefixTokens - input.usage.cacheRead;
      if (drop > CACHE_DROP_THRESHOLD) {
        const elapsed = at - previous.at;
        const ttlMs =
          effectiveCacheTtlMs(input.provider, input.model) ??
          DEFAULT_CACHE_TTL_MS;
        if (elapsed > ttlMs) {
          return {
            reason: "idle-ttl",
            detail: `idle ${elapsed}ms > ttl ${ttlMs}ms`,
          };
        }
        return {
          reason: "provider-eviction",
          detail: `cacheRead ${input.usage.cacheRead} of ${previous.prefixTokens} reusable tokens`,
        };
      }
    }

    return undefined;
  }

  private remember(key: string, state: CacheState): void {
    this.states.delete(key);
    this.states.set(key, state);
    while (this.states.size > MAX_TRACKED_SESSIONS) {
      const oldest = this.states.keys().next().value;
      if (oldest === undefined) break;
      this.states.delete(oldest);
    }
  }
}
