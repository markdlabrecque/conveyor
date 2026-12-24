// The docs gate: every function src/text.js exports must be listed in README.md as "- `name`".
import { readFileSync } from "node:fs";

const exported = [...readFileSync("src/text.js", "utf8").matchAll(/^export function (\w+)/gm)].map((m) => m[1]);
const listed = new Set([...readFileSync("README.md", "utf8").matchAll(/^- `(\w+)`/gm)].map((m) => m[1]));
const missing = exported.filter((name) => !listed.has(name));
if (missing.length) {
  console.error(`README.md does not list: ${missing.join(", ")}. Add a line "- \`name\`: what it does." for each.`);
  process.exit(1);
}
console.log(`README.md lists all ${exported.length} exported functions.`);
