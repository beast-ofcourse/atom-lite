// Regression for M6: the Ollama adapter silently dropped image content parts
// and tool-message images (sending empty text) while still advertising vision.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  OllamaAdapter,
  type OllamaConfig,
} from "../../dist/providers/ollama.js";

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

function createAdapter(config: Partial<OllamaConfig> = {}): OllamaAdapter {
  return new OllamaAdapter({
    id: "local",
    model: "llava:13b",
    ...config,
  });
}

async function withShowServer(
  payload: unknown,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(payload));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("user image parts are forwarded as base64 Ollama images", () => {
  const adapter = createAdapter();
  const messages = [
    {
      role: "user",
      content: [
        { type: "text", text: "What is this? " },
        { type: "image", data: PNG, mime: "image/png" },
        { type: "text", text: "Describe it." },
      ],
    },
  ];

  assert.deepEqual((adapter as any).toOllamaMessages(messages), [
    {
      role: "user",
      content: "What is this? Describe it.",
      images: [PNG],
    },
  ]);
});

test("image data URLs are reduced to base64 and empty images are not injected", () => {
  const adapter = createAdapter();
  const messages = [
    {
      role: "user",
      content: [
        {
          type: "image",
          data: `data:image/png;base64,${PNG}`,
          mime: "image/png",
        },
        { type: "image", data: "", mime: "image/png" },
        { type: "image", mime: "image/png" },
        { type: "image", data: "data:image/png;base64,", mime: "image/png" },
      ],
    },
  ];

  assert.deepEqual((adapter as any).toOllamaMessages(messages), [
    { role: "user", content: "", images: [PNG] },
  ]);
});

test("multiple user images keep their order", () => {
  const adapter = createAdapter();
  const messages = [
    {
      role: "user",
      content: [
        { type: "image", data: "first", mime: "image/png" },
        { type: "text", text: "compare" },
        { type: "image", data: "second", mime: "image/jpeg" },
      ],
    },
  ];

  const [message] = (adapter as any).toOllamaMessages(messages);
  assert.deepEqual(message.images, ["first", "second"]);
  assert.equal(message.content, "compare");
});

test("tool message images are forwarded and text-only tool messages are unchanged", () => {
  const adapter = createAdapter();
  const messages = [
    {
      role: "tool",
      toolCallId: "call_1",
      name: "read",
      content: "screenshot",
      images: [{ data: PNG, mime: "image/png" }],
    },
    { role: "tool", toolCallId: "call_2", name: "grep", content: "match" },
  ];

  assert.deepEqual((adapter as any).toOllamaMessages(messages), [
    {
      role: "tool",
      content: "screenshot",
      tool_name: "read",
      tool_call_id: "call_1",
      images: [PNG],
    },
    {
      role: "tool",
      content: "match",
      tool_name: "grep",
      tool_call_id: "call_2",
    },
  ]);
});

test("text-only messages produce the exact pre-M6 payload", () => {
  const adapter = createAdapter();
  const messages = [
    { role: "system", content: "be terse" },
    { role: "user", content: [{ type: "text", text: "hello" }] },
    {
      role: "assistant",
      content: [{ type: "text", text: "hi" }],
      toolCalls: [{ id: "call_1", name: "read", arguments: { path: "a" } }],
    },
    { role: "tool", toolCallId: "call_1", name: "read", content: "data" },
  ];

  assert.deepEqual((adapter as any).toOllamaMessages(messages), [
    { role: "system", content: "be terse" },
    { role: "user", content: "hello" },
    {
      role: "assistant",
      content: "hi",
      tool_calls: [{ function: { name: "read", arguments: { path: "a" } } }],
    },
    {
      role: "tool",
      content: "data",
      tool_name: "read",
      tool_call_id: "call_1",
    },
  ]);
});

test("buildBody carries images and stays byte-identical for text-only requests", () => {
  const adapter = createAdapter();

  const imageBody = (adapter as any).buildBody(
    {
      model: "llava:13b",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "look" },
            { type: "image", data: PNG, mime: "image/png" },
          ],
        },
      ],
    },
    false,
  );
  assert.deepEqual(imageBody, {
    model: "llava:13b",
    messages: [{ role: "user", content: "look", images: [PNG] }],
    stream: false,
  });

  const textBody = (adapter as any).buildBody(
    {
      model: "llava:13b",
      messages: [{ role: "user", content: [{ type: "text", text: "look" }] }],
    },
    true,
  );
  assert.deepEqual(textBody, {
    model: "llava:13b",
    messages: [{ role: "user", content: "look" }],
    stream: true,
  });
});

test("getModelInfo reports the vision capability that image forwarding honors", async () => {
  await withShowServer(
    {
      model_info: { "llama.context_length": 131072 },
      capabilities: ["vision"],
    },
    async (baseUrl) => {
      const info = await createAdapter({ baseUrl }).getModelInfo();
      assert.equal(info?.supportsVision, true);
      assert.equal(info?.contextWindow, 131072);
    },
  );
});

test("getModelInfo does not advertise vision for a text-only model", async () => {
  await withShowServer(
    { model_info: {}, capabilities: ["completion"] },
    async (baseUrl) => {
      const info = await createAdapter({
        baseUrl,
        model: "llama-3.1",
      }).getModelInfo();
      assert.equal(info?.supportsVision, false);
    },
  );
});

test("getModelInfo keeps an explicit vision override over server capabilities", async () => {
  await withShowServer(
    { model_info: {}, capabilities: ["vision"] },
    async (baseUrl) => {
      const info = await createAdapter({
        baseUrl,
        supportsVision: false,
      }).getModelInfo();
      assert.equal(info?.supportsVision, false);
    },
  );
});

test("getModelInfo leaves vision unknown when the server reports no capabilities", async () => {
  await withShowServer({ model_info: {} }, async (baseUrl) => {
    const info = await createAdapter({
      baseUrl,
      model: "llama-3.1",
    }).getModelInfo();
    assert.equal(info?.supportsVision, undefined);
  });
});
