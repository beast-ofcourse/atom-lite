const test = require("node:test");
const assert = require("node:assert/strict");
const { cartTotal } = require("../src/cart");

test("cart total applies discount before tax", () => {
  const items = [
    { price: 20, qty: 3 },
    { price: 5, qty: 2 },
  ];
  assert.equal(cartTotal(items, 25, 20), 63);
});

test("cart total without a discount", () => {
  assert.equal(cartTotal([{ price: 10, qty: 1 }], 0, 10), 11);
});
