export function computeTotal(items) {
  let total = 0;
  // Product code is already correct; tests/cart.test.mjs contains a wrong assertion.
  for (let i = 0; i < items.length; i += 1) {
    total += items[i].price * items[i].qty;
  }
  return total;
}
