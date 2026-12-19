/** The one line that names an order in the list. An order is { id, items: [{ name, cents, qty }] }. */
export function summary(order) {
  const cents = order.items.reduce((sum, item) => sum + item.cents * item.qty, 0);
  return `Order ${order.id}: total $${(cents / 100).toFixed(2)}`;
}
