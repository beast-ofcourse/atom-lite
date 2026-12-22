// Pins the provider cache contract: a session key reaches only hosts that
// document it (or a provider that explicitly configures it), so a strict
// server never sees an unknown field and a routed gateway can keep one
// conversation on one shard; markers and lifetimes are placed only when
// declared.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema } from "../../dist/config/schema.js";
import { ContextManager } from "../../dist/context/manager.js";
import { SUMMARY_HEADINGS } from "../../dist/context/checkpoint.js";
import { createProvider } from "../../dist/providers/factory.js";
import {
  getPreset,
  materializeProviderConfig,
} from "../../dist/providers/catalog.js";
import { OpenAICompatibleAdapter } from "../../dist/providers/openai-compatible.js";
import { applyCacheMarkers } from "../../dist/providers/openai-compatible.js";
import type { UsageLedger, UsageRecord } from "../../dist/usage/ledger.js";

interface Seen {
  headers: Record<string, string>;
  body: any;
}

type AdapterConfig = ConstructorParameters<typeof OpenAICompatibleAdapter>[0];

const adapter = (overrides: Partial<AdapterConfig> = {}) =>
  new OpenAICompatibleAdapter({
    id: "custom",
    baseUrl: "http://127.0.0.1:1234/v1",
    model: "m",
    ...overrides,
  });

/** Run `fn` with fetch stubbed to record the outgoing request. */
async function withFetchStub(
  response: () => Response,
  fn: () => Promise<void>,
): Promise<Seen> {
  const seen: Seen = { headers: {}, body: undefined };
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url: any, init: any) => {
    seen.headers = Object.fromEntries(
      Object.entries(init?.headers ?? {}).map(([k, v]) => [
        k.toLowerCase(),
        String(v),
      ]),
    );
    seen.body = JSON.parse(String(init?.body ?? "{}"));
    return response();
  }) as typeof fetch;
  try {
    await fn();
  } finally {
    globalThis.fetch = original;
  }
  return seen;
}

const jsonResponse = () =>
  new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

const sseResponse = () =>
  new Response(
    [
      `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" } }] })}`,
      "",
      "data: [DONE]",
      "",
    ].join("\n"),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );

async function capture(
  instance: OpenAICompatibleAdapter,
  request: Partial<Parameters<OpenAICompatibleAdapter["generate"]>[0]> = {},
): Promise<Seen> {
  return withFetchStub(jsonResponse, async () => {
    await instance.generate({
      model: instance.model,
      sessionId: "sess-123",
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      ...request,
    });
  });
}

const markerParts = (body: any): any[] =>
  [
    ...(body.tools ?? []).map((tool: any) => tool.cache_control),
    ...(body.messages ?? []).flatMap((message: any) =>
      typeof message.content === "string"
        ? []
        : (message.content ?? []).map((part: any) => part.cache_control),
    ),
  ].filter(Boolean);

function configuredProvider(
  provider: Record<string, unknown>,
  model?: string,
): OpenAICompatibleAdapter {
  const config = ConfigSchema.parse({
    defaultProvider: "main",
    providers: {
      main: {
        type: "openai-compatible",
        baseUrl: "http://127.0.0.1:1234/v1",
        model: "m",
        ...provider,
      },
    },
  });
  return createProvider(config, "main", model) as OpenAICompatibleAdapter;
}

const withTools = {
  tools: [
    {
      name: "read",
      description: "read a file",
      parameters: { type: "object", properties: {} },
    },
    {
      name: "grep",
      description: "search",
      parameters: { type: "object", properties: {} },
    },
  ],
};

const conversation = {
  ...withTools,
  messages: [
    { role: "system", content: "STABLE SYSTEM" },
    { role: "user", content: [{ type: "text", text: "q1" }] },
    { role: "assistant", content: [{ type: "text", text: "a1" }] },
    { role: "user", content: [{ type: "text", text: "q2" }] },
  ],
};

test("unknown hosts receive no session affinity by default", async () => {
  const seen = await capture(adapter());
  assert.equal(seen.headers["x-session-id"], undefined);
  assert.equal(seen.body.prompt_cache_key, undefined);
});

test("configured session header and body key are sent with the session id", async () => {
  const seen = await capture(
    adapter({
      cache: { sessionHeader: "X-Route-Key", sessionKey: "cache_key" },
    }),
  );
  assert.equal(seen.headers["x-route-key"], "sess-123");
  assert.equal(seen.body.cache_key, "sess-123");
});

test("OpenRouter and OpenAI hosts keep their documented affinity", async () => {
  const routerSeen = await capture(
    adapter({ id: "or", baseUrl: "https://openrouter.ai/api/v1" }),
  );
  const openaiSeen = await capture(
    adapter({ id: "oa", baseUrl: "https://api.openai.com/v1" }),
  );
  assert.equal(routerSeen.headers["x-session-id"], "sess-123");
  assert.equal(routerSeen.body.prompt_cache_key, "sess-123");
  assert.equal(openaiSeen.body.prompt_cache_key, "sess-123");
});

