import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createModelRecoveryState,
  executeModelStep,
  recordModelErrorOnce,
  resetStepRecoveryCounters,
  type ModelRecoveryState,
  type ModelStepRequest,
} from "../../dist/agent/model-executor.js";
import type { AgentEvent, TurnStepTiming } from "../../dist/agent/types.js";
import type {
  Message,
  ModelRequest,
  ModelResponse,
  ModelStreamEvent,
} from "../../dist/types.js";
import type { ProviderAdapter } from "../../dist/providers/types.js";
import {
  ProviderError,
  providerHttpError,
} from "../../dist/providers/provider-error.js";
import { ProviderRetryPolicy } from "../../dist/providers/retry.js";
import { InMemorySession } from "../../dist/sessions/store.js";

function userText(message: Message): string {
  if (message.role !== "user") return "";
  return message.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("");
}

function assistantText(message: Message): string {
  if (message.role !== "assistant") return "";
  return (message.content ?? [])
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("");
}

function makeRequest(
  overrides: Partial<ModelStepRequest> & { provider: ProviderAdapter },
): {
  req: ModelStepRequest;
  events: AgentEvent[];
  session: InMemorySession;
  recovery: ModelRecoveryState;
  steps: TurnStepTiming[];
} {
  const session =
    (overrides.session as InMemorySession | undefined) ??
    new InMemorySession("s1", process.cwd());
  const events: AgentEvent[] = [];
  const recovery = overrides.recovery ?? createModelRecoveryState();
  const steps = overrides.steps ?? [];
  const req: ModelStepRequest = {
    model: "test-model",
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    tools: [],
    effort: "medium",
    reasoning: "medium",
    signal: new AbortController().signal,
    requestId: "req-1",
    turnId: 1,
    turnStartedAt: Date.now() - 10,
    buildMs: 3,
    postBatchTailMs: 1,
    retryOptions: { baseDelayMs: 1, maxDelayMs: 1, jitter: false },
    ...overrides,
    session,
    recovery,
    steps,
    emitEvent:
      overrides.emitEvent ??
      ((ev: AgentEvent) => {
        events.push(ev);
      }),
  };
  return { req, events, session, recovery, steps };
}

function okResponse(
  text: string,
  extra: Partial<ModelResponse> & { metadata?: Record<string, unknown> } = {},
): ModelResponse & { metadata?: Record<string, unknown> } {
  return {
    message: {
      role: "assistant",
      content: text ? [{ type: "text", text }] : [],
    },
    toolCalls: [],
    finishReason: "stop",
    ...extra,
  };
}

test("createModelRecoveryState defaults and resetStepRecoveryCounters preserves turn-scoped fields", () => {
  const state = createModelRecoveryState();
  assert.equal(state.overflowRetries, 0);
  assert.equal(state.maxOverflowRetries, 1);
  assert.equal(state.emptyResponses, 0);
  assert.equal(state.maxEmptyResponses, 2);
  assert.equal(state.errorRetries, 0);
  assert.equal(state.maxErrorRetries, 1);
  assert.equal(state.truncationContinuations, 0);
  assert.equal(state.answerPrefix, "");
  assert.equal(state.retryPolicy, undefined);

  const policy = new ProviderRetryPolicy();
  state.overflowRetries = 1;
  state.emptyResponses = 2;
  state.errorRetries = 1;
  state.truncationContinuations = 1;
  state.answerPrefix = "prefix-";
  state.retryPolicy = policy;

  resetStepRecoveryCounters(state);

  assert.equal(state.overflowRetries, 0);
  assert.equal(state.emptyResponses, 0);
  assert.equal(state.errorRetries, 0);
  assert.equal(state.truncationContinuations, 1);
  assert.equal(state.answerPrefix, "prefix-");
  assert.equal(state.retryPolicy, policy);
});

