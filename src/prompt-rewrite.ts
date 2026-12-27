import type { ProviderAdapter } from "./providers/types.js";
import { retryOneShot } from "./providers/retry.js";
import type { ModelRequest } from "./types.js";

export const PROMPT_REWRITE_SYSTEM_PROMPT = `You are an expert prompt engineer rewriting a user's draft prompt for a coding agent.

Rewrite the draft into a clean, concise, well-structured prompt that preserves the user's intent exactly. Do not add, remove, or change requirements, facts, constraints, scope, or assumptions. Do not answer or execute the prompt. Do not invent anything.

Rules:
- Preserve intent and all explicit constraints, requirements, and output-format instructions.
- Preserve verbatim: code, file paths, identifiers, commands, URLs, numbers, quoted strings, and any user-specified formatting.
- Improve structure only where it helps (goal, context, task, constraints, output format). Keep it concise; remove filler.
- If the draft is already well written, return it essentially unchanged.
- Reply in the user's language.
- Output only the rewritten prompt. No preamble, no explanation, no quotes, no code fence around the whole output.`;

export interface PromptRewriteOptions {
  signal?: AbortSignal;
}

function extractText(response: { message: { content?: unknown[] } }): string {
  const content = response.message.content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (
        part &&
        typeof part === "object" &&
        (part as { type?: string }).type === "text"
      ) {
        return (part as { text?: string }).text ?? "";
      }
      return "";
    })
    .join("");
}

function unwrapFence(text: string): string {
  const trimmed = text.trim();
  const fence = /^```[^\n]*\n([\s\S]*?)\n```$/;
  const match = trimmed.match(fence);
  if (match) return match[1].trim();
  return trimmed;
}

export async function rewritePrompt(
  draft: string,
  provider: ProviderAdapter,
  model: string,
  options: PromptRewriteOptions = {},
): Promise<string> {
  if (draft.trim().length === 0) return draft;
  const request: ModelRequest = {
    model,
    messages: [
      { role: "system", content: PROMPT_REWRITE_SYSTEM_PROMPT },
      {
        role: "user",
        content: [{ type: "text", text: draft }],
      },
    ],
    tools: [],
    signal: options.signal,
  };

  const response = await retryOneShot(() => provider.generate(request), {
    signal: options.signal,
  });
  const rewritten = unwrapFence(extractText(response));
  if (rewritten.length === 0) {
    throw new Error("prompt rewrite produced empty output");
  }
  return rewritten;
}
