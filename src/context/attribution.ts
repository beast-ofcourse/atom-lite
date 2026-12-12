import { createHash, type Hash } from "node:crypto";
import type { Message } from "../types.js";
import { estimateMessageTokens } from "./budget.js";

export type AttributionCategory =
  | "systemPrompt"
  | "staticMessages"
  | "projectInstructions"
  | "sessionMemory"
  | "history";

export interface MessageAttribution {
  systemPrompt: number;
  staticMessages: number;
  projectInstructions: number;
  sessionMemory: number;
  history: number;
  toolDefinitions: number;
}

export interface PrefixInfo {
  bytes: number;
  hash: string;
  changed: boolean;
}

export interface MessageLayout {
  categories: AttributionCategory[];
  prefixEnd: number;
  toolTokenOverhead: number;
  compacted: boolean;
}

interface MessageShape {
  message: Message;
  role: unknown;
  content: unknown;
  contentLength: number;
}

interface CachedPrefix {
  bytes: number;
  hash: string;
  texts: string[];
  refs: Message[];
  hashState: Hash;
}

interface RememberedLayout {
  layout: MessageLayout;
  shapes: MessageShape[];
  prefix?: CachedPrefix;
  totals?: MessageAttribution;
}

interface PrefixPiece {
  text: string | undefined;
  bytes: number;
}

const layouts = new WeakMap<Message[], RememberedLayout>();
const pieces = new WeakMap<object, PrefixPiece>();
const previousPrefixes = new Map<string, CachedPrefix>();
const MAX_TRACKED_PREFIXES = 256;

export function rememberMessageLayout(
  messages: Message[],
  layout: MessageLayout,
): void {
  layouts.set(messages, {
    layout,
    shapes: messages.map((message) => {
      const content: unknown = (message as { content?: unknown }).content;
      return {
        message,
        role: message.role,
        content,
        contentLength: Array.isArray(content) ? content.length : -1,
      };
    }),
  });
}

function emptyAttribution(toolOverhead: number): MessageAttribution {
  return {
    systemPrompt: 0,
    staticMessages: 0,
    projectInstructions: 0,
    sessionMemory: 0,
    history: 0,
    toolDefinitions: toolOverhead,
  };
}

function classifyByContent(
  messages: Message[],
  toolOverhead: number,
): { attribution: MessageAttribution; categories: AttributionCategory[] } {
  const result = emptyAttribution(toolOverhead);
  const categories: AttributionCategory[] = [];
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    const tokens = estimateMessageTokens(message);
    const text = Array.isArray(message.content)
      ? message.content.find((p) => p.type === "text")?.text
      : undefined;
    let category: AttributionCategory = "history";
    if (i === 0 && message.role === "system") category = "systemPrompt";
    else if (
      message.role === "assistant" &&
      typeof text === "string" &&
      text.startsWith("Context summary")
    )
      category = "sessionMemory";
    categories.push(category);
    result[category] += tokens;
  }
  return { attribution: result, categories };
}

function pieceFor(message: Message): PrefixPiece {
  let piece = pieces.get(message);
  if (piece) return piece;
  const text = JSON.stringify(message);
  const serialized = text ?? "";
  piece = { text, bytes: Buffer.byteLength(serialized, "utf8") };
  pieces.set(message, piece);
  return piece;
}

function computePrefix(
  messages: Message[],
  prefixEnd: number,
  previous: CachedPrefix | undefined,
): CachedPrefix {
  let hash = createHash("sha256");
  let bytes = 0;
  let texts: string[] = [];
  let start = 0;
  if (
    previous &&
    previous.refs.length <= prefixEnd &&
    previous.refs.every((ref, i) => ref === messages[i])
  ) {
    hash = previous.hashState.copy();
    bytes = previous.bytes;
    texts = previous.texts.slice();
    start = previous.refs.length;
  }
  for (let i = start; i < prefixEnd; i++) {
    const piece = pieceFor(messages[i]);
    if (i > 0) {
      hash.update("\n");
      bytes += 1;
    }
    hash.update(piece.text ?? "");
    bytes += piece.bytes;
    texts.push(piece.text ?? "");
  }
  const hashState = hash.copy();
  return {
    bytes,
    hash: hash.digest("hex"),
    texts,
    refs: messages.slice(0, prefixEnd),
    hashState,
  };
}

function measurePrefix(
  messages: Message[],
  remembered: RememberedLayout,
  prefixEnd: number,
  sessionId: string,
): PrefixInfo | undefined {
  const end = Math.min(prefixEnd, messages.length);
  if (end <= 0) return undefined;
  const key = sessionId || "(anonymous)";
  const previous = previousPrefixes.get(key);
  let cached = remembered.prefix;
  if (!cached || cached.refs.length !== end) {
    cached = computePrefix(messages, end, previous);
    remembered.prefix = cached;
  }
  // Compare per piece: a growing history appends to the prefix without
  // changing the bytes already cached, so growth is not prefix drift.
  const changed =
    previous !== undefined &&
    previous !== cached &&
    (cached.texts.length < previous.texts.length ||
      previous.texts.some((text, i) => text !== cached.texts[i]));
  previousPrefixes.set(key, cached);
  // A long-lived server sees far more sessions than it keeps in memory. Map
  // preserves insertion order, so evict the oldest entry once the cap is hit.
  if (previousPrefixes.size > MAX_TRACKED_PREFIXES) {
    const oldest = previousPrefixes.keys().next().value;
    if (oldest !== undefined) previousPrefixes.delete(oldest);
  }
  return { bytes: cached.bytes, hash: cached.hash, changed };
}

function matchesShapes(
  messages: Message[],
  remembered: RememberedLayout,
): boolean {
  if (remembered.shapes.length !== messages.length) return false;
  for (let i = 0; i < messages.length; i++) {
    const shape = remembered.shapes[i];
    const message = messages[i];
    if (message !== shape.message || message.role !== shape.role) return false;
    const content: unknown = (message as { content?: unknown }).content;
    if (content !== shape.content) return false;
    if (
      shape.contentLength >= 0 &&
      (!Array.isArray(content) || content.length !== shape.contentLength)
    )
      return false;
  }
  return true;
}

/**
 * Extension hooks may mutate the outgoing array in place, so the layout is
 * trusted only while every message still matches its captured shape.
 */
export function attributeMessages(
  messages: Message[],
  sessionId = "",
): {
  attribution: MessageAttribution;
  compacted: boolean;
  prefix?: PrefixInfo;
} {
  const remembered = layouts.get(messages);
  if (
    !remembered ||
    remembered.layout.categories.length !== messages.length ||
    !matchesShapes(messages, remembered)
  ) {
    const fallback = classifyByContent(
      messages,
      remembered?.layout.toolTokenOverhead ?? 0,
    );
    return {
      attribution: fallback.attribution,
      compacted: remembered?.layout.compacted ?? false,
    };
  }

  const layout = remembered.layout;
  if (!remembered.totals) {
    const totals = emptyAttribution(layout.toolTokenOverhead);
    for (let i = 0; i < messages.length; i++) {
      totals[layout.categories[i]] += estimateMessageTokens(messages[i]);
    }
    remembered.totals = totals;
  }
  const attribution = { ...remembered.totals };
  return {
    attribution,
    compacted: layout.compacted,
    prefix:
      layout.prefixEnd > 0
        ? measurePrefix(messages, remembered, layout.prefixEnd, sessionId)
        : undefined,
  };
}

export function attributeSummaryMessages(
  messages: Message[],
): MessageAttribution {
  return classifyByContent(messages, 0).attribution;
}
