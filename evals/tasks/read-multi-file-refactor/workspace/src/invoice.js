function invoiceTotal(lines, discountPct, taxPct) {
  const subtotal = lines.reduce((sum, line) => sum + line.price * line.qty, 0);
  const discounted = subtotal * (1 - discountPct / 100);
  const tax = discounted * (taxPct / 100);
  return Math.round((discounted + tax) * 100) / 100;
}

function formatInvoice(lines, discountPct, taxPct) {
  return `Invoice total: $${invoiceTotal(lines, discountPct, taxPct).toFixed(2)}`;
}

module.exports = { invoiceTotal, formatInvoice };
