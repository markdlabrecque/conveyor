import { splitLine } from "./split.js";

/** Reads "name=value" lines into an object. */
export function parse(text) {
  const out = {};
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const [name, value] = splitLine(line);
    out[name] = value;
  }
  return out;
}
// Values are read as they are written.
