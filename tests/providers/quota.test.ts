import { test } from "node:test";
import assert from "node:assert/strict";
import {
  fetchProviderUsage,
  hasQuotaEndpoint,
} from "../../dist/providers/quota.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("a provider without a quota endpoint reports unsupported", async () => {
  assert.equal(hasQuotaEndpoint("subq"), false);
  assert.deepEqual(await fetchProviderUsage("subq", { apiKey: "k" }), {
    status: "unsupported",
  });
});

test("a quota endpoint without an API key reports an error", async () => {
  assert.equal(hasQuotaEndpoint("opencode-go"), true);
  assert.deepEqual(await fetchProviderUsage("opencode-go"), {
    status: "error",
    message: "no API key",
  });
});

test("opencode-go usage parses rolling, weekly and monthly windows", async () => {
  const body = {
    usage: {
      rolling: { percent: 16.4, resetsAt: 1777819631597 },
      weekly: {
        percent: 4,
        resetsAt: "2026-05-01T00:00:00Z",
        status: "rate-limited",
      },
      monthly: null,
    },
  };
  let seenUrl = "";
  let seenAuth = "";
  const fetchImpl = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    seenUrl = String(input);
    seenAuth = String(
      (init?.headers as Record<string, string> | undefined)?.Authorization ??
        "",
    );
    return jsonResponse(body);
  }) as typeof fetch;

  const state = await fetchProviderUsage("opencode-go", {
    apiKey: "sk-go",
    fetch: fetchImpl,
  });
  assert.equal(seenUrl, "https://opencode.ai/zen/go/v1/usage");
  assert.equal(seenAuth, "Bearer sk-go");
  assert.equal(state.status, "ready");
  if (state.status !== "ready") return;
  assert.deepEqual(state.usage.limits, [
    { label: "5-hour", percentage: 16, resetAt: 1777819631597 },
    {
      label: "Weekly",
      percentage: 4,
      resetAt: Date.parse("2026-05-01T00:00:00Z"),
      detail: "rate limited",
    },
  ]);
});

test("zai quota response parses labels, plan and reset times", async () => {
  const body = {
    code: 200,
    data: {
      limits: [
        {
          type: "TOKENS_LIMIT",
          unit: 3,
          percentage: 16,
          nextResetTime: 1777819631597,
        },
        {
          type: "TOKENS_LIMIT",
          unit: 6,
          percentage: 4,
          nextResetTime: 1778262784969,
        },
        {
          type: "TIME_LIMIT",
          unit: 5,
          percentage: 0,
          nextResetTime: 1780336384978,
        },
      ],
      level: "lite",
    },
  };
  const state = await fetchProviderUsage("zai", {
    apiKey: "sk-zai",
    fetch: (async () => jsonResponse(body)) as typeof fetch,
  });
  assert.equal(state.status, "ready");
  if (state.status !== "ready") return;
  assert.equal(state.usage.plan, "lite");
  assert.deepEqual(state.usage.limits, [
    { label: "5-hour tokens", percentage: 16, resetAt: 1777819631597 },
    { label: "Weekly tokens", percentage: 4, resetAt: 1778262784969 },
    {
      label: "Subscription time",
      percentage: 0,
      resetAt: 1780336384978,
    },
  ]);
});

