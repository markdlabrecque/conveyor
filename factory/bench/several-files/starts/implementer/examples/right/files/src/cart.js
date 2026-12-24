/** The number of items in a cart: one entry per line, each with a quantity. */
export function itemCount(lines) {
  let count = 0;
  for (const line of lines) count += Number(line.qty);
  return count;
}

/** The price of the goods in a cart, in cents. */
export function subtotal(lines) {
  return lines.reduce((sum, line) => sum + Number(line.qty) * line.cents, 0);
}
