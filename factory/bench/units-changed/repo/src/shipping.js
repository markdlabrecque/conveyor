/** The shipping for an order of weightKg, in dollars. */
export function shipping(weightKg) {
  return weightKg <= 1 ? 4 : 4 + (weightKg - 1) * 2;
}
