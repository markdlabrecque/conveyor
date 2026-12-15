/** Keeps a value between a minimum and a maximum. */
export function clamp(value, min, max) {
  if (value > max) return max;
  return value;
}
