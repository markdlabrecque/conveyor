// How every answer is cut: redacted first, then at most MAX_ANSWER characters,
// with what was left out and how to ask for it.
import { redact } from "@conveyor/kernel";

export const MAX_ANSWER = 8000;
/** Room kept for the two notes around a cut answer. */
const NOTES = 400;

/** Redacted, on one line, and cut to `length` characters, saying how many more there are. */
export function brief(text: string, length: number): string {
  const line = redact(text).replace(/\s+/g, " ").trim();
  return line.length <= length ? line : `${line.slice(0, length)}… (+${line.length - length} characters)`;
}

export function page(tool: string, full: string, offset = 0): string {
  // Redacted before it is cut: a secret split by the cut would no longer match.
  const text = redact(full);
  if (!offset && text.length <= MAX_ANSWER) return text;
  if (offset >= text.length) return `Nothing at offset ${offset}: the answer is ${text.length} characters long.`;
  let end = Math.min(text.length, offset + MAX_ANSWER - NOTES);
  if (end < text.length) {
    const newline = text.lastIndexOf("\n", end);
    if (newline > offset + (end - offset) / 2) end = newline + 1;
  }
  const rest = text.slice(end);
  return [
    ...(offset ? [`[left out before this: the first ${offset} characters; offset=0 starts over]`] : []),
    text.slice(offset, end).replace(/\n$/, ""),
    ...(rest ? [`[left out after this: ${rest.length} characters, about ${rest.split("\n").length} lines. To read them, call ${tool} again with the same arguments and offset=${end}.]`] : []),
  ].join("\n");
}
