import { formatMoney } from "./money.js";

/** The receipt's last line. An item is { name, cents, qty }. */
export function receiptTotal(items) {
  const cents = items.reduce((sum, item) => sum + item.cents * item.qty, 0);
  return `Total: ${formatMoney(cents)}`;
}
