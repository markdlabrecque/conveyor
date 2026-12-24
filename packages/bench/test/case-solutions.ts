// The files a right change leaves for the cases whose starts end before anyone writes code: the refiner's and replanner's
// starts end at a plan, and the checker's and judge's pages are played as the implementer's right change.
import { fileURLToPath } from "node:url";

export const BENCH = fileURLToPath(new URL("../../../factory/bench/", import.meta.url));

/** The files a right change leaves, typed out for the cases whose start is scored on a plan, not on a commit. */
export const SOLUTIONS: { [id: string]: { [path: string]: string } | { from: string } } = {
  "clarify-scope": { "src/export-csv.js": "export function exportCsv(orders) {\n  return `${orders.map((o) => `${o.id},${o.customer},${(o.cents / 100).toFixed(2)}`).join(\"\\n\")}\\n`;\n}\n" },
  "clarify-where": { "src/summary.js": "export function summary(items = []) {\n  return items.flatMap((item) => [`${item.name}: ${item.left}`, ...(item.left <= 5 ? [`Low stock: ${item.name} (${item.left} left)`] : [])]);\n}\n" },
  "plan-drop-file": { "src/footer.js": "import { readFileSync } from \"node:fs\";\n\nexport function footer() {\n  const { version } = JSON.parse(readFileSync(new URL(\"../package.json\", import.meta.url), \"utf8\"));\n  return `Corner Shop v${version}`;\n}\n" },
  "plan-reuse-helper": { "src/menu.js": "import { roundDollars } from \"./money.js\";\n\nexport function menuLine(dish) {\n  return `${dish.name} $${roundDollars(dish.cents)}`;\n}\n" },
  // The pages the checker's and the judge's starts play as the implementer's right change.
  "signup-form": { from: "signup-form/starts/checker/files/implementer-1" },
  "sold-out-badge": { from: "sold-out-badge/starts/judge-mixed/hidden/pages/right" },
};
