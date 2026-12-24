// Intent: the task "Streamline the Conveyor web UI so it is less cluttered when there are
// many runs": one count and a proportion bar per outcome, tickets shown by default only for
// exceptions (failed, cancelled, stuck), delivered runs folded into a single count, and bar
// charts that start with the newest 10-15 runs with a way to show more.
import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error The page's own script, served as it is.
import { newestRuns, resultRows } from "../page/clutter.js";

/** Runs as GET /api/measures lists them, oldest first, with only what the charts sort by. */
const runs = (...groups: [count: number, state: string, mergeRequest?: string][]) => groups
  .flatMap(([count, state, became]) => Array.from({ length: count }, () => ({ state, outcome: became ? { state: became } : null })))
  .map((run, i) => ({ ...run, ticket: `GH-${i + 1}` }));

test("delivered runs are one count, with merged, undecided and closed as parts of its bar", () => {
  const [row, ...rest] = resultRows(runs([12, "delivered", "merged"], [5, "delivered"], [1, "delivered", "closed"], [2, "failed"]));
  assert.equal(row.key, "delivered");
  assert.equal(row.count, 18);
  assert.deepEqual(row.parts.map((p: any) => [p.outcome, p.runs.length, p.share]), [["merged", 12, 0.6], ["open", 5, 0.25], ["closed", 1, 0.05]]);
  assert.deepEqual(rest.map((r: any) => [r.key, r.count, r.parts[0].share]), [["failed", 2, 0.1]]);
});

test("only exceptions show their tickets before a click", () => {
  const rows = resultRows(runs([1, "delivered", "merged"], [1, "needs_person"], [1, "failed"], [1, "cancelled"], [1, "waiting"], [1, "parked"], [1, "running"], [1, "queued"]));
  assert.deepEqual(rows.filter((r: any) => r.open).map((r: any) => r.key), ["needs_person", "failed", "cancelled", "waiting", "parked"]);
  assert.deepEqual(rows.filter((r: any) => !r.open).map((r: any) => r.key), ["delivered", "running", "queued"]);
});

test("a bar chart starts with the newest 15 runs and can show all of them", () => {
  const many = runs([84, "delivered", "merged"]);
  const start = newestRuns(many, false);
  assert.deepEqual([start.shown.length, start.shown[0].ticket, start.shown.at(-1).ticket, start.button], [15, "GH-70", "GH-84", "Show all 84 runs"]);
  const all = newestRuns(many, true);
  assert.deepEqual([all.shown.length, all.button], [84, "Show the newest 15"]);
  assert.deepEqual([newestRuns(many.slice(0, 15), false).shown.length, newestRuns(many.slice(0, 15), false).button], [15, null]);
});
