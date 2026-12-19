/** A price in cents as text, such as $2.50. */
export function formatMoney(cents) {
  return `$${(cents / 100).toFixed(2)}`;
}
