import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { listModelsForProvider } from "../../dist/providers/catalog.js";
import { OpenAICompatibleAdapter } from "../../dist/providers/openai-compatible.js";
import { GeminiAdapter } from "../../dist/providers/gemini.js";
import { OllamaAdapter } from "../../dist/providers/ollama.js";

async function withServer(
  handler: (req: any, res: any) => void,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("OpenAI-compatible listModels returns empty on discovery failure", async () => {
  await withServer(
    (_req, res) => {
      res.writeHead(500);
      res.end("error");
    },
    async (baseUrl) => {
      const adapter = new OpenAICompatibleAdapter({
        id: "test",
        baseUrl: `${baseUrl}/v1`,
        model: "test-model",
      });
      assert.deepEqual(await adapter.listModels(), []);
    },
  );
});

test("OpenAI-compatible listModels waits past the metadata probe timeout", async () => {
  await withServer(
    (_req, res) => {
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "slow-model" }] }));
      }, 1800);
    },
    async (baseUrl) => {
      const adapter = new OpenAICompatibleAdapter({
        id: "test",
        baseUrl: `${baseUrl}/v1`,
        model: "test-model",
      });
      assert.deepEqual(await adapter.listModels(), ["slow-model"]);
    },
  );
});

test("Gemini listModels returns empty on discovery failure", async () => {
  await withServer(
    (_req, res) => {
      res.writeHead(500);
      res.end("error");
    },
    async (baseUrl) => {
      const adapter = new GeminiAdapter({
        id: "test",
        baseUrl,
        model: "test-model",
        apiKey: "test-key",
      });
      assert.deepEqual(await adapter.listModels(), []);
    },
  );
});

test("Ollama listModels returns empty on discovery failure", async () => {
  await withServer(
    (_req, res) => {
      res.writeHead(500);
      res.end("error");
    },
    async (baseUrl) => {
      const adapter = new OllamaAdapter({
        id: "test",
        baseUrl,
        model: "test-model",
      });
      assert.deepEqual(await adapter.listModels(), []);
    },
  );
});

test("listModelsForProvider returns empty when the provider rejects discovery", async () => {
  await withServer(
    (_req, res) => {
      res.writeHead(500);
      res.end("error");
    },
    async (baseUrl) => {
      const config = {
        defaultProvider: "local",
        providers: {
          local: {
            type: "openai-compatible",
            baseUrl: `${baseUrl}/v1`,
            model: "test-model",
            apiKey: "test-key",
          },
        },
      } as any;
      assert.deepEqual(await listModelsForProvider(config, "local"), []);
    },
  );
});
