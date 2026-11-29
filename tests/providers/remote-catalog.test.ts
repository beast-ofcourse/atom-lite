import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { Models } from "@opencode-ai/models";
import {
  refreshRemoteCatalog,
  stopRemoteCatalogRefresh,
  getLastRefresh,
  _resetForTests,
} from "../../dist/providers/remote-catalog.js";
import {
  resolveModelCapabilities,
  clearRemoteCatalog,
  clearRemoteOverlay,
} from "../../dist/providers/model-catalog.js";

const providers = {
  acme: {
    id: "acme",
    name: "Acme",
    doc: "",
    env: [],
    npm: "",
    models: {
      "acme-live": {
        id: "acme-live",
        name: "Acme Live",
        description: "",
        attachment: false,
        reasoning: false,
        tool_call: true,
        modalities: { input: ["text"], output: ["text"] },
        open_weights: false,
        limit: { context: 77777, output: 4096 },
        release_date: "2026-01-01",
        last_updated: "2026-01-01",
      },
    },
  },
};

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

afterEach(() => {
  _resetForTests();
  clearRemoteCatalog();
  clearRemoteOverlay();
  stopRemoteCatalogRefresh();
});

test("refresh loads the authoritative catalog and makes its windows available", async () => {
  const seen: string[] = [];
  const fetch = async (input: string | URL | Request): Promise<Response> => {
    seen.push(String(input));
    return jsonResponse(providers);
  };
  const ok = await refreshRemoteCatalog({
    client: Models.make({ baseUrl: "https://catalog.test", fetch }),
  });

  assert.equal(ok, true);
  assert.ok(seen[0].startsWith("https://catalog.test/api.json"));
  assert.equal(
    resolveModelCapabilities("acme", "acme-live").contextWindow,
    77777,
  );
  assert.ok(getLastRefresh() > 0);
});

test("a failed refresh keeps the last known catalog", async () => {
  let fail = false;
  const fetch = async (): Promise<Response> => {
    if (fail) throw new Error("offline");
    return jsonResponse(providers);
  };
  const client = Models.make({ fetch });
  assert.equal(await refreshRemoteCatalog({ client }), true);
  fail = true;
  assert.equal(await refreshRemoteCatalog({ client }), false);

  assert.equal(
    resolveModelCapabilities("acme", "acme-live").contextWindow,
    77777,
  );
});

test("refresh is bounded by a timeout", async () => {
  let aborted = false;
  const fetch = (_input: unknown, init?: RequestInit): Promise<Response> =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        aborted = true;
        reject(new Error("aborted"));
      });
    });

  const ok = await refreshRemoteCatalog({
    client: Models.make({ fetch }),
    timeoutMs: 20,
  });

  assert.equal(ok, false);
  assert.equal(aborted, true);
});
