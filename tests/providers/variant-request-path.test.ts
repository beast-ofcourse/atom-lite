import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { OpenAICompatibleAdapter } from "../../dist/providers/openai-compatible.js";
import { resolveModelCapabilities } from "../../dist/providers/model-catalog.js";
import { GeminiAdapter } from "../../dist/providers/gemini.js";
import { OllamaAdapter } from "../../dist/providers/ollama.js";
import type { ModelRequest } from "../../dist/types.js";

interface CapturedRequest {
  body: Record<string, any>;
  headers: Record<string, string | string[] | undefined>;
}

async function capture(
  respond: (res: any) => void,
  run: (port: number) => Promise<void>,
): Promise<CapturedRequest> {
  let captured: CapturedRequest | undefined;
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      captured = {
        body: JSON.parse(raw),
        headers: req.headers as Record<string, string | string[] | undefined>,
      };
      respond(res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    await run(port);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  assert.ok(captured, "provider sent a request");
  return captured;
}

const jsonResponse =
  (value: unknown) =>
  (res: any): void => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(value));
  };

const messages: ModelRequest["messages"] = [
  { role: "user", content: [{ type: "text", text: "hi" }] },
];

test("OpenAI-compatible turn sends the variant effort with generic overlays", async () => {
  const captured = await capture(
    jsonResponse({ choices: [{ message: { content: "ok" } }] }),
    async (port) => {
      const adapter = new OpenAICompatibleAdapter({
        id: "openai",
        baseUrl: `http://127.0.0.1:${port}`,
        model: "test-model",
      });
      await adapter.generate({
        model: "test-model",
        messages,
        options: { effort: "low" },
        variant: {
          id: "high",
          settings: { reasoningEffort: "xhigh" },
          headers: { "X-Variant": "high" },
          body: { nested: { fromVariant: true } },
        },
      });
    },
  );
  assert.equal(captured.body.reasoning_effort, "xhigh");
  assert.equal(captured.body.effort, undefined);
  assert.deepEqual(captured.body.nested, { fromVariant: true });
  assert.equal(captured.headers["x-variant"], "high");
});

test("a toggle-off variant overrides the legacy effort on OpenAI-compatible", async () => {
  const captured = await capture(
    jsonResponse({ choices: [{ message: { content: "ok" } }] }),
    async (port) => {
      const adapter = new OpenAICompatibleAdapter({
        id: "openai",
        baseUrl: `http://127.0.0.1:${port}`,
        model: "test-model",
      });
      await adapter.generate({
        model: "test-model",
        messages,
        options: { effort: "medium", reasoning: "medium" },
        variant: { id: "none", settings: { reasoning: false } },
      });
    },
  );
  assert.equal(captured.body.reasoning_effort, "none");
});

test("a toggle-on variant sends a real reasoning effort on OpenAI-compatible", async () => {
  const resolved = resolveModelCapabilities("acme", "acme-toggle", {
    override: {
      reasoning: true,
      reasoningOptions: [{ type: "toggle" }],
    },
  });
  const thinking = resolved.variants?.find(
    (variant) => variant.id === "thinking",
  );
  assert.ok(thinking);
  const captured = await capture(
    jsonResponse({ choices: [{ message: { content: "ok" } }] }),
    async (port) => {
      const adapter = new OpenAICompatibleAdapter({
        id: "openai",
        baseUrl: `http://127.0.0.1:${port}`,
        model: "test-model",
      });
      await adapter.generate({
        model: "test-model",
        messages,
        variant: thinking,
      });
    },
  );
  assert.equal(captured.body.reasoning_effort, "low");
});

test("a published effort list supplies the toggle-on default", async () => {
  const resolved = resolveModelCapabilities("acme", "acme-toggle-effort", {
    override: {
      reasoning: true,
      reasoningOptions: [
        { type: "toggle" },
        { type: "effort", values: ["high", "xhigh"] },
      ],
    },
  });
  const thinking = resolved.variants?.find(
    (variant) => variant.id === "thinking",
  );
  assert.ok(thinking);
  const captured = await capture(
    jsonResponse({ choices: [{ message: { content: "ok" } }] }),
    async (port) => {
      const adapter = new OpenAICompatibleAdapter({
        id: "openai",
        baseUrl: `http://127.0.0.1:${port}`,
        model: "test-model",
      });
      await adapter.generate({
        model: "test-model",
        messages,
        variant: thinking,
      });
    },
  );
  assert.equal(captured.body.reasoning_effort, "high");
});

test("OpenAI-compatible stream applies the variant overlay", async () => {
  const captured = await capture(
    (res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n',
      );
    },
    async (port) => {
      const adapter = new OpenAICompatibleAdapter({
        id: "openai",
        baseUrl: `http://127.0.0.1:${port}`,
        model: "test-model",
      });
      const events = [];
      for await (const event of adapter.stream({
        model: "test-model",
        messages,
        variant: {
          id: "high",
          settings: { reasoningEffort: "high" },
          headers: { "X-Variant": "stream-high" },
          body: { top_p: 0.4 },
        },
      })) {
        events.push(event);
      }
      assert.ok(events.length > 0);
    },
  );
  assert.equal(captured.body.reasoning_effort, "high");
  assert.equal(captured.body.top_p, 0.4);
  assert.equal(captured.headers["x-variant"], "stream-high");
});

