// Contract: cache warming is opt-in and re-anchors to every real request. A
// ping reuses the last request's full cache-relevant shape plus a transient
// keep-alive message, never overlaps a real request, stops only on a real
// cache miss, and retries after an error. "auto" is 90% of the resolved cache
// lifetime (four minutes without one); a cache that outlives the warming window
// is not warmed regardless of interval mode.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CacheWarmer } from "../../dist/context/warming.js";

const KEEP_ALIVE_PROMPT =
  "This is a keep-alive request. Do not perform any work or use tools. Reply with exactly: OK";

type Timer = { handle: number; fn: () => void; ms: number };

interface HarnessOptions {
  warming?: any;
  cacheTtlMs?: number;
  cacheProfile?: any;
  responses?: any[];
  respond?: (request: any, index: number) => any;
  now?: () => number;
}

function harness(options: HarnessOptions = {}) {
  let clock = 0;
  const timers: Timer[] = [];
  let nextHandle = 1;
  const requests: any[] = [];
  const responses = [...(options.responses ?? [])];
  let active = 0;
  let overlaps = 0;
  const provider = {
    id: "test",
    model: "m",
    ...(options.cacheTtlMs !== undefined
      ? { cacheTtlMs: options.cacheTtlMs }
      : {}),
    ...(options.cacheProfile !== undefined
      ? { cacheProfile: options.cacheProfile }
      : {}),
    generate: async (request: any) => {
      if (active > 0) overlaps += 1;
      active += 1;
      try {
        requests.push(request);
        const next =
          typeof options.respond === "function"
            ? await options.respond(request, requests.length - 1)
            : responses.shift();
        if (next instanceof Error) throw next;
        return {
          message: { role: "assistant", content: [{ type: "text", text: "" }] },
          toolCalls: [],
          finishReason: "stop",
          usage: next ?? {},
        };
      } finally {
        active -= 1;
      }
    },
  };
  const warmer = new CacheWarmer({
    provider: provider as any,
    ...(options.warming !== undefined ? { warming: options.warming } : {}),
    schedule: (fn, ms) => {
      const handle = nextHandle++;
      timers.push({ handle, fn, ms });
      return handle;
    },
    cancel: (handle) => {
      const index = timers.findIndex((timer) => timer.handle === handle);
      if (index >= 0) timers.splice(index, 1);
    },
    now: options.now ?? (() => clock),
  });
  return {
    warmer,
    requests,
    timers,
    provider,
    get overlaps() {
      return overlaps;
    },
    advance: (ms: number) => {
      clock += ms;
    },
    /** Run a simulated non-warming request: anchor, then complete it. */
    async request(overrides: Record<string, unknown> = {}) {
      await warmer.beginRequest(requestShape(overrides));
      await warmer.endRequest();
    },
    /** Fire the first pending timer as if its delay had elapsed. */
    fire() {
      const timer = timers.shift();
      assert.ok(timer, "expected a scheduled timer");
      timer.fn();
    },
  };
}

function requestShape(overrides: Record<string, unknown> = {}) {
  return {
    model: "m",
    messages: [{ role: "system", content: "stable prefix" }],
    tools: [],
    ...overrides,
  };
}

test("warming is off by default and provider cache.warming overrides the global setting", async () => {
  const off = harness();
  await off.request();
  assert.equal(off.warmer.active, false);
  assert.equal(off.timers.length, 0);

  const globalOffProviderOn = harness({
    warming: false,
    cacheProfile: { warming: true },
    cacheTtlMs: 60_000,
  });
  await globalOffProviderOn.request();
  assert.equal(globalOffProviderOn.warmer.active, true);
  assert.equal(globalOffProviderOn.timers[0].ms, 54_000);

  const globalOnProviderOff = harness({
    warming: true,
    cacheProfile: { warming: false },
  });
  await globalOnProviderOff.request();
  assert.equal(globalOnProviderOff.warmer.active, false);
  assert.equal(globalOnProviderOff.timers.length, 0);

  const providerTiming = harness({
    warming: { interval: 100_000, duration: 200_000 },
    cacheProfile: { warming: { interval: 30_000, duration: 120_000 } },
  });
  await providerTiming.request();
  assert.equal(providerTiming.timers[0].ms, 30_000);

  const defaults = harness({
    warming: true,
    cacheProfile: { warming: true },
  });
  await defaults.request();
  assert.equal(defaults.timers[0].ms, 240_000);
});

