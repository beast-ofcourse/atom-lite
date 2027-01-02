import { createHash, type Hash } from "node:crypto";
import type { Message } from "../types.js";
import { estimateMessageTokens } from "./budget.js";
import { CONTEXT_SUMMARY_PREFIX } from "./checkpoint.js";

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
  fingerprint: number;
}

interface CachedPrefix {
  bytes: number;
  hash: string;
  pieces: PrefixPiece[];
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
        fingerprint: fingerprintOf(message),
      };
    }),
  });
}

// Cheap per-message fingerprint: content-part types and text lengths plus
// tool-call shape. It catches length-changing in-place edits (the mutation a
// host hook can make on a shared message object) without re-serializing. A
// same-length text swap stays undetected, the same immutability assumption
// the token estimator's identity cache makes in budget.ts.
function fingerprintOf(message: Message): number {
  const view = message as unknown as {
    content?: unknown;
    toolCalls?: unknown;
    images?: unknown;
    thinking?: unknown;
    name?: unknown;
    toolCallId?: unknown;
  };
  let hash = 5381;
  const mix = (value: number): void => {
    hash = Math.imul(hash, 33) ^ value;
  };
  const mixText = (value: unknown): void => {
    if (typeof value !== "string") {
      mix(Array.isArray(value) ? value.length + 7 : -1);
      return;
    }
    mix(value.length + 1);
    for (let i = 0; i < value.length; i++) mix(value.charCodeAt(i));
  };
  // Payload text is fingerprinted by length only: walking every character
  // would cost as much as the serialization this cache exists to avoid.
  const mixLength = (value: unknown): void => {
    mix(
      typeof value === "string"
        ? value.length + 1
        : Array.isArray(value)
          ? value.length + 7
          : -1,
    );
  };
  const mixPart = (part: unknown): void => {
    if (typeof part !== "object" || part === null) {
      mix(typeof part === "string" ? part.length : -1);
      return;
    }
    const record = part as Record<string, unknown>;
    if (record.type === "text") mix(101);
    else if (record.type === "image") mix(102);
    else mixText(record.type);
    mixLength(record.text);
    mixLength(record.data);
    mixText(record.mime);
  };
  if (Array.isArray(view.content)) {
    mix(view.content.length);
    for (const part of view.content) mixPart(part);
  } else {
    mixLength(view.content);
  }
  if (Array.isArray(view.toolCalls)) {
    mix(view.toolCalls.length);
    for (const call of view.toolCalls) {
      const record =
        typeof call === "object" && call !== null
          ? (call as Record<string, unknown>)
          : {};
      mixText(record.name);
      mixText(record.id);
      const args = record.arguments;
      if (typeof args === "object" && args !== null) {
        for (const value of Object.values(args)) mixLength(value);
      } else {
        mixLength(args);
      }
    }
  }
  if (Array.isArray(view.images)) {
    mix(view.images.length);
    for (const image of view.images) mixPart(image);
  }
  mixLength(view.thinking);
  mixText(view.name);
  mixText(view.toolCallId);
  return hash;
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
      text.startsWith(CONTEXT_SUMMARY_PREFIX)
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
  let collected: PrefixPiece[] = [];
  let start = 0;
  if (
    previous &&
    previous.pieces.length <= prefixEnd &&
    previous.pieces.every((piece, i) => pieces.get(messages[i]) === piece)
  ) {
    hash = previous.hashState.copy();
    bytes = previous.bytes;
    collected = previous.pieces.slice();
    start = previous.pieces.length;
  }
  for (let i = start; i < prefixEnd; i++) {
    const piece = pieceFor(messages[i]);
    if (i > 0) {
      hash.update("\n");
      bytes += 1;
    }
    hash.update(piece.text ?? "");
    bytes += piece.bytes;
    collected.push(piece);
  }
  const hashState = hash.copy();
  return {
    bytes,
    hash: hash.digest("hex"),
    pieces: collected,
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
  if (!cached || cached.pieces.length !== end) {
    cached = computePrefix(messages, end, previous);
    remembered.prefix = cached;
  }
  // Compare per piece: a growing history appends to the prefix without
  // changing the bytes already cached, so growth is not prefix drift.
  const changed =
    previous !== undefined &&
    previous !== cached &&
    (cached.pieces.length < previous.pieces.length ||
      previous.pieces.some(
        (piece, i) => (piece.text ?? "") !== (cached.pieces[i]?.text ?? ""),
      ));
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
    if (fingerprintOf(message) !== shape.fingerprint) return false;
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

/**
 * Compute only token-count totals per attribution category without prefix
 * hashing (`measurePrefix`). Reuses cached layout totals and WeakMap token
 * estimates so it stays sub-millisecond on long histories.
 */
export function measureAttributionTotals(
  messages: Message[],
): MessageAttribution {
  const remembered = layouts.get(messages);
  if (
    !remembered ||
    remembered.layout.categories.length !== messages.length ||
    !matchesShapes(messages, remembered)
  ) {
    return classifyByContent(
      messages,
      remembered?.layout.toolTokenOverhead ?? 0,
    ).attribution;
  }
  if (!remembered.totals) {
    const totals = emptyAttribution(remembered.layout.toolTokenOverhead);
    for (let i = 0; i < messages.length; i++) {
      totals[remembered.layout.categories[i]] += estimateMessageTokens(
        messages[i],
      );
    }
    remembered.totals = totals;
  }
  return { ...remembered.totals };
}

export function attributeSummaryMessages(
  messages: Message[],
): MessageAttribution {
  return classifyByContent(messages, 0).attribution;
}
