import { formatPrice } from "./money.js";

export function receiptTotal(items) {
  return `Total  ${formatPrice(items.reduce((sum, i) => sum + i.cents, 0))}`;
}
