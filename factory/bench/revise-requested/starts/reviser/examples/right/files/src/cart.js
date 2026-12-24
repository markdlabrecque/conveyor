/** The cart's total in cents. A line is { name, cents, qty }. */
export function total(lines) {
  return lines.reduce((sum, line) => sum + line.cents * line.qty, 0);
}