test("Gemini turn sends the variant reasoning budget with generic overlays", async () => {
  const captured = await capture(
    jsonResponse({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }),
    async (port) => {
      const adapter = new GeminiAdapter({
        id: "gemini",
        baseUrl: `http://127.0.0.1:${port}`,
        model: "test-model",
        apiKey: "key",
      });
      await adapter.generate({
        model: "test-model",
        messages,
        variant: {
          id: "max",
          settings: { reasoningBudget: 8192 },
          headers: { "X-Variant": "max" },
          body: {
            generationConfig: { topP: 0.5 },
            custom: { deep: { enabled: true } },
          },
        },
      });
    },
  );
  assert.equal(
    captured.body.generationConfig.thinkingConfig.thinkingBudget,
    8192,
  );
  assert.equal(captured.body.generationConfig.topP, 0.5);
  assert.deepEqual(captured.body.custom, { deep: { enabled: true } });
  assert.equal(captured.headers["x-variant"], "max");
});

test("Gemini maps variant effort and toggle settings to a thinking budget", async () => {
  const budgetFor = async (
    settings: Record<string, unknown>,
  ): Promise<unknown> => {
    const captured = await capture(
      jsonResponse({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }),
      async (port) => {
        const adapter = new GeminiAdapter({
          id: "gemini",
          baseUrl: `http://127.0.0.1:${port}`,
          model: "test-model",
          apiKey: "key",
        });
        await adapter.generate({
          model: "test-model",
          messages,
          variant: { id: "chosen", settings },
        });
      },
    );
    return captured.body.generationConfig?.thinkingConfig?.thinkingBudget;
  };
  assert.equal(await budgetFor({ reasoningEffort: "high" }), 16384);
  assert.equal(await budgetFor({ reasoningEffort: "none" }), 0);
  assert.equal(await budgetFor({ reasoning: false }), 0);
  assert.equal(await budgetFor({ reasoning: true }), 4096);
});

test("Gemini keeps the legacy effort budget for config-only models", async () => {
  const captured = await capture(
    jsonResponse({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }),
    async (port) => {
      const adapter = new GeminiAdapter({
        id: "gemini",
        baseUrl: `http://127.0.0.1:${port}`,
        model: "test-model",
        apiKey: "key",
      });
      await adapter.generate({
        model: "test-model",
        messages,
        options: { effort: "low" },
      });
    },
  );
  assert.equal(
    captured.body.generationConfig.thinkingConfig.thinkingBudget,
    1024,
  );
});

test("Ollama turn sends the variant decision as the think flag with overlays", async () => {
  const captured = await capture(
    jsonResponse({ message: { role: "assistant", content: "ok" } }),
    async (port) => {
      const adapter = new OllamaAdapter({
        id: "ollama",
        baseUrl: `http://127.0.0.1:${port}`,
        model: "test-model",
      });
      await adapter.generate({
        model: "test-model",
        messages,
        variant: {
          id: "none",
          settings: { reasoning: false },
          headers: { "X-Variant": "none" },
          body: { options: { temperature: 0.1 }, keep_alive: "5m" },
        },
      });
    },
  );
  assert.equal(captured.body.think, false);
  assert.equal(captured.body.keep_alive, "5m");
  assert.equal(captured.body.options.temperature, 0.1);
  assert.equal(captured.headers["x-variant"], "none");
});

test("Ollama maps variant effort and budget to the think flag", async () => {
  const thinkFor = async (
    settings: Record<string, unknown>,
  ): Promise<unknown> => {
    const captured = await capture(
      jsonResponse({ message: { role: "assistant", content: "ok" } }),
      async (port) => {
        const adapter = new OllamaAdapter({
          id: "ollama",
          baseUrl: `http://127.0.0.1:${port}`,
          model: "test-model",
        });
        await adapter.generate({
          model: "test-model",
          messages,
          variant: { id: "chosen", settings },
        });
      },
    );
    return captured.body.think;
  };
  assert.equal(await thinkFor({ reasoningEffort: "high" }), true);
  assert.equal(await thinkFor({ reasoningEffort: "none" }), false);
  assert.equal(await thinkFor({ reasoningBudget: 4096 }), true);
});

test("Ollama keeps the legacy effort value for config-only models", async () => {
  const captured = await capture(
    jsonResponse({ message: { role: "assistant", content: "ok" } }),
    async (port) => {
      const adapter = new OllamaAdapter({
        id: "ollama",
        baseUrl: `http://127.0.0.1:${port}`,
        model: "test-model",
      });
      await adapter.generate({
        model: "test-model",
        messages,
        options: { effort: "medium" },
      });
    },
  );
  assert.equal(captured.body.think, "medium");
});