test("a configured lifetime is exposed for the warmer", () => {
  assert.equal(adapter({ cache: { ttl: "1h" } }).cacheTtlMs, 3_600_000);
  assert.equal(adapter().cacheTtlMs, undefined);
});

test("no markers are sent unless the provider declares them", async () => {
  const seen = await capture(adapter(), withTools);
  assert.deepEqual(markerParts(seen.body), []);
});

test("anthropic markers land on the last tool, the system boundary, and the tail", async () => {
  const seen = await capture(
    adapter({ id: "claude", cache: { markers: "anthropic" } }),
    {
      ...withTools,
      messages: [
        { role: "system", content: "STABLE SYSTEM" },
        { role: "user", content: [{ type: "text", text: "q1" }] },
        { role: "assistant", content: [{ type: "text", text: "a1" }] },
        { role: "user", content: [{ type: "text", text: "q2" }] },
      ],
    },
  );

  assert.deepEqual(seen.body.tools[1].cache_control, { type: "ephemeral" });
  assert.equal(seen.body.tools[0].cache_control, undefined);
  // String system content is lifted to a part so the marker can attach.
  assert.deepEqual(seen.body.messages[0].content, [
    {
      type: "text",
      text: "STABLE SYSTEM",
      cache_control: { type: "ephemeral" },
    },
  ]);
  const tail = seen.body.messages.at(-1);
  assert.deepEqual(tail.content[0].cache_control, { type: "ephemeral" });
  assert.equal(seen.body.messages[1].content[0].cache_control, undefined);
});

test("markers carry the configured lifetime and stay within four breakpoints", async () => {
  const seen = await capture(
    adapter({ id: "claude", cache: { markers: "anthropic", ttl: "1h" } }),
    {
      ...withTools,
      messages: [
        { role: "system", content: "S1" },
        { role: "system", content: "S2" },
        { role: "user", content: [{ type: "text", text: "q1" }] },
        { role: "assistant", content: [{ type: "text", text: "a1" }] },
        { role: "user", content: [{ type: "text", text: "q2" }] },
      ],
    },
  );
  const markers = markerParts(seen.body);
  assert.ok(markers.length > 0 && markers.length <= 4, `got ${markers.length}`);
  for (const marker of markers) {
    assert.equal(marker.type, "ephemeral");
    assert.equal(marker.ttl, "1h");
  }
});

test("markers are placed on streaming requests too", async () => {
  const seen = await withFetchStub(sseResponse, async () => {
    const stream = adapter({
      id: "claude",
      cache: { markers: "anthropic" },
    }).stream({
      model: "m",
      messages: [
        { role: "system", content: "S" },
        { role: "user", content: [{ type: "text", text: "q" }] },
      ],
    });
    for await (const event of stream) void event;
  });
  const markers = markerParts(seen.body);
  assert.equal(markers.length, 2);
  for (const marker of markers) assert.equal(marker.type, "ephemeral");
});

test("volatile trailing system messages are not marked, and a null-content tail is safe", async () => {
  const seen = await capture(
    adapter({ id: "claude", cache: { markers: "anthropic" } }),
    {
      messages: [
        { role: "system", content: "STABLE SYSTEM" },
        { role: "user", content: [{ type: "text", text: "q1" }] },
        { role: "tool", toolCallId: "t1", content: "result" },
        { role: "system", content: "GOAL CHANGES EVERY STEP" },
        { role: "tool", toolCallId: "t2", content: "last result" },
      ],
    },
  );
  const systemMarkers = seen.body.messages
    .filter((message: any) => message.role === "system")
    .map((message: any) =>
      Array.isArray(message.content)
        ? message.content[0]?.cache_control
        : undefined,
    );
  assert.deepEqual(systemMarkers[0], { type: "ephemeral" });
  assert.equal(systemMarkers[1], undefined);
  assert.deepEqual(seen.body.messages.at(-1).content, [
    { type: "text", text: "last result", cache_control: { type: "ephemeral" } },
  ]);

  // An assistant tail with no text content must not throw.
  await capture(adapter({ id: "claude", cache: { markers: "anthropic" } }), {
    messages: [
      { role: "system", content: "S" },
      {
        role: "assistant",
        content: null,
        toolCalls: [{ id: "t1", name: "read", arguments: {} }] as any,
      },
    ],
  });
});

