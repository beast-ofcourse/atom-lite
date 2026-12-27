import { test } from "node:test";
import assert from "node:assert/strict";
import { AgentRuntime } from "../../dist/agent/loop.js";
import {
  ProviderError,
  providerHttpError,
} from "../../dist/providers/provider-error.js";
import { InMemorySession } from "../../dist/sessions/store.js";
import type { ProviderAdapter } from "../../dist/providers/types.js";

function runtime(provider: ProviderAdapter, extensionDispatch?: any) {
  return new AgentRuntime({
    provider,
    tools: [],
    retry: { baseDelayMs: 1, maxDelayMs: 1, jitter: false },
    ...(extensionDispatch ? { extensionDispatch } : {}),
  });
}

function okResponse(text: string) {
  return {
    message: {
      role: "assistant" as const,
      content: [{ type: "text" as const, text }],
    },
    toolCalls: [],
    finishReason: "stop" as const,
  };
}

test("AgentRuntime retries a retryable provider error and emits provider_retry", async () => {
  let calls = 0;
  const provider: ProviderAdapter = {
    id: "flaky",
    async generate() {
      calls++;
      if (calls < 3) throw providerHttpError(503, "busy");
      return okResponse("recovered");
    },
  };
  const events: any[] = [];
  const result = await runtime(provider, (event: string, payload: any) => {
    if (event === "provider_retry") events.push(payload);
    return [];
  }).runAgentTurn(
    "go",
    new InMemorySession("s1", process.cwd()),
    new AbortController().signal,
  );
  assert.equal(result, "recovered");
  assert.equal(calls, 3);
  assert.equal(events.length, 2);
  assert.equal(events[0].type, "provider_retry");
  assert.equal(events[0].status, 503);
  assert.equal(events[0].kind, "provider_internal");
  assert.equal(events[1].attempt, 2);
});

test("AgentRuntime retries a streamed provider error before output", async () => {
  let calls = 0;
  const provider: ProviderAdapter = {
    id: "stream-flaky",
    async generate() {
      throw new Error("unused");
    },
    async *stream() {
      calls++;
      if (calls < 3) throw providerHttpError(503, "busy");
      yield { type: "text", text: "recovered" };
      yield { type: "done", response: okResponse("recovered") };
    },
  };
  const events: any[] = [];
  const result = await runtime(provider, (event: string, payload: any) => {
    if (event === "provider_retry") events.push(payload);
    return [];
  }).runAgentTurn(
    "go",
    new InMemorySession("s1", process.cwd()),
    new AbortController().signal,
  );
  assert.equal(result, "recovered");
  assert.equal(calls, 3);
  assert.equal(events.length, 2);
});

test("AgentRuntime does not retry authentication failures by default", async () => {
  let calls = 0;
  const provider: ProviderAdapter = {
    id: "auth",
    async generate() {
      calls++;
      throw providerHttpError(403, "Forbidden");
    },
  };
  await assert.rejects(
    runtime(provider).runAgentTurn(
      "go",
      new InMemorySession("s1", process.cwd()),
      new AbortController().signal,
    ),
    /PROVIDER_AUTH_FAILED/,
  );
  assert.equal(calls, 1);
});

test("extension provider_retry hook can force a 403 retry or veto a 503 retry", async () => {
  let calls = 0;
  const provider: ProviderAdapter = {
    id: "forced",
    async generate() {
      calls++;
      if (calls === 1) throw providerHttpError(403, "Forbidden");
      return okResponse("ok");
    },
  };
  const seen: any[] = [];
  const events: any[] = [];
  const forcedRuntime = new AgentRuntime({
    provider,
    tools: [],
    retry: { baseDelayMs: 1, maxDelayMs: 1, jitter: false },
    onEvent: (event) => events.push(event),
    extensionDispatch: (event: string, payload: any) => {
      if (event === "provider_retry") {
        seen.push(payload);
        return [{ retry: true, delayMs: 0 }];
      }
      return [];
    },
  });
  const result = await forcedRuntime.runAgentTurn(
    "go",
    new InMemorySession("s1", process.cwd()),
    new AbortController().signal,
  );
  assert.equal(result, "ok");
  assert.equal(calls, 2);
  assert.equal(seen[0].decision.retry, false);
  assert.equal(seen[0].error.kind, "authentication");
  assert.equal(
    events.some(
      (event) => event.type === "provider_retry" && event.delayMs === 0,
    ),
    true,
  );

  let vetoedCalls = 0;
  const always503: ProviderAdapter = {
    id: "always-503",
    async generate() {
      vetoedCalls++;
      throw new ProviderError(
        "provider_internal",
        "PROVIDER_INVALID_RESPONSE: 503 busy",
        {
          status: 503,
        },
      );
    },
  };
  await assert.rejects(
    runtime(always503, (event: string) =>
      event === "provider_retry" ? [{ retry: false }] : [],
    ).runAgentTurn(
      "go",
      new InMemorySession("s2", process.cwd()),
      new AbortController().signal,
    ),
  );
  assert.equal(vetoedCalls, 1);
});
