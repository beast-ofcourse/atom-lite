// E2E contract: spec Testing Decisions end-to-end bullet, infra half. The real
// client emitter drives the real Worker handler over an in-process D1
// (node:sqlite), proving both packages agree on the batch shape, endpoint
// paths, hashing, erasure and stats without any Cloudflare account or network.
// Requires the root package to be built first (`npm run build:fast`).
import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import handler from "../src/index.ts";
import { countRows, createHarness, storedText } from "./fake-d1.ts";

const DIST_CLIENT = new URL(
  "../../../dist/telemetry/client.js",
  import.meta.url,
);

test("client session flows through the Worker into D1, then erases and stats", async () => {
  assert.equal(
    existsSync(DIST_CLIENT),
    true,
    "build the root package first: npm run build:fast",
  );
  const { createTelemetryClient } = await import(DIST_CLIENT.href);
  const { resolveTelemetryConfig } = await import(
    new URL("../../../dist/telemetry/config.js", import.meta.url).href
  );
  const { TelemetryIdentityStore } = await import(
    new URL("../../../dist/telemetry/identity.js", import.meta.url).href
  );
  const { TelemetryQueue } = await import(
    new URL("../../../dist/telemetry/queue.js", import.meta.url).href
  );

  const { db, env } = createHarness();
  const root = mkdtempSync(join(tmpdir(), "atom-telemetry-contract-"));
  const urls: string[] = [];
  const client = createTelemetryClient({
    config: resolveTelemetryConfig(
      // Loopback base satisfies endpoint validation; the transport routes to
      // the handler, so nothing is actually dialed.
      { enabled: true, endpoint: "http://127.0.0.1:1" },
      {},
    ),
    identity: new TelemetryIdentityStore(join(root, "config")),
    queue: new TelemetryQueue(join(root, "cache")),
    transport: async (url, body) => {
      urls.push(new URL(url).pathname);
      const res = await handler.fetch(
        new Request(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        }),
        env,
      );
      return { status: res.status };
    },
    surface: "headless",
    flushIntervalMs: 0,
  });

  client.sessionStart({ resumed: false });
  client.turnEnd({ outcome: "completed", durationMs: 1200, toolCallCount: 1 });
  client.toolRun({ tool: "read", outcome: "ok", durationMs: 40 });
  client.commandRun({ command: "help", via: "tui" });
  client.error({ errorClass: "network", source: "provider" });
  client.sessionEnd({ durationMs: 5000, endReason: "exit" });
  await client.shutdown();

  assert.ok(
    urls.every((p) => p === "/v1/events"),
    `urls: ${urls}`,
  );
  assert.equal(countRows(db, "installs"), 1);
  assert.equal(countRows(db, "daily_active"), 1);
  assert.equal(countRows(db, "events"), 8);

  const stats = async (auth: boolean): Promise<Response> =>
    handler.fetch(
      new Request("http://worker.test/v1/stats?days=7", {
        headers: auth ? { authorization: "Bearer test-stats-token" } : {},
      }),
      env,
    );
  assert.equal((await stats(true)).status, 200);
  assert.equal((await stats(false)).status, 401);
  const before = (await (await stats(true)).json()) as {
    activeInstalls: { d1: number };
    installsTotal: number;
  };
  assert.equal(before.installsTotal, 1);

  assert.equal(await client.erase(), true);
  assert.equal(countRows(db, "installs"), 0);
  assert.equal(countRows(db, "daily_active"), 0);
  assert.equal(countRows(db, "events"), 0);
  assert.equal(
    storedText(db).includes("11111111-1111-4111-8111-111111111111"),
    false,
  );
});
