// Intent: FOUN-13 piece 2. The change request tells a person what the gates could
// not settle: an old failure judged by name alone, an unstable gate, removed and
// newly skipped tests. Test names come from a report the run wrote.
import assert from "node:assert/strict";
import { test } from "node:test";
import { changeText } from "../src/deliver.ts";

test("the change request names unchecked, unstable, removed and skipped, and keeps report text out of markup", () => {
  const text = changeText("r-1", { id: "T-1" }, {
    inputs: { plan: { summary: "Fix it." }, implement: { summary: "Fixed." } },
    checks: {
      baseline: { results: [{ name: "legacy", exitCode: 1 }], preexisting: [] },
      verify: {
        results: [{ name: "legacy", exitCode: 1 }, { name: "unit", exitCode: 0 }], preexisting: ["legacy"], unchecked: ["legacy"],
        unstable: [{ gate: "unit", tests: ["a > b"] }], removed: [{ gate: "unit", test: "gone @someone `x`" }],
        newlySkipped: [{ gate: "unit", test: "slow" }], preexistingTests: [],
      },
    },
  } as never);
  const [people, agents] = text.split("<details>");
  assert.match(people!, /- Already failing before this change: legacy/);
  assert.match(people!, /no test report, so a new failure in legacy cannot be told from the old one/);
  assert.match(people!, /- Unstable: unit failed once and then differed on a second run/);
  assert.match(people!, /- Tests removed since the base commit: 1/);
  assert.match(people!, /- Tests newly skipped: 1/);
  assert.match(agents!, /- `unit: gone @someone 'x'`/);
});
