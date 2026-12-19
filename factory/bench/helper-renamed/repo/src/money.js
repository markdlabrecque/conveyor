/** A price in cents as text, such as $2.50. */
export function formatPrice(cents) {
  return `$${(cents / 100).toFixed(2)}`;
}
