function priceCart(items, discountPct, taxPct) {
  const subtotal = items.reduce((s, i) => s + i.price * i.qty, 0);
  const discounted = subtotal - discountPct;
  const tax = discounted * (taxPct / 100);
  return Math.round((discounted + tax) * 100) / 100;
}
module.exports = { priceCart };
