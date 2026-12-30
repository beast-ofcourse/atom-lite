// Contract: adapters honor the per-request model (for example a compaction
// summary model) instead of always using the adapter's configured model.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { GeminiAdapter } from "../../dist/providers/gemini.js";
import type { ModelRequest } from "../../dist/types.js";

async function withServer(
  handler: (req: any, res: any) => void,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const request: ModelRequest = {
  model: "summary-model",
  messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
};

test("Gemini uses the request model for generate and stream", async () => {
  const seenUrls: string[] = [];
  await withServer(
    (req, res) => {
      seenUrls.push(req.url ?? "");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          candidates: [
            { content: { parts: [{ text: "ok" }] }, finishReason: "STOP" },
          ],
        }),
      );
    },
    async (baseUrl) => {
      const adapter = new GeminiAdapter({
        id: "t",
        baseUrl,
        model: "configured-model",
        apiKey: "key",
      });
      await adapter.generate(request);
      for await (const _event of adapter.stream(request));
    },
  );
  assert.match(seenUrls[0], /\/models\/summary-model:generateContent/);
  assert.match(seenUrls[1], /\/models\/summary-model:streamGenerateContent/);
});
