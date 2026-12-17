// Contract: cache warming pings reuse the last context, stop on a reported
// cache miss, never treat a provider that reports no counters as a miss, and
// respect a bounded duration. The "auto" interval is 90% of the provider's
// resolved prompt-cache lifetime, or four minutes when no lifetime is known;
// explicit intervals are scheduled unchanged.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CacheWarmer } from "../../dist/context/warming.js";

type Timer = { handle: number; fn: () => void; ms: number };

function harness(
  responses: any[],
  options: {
    intervalMs?: number | "auto";
    durationMs?: number;
    cacheTtlMs?: number;
    sessionId?: string;
  } = {},
) {
  const timers: Timer[] = [];
  let nextHandle = 1;
  const requests: any[] = [];
  const provider = {
    id: "test",
    model: "m",
    ...(options.cacheTtlMs !== undefined
      ? { cacheTtlMs: options.cacheTtlMs }
      : {}),
    generate: async (request: any) => {
      requests.push(request);
      return {
        message: { role: "assistant", content: [{ type: "text", text: "" }] },
        toolCalls: [],
        finishReason: "stop",
        usage: responses.shift() ?? {},
      };
    },
  };
  const warmer = new CacheWarmer({
    provider: provider as any,
    model: "m",
    getMessages: () => [{ role: "system", content: "stable prefix" }],
    getSessionId: options.sessionId ? () => options.sessionId : undefined,
    intervalMs: options.intervalMs ?? 1000,
    durationMs: options.durationMs ?? 10000,
    schedule: (fn, ms) => {
      const handle = nextHandle++;
      timers.push({ handle, fn, ms });
      return handle;
    },
    cancel: (handle) => {
      const index = timers.findIndex((t) => t.handle === handle);
      if (index >= 0) timers.splice(index, 1);
    },
  });
  return { warmer, requests, timers };
}

test("a warming tick reuses the last context and keeps going after a cache hit", async () => {
  const h = harness([{ cacheRead: 10 }, { cacheRead: 10 }]);
  h.warmer.start();
  await h.warmer.tick();
  assert.equal(h.requests.length, 1);
  assert.match(JSON.stringify(h.requests[0].messages), /stable prefix/);
  assert.ok(h.timers.length > 0);
});

test("a reported cache miss stops warming", async () => {
  const h = harness([{ cacheRead: 0 }]);
  h.warmer.start();
  await h.warmer.tick();
  assert.equal(h.requests.length, 1);
  assert.equal(h.timers.length, 0);
  assert.equal(h.warmer.active, false);
});

test("providers reporting no cache counters never count as a miss", async () => {
  const h = harness([{}]);
  h.warmer.start();
  await h.warmer.tick();
  assert.equal(h.warmer.active, true);
  assert.ok(h.timers.length > 0);
});

test('the "auto" interval is 90% of the provider cache lifetime', () => {
  const h = harness([], {
    intervalMs: "auto",
    cacheTtlMs: 3_600_000,
    durationMs: 4_000_000,
  });
  h.warmer.start();
  assert.equal(h.timers[0].ms, 3_240_000);
});

test('the "auto" interval falls back to four minutes without a cache lifetime', () => {
  const h = harness([], { intervalMs: "auto", durationMs: 4_000_000 });
  h.warmer.start();
  assert.equal(h.timers[0].ms, 240_000);
});

test("an explicit interval is scheduled unchanged", () => {
  const h = harness([], { intervalMs: 5_000, cacheTtlMs: 3_600_000 });
  h.warmer.start();
  assert.equal(h.timers[0].ms, 5_000);
});

test("warming pings carry the session id for cache routing", async () => {
  const h = harness([{ cacheRead: 10 }], { sessionId: "sess-42" });
  h.warmer.start();
  await h.warmer.tick();
  assert.equal(h.requests[0].sessionId, "sess-42");
});

test("no ping is scheduled when the cache outlives the warming window", () => {
  // 90% of one hour is 54 minutes, past the 30 minute default duration.
  const h = harness([], { intervalMs: "auto", cacheTtlMs: 3_600_000 });
  h.warmer.start();
  assert.equal(h.timers.length, 0);
  assert.equal(h.warmer.active, false);
});

test("warming stops after its duration", () => {
  const h = harness([{ cacheRead: 1 }], { durationMs: 50 });
  h.warmer.start();
  h.warmer.stop();
  assert.equal(h.warmer.active, false);
  assert.equal(h.timers.length, 0);
});

test("a warming tick sends the same tools and a minimal completion", async () => {
  const requests: any[] = [];
  const tools = [{ name: "read", description: "", parameters: {} }];
  const warmer = new CacheWarmer({
    provider: {
      generate: async (request: any) => {
        requests.push(request);
        return { usage: { cacheRead: 10 } };
      },
    } as any,
    model: "m",
    getMessages: () => [{ role: "system", content: "stable prefix" }],
    getTools: () => tools,
    intervalMs: 1000,
    durationMs: 10000,
    schedule: () => 1,
    cancel: () => {},
  });
  warmer.start();
  await warmer.tick();
  assert.deepEqual(requests[0].tools, tools);
  assert.equal(requests[0].options.max_tokens, 1);
});

// The warmer replays the last real request, so it must hoist tool images the
// same way the model turn does or it warms a different (and invalid) prefix.
test("a warming tick hoists tool images out of tool messages", async () => {
  const requests: any[] = [];
  const warmer = new CacheWarmer({
    provider: {
      generate: async (request: any) => {
        requests.push(request);
        return { usage: { cacheRead: 10 } };
      },
    } as any,
    model: "m",
    getMessages: () => [
      {
        role: "tool",
        toolCallId: "call_1",
        name: "read",
        content: "file",
        images: [{ data: "AAA", mime: "image/png" }],
      },
    ],
    intervalMs: 1000,
    durationMs: 10000,
    schedule: () => 1,
    cancel: () => {},
  });
  warmer.start();
  await warmer.tick();
  assert.deepEqual(requests[0].messages, [
    { role: "tool", toolCallId: "call_1", name: "read", content: "file" },
    {
      role: "user",
      content: [{ type: "image", data: "AAA", mime: "image/png" }],
    },
  ]);
});