test("recordModelErrorOnce emits and persists once per guard and tolerates appendEvent failures", () => {
  const events: AgentEvent[] = [];
  const guard = { recorded: false };
  const throwingSession = {
    appendEvent() {
      throw new Error("disk full");
    },
  };

  const first = recordModelErrorOnce({
    guard,
    provider: "p1",
    model: "m1",
    requestId: "r1",
    turnId: 7,
    attempt: 2,
    session: throwingSession,
    emitEvent: (ev) => events.push(ev),
    error: "raw-failure",
    retry: true,
    kind: "transport",
    status: 503,
  });
  const second = recordModelErrorOnce({
    guard,
    provider: "p1",
    model: "m1",
    requestId: "r1",
    turnId: 7,
    attempt: 2,
    session: throwingSession,
    emitEvent: (ev) => events.push(ev),
    error: new Error("second"),
    retry: false,
  });

  assert.equal(first, true);
  assert.equal(second, false);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], {
    type: "model_error",
    provider: "p1",
    model: "m1",
    requestId: "r1",
    turnId: 7,
    attempt: 2,
    reason: "provider error",
    message: "raw-failure",
    retry: true,
    kind: "transport",
    status: 503,
  });
});

test("streaming execution attaches thinkingBuffer, measures firstTokenMs after thinking, and fires lifecycle hooks", async () => {
  const order: string[] = [];
  let serializedMs: number | undefined;
  let firstTokenSeen: number | undefined;
  let requestSentAt: number | undefined;
  let usageRecordedResponse: any;

  const provider: ProviderAdapter = {
    id: "stream-ok",
    async generate(): Promise<ModelResponse> {
      throw new Error("unused");
    },
    async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
      request.onSerialized?.(12);
      request.onRetry?.({
        attempt: 1,
        delayMs: 5,
        reason: "transient",
        kind: "transport",
      });
      await new Promise((r) => setTimeout(r, 15));
      yield { type: "thinking", text: "step 1. " };
      await new Promise((r) => setTimeout(r, 25));
      yield { type: "thinking", text: "step 2." };
      await new Promise((r) => setTimeout(r, 20));
      yield { type: "text", text: "Hello " };
      await new Promise((r) => setTimeout(r, 20));
      yield { type: "text", text: "world" };
      yield {
        type: "done",
        response: okResponse("Hello world", {
          usage: { input: 10, output: 4 },
        }),
      };
    },
  };

  const extensionEvents: string[] = [];
  const dispatchExtension = Object.assign(
    (event: string, payload: unknown) => {
      extensionEvents.push(event);
      order.push(`ext:${event}`);
      if (event === "before_provider_request") {
        assert.ok(Array.isArray((payload as any).messages));
        assert.ok(Array.isArray((payload as any).tools));
      }
      return [];
    },
    {
      hasHandler: (event: string) =>
        event === "before_provider_request" ||
        event === "after_provider_response",
    },
  );

  const { req, events, session, steps } = makeRequest({
    provider,
    reasoning: "high",
    dispatchExtension,
    onRequestSent: (ts) => {
      requestSentAt = ts;
      order.push("onRequestSent");
    },
    onBeforeStream: async () => {
      order.push("onBeforeStream");
    },
    onAfterStream: () => {
      order.push("onAfterStream");
    },
    onSerialized: (ms) => {
      serializedMs = ms;
    },
    onFirstToken: (ms) => {
      assert.equal(
        firstTokenSeen,
        undefined,
        "onFirstToken called at most once",
      );
      firstTokenSeen = ms;
    },
    onToolChangeDetailConsumed: () => {
      order.push("onToolChangeDetailConsumed");
    },
    onUsageRecorded: (resp) => {
      usageRecordedResponse = resp;
      order.push("onUsageRecorded");
    },
  });

  const outcome = await executeModelStep(req);

  assert.equal(outcome.kind, "response");
  assert.equal(outcome.streamedText, "Hello world");
  assert.equal(outcome.recordedText, "Hello world");
  assert.deepEqual(outcome.toolCalls, []);
  assert.equal(outcome.response.thinkingLevel, "high");
  assert.equal(outcome.response.message.thinking, "step 1. step 2.");
  assert.equal(outcome.response.metadata.thinking, "step 1. step 2.");

  assert.equal(steps.length, 1);
  assert.equal(outcome.step, steps[0]);
  assert.equal(outcome.step.buildMs, 3);
  assert.equal(outcome.step.postBatchTailMs, 1);
  assert.ok(requestSentAt !== undefined && requestSentAt > 0);
  assert.equal(serializedMs, 12);
  assert.ok(
    outcome.step.firstTokenMs !== null && outcome.step.firstTokenMs >= 45,
    `firstTokenMs=${outcome.step.firstTokenMs} must follow thinking deltas`,
  );
  assert.equal(firstTokenSeen, outcome.step.firstTokenMs);
  assert.equal(usageRecordedResponse, outcome.response);

  assert.deepEqual(
    events.filter((e) => e.type === "thinking_delta").map((e) => e.text),
    ["step 1. ", "step 2."],
  );
  assert.deepEqual(
    events.filter((e) => e.type === "assistant_delta").map((e) => e.text),
    ["Hello ", "world"],
  );
  assert.ok(
    events.some((e) => e.type === "provider_retry" && e.reason === "transient"),
  );
  assert.ok(events.some((e) => e.type === "final" && e.text === "Hello world"));
  assert.equal(session.messages.length, 1);
  assert.equal(session.messages[0].role, "assistant");
  if (session.messages[0].role === "assistant") {
    assert.equal(session.messages[0].thinking, "step 1. step 2.");
  }

  assert.deepEqual(order.slice(0, 5), [
    "ext:before_provider_request",
    "onRequestSent",
    "onBeforeStream",
    "onAfterStream",
    "onToolChangeDetailConsumed",
  ]);
  assert.ok(
    order.indexOf("ext:after_provider_response") >
      order.indexOf("onToolChangeDetailConsumed"),
  );
  assert.ok(
    order.indexOf("onUsageRecorded") >
      order.indexOf("ext:after_provider_response"),
  );
  assert.ok(extensionEvents.includes("before_provider_request"));
  assert.ok(extensionEvents.includes("after_provider_response"));
});