test("auto interval follows the resolved cache lifetime and falls back to four minutes", async () => {
  const ttl = harness({
    warming: { interval: "auto", duration: 4_000_000 },
    cacheTtlMs: 3_600_000,
  });
  await ttl.request();
  assert.equal(ttl.timers[0].ms, 3_240_000);

  const fallback = harness({
    warming: { interval: "auto", duration: 4_000_000 },
  });
  await fallback.request();
  assert.equal(fallback.timers[0].ms, 240_000);

  const explicit = harness({
    warming: { interval: 5_000, duration: 10_000 },
    cacheTtlMs: 6_000,
  });
  await explicit.request();
  assert.equal(explicit.timers[0].ms, 5_000);
});

test("auto interval derives from cacheProfile.ttl when cacheTtlMs is absent", async () => {
  const h = harness({
    warming: true,
    cacheProfile: { ttl: "5m", warming: true },
  });
  await h.request();
  assert.equal(h.timers[0].ms, 270_000);
});

test("a cache that outlives the warming duration is not warmed", async () => {
  const oneHourCache = harness({
    warming: { interval: "auto", duration: 1_800_000 },
    cacheTtlMs: 3_600_000,
  });
  await oneHourCache.request();
  assert.equal(oneHourCache.warmer.active, false);
  assert.equal(oneHourCache.timers.length, 0);

  const equalToDuration = harness({
    warming: { interval: "auto", duration: 30_000 },
    cacheTtlMs: 30_000,
  });
  await equalToDuration.request();
  assert.equal(equalToDuration.timers.length, 0);

  const shorterCache = harness({
    warming: { interval: "auto", duration: 40_000 },
    cacheTtlMs: 30_000,
  });
  await shorterCache.request();
  assert.equal(shorterCache.timers[0].ms, 27_000);

  const fallbackOutlivesWindow = harness({
    warming: { interval: "auto", duration: 60_000 },
  });
  await fallbackOutlivesWindow.request();
  assert.equal(fallbackOutlivesWindow.warmer.active, false);
  assert.equal(fallbackOutlivesWindow.timers.length, 0);

  const explicitNotShorter = harness({
    warming: { interval: 10_000, duration: 10_000 },
    cacheTtlMs: 30_000,
  });
  await explicitNotShorter.request();
  assert.equal(explicitNotShorter.warmer.active, false);
  assert.equal(explicitNotShorter.timers.length, 0);

  const explicitBeatenByCache = harness({
    warming: { interval: 5_000, duration: 30_000 },
    cacheTtlMs: 30_000,
  });
  await explicitBeatenByCache.request();
  assert.equal(explicitBeatenByCache.warmer.active, false);
  assert.equal(explicitBeatenByCache.timers.length, 0);

  const profileLifetime = harness({
    warming: true,
    cacheProfile: { ttl: "1h", warming: true },
  });
  await profileLifetime.request();
  assert.equal(profileLifetime.warmer.active, false);
  assert.equal(profileLifetime.timers.length, 0);
});

test("every non-warming request re-anchors the interval and duration to its send time", async () => {
  const h = harness({
    warming: { interval: 4_000, duration: 5_000 },
    cacheTtlMs: 4_000,
  });
  await h.request({ messages: [{ role: "system", content: "first" }] });
  assert.equal(h.timers[0].ms, 4_000);
  const firstHandle = h.timers[0].handle;

  h.advance(3_000);
  await h.request({ messages: [{ role: "system", content: "second" }] });
  assert.equal(h.timers.length, 1);
  assert.notEqual(h.timers[0].handle, firstHandle);
  assert.equal(h.timers[0].ms, 4_000);

  h.advance(1_000);
  await h.warmer.tick();
  assert.equal(h.requests.length, 1);
  assert.match(JSON.stringify(h.requests[0].messages), /second/);
  assert.doesNotMatch(JSON.stringify(h.requests[0].messages), /first/);
  // The ping at t=4000 starts a new interval (t=8000) but keeps the window
  // anchored at the request sent at t=3000: 4000ms, not 1000ms left over from
  // the first request's window.
  assert.equal(h.timers[0].ms, 4_000);
});

