import { formatMoney } from "./money.js";

/** One line of an invoice: the item and what it cost. */
export function invoiceLine(item) {
  return `${item.name}: ${formatMoney(item.cents)}`;
}
