/** One CSV line per order: id and the day it was placed (ISO 8601, UTC). */
export function exportOrders(orders) {
  return orders.map((o) => `${o.id},${o.placed.toISOString().slice(0, 10)}`).join("\n");
}
