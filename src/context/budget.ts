import type { JsonValue } from "../types.js";

// History messages are immutable once appended, so identity memoization is
// safe across repeated context builds and keeps cold estimates one-time.
const estimateCache = new WeakMap<object, number>();
const ESCAPE_PATTERN = /["\\\u0000-\u001f\ud800-\udfff]/g;
const LEGACY_ESTIMATE = new Error("estimate requires legacy serialization");

// Session-only fields: no adapter serializes them, and a reasoning block or a
// full-file diff routinely outweighs everything that reaches the provider, so
// counting them compacts far too early.
const NON_WIRE_KEYS = new Set(["thinking", "diff"]);

/** Drop fields that no provider adapter sends, so calls that reason about the wire see what it carries. */
export function stripNonWireFields<T extends object>(message: T): T {
  let present = false;
  for (const key of NON_WIRE_KEYS) {
    if (key in message) {
      present = true;
      break;
    }
  }
  if (!present) return message;
  const wire: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(message)) {
    if (!NON_WIRE_KEYS.has(key)) wire[key] = value;
  }
  return wire as T;
}

export function estimateMessageTokens(message: unknown): number {
  if (message !== null && typeof message === "object") {
    const cached = estimateCache.get(message as object);
    if (cached !== undefined) return cached;
    const computed = computeEstimate(message);
    estimateCache.set(message as object, computed);
    return computed;
  }
  return computeEstimate(message);
}

function computeEstimate(message: unknown): number {
  try {
    const length = serializedLength(message);
    return length === undefined ? 0 : Math.ceil(length / 4);
  } catch (error) {
    return error === LEGACY_ESTIMATE ? legacyEstimate(message) : 0;
  }
}

function legacyEstimate(message: unknown): number {
  try {
    return Math.ceil(JSON.stringify(stripImages(message)).length / 4);
  } catch {
    return 0;
  }
}

function serializedLength(value: unknown): number | undefined {
  if (value === null) return 4;
  switch (typeof value) {
    case "string":
      return escapedLength(value) + 2;
    case "number":
      return Number.isFinite(value) ? String(value).length : 4;
    case "boolean":
      return value ? 4 : 5;
    case "bigint":
      throw new TypeError("Do not know how to serialize a BigInt");
    case "object":
      break;
    default:
      return undefined;
  }
  if (Array.isArray(value)) {
    let length = 2;
    let kept = 0;
    for (let i = 0; i < value.length; i++) {
      if (!(i in value)) continue;
      const element: unknown = value[i];
      if (isImageElement(element)) continue;
      if (kept++ > 0) length += 1;
      length += serializedLength(element) ?? 4;
    }
    return length;
  }
  const keys = Object.keys(value);
  // Legacy strip assigned into a plain object, so __proto__ keys and own
  // toJSON methods had prototype/stringify effects a counting walk cannot
  // reproduce; those rare shapes take the legacy path exactly.
  if (
    keys.includes("__proto__") ||
    (keys.includes("toJSON") &&
      typeof (value as Record<string, unknown>).toJSON === "function")
  )
    throw LEGACY_ESTIMATE;
  let length = 2;
  let kept = 0;
  for (const key of keys) {
    if (key === "images" || NON_WIRE_KEYS.has(key)) continue;
    const entry: unknown = (value as Record<string, unknown>)[key];
    const entryLength = serializedLength(entry);
    if (entryLength === undefined) continue;
    if (kept++ > 0) length += 1;
    length += escapedLength(key) + 3 + entryLength;
  }
  return length;
}

function isImageElement(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.prototype.propertyIsEnumerable.call(value, "type") &&
    (value as { type?: unknown }).type === "image"
  );
}

function escapedLength(value: string): number {
  let extra = 0;
  ESCAPE_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ESCAPE_PATTERN.exec(value)) !== null) {
    const code = match[0].charCodeAt(0);
    if (code === 0x22 || code === 0x5c) {
      extra += 1;
    } else if (code < 0x20) {
      extra +=
        code === 0x08 ||
        code === 0x09 ||
        code === 0x0a ||
        code === 0x0c ||
        code === 0x0d
          ? 1
          : 5;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(match.index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) extra += 5;
    } else {
      const previous = value.charCodeAt(match.index - 1);
      if (!(previous >= 0xd800 && previous <= 0xdbff)) extra += 5;
    }
  }
  return value.length + extra;
}

function stripImages(value: unknown): JsonValue {
  if (Array.isArray(value)) {
    return value
      .map((v) => stripImages(v))
      .filter(
        (v) => !(v && typeof v === "object" && (v as any).type === "image"),
      );
  }
  if (value && typeof value === "object") {
    const out: Record<string, JsonValue> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === "images") continue;
      out[k] = stripImages(v);
    }
    return out;
  }
  return value as JsonValue;
}
