import { randomUUID } from "node:crypto";
import { retryOneShot } from "../providers/retry.js";
import type {
  Message,
  ModelRequest,
  ModelResponse,
  ModelStreamEvent,
  TokenUsage,
  ToolCall,
} from "../types.js";
import { attributeSummaryMessages } from "../context/attribution.js";
import { recordModelUsage, type UsageLedger } from "../usage/ledger.js";
import {
  contentPartsText,
  eventToMessage,
  type SessionEvent,
} from "./events.js";
import {
  entryText,
  isBranchSummaryEntry,
  isCustomMessageEntry,
  type AppendBranchSummaryInput,
} from "./tree.js";

export const BRANCH_SUMMARIZATION_SYSTEM_PROMPT = `You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`;

export const BRANCH_SUMMARY_PROMPT = `Create a structured summary of this conversation branch for context when returning later.

Use this EXACT format:

## Goal
[What was the user trying to accomplish in this branch?]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Work that was started but not finished]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [What should happen next to continue this work]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

export const BRANCH_SUMMARY_NO_CONTENT = "No content to summarize";

const NO_MODEL_ERROR = "No model available for summarization";

export interface BranchSummarySessionLike {
  readonly id?: string;
  getLeafId?(): string | null;
  collectBranchSummaryEntries(
    oldLeafId: string | null,
    newLeafId: string | null,
  ): { entries: SessionEvent[]; commonAncestorId: string | null };
}

export interface BranchSummaryProviderLike {
  readonly id: string;
  readonly model?: string;
  generate?(request: ModelRequest): Promise<ModelResponse>;
  stream?(request: ModelRequest): AsyncIterable<ModelStreamEvent>;
}

export interface BranchSummaryUsageContext {
  sessionId?: string;
  requestId?: string;
}

export interface GenerateBranchSummaryInput {
  /** Abandoned entries in chronological order. Takes precedence over `session`. */
  entries?: readonly SessionEvent[];
  /** Session to collect abandoned entries from via `collectBranchSummaryEntries`. */
  session?: BranchSummarySessionLike;
  /** Leaf being abandoned; defaults to the session leaf in session mode. */
  oldLeafId?: string | null;
  /** Resolved navigation target leaf in session mode. */
  newLeafId?: string | null;
  /** Relationship metadata for entries mode (alias of `oldLeafId`). */
  fromLeafId?: string | null;
  /** Relationship metadata for entries mode (alias of `newLeafId`). */
  targetId?: string | null;
  /** Common ancestor for entries mode; derived by the session in session mode. */
  commonAncestorId?: string | null;
  customInstructions?: string;
  /** When true, custom instructions replace the default prompt instead of focusing it. */
  replaceInstructions?: boolean;
  provider?: BranchSummaryProviderLike | null;
  model?: string;
  signal?: AbortSignal;
  usageLedger?: UsageLedger;
  usageContext?: BranchSummaryUsageContext;
  sessionId?: string;
  requestId?: string;
}

export interface BranchSummaryResultMetadata {
  custom: boolean;
  customInstructions?: string;
  fromLeafId: string | null;
  targetId: string | null;
  commonAncestorId: string | null;
}

export type BranchSummaryResult =
  | (BranchSummaryResultMetadata & {
      aborted?: false;
      error?: undefined;
      summary: string;
      usage?: TokenUsage;
      /** Ready to pass to `Session.appendBranchSummary`. */
      appendInput: AppendBranchSummaryInput;
    })
  | (BranchSummaryResultMetadata & {
      aborted: true;
      error?: undefined;
      summary?: undefined;
      usage?: undefined;
    })
  | (BranchSummaryResultMetadata & {
      aborted?: false;
      error: string;
      summary?: undefined;
      usage?: undefined;
    });

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function formatToolCalls(toolCalls: unknown): string[] {
  if (!Array.isArray(toolCalls)) return [];
  const formatted: string[] = [];
  for (const call of toolCalls as Array<Partial<ToolCall>>) {
    if (!call || typeof call.name !== "string" || !call.name) continue;
    const args = isRecord(call.arguments) ? call.arguments : {};
    const argsText = Object.entries(args)
      .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
      .join(", ");
    formatted.push(`${call.name}(${argsText})`);
  }
  return formatted;
}

/**
 * Serialize abandoned entries for the summarizer prompt. Tool results,
 * thinking, and bookkeeping entries (labels, model/thinking changes,
 * session info, headers) are skipped; compaction and branch-summary
 * entries contribute their summary text as markers.
 */
export function serializeBranchEntries(
  entries: readonly SessionEvent[],
): string {
  const parts: string[] = [];
  for (const entry of entries) {
    if (isBranchSummaryEntry(entry)) {
      const summary =
        typeof entry.summary === "string" ? entry.summary.trim() : "";
      if (summary) parts.push(`[Branch summary]: ${summary}`);
      continue;
    }
    if (isCustomMessageEntry(entry)) {
      const text = entryText(entry).trim();
      if (text) parts.push(`[Custom message]: ${text}`);
      continue;
    }
    if (entry.type === "context_compacted") {
      const summary =
        typeof entry.summary === "string" ? entry.summary.trim() : "";
      if (summary) parts.push(`[Compaction summary]: ${summary}`);
      continue;
    }
    if (entry.type !== "user_message" && entry.type !== "assistant_message") {
      continue;
    }
    const message = eventToMessage(entry);
    if (!message) continue;
    if (message.role === "user") {
      const text = contentPartsText(message.content).trim();
      if (text) parts.push(`[User]: ${text}`);
    } else if (message.role === "assistant") {
      const text = contentPartsText(message.content).trim();
      if (text) parts.push(`[Assistant]: ${text}`);
      const toolCalls = formatToolCalls(message.toolCalls);
      if (toolCalls.length > 0) {
        parts.push(`[Assistant tool calls]: ${toolCalls.join("; ")}`);
      }
    }
  }
  return parts.join("\n\n");
}

function responseText(response: ModelResponse): string {
  const content: unknown = response.message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return contentPartsText(content);
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (!error || typeof error !== "object") return false;
  const candidate = error as { name?: unknown; message?: unknown };
  if (candidate.name === "AbortError") return true;
  return (
    typeof candidate.message === "string" && /abort/i.test(candidate.message)
  );
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message || String(error);
  const text = String(error ?? "");
  return text || "Branch summarization failed";
}

async function callProvider(
  provider: BranchSummaryProviderLike,
  request: ModelRequest,
): Promise<ModelResponse> {
  if (typeof provider.generate === "function") {
    const generate = provider.generate.bind(provider);
    return retryOneShot(() => generate(request), {
      signal: request.signal,
    });
  }
  if (typeof provider.stream === "function") {
    let streamedText = "";
    const toolCalls: ToolCall[] = [];
    let done: ModelResponse | undefined;
    for await (const event of provider.stream(request)) {
      if (event.type === "text") {
        streamedText += event.text;
      } else if (event.type === "tool_call") {
        toolCalls.push(event.toolCall);
      } else if (event.type === "done") {
        done = event.response;
      }
    }
    if (done) {
      if ((done.toolCalls?.length ?? 0) === 0 && toolCalls.length > 0) {
        done = { ...done, toolCalls };
      }
      return done;
    }
    return {
      message: {
        role: "assistant",
        content: streamedText
          ? [{ type: "text", text: streamedText }]
          : undefined,
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
      },
      toolCalls,
      finishReason: toolCalls.length > 0 ? "tool_calls" : "stop",
    };
  }
  throw new Error("Provider does not support branch summarization");
}

/**
 * Generate a concise summary of an abandoned branch. Never moves a session
 * leaf: callers append `result.appendInput` (on success) only after this
 * returns, so abort and failure leave the leaf untouched. Empty or
 * bookkeeping-only input resolves to `BRANCH_SUMMARY_NO_CONTENT` without a
 * provider call.
 */
export async function generateBranchSummary(
  input: GenerateBranchSummaryInput,
): Promise<BranchSummaryResult> {
  let fromLeafId = input.fromLeafId ?? input.oldLeafId ?? null;
  let targetId = input.targetId ?? input.newLeafId ?? null;
  let commonAncestorId = input.commonAncestorId ?? null;
  let entries: readonly SessionEvent[] = input.entries ?? [];

  const customInstructions = input.customInstructions?.trim() || undefined;
  const metadata = (): BranchSummaryResultMetadata => ({
    custom: customInstructions !== undefined,
    ...(customInstructions !== undefined ? { customInstructions } : {}),
    fromLeafId,
    targetId,
    commonAncestorId,
  });
  const abortedResult = (): BranchSummaryResult => ({
    ...metadata(),
    aborted: true,
  });
  const errorResult = (error: string): BranchSummaryResult => ({
    ...metadata(),
    error,
  });
  const successResult = (
    summary: string,
    usage?: TokenUsage,
  ): BranchSummaryResult => ({
    ...metadata(),
    summary,
    ...(usage !== undefined ? { usage } : {}),
    appendInput: {
      summary,
      targetId,
      fromLeafId,
      custom: customInstructions !== undefined,
      ...(customInstructions !== undefined ? { customInstructions } : {}),
      ...(usage !== undefined ? { usage } : {}),
    },
  });

  try {
    if (!input.entries && input.session) {
      const hasOldLeaf =
        input.oldLeafId !== undefined || input.fromLeafId !== undefined;
      const oldLeafId = hasOldLeaf
        ? fromLeafId
        : (input.session.getLeafId?.() ?? null);
      fromLeafId = oldLeafId;
      const collected = input.session.collectBranchSummaryEntries(
        oldLeafId,
        targetId,
      );
      entries = collected.entries;
      commonAncestorId = collected.commonAncestorId;
    }

    if (input.signal?.aborted) return abortedResult();

    const conversationText = serializeBranchEntries(entries);
    if (!conversationText) {
      return successResult(BRANCH_SUMMARY_NO_CONTENT);
    }

    const provider = input.provider ?? undefined;
    const model = input.model?.trim() || provider?.model?.trim() || "";
    if (!provider || !model) {
      return errorResult(NO_MODEL_ERROR);
    }

    const instructions =
      customInstructions && input.replaceInstructions
        ? customInstructions
        : customInstructions
          ? `${BRANCH_SUMMARY_PROMPT}\n\nAdditional focus: ${customInstructions}`
          : BRANCH_SUMMARY_PROMPT;
    const promptText = `<conversation>\n${conversationText}\n</conversation>\n\n${instructions}`;
    const messages: Message[] = [
      { role: "system", content: BRANCH_SUMMARIZATION_SYSTEM_PROMPT },
      {
        role: "user",
        content: [{ type: "text", text: promptText }],
      },
    ];
    const requestId =
      input.requestId ?? input.usageContext?.requestId ?? randomUUID();
    const sessionId =
      input.sessionId ??
      input.usageContext?.sessionId ??
      input.session?.id ??
      "";

    let response: ModelResponse;
    try {
      response = await callProvider(provider, {
        model,
        messages,
        tools: [],
        signal: input.signal,
        requestId,
      });
    } catch (error) {
      if (isAbortError(error, input.signal)) return abortedResult();
      return errorResult(errorMessage(error));
    }

    if (input.signal?.aborted) return abortedResult();
    if (response.finishReason === "cancelled") return abortedResult();

    recordModelUsage(
      input.usageLedger,
      {
        sessionId,
        requestId,
        provider: provider.id,
        model,
        kind: "summary",
        attribution: attributeSummaryMessages(messages),
      },
      response.usage ?? {},
    );

    const text = responseText(response).trim();
    if (response.finishReason === "error") {
      return errorResult(text || "Branch summarization failed");
    }
    const toolCalls =
      response.toolCalls && response.toolCalls.length > 0
        ? response.toolCalls
        : (response.message?.toolCalls ?? []);
    if (toolCalls.length > 0) {
      return errorResult("Branch summarization attempted to call a tool");
    }
    if (!text) {
      return errorResult("Branch summarization returned an empty summary");
    }
    return successResult(text, response.usage);
  } catch (error) {
    if (isAbortError(error, input.signal)) return abortedResult();
    return errorResult(errorMessage(error));
  }
}