test("a warming ping reuses the last request's full shape and appends a transient keep-alive message", async () => {
  const h = harness({
    warming: { interval: 1_000, duration: 120_000 },
    cacheTtlMs: 60_000,
    responses: [{ cacheRead: 10, cacheWrite: 0 }],
  });
  const tools = [{ name: "read", description: "", parameters: {} }];
  const variant = {
    id: "high",
    settings: { reasoningEffort: "high" },
    headers: { "X-Variant": "high" },
  };
  const options = { effort: "high", reasoning: "high", temperature: 0.2 };
  const originalMessages: any[] = [
    {
      role: "tool",
      toolCallId: "call_1",
      name: "read",
      content: "file",
      images: [{ data: "AAA", mime: "image/png" }],
    },
  ];
  await h.request({
    model: "gpt-x",
    messages: originalMessages,
    tools,
    variant,
    options,
    sessionId: "sess-42",
  });
  await h.warmer.tick();

  assert.equal(h.requests.length, 1);
  const ping = h.requests[0];
  assert.equal(ping.model, "gpt-x");
  assert.deepEqual(ping.messages, [
    { role: "tool", toolCallId: "call_1", name: "read", content: "file" },
    {
      role: "user",
      content: [{ type: "image", data: "AAA", mime: "image/png" }],
    },
    {
      role: "user",
      content: [{ type: "text", text: KEEP_ALIVE_PROMPT }],
    },
  ]);
  assert.deepEqual(ping.tools, tools);
  assert.deepEqual(ping.variant, variant);
  assert.deepEqual(ping.options, { ...options, max_tokens: 1 });
  assert.equal(ping.sessionId, "sess-42");
  // The stored messages are never mutated by a ping.
  assert.equal(originalMessages.length, 1);
  assert.equal(originalMessages[0].images.length, 1);
  assert.deepEqual(originalMessages[0].images, [
    { data: "AAA", mime: "image/png" },
  ]);
});

test("a warming tick without a recorded request sends nothing", async () => {
  const h = harness({
    warming: true,
    cacheTtlMs: 60_000,
  });
  await h.warmer.tick();
  assert.equal(h.requests.length, 0);

  const empty = harness({
    warming: true,
    cacheTtlMs: 60_000,
  });
  await empty.request({ messages: [] });
  await empty.warmer.tick();
  assert.equal(empty.requests.length, 0);
});

test("a ping that reports both counters stops warming only when cacheRead < cacheWrite", async () => {
  const equal = harness({
    warming: { interval: 1_000, duration: 10_000 },
    responses: [{ cacheRead: 10, cacheWrite: 10 }],
  });
  await equal.request();
  await equal.warmer.tick();
  assert.equal(equal.warmer.active, true);
  assert.ok(equal.timers.length > 0);

  const miss = harness({
    warming: { interval: 1_000, duration: 10_000 },
    responses: [{ cacheRead: 9, cacheWrite: 10 }],
  });
  await miss.request();
  await miss.warmer.tick();
  assert.equal(miss.warmer.active, false);
  assert.equal(miss.timers.length, 0);

  const writeOnly = harness({
    warming: { interval: 1_000, duration: 10_000 },
    responses: [{ cacheWrite: 10 }],
  });
  await writeOnly.request();
  await writeOnly.warmer.tick();
  assert.equal(writeOnly.warmer.active, false);
});

test("a ping that reports only cacheRead stops warming when cacheRead is zero", async () => {
  const miss = harness({
    warming: { interval: 1_000, duration: 10_000 },
    responses: [{ cacheRead: 0 }],
  });
  await miss.request();
  await miss.warmer.tick();
  assert.equal(miss.warmer.active, false);
  assert.equal(miss.timers.length, 0);

  const hit = harness({
    warming: { interval: 1_000, duration: 10_000 },
    responses: [{ cacheRead: 5 }],
  });
  await hit.request();
  await hit.warmer.tick();
  assert.equal(hit.warmer.active, true);
  assert.ok(hit.timers.length > 0);
});

test("a provider reporting no cache counters is never a miss", async () => {
  const h = harness({
    warming: { interval: 1_000, duration: 10_000 },
    responses: [{}, { input: 100, output: 5 }],
  });
  await h.request();
  await h.warmer.tick();
  assert.equal(h.warmer.active, true);
  assert.ok(h.timers.length > 0);
  await h.warmer.tick();
  assert.equal(h.warmer.active, true);
});

