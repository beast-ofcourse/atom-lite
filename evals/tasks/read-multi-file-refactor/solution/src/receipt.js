const { priceWithTax } = require("./pricing");

function receiptTotal(entries, discountPct, taxPct) {
  const subtotal = entries.reduce(
    (sum, entry) => sum + entry.price * entry.qty,
    0,
  );
  return priceWithTax(subtotal, discountPct, taxPct);
}

function receiptSummary(entries, discountPct, taxPct) {
  const total = receiptTotal(entries, discountPct, taxPct);
  const itemCount = entries.reduce((sum, entry) => sum + entry.qty, 0);
  return `${itemCount} items - $${total.toFixed(2)}`;
}

module.exports = { receiptTotal, receiptSummary };
