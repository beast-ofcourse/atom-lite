// Contract: provider request serialization caching — wire fragments cached
// per message stamp must produce bodies identical to uncached conversion,
// honor host-hook rewrites of messages and tools made before the provider
// call, and never serve a stale fragment for mutated input. Pins the
// ticket-07 regression class: incremental serialization diverging from the
// wire format a fresh conversion would produce.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { OpenAICompatibleAdapter } from "../../dist/providers/openai-compatible.js";
import { GeminiAdapter } from "../../dist/providers/gemini.js";
import { OllamaAdapter } from "../../dist/providers/ollama.js";
import { serializeBody } from "../../dist/providers/serialization.js";
import type { Message } from "../../dist/types.js";

async function captureRaw(
  respond: (res: any, body: string) => void,
  run: (port: number) => Promise<void>,
): Promise<string[]> {
  const bodies: string[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      bodies.push(raw);
      respond(res, raw);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    await run(port);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  return bodies;
}

const jsonResponse =
  (value: unknown) =>
  (res: any): void => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(value));
  };

const openAIAdapter = (port: number) =>
  new OpenAICompatibleAdapter({
    id: "openai",
    baseUrl: `http://127.0.0.1:${port}`,
    model: "test-model",
  });
const geminiAdapter = (port: number) =>
  new GeminiAdapter({
    id: "gemini",
    baseUrl: `http://127.0.0.1:${port}`,
    model: "test-model",
    apiKey: "key",
  });
const ollamaAdapter = (port: number) =>
  new OllamaAdapter({
    id: "ollama",
    baseUrl: `http://127.0.0.1:${port}`,
    model: "test-model",
  });

function history(): Message[] {
  return [
    { role: "system", content: "Be terse." },
    {
      role: "user",
      content: [
        { type: "text", text: "look" },
        { type: "image", data: "QUJD", mime: "image/png" },
      ],
    },
    {
      role: "assistant",
      content: [{ type: "text", text: "checking" }],
      toolCalls: [
        { id: "call_1", name: "read", arguments: { path: "a.txt", limit: 3 } },
      ],
    },
    {
      role: "tool",
      toolCallId: "call_1",
      name: "read",
      content: "file body",
      images: [{ data: "QUJD", mime: "image/jpeg" }],
    },
    { role: "user", content: [{ type: "text", text: "thanks" }] },
  ];
}

function toolDefs() {
  return [
    {
      name: "read",
      description: "Read a file",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    },
  ];
}

const wireParameters = {
  type: "object",
  properties: { path: { type: "string" } },
  required: ["path"],
};

test("OpenAI-compatible generate body is byte-identical across repeat calls", async () => {
  const bodies = await captureRaw(
    jsonResponse({ choices: [{ message: { content: "ok" } }] }),
    async (port) => {
      const adapter = openAIAdapter(port);
      const request = {
        model: "test-model",
        messages: history(),
        tools: toolDefs(),
      };
      await adapter.generate(request);
      await adapter.generate(request);
      // A second adapter instance assembles the same bytes with cold caches.
      await openAIAdapter(port).generate(request);
    },
  );
  const expected = JSON.stringify({
    model: "test-model",
    messages: [
      { role: "system", content: "Be terse." },
      {
        role: "user",
        content: [
          { type: "text", text: "look" },
          {
            type: "image_url",
            image_url: { url: "data:image/png;base64,QUJD" },
          },
        ],
      },
      {
        role: "assistant",
        content: "checking",
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: {
              name: "read",
              arguments: '{"path":"a.txt","limit":3}',
            },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: "call_1",
        content: [
          { type: "text", text: "file body" },
          {
            type: "image_url",
            image_url: { url: "data:image/jpeg;base64,QUJD" },
          },
        ],
      },
      { role: "user", content: "thanks" },
    ],
    stream: false,
    tools: [
      {
        type: "function",
        function: {
          name: "read",
          description: "Read a file",
          parameters: wireParameters,
        },
      },
    ],
  });
  assert.deepEqual(bodies, [expected, expected, expected]);
});