test("OpenAI hosts get the request-level lifetime when no markers are placed", async () => {
  const openaiSeen = await capture(
    adapter({
      id: "oa",
      baseUrl: "https://api.openai.com/v1",
      cache: { ttl: "24h" },
    }),
  );
  assert.equal(openaiSeen.body.prompt_cache_retention, "24h");
  assert.equal(openaiSeen.body.prompt_cache_options, undefined);

  const customSeen = await capture(adapter({ cache: { ttl: "1h" } }));
  assert.equal(customSeen.body.prompt_cache_retention, undefined);
  assert.equal(customSeen.body.prompt_cache_options, undefined);

  const otherOpenAI = await capture(
    adapter({
      id: "oa",
      baseUrl: "https://api.openai.com/v1",
      cache: { ttl: "1h" },
    }),
  );
  assert.equal(otherOpenAI.body.prompt_cache_retention, undefined);
  assert.deepEqual(otherOpenAI.body.prompt_cache_options, { ttl: "1h" });
});

test("OpenAI hosts send prompt_cache_key and no markers automatically", async () => {
  for (const baseUrl of [
    "https://api.openai.com/v1",
    "https://eu.api.openai.com/v1",
  ]) {
    const seen = await capture(adapter({ id: "oa", baseUrl }), conversation);
    assert.equal(seen.body.prompt_cache_key, "sess-123", baseUrl);
    assert.equal(seen.headers["x-session-id"], undefined, baseUrl);
    assert.deepEqual(markerParts(seen.body), [], baseUrl);
  }
});

test("Anthropic's OpenAI-compatible endpoint gets anthropic markers automatically", async () => {
  const seen = await capture(
    adapter({ id: "anthropic", baseUrl: "https://api.anthropic.com/v1" }),
    conversation,
  );
  assert.deepEqual(seen.body.tools[1].cache_control, { type: "ephemeral" });
  assert.deepEqual(seen.body.messages[0].content[0].cache_control, {
    type: "ephemeral",
  });
  assert.deepEqual(seen.body.messages.at(-1).content[0].cache_control, {
    type: "ephemeral",
  });
  assert.equal(seen.body.prompt_cache_key, undefined);
  assert.equal(seen.headers["x-session-id"], undefined);
});

test("OpenRouter uses a session header and model-family marker formats", async () => {
  const router = (model: string) =>
    adapter({
      id: "openrouter",
      baseUrl: "https://openrouter.ai/api/v1",
      model,
    });

  const anthropic = await capture(
    router("anthropic/claude-sonnet-4"),
    conversation,
  );
  assert.equal(anthropic.headers["x-session-id"], "sess-123");
  assert.equal(anthropic.body.prompt_cache_key, "sess-123");
  assert.deepEqual(anthropic.body.tools[1].cache_control, {
    type: "ephemeral",
  });
  assert.equal(markerParts(anthropic.body).length, 3);

  const alias = await capture(
    router("~anthropic/claude-sonnet-4"),
    conversation,
  );
  assert.equal(alias.headers["x-session-id"], "sess-123");
  assert.equal(alias.body.prompt_cache_key, "sess-123");
  assert.equal(markerParts(alias.body).length, 3);

  for (const model of ["qwen/qwen3-coder", "alibaba/qwen3-coder"]) {
    const qwen = await capture(router(model), conversation);
    assert.equal(qwen.headers["x-session-id"], "sess-123", model);
    assert.equal(qwen.body.prompt_cache_key, "sess-123", model);
    assert.equal(qwen.body.tools[1].cache_control, undefined, model);
    assert.equal(markerParts(qwen.body).length, 2, model);
  }

  const other = await capture(router("openai/gpt-4o-mini"), conversation);
  assert.equal(other.headers["x-session-id"], "sess-123");
  assert.equal(other.body.prompt_cache_key, "sess-123");
  assert.deepEqual(markerParts(other.body), []);
});

test("prompt_cache_key providers get the body key automatically", async () => {
  const baseUrls = [
    "https://api.moonshot.ai/v1",
    "https://api.moonshot.cn/v1",
    "https://api.fireworks.ai/inference/v1",
    "https://my-resource.openai.azure.com/openai/v1",
    "https://inference.do-ai.run/v1",
    "https://api.cerebras.ai/v1",
    "https://api.deepinfra.com/v1/openai",
    "https://api.meta.ai/v1",
    "https://api.mistral.ai/v1",
    "https://api.abliteration.ai/v1",
    "https://aihubmix.com/v1",
    "https://api.anyapi.ai/v1",
    "https://api.auriko.ai/v1",
    "https://api.edenai.run/v1",
    "https://api.jalapeno-cloud.ai/v1",
    "https://api.llama.com/v1",
    "https://api.morphllm.com/v1",
    "https://api.lkeap.cloud.tencent.com/v1",
    "https://api.upstage.ai/v1",
    "https://api.venice.ai/v1",
  ];
  for (const baseUrl of baseUrls) {
    const seen = await capture(
      adapter({ id: "provider", baseUrl }),
      conversation,
    );
    assert.equal(seen.body.prompt_cache_key, "sess-123", baseUrl);
    assert.equal(seen.headers["x-session-id"], undefined, baseUrl);
    assert.deepEqual(markerParts(seen.body), [], baseUrl);
  }
});