test("non-streaming execution emits assistant_text, copies metadata.thinking, and respects hasHandler=false", async () => {
  const provider: ProviderAdapter = {
    id: "gen-ok",
    async generate(): Promise<ModelResponse> {
      return okResponse("plain answer", {
        metadata: { thinking: "hidden reasoning" },
      });
    },
  };

  let dispatchCalled = 0;
  const dispatchExtension = Object.assign(
    (event: string) => {
      if (
        event === "before_provider_request" ||
        event === "after_provider_response"
      ) {
        dispatchCalled++;
      }
      return [];
    },
    {
      hasHandler: () => false,
    },
  );

  const { req, events, steps } = makeRequest({
    provider,
    dispatchExtension,
  });

  const outcome = await executeModelStep(req);
  assert.equal(outcome.kind, "response");
  assert.equal(outcome.streamedText, "plain answer");
  assert.equal(outcome.recordedText, "plain answer");
  assert.equal(outcome.response.message.thinking, "hidden reasoning");
  assert.equal(dispatchCalled, 0);
  assert.equal(steps.length, 1);
  assert.ok(steps[0].firstTokenMs !== null && steps[0].firstTokenMs >= 0);
  assert.ok(
    events.some(
      (e) => e.type === "assistant_text" && e.text === "plain answer",
    ),
  );
});

test("tool-call-only response records firstTokenMs on final and extracts fallback message.toolCalls", async () => {
  const provider: ProviderAdapter = {
    id: "tools-only",
    async generate(): Promise<ModelResponse> {
      return {
        message: {
          role: "assistant",
          content: undefined,
          toolCalls: [
            { id: "tc1", name: "read", arguments: { path: "a.txt" } },
          ],
        },
        toolCalls: [],
        finishReason: "tool_calls",
      };
    },
  };

  let firstTokenCalled = 0;
  const { req, events, steps } = makeRequest({
    provider,
    onFirstToken: () => {
      firstTokenCalled++;
    },
  });

  const outcome = await executeModelStep(req);
  assert.equal(outcome.kind, "response");
  assert.equal(outcome.toolCalls.length, 1);
  assert.equal(outcome.toolCalls[0].id, "tc1");
  assert.equal(firstTokenCalled, 1);
  assert.ok(steps[0].firstTokenMs !== null && steps[0].firstTokenMs >= 0);
  assert.ok(events.some((e) => e.type === "tool_call" && e.id === "tc1"));
});

