import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { AnthropicAdapter } from "../../dist/providers/anthropic.js";

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

function mockFetch(handler: (url: string, init?: RequestInit) => Response) {
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => handler(String(input), init)) as typeof fetch;
}

const request = {
  model: "claude-test",
  messages: [
    { role: "system", content: "sys" },
    { role: "user", content: [{ type: "text", text: "hi" }] },
    {
      role: "assistant",
      content: [{ type: "text", text: "calling" }],
      toolCalls: [{ id: "toolu_0", name: "read", arguments: { path: "a" } }],
    },
    { role: "tool", toolCallId: "toolu_0", name: "read", content: "file" },
  ],
  tools: [
    {
      name: "read",
      description: "read a file",
      parameters: { type: "object", properties: { path: { type: "string" } } },
    },
  ],
  signal: new AbortController().signal,
};

test("anthropic generate maps messages, tools, usage and tool_use blocks", async () => {
  let seenUrl = "";
  let seenInit: RequestInit | undefined;
  mockFetch((url, init) => {
    seenUrl = url;
    seenInit = init;
    return new Response(
      JSON.stringify({
        id: "msg_1",
        type: "message",
        role: "assistant",
        content: [
          { type: "text", text: "hello" },
          {
            type: "tool_use",
            id: "toolu_1",
            name: "read",
            input: { path: "b" },
          },
        ],
        model: "claude-test",
        stop_reason: "tool_use",
        usage: {
          input_tokens: 42,
          cache_creation_input_tokens: 5,
          cache_read_input_tokens: 8,
          output_tokens: 10,
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  });
  const adapter = new AnthropicAdapter({
    id: "proto",
    model: "claude-test",
    apiKey: "sk-test",
    baseUrl: "https://api.example.com/anthropic",
  });
  const response = await adapter.generate(request as any);
  assert.equal(seenUrl, "https://api.example.com/anthropic/v1/messages");
  const headers = seenInit?.headers as Record<string, string>;
  assert.equal(headers["x-api-key"], "sk-test");
  assert.equal(headers["anthropic-version"], "2023-06-01");
  const body = JSON.parse(String(seenInit?.body));
  assert.equal(body.system, "sys");
  assert.equal(body.messages[0].role, "user");
  assert.equal(body.messages[1].role, "assistant");
  assert.equal(body.messages[1].content[1].type, "tool_use");
  assert.equal(body.messages[2].content[0].type, "tool_result");
  assert.equal(body.messages[2].content[0].tool_use_id, "toolu_0");
  assert.equal(body.tools[0].input_schema.type, "object");
  assert.equal(response.finishReason, "tool_calls");
  assert.deepEqual(response.toolCalls, [
    { id: "toolu_1", name: "read", arguments: { path: "b" } },
  ]);
  assert.deepEqual(response.usage, {
    input: 42,
    output: 10,
    total: 65,
    cacheRead: 8,
    cacheWrite: 5,
  });
  assert.deepEqual(response.message.content, [{ type: "text", text: "hello" }]);
});

test("anthropic generate sends the request model instead of the adapter default", async () => {
  let seenInit: RequestInit | undefined;
  mockFetch((_url, init) => {
    seenInit = init;
    return new Response(
      JSON.stringify({
        content: [{ type: "text", text: "ok" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  });
  const adapter = new AnthropicAdapter({
    id: "proto",
    model: "claude-active",
    apiKey: "sk-test",
    baseUrl: "https://api.example.com/anthropic",
  });
  await adapter.generate({ ...request, model: "claude-summary" } as any);
  const body = JSON.parse(String(seenInit?.body));
  assert.equal(body.model, "claude-summary");
});

test("anthropic stream parses a plain JSON response when SSE is absent", async () => {
  mockFetch(
    () =>
      new Response(
        JSON.stringify({
          id: "msg_1",
          type: "message",
          role: "assistant",
          content: [
            { type: "thinking", thinking: "plan" },
            { type: "text", text: "hello" },
            {
              type: "tool_use",
              id: "toolu_1",
              name: "read",
              input: { path: "a" },
            },
          ],
          stop_reason: "tool_use",
          usage: { input_tokens: 4, output_tokens: 6 },
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      ),
  );
  const adapter = new AnthropicAdapter({
    id: "proto",
    model: "claude-test",
    apiKey: "sk-test",
    baseUrl: "https://api.example.com/anthropic",
  });
  const events = [];
  for await (const event of adapter.stream(request as any)) {
    events.push(event);
  }
  assert.deepEqual(
    events.filter((e) => e.type === "thinking"),
    [{ type: "thinking", text: "plan" }],
  );
  assert.deepEqual(
    events.filter((e) => e.type === "text"),
    [{ type: "text", text: "hello" }],
  );
  const done = events.find((e) => e.type === "done");
  assert.ok(done && done.type === "done");
  assert.equal(done.response.finishReason, "tool_calls");
  assert.deepEqual(done.response.toolCalls, [
    { id: "toolu_1", name: "read", arguments: { path: "a" } },
  ]);
  assert.deepEqual(done.response.usage, {
    input: 4,
    output: 6,
    total: 10,
  });
});

test("anthropic stream emits text deltas and assembles tool calls and usage", async () => {
  const sse = [
    'data: {"type":"message_start","message":{"usage":{"input_tokens":42,"cache_creation_input_tokens":5,"cache_read_input_tokens":8,"output_tokens":0}}}',
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}',
    'data: {"type":"content_block_stop","index":0}',
    'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"read","input":{}}}',
    'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\"a\\"}"}}',
    'data: {"type":"content_block_stop","index":1}',
    'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":10}}',
    'data: {"type":"message_stop"}',
    "",
  ].join("\n\n");
  mockFetch(
    () =>
      new Response(sse, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
  );
  const adapter = new AnthropicAdapter({
    id: "proto",
    model: "claude-test",
    apiKey: "sk-test",
    baseUrl: "https://api.example.com/anthropic/v1",
  });
  const events = [];
  for await (const event of adapter.stream(request as any)) {
    events.push(event);
  }
  assert.deepEqual(
    events.filter((e) => e.type === "text"),
    [{ type: "text", text: "hi" }],
  );
  const done = events.find((e) => e.type === "done");
  assert.ok(done && done.type === "done");
  assert.equal(done.response.finishReason, "tool_calls");
  assert.deepEqual(done.response.toolCalls, [
    { id: "toolu_1", name: "read", arguments: { path: "a" } },
  ]);
  assert.deepEqual(done.response.usage, {
    input: 42,
    output: 10,
    total: 65,
    cacheRead: 8,
    cacheWrite: 5,
  });
});
