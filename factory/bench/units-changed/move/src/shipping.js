/** The shipping for an order of weightKg, in cents. */
export function shipping(weightKg) {
  return weightKg <= 1 ? 400 : 400 + (weightKg - 1) * 200;
}
