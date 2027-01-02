// Reason: spec — verify PairingService single-use consumption, TTL expiry,
// expired-first pruning, and FIFO capacity eviction.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PairingService } from "../../dist/server/auth.js";
import { PAIRING_TTL_MS } from "../../dist/service/protocol.js";

test("PairingService issues unique single-use codes with 300s default TTL", () => {
  let now = 1_700_000_000_000;
  const pairing = new PairingService({ now: () => now });

  const first = pairing.issue();
  const second = pairing.issue();

  assert.equal(first.expires_in, Math.floor(PAIRING_TTL_MS / 1000));
  assert.equal(first.expires_in, 300);
  assert.match(first.code, /^[A-Za-z0-9_-]{22}$/);
  assert.notEqual(first.code, second.code);

  // Single-use: first consume succeeds, second fails.
  assert.equal(pairing.consume(first.code), true);
  assert.equal(pairing.consume(first.code), false);
  assert.equal(pairing.consume("unknown-code"), false);
  assert.equal(pairing.consume(""), false);

  // Unconsumed sibling code remains valid.
  assert.equal(pairing.consume(second.code), true);
});

test("PairingService expires codes at TTL boundary", () => {
  let now = 1_700_000_000_000;
  const pairing = new PairingService({ ttlMs: 5_000, now: () => now });

  const { code: validBefore } = pairing.issue();
  const { code: expiredAtBoundary } = pairing.issue();
  const { code: expiredAfter } = pairing.issue();

  now += 4_999;
  assert.equal(pairing.consume(validBefore), true);

  now += 1; // exact expiry boundary (now === expiresAt)
  assert.equal(pairing.consume(expiredAtBoundary), false);

  now += 1_000;
  assert.equal(pairing.consume(expiredAfter), false);
});

test("PairingService prunes expired codes before FIFO-evicting oldest live codes", () => {
  let now = 1_700_000_000_000;
  const pairing = new PairingService({
    ttlMs: 1_000,
    capacity: 3,
    now: () => now,
  });

  // Fill to capacity with 3 live codes.
  const c1 = pairing.issue().code;
  now += 100;
  const c2 = pairing.issue().code;
  now += 100;
  const c3 = pairing.issue().code;

  // Issuing c4 while all 3 are still live evicts oldest live code (c1).
  now += 100;
  const c4 = pairing.issue().code;

  assert.equal(pairing.consume(c1), false, "oldest live code evicted FIFO");
  assert.equal(pairing.consume(c2), true);
  assert.equal(pairing.consume(c3), true);
  assert.equal(pairing.consume(c4), true);

  // Now test expired-first pruning: issue 2 codes that will expire, then 1 newer code.
  const old1 = pairing.issue().code;
  const old2 = pairing.issue().code;
  now += 800;
  const live1 = pairing.issue().code;

  // Advance so old1 and old2 expire, while live1 is still valid.
  now += 300;
  const live2 = pairing.issue().code;
  const live3 = pairing.issue().code;

  assert.equal(pairing.consume(old1), false);
  assert.equal(pairing.consume(old2), false);
  assert.equal(
    pairing.consume(live1),
    true,
    "live code preserved because expired codes were pruned first",
  );
  assert.equal(pairing.consume(live2), true);
  assert.equal(pairing.consume(live3), true);
});