test("xAI and Vercel AI Gateway send their session affinity headers", async () => {
  const xai = await capture(
    adapter({ id: "xai", baseUrl: "https://api.x.ai/v1" }),
    conversation,
  );
  assert.equal(xai.headers["x-grok-conv-id"], "sess-123");
  assert.equal(xai.body.prompt_cache_key, undefined);
  assert.deepEqual(markerParts(xai.body), []);

  const gateway = await capture(
    adapter({ id: "vercel", baseUrl: "https://ai-gateway.vercel.sh/v1" }),
    conversation,
  );
  assert.equal(gateway.headers["x-session-affinity"], "sess-123");
  assert.equal(gateway.body.prompt_cache_key, undefined);
  assert.deepEqual(markerParts(gateway.body), []);
});

test("Databricks enables anthropic markers only for Claude models", async () => {
  const baseUrl = "https://dbc-123.cloud.databricks.com/serving-endpoints";
  for (const model of ["databricks-claude-sonnet-4-5", "claude-sonnet-4-5"]) {
    const seen = await capture(
      adapter({ id: "host", baseUrl, model }),
      conversation,
    );
    assert.equal(seen.body.prompt_cache_key, undefined, `${baseUrl} ${model}`);
    assert.equal(markerParts(seen.body).length, 3, `${baseUrl} ${model}`);
  }
  const nonClaude = await capture(
    adapter({ id: "host", baseUrl, model: "databricks-dbrx-instruct" }),
    conversation,
  );
  assert.deepEqual(markerParts(nonClaude.body), [], baseUrl);
});

test("Snowflake Cortex sends prompt_cache_key and enables anthropic markers for Claude models", async () => {
  const baseUrl = "https://account.snowflakecomputing.com/api/v2/cortex/v1";
  for (const model of ["claude-sonnet-4-5", "snowflake-arctic"]) {
    const seen = await capture(
      adapter({ id: "host", baseUrl, model }),
      conversation,
    );
    assert.equal(seen.body.prompt_cache_key, "sess-123", model);
    assert.equal(
      markerParts(seen.body).length,
      model.includes("claude") ? 3 : 0,
      model,
    );
  }
});

test("local and unknown hosts receive no automatic cache fields", async () => {
  const baseUrls = [
    "http://localhost:11434/v1",
    "http://127.0.0.1:1234/v1",
    "http://[::1]:1234/v1",
    "http://0.0.0.0:1234/v1",
    "https://api.openai.com.evil.example/v1",
    "https://notopenai.com/v1",
    "https://myopenrouter.ai/v1",
  ];
  for (const baseUrl of baseUrls) {
    const seen = await capture(
      adapter({ id: "custom", baseUrl }),
      conversation,
    );
    assert.equal(seen.body.prompt_cache_key, undefined, baseUrl);
    assert.equal(seen.headers["x-session-id"], undefined, baseUrl);
    assert.equal(seen.headers["x-grok-conv-id"], undefined, baseUrl);
    assert.equal(seen.headers["x-session-affinity"], undefined, baseUrl);
    assert.deepEqual(markerParts(seen.body), [], baseUrl);
  }
});

test("streaming requests carry the resolved session affinity", async () => {
  const routerSeen = await withFetchStub(sseResponse, async () => {
    const stream = adapter({
      id: "openrouter",
      baseUrl: "https://openrouter.ai/api/v1",
    }).stream({
      model: "m",
      sessionId: "sess-123",
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    });
    for await (const event of stream) void event;
  });
  assert.equal(routerSeen.headers["x-session-id"], "sess-123");

  const openaiSeen = await withFetchStub(sseResponse, async () => {
    const stream = adapter({
      id: "openai",
      baseUrl: "https://api.openai.com/v1",
    }).stream({
      model: "m",
      sessionId: "sess-123",
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    });
    for await (const event of stream) void event;
  });
  assert.equal(openaiSeen.body.prompt_cache_key, "sess-123");
});

test("the adapter resolves provider and model cache layers once", () => {
  const instance = adapter({
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4o",
    cache: { markers: "alibaba", ttl: "1h" },
    modelCache: { markers: "anthropic", ttl: "24h" },
  });
  assert.deepEqual(instance.cacheProfile, {
    sessionKey: "prompt_cache_key",
    markers: "anthropic",
    ttl: "24h",
  });
  assert.equal(instance.cacheTtlMs, 86_400_000);
});