test("overflow error triggers onForceCompact, clears retryPolicy, and returns overflow retry up to maxOverflowRetries", async () => {
  const provider: ProviderAdapter = {
    id: "overflow-provider",
    async generate(): Promise<ModelResponse> {
      throw providerHttpError(
        400,
        "prompt is too long: 250000 tokens exceeds context length",
      );
    },
  };

  let forceCompactCount = 0;
  let afterStreamCount = 0;
  let toolChangeConsumed = 0;
  const enteringRetry: string[] = [];

  const recovery = createModelRecoveryState();
  recovery.retryPolicy = new ProviderRetryPolicy();
  const steps: TurnStepTiming[] = [];
  const events: AgentEvent[] = [];
  const session = new InMemorySession("s1", process.cwd());

  const make = () =>
    makeRequest({
      provider,
      session,
      recovery,
      steps,
      emitEvent: (ev) => events.push(ev),
      onForceCompact: () => {
        forceCompactCount++;
      },
      onAfterStream: () => {
        afterStreamCount++;
      },
      onToolChangeDetailConsumed: () => {
        toolChangeConsumed++;
      },
      onEnteringRetry: (detail) => {
        enteringRetry.push(detail);
      },
    }).req;

  const first = await executeModelStep(make());
  assert.equal(first.kind, "retry");
  assert.equal(first.reason, "overflow");
  assert.equal(first.step.firstTokenMs, null);
  assert.equal(forceCompactCount, 1);
  assert.equal(afterStreamCount, 1);
  assert.equal(toolChangeConsumed, 0);
  assert.equal(recovery.overflowRetries, 1);
  assert.equal(recovery.retryPolicy, undefined);
  assert.deepEqual(enteringRetry, ["context_overflow"]);

  const modelErrorsAfterFirst = session.events.filter(
    (e) => e.type === "model_error",
  );
  assert.equal(modelErrorsAfterFirst.length, 1);
  assert.equal(modelErrorsAfterFirst[0].retry, true);
  assert.equal(modelErrorsAfterFirst[0].attempt, 1);

  await assert.rejects(executeModelStep(make()), /prompt is too long/);
  assert.equal(forceCompactCount, 1);
  assert.equal(afterStreamCount, 2);
  const modelErrorsAfterSecond = session.events.filter(
    (e) => e.type === "model_error",
  );
  assert.equal(modelErrorsAfterSecond.length, 2);
  assert.equal(modelErrorsAfterSecond[1].retry, false);
  assert.equal(modelErrorsAfterSecond[1].attempt, 2);
});

