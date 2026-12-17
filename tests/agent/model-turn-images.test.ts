import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { runModelTurn } from "../../dist/agent/model-turn.js";
import { OpenAICompatibleAdapter } from "../../dist/providers/openai-compatible.js";
import { GeminiAdapter } from "../../dist/providers/gemini.js";

const PNG = "iVBORw0KGgo=";
const PDF = "JVBERi0xLjQ=";

const toolImageHistory = (mime: string, data: string) => [
  {
    role: "assistant",
    content: [{ type: "text", text: "reading" }],
    toolCalls: [{ id: "call_1", name: "read", arguments: { path: "asset" } }],
  },
  {
    role: "tool",
    toolCallId: "call_1",
    name: "read",
    content: "file read",
    images: [{ data, mime }],
  },
  { role: "tool", toolCallId: "call_2", name: "grep", content: "match" },
];

class CapturingProvider {
  readonly id = "capture";
  readonly requests: any[] = [];

  async generate(request: any) {
    this.requests.push(request);
    return {
      message: {
        role: "assistant",
        content: [{ type: "text", text: "ok" }],
      },
      toolCalls: [],
      finishReason: "stop",
    };
  }
}

async function collect(messages: any[]): Promise<any> {
  const provider = new CapturingProvider();
  for await (const _event of runModelTurn({
    provider,
    model: "test-model",
    messages,
    tools: [],
    effort: "medium",
    signal: new AbortController().signal,
  })) {
    // Consume the turn so the provider request is observed.
  }
  return provider.requests[0];
}

async function withServer(
  handler: (body: any, res: any) => void,
  fn: (port: number) => Promise<void>,
): Promise<void> {
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => handler(JSON.parse(raw || "{}"), res));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  try {
    await fn(port);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

// Contract: providers reject media inside tool messages, so tool images move
// to a user message that follows the contiguous tool results.
test("tool images move to a user message after the tool results", async () => {
  const request = await collect(toolImageHistory("image/png", PNG));
  assert.deepEqual(request.messages, [
    {
      role: "assistant",
      content: [{ type: "text", text: "reading" }],
      toolCalls: [{ id: "call_1", name: "read", arguments: { path: "asset" } }],
    },
    { role: "tool", toolCallId: "call_1", name: "read", content: "file read" },
    { role: "tool", toolCallId: "call_2", name: "grep", content: "match" },
    {
      role: "user",
      content: [{ type: "image", data: PNG, mime: "image/png" }],
    },
  ]);
});

test("a history without tool images is passed through unchanged", async () => {
  const messages = [
    { role: "user", content: [{ type: "text", text: "hi" }] },
    { role: "tool", toolCallId: "call_1", name: "grep", content: "match" },
  ];
  const request = await collect(messages);
  assert.deepEqual(request.messages, messages);
});

// Gemini rejects consecutive user turns, so pending images join an adjacent
// user message rather than preceding it.
test("tool images merge into an adjacent user message", async () => {
  const request = await collect([
    {
      role: "tool",
      toolCallId: "call_1",
      name: "read",
      content: "file read",
      images: [{ data: PNG, mime: "image/png" }],
    },
    { role: "user", content: [{ type: "text", text: "steer" }] },
  ]);
  assert.deepEqual(request.messages, [
    { role: "tool", toolCallId: "call_1", name: "read", content: "file read" },
    {
      role: "user",
      content: [
        { type: "image", data: PNG, mime: "image/png" },
        { type: "text", text: "steer" },
      ],
    },
  ]);
});

test("OpenAI-compatible request carries tool images in a user message", async () => {
  let body: any;
  await withServer(
    (seen, res) => {
      body = seen;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "ok" } }] }));
    },
    async (port) => {
      const adapter = new OpenAICompatibleAdapter({
        id: "test",
        baseUrl: `http://127.0.0.1:${port}`,
        model: "test-model",
      });
      for await (const _event of runModelTurn({
        provider: adapter,
        model: "test-model",
        messages: toolImageHistory("image/png", PNG) as any,
        tools: [],
        effort: "medium",
        signal: new AbortController().signal,
      })) {
        // Consume the turn so the request body is captured.
      }
    },
  );
  assert.deepEqual(body.messages, [
    {
      role: "assistant",
      content: "reading",
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: { name: "read", arguments: '{"path":"asset"}' },
        },
      ],
    },
    { role: "tool", tool_call_id: "call_1", content: "file read" },
    { role: "tool", tool_call_id: "call_2", content: "match" },
    {
      role: "user",
      content: [
        {
          type: "image_url",
          image_url: { url: `data:image/png;base64,${PNG}` },
        },
      ],
    },
  ]);
});

test("OpenAI-compatible request sends a hoisted PDF as a file part", async () => {
  let body: any;
  await withServer(
    (seen, res) => {
      body = seen;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "ok" } }] }));
    },
    async (port) => {
      const adapter = new OpenAICompatibleAdapter({
        id: "test",
        baseUrl: `http://127.0.0.1:${port}`,
        model: "test-model",
      });
      for await (const _event of runModelTurn({
        provider: adapter,
        model: "test-model",
        messages: toolImageHistory("application/pdf", PDF) as any,
        tools: [],
        effort: "medium",
        signal: new AbortController().signal,
      })) {
        // Consume the turn so the request body is captured.
      }
    },
  );
  const user = body.messages.at(-1);
  assert.deepEqual(user, {
    role: "user",
    content: [
      {
        type: "file",
        file: {
          filename: "document.pdf",
          file_data: `data:application/pdf;base64,${PDF}`,
        },
      },
    ],
  });
});

test("Gemini request carries tool images in a user content after the function response", async () => {
  let body: any;
  await withServer(
    (seen, res) => {
      body = seen;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: "ok" }] } }],
        }),
      );
    },
    async (port) => {
      const adapter = new GeminiAdapter({
        id: "test",
        model: "gemini-test",
        apiKey: "test-key",
        baseUrl: `http://127.0.0.1:${port}`,
      });
      for await (const _event of runModelTurn({
        provider: adapter,
        model: "gemini-test",
        messages: toolImageHistory("image/png", PNG) as any,
        tools: [],
        effort: "medium",
        signal: new AbortController().signal,
      })) {
        // Consume the turn so the request body is captured.
      }
    },
  );
  assert.deepEqual(body.contents.at(-1), {
    role: "user",
    parts: [{ inlineData: { mimeType: "image/png", data: PNG } }],
  });
  assert.equal(body.contents.at(-2).role, "function");
});
