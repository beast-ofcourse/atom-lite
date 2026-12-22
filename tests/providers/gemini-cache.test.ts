// Pins the Gemini cached-content contract: a configured cached-content
// resource name is sent as the top-level `cachedContent` field on both
// generateContent and streamGenerateContent requests, an unconfigured
// adapter sends no such field, and a configured lifetime is exposed as
// cacheTtlMs for the warmer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { GeminiAdapter } from "../../dist/providers/gemini.js";
import type { ModelRequest, ProviderCacheConfig } from "../../dist/types.js";

async function withServer(
  handler: (req: any, res: any) => void,
  fn: (port: number) => Promise<void>,
): Promise<void> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  try {
    await fn(port);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const request: ModelRequest = {
  model: "m",
  messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
};

async function sentBody(
  cache: ProviderCacheConfig | undefined,
  mode: "generate" | "stream",
): Promise<any> {
  let body: any;
  await withServer(
    (req, res) => {
      let raw = "";
      req.on("data", (chunk: Buffer) => (raw += chunk.toString()));
      req.on("end", () => {
        body = JSON.parse(raw);
        if (mode === "stream") {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(
            'data: {"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}\n\n',
          );
        } else {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              candidates: [
                { content: { parts: [{ text: "ok" }] }, finishReason: "STOP" },
              ],
            }),
          );
        }
      });
    },
    async (port) => {
      const adapter = new GeminiAdapter({
        id: "t",
        baseUrl: `http://127.0.0.1:${port}`,
        model: "m",
        apiKey: "key",
        cache,
      });
      if (mode === "stream") {
        for await (const _event of adapter.stream(request));
      } else {
        await adapter.generate(request);
      }
    },
  );
  return body;
}

test("a configured cached content is sent on generate and stream", async () => {
  for (const mode of ["generate", "stream"] as const) {
    const body = await sentBody(
      { cachedContent: "cachedContents/abc123" },
      mode,
    );
    assert.equal(body.cachedContent, "cachedContents/abc123", mode);
  }
});

test("unconfigured requests send no cached content field", async () => {
  for (const mode of ["generate", "stream"] as const) {
    const body = await sentBody(undefined, mode);
    assert.ok(!("cachedContent" in body), mode);
  }
});

test("a configured lifetime is exposed for the warmer", () => {
  const withTtl = new GeminiAdapter({
    id: "t",
    baseUrl: "http://127.0.0.1:9",
    model: "m",
    apiKey: "key",
    cache: { ttl: "1h" },
  });
  assert.equal(withTtl.cacheTtlMs, 3_600_000);
  const withoutTtl = new GeminiAdapter({
    id: "t",
    baseUrl: "http://127.0.0.1:9",
    model: "m",
    apiKey: "key",
  });
  assert.equal(withoutTtl.cacheTtlMs, undefined);
});

test("the exposed cache profile contains only what Gemini applies", () => {
  const adapter = new GeminiAdapter({
    id: "t",
    baseUrl: "http://127.0.0.1:9",
    model: "m",
    apiKey: "key",
    cache: {
      sessionHeader: "X-Session-Id",
      sessionKey: "prompt_cache_key",
      markers: "anthropic",
      cachedContent: "cachedContents/abc",
      ttl: "1h",
      warming: true,
    },
    modelCache: { ttl: "24h" },
  });
  assert.deepEqual(adapter.cacheProfile, {
    cachedContent: "cachedContents/abc",
    ttl: "24h",
    warming: true,
  });
  assert.equal(adapter.cacheTtlMs, 86_400_000);
});