test("OpenAI-compatible stream body keeps stream_options byte order", async () => {
  const bodies = await captureRaw(
    (res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n',
      );
    },
    async (port) => {
      const adapter = openAIAdapter(port);
      const request = {
        model: "test-model",
        messages: [
          {
            role: "user" as const,
            content: [{ type: "text" as const, text: "hi" }],
          },
        ],
        tools: toolDefs(),
      };
      for await (const _ of adapter.stream(request)) {
      }
      for await (const _ of adapter.stream(request)) {
      }
    },
  );
  const expected = JSON.stringify({
    model: "test-model",
    messages: [{ role: "user", content: "hi" }],
    stream: true,
    stream_options: { include_usage: true },
    tools: [
      {
        type: "function",
        function: {
          name: "read",
          description: "Read a file",
          parameters: wireParameters,
        },
      },
    ],
  });
  assert.deepEqual(bodies, [expected, expected]);
});

test("OpenAI-compatible stream retry without stream_options matches uncached bytes", async () => {
  const bodies = await captureRaw(
    (res, raw) => {
      if (raw.includes('"stream_options"')) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "stream_options is unsupported" }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n',
      );
    },
    async (port) => {
      const adapter = openAIAdapter(port);
      for await (const _ of adapter.stream({
        model: "test-model",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      })) {
      }
    },
  );
  const withOptions = JSON.stringify({
    model: "test-model",
    messages: [{ role: "user", content: "hi" }],
    stream: true,
    stream_options: { include_usage: true },
  });
  const withoutOptions = JSON.stringify({
    model: "test-model",
    messages: [{ role: "user", content: "hi" }],
    stream: true,
  });
  assert.deepEqual(bodies, [withOptions, withoutOptions]);
});

test("OpenAI-compatible body honors options and variant overlay bytes", async () => {
  const bodies = await captureRaw(
    jsonResponse({ choices: [{ message: { content: "ok" } }] }),
    async (port) => {
      const adapter = openAIAdapter(port);
      const request = {
        model: "test-model",
        messages: [
          {
            role: "user" as const,
            content: [{ type: "text" as const, text: "hi" }],
          },
        ],
        options: { temperature: 0.2, effort: "low" },
        variant: {
          id: "high",
          settings: { reasoningEffort: "high" },
          body: { top_p: 0.4 },
        },
      };
      await adapter.generate(request);
      await adapter.generate(request);
    },
  );
  const expected = JSON.stringify({
    model: "test-model",
    messages: [{ role: "user", content: "hi" }],
    stream: false,
    temperature: 0.2,
    reasoning_effort: "high",
    top_p: 0.4,
  });
  assert.deepEqual(bodies, [expected, expected]);
});

test("Gemini body is byte-identical across repeat calls", async () => {
  const bodies = await captureRaw(
    jsonResponse({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }),
    async (port) => {
      const adapter = geminiAdapter(port);
      const request = {
        model: "test-model",
        messages: history(),
        tools: toolDefs(),
      };
      await adapter.generate(request);
      await adapter.generate(request);
      await geminiAdapter(port).generate(request);
    },
  );
  const expected = JSON.stringify({
    contents: [
      {
        role: "user",
        parts: [
          { text: "look" },
          { inlineData: { mimeType: "image/png", data: "QUJD" } },
        ],
      },
      {
        role: "model",
        parts: [
          { text: "checking" },
          {
            functionCall: {
              name: "read",
              args: { path: "a.txt", limit: 3 },
            },
          },
        ],
      },
      {
        role: "function",
        parts: [
          {
            functionResponse: {
              name: "read",
              response: { result: "file body" },
            },
          },
          { inlineData: { mimeType: "image/jpeg", data: "QUJD" } },
        ],
      },
      { role: "user", parts: [{ text: "thanks" }] },
    ],
    systemInstruction: { parts: [{ text: "Be terse." }] },
    tools: [
      {
        functionDeclarations: [
          {
            name: "read",
            description: "Read a file",
            parameters: wireParameters,
          },
        ],
      },
    ],
  });
  assert.deepEqual(bodies, [expected, expected, expected]);
});

