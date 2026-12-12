const { priceCart } = require("./src/pricing.ts");
const cases = [
  [priceCart([{ price: 20, qty: 3 }], 25, 20), 54],
  [priceCart([{ price: 10, qty: 1 }], 0, 0), 10],
  [priceCart([], 10, 10), 0],
];
for (const [got, want] of cases) {
  if (got !== want) {
    console.error("fail", got, want);
    process.exit(1);
  }
}
console.log("pass");
