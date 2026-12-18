function priceWithTax(subtotal, discountPct, taxPct) {
  const discounted = subtotal * (1 - discountPct / 100);
  const tax = discounted * (taxPct / 100);
  return Math.round((discounted + tax) * 100) / 100;
}

module.exports = { priceWithTax };
