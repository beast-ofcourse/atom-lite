// Contract: cache lifetime strings are validated and parsed by one grammar,
// and effective lifetime resolution prefers the adapter's resolved cacheTtlMs
// over the profile's ttl string.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseCacheTtlMs,
  resolveCacheTtlMs,
} from "../../dist/providers/cache.js";

test("parseCacheTtlMs uses the same grammar as config validation", () => {
  assert.equal(parseCacheTtlMs("5m"), 300_000);
  assert.equal(parseCacheTtlMs("1h"), 3_600_000);
  assert.equal(parseCacheTtlMs("24h"), 86_400_000);
  assert.equal(parseCacheTtlMs("250ms"), 250);
  for (const invalid of ["0s", "05m", "5 minutes", "forever", ""]) {
    assert.equal(parseCacheTtlMs(invalid), undefined, invalid);
  }
});

test("resolveCacheTtlMs prefers cacheTtlMs and falls back to cacheProfile.ttl", () => {
  assert.equal(
    resolveCacheTtlMs({ cacheTtlMs: 1_000, cacheProfile: { ttl: "1h" } }),
    1_000,
  );
  assert.equal(resolveCacheTtlMs({ cacheProfile: { ttl: "1h" } }), 3_600_000);
  assert.equal(resolveCacheTtlMs({}), undefined);
});
