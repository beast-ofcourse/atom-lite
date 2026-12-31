import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRuntime } from "../../dist/agent/loop.js";
import type { AgentEvent } from "../../dist/agent/types.js";
import type { ProviderAdapter } from "../../dist/providers/types.js";
import type { ModelRequest, ModelResponse } from "../../dist/types.js";
import { InMemorySession } from "../../dist/sessions/store.js";
import { readTool } from "../../dist/tools/index.js";

function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "model-failure-"));
  writeFileSync(join(dir, "a.txt"), "hello\n");
  return dir;
}

class FailingAfterToolProvider implements ProviderAdapter {
  readonly id = "failing-after-tool";
  calls = 0;
  private readonly failure: Error;
  constructor(failure: Error) {
    this.failure = failure;
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.calls += 1;
    if (this.calls === 1) {
      return {
        message: {
          role: "assistant",
          content: undefined,
          toolCalls: [{ id: "c1", name: "read", arguments: { path: "a.txt" } }],
        },
        toolCalls: [{ id: "c1", name: "read", arguments: { path: "a.txt" } }],
        finishReason: "tool_calls",
        usage: { input: 10, output: 2 },
      };
    }
    throw this.failure;
  }
}

test("a failed final model call after a tool result persists an explicit error event", async () => {
  const dir = workspace();
  const failure = new Error("PROVIDER_HTTP_503: upstream unavailable");
  const provider = new FailingAfterToolProvider(failure);
  const s = new InMemorySession("s", dir);
  const events: AgentEvent[] = [];
  const runtime = new AgentRuntime({
    provider,
    model: "test-model",
    workspace: dir,
    tools: [readTool],
    retry: { maxRetries: 0 },
  });
  runtime.setEventSink((event) => events.push(event));

  await assert.rejects(
    runtime.runAgentTurn("check file", s, new AbortController().signal),
    /PROVIDER_HTTP_503/,
  );

  const errors = s.events.filter((e) => e.type === "model_error");
  assert.equal(
    errors.length,
    1,
    "one failed model call is recorded as an error",
  );
  assert.equal(errors[0].provider, provider.id);
  assert.equal(errors[0].model, "test-model");
  assert.match(String(errors[0].message), /PROVIDER_HTTP_503/);
  assert.equal(errors[0].retry, false);
  const timing = s.events.find((e) => e.type === "turn_timing");
  assert.ok(timing);
  assert.equal((timing.timing as any).modelCalls, 2);
  assert.equal((timing.timing as any).steps.length, 2);
  assert.equal((timing.timing as any).steps[1].firstTokenMs, null);
  assert.equal(s.events.filter((e) => e.type === "usage").length, 1);
  assert.notEqual(s.events.at(-1)?.type, "tool_result");
  assert.ok(
    s.events.findIndex((e) => e.type === "model_error") >
      s.events.findIndex((e) => e.type === "tool_result"),
    "error event follows the last tool_result",
  );
  assert.ok(events.some((e) => e.type === "model_error"));
});

test("empty model responses are recorded as errors and retried user messages are marked", async () => {
  const dir = workspace();
  let calls = 0;
  const provider: ProviderAdapter = {
    id: "empty-provider",
    async generate(): Promise<ModelResponse> {
      calls += 1;
      if (calls === 1) {
        return {
          message: { role: "assistant", content: [] },
          toolCalls: [],
          finishReason: "stop",
        };
      }
      return {
        message: {
          role: "assistant",
          content: [{ type: "text", text: "final answer" }],
        },
        toolCalls: [],
        finishReason: "stop",
        usage: { input: 5, output: 3 },
      };
    },
  };
  const s = new InMemorySession("s", dir);
  const runtime = new AgentRuntime({
    provider,
    workspace: dir,
    tools: [],
  });

  const result = await runtime.runAgentTurn(
    "same prompt",
    s,
    new AbortController().signal,
  );

  assert.equal(result, "final answer");
  const errors = s.events.filter((e) => e.type === "model_error");
  assert.equal(errors.length, 1, "empty response is recorded as a model error");
  assert.equal(errors[0].retry, true);
  assert.equal(errors[0].provider, provider.id);
  assert.match(String(errors[0].reason), /PROVIDER_EMPTY_RESPONSE/);
  const timing = s.events.find((e) => e.type === "turn_timing");
  assert.equal((timing?.timing as any).modelCalls, 2);
  assert.equal(s.events.filter((e) => e.type === "usage").length, 1);
});

test("resubmitting a prompt after a failed turn marks the replayed user message", async () => {
  const dir = workspace();
  let calls = 0;
  const provider: ProviderAdapter = {
    id: "flaky-provider",
    async generate(): Promise<ModelResponse> {
      calls += 1;
      if (calls === 1)
        throw new Error("PROVIDER_INVALID_RESPONSE: 502 bad gateway");
      return {
        message: {
          role: "assistant",
          content: [{ type: "text", text: "answer" }],
        },
        toolCalls: [],
        finishReason: "stop",
        usage: { input: 5, output: 1 },
      };
    },
  };
  const s = new InMemorySession("s", dir);
  const runtime = new AgentRuntime({
    provider,
    model: "flaky-model",
    workspace: dir,
    tools: [],
    retry: { maxRetries: 0 },
  });

  await assert.rejects(
    runtime.runAgentTurn("same prompt", s, new AbortController().signal),
    /502/,
  );
  const failedError = s.events.find((e) => e.type === "model_error");
  assert.ok(failedError);

  const result = await runtime.runAgentTurn(
    "same prompt",
    s,
    new AbortController().signal,
  );

  assert.equal(result, "answer");
  const retry = s.events.find((e) => e.type === "user_message_retry");
  assert.ok(retry, "the replayed prompt carries a retry marker");
  assert.equal(retry.retry_of, failedError.id);
});