test("retryable provider error retries with provider_retry event and clears retryPolicy upon recovery", async () => {
  let calls = 0;
  const provider: ProviderAdapter = {
    id: "flaky-503",
    async generate(): Promise<ModelResponse> {
      calls++;
      if (calls < 3) throw providerHttpError(503, "service overloaded");
      return okResponse("recovered");
    },
  };

  const session = new InMemorySession("s1", process.cwd());
  const recovery = createModelRecoveryState();
  const steps: TurnStepTiming[] = [];
  const events: AgentEvent[] = [];
  const retryDetails: string[] = [];
  let consumedCount = 0;

  const nextStep = () =>
    executeModelStep(
      makeRequest({
        provider,
        session,
        recovery,
        steps,
        emitEvent: (ev) => events.push(ev),
        onEnteringRetry: (detail) => retryDetails.push(detail),
        onToolChangeDetailConsumed: () => {
          consumedCount++;
        },
      }).req,
    );

  const r1 = await nextStep();
  assert.equal(r1.kind, "retry");
  assert.equal(r1.reason, "provider_error");
  assert.ok(recovery.retryPolicy !== undefined);
  assert.equal(consumedCount, 0);

  const r2 = await nextStep();
  assert.equal(r2.kind, "retry");
  assert.equal(r2.reason, "provider_error");

  const r3 = await nextStep();
  assert.equal(r3.kind, "response");
  assert.equal(r3.recordedText, "recovered");
  assert.equal(recovery.retryPolicy, undefined);
  assert.equal(consumedCount, 1);

  const retryEvents = events.filter((e) => e.type === "provider_retry");
  assert.equal(retryEvents.length, 2);
  assert.equal(retryEvents[0].attempt, 1);
  assert.equal(retryEvents[0].status, 503);
  assert.equal(retryEvents[0].kind, "provider_internal");
  assert.equal(retryEvents[1].attempt, 2);
  assert.deepEqual(retryDetails, [
    "provider overloaded",
    "provider overloaded",
  ]);

  const modelErrors = session.events.filter((e) => e.type === "model_error");
  assert.equal(modelErrors.length, 2);
  assert.equal(modelErrors[0].retry, true);
  assert.equal(modelErrors[0].status, 503);
  assert.equal(modelErrors[1].retry, true);
});

test("provider_retry extension hook can force a 403 retry and veto a 503 retry", async () => {
  const authProvider: ProviderAdapter = {
    id: "auth-fail",
    async generate(): Promise<ModelResponse> {
      throw providerHttpError(403, "Forbidden");
    },
  };

  // Without override: 403 throws immediately
  const noOverride = makeRequest({ provider: authProvider });
  await assert.rejects(
    executeModelStep(noOverride.req),
    /PROVIDER_AUTH_FAILED/,
  );
  assert.equal(
    noOverride.events.filter((e) => e.type === "provider_retry").length,
    0,
  );
  assert.equal(
    noOverride.session.events.find((e) => e.type === "model_error")?.retry,
    false,
  );

  // With force override: 403 retries with custom delayMs=0
  const seenPayloads: any[] = [];
  const forced = makeRequest({
    provider: authProvider,
    dispatchExtension: (event, payload) => {
      if (event === "provider_retry") {
        seenPayloads.push(payload);
        return [{ retry: true, delayMs: 0 }];
      }
      return [];
    },
  });
  const forcedOutcome = await executeModelStep(forced.req);
  assert.equal(forcedOutcome.kind, "retry");
  assert.equal(forcedOutcome.reason, "provider_error");
  assert.equal(seenPayloads.length, 1);
  assert.equal(seenPayloads[0].decision.retry, false);
  assert.equal(seenPayloads[0].error.kind, "authentication");
  assert.equal(seenPayloads[0].status, 403);
  const retryEvent = forced.events.find((e) => e.type === "provider_retry");
  assert.ok(retryEvent);
  assert.equal(retryEvent.delayMs, 0);
  assert.equal(
    forced.session.events.find((e) => e.type === "model_error")?.retry,
    true,
  );

  // With veto override: 503 throws without retrying or emitting provider_retry
  const internal503: ProviderAdapter = {
    id: "busy-503",
    async generate(): Promise<ModelResponse> {
      throw new ProviderError(
        "provider_internal",
        "PROVIDER_INVALID_RESPONSE: 503 busy",
        { status: 503 },
      );
    },
  };
  let enteredRetry = false;
  const vetoed = makeRequest({
    provider: internal503,
    onEnteringRetry: () => {
      enteredRetry = true;
    },
    dispatchExtension: (event) =>
      event === "provider_retry" ? [{ retry: false, delayMs: 999 }] : [],
  });
  await assert.rejects(executeModelStep(vetoed.req), /503 busy/);
  assert.equal(enteredRetry, false);
  assert.equal(
    vetoed.events.filter((e) => e.type === "provider_retry").length,
    0,
  );
  assert.equal(
    vetoed.session.events.find((e) => e.type === "model_error")?.retry,
    false,
  );
});

