import type { AgentEvent, AgentSession, TurnStepTiming } from "./types.js";
import { runModelTurn } from "./model-turn.js";
import { TurnRecorder } from "./turn-recorder.js";
import type { AtomEvent } from "../extensions/types.js";
import type {
  Message,
  ModelVariant,
  ToolCall,
  ToolDefinition,
} from "../types.js";
import type { ProviderAdapter } from "../providers/types.js";
import {
  delay,
  ProviderRetryPolicy,
  type ProviderRetryOptions,
} from "../providers/retry.js";
import { toProviderError } from "../providers/provider-error.js";
import { isOverflowError } from "../context/checkpoint.js";
import type { CacheFingerprintTracker } from "../context/cache-diagnostics.js";
import type { UsageAttribution, UsageLedger } from "../usage/ledger.js";

/** Mutable recovery counters and retry state scoped to one agent turn. */
export interface ModelRecoveryState {
  overflowRetries: number;
  maxOverflowRetries: number;
  emptyResponses: number;
  maxEmptyResponses: number;
  errorRetries: number;
  maxErrorRetries: number;
  truncationContinuations: number;
  answerPrefix: string;
  retryPolicy: ProviderRetryPolicy | undefined;
}

export function createModelRecoveryState(): ModelRecoveryState {
  return {
    overflowRetries: 0,
    maxOverflowRetries: 1,
    emptyResponses: 0,
    maxEmptyResponses: 2,
    errorRetries: 0,
    maxErrorRetries: 1,
    truncationContinuations: 0,
    answerPrefix: "",
    retryPolicy: undefined,
  };
}

export function resetStepRecoveryCounters(state: ModelRecoveryState): void {
  state.emptyResponses = 0;
  state.overflowRetries = 0;
  state.errorRetries = 0;
}

export type ModelStepExtensionDispatch = ((
  event: AtomEvent,
  payload: unknown,
) => Promise<unknown[]> | unknown[]) & {
  hasHandler?: (event: AtomEvent) => boolean;
};

export interface ModelStepRequest {
  provider: ProviderAdapter;
  model: string;
  messages: Message[];
  tools: ToolDefinition[];
  effort: string;
  reasoning: string;
  variant?: ModelVariant;
  temperature?: number;
  signal: AbortSignal;
  requestId: string;
  turnId: number;
  turnStartedAt: number;
  buildMs: number;
  postBatchTailMs: number;
  session: AgentSession;
  sessionId?: string;
  usageSessionId?: string;
  usageAttribution?: UsageAttribution;
  usageLedger?: UsageLedger;
  cacheTracker?: CacheFingerprintTracker;
  toolChangeDetail?: string;
  retryOptions?: Partial<ProviderRetryOptions>;
  recovery: ModelRecoveryState;
  steps: TurnStepTiming[];
  emitEvent: (event: AgentEvent) => void;
  dispatchExtension?: ModelStepExtensionDispatch;
  onBeforeStream?: () => Promise<void> | void;
  onAfterStream?: () => void;
  onForceCompact?: () => void;
  onSerialized?: (elapsedMs: number) => void;
  onFirstToken?: (callFirstTokenMs: number) => void;
  onRequestSent?: (requestStartedAt: number) => void;
  onEnteringRetry?: (detail: string) => void;
  onToolChangeDetailConsumed?: () => void;
  onUsageRecorded?: (response: any) => void;
}

export type ModelStepRetryReason =
  | "overflow"
  | "provider_error"
  | "empty_response"
  | "response_error"
  | "truncated";

export type ModelStepOutcome =
  | {
      readonly kind: "retry";
      readonly reason: ModelStepRetryReason;
      readonly step: TurnStepTiming;
    }
  | {
      readonly kind: "response";
      readonly response: any;
      readonly streamedText: string;
      readonly recordedText: string;
      readonly toolCalls: ToolCall[];
      readonly step: TurnStepTiming;
    };

export interface ModelErrorGuard {
  recorded: boolean;
}

export interface RecordModelErrorOptions {
  guard: ModelErrorGuard;
  provider: string;
  model: string;
  requestId: string;
  turnId: number;
  attempt: number;
  session: Pick<AgentSession, "appendEvent">;
  emitEvent: (event: AgentEvent) => void;
  error: unknown;
  retry: boolean;
  reason?: string;
  kind?: string;
  status?: number;
}

/**
 * Persist and emit a `model_error` event at most once for a given model call.
 * Returns `true` if the event was recorded, or `false` if already recorded.
 */
