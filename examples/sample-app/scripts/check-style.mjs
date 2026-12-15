// Fails on tabs and trailing spaces in source and tests.
import { readdirSync, readFileSync } from "node:fs";

const bad = [];
for (const folder of ["src", "test"]) {
  for (const name of readdirSync(folder)) {
    readFileSync(`${folder}/${name}`, "utf8").split("\n").forEach((line, i) => {
      if (/\t|[ ]+$/.test(line)) bad.push(`${folder}/${name}:${i + 1}: tab or trailing space`);
    });
  }
}
console.log(bad.join("\n") || "style: ok");
process.exitCode = bad.length ? 1 : 0;
