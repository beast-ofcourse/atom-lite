const { priceWithTax } = require("./pricing");

function invoiceTotal(lines, discountPct, taxPct) {
  const subtotal = lines.reduce((sum, line) => sum + line.price * line.qty, 0);
  return priceWithTax(subtotal, discountPct, taxPct);
}

function formatInvoice(lines, discountPct, taxPct) {
  return `Invoice total: $${invoiceTotal(lines, discountPct, taxPct).toFixed(2)}`;
}

module.exports = { invoiceTotal, formatInvoice };
