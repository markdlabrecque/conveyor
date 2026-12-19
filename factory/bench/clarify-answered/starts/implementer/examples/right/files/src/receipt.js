/** One line of a receipt: the item and what it cost. */
export function receiptLine(item) {
  return `${item.name}  C$${(item.cents / 100).toFixed(2)}`;
}
