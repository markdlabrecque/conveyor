/** One menu line: the dish and its price in cents. */
export function menuLine(dish) {
  return `${dish.name} $${(dish.cents / 100).toFixed(2)}`;
}
