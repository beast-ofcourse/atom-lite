// Offline startup: an unreachable remote catalog must resolve to a contained
// failure, never a startup crash or a hang.
import { test } from "node:test";
import assert from "node:assert/strict";
import { refreshRemoteCatalog } from "../../dist/providers/remote-catalog.js";

test("refresh against an unreachable catalog resolves false", async () => {
  const ok = await refreshRemoteCatalog({
    baseUrl: "http://127.0.0.1:1",
    timeoutMs: 300,
  });
  assert.equal(ok, false);
});
