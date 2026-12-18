const { priceWithTax } = require("./pricing");

function cartTotal(items, discountPct, taxPct) {
  const subtotal = items.reduce((sum, item) => sum + item.price * item.qty, 0);
  return priceWithTax(subtotal, discountPct, taxPct);
}

module.exports = { cartTotal };
