// Intent: the one-role harness stops a run after the judge's call, which is made inside the ticket-checks step. The step
// says it took the second look (`secondLook`) so that the call can be counted; a step that only repeats an earlier result
// for the same commit took none, and must not be counted as a second call of the judge.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runChecks, type ChecksOutput, type ChecksRun } from "../src/ticket-checks.ts";

const SOURCE = 'import { test, expect } from "@playwright/test";\n\ntest("weekday-hours", async ({ page }) => {\n  await page.goto("/contact");\n  await expect(page.getByText("Monday to Friday 9:00 to 17:00")).toBeVisible();\n});\n';

test("the same commit's earlier result is repeated without its second look being counted again", async () => {
  const earlier: ChecksOutput = {
    outcome: "ran", head: "a".repeat(40), line: "0 of 1 points met", broken: true, secondLook: true, of: "checks", points: [], faults: [], reason: "weekday-hours failed", notes: [],
    results: [{ name: "weekday-hours", standing: "failed", message: "not found", looked: true, why: "The page does not show the hours." }],
  };
  const done = await runChecks({
    runId: "r", settings: {}, ticket: {}, baseCommit: "b".repeat(40), head: earlier.head!, workspace: {}, makeBase: async () => { throw new Error("no second app"); },
    artifacts: {}, signal: new AbortController().signal, checks: [{ name: "weekday-hours", source: SOURCE }], faults: [], earlier, round: 2,
  } as unknown as ChecksRun);
  assert.equal(done.output.secondLook, undefined);
  assert.equal(done.output.results[0]!.why, "The page does not show the hours.", "what the look found stays");
});
