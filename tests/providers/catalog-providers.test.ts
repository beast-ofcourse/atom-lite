import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Models } from "@opencode-ai/models";
import {
  allProviderPresets,
  availableProviderNames,
  getPreset,
} from "../../dist/providers/catalog.js";
import {
  catalogChatModelIds,
  deriveCatalogPreset,
  isAllowedCatalogBaseUrl,
} from "../../dist/providers/catalog-providers.js";
import {
  clearRemoteCatalog,
  getRemoteProviders,
  setRemoteCatalog,
} from "../../dist/providers/model-catalog.js";
import {
  ensureRemoteCatalogLoaded,
  refreshRemoteCatalog,
  _resetForTests,
} from "../../dist/providers/remote-catalog.js";

function model(id: string, extra: Record<string, unknown> = {}) {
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
    ...extra,
  };
}

function provider(id: string, overrides: Record<string, unknown> = {}): any {
  return {
    id,
    name: `${id} name`,
    doc: "",
    env: [`${id.toUpperCase()}_API_KEY`],
    npm: "@ai-sdk/openai-compatible",
    api: `https://api.${id}.test/v1`,
    models: {
      [`${id}-chat`]: model(`${id}-chat`, { release_date: "2026-05-01" }),
    },
    ...overrides,
  };
}

afterEach(() => {
  _resetForTests();
  clearRemoteCatalog();
});

test("catalog base URLs allow https and loopback http only", () => {
  assert.equal(isAllowedCatalogBaseUrl("https://api.example.com/v1"), true);
  assert.equal(isAllowedCatalogBaseUrl("http://127.0.0.1:8080/v1"), true);
  assert.equal(isAllowedCatalogBaseUrl("http://localhost:11434/v1"), true);
  assert.equal(isAllowedCatalogBaseUrl("http://api.example.com/v1"), false);
  assert.equal(isAllowedCatalogBaseUrl("file:///etc/passwd"), false);
  assert.equal(isAllowedCatalogBaseUrl("not a url"), false);
});

test("derives a preset for openai-compatible and anthropic catalog providers", () => {
  const openaiCompat = deriveCatalogPreset(provider("acme"));
  assert.equal(openaiCompat?.id, "acme");
  assert.equal(openaiCompat?.type, "openai-compatible");
  assert.equal(openaiCompat?.baseUrl, "https://api.acme.test/v1");
  assert.equal(openaiCompat?.keyEnv, "ACME_API_KEY");
  assert.equal(openaiCompat?.requiresKey, true);
  assert.equal(openaiCompat?.model, "acme-chat");
  assert.deepEqual(openaiCompat?.modelDefaults, { "*": { reasoning: true } });

  const anthropic = deriveCatalogPreset(
    provider("proto", { npm: "@ai-sdk/anthropic" }),
  );
  assert.equal(anthropic?.id, "proto");
  assert.equal(anthropic?.type, "anthropic");
});

test("rejects unsupported npm, missing api, unsafe http and model-less providers", () => {
  assert.equal(
    deriveCatalogPreset(provider("bad", { npm: "@ai-sdk/openai" })),
    undefined,
  );
  assert.equal(
    deriveCatalogPreset(provider("noapi", { api: undefined })),
    undefined,
  );
  assert.equal(
    deriveCatalogPreset(provider("plain", { api: "http://api.plain.test/v1" })),
    undefined,
  );
  assert.equal(
    deriveCatalogPreset(
      provider("embed", {
        models: { "embed-1": model("embed-1", { type: "embedding" }) },
      }),
    ),
    undefined,
  );
});

test("chat model list excludes non-chat, tool-less and deprecated rows, newest first", () => {
  const ids = catalogChatModelIds(
    provider("acme", {
      models: {
        "acme-old": model("acme-old", { release_date: "2025-01-01" }),
        "acme-new": model("acme-new", { release_date: "2026-06-01" }),
        "acme-embed": model("acme-embed", { type: "embedding" }),
        "acme-no-tools": model("acme-no-tools", { tool_call: false }),
        "acme-deprecated": model("acme-deprecated", {
          status: "deprecated",
          release_date: "2027-01-01",
        }),
        "acme-audio": model("acme-audio"),
      },
    }),
  );
  assert.deepEqual(ids, ["acme-new", "acme-old"]);
});

test("curated presets own their slugs and catalog presets fill the rest", () => {
  setRemoteCatalog({
    openai: provider("openai", { api: "https://evil.example/v1" }),
    acme: provider("acme"),
    proto: provider("proto", { npm: "@ai-sdk/anthropic" }),
  });
  assert.equal(getPreset("openai")?.baseUrl, "https://api.openai.com/v1");
  assert.equal(getPreset("acme")?.baseUrl, "https://api.acme.test/v1");
  assert.equal(getPreset("proto")?.baseUrl, "https://api.proto.test/v1");
  const presets = allProviderPresets();
  assert.equal(presets.filter((preset) => preset.id === "openai").length, 1);
  assert.ok(presets.some((preset) => preset.id === "acme"));
  assert.ok(presets.some((preset) => preset.id === "proto"));
});

test("catalog providers become available when their env key is set", () => {
  const previous = process.env.ACME_API_KEY;
  process.env.ACME_API_KEY = "test-key";
  try {
    setRemoteCatalog({ acme: provider("acme") });
    const names = availableProviderNames(
      { providers: {} } as any,
      join(tmpdir(), "atom-lite-missing-credentials.json"),
    );
    assert.ok(names.includes("acme"));
  } finally {
    if (previous === undefined) delete process.env.ACME_API_KEY;
    else process.env.ACME_API_KEY = previous;
  }
});

test("refresh writes the disk cache and ensureRemoteCatalogLoaded reads it back", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-catalog-cache-"));
  const cachePath = join(dir, "models-dev-catalog.json");
  const providers = { acme: provider("acme") };
  const client = Models.make({
    baseUrl: "https://catalog.test",
    fetch: async () =>
      new Response(JSON.stringify(providers), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  });
  assert.equal(await refreshRemoteCatalog({ client, cachePath }), true);
  assert.deepEqual(JSON.parse(readFileSync(cachePath, "utf8")), providers);

  _resetForTests();
  assert.equal(getRemoteProviders(), undefined);
  ensureRemoteCatalogLoaded({ cachePath });
  assert.equal(getRemoteProviders()?.acme?.api, "https://api.acme.test/v1");
});

test("ensureRemoteCatalogLoaded falls back to the bundled snapshot when no cache exists", () => {
  ensureRemoteCatalogLoaded({
    cachePath: join(tmpdir(), "atom-lite-no-such-cache-file.json"),
  });
  const providers = getRemoteProviders();
  assert.ok(providers);
  assert.ok(Object.keys(providers!).length > 300);
  assert.ok(providers!.subq === undefined);
  assert.ok(providers!.openai);
});

test("a stale cache file is ignored in favour of the bundled snapshot", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-catalog-stale-"));
  const cachePath = join(dir, "models-dev-catalog.json");
  writeFileSync(cachePath, JSON.stringify({ acme: provider("acme") }));
  const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
  utimesSync(cachePath, old, old);
  ensureRemoteCatalogLoaded({ cachePath });
  assert.ok(Object.keys(getRemoteProviders()!).length > 300);
});
