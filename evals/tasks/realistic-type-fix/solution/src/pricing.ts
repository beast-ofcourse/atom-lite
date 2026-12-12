interface CartItem {
  price: number;
  qty: number;
}

export function priceCart(
  items: CartItem[],
  discountPct: number,
  taxPct: number,
): number {
  const subtotal = items.reduce((s, i) => s + i.price * i.qty, 0);
  const discounted = subtotal * (1 - discountPct / 100);
  const tax = discounted * (taxPct / 100);
  return Math.round((discounted + tax) * 100) / 100;
}
