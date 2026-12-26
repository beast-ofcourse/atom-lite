import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import type {
  Model,
  ModelMetadata,
  ProviderMap,
  ReasoningOption,
} from "@opencode-ai/models";
import { supportsVisionFromModelEntry } from "../../dist/providers/context-window.js";
import {
  mapUpstreamModel,
  setRemoteOverlay,
  clearRemoteOverlay,
  setRemoteCatalog,
  clearRemoteCatalog,
  catalogLookup,
  resolveModelCapabilities,
} from "../../dist/providers/model-catalog.js";

function catalogFixture(
  model: Partial<Model> & { id: string },
  provider = "acme",
): ProviderMap {
  const full: Model = {
    id: model.id,
    name: model.id,
    description: "",
    attachment: false,
    reasoning: false,
    tool_call: true,
    modalities: { input: ["text"], output: ["text"] },
    open_weights: false,
    limit: { context: 0, output: 0 },
    release_date: "2026-01-01",
    last_updated: "2026-01-01",
    ...model,
  };
  return {
    [provider]: {
      id: provider,
      name: provider,
      doc: "",
      env: [],
      npm: "",
      models: { [model.id]: full },
    },
  };
}

afterEach(() => {
  clearRemoteOverlay();
  clearRemoteCatalog();
});

test("bundled model index matches the pinned snapshot", () => {
  const require = createRequire(import.meta.url);
  const snapshot = require("@opencode-ai/models/snapshot") as {
    providers: Record<string, { models?: Record<string, unknown> }>;
  };
  const expected = [
    ...new Set(
      Object.values(snapshot.providers).flatMap((provider) =>
        Object.keys(provider.models ?? {}),
      ),
    ),
  ].sort();
  const index =
    require("../../dist/providers/model-catalog.index.json") as string[];
  assert.deepEqual(index, expected);
});

test("bundled compact catalog matches the pinned snapshot for every model", () => {
  const require = createRequire(import.meta.url);
  const snapshot = require("@opencode-ai/models/snapshot") as {
    providers: ProviderMap;
    models: Record<string, ModelMetadata>;
  };
  const positive = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isFinite(value) && value > 0
      ? Math.floor(value)
      : undefined;
  const catalogProviderId = (provider: string): string => {
    const id = provider.toLowerCase();
    if (id === "openai-compatible") return "openai";
    if (id === "gemini") return "google";
    return id;
  };
  const direct = (provider: string, model: string) => {
    const entry =
      snapshot.providers[catalogProviderId(provider)]?.models?.[model];
    return entry
      ? {
          id: entry.id,
          contextWindow: positive(entry.limit?.context),
          maxTokens: positive(entry.limit?.output),
          reasoning: entry.reasoning === true,
          reasoningOptions: entry.reasoning_options,
          supportsVision: supportsVisionFromModelEntry(entry),
        }
      : undefined;
  };
  const anyProvider = (model: string) => {
    const candidates: Model[] = [];
    for (const providerId of Object.keys(snapshot.providers).sort()) {
      const entry = snapshot.providers[providerId]?.models?.[model];
      if (entry) candidates.push(entry);
    }
    if (candidates.length === 0) return undefined;
    const canonical = candidates.reduce<ModelMetadata | undefined>(
      (found, entry) => {
        if (found || !entry.canonical_model_id) return found;
        return snapshot.models[entry.canonical_model_id];
      },
      undefined,
    );
    const reasoning = canonical
      ? canonical.reasoning === true
      : candidates.some((entry) => entry.reasoning === true);
    const candidateVision = candidates.map(supportsVisionFromModelEntry);
    const supportsVision =
      (canonical ? supportsVisionFromModelEntry(canonical) : undefined) ??
      (candidateVision.includes(true)
        ? true
        : candidateVision.includes(false)
          ? false
          : undefined);
    const maxPositive = (pick: (entry: Model) => number | undefined) => {
      let best: number | undefined;
      for (const entry of candidates) {
        const value = positive(pick(entry));
        if (value !== undefined && (best === undefined || value > best))
          best = value;
      }
      return best;
    };
    return {
      id: model,
      contextWindow:
        positive(canonical?.limit?.context) ??
        maxPositive((entry) => entry.limit?.context),
      maxTokens:
        positive(canonical?.limit?.output) ??
        maxPositive((entry) => entry.limit?.output),
      reasoning,
      reasoningOptions: reasoning
        ? candidates.find((entry) => entry.reasoning_options?.length)
            ?.reasoning_options
        : undefined,
      supportsVision,
    };
  };

  const uniqueModels = new Set<string>();
  for (const [providerId, provider] of Object.entries(snapshot.providers)) {
    for (const [modelId] of Object.entries(provider.models ?? {})) {
      uniqueModels.add(modelId);
      assert.deepEqual(
        catalogLookup(providerId, modelId),
        direct(providerId, modelId),
        `${providerId}/${modelId}`,
      );
    }
  }
  for (const modelId of [...uniqueModels].sort()) {
    assert.deepEqual(
      catalogLookup("custom-profile-unknown", modelId),
      anyProvider(modelId),
      `any-provider ${modelId}`,
    );
  }
});

