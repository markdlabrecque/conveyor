// Intent: FOUN-193 part role-suite: a committed suite file names the all-Opus baseline, four rounds of swaps to
// claude-sonnet-5-5, 3 trials, the margin ("no fewer passes, and no fault Opus caught missed") and the $250 cap, and each
// role gets a switch-or-keep verdict from the saved results. The factory and its definitions are the real ones.
import assert from "node:assert/strict";
import { test } from "node:test";
import { baselineOverrides, decide, loadSuite, planRoleBench, type RoleSuite, type Side } from "@conveyor/bench";
import { factoryWithTwoPrompts } from "./support.ts";

const ROOT = new URL("../../..", import.meta.url).pathname;

const side = (passes: number, trials: number, costUsd: number): Side => ({
  trials, passes, allPassed: passes === trials, costUsd, inputTokens: 1000, outputTokens: 500, durationMs: 60000, fixRounds: 0,
  stepCostUsd: null, rounds: { fix: 0, rework: 0, replan: 0 }, escalations: 0,
});
const fault = (fault: string, caught: number) => ({ fault, kind: "bug" as const, caught, reviews: 3 });
const score = (model: string, faults: ReturnType<typeof fault>[]) => ({ model, faults }) as never;

test("the committed suite is the captain's: Opus baseline, four rounds to Sonnet, 3 trials, $250", async () => {
  const suite = await loadSuite(ROOT);
  assert.equal(suite.baseline, "claude-opus-5-5");
  assert.equal(suite.swapTo, "claude-sonnet-5-5");
  assert.deepEqual(suite.rounds.map((r) => r.roles), [["implementer", "fixer"], ["mender"], ["planner", "replanner", "refiner"], ["checker", "judge", "reviser", "reviewer"]]);
  assert.equal(suite.trials, 3);
  assert.equal(suite.capUsd, 250);
});

test("the plan swaps each role alone on the Opus baseline and runs only the cases that reach it", async () => {
  const made = factoryWithTwoPrompts();
  const suite = await loadSuite(ROOT);
  const plan = await planRoleBench({ factory: made.factory, data: made.data, suite, definitions: made.a });
  assert.deepEqual(plan.swaps.map((s) => s.role), suite.rounds.flatMap((r) => r.roles));
  const reviewer = plan.swaps.find((s) => s.role === "reviewer")!;
  assert.equal(reviewer.overrides.reviewer, "claude-sonnet-5-5");
  assert.equal(reviewer.overrides.implementer, undefined, "a role already on Opus needs no override");
  assert.ok(reviewer.cases.length > 0 && reviewer.cases.length < plan.baselineCases.length + 1);
  assert.ok(plan.swaps.find((s) => s.role === "mender")!.cases.includes("target-moved"));
  const only = await planRoleBench({ factory: made.factory, data: made.data, suite, definitions: made.a, round: 2 });
  assert.deepEqual(only.swaps.map((s) => s.role), ["mender"]);
  assert.deepEqual(baselineOverrides(plan.definitions, suite), Object.fromEntries(["checker", "fixer", "judge", "mender", "refiner", "replanner", "reviser"].map((r) => [r, "claude-opus-5-5"])), "the seven roles switched to Sonnet are held on Opus for the baseline; implementer, planner and reviewer already are Opus");
});

const suite = { baseline: "claude-opus-5-5", swapTo: "claude-sonnet-5-5" } as RoleSuite;

test("a swap that passes as often and costs less is switched", () => {
  const v = decide({ round: 3, role: "planner", suite, cases: [{ id: "small-fix", baseline: side(3, 3, 0.9), swapped: side(3, 3, 0.4) }, { id: "refactor", baseline: side(2, 3, 1), swapped: side(3, 3, 0.5) }] });
  assert.equal(v.verdict, "switch");
  assert.equal(v.baseline!.passes, 5);
  assert.equal(v.swapped!.passes, 6);
});

test("a swap with fewer passes in any one case keeps Opus, even if another case gains", () => {
  const v = decide({ round: 1, role: "implementer", suite, cases: [{ id: "a", baseline: side(3, 3, 1), swapped: side(2, 3, 0.4) }, { id: "b", baseline: side(1, 3, 1), swapped: side(3, 3, 0.4) }] });
  assert.equal(v.verdict, "keep");
  assert.match(v.why.join(" "), /a: 2\/3 passed against 3\/3/);
});

test("a fault Opus caught and Sonnet missed outright keeps Opus, though every case passes", () => {
  const v = decide({
    round: 4, role: "reviewer", suite, cases: [{ id: "a", baseline: side(3, 3, 1), swapped: side(3, 3, 0.4) }],
    faults: { baseline: score("claude-opus-5-5", [fault("x#1", 2), fault("y#1", 3)]), swapped: score("claude-sonnet-5-5", [fault("x#1", 0), fault("y#1", 3)]), complete: true },
  });
  assert.equal(v.verdict, "keep");
  assert.deepEqual(v.missedFaults, ["x#1"]);
});

test("a swap that costs as much or more keeps Opus, and an unmeasured role keeps it too", () => {
  assert.equal(decide({ round: 2, role: "mender", suite, cases: [{ id: "a", baseline: side(3, 3, 1), swapped: side(3, 3, 1.2) }] }).verdict, "keep");
  assert.equal(decide({ round: 2, role: "mender", suite, cases: [] }).verdict, "keep");
});
