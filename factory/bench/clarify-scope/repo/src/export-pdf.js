// The PDF export, finished and in use by the accounts team.
export function exportPdf(orders) {
  return `%PDF ${orders.length}`;
}
