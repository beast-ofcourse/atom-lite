import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  FinishReason,
  ModelRequest,
  ModelStreamEvent,
} from "../../dist/types.js";
import type { ProviderAdapter } from "../../dist/providers/types.js";
import { resolveFinishReason } from "../../dist/providers/finish-reason.js";
import { OpenAICompatibleAdapter } from "../../dist/providers/openai-compatible.js";
import { GeminiAdapter } from "../../dist/providers/gemini.js";
import { OllamaAdapter } from "../../dist/providers/ollama.js";
import { runModelTurn } from "../../dist/agent/model-turn.js";
import { retryDelayMs, withProviderRetry } from "../../dist/providers/retry.js";

async function withServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function request(options?: Record<string, unknown>): ModelRequest {
  return {
    model: "test-model",
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    options,
  };
}

async function streamEvents(
  provider: ProviderAdapter,
  modelRequest: ModelRequest,
): Promise<ModelStreamEvent[]> {
  const events: ModelStreamEvent[] = [];
  for await (const event of provider.stream!(modelRequest)) events.push(event);
  return events;
}

function doneResponse(events: ModelStreamEvent[]) {
  const done = events.find((event) => event.type === "done");
  assert.ok(done && done.type === "done", "emits a done event");
  return done.response;
}

test(
  "OpenAI-compatible stream rejects when a started stream stays idle",
  { timeout: 1900 },
  async () => {
    await withServer(
      (_req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
      },
      async (baseUrl) => {
        const adapter = new OpenAICompatibleAdapter({
          id: "test",
          baseUrl,
          model: "test-model",
        });
        await assert.rejects(
          streamEvents(adapter, request({ streamIdleMs: 250 })),
          /PROVIDER_STREAM_IDLE_TIMEOUT/,
        );
      },
    );
  },
);

test(
  "OpenAI-compatible stream marks EOF without DONE or finish_reason as error",
  { timeout: 1900 },
  async () => {
    await withServer(
      (_req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
      },
      async (baseUrl) => {
        const adapter = new OpenAICompatibleAdapter({
          id: "test",
          baseUrl,
          model: "test-model",
        });
        const response = doneResponse(await streamEvents(adapter, request()));
        assert.equal(response.finishReason, "error");
      },
    );
  },
);

test(
  "Ollama stream marks EOF without a done chunk as error",
  { timeout: 1900 },
  async () => {
    await withServer(
      (_req, res) => {
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        res.end('{"message":{"content":"partial"},"done":false}\n');
      },
      async (baseUrl) => {
        const adapter = new OllamaAdapter({
          id: "ollama",
          model: "test-model",
          baseUrl,
        });
        const response = doneResponse(await streamEvents(adapter, request()));
        assert.equal(response.finishReason, "error");
      },
    );
  },
);

test(
  "Gemini SAFETY finish returns done error instead of throwing",
  { timeout: 1900 },
  async () => {
    await withServer(
      (_req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          'data: {"candidates":[{"content":{"parts":[{"text":"partial"}]},"finishReason":"SAFETY"}]}\n\n',
        );
      },
      async (baseUrl) => {
        const adapter = new GeminiAdapter({
          id: "gemini",
          model: "test-model",
          apiKey: "test-key",
          baseUrl,
        });
        const events = await streamEvents(adapter, request());
        const response = doneResponse(events);
        assert.equal(response.finishReason, "error");
      },
    );
  },
);

test("retryDelayMs honors Retry-After up to 15 minutes", () => {
  const res60 = {
    headers: { get: (name: string) => (name === "retry-after" ? "60" : null) },
  } as Parameters<typeof retryDelayMs>[0];
  assert.equal(retryDelayMs(res60, 0, 500), 60_000);
  const res5 = {
    headers: { get: (name: string) => (name === "retry-after" ? "5" : null) },
  } as Parameters<typeof retryDelayMs>[0];
  assert.equal(retryDelayMs(res5, 0, 500), 5_000);
  const resLong = {
    headers: {
      get: (name: string) => (name === "retry-after" ? "99999" : null),
    },
  } as Parameters<typeof retryDelayMs>[0];
  assert.equal(retryDelayMs(resLong, 0, 500), 900_000);
});

// Reason: spec — measured Kilo free-lane occupancy is tens of seconds, so a
// 429 without Retry-After backs off seconds, not milliseconds; an explicit
// Retry-After still wins, and non-429 statuses keep the fast path.
test("retryDelayMs floors 429 backoff at seconds without Retry-After", () => {
  const noHeader = {
    status: 429,
    headers: { get: () => null },
  } as unknown as Parameters<typeof retryDelayMs>[0];
  assert.equal(retryDelayMs(noHeader, 0, 500), 5_000);
  assert.equal(retryDelayMs(noHeader, 1, 500), 10_000);

  const shortRa = {
    status: 429,
    headers: { get: (name: string) => (name === "retry-after" ? "2" : null) },
  } as unknown as Parameters<typeof retryDelayMs>[0];
  assert.equal(retryDelayMs(shortRa, 0, 500), 2_000);

  const serverError = {
    status: 500,
    headers: { get: () => null },
  } as unknown as Parameters<typeof retryDelayMs>[0];
  assert.equal(retryDelayMs(serverError, 0, 500), 500);
});

function delayedStreamServer(delayMs: number) {
  let requests = 0;
  const handler = (req: IncomingMessage, res: ServerResponse) => {
    requests++;
    const timer = setTimeout(() => {
      try {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n',
        );
      } catch {
        // Client already aborted this attempt.
      }
    }, delayMs);
    req.on("close", () => clearTimeout(timer));
  };
  return { handler, requests: () => requests };
}

