const test = require("node:test");
const assert = require("node:assert/strict");
const { receiptTotal, receiptSummary } = require("../src/receipt");

const entries = [
  { price: 4.25, qty: 2 },
  { price: 10, qty: 1 },
];

test("receipt total applies discount before tax", () => {
  assert.equal(receiptTotal(entries, 20, 5), 15.54);
});

test("receipt summary reports item count and total", () => {
  assert.equal(receiptSummary(entries, 20, 5), "3 items - $15.54");
});