test("a failed ping leaves the session untouched and retries at the next interval", async () => {
  const h = harness({
    warming: { interval: 1_000, duration: 10_000 },
    responses: [new Error("network down"), { cacheRead: 10 }],
  });
  await h.request();
  await h.warmer.tick();
  assert.equal(h.requests.length, 1);
  assert.equal(h.warmer.active, true);
  assert.equal(h.timers[0].ms, 1_000);

  await h.warmer.tick();
  assert.equal(h.requests.length, 2);
  assert.equal(h.warmer.active, true);
  assert.equal(h.timers[0].ms, 1_000);
});

test("a warming ping caps completion at one token and keeps stored options", async () => {
  const withOptions = harness({
    warming: { interval: 1_000, duration: 10_000 },
    responses: [{ cacheRead: 10 }],
  });
  await withOptions.request({ options: { effort: "high", temperature: 0.2 } });
  await withOptions.warmer.tick();
  assert.deepEqual(withOptions.requests[0].options, {
    effort: "high",
    temperature: 0.2,
    max_tokens: 1,
  });

  const withoutOptions = harness({
    warming: { interval: 1_000, duration: 10_000 },
    responses: [{ cacheRead: 10 }],
  });
  await withoutOptions.request();
  await withoutOptions.warmer.tick();
  assert.deepEqual(withoutOptions.requests[0].options, { max_tokens: 1 });
});

test("tick and a failed-ping retry stop once the cache TTL has elapsed", async () => {
  const overdueTick = harness({
    warming: { interval: 1_000, duration: 10_000 },
    cacheTtlMs: 1_500,
    responses: [{ cacheRead: 10 }],
  });
  await overdueTick.request();
  overdueTick.advance(1_500);
  await overdueTick.warmer.tick();
  assert.equal(overdueTick.requests.length, 0);
  assert.equal(overdueTick.warmer.active, false);
  assert.equal(overdueTick.timers.length, 0);

  const failedRetry = harness({
    warming: { interval: 1_000, duration: 10_000 },
    cacheTtlMs: 1_500,
    responses: [new Error("network down"), { cacheRead: 10 }],
  });
  await failedRetry.request();
  failedRetry.advance(1_000);
  await failedRetry.warmer.tick();
  assert.equal(failedRetry.requests.length, 1);
  assert.equal(failedRetry.warmer.active, true);
  failedRetry.advance(600);
  await failedRetry.warmer.tick();
  assert.equal(failedRetry.requests.length, 1);
  assert.equal(failedRetry.warmer.active, false);
  assert.equal(failedRetry.timers.length, 0);
});

test("reset aborts the active ping request's signal", async () => {
  let pingSignal: AbortSignal | undefined;
  let aborted = false;
  const h = harness({
    warming: { interval: 1_000, duration: 10_000 },
    respond: (request) =>
      new Promise((resolve) => {
        pingSignal = request.signal;
        request.signal?.addEventListener(
          "abort",
          () => {
            aborted = true;
            resolve({ cacheRead: 1 });
          },
          { once: true },
        );
      }),
  });
  await h.request();
  const tick = h.warmer.tick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(pingSignal, "ping request carried an abort signal");
  assert.equal(aborted, false);
  h.warmer.reset();
  await tick;
  assert.equal(pingSignal.aborted, true);
  assert.equal(aborted, true);
  assert.equal(h.requests.length, 1);
});

test("a real request waits for an in-flight ping to settle", async () => {
  let markStarted!: () => void;
  const pingStarted = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  let releasePing!: () => void;
  const h = harness({
    warming: { interval: 1_000, duration: 60_000 },
    cacheTtlMs: 30_000,
    respond: async () => {
      markStarted();
      await new Promise<void>((resolve) => {
        releasePing = resolve;
      });
      return { cacheRead: 10 };
    },
  });
  await h.request();
  h.advance(1_000);
  const tick = h.warmer.tick();
  await pingStarted;
  let begun = false;
  const begin = h.warmer
    .beginRequest(
      requestShape({ messages: [{ role: "system", content: "next" }] }),
    )
    .then(() => {
      begun = true;
    });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(begun, false, "the real request waited for the ping");
  assert.equal(h.requests.length, 1);
  releasePing();
  await tick;
  await begin;
  assert.equal(begun, true);
  assert.equal(h.overlaps, 0);
});

