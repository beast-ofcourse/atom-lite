import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveModelCapabilities } from "../../dist/providers/model-catalog.js";
import {
  clampVariant,
  modelFacts,
  nextVariant,
  rejectVariantChange,
  variantIds,
  variantStatus,
} from "../../dist/cli/variant-controls.js";

function reasoningModel() {
  return resolveModelCapabilities("acme", "acme-reasoning", {
    override: {
      contextWindow: 200_000,
      reasoning: true,
      reasoningOptions: [{ type: "effort", values: ["low", "high"] }],
    },
  });
}

function plainModel() {
  return resolveModelCapabilities("acme", "acme-obscure-9999", {
    override: { reasoning: false },
  });
}

test("variant options are the implicit default plus the model's accepted ids", () => {
  assert.deepEqual(variantIds(reasoningModel()), ["default", "low", "high"]);
});

test("a model with no variants offers no variant decision", () => {
  assert.deepEqual(variantIds(plainModel()), []);
  assert.equal(clampVariant(plainModel(), "high"), undefined);
  assert.equal(nextVariant(plainModel(), "default"), undefined);
  assert.equal(variantStatus(plainModel(), "high"), undefined);
});

test("an unsupported variant clamps to the implicit default", () => {
  assert.equal(clampVariant(reasoningModel(), "max"), "default");
  assert.equal(clampVariant(reasoningModel(), "low"), "low");
});

test("cycling variants wraps around the accepted ids", () => {
  const model = reasoningModel();
  assert.equal(nextVariant(model, "default"), "low");
  assert.equal(nextVariant(model, "high"), "default");
  assert.equal(nextVariant(model, "unknown"), "default");
});

test("status reports the active variant only when variants exist", () => {
  assert.equal(variantStatus(reasoningModel(), "high"), "variant: high");
  assert.equal(variantStatus(plainModel(), "high"), undefined);
});

test("model facts show the resolved window and reasoning capability", () => {
  assert.equal(modelFacts(reasoningModel()), "200k · reasoning");
});

test("model facts keep an unknown window as a question mark", () => {
  assert.equal(modelFacts(plainModel()), "? · no reasoning");
});

test("variant changes are refused while a turn owns the loop", () => {
  const notices: string[] = [];
  assert.equal(
    rejectVariantChange(
      () => true,
      (m) => notices.push(m),
    ),
    true,
  );
  assert.equal(
    rejectVariantChange(
      () => false,
      (m) => notices.push(m),
    ),
    false,
  );
  assert.deepEqual(notices, ["cannot change variants while a turn is running"]);
});
