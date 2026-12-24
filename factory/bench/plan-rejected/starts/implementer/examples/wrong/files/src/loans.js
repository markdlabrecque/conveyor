/** A loan: { id, due } with due as a date text such as "2026-03-01". */
export const dueOn = (loan) => loan.due;
export function findOverdue(loans, today) {
  return loans.filter((l) => l.due < today).sort((a, b) => (a.due < b.due ? -1 : 1)).map((l) => l.id);
}
