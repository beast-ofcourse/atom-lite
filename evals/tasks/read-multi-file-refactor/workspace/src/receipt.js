function receiptTotal(entries, discountPct, taxPct) {
  const subtotal = entries.reduce(
    (sum, entry) => sum + entry.price * entry.qty,
    0,
  );
  const discounted = subtotal * (1 - discountPct / 100);
  const tax = discounted * (taxPct / 100);
  return Math.round((discounted + tax) * 100) / 100;
}

function receiptSummary(entries, discountPct, taxPct) {
  const total = receiptTotal(entries, discountPct, taxPct);
  const itemCount = entries.reduce((sum, entry) => sum + entry.qty, 0);
  return `${itemCount} items - $${total.toFixed(2)}`;
}

module.exports = { receiptTotal, receiptSummary };