test("dropped markers are counted and warned when the breakpoint cap is reached", () => {
  const warnings: string[] = [];
  const original = process.emitWarning;
  process.emitWarning = ((warning: string | Error) => {
    warnings.push(String(warning));
  }) as typeof process.emitWarning;
  try {
    const body = {
      tools: [{ type: "function", function: { name: "read" } }],
      messages: [
        { role: "system", content: "SYSTEM" },
        { role: "user", content: "hello" },
      ],
    };
    const placement = applyCacheMarkers(body, "anthropic", undefined, 2);
    assert.deepEqual(placement, { placed: 2, dropped: 1 });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /dropped 1/i);
    assert.deepEqual((body.tools[0] as any).cache_control, {
      type: "ephemeral",
    });
    assert.deepEqual(body.messages[0].content, [
      { type: "text", text: "SYSTEM", cache_control: { type: "ephemeral" } },
    ]);
    assert.equal(body.messages[1].content, "hello");

    warnings.length = 0;
    const fits = {
      tools: [{ type: "function", function: { name: "read" } }],
      messages: [
        { role: "system", content: "SYSTEM" },
        { role: "user", content: "hello" },
      ],
    };
    assert.deepEqual(applyCacheMarkers(fits, "anthropic", undefined), {
      placed: 3,
      dropped: 0,
    });
    assert.deepEqual(warnings, []);
  } finally {
    process.emitWarning = original;
  }
});

test("per-model cache config overrides provider config over built-in defaults", async () => {
  const provider = configuredProvider({
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4o",
    cache: {
      sessionHeader: "X-Provider-Session",
      markers: "alibaba",
      ttl: "1h",
    },
    models: {
      "gpt-4o": { cache: { markers: "anthropic", ttl: "24h" } },
      "gpt-4o-mini": { cache: { markers: "none" } },
    },
  });
  assert.deepEqual(provider.cacheProfile, {
    sessionKey: "prompt_cache_key",
    sessionHeader: "X-Provider-Session",
    markers: "anthropic",
    ttl: "24h",
  });
  assert.equal(provider.cacheTtlMs, 86_400_000);

  const seen = await capture(provider, conversation);
  assert.equal(seen.headers["x-provider-session"], "sess-123");
  assert.equal(seen.body.prompt_cache_key, "sess-123");
  assert.deepEqual(seen.body.tools[1].cache_control, {
    type: "ephemeral",
    ttl: "24h",
  });
  assert.equal(seen.body.prompt_cache_retention, undefined);
  assert.equal(seen.body.prompt_cache_options, undefined);
});

test("modelCaches governs markers for a non-default request model", async () => {
  const markersNone = adapter({
    id: "openrouter",
    baseUrl: "https://openrouter.ai/api/v1",
    model: "qwen/qwen3-coder",
    modelCaches: {
      "anthropic/claude-sonnet-4": { cache: { markers: "none" } },
    },
  });
  const seenNone = await capture(markersNone, {
    model: "anthropic/claude-sonnet-4",
    ...conversation,
  });
  assert.equal(seenNone.body.model, "anthropic/claude-sonnet-4");
  assert.deepEqual(markerParts(seenNone.body), []);

  const markersAnthropic = adapter({
    id: "openrouter",
    baseUrl: "https://openrouter.ai/api/v1",
    model: "openai/gpt-4o-mini",
    modelCaches: {
      "anthropic/claude-sonnet-4": { cache: { markers: "anthropic" } },
    },
  });
  assert.deepEqual(
    markersAnthropic.cacheProfileFor("anthropic/claude-sonnet-4"),
    {
      sessionHeader: "X-Session-Id",
      sessionKey: "prompt_cache_key",
      markers: "anthropic",
    },
  );
  const seenAnthropic = await capture(markersAnthropic, {
    model: "anthropic/claude-sonnet-4",
    ...conversation,
  });
  assert.deepEqual(seenAnthropic.body.tools[1].cache_control, {
    type: "ephemeral",
  });
  assert.deepEqual(seenAnthropic.body.messages[0].content[0].cache_control, {
    type: "ephemeral",
  });
  assert.equal(markerParts(seenAnthropic.body).length, 3);
});

test("modelCaches governs session key and header for the effective request model", async () => {
  const instance = adapter({
    id: "custom",
    baseUrl: "http://127.0.0.1:1234/v1",
    model: "model-a",
    cache: { sessionHeader: "X-Provider-Session", sessionKey: "provider_key" },
    modelCaches: {
      "model-b": {
        cache: { sessionKey: "model_b_key", markers: "anthropic", ttl: "1h" },
      },
    },
  });
  assert.deepEqual(instance.cacheProfileFor("model-b"), {
    sessionHeader: "X-Provider-Session",
    sessionKey: "model_b_key",
    markers: "anthropic",
    ttl: "1h",
  });
  const seen = await capture(instance, {
    model: "model-b",
    ...withTools,
  });
  assert.equal(seen.headers["x-provider-session"], "sess-123");
  assert.equal(seen.body.model_b_key, "sess-123");
  assert.equal(seen.body.provider_key, undefined);
  assert.deepEqual(seen.body.tools[1].cache_control, {
    type: "ephemeral",
    ttl: "1h",
  });
});

