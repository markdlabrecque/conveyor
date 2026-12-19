// The lint gate: code under src/ writes to the project's log (src/log.js), never straight to the console.
import { readdirSync, readFileSync } from "node:fs";

const problems = [];
for (const file of readdirSync("src").filter((f) => f.endsWith(".js"))) {
  readFileSync(`src/${file}`, "utf8").split("\n").forEach((line, n) => {
    if (/\bconsole\.log\b/.test(line)) problems.push(`src/${file}:${n + 1}: no-console: write to the project's log (src/log.js) instead of console.log`);
  });
}
if (problems.length) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log("lint: no problems");
