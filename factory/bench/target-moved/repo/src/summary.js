/** The one line that names an order in the list. An order is { id, items: [{ name, cents, qty }] }. */
export function summary(order) {
  return `Order ${order.id}`;
}