test("map upstream metadata to catalog entry", () => {
  const entry = mapUpstreamModel("acme", {
    id: "acme-large",
    context_length: 128000,
    max_tokens: 4096,
    supports_reasoning: true,
  });
  assert.equal(entry.id, "acme-large");
  assert.equal(entry.contextWindow, 128000);
  assert.equal(entry.maxTokens, 4096);
  assert.equal(entry.reasoning, true);
  assert.ok(entry.thinkingLevelMap);
});

test("kilo gateway models resolve from the catalog seed", () => {
  assert.equal(
    resolveModelCapabilities("kilo", "kilo-auto/free").contextWindow,
    256000,
  );
  assert.equal(
    resolveModelCapabilities("kilo", "kilo-auto/efficient").contextWindow,
    1000000,
  );
});

test("remote overlay wins over seed", () => {
  clearRemoteOverlay();
  setRemoteOverlay({
    openai: [{ id: "gpt-4o", contextWindow: 999999, reasoning: false }],
  });
  const entry = catalogLookup("openai", "gpt-4o");
  assert.equal(entry?.contextWindow, 999999);
  clearRemoteOverlay();
  assert.equal(catalogLookup("openai", "gpt-4o")?.contextWindow, 128000);
});

test("user override wins over overlay and seed", () => {
  clearRemoteOverlay();
  setRemoteOverlay({
    openai: [{ id: "gpt-4o", contextWindow: 999999, reasoning: false }],
  });
  const resolved = resolveModelCapabilities("openai", "gpt-4o", {
    override: { contextWindow: 123 },
  });
  assert.equal(resolved.contextWindow, 123);
  clearRemoteOverlay();
});

test("explicit config window wins over live metadata and catalog", () => {
  setRemoteCatalog(
    catalogFixture({
      id: "acme-large",
      limit: { context: 50000, output: 4096 },
    }),
  );
  const resolved = resolveModelCapabilities("acme", "acme-large", {
    override: { contextWindow: 12345 },
    liveMetadata: { context_length: 77777 },
  });
  assert.equal(resolved.contextWindow, 12345);
});

test("live provider metadata wins over catalog but not explicit config", () => {
  setRemoteCatalog(
    catalogFixture({
      id: "acme-large",
      limit: { context: 50000, output: 4096 },
    }),
  );
  assert.equal(
    resolveModelCapabilities("acme", "acme-large", {
      liveMetadata: { n_ctx: 77777 },
    }).contextWindow,
    77777,
  );
  assert.equal(
    resolveModelCapabilities("acme", "acme-large", {
      profileContextWindow: 33333,
      liveMetadata: { n_ctx: 77777 },
    }).contextWindow,
    33333,
  );
});

test("catalog window wins over the known-family fallback", () => {
  setRemoteCatalog(
    catalogFixture(
      { id: "gpt-4o", limit: { context: 90000, output: 4096 } },
      "openai",
    ),
  );
  assert.equal(
    resolveModelCapabilities("openai", "gpt-4o").contextWindow,
    90000,
  );
});

test("known families supply a window when no catalog knows the model", () => {
  assert.equal(
    resolveModelCapabilities("custom-profile", "gpt-4o-mini").contextWindow,
    128000,
  );
});

test("a model unknown everywhere keeps its window unresolved", () => {
  assert.equal(
    resolveModelCapabilities("custom-profile", "totally-unknown-xyz")
      .contextWindow,
    undefined,
  );
});

test("bundled snapshot resolves known metadata without network", () => {
  const resolved = resolveModelCapabilities("openai", "gpt-4o");
  assert.equal(resolved.contextWindow, 128000);
  assert.equal(resolved.maxTokens, 16384);
  assert.equal(resolved.reasoning, false);
});