test("a ping is deferred while a real request is in flight and sent right after when the cache is still alive", async () => {
  const h = harness({
    warming: { interval: 1_000, duration: 60_000 },
    cacheTtlMs: 30_000,
  });
  h.warmer.beginRequest(requestShape());
  h.advance(1_000);
  h.fire();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.requests.length, 0);

  h.advance(500);
  await h.warmer.endRequest();
  assert.equal(h.requests.length, 1);
  assert.match(JSON.stringify(h.requests[0].messages), /keep-alive/);
  assert.equal(h.warmer.active, true);
  assert.equal(h.timers[0].ms, 1_000);
});

test("a deferred ping is dropped when the cache lifetime has expired", async () => {
  const h = harness({
    warming: { interval: 1_000, duration: 10_000 },
    cacheTtlMs: 1_200,
  });
  h.warmer.beginRequest(requestShape());
  h.advance(1_000);
  h.fire();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.requests.length, 0);

  h.advance(500);
  await h.warmer.endRequest();
  assert.equal(h.requests.length, 0);
  assert.equal(h.warmer.active, false);
  assert.equal(h.timers.length, 0);
});

test("a deferred ping is dropped when the warming duration has expired", async () => {
  const h = harness({
    warming: { interval: 1_000, duration: 2_000 },
    cacheTtlMs: 1_500,
  });
  h.warmer.beginRequest(requestShape());
  h.advance(1_000);
  h.fire();
  await new Promise((resolve) => setImmediate(resolve));
  h.advance(2_000);
  await h.warmer.endRequest();
  assert.equal(h.requests.length, 0);
  assert.equal(h.warmer.active, false);
});

test("a miss stops warming until the next real request, which resumes it", async () => {
  const h = harness({
    warming: { interval: 1_000, duration: 10_000 },
    responses: [
      { cacheRead: 1, cacheWrite: 5 },
      { cacheRead: 10, cacheWrite: 0 },
    ],
  });
  await h.request();
  await h.warmer.tick();
  assert.equal(h.requests.length, 1);
  assert.equal(h.warmer.active, false);
  assert.equal(h.timers.length, 0);

  await h.warmer.tick();
  assert.equal(h.requests.length, 1);

  h.advance(5_000);
  await h.request();
  assert.equal(h.warmer.active, true);
  assert.equal(h.timers[0].ms, 1_000);
  await h.warmer.tick();
  assert.equal(h.requests.length, 2);
  assert.equal(h.warmer.active, true);
});

test("a warming ping does not extend the active window", async () => {
  const h = harness({
    warming: { interval: 4_000, duration: 6_000 },
    cacheTtlMs: 5_000,
  });
  await h.request();
  h.advance(4_000);
  await h.warmer.tick();
  assert.equal(h.requests.length, 1);
  // Next interval is t=8000 but the window still ends at t=6000.
  assert.equal(h.timers[0].ms, 2_000);
});

test("the warming window stops warming when its timer fires", async () => {
  const h = harness({
    warming: { interval: 1_000, duration: 2_000 },
    cacheTtlMs: 1_500,
  });
  await h.request();
  h.advance(1_000);
  h.fire();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.requests.length, 1);
  assert.equal(h.timers[0].ms, 1_000);

  h.advance(1_000);
  h.fire();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.requests.length, 1);
  assert.equal(h.warmer.active, false);
  assert.equal(h.timers.length, 0);
});

test("stop cancels warming and reset forgets the last request", async () => {
  const h = harness({
    warming: { interval: 1_000, duration: 10_000 },
    responses: [{ cacheRead: 10 }],
  });
  await h.request({
    messages: [{ role: "system", content: "recorded request" }],
  });
  h.warmer.stop();
  assert.equal(h.warmer.active, false);
  assert.equal(h.timers.length, 0);
  await h.warmer.tick();
  assert.equal(h.requests.length, 0);

  h.warmer.reset();
  await h.warmer.tick();
  assert.equal(h.requests.length, 0);
  await h.request({
    messages: [{ role: "system", content: "new request" }],
  });
  await h.warmer.tick();
  assert.equal(h.requests.length, 1);
  assert.match(JSON.stringify(h.requests[0].messages), /new request/);
  assert.doesNotMatch(
    JSON.stringify(h.requests[0].messages),
    /recorded request/,
  );
});
