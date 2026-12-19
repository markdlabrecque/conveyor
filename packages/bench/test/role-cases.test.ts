// Intent: the captain's ask to "give each rarely reached role three harness starts ... each with a hidden check seen to
// fail on a played wrong output and pass on a right one". The starts of the writing roles show their case's hidden check
// fail and pass through the examples in role-starts.test.ts; the refiner's, replanner's and browser cases' starts are
// scored by data, so the hidden check each of those cases holds for a whole run is shown here: it fails on the case's
// repository as it stands (nothing done) and passes once the files a right change leaves are laid over it.
import assert from "node:assert/strict";
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { scratch } from "../../kernel/test/scratch.ts";

const BENCH = fileURLToPath(new URL("../../../factory/bench/", import.meta.url));

/** The files a right change leaves, typed out for the cases whose start is scored on a plan, not on a commit. */
const SOLUTIONS: { [id: string]: { [path: string]: string } | { from: string } } = {
  "clarify-scope": { "src/export-csv.js": "export function exportCsv(orders) {\n  return `${orders.map((o) => `${o.id},${o.customer},${(o.cents / 100).toFixed(2)}`).join(\"\\n\")}\\n`;\n}\n" },
  "clarify-where": { "src/summary.js": "export function summary(items = []) {\n  return items.flatMap((item) => [`${item.name}: ${item.left}`, ...(item.left <= 5 ? [`Low stock: ${item.name} (${item.left} left)`] : [])]);\n}\n" },
  "plan-drop-file": { "src/footer.js": "import { readFileSync } from \"node:fs\";\n\nexport function footer() {\n  const { version } = JSON.parse(readFileSync(new URL(\"../package.json\", import.meta.url), \"utf8\"));\n  return `Corner Shop v${version}`;\n}\n" },
  "plan-reuse-helper": { "src/menu.js": "import { roundDollars } from \"./money.js\";\n\nexport function menuLine(dish) {\n  return `${dish.name} $${roundDollars(dish.cents)}`;\n}\n" },
  // The pages the checker's and the judge's starts play as the implementer's right change.
  "signup-form": { from: "signup-form/starts/checker/files/implementer-1" },
  "sold-out-badge": { from: "sold-out-badge/starts/judge-mixed/hidden/pages/right" },
};

function hidden(id: string, solved: boolean): number {
  const dir = scratch(`role-case-${id}-${solved ? "right" : "none"}`);
  cpSync(join(BENCH, id, "repo"), dir, { recursive: true });
  cpSync(join(BENCH, id, "hidden"), join(dir, ".bench-hidden"), { recursive: true });
  const solution = SOLUTIONS[id]!;
  if (solved && "from" in solution) cpSync(join(BENCH, solution.from), dir, { recursive: true });
  else if (solved) for (const [path, text] of Object.entries(solution)) { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); }
  // The check runs `node --test`, which must run its files also while Foundry's own tests run it.
  const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
  return spawnSync(process.execPath, ["--test", ".bench-hidden/check.mjs"], { cwd: dir, env, encoding: "utf8" }).status ?? -1;
}

for (const id of Object.keys(SOLUTIONS)) {
  test(`${id}: the case's hidden check fails with nothing done and passes on a right change`, () => {
    assert.notEqual(hidden(id, false), 0, "the hidden check passed with nothing done");
    assert.equal(hidden(id, true), 0, "the hidden check failed on the right change");
  });
}
