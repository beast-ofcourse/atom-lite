import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import { InMemorySession } from "../../dist/sessions/store.js";
import {
  clearRemoteCatalog,
  setRemoteCatalog,
} from "../../dist/providers/model-catalog.js";
import {
  computeUsageCost,
  costForUsage,
  resolveModelPricing,
} from "../../dist/usage/pricing.js";

function model(id: string, cost?: Record<string, number>) {
  return {
    id,
    name: id,
    description: "",
    attachment: false,
    reasoning: false,
    tool_call: true,
    modalities: { input: ["text"], output: ["text"] },
    open_weights: false,
    limit: { context: 100000, output: 8192 },
    release_date: "2026-01-01",
    last_updated: "2026-01-01",
    ...(cost ? { cost } : {}),
  };
}

function catalog(
  provider: string,
  models: Record<string, ReturnType<typeof model>>,
) {
  return {
    [provider]: {
      id: provider,
      name: provider,
      doc: "",
      env: ["TEST_KEY"],
      npm: "@ai-sdk/openai-compatible",
      api: "https://api.test/v1",
      models,
    },
  };
}

afterEach(() => {
  clearRemoteCatalog();
});

test("models.dev rates resolve for the exact provider with the live wire shape", () => {
  setRemoteCatalog(
    catalog("subq", {
      "subq-savant-1.5": model("subq-savant-1.5", {
        input: 0.1,
        output: 0.5,
        cache_read: 0.01,
      }),
    }),
  );
  const resolved = resolveModelPricing("subq", "subq-savant-1.5");
  assert.equal(resolved?.source, "models.dev");
  assert.deepEqual(resolved?.pricing, {
    input: 0.1,
    output: 0.5,
    cacheRead: 0.01,
  });
});

test("curated table wins over models.dev for the provider it names", () => {
  setRemoteCatalog(
    catalog("anthropic", {
      "claude-sonnet-4-5": model("claude-sonnet-4-5", {
        input: 999,
        output: 999,
        cache_read: 999,
        cache_write: 999,
      }),
    }),
  );
  const resolved = resolveModelPricing("anthropic", "claude-sonnet-4-5");
  assert.equal(resolved?.source, "curated");
  assert.deepEqual(resolved?.pricing, {
    input: 3,
    output: 15,
    cacheWrite: 3.75,
    cacheRead: 0.3,
  });
});

test("user config wins over curated and models.dev, scoped key then bare key", () => {
  setRemoteCatalog(
    catalog("anthropic", {
      "claude-sonnet-4-5": model("claude-sonnet-4-5", {
        input: 999,
        output: 999,
      }),
    }),
  );
  const scoped = resolveModelPricing("anthropic", "claude-sonnet-4-5", {
    userPrices: {
      "anthropic/claude-sonnet-4-5": { input: 1, output: 2 },
    },
  });
  assert.equal(scoped?.source, "config");
  assert.deepEqual(scoped?.pricing, { input: 1, output: 2 });

  const bare = resolveModelPricing("anthropic", "claude-sonnet-4-5", {
    userPrices: { "claude-sonnet-4-5": { input: 7, output: 8 } },
  });
  assert.equal(bare?.source, "config");
  assert.deepEqual(bare?.pricing, { input: 7, output: 8 });
});

test("rates never leak across providers on a cross-provider model match", () => {
  setRemoteCatalog(
    catalog("acme", {
      "shared-model": model("shared-model", { input: 10, output: 20 }),
    }),
  );
  assert.equal(resolveModelPricing("other", "shared-model"), undefined);
});

test("provider-reported positive cost wins over table rates", () => {
  const usage = {
    input: 100,
    output: 10,
    total: 110,
    cost: 0.5,
  };
  const cost = computeUsageCost({ input: 10, output: 20 }, usage);
  assert.ok(cost);
  assert.equal(cost.costUsd, 0.5);
});

test("zero pricing produces no cost instead of a fake $0", () => {
  assert.equal(
    computeUsageCost({ input: 0, output: 0 }, { input: 100, output: 10 }),
    undefined,
  );
});

test("the pasted sample bills $0.006376 at live subq rates", () => {
  setRemoteCatalog(
    catalog("subq", {
      "subq-savant-1.5": model("subq-savant-1.5", {
        input: 0.1,
        output: 0.5,
        cache_read: 0.01,
      }),
    }),
  );
  const cost = costForUsage("subq", "subq-savant-1.5", {
    input: 38300,
    output: 3100,
    cacheRead: 99600,
    cacheWrite: 0,
  });
  assert.ok(cost !== undefined);
  assert.ok(Math.abs(cost! - 0.006376) < 1e-12, String(cost));
});

test("a runtime turn persists provider and catalog-derived cost in its usage event", async () => {
  setRemoteCatalog(
    catalog("subq", {
      "subq-savant-1.5": model("subq-savant-1.5", {
        input: 0.1,
        output: 0.5,
        cache_read: 0.01,
      }),
    }),
  );
  const provider = new FakeProvider([
    {
      text: "ok",
      usage: {
        input: 38300,
        output: 3100,
        cacheRead: 99600,
        cacheWrite: 0,
        total: 141000,
      },
    },
  ]);
  (provider as any).id = "subq";
  const session = new InMemorySession("sess-pricing", "/tmp/ws");
  const runtime = new AgentRuntime({
    provider,
    model: "subq-savant-1.5",
    workspace: "/tmp/ws",
    tools: [],
  });
  await runtime.runAgentTurn("hi", session, new AbortController().signal);
  const usage = session.events.find(
    (event: any) => event.type === "usage",
  ) as any;
  assert.ok(usage);
  assert.equal(usage.provider, "subq");
  assert.equal(usage.model, "subq-savant-1.5");
  assert.ok(Math.abs(usage.cost - 0.006376) < 1e-12, String(usage.cost));
});
