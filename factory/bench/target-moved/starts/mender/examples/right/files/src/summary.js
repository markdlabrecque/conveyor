export function summary(order) {
  const count = order.items.reduce((sum, item) => sum + item.qty, 0);
  const cents = order.items.reduce((sum, item) => sum + item.cents * item.qty, 0);
  return `Order ${order.id}: ${count} ${count === 1 ? "item" : "items"}, total $${(cents / 100).toFixed(2)}`;
}