export function recordModelErrorOnce(
  options: RecordModelErrorOptions,
): boolean {
  if (options.guard.recorded) return false;
  options.guard.recorded = true;
  const payload: Extract<AgentEvent, { type: "model_error" }> = {
    type: "model_error",
    provider: options.provider,
    model: options.model,
    requestId: options.requestId,
    turnId: options.turnId,
    attempt: options.attempt,
    reason: options.reason ?? toProviderError(options.error).reason,
    message:
      options.error instanceof Error
        ? options.error.message
        : String(options.error),
    retry: options.retry,
    ...(options.kind !== undefined ? { kind: options.kind } : {}),
    ...(options.status !== undefined ? { status: options.status } : {}),
  };
  try {
    options.session.appendEvent?.(payload);
  } catch {
    // Session persistence errors must not mask the underlying model error.
  }
  options.emitEvent(payload);
  return true;
}

function extensionHasHandler(
  dispatch: ModelStepExtensionDispatch | undefined,
  event: AtomEvent,
): boolean {
  if (!dispatch) return false;
  return dispatch.hasHandler ? dispatch.hasHandler(event) : true;
}

function dispatchExtensionEvent(
  dispatch: ModelStepExtensionDispatch | undefined,
  event: AtomEvent,
  payload: unknown,
): Promise<unknown[]> | unknown[] | undefined {
  if (!dispatch || !extensionHasHandler(dispatch, event)) {
    return undefined;
  }
  return dispatch(event, payload);
}

/**
 * Execute one model-call step including provider streaming, error classification
 * and retry/overflow/empty/truncation recovery, and assistant message recording.
 */
