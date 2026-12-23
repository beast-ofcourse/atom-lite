import { test } from "node:test";
import assert from "node:assert/strict";
import { pickStartupTip, STARTUP_TIPS } from "../../dist/cli/tips.js";

test("startup tips are 50-60 unique one-line tips", () => {
  assert.ok(
    STARTUP_TIPS.length >= 50 && STARTUP_TIPS.length <= 60,
    `expected 50-60 tips, got ${STARTUP_TIPS.length}`,
  );
  assert.equal(new Set(STARTUP_TIPS).size, STARTUP_TIPS.length);
  for (const tip of STARTUP_TIPS) {
    assert.ok(tip.trim().length > 0);
    assert.ok(tip.length <= 80, `tip too long (${tip.length}): ${tip}`);
    assert.doesNotMatch(tip, /[\r\n]/, `tip must be one line: ${tip}`);
  }
});

test("pickStartupTip maps an injected random value onto the pool", () => {
  assert.equal(
    pickStartupTip(() => 0),
    STARTUP_TIPS[0],
  );
  assert.equal(
    pickStartupTip(() => 0.999999),
    STARTUP_TIPS[STARTUP_TIPS.length - 1],
  );
  assert.equal(
    pickStartupTip(() => 1),
    STARTUP_TIPS[STARTUP_TIPS.length - 1],
  );
});
