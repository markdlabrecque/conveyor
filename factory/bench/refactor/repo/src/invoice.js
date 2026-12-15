export function invoiceLine(item) {
  return `${item.name}  $${(item.cents / 100).toFixed(2)}`;
}
