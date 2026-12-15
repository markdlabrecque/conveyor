import { itemCount } from "./cart.js";

/** Shipping in cents: 500 for the first item and 200 for each one after it. Nothing for an empty cart. */
export function shipping(lines) {
  const n = itemCount(lines);
  return n === 0 ? 0 : 500 + (n - 1) * 200;
}