export async function executeModelStep(
  req: ModelStepRequest,
): Promise<ModelStepOutcome> {
  const { recovery, session, signal } = req;

  let response: any;
  let streamedText = "";
  let thinkingBuffer = "";

  if (extensionHasHandler(req.dispatchExtension, "before_provider_request")) {
    await req.dispatchExtension!("before_provider_request", {
      type: "before_provider_request",
      messages: req.messages,
      tools: req.tools,
    });
  }

  let hasModelError = false;
  let modelError: unknown;
  const requestStartedAt = Date.now();
  const step: TurnStepTiming = {
    buildMs: req.buildMs,
    postBatchTailMs: req.postBatchTailMs,
    requestSentOffsetMs: requestStartedAt - req.turnStartedAt,
    firstTokenMs: null,
  };
  req.steps.push(step);
  req.onRequestSent?.(requestStartedAt);

  const errorGuard: ModelErrorGuard = { recorded: false };
  const emitModelError = (
    error: unknown,
    retry: boolean,
    reason?: string,
    kind?: string,
    status?: number,
  ): void => {
    recordModelErrorOnce({
      guard: errorGuard,
      provider: req.provider.id,
      model: req.model,
      requestId: req.requestId,
      turnId: req.turnId,
      attempt: req.steps.length,
      session,
      emitEvent: req.emitEvent,
      error,
      retry,
      reason,
      kind,
      status,
    });
  };

  await req.onBeforeStream?.();
  try {
    for await (const ev of runModelTurn({
      provider: req.provider,
      model: req.model,
      messages: req.messages,
      tools: req.tools,
      effort: req.effort,
      reasoning: req.reasoning,
      variant: req.variant,
      temperature: req.temperature,
      signal,
      requestId: req.requestId,
      usageLedger: req.usageLedger,
      cacheTracker: req.cacheTracker,
      toolChangeDetail: req.toolChangeDetail,
      sessionId: req.sessionId,
      usageSessionId: req.usageSessionId,
      usageAttribution: req.usageAttribution,
      onSerialized: req.onSerialized,
      onRetry: (info) => {
        req.emitEvent({ type: "provider_retry", ...info });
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
        req.onFirstToken?.(callFirstTokenMs);
      }
      if (ev.type === "thinking_delta") {
        thinkingBuffer += ev.text;
        req.emitEvent({ type: "thinking_delta", text: ev.text });
      } else if (ev.type === "assistant_delta") {
        streamedText += ev.text;
        req.emitEvent({ type: "assistant_delta", text: ev.text });
      } else if (ev.type === "assistant_text") {
        streamedText = ev.text;
        req.emitEvent({ type: "assistant_text", text: ev.text });
      } else if (ev.type === "final") {
        response = ev.response;
        streamedText = ev.streamedText;
        if (thinkingBuffer) {
          if (response?.message && !response.message.thinking) {
            response.message.thinking = thinkingBuffer;
          }
          if (response && !response.metadata?.thinking) {
            response.metadata = {
              ...(response.metadata ?? {}),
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
    hasModelError = true;
    modelError = err;
  } finally {
    req.onAfterStream?.();
  }

  if (hasModelError) {
    if (
      isOverflowError(modelError) &&
      recovery.overflowRetries < recovery.maxOverflowRetries
    ) {
      recovery.overflowRetries++;
      emitModelError(modelError, true);
      req.onForceCompact?.();
      recovery.retryPolicy = undefined;
      req.onEnteringRetry?.("context_overflow");
      return { kind: "retry", reason: "overflow", step };
    }
    if (!signal.aborted) {
      const outputStarted = Boolean(streamedText || thinkingBuffer);
      const classified = toProviderError(modelError, {
        interruptedStream: outputStarted,
      });
      recovery.retryPolicy ??= new ProviderRetryPolicy(req.retryOptions);
      let decision = recovery.retryPolicy.decide(classified, {
        allowRetry: classified.isRetryable,
      });
      if (!decision.exhausted) {
        const hookResults = await dispatchExtensionEvent(
          req.dispatchExtension,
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
          retryOverride === false ? 0 : (delayOverride ?? decision.delayMs);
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
        req.onEnteringRetry?.(classified.reason);
        req.emitEvent({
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
              onEvent: req.emitEvent as (event: unknown) => void,
              extensionDispatch: req.dispatchExtension,
              prices: req.usageLedger?.prices,
              provider: req.provider.id,
              model: req.model,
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
        return { kind: "retry", reason: "provider_error", step };
      }
    }
    throw modelError;
  }

  recovery.retryPolicy = undefined;
  req.onToolChangeDetailConsumed?.();

  if (response) {
    response.thinkingLevel = req.reasoning;
  }
  await dispatchExtensionEvent(
    req.dispatchExtension,
    "after_provider_response",
    {
      type: "after_provider_response",
      response,
    },
  );

  const toolCalls: ToolCall[] = response?.toolCalls?.length
    ? response.toolCalls
    : (response?.message?.toolCalls ?? []);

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
      const willRetry = recovery.emptyResponses < recovery.maxEmptyResponses;
      emitModelError(
        new Error(
          "PROVIDER_EMPTY_RESPONSE: model returned no text or tool calls",
        ),
        willRetry,
        "PROVIDER_EMPTY_RESPONSE",
      );
      if (willRetry) {
        recovery.emptyResponses++;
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
        req.onEnteringRetry?.("empty_response");
        return { kind: "retry", reason: "empty_response", step };
      }
      throw new Error("PROVIDER_EMPTY_RESPONSE");
    } else {
      resetStepRecoveryCounters(recovery);
    }
  }

  const recorder = new TurnRecorder({
    session,
    onEvent: req.emitEvent as (event: unknown) => void,
    extensionDispatch: req.dispatchExtension,
    prices: req.usageLedger?.prices,
    provider: req.provider.id,
    model: req.model,
  });
  const recordedText = await recorder.recordAssistant(response, streamedText);

  // A cut-off answer otherwise looks complete to the user.
  if (
    response?.finishReason === "length" &&
    recovery.truncationContinuations === 0
  ) {
    req.emitEvent({ type: "response_truncated", model: req.model });
  }
  if (response?.finishReason === "error") {
    req.emitEvent({
      type: "error",
      message: "response blocked by the model provider",
    });
    emitModelError(
      new Error(
        "PROVIDER_RESPONSE_ERROR: response blocked by the model provider",
      ),
      toolCalls.length === 0 &&
        recovery.errorRetries < recovery.maxErrorRetries,
      "PROVIDER_RESPONSE_ERROR",
    );
  }

  req.onUsageRecorded?.(response);

  if (response?.finishReason === "error" && toolCalls.length === 0) {
    if (recovery.errorRetries < recovery.maxErrorRetries) {
      recovery.errorRetries++;
      session.appendMessage({
        role: "user",
        content: [
          {
            type: "text",
            text: "Your previous response was blocked or failed at the provider. Retry the task, adjusting your approach.",
          },
        ],
      });
      req.onEnteringRetry?.("response_error");
      return { kind: "retry", reason: "response_error", step };
    }
    throw new Error("PROVIDER_RESPONSE_ERROR");
  }

  if (
    response?.finishReason === "length" &&
    toolCalls.length === 0 &&
    recovery.truncationContinuations === 0
  ) {
    recovery.truncationContinuations++;
    recovery.answerPrefix += recordedText;
    session.appendMessage({
      role: "user",
      content: [
        {
          type: "text",
          text: "Your previous response was cut off at the output token limit. Continue from where you stopped, concisely.",
        },
      ],
    });
    req.onEnteringRetry?.("truncated");
    return { kind: "retry", reason: "truncated", step };
  }

  return {
    kind: "response",
    response,
    streamedText,
    recordedText,
    toolCalls,
    step,
  };
}