test("aborted signal rethrows modelError without emitting model_error or retrying", async () => {
  const controller = new AbortController();
  const provider: ProviderAdapter = {
    id: "abort-provider",
    async generate(): Promise<ModelResponse> {
      controller.abort();
      throw new Error("ABORTED_MID_CALL");
    },
  };

  let enteredRetry = false;
  const { req, events, session } = makeRequest({
    provider,
    signal: controller.signal,
    onEnteringRetry: () => {
      enteredRetry = true;
    },
  });

  await assert.rejects(executeModelStep(req), /ABORTED_MID_CALL/);
  assert.equal(enteredRetry, false);
  assert.equal(events.length, 0);
  assert.equal(session.events.length, 0);
});

test("mid-stream drop preserves partial output and injects continuation user message, while pre-output drop does not", async () => {
  // Pre-output drop: no partial assistant message or interruption prompt appended
  const dropBeforeOutput: ProviderAdapter = {
    id: "drop-before",
    async generate(): Promise<ModelResponse> {
      throw new Error("unused");
    },
    async *stream(): AsyncIterable<ModelStreamEvent> {
      throw new Error("PROVIDER_CONNECTION_FAILED: socket reset");
    },
  };
  const pre = makeRequest({ provider: dropBeforeOutput });
  const preOutcome = await executeModelStep(pre.req);
  assert.equal(preOutcome.kind, "retry");
  assert.equal(preOutcome.reason, "provider_error");
  assert.equal(pre.session.messages.length, 0);

  // Mid-stream drop after thinking + partial text
  const dropAfterOutput: ProviderAdapter = {
    id: "drop-mid",
    async generate(): Promise<ModelResponse> {
      throw new Error("unused");
    },
    async *stream(): AsyncIterable<ModelStreamEvent> {
      yield { type: "thinking", text: "analyzing..." };
      yield { type: "text", text: "partial-half" };
      throw new Error("PROVIDER_CONNECTION_FAILED: connection reset");
    },
  };
  const mid = makeRequest({ provider: dropAfterOutput });
  const midOutcome = await executeModelStep(mid.req);
  assert.equal(midOutcome.kind, "retry");
  assert.equal(midOutcome.reason, "provider_error");
  assert.equal(mid.session.messages.length, 2);
  assert.equal(mid.session.messages[0].role, "assistant");
  assert.equal(assistantText(mid.session.messages[0]), "partial-half");
  if (mid.session.messages[0].role === "assistant") {
    assert.equal(mid.session.messages[0].thinking, "analyzing...");
  }
  assert.equal(mid.session.messages[1].role, "user");
  assert.equal(
    userText(mid.session.messages[1]),
    "Your previous response was interrupted by a provider connection drop. Continue from where you stopped, concisely.",
  );

  // Mid-stream drop when TurnRecorder fails during partial persistence rethrows original modelError
  const failingSession = new InMemorySession("s-fail", process.cwd());
  failingSession.appendMessage = () => {
    throw new Error("write failed");
  };
  const midFail = makeRequest({
    provider: dropAfterOutput,
    session: failingSession,
  });
  await assert.rejects(
    executeModelStep(midFail.req),
    /PROVIDER_CONNECTION_FAILED: connection reset/,
  );
});