test("anthropic subscription usage parses limits, windows and credits", async () => {
  const body = {
    limits: [
      {
        kind: "session",
        percent: 35.4,
        resets_at: "2026-02-06T22:00:00+00:00",
      },
      {
        kind: "weekly_all",
        percent: 14.0,
        resets_at: "2026-02-09T00:00:00+00:00",
      },
      {
        kind: "weekly_scoped",
        percent: 39.0,
        scope: { model: { display_name: "Sonnet" } },
      },
      { kind: "future_limit", percent: 2 },
    ],
    spend: {
      enabled: true,
      percent: 60,
      used: { amount_minor: 1234, currency: "USD", exponent: 2 },
    },
  };
  let seenUrl = "";
  let seenHeaders: Record<string, string> = {};
  const fetchImpl = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    seenUrl = String(input);
    seenHeaders = (init?.headers ?? {}) as Record<string, string>;
    return jsonResponse(body);
  }) as typeof fetch;
  const state = await fetchProviderUsage("anthropic", {
    apiKey: "oauth-token",
    fetch: fetchImpl,
  });
  assert.equal(seenUrl, "https://api.anthropic.com/api/oauth/usage");
  assert.equal(seenHeaders.Authorization, "Bearer oauth-token");
  assert.equal(seenHeaders["anthropic-beta"], "oauth-2025-04-20");
  assert.equal(state.status, "ready");
  if (state.status !== "ready") return;
  assert.deepEqual(state.usage.limits, [
    {
      label: "Current session",
      percentage: 35,
      resetAt: Date.parse("2026-02-06T22:00:00+00:00"),
    },
    {
      label: "Current week (all models)",
      percentage: 14,
      resetAt: Date.parse("2026-02-09T00:00:00+00:00"),
    },
    { label: "Current week (Sonnet)", percentage: 39 },
    { label: "future_limit", percentage: 2 },
    { label: "Usage credits", percentage: 60, detail: "$12.34 spent" },
  ]);
});

test("anthropic legacy utilization windows are used when limits is empty", async () => {
  const body = {
    limits: [],
    five_hour: { utilization: 5.0, resets_at: "2026-02-06T22:00:00+00:00" },
    seven_day: { utilization: 2.0 },
    seven_day_opus: { utilization: 1.0 },
    extra_usage: {
      is_enabled: true,
      utilization: 25,
      used_credits: 500,
      currency: "EUR",
      decimal_places: 2,
    },
  };
  const state = await fetchProviderUsage("anthropic", {
    apiKey: "oauth-token",
    fetch: (async () => jsonResponse(body)) as typeof fetch,
  });
  assert.equal(state.status, "ready");
  if (state.status !== "ready") return;
  assert.deepEqual(state.usage.limits, [
    {
      label: "Current session",
      percentage: 5,
      resetAt: Date.parse("2026-02-06T22:00:00+00:00"),
    },
    { label: "Current week (all models)", percentage: 2 },
    { label: "Current week (Opus)", percentage: 1 },
    {
      label: "Usage credits",
      percentage: 25,
      detail: "5.00 EUR spent",
    },
  ]);
});

test("openai platform usage parses plan and rate-limit windows", async () => {
  const body = {
    plan_type: "plus",
    rate_limit: {
      primary_window: {
        used_percent: 42.6,
        limit_window_seconds: 18000,
        reset_at: 1777819631,
      },
      secondary_window: {
        used_percent: 10,
        limit_window_seconds: 604800,
        reset_at: 1778262784,
      },
    },
  };
  let seenUrl = "";
  const state = await fetchProviderUsage("openai", {
    apiKey: "oauth-token",
    fetch: (async (input: string | URL | Request) => {
      seenUrl = String(input);
      return jsonResponse(body);
    }) as typeof fetch,
  });
  assert.equal(seenUrl, "https://chatgpt.com/backend-api/wham/usage");
  assert.equal(state.status, "ready");
  if (state.status !== "ready") return;
  assert.equal(state.usage.plan, "plus");
  assert.deepEqual(state.usage.limits, [
    {
      label: "5-hour usage",
      percentage: 43,
      resetAt: 1777819631 * 1000,
    },
    {
      label: "Weekly usage",
      percentage: 10,
      resetAt: 1778262784 * 1000,
    },
  ]);
});

test("an openai usage response with no plan or limits is an error", async () => {
  const state = await fetchProviderUsage("openai", {
    apiKey: "oauth-token",
    fetch: (async () => jsonResponse({ rate_limit: {} })) as typeof fetch,
  });
  assert.equal(state.status, "error");
  if (state.status !== "error") return;
  assert.match(state.message, /contained no plan or rate limits/);
});

test("a non-2xx quota response reports HTTP status", async () => {
  const state = await fetchProviderUsage("zai", {
    apiKey: "sk-zai",
    fetch: (async () => jsonResponse({ error: "nope" }, 500)) as typeof fetch,
  });
  assert.deepEqual(state, { status: "error", message: "HTTP 500" });
});
