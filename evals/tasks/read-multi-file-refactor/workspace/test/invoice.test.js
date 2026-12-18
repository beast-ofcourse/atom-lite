const test = require("node:test");
const assert = require("node:assert/strict");
const { invoiceTotal, formatInvoice } = require("../src/invoice");

const lines = [
  { price: 12.5, qty: 4 },
  { price: 3, qty: 1 },
];

test("invoice total matches the shared pricing math", () => {
  assert.equal(invoiceTotal(lines, 10, 8), 51.52);
});

test("invoice formats the total as currency", () => {
  assert.equal(formatInvoice(lines, 10, 8), "Invoice total: $51.52");
});