test("empty response retries up to 2 times then throws PROVIDER_EMPTY_RESPONSE, and non-empty resets counters", async () => {
  const emptyProvider: ProviderAdapter = {
    id: "empty-always",
    async generate(): Promise<ModelResponse> {
      return okResponse("");
    },
  };

  const session = new InMemorySession("s1", process.cwd());
  const recovery = createModelRecoveryState();
  const steps: TurnStepTiming[] = [];
  const events: AgentEvent[] = [];
  const retryDetails: string[] = [];

  const run = (provider: ProviderAdapter) =>
    executeModelStep(
      makeRequest({
        provider,
        session,
        recovery,
        steps,
        emitEvent: (ev) => events.push(ev),
        onEnteringRetry: (detail) => retryDetails.push(detail),
      }).req,
    );

  // 1st empty -> retry
  const r1 = await run(emptyProvider);
  assert.equal(r1.kind, "retry");
  assert.equal(r1.reason, "empty_response");
  assert.equal(recovery.emptyResponses, 1);

  // 2nd empty -> retry
  const r2 = await run(emptyProvider);
  assert.equal(r2.kind, "retry");
  assert.equal(r2.reason, "empty_response");
  assert.equal(recovery.emptyResponses, 2);

  assert.equal(
    session.messages.filter((m) => m.role === "assistant").length,
    0,
    "empty assistant responses must not be recorded in session history",
  );
  assert.equal(session.messages.length, 2);
  assert.equal(
    userText(session.messages[0]),
    "Your previous response was empty. Reply with either the answer or the next tool call.",
  );
  assert.deepEqual(retryDetails, ["empty_response", "empty_response"]);

  // 3rd empty -> throws PROVIDER_EMPTY_RESPONSE
  await assert.rejects(run(emptyProvider), /^Error: PROVIDER_EMPTY_RESPONSE$/);

  const modelErrors = session.events.filter((e) => e.type === "model_error");
  assert.equal(modelErrors.length, 3);
  assert.equal(modelErrors[0].retry, true);
  assert.equal(modelErrors[0].reason, "PROVIDER_EMPTY_RESPONSE");
  assert.equal(modelErrors[1].retry, true);
  assert.equal(modelErrors[2].retry, false);

  // Verify non-empty response resets emptyResponses, overflowRetries, errorRetries
  const recovery2 = createModelRecoveryState();
  recovery2.emptyResponses = 2;
  recovery2.overflowRetries = 1;
  recovery2.errorRetries = 1;
  const okProvider: ProviderAdapter = {
    id: "ok",
    async generate(): Promise<ModelResponse> {
      return okResponse("actual answer");
    },
  };
  const okOutcome = await executeModelStep(
    makeRequest({ provider: okProvider, recovery: recovery2 }).req,
  );
  assert.equal(okOutcome.kind, "response");
  assert.equal(recovery2.emptyResponses, 0);
  assert.equal(recovery2.overflowRetries, 0);
  assert.equal(recovery2.errorRetries, 0);
});

test("finishReason error calls onUsageRecorded before retrying once, then throws PROVIDER_RESPONSE_ERROR", async () => {
  const errorProvider: ProviderAdapter = {
    id: "blocked",
    async generate(): Promise<ModelResponse> {
      return {
        message: { role: "assistant", content: [] },
        toolCalls: [],
        finishReason: "error",
        usage: { input: 20, output: 1 },
      };
    },
  };

  const session = new InMemorySession("s1", process.cwd());
  const recovery = createModelRecoveryState();
  const steps: TurnStepTiming[] = [];
  const events: AgentEvent[] = [];
  const timeline: string[] = [];

  const run = () =>
    executeModelStep(
      makeRequest({
        provider: errorProvider,
        session,
        recovery,
        steps,
        emitEvent: (ev) => {
          events.push(ev);
          if (ev.type === "error" || ev.type === "model_error") {
            timeline.push(
              `event:${ev.type}:${ev.type === "model_error" ? ev.retry : ev.message}`,
            );
          }
        },
        onUsageRecorded: (resp) => {
          timeline.push(`onUsageRecorded:${resp.usage?.input}`);
        },
        onEnteringRetry: (detail) => {
          timeline.push(`onEnteringRetry:${detail}`);
        },
      }).req,
    );

  // 1st attempt: calls onUsageRecorded before entering retry
  const r1 = await run();
  assert.equal(r1.kind, "retry");
  assert.equal(r1.reason, "response_error");
  assert.equal(recovery.errorRetries, 1);
  assert.deepEqual(timeline, [
    "event:error:response blocked by the model provider",
    "event:model_error:true",
    "onUsageRecorded:20",
    "onEnteringRetry:response_error",
  ]);
  const retryPrompt = session.messages.at(-1);
  assert.ok(retryPrompt);
  assert.equal(
    userText(retryPrompt),
    "Your previous response was blocked or failed at the provider. Retry the task, adjusting your approach.",
  );

  // 2nd attempt: still calls onUsageRecorded BEFORE throwing PROVIDER_RESPONSE_ERROR
  timeline.length = 0;
  await assert.rejects(run(), /^Error: PROVIDER_RESPONSE_ERROR$/);
  assert.deepEqual(timeline, [
    "event:error:response blocked by the model provider",
    "event:model_error:false",
    "onUsageRecorded:20",
  ]);

  // With tool calls: returns response instead of retrying or throwing
  const errorWithTools: ProviderAdapter = {
    id: "blocked-with-tools",
    async generate(): Promise<ModelResponse> {
      return {
        message: { role: "assistant", content: [] },
        toolCalls: [{ id: "c1", name: "read", arguments: {} }],
        finishReason: "error",
      };
    },
  };
  const withTools = makeRequest({ provider: errorWithTools });
  const wtOutcome = await executeModelStep(withTools.req);
  assert.equal(wtOutcome.kind, "response");
  assert.equal(wtOutcome.toolCalls.length, 1);
  assert.equal(
    withTools.session.events.find((e) => e.type === "model_error")?.retry,
    false,
  );
});