test("Gemini variant overlay deep-merges generationConfig bytes", async () => {
  const bodies = await captureRaw(
    jsonResponse({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }),
    async (port) => {
      const adapter = geminiAdapter(port);
      const request = {
        model: "test-model",
        messages: [
          {
            role: "user" as const,
            content: [{ type: "text" as const, text: "hi" }],
          },
        ],
        variant: {
          id: "max",
          settings: { reasoningBudget: 8192 },
          body: { generationConfig: { topP: 0.5 } },
        },
      };
      await adapter.generate(request);
      await adapter.generate(request);
    },
  );
  const expected = JSON.stringify({
    contents: [{ role: "user", parts: [{ text: "hi" }] }],
    generationConfig: {
      thinkingConfig: { thinkingBudget: 8192 },
      topP: 0.5,
    },
  });
  assert.deepEqual(bodies, [expected, expected]);
});

test("Ollama body is byte-identical across repeat calls", async () => {
  const bodies = await captureRaw(
    jsonResponse({ message: { role: "assistant", content: "ok" }, done: true }),
    async (port) => {
      const adapter = ollamaAdapter(port);
      const request = {
        model: "test-model",
        messages: history(),
        tools: toolDefs(),
      };
      await adapter.generate(request);
      await adapter.generate(request);
      await ollamaAdapter(port).generate(request);
    },
  );
  const expected = JSON.stringify({
    model: "test-model",
    messages: [
      { role: "system", content: "Be terse." },
      { role: "user", content: "look", images: ["QUJD"] },
      {
        role: "assistant",
        content: "checking",
        tool_calls: [
          {
            function: {
              name: "read",
              arguments: { path: "a.txt", limit: 3 },
            },
          },
        ],
      },
      {
        role: "tool",
        content: "file body",
        tool_name: "read",
        tool_call_id: "call_1",
        images: ["QUJD"],
      },
      { role: "user", content: "thanks" },
    ],
    stream: false,
    tools: [
      {
        type: "function",
        function: {
          name: "read",
          description: "Read a file",
          parameters: wireParameters,
        },
      },
    ],
  });
  assert.deepEqual(bodies, [expected, expected, expected]);
});

test("Ollama variant overlay bytes keep merged options order", async () => {
  const bodies = await captureRaw(
    jsonResponse({ message: { role: "assistant", content: "ok" }, done: true }),
    async (port) => {
      const adapter = new OllamaAdapter({
        id: "ollama",
        baseUrl: `http://127.0.0.1:${port}`,
        model: "test-model",
        options: { num_ctx: 4096 },
      });
      const request = {
        model: "test-model",
        messages: [
          {
            role: "user" as const,
            content: [{ type: "text" as const, text: "hi" }],
          },
        ],
        variant: {
          id: "none",
          settings: { reasoning: false },
          body: { options: { temperature: 0.1 }, keep_alive: "5m" },
        },
      };
      await adapter.generate(request);
      await adapter.generate(request);
    },
  );
  const expected = JSON.stringify({
    model: "test-model",
    messages: [{ role: "user", content: "hi" }],
    stream: false,
    options: { num_ctx: 4096, temperature: 0.1 },
    think: false,
    keep_alive: "5m",
  });
  assert.deepEqual(bodies, [expected, expected]);
});

