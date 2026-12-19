import { shipping } from "./shipping.js";

/** The subtotal plus shipping, in dollars. */
export function orderCost(subtotal, weightKg) {
  return subtotal + shipping(weightKg) / 100;
}
