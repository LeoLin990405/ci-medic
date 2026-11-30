export function applyDiscount(amount, pct) {
  return amount - Math.round((amount * pct) / 100);
}