test("effort declarations yield exactly the published effort variants", () => {
  setRemoteCatalog(
    catalogFixture({
      id: "acme-reasoning",
      reasoning: true,
      reasoning_options: [
        { type: "effort", values: ["low", "high", "default"] },
      ],
      limit: { context: 100000, output: 16000 },
    }),
  );
  const variants = resolveModelCapabilities("acme", "acme-reasoning").variants!;
  assert.deepEqual(
    variants.map((v) => v.id),
    ["default", "low", "high"],
  );
  assert.deepEqual(variants[0].settings, undefined);
  assert.deepEqual(variants[1].settings, { reasoningEffort: "low" });
});

test("toggle declarations yield off and on variants", () => {
  setRemoteCatalog(
    catalogFixture({
      id: "acme-toggle",
      reasoning: true,
      reasoning_options: [{ type: "toggle" }],
      limit: { context: 100000, output: 16000 },
    }),
  );
  const variants = resolveModelCapabilities("acme", "acme-toggle").variants!;
  assert.deepEqual(
    variants.map((v) => v.id),
    ["default", "none", "thinking"],
  );
  assert.deepEqual(variants[1].settings, { reasoning: false });
  assert.deepEqual(variants[2].settings, {
    reasoning: true,
    reasoningEffort: "low",
  });
});

test("budget variants stay below the output limit", () => {
  setRemoteCatalog(
    catalogFixture({
      id: "acme-budget",
      reasoning: true,
      reasoning_options: [{ type: "budget_tokens", min: 128, max: 32768 }],
      limit: { context: 100000, output: 16000 },
    }),
  );
  const variants = resolveModelCapabilities("acme", "acme-budget").variants!;
  assert.deepEqual(
    variants.map((v) => v.id),
    ["default", "high", "max"],
  );
  const maxSetting = variants[2].settings?.reasoningBudget;
  assert.equal(typeof maxSetting, "number");
  assert.ok(maxSetting! < 16000);
  assert.ok(variants[1].settings!.reasoningBudget < maxSetting!);
});

test("budget declarations without a published max are capped by output", () => {
  setRemoteCatalog(
    catalogFixture({
      id: "acme-budget",
      reasoning: true,
      reasoning_options: [{ type: "budget_tokens", min: 128 }],
      limit: { context: 100000, output: 16000 },
    }),
  );
  assert.equal(
    resolveModelCapabilities("acme", "acme-budget").variants![2].settings
      ?.reasoningBudget,
    15999,
  );
});

test("a legacy thinking map supplies effort variants when no declaration exists", () => {
  setRemoteOverlay({
    acme: [
      {
        id: "acme-legacy",
        contextWindow: 100000,
        maxTokens: 16000,
        reasoning: true,
        thinkingLevelMap: { off: null, low: "low", high: "high" },
      },
    ],
  });
  const variants = resolveModelCapabilities("acme", "acme-legacy").variants!;
  assert.deepEqual(
    variants.map((variant) => variant.id),
    ["default", "low", "high"],
  );
  assert.deepEqual(variants[1].settings, { reasoningEffort: "low" });
});

test("a bare reasoning boolean gets the default effort ladder", () => {
  setRemoteCatalog(
    catalogFixture({
      id: "acme-bare",
      reasoning: true,
      limit: { context: 100000, output: 16000 },
    }),
  );
  const resolved = resolveModelCapabilities("acme", "acme-bare");
  assert.equal(resolved.reasoning, true);
  assert.deepEqual(
    resolved.variants!.map((variant) => variant.id),
    ["default", "low", "medium", "high"],
  );
});

test("non-reasoning models get no variants", () => {
  setRemoteCatalog(
    catalogFixture({
      id: "acme-plain",
      reasoning: false,
      limit: { context: 100000, output: 16000 },
    }),
  );
  assert.deepEqual(resolveModelCapabilities("acme", "acme-plain").variants, []);
});

test("config can declare reasoning options for a custom model", () => {
  const options: ReasoningOption[] = [{ type: "toggle" }];
  setRemoteCatalog(
    catalogFixture({
      id: "acme-custom",
      reasoning: false,
      limit: { context: 100000, output: 16000 },
    }),
  );
  const resolved = resolveModelCapabilities("acme", "acme-custom", {
    override: { reasoning: true, reasoningOptions: options },
  });
  assert.equal(resolved.reasoning, true);
  assert.deepEqual(
    resolved.variants!.map((v) => v.id),
    ["default", "none", "thinking"],
  );
});

test("a custom profile resolves a model the catalog lists under another provider", () => {
  setRemoteCatalog(
    catalogFixture(
      {
        id: "acme-shared",
        reasoning: true,
        reasoning_options: [{ type: "effort", values: ["low", "high"] }],
        limit: { context: 200000, output: 32000 },
      },
      "acme",
    ),
  );
  const resolved = resolveModelCapabilities("my-proxy", "acme-shared");
  assert.equal(resolved.reasoning, true);
  assert.equal(resolved.contextWindow, 200000);
  assert.deepEqual(
    resolved.variants!.map((variant) => variant.id),
    ["default", "low", "high"],
  );
});

