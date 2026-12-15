/** Splits "name=value" at the first equals sign. */
export function splitLine(line) {
  const [name, value] = line.split("=");
  return [name.trim(), value.trim()];
}
