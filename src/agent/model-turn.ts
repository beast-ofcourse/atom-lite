import type {
  Message,
  ModelRequest,
  ModelVariant,
  ProviderRetryInfo,
  ToolCall,
  TokenUsage,
} from "../types.js";
import type { ProviderAdapter } from "../providers/types.js";
import {
  recordModelUsage,
  type UsageAttribution,
  type UsageLedger,
} from "../usage/ledger.js";
import { attributeMessages } from "../context/attribution.js";
import {
  summarizeCacheProfile,
  type CacheFingerprintTracker,
} from "../context/cache-diagnostics.js";
import { hoistToolImages } from "../context/tool-media.js";

export interface ModelTurnRequest {
  provider: ProviderAdapter;
  model: string;
  messages: Message[];
  tools: ModelRequest["tools"];
  effort: string;
  reasoning?: string;
  variant?: ModelVariant;
  temperature?: number;
  signal: AbortSignal;
  /** Optional caller-supplied id for the outgoing model request. */
  requestId?: string;
  /** Optional per-call usage ledger. Inert when absent. */
  usageLedger?: UsageLedger;
  /** Per-runtime cache fingerprint history for miss attribution. */
  cacheTracker?: CacheFingerprintTracker;
  /** Detail to attribute a tool-list cache miss to, when known. */
  toolChangeDetail?: string;
  /** Session id recorded alongside the call, when known. */
  sessionId?: string;
  /** Ledger attribution override for child runtimes. */
  usageSessionId?: string;
  usageAttribution?: UsageAttribution;
  /** Reports time spent serializing each provider request body. */
  onSerialized?: (elapsedMs: number) => void;
  /** Reports a provider-side retry wait before the next attempt. */
  onRetry?: (info: ProviderRetryInfo) => void;
}

/** Provider request options carrying the model-visible turn settings. */
export function modelRequestOptions(request: {
  effort: string;
  reasoning?: string;
  temperature?: number;
}): Record<string, unknown> {
  const options: Record<string, unknown> = { effort: request.effort };
  if (request.reasoning !== undefined) options.reasoning = request.reasoning;
  if (request.temperature !== undefined) {
    options.temperature = request.temperature;
  }
  return options;
}

export type ModelTurnEvent =
  | { type: "thinking_delta"; text: string }
  | { type: "assistant_delta"; text: string }
  | { type: "assistant_text"; text: string }
  | {
      type: "final";
      response: {
        message: Message;
        toolCalls?: ToolCall[];
        usage?: TokenUsage;
        requestId?: string;
      };
      streamedText: string;
    };

export async function* runModelTurn(
  request: ModelTurnRequest,
): AsyncGenerator<ModelTurnEvent> {
  const providerMessages = hoistToolImages(request.messages);
  const modelRequest: ModelRequest = {
    model: request.model,
    messages: providerMessages,
    tools: request.tools,
    signal: request.signal,
    options: modelRequestOptions(request),
    variant: request.variant,
    requestId: request.requestId,
    sessionId: request.sessionId,
    onSerialized: request.onSerialized,
    onRetry: request.onRetry,
  };
  const startedAt = Date.now();
  const recordUsage = (response: {
    usage?: TokenUsage;
    requestId?: string;
  }): void => {
    if (!request.usageLedger) return;
    const { attribution, compacted, prefix } = attributeMessages(
      request.messages,
      request.sessionId,
    );
    const model =
      request.model && request.model !== "default"
        ? request.model
        : (request.provider.model ?? "default");
    const hasCacheCounters =
      response.usage?.cacheRead !== undefined ||
      response.usage?.cacheWrite !== undefined;
    // A direct caller without a runtime-owned tracker has no cross-call state
    // to compare against, so it gets no miss attribution instead of a
    // misleading first-request on every call.
    const cacheMiss =
      hasCacheCounters && request.cacheTracker
        ? request.cacheTracker.attribute({
            sessionKey: request.usageSessionId ?? request.sessionId,
            provider: request.provider,
            model,
            options: modelRequest.options,
            variant: request.variant,
            tools: request.tools,
            toolChangeDetail: request.toolChangeDetail,
            messages: providerMessages,
            usage: response.usage,
            startedAt,
          })
        : undefined;
    recordModelUsage(
      request.usageLedger,
      {
        attribution,
        compacted,
        prefix,
        cacheProfile: summarizeCacheProfile(
          request.provider,
          request.sessionId,
          model,
        ),
        ...(cacheMiss ? { cacheMiss } : {}),
        sessionId: request.usageSessionId ?? request.sessionId ?? "",
        ...(request.usageAttribution ?? {}),
        requestId: response.requestId ?? request.requestId ?? "",
        provider: request.provider.id,
        model,
      },
      response.usage,
    );
  };

  if (typeof request.provider.stream === "function") {
    let thinkingStartedAt: number | undefined;
    let thinkingEndedAt: number | undefined;
    let response: any;
    let streamedText = "";
    const collectedToolCalls: ToolCall[] = [];
    for await (const ev of request.provider.stream(modelRequest)) {
      if (ev.type === "thinking") {
        if (thinkingStartedAt === undefined) thinkingStartedAt = Date.now();
        yield { type: "thinking_delta", text: ev.text };
      } else if (ev.type === "text") {
        if (thinkingStartedAt !== undefined && thinkingEndedAt === undefined) {
          thinkingEndedAt = Date.now();
        }
        streamedText += ev.text;
        yield { type: "assistant_delta", text: ev.text };
      } else if (ev.type === "tool_call") {
        collectedToolCalls.push(ev.toolCall);
      } else if (ev.type === "done") {
        response = ev.response;
      }
    }
    if (thinkingStartedAt !== undefined && thinkingEndedAt === undefined) {
      thinkingEndedAt = Date.now();
    }
    if (!response) {
      response = {
        message: {
          role: "assistant",
          content: streamedText
            ? [{ type: "text", text: streamedText }]
            : undefined,
          toolCalls: collectedToolCalls.length ? collectedToolCalls : undefined,
        },
        toolCalls: collectedToolCalls,
        finishReason: "error",
      };
    } else if (
      (response.toolCalls?.length ?? 0) === 0 &&
      (response.message?.toolCalls?.length ?? 0) === 0 &&
      collectedToolCalls.length > 0
    ) {
      response.toolCalls = collectedToolCalls;
      response.message.toolCalls = collectedToolCalls;
    }
    response.elapsedMs = Date.now() - startedAt;
    if (thinkingStartedAt !== undefined && thinkingEndedAt !== undefined) {
      const ms = thinkingEndedAt - thinkingStartedAt;
      if (ms > 0) response.thinkingMs = ms;
    }
    recordUsage(response);
    yield { type: "final", response, streamedText };
    return;
  }

  const response = await request.provider.generate(modelRequest);
  response.elapsedMs = Date.now() - startedAt;
  // Non-streaming: no per-phase timing available; leave thinkingMs unset
  // unless the provider reported a thinking duration in metadata.
  if (
    response.thinkingMs === undefined &&
    typeof (response as any)?.metadata?.thinkingMs === "number"
  ) {
    response.thinkingMs = (response as any).metadata.thinkingMs;
  }
  const text =
    response.message.content
      ?.map((p: any) => (p.type === "text" ? p.text : ""))
      .join("") ?? "";
  if (text) {
    yield { type: "assistant_text", text };
  }
  recordUsage(response);
  yield { type: "final", response, streamedText: text };
}