test("in-place message, tool-call, and tool-definition mutations are reflected", async () => {
  const messages = history();
  const tools = toolDefs();
  const bodies = await captureRaw(
    jsonResponse({ choices: [{ message: { content: "ok" } }] }),
    async (port) => {
      const adapter = openAIAdapter(port);
      const request = { model: "test-model", messages, tools };
      await adapter.generate(request);
      // Simulate a host hook rewriting the outgoing request in place
      // between calls (same objects, mutated fields).
      const last = messages[messages.length - 1] as any;
      last.content[0].text = "changed";
      const assistant = messages[2] as any;
      assistant.toolCalls[0].arguments.path = "b.txt";
      tools[0].description = "Read files quietly";
      (tools[0].parameters as any).properties.extra = { type: "boolean" };
      messages.push({
        role: "user",
        content: [{ type: "text", text: "again" }],
      });
      await adapter.generate(request);
    },
  );
  assert.equal(bodies.length, 2);
  assert.ok(bodies[0].includes('"thanks"'));
  assert.ok(!bodies[0].includes('"changed"'));
  assert.ok(bodies[1].includes('"changed"'));
  assert.ok(bodies[1].includes('"{\\"path\\":\\"b.txt\\",\\"limit\\":3}"'));
  assert.ok(bodies[1].includes('"description":"Read files quietly"'));
  assert.ok(bodies[1].includes('"extra":{"type":"boolean"}'));
  assert.ok(bodies[1].includes('"again"'));
});

test("Gemini and Ollama reflect in-place mutations on the next call", async () => {
  const geminiMessages = history();
  const ollamaMessages = history();
  const geminiBodies = await captureRaw(
    jsonResponse({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }),
    async (port) => {
      const adapter = geminiAdapter(port);
      const request = {
        model: "test-model",
        messages: geminiMessages,
        tools: toolDefs(),
      };
      await adapter.generate(request);
      (geminiMessages[4] as any).content[0].text = "gemini changed";
      (geminiMessages[2] as any).toolCalls[0].arguments.path = "g.txt";
      await adapter.generate(request);
    },
  );
  assert.ok(geminiBodies[1].includes('"text":"gemini changed"'));
  assert.ok(geminiBodies[1].includes('"path":"g.txt"'));

  const ollamaBodies = await captureRaw(
    jsonResponse({ message: { role: "assistant", content: "ok" }, done: true }),
    async (port) => {
      const adapter = ollamaAdapter(port);
      const tools = toolDefs();
      const request = { model: "test-model", messages: ollamaMessages, tools };
      await adapter.generate(request);
      (ollamaMessages[1] as any).content[0].text = "ollama changed";
      tools[0].name = "read";
      (tools[0].parameters as any).required = ["path", "extra"];
      await adapter.generate(request);
    },
  );
  assert.ok(ollamaBodies[1].includes('"content":"ollama changed"'));
  assert.ok(ollamaBodies[1].includes('"required":["path","extra"]'));
});

test("serializeBody stays byte-identical to JSON.stringify under mutation", () => {
  const body: any = {
    model: "m",
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "yo", tool_calls: [{ id: "c1" }] },
    ],
    stream: true,
    stream_options: { include_usage: true },
    absent: undefined,
    list: [undefined, 1, "x"],
  };
  assert.equal(serializeBody(body), JSON.stringify(body));
  assert.equal(serializeBody(body), JSON.stringify(body));
  body.messages[0].content = "changed";
  body.messages.push({ role: "user", content: "more" });
  assert.equal(serializeBody(body), JSON.stringify(body));
  delete body.stream_options;
  assert.equal(serializeBody(body), JSON.stringify(body));
  body.toJSON = () => ({ fallback: true });
  assert.equal(serializeBody(body), JSON.stringify(body));
});

test("serializeBody matches JSON.stringify for non-object bodies", () => {
  assert.equal(serializeBody("text"), JSON.stringify("text"));
  assert.equal(
    serializeBody([1, undefined, { a: 1 }]),
    JSON.stringify([1, undefined, { a: 1 }]),
  );
  assert.equal(serializeBody(null), JSON.stringify(null));
});
