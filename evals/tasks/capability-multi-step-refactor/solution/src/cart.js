const { priceWithTax } = require("./pricing");
function total(items, discountPct, taxPct) {
  const subtotal = items.reduce((s, i) => s + i.price * i.qty, 0);
  return priceWithTax(subtotal, discountPct, taxPct);
}
module.exports = { total };
