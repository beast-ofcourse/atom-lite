import type { FinishReason } from "../types.js";

const LENGTH_REASONS = new Set(["length", "MAX_TOKENS", "max_tokens"]);

const ERROR_REASONS = new Set([
  "error",
  "content_filter",
  "SAFETY",
  "RECITATION",
  "BLOCKLIST",
  "PROHIBITED_CONTENT",
  "SPII",
  "OTHER",
]);

const STOP_REASONS = new Set(["stop", "STOP", "tool_calls", "function_call"]);

/** Map the finish reasons that change how a response must be presented. */
export function resolveFinishReason(
  reported: unknown,
  hasToolCalls: boolean,
): FinishReason {
  if (typeof reported === "string" && LENGTH_REASONS.has(reported)) {
    return "length";
  }
  if (reported === null || reported === undefined || reported === "") {
    return hasToolCalls ? "tool_calls" : "stop";
  }
  if (typeof reported !== "string") return "error";
  if (ERROR_REASONS.has(reported)) return "error";
  if (STOP_REASONS.has(reported)) {
    return hasToolCalls ? "tool_calls" : "stop";
  }
  return "error";
}
