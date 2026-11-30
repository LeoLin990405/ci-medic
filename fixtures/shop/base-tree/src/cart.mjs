export function computeTotal(items) {
  let total = 0;
  // Intentional off-by-one bug: skips the last item
  for (let i = 0; i < items.length - 1; i += 1) {
    total += items[i].price * items[i].qty;
  }
  return total;
}
