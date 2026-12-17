// Pins the provider cache contract: a session key reaches only hosts that
// document it (or a provider that explicitly configures it), so a strict
// server never sees an unknown field and a routed gateway can keep one
// conversation on one shard; markers and lifetimes are placed only when
// declared.
import { test } from "node:test";
import assert from "node:assert/strict";
import { OpenAICompatibleAdapter } from "../../dist/providers/openai-compatible.js";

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
      model: "m",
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
  assert.equal(openaiSeen.body.prompt_cache_key, "sess-123");
});

test("a configured lifetime is exposed for the warmer", () => {
  assert.equal(adapter({ cache: { ttl: "1h" } }).cacheTtlMs, 3_600_000);
  assert.equal(adapter().cacheTtlMs, undefined);
});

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
});