test("the profile's own catalog entry wins over a cross-provider match", () => {
  setRemoteCatalog({
    ...catalogFixture(
      { id: "shared", limit: { context: 100000, output: 8000 } },
      "alpha",
    ),
    ...catalogFixture(
      { id: "shared", limit: { context: 900000, output: 64000 } },
      "beta",
    ),
  });
  assert.equal(
    resolveModelCapabilities("beta", "shared").contextWindow,
    900000,
  );
});

test("the cross-provider fallback does not invent reasoning", () => {
  setRemoteCatalog(
    catalogFixture(
      { id: "plain-shared", reasoning: false, limit: { context: 100000 } },
      "acme",
    ),
  );
  const resolved = resolveModelCapabilities("my-proxy", "plain-shared");
  assert.equal(resolved.reasoning, false);
  assert.deepEqual(resolved.variants, []);
});

test("a bundled reasoning model resolves through a custom profile", () => {
  const resolved = resolveModelCapabilities("my-proxy", "deepseek-v4.1-flash");
  assert.equal(resolved.reasoning, true);
  assert.ok((resolved.variants?.length ?? 0) > 1);
});

test("vision resolves from catalog input modalities", () => {
  setRemoteCatalog(
    catalogFixture({
      id: "acme-vision",
      modalities: { input: ["text", "image", "pdf"], output: ["text"] },
    }),
  );
  assert.equal(
    resolveModelCapabilities("acme", "acme-vision").supportsVision,
    true,
  );
});

test("text-only catalog modalities resolve vision off", () => {
  setRemoteCatalog(catalogFixture({ id: "acme-text" }));
  assert.equal(
    resolveModelCapabilities("acme", "acme-text").supportsVision,
    false,
  );
});

test("explicit vision config wins over catalog modalities", () => {
  setRemoteCatalog(catalogFixture({ id: "acme-text" }));
  assert.equal(
    resolveModelCapabilities("acme", "acme-text", {
      override: { supportsVision: true },
    }).supportsVision,
    true,
  );
  assert.equal(
    resolveModelCapabilities("acme", "acme-text", {
      profileSupportsVision: false,
    }).supportsVision,
    false,
  );
});

test("live vision metadata wins over catalog modalities", () => {
  setRemoteCatalog(catalogFixture({ id: "acme-text" }));
  assert.equal(
    resolveModelCapabilities("acme", "acme-text", {
      liveMetadata: { supports_vision: true },
    }).supportsVision,
    true,
  );
});

// Regression: adapters report ModelInfo with a camelCase supportsVision, and
// that value must not be discarded by the resolver.
test("live ModelInfo metadata resolves vision in both directions", () => {
  setRemoteCatalog(catalogFixture({ id: "acme-live" }));
  assert.equal(
    resolveModelCapabilities("acme", "acme-live", {
      liveMetadata: { supportsVision: false },
    }).supportsVision,
    false,
  );
  assert.equal(
    resolveModelCapabilities("acme", "acme-live", {
      liveMetadata: { supportsVision: true },
    }).supportsVision,
    true,
  );
});

test("an attachment-only catalog entry resolves vision", () => {
  setRemoteCatalog(
    catalogFixture({
      id: "acme-attach",
      attachment: true,
      modalities: undefined,
    }),
  );
  assert.equal(
    resolveModelCapabilities("acme", "acme-attach").supportsVision,
    true,
  );
});

test("any provider claiming vision wins over another denying it", () => {
  setRemoteCatalog({
    ...catalogFixture(
      {
        id: "shared-vision",
        modalities: { input: ["text"], output: ["text"] },
      },
      "alpha",
    ),
    ...catalogFixture(
      {
        id: "shared-vision",
        modalities: { input: ["text", "image"], output: ["text"] },
      },
      "beta",
    ),
  });
  assert.equal(
    resolveModelCapabilities("my-proxy", "shared-vision").supportsVision,
    true,
  );
});

test("bundled snapshot resolves vision for a known multimodal model", () => {
  assert.equal(
    resolveModelCapabilities("openai", "gpt-4o").supportsVision,
    true,
  );
});

test("a model unknown everywhere keeps vision unresolved", () => {
  assert.equal(
    resolveModelCapabilities("custom-profile", "totally-unknown-xyz")
      .supportsVision,
    undefined,
  );
});
