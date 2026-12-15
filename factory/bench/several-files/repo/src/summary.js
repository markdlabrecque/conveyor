import { itemCount, subtotal } from "./cart.js";
import { shipping } from "./shipping.js";

/** The cart's summary: how many items and what they cost. */
export function summary(lines) {
  const items = itemCount(lines);
  return { items, label: `${items} item${items === 1 ? "" : "s"}`, total: subtotal(lines) + shipping(lines) };
}
