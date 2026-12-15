/** One line per order: its number and its total. */
export function report(orders) {
  return orders.map((o) => `${o.id}: ${o.total}`).join("\n");
}