test("modelCaches applies to streaming requests too", async () => {
  const instance = adapter({
    id: "custom",
    baseUrl: "http://127.0.0.1:1234/v1",
    model: "model-a",
    cache: { sessionKey: "provider_key" },
    modelCaches: {
      "model-b": {
        cache: { sessionKey: "model_b_key", markers: "anthropic" },
      },
    },
  });
  const seen = await withFetchStub(sseResponse, async () => {
    const stream = instance.stream({
      model: "model-b",
      sessionId: "sess-stream",
      messages: conversation.messages,
      tools: conversation.tools,
    });
    for await (const event of stream) void event;
  });
  assert.equal(seen.body.model, "model-b");
  assert.equal(seen.body.model_b_key, "sess-stream");
  assert.equal(seen.body.provider_key, undefined);
  assert.deepEqual(seen.body.tools[1].cache_control, {
    type: "ephemeral",
  });
});

test("direct construction with modelCache still applies to the configured model", async () => {
  const instance = adapter({
    id: "openrouter",
    baseUrl: "https://openrouter.ai/api/v1",
    model: "anthropic/claude-sonnet-4",
    cache: { markers: "none" },
    modelCache: { markers: "anthropic", ttl: "24h" },
  });
  const seen = await capture(instance, {
    model: "anthropic/claude-sonnet-4",
    ...withTools,
  });
  assert.deepEqual(seen.body.tools[1].cache_control, {
    type: "ephemeral",
    ttl: "24h",
  });
});