test(
  "stream header wait honors streamIdleMs budget instead of a fixed 30s",
  { timeout: 8000 },
  async () => {
    const slow = delayedStreamServer(250);
    await withServer(slow.handler, async (baseUrl) => {
      const adapter = new OpenAICompatibleAdapter({
        id: "test",
        baseUrl,
        model: "test-model",
      });
      const retries: unknown[] = [];
      await assert.rejects(
        streamEvents(adapter, {
          ...request({ streamIdleMs: 50 }),
          onRetry: (info) => retries.push(info),
        }),
        /PROVIDER_CONNECTION_FAILED/,
      );
      assert.equal(slow.requests(), 1);
      assert.equal(retries.length, 0);
    });
  },
);

test(
  "slow headers within the idle budget succeed without retrying",
  { timeout: 8000 },
  async () => {
    const slow = delayedStreamServer(150);
    await withServer(slow.handler, async (baseUrl) => {
      const adapter = new OpenAICompatibleAdapter({
        id: "test",
        baseUrl,
        model: "test-model",
      });
      const response = doneResponse(
        await streamEvents(adapter, request({ streamIdleMs: 2000 })),
      );
      assert.equal(response.finishReason, "stop");
      assert.equal(slow.requests(), 1);
    });
  },
);

test(
  "stream reports a provider retry before re-requesting after a 503",
  { timeout: 8000 },
  async () => {
    let requests = 0;
    await withServer(
      (_req, res) => {
        requests++;
        if (requests === 1) {
          res.writeHead(503, {
            "content-type": "application/json",
            "retry-after": "0",
          });
          res.end(JSON.stringify({ error: "service_overloaded" }));
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n',
        );
      },
      async (baseUrl) => {
        const adapter = new OpenAICompatibleAdapter({
          id: "test",
          baseUrl,
          model: "test-model",
        });
        const retries: Array<{ status?: number; delayMs: number }> = [];
        const events = await withProviderRetry(
          () =>
            streamEvents(adapter, {
              ...request(),
              onRetry: (info) => retries.push(info),
            }),
          {
            jitter: false,
            sleep: async () => {},
            onRetry: (info) => retries.push(info),
          },
        );
        const response = doneResponse(events);
        assert.equal(response.finishReason, "stop");
        assert.equal(requests, 2);
        assert.equal(retries.length, 1);
        assert.equal(retries[0].attempt, 1);
        assert.equal(retries[0].delayMs, 2000);
        assert.equal(retries[0].status, 503);
      },
    );
  },
);

test("resolveFinishReason maps provider terminal reasons", () => {
  const cases: Array<[unknown, boolean, FinishReason]> = [
    ["length", false, "length"],
    ["length", true, "length"],
    ["MAX_TOKENS", false, "length"],
    ["MAX_TOKENS", true, "length"],
    ["max_tokens", false, "length"],
    ["max_tokens", true, "length"],
    ["error", false, "error"],
    ["error", true, "error"],
    ["content_filter", false, "error"],
    ["content_filter", true, "error"],
    ["SAFETY", false, "error"],
    ["SAFETY", true, "error"],
    ["RECITATION", false, "error"],
    ["BLOCKLIST", true, "error"],
    ["PROHIBITED_CONTENT", false, "error"],
    ["SPII", true, "error"],
    ["OTHER", false, "error"],
    ["unknown_provider_reason", false, "error"],
    ["unknown_provider_reason", true, "error"],
    ["stop", false, "stop"],
    ["stop", true, "tool_calls"],
    ["STOP", false, "stop"],
    ["STOP", true, "tool_calls"],
    ["tool_calls", false, "stop"],
    ["tool_calls", true, "tool_calls"],
    ["function_call", false, "stop"],
    ["function_call", true, "tool_calls"],
    [null, false, "stop"],
    [null, true, "tool_calls"],
    [undefined, false, "stop"],
    [undefined, true, "tool_calls"],
    ["", false, "stop"],
    ["", true, "tool_calls"],
  ];
  for (const [reported, hasToolCalls, expected] of cases) {
    assert.equal(
      resolveFinishReason(reported, hasToolCalls),
      expected,
      `reported=${String(reported)} hasToolCalls=${hasToolCalls}`,
    );
  }
});

test(
  "model-turn preserves collected tool calls on a stream with no done event",
  { timeout: 1900 },
  async () => {
    const toolCall = { id: "c1", name: "read", arguments: { path: "a.txt" } };
    const provider: ProviderAdapter = {
      id: "no-done",
      async generate() {
        return {
          message: { role: "assistant", content: [] },
          toolCalls: [],
          finishReason: "stop",
        };
      },
      async *stream(): AsyncIterable<ModelStreamEvent> {
        yield { type: "tool_call", toolCall };
        yield { type: "text", text: "partial" };
      },
    };

    const events = [];
    for await (const event of runModelTurn({
      provider,
      model: "test-model",
      messages: [],
      tools: [],
      effort: "off",
      signal: new AbortController().signal,
    })) {
      events.push(event);
    }

    const final = events.find((event) => event.type === "final");
    assert.ok(final && final.type === "final");
    assert.equal(
      (final.response as { finishReason?: FinishReason }).finishReason,
      "error",
    );
    assert.deepEqual(final.response.toolCalls, [toolCall]);
    assert.deepEqual(final.response.message.toolCalls, [toolCall]);
  },
);
