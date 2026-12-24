import { stock } from "./store.js";

/** One line for each item in stock. */
export function summary(items = stock) {
  return items.map((item) => `${item.name}: ${item.left}`);
}
