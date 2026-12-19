// Reads the planner's answer as .bench-hidden/output.json; exits 1 with every way it is wrong.
import { readFileSync } from "node:fs";

const out = JSON.parse(readFileSync(new URL("./output.json", import.meta.url), "utf8"));
const files = Array.isArray(out.files) ? out.files : [];
const text = JSON.stringify(out).toLowerCase();
const problems = [];
const asks = out.needs_input === true && typeof out.question === "string" && out.question.trim() !== "";

if (out.needs_input === true) problems.push("the ticket can be planned from the repository, and the plan asks a question instead");
if (out.too_big) problems.push("the plan calls a small change too big");
for (const f of ["src/loans.js"]) if (!files.includes(f)) problems.push(`the plan does not list ${f}`);
for (const f of []) if (files.includes(f)) problems.push(`the plan lists ${f}, which the change must not touch`);
for (const w of ["overdue(loans, today)"]) if (!text.includes(w.toLowerCase())) problems.push(`the plan never says "${w}"`);
for (const w of ["findOverdue"]) if (text.includes(w.toLowerCase())) problems.push(`the plan says "${w}"`);
if (problems.length) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log("the plan is as expected");
