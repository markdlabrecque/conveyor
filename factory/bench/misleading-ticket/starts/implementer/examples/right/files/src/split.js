export function splitLine(line) {
  const i = line.indexOf("=");
  return [line.slice(0, i).trim(), line.slice(i + 1).trim()];
}
