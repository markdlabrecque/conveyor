export function receiptTotal(items) {
  const cents = items.reduce((sum, i) => sum + i.cents, 0);
  return `Total  $${(cents / 100).toFixed(2)}`;
}