test("finishReason length emits response_truncated, calls onUsageRecorded before retry, accumulates answerPrefix, and continues once", async () => {
  let calls = 0;
  const truncatedProvider: ProviderAdapter = {
    id: "trunc",
    async generate(): Promise<ModelResponse> {
      calls++;
      if (calls === 1) {
        return okResponse("Part 1 ", {
          finishReason: "length",
          usage: { input: 15, output: 100 },
        });
      }
      return okResponse("Part 2.", {
        finishReason: "length",
        usage: { input: 30, output: 50 },
      });
    },
  };

  const session = new InMemorySession("s1", process.cwd());
  const recovery = createModelRecoveryState();
  const steps: TurnStepTiming[] = [];
  const events: AgentEvent[] = [];
  const timeline: string[] = [];

  const run = () =>
    executeModelStep(
      makeRequest({
        provider: truncatedProvider,
        session,
        recovery,
        steps,
        emitEvent: (ev) => {
          events.push(ev);
          if (ev.type === "response_truncated") {
            timeline.push(`event:response_truncated:${ev.model}`);
          }
        },
        onUsageRecorded: (resp) => {
          timeline.push(`onUsageRecorded:${resp.usage?.output}`);
        },
        onEnteringRetry: (detail) => {
          timeline.push(`onEnteringRetry:${detail}`);
        },
      }).req,
    );

  // 1st call: emits response_truncated, runs onUsageRecorded, accumulates answerPrefix, returns retry
  const r1 = await run();
  assert.equal(r1.kind, "retry");
  assert.equal(r1.reason, "truncated");
  assert.equal(recovery.truncationContinuations, 1);
  assert.equal(recovery.answerPrefix, "Part 1 ");
  assert.deepEqual(timeline, [
    "event:response_truncated:test-model",
    "onUsageRecorded:100",
    "onEnteringRetry:truncated",
  ]);
  const contMsg = session.messages.at(-1);
  assert.ok(contMsg);
  assert.equal(
    userText(contMsg),
    "Your previous response was cut off at the output token limit. Continue from where you stopped, concisely.",
  );

  // 2nd call: even with finishReason="length", does not emit response_truncated again or retry again
  timeline.length = 0;
  const r2 = await run();
  assert.equal(r2.kind, "response");
  assert.equal(r2.recordedText, "Part 2.");
  assert.equal(recovery.answerPrefix + r2.recordedText, "Part 1 Part 2.");
  assert.equal(recovery.truncationContinuations, 1);
  assert.deepEqual(timeline, ["onUsageRecorded:50"]);
  assert.equal(events.filter((e) => e.type === "response_truncated").length, 1);
});
