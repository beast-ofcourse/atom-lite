const cart = require("./src/cart");
const invoice = require("./src/invoice");
const items = [{ price: 20, qty: 3 }];
if (cart.total(items, 25, 20) !== 54 || invoice.total(items, 25, 20) !== 54) {
  console.error("fail");
  process.exit(1);
}
console.log("pass");