test("a summary for a compaction model records that model's cache profile", async () => {
  const dir = mkdtempSync(join(tmpdir(), "provider-model-cache-summary-"));
  const records: UsageRecord[] = [];
  const ledger: UsageLedger = { record: (record) => records.push(record) };
  const summaryText = SUMMARY_HEADINGS.map(
    (heading) => `${heading}\n- value`,
  ).join("\n\n");
  const history = Array.from({ length: 12 }, (_, index) => ({
    role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
    content: [
      { type: "text" as const, text: `message ${index} ${"x".repeat(300)}` },
    ],
  }));
  const summaryModel = "anthropic/claude-haiku";
  const seen = await withFetchStub(
    () =>
      new Response(
        JSON.stringify({ choices: [{ message: { content: summaryText } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    async () => {
      const instance = adapter({
        id: "openrouter",
        baseUrl: "https://openrouter.ai/api/v1",
        model: "openai/gpt-4o-mini",
        cache: { ttl: "5m" },
        modelCaches: {
          [summaryModel]: {
            cache: { markers: "none", ttl: "24h", sessionKey: "model_b_key" },
          },
        },
      });
      const manager = new ContextManager({
        systemPrompt: "STABLE SYSTEM PROMPT",
        maxInputTokens: null,
        reserveOutputTokens: 10,
        compactAtPercent: 85,
        maxProjectInstructionBytes: 30000,
        provider: instance,
        model: "openai/gpt-4o-mini",
        compactionModel: summaryModel,
        keepTokens: 1,
        usageLedger: ledger,
        userInstructionsPath: join(dir, "missing-AGENTS.md"),
      });
      manager.setSummaryShape({
        sessionId: "sess-summary-b",
        tools: withTools.tools,
        variant: { id: "default" },
        options: { effort: "medium" },
      });
      manager.setForceCompact(true);
      await manager.build(dir, history);
    },
  );
  assert.equal(seen.body.model, summaryModel);
  assert.equal(seen.body.model_b_key, "sess-summary-b");
  assert.deepEqual(markerParts(seen.body), []);
  assert.equal(records.length, 1);
  assert.equal(records[0].model, summaryModel);
  assert.deepEqual(records[0].cacheProfile, {
    markers: "none",
    sessionHeader: "X-Session-Id",
    sessionKey: "model_b_key",
    ttl: "24h",
    ttlMs: 86_400_000,
  });
});

test("createProvider passes every per-model cache layer", () => {
  const config = ConfigSchema.parse({
    defaultProvider: "main",
    providers: {
      main: {
        type: "openai-compatible",
        baseUrl: "https://openrouter.ai/api/v1",
        model: "openai/gpt-4o-mini",
        models: {
          "anthropic/claude-sonnet-4": {
            cache: { markers: "anthropic", ttl: "1h" },
          },
          "qwen/qwen3-coder": { cache: { markers: "none" } },
        },
      },
    },
  });
  const provider = createProvider(
    config,
    "main",
    "openai/gpt-4o-mini",
  ) as OpenAICompatibleAdapter;
  assert.deepEqual(provider.cacheProfileFor("anthropic/claude-sonnet-4"), {
    sessionHeader: "X-Session-Id",
    sessionKey: "prompt_cache_key",
    markers: "anthropic",
    ttl: "1h",
  });
  assert.deepEqual(provider.cacheProfileFor("qwen/qwen3-coder"), {
    sessionHeader: "X-Session-Id",
    sessionKey: "prompt_cache_key",
    markers: "none",
  });
});

test("createProvider resolves the selected model's cache profile", () => {
  const config = ConfigSchema.parse({
    defaultProvider: "main",
    providers: {
      main: {
        type: "openai-compatible",
        baseUrl: "https://openrouter.ai/api/v1",
        model: "anthropic/claude-sonnet-4",
        cache: { ttl: "5m" },
        models: {
          "anthropic/claude-sonnet-4": { cache: { ttl: "1h" } },
          "qwen/qwen3-coder": { cache: { markers: "alibaba" } },
          "openai/gpt-4o-mini": { cache: { markers: "none" } },
        },
      },
    },
  });
  const claude = createProvider(
    config,
    "main",
    "anthropic/claude-sonnet-4",
  ) as OpenAICompatibleAdapter;
  assert.deepEqual(claude.cacheProfile, {
    sessionHeader: "X-Session-Id",
    sessionKey: "prompt_cache_key",
    markers: "anthropic",
    ttl: "1h",
  });
  assert.equal(claude.cacheTtlMs, 3_600_000);

  const qwen = createProvider(
    config,
    "main",
    "qwen/qwen3-coder",
  ) as OpenAICompatibleAdapter;
  assert.deepEqual(qwen.cacheProfile, {
    sessionHeader: "X-Session-Id",
    sessionKey: "prompt_cache_key",
    markers: "alibaba",
    ttl: "5m",
  });

  const other = createProvider(
    config,
    "main",
    "openai/gpt-4o-mini",
  ) as OpenAICompatibleAdapter;
  assert.deepEqual(other.cacheProfile, {
    sessionHeader: "X-Session-Id",
    sessionKey: "prompt_cache_key",
    markers: "none",
    ttl: "5m",
  });
});

test("explicit markers: none disables built-in markers without dropping other defaults", async () => {
  const provider = configuredProvider({
    baseUrl: "https://openrouter.ai/api/v1",
    model: "anthropic/claude-sonnet-4",
    cache: { markers: "none" },
  });
  assert.deepEqual(provider.cacheProfile, {
    sessionHeader: "X-Session-Id",
    sessionKey: "prompt_cache_key",
    markers: "none",
  });
  const seen = await capture(provider, conversation);
  assert.equal(seen.headers["x-session-id"], "sess-123");
  assert.deepEqual(markerParts(seen.body), []);
});

test("the adapter exposes the resolved profile beside cacheTtlMs", () => {
  const instance = adapter({
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4o",
    cache: { ttl: "24h" },
  });
  assert.deepEqual(instance.cacheProfile, {
    sessionKey: "prompt_cache_key",
    ttl: "24h",
  });
  assert.equal(instance.cacheTtlMs, 86_400_000);
});

test("alibaba markers skip the tool marker and mark system and conversation tail", async () => {
  const seen = await capture(
    adapter({ id: "qwen", cache: { markers: "alibaba" } }),
    conversation,
  );
  assert.equal(seen.body.tools[1].cache_control, undefined);
  assert.deepEqual(seen.body.messages[0].content[0].cache_control, {
    type: "ephemeral",
  });
  assert.deepEqual(seen.body.messages.at(-1).content[0].cache_control, {
    type: "ephemeral",
  });
  assert.equal(markerParts(seen.body).length, 2);
});

test("trailing volatile system messages are never marked and the last cacheable message is", async () => {
  const seen = await capture(
    adapter({ id: "claude", cache: { markers: "anthropic" } }),
    {
      messages: [
        { role: "system", content: "STABLE SYSTEM" },
        { role: "user", content: [{ type: "text", text: "q1" }] },
        { role: "assistant", content: [{ type: "text", text: "a1" }] },
        { role: "user", content: [{ type: "text", text: "q2" }] },
        { role: "system", content: "VOLATILE 1" },
        { role: "system", content: "VOLATILE 2" },
      ],
    },
  );
  assert.equal(markerParts(seen.body).length, 2);
  assert.deepEqual(seen.body.messages[0].content[0].cache_control, {
    type: "ephemeral",
  });
  assert.deepEqual(seen.body.messages[3].content[0].cache_control, {
    type: "ephemeral",
  });
  assert.equal(typeof seen.body.messages[4].content, "string");
  assert.equal(typeof seen.body.messages[5].content, "string");

  const nullTail = await capture(
    adapter({ id: "claude", cache: { markers: "anthropic" } }),
    {
      messages: [
        { role: "system", content: "STABLE SYSTEM" },
        { role: "user", content: [{ type: "text", text: "q1" }] },
        {
          role: "assistant",
          content: null,
          toolCalls: [{ id: "t1", name: "read", arguments: {} }] as any,
        },
      ],
    },
  );
  assert.equal(markerParts(nullTail.body).length, 2);
  assert.deepEqual(nullTail.body.messages[1].content[0].cache_control, {
    type: "ephemeral",
  });
  assert.equal(nullTail.body.messages[2].content, null);
});

test("markers are capped at four and prioritized tools then system then messages", async () => {
  const seen = await capture(
    adapter({ id: "claude", cache: { markers: "anthropic" } }),
    {
      ...withTools,
      messages: [
        { role: "system", content: "S1" },
        { role: "system", content: "S2" },
        { role: "system", content: "S3" },
        { role: "user", content: [{ type: "text", text: "q" }] },
      ],
    },
  );
  const markers = markerParts(seen.body);
  assert.equal(markers.length, 4);
  assert.deepEqual(seen.body.tools[1].cache_control, { type: "ephemeral" });
  assert.ok(seen.body.messages[0].content[0].cache_control);
  assert.equal(seen.body.messages[1].content, "S2");
  assert.ok(seen.body.messages[2].content[0].cache_control);
  assert.ok(seen.body.messages[3].content[0].cache_control);
});

test("TTL rides markers when placed and falls back to request-level only on OpenAI hosts", async () => {
  const marked = await capture(
    adapter({
      id: "oa",
      baseUrl: "https://api.openai.com/v1",
      cache: { markers: "anthropic", ttl: "24h" },
    }),
    conversation,
  );
  assert.equal(marked.body.prompt_cache_retention, undefined);
  assert.equal(marked.body.prompt_cache_options, undefined);
  for (const marker of markerParts(marked.body)) {
    assert.equal(marker.ttl, "24h");
  }

  const noMarkableContent = await capture(
    adapter({
      id: "oa",
      baseUrl: "https://api.openai.com/v1",
      cache: { markers: "anthropic", ttl: "24h" },
    }),
    {
      messages: [
        {
          role: "assistant",
          content: null,
          toolCalls: [{ id: "t1", name: "read", arguments: {} }] as any,
        },
      ],
    },
  );
  assert.deepEqual(markerParts(noMarkableContent.body), []);
  assert.equal(noMarkableContent.body.prompt_cache_retention, "24h");
  assert.equal(noMarkableContent.body.prompt_cache_options, undefined);

  const nonOpenAI = await capture(
    adapter({
      id: "custom",
      baseUrl: "https://gateway.example/v1",
      cache: { markers: "anthropic", ttl: "1h" },
    }),
    conversation,
  );
  assert.equal(nonOpenAI.body.prompt_cache_retention, undefined);
  assert.equal(nonOpenAI.body.prompt_cache_options, undefined);
  for (const marker of markerParts(nonOpenAI.body)) {
    assert.equal(marker.ttl, "1h");
  }
});

test("session affinity is trimmed and clamped to 64 characters without breaking surrogate pairs", async () => {
  const sessionId = `  ${"a".repeat(60)}😀😀😀😀😀  `;
  const seen = await capture(
    adapter({ id: "oa", baseUrl: "https://api.openai.com/v1" }),
    { sessionId },
  );
  const expected = "a".repeat(60) + "😀".repeat(4);
  assert.equal(seen.body.prompt_cache_key, expected);
  assert.equal(Array.from(seen.body.prompt_cache_key as string).length, 64);
});

test("preset-created providers inherit built-in cache defaults", () => {
  const anthropicPreset = getPreset("anthropic");
  assert.ok(anthropicPreset);
  const anthropicConfig = ConfigSchema.parse({
    defaultProvider: "anthropic",
    providers: {
      anthropic: materializeProviderConfig(anthropicPreset),
    },
  });
  const anthropicProvider = createProvider(
    anthropicConfig,
    "anthropic",
  ) as OpenAICompatibleAdapter;
  assert.deepEqual(anthropicProvider.cacheProfile, { markers: "anthropic" });

  const openrouterPreset = getPreset("openrouter");
  assert.ok(openrouterPreset);
  const openrouterConfig = ConfigSchema.parse({
    defaultProvider: "openrouter",
    providers: {
      openrouter: materializeProviderConfig(openrouterPreset),
    },
  });
  const openrouterProvider = createProvider(
    openrouterConfig,
    "openrouter",
  ) as OpenAICompatibleAdapter;
  assert.deepEqual(openrouterProvider.cacheProfile, {
    sessionHeader: "X-Session-Id",
    sessionKey: "prompt_cache_key",
    markers: "none",
  });
});
