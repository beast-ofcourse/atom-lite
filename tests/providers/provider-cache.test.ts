// Pins the provider cache-affinity contract: a session key reaches only hosts
// that document it (or a provider that explicitly configures it), so a strict
// server never sees an unknown field and a routed gateway can keep one
// conversation on one shard.
import { test } from "node:test";
import assert from "node:assert/strict";
import { OpenAICompatibleAdapter } from "../../dist/providers/openai-compatible.js";

interface Seen {
  url: string;
  headers: Record<string, string>;
  body: any;
}

async function capture(
  make: () => OpenAICompatibleAdapter,
): Promise<Seen> {
  const seen: Seen = { url: "", headers: {}, body: undefined };
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: any, init: any) => {
    seen.url = String(url);
    seen.headers = Object.fromEntries(
      Object.entries(init?.headers ?? {}).map(([k, v]) => [
        k.toLowerCase(),
        String(v),
      ]),
    );
    seen.body = JSON.parse(String(init?.body ?? "{}"));
    return new Response(
      JSON.stringify({ choices: [{ message: { content: "ok" } }] }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
  try {
    const adapter = make();
    await adapter.generate({
      model: "m",
      sessionId: "sess-123",
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    });
  } finally {
    globalThis.fetch = original;
  }
  return seen;
}

test("unknown hosts receive no session affinity by default", async () => {
  const seen = await capture(
    () =>
      new OpenAICompatibleAdapter({
        id: "custom",
        baseUrl: "http://127.0.0.1:1234/v1",
        model: "m",
      }),
  );
  assert.equal(seen.headers["x-session-id"], undefined);
  assert.equal(seen.body.prompt_cache_key, undefined);
});

test("configured session header and body key are sent with the session id", async () => {
  const seen = await capture(
    () =>
      new OpenAICompatibleAdapter({
        id: "custom",
        baseUrl: "http://127.0.0.1:1234/v1",
        model: "m",
        cache: { sessionHeader: "X-Route-Key", sessionKey: "cache_key" },
      }),
  );
  assert.equal(seen.headers["x-route-key"], "sess-123");
  assert.equal(seen.body.cache_key, "sess-123");
});

test("OpenRouter and OpenAI hosts keep their documented affinity", async () => {
  const routerSeen = await capture(
    () =>
      new OpenAICompatibleAdapter({
        id: "or",
        baseUrl: "https://openrouter.ai/api/v1",
        model: "m",
      }),
  );
  const openaiSeen = await capture(
    () =>
      new OpenAICompatibleAdapter({
        id: "oa",
        baseUrl: "https://api.openai.com/v1",
        model: "m",
      }),
  );
  assert.equal(routerSeen.headers["x-session-id"], "sess-123");
  assert.equal(openaiSeen.body.prompt_cache_key, "sess-123");
});

test("a configured lifetime is exposed for the warmer", () => {
  const adapter = new OpenAICompatibleAdapter({
    id: "custom",
    baseUrl: "http://127.0.0.1:1234/v1",
    model: "m",
    cache: { ttl: "1h" },
  });
  assert.equal(adapter.cacheTtlMs, 3_600_000);
  const none = new OpenAICompatibleAdapter({
    id: "plain",
    baseUrl: "http://127.0.0.1:1234/v1",
    model: "m",
  });
  assert.equal(none.cacheTtlMs, undefined);
});
