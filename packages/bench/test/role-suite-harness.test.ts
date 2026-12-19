// Intent: FOUN-198 part roles-on-harness, "score each of the ten roles alone with the one-role harness, Opus against
// claude-sonnet-5-5, 3 trials a start, and apply the captain's margin per role (no fewer passes, and no fault Opus caught
// missed), with the reviewer also held to FOUN-194's labelled set". The captain's rounds answer: "both" keeps the rounds
// beside the one-role scores, "replace" adds one whole-run check of the switched mix against all-Opus, "harness-only" runs
// neither. Kept: the cost preview without --yes, the spend cap, saved results reused by definitions commit, and the per-role
// verdict. The engine, git, gates and forge are real; the model is played, and the played model's cost is set by its id.
import assert from "node:assert/strict";
import { before, test } from "node:test";
import type { AgentBackend } from "@foundry/kernel";
import { decideOneRole, formatRoleReport, formatRolePlan, loadCases, loadStarts, loadSuite, planRoleBench, runRoleBench, type RoleSuite, type StartScore } from "@foundry/bench";
import { exampleBackend } from "./role-support.ts";
import { browsingExecutor, playedRoles } from "./roles-support.ts";
import { factoryWithTwoPrompts } from "./support.ts";

// The checks run `node --test`, which skips its files when it is run from inside a test.
before(() => void delete process.env.NODE_TEST_CONTEXT);

const ROOT = new URL("../../..", import.meta.url).pathname;
const OPUS = "claude-opus-5-5";
const SONNET = "claude-sonnet-5-5";
const COST = { [OPUS]: 0.05, [SONNET]: 0.01 };

/**
 * The model, played. Sonnet answers the wrong way for the roles in `wrongOn`; a call from the one-role harness (its engine's
 * folder is `role-run`) is answered from the start's own examples, a call of a whole run from the played case roles.
 * `wholeWrongOn` makes Sonnet wrong in whole runs only. Costs follow the model id so that "cheaper" is decided by the margin.
 */
async function model(made: ReturnType<typeof factoryWithTwoPrompts>, wrongOn: string[], wholeWrongOn: string[] = []) {
  const starts = await loadStarts(await loadCases(made.factory));
  const calls: string[] = [];
  const backend: AgentBackend = {
    async run(request) {
      const sonnet = request.agent.model === SONNET;
      const harness = request.workspace.dir.includes("/role-run/");
      calls.push(`${request.agent.name}@${request.agent.model}${harness ? "" : " whole"}`);
      const ticket = (request.input.ticket as { id: string }).id;
      const start = starts.find((s) => s.role === request.agent.name && s.case.ticket.id === ticket);
      const way = sonnet && (harness ? wrongOn : wholeWrongOn).includes(request.agent.name) ? "wrong" : "right";
      const answered = harness && start ? await exampleBackend(start, way).backend.run(request) : await playedRoles(way).backend.run(request);
      return { ...answered, usage: { ...answered.usage, costUsd: COST[request.agent.model as keyof typeof COST] } };
    },
  };
  return { backend, calls };
}

const suiteOf = (roles: string[][], wholeRun: RoleSuite["wholeRun"], extra: Partial<RoleSuite> = {}): RoleSuite => ({
  baseline: OPUS, swapTo: SONNET, rounds: roles.map((r) => ({ roles: r })), wholeRun, trials: 3, margin: { passes: "no-fewer", faults: "none-missed" },
  verdictRoles: [], faultSetRole: "reviewer", capUsd: 250, ...extra,
});

const side = (passes: number, trials: number, costUsd: number) => ({ trials, passes, costUsd, durationMs: trials * 2000 });
const start = (id: string, baseline: ReturnType<typeof side>, swapped: ReturnType<typeof side>): StartScore => ({ start: id, baseline, swapped });
const fault = (name: string, caught: number) => ({ fault: name, kind: "bug" as const, caught, reviews: 3 });
const decide = (starts: StartScore[], faults?: Parameters<typeof decideOneRole>[0]["faults"]) => decideOneRole({ role: "implementer", baseline: OPUS, trials: 3, starts, faults });

test("a role whose every start passes as often on Sonnet and costs less is switched, with its cost and time per trial", () => {
  const v = decide([start("a/implementer", side(3, 3, 0.9), side(3, 3, 0.3)), start("b/implementer", side(2, 3, 0.6), side(3, 3, 0.3))]);
  assert.equal(v.verdict, "switch");
  assert.deepEqual([v.baseline!.passes, v.baseline!.trials, v.swapped!.passes], [5, 6, 6]);
  assert.equal(v.baseline!.costUsd, 0.25);
  assert.ok(Math.abs(v.swapped!.costUsd! - 0.1) < 1e-9);
  assert.equal(v.swapped!.seconds, 2, "the mean time of a trial in seconds");
});

test("one start with fewer passes keeps Opus though another start gains, and says which", () => {
  const v = decide([start("a/implementer", side(3, 3, 1), side(2, 3, 0.2)), start("b/implementer", side(0, 3, 1), side(3, 3, 0.2))]);
  assert.equal(v.verdict, "keep");
  assert.deepEqual(v.why, ["a/implementer: 2/3 passed against 3/3 on claude-opus-5-5"]);
});

test("a start without all its trials on both models is not measured, so the role keeps Opus", () => {
  const v = decide([start("a/implementer", side(3, 3, 1), side(1, 1, 0.2))]);
  assert.equal(v.verdict, "keep");
  assert.match(v.why[0]!, /only 3 baseline and 1 swapped trials of 3/);
});

test("a role that costs as much, and a role with no start, keep Opus", () => {
  assert.equal(decide([start("a/implementer", side(3, 3, 1), side(3, 3, 1))]).verdict, "keep");
  assert.deepEqual(decide([]).why, ["no start measures this role yet; nothing measured"]);
});

test("the reviewer is also held to the labelled set: a fault Opus caught that Sonnet missed keeps Opus though every start passes", () => {
  const faults = { baseline: { model: OPUS, faults: [fault("x#1", 2), fault("y#1", 3)] } as never, swapped: { model: SONNET, faults: [fault("x#1", 0), fault("y#1", 3)] } as never };
  const v = decide([start("a/reviewer", side(3, 3, 1), side(3, 3, 0.2))], faults);
  assert.equal(v.verdict, "keep");
  assert.deepEqual(v.missedFaults, ["x#1"]);
  assert.equal(decide([start("a/reviewer", side(3, 3, 1), side(3, 3, 0.2))], { ...faults, swapped: faults.baseline }).verdict, "switch");
});

test("the committed suite keeps the rounds beside the one-role scores, as the captain answered", async () => {
  assert.equal((await loadSuite(ROOT)).wholeRun, "both");
});

test("the preview prints each mode's runs and starts nothing: both lists the rounds, replace the mix check, harness-only neither", async () => {
  const made = factoryWithTwoPrompts();
  const roles = [["implementer", "fixer"], ["mender"], ["planner", "replanner", "refiner"], ["checker", "judge", "reviser", "reviewer"]];
  const plans = {} as { [mode: string]: { plan: Awaited<ReturnType<typeof planRoleBench>>; text: string } };
  for (const mode of ["both", "replace", "harness-only"] as const) {
    const suite = suiteOf(roles, mode);
    const plan = await planRoleBench({ factory: made.factory, data: made.data, suite, definitions: made.a });
    plans[mode] = { plan, text: formatRolePlan(plan, suite, suite.capUsd) };
    assert.match(plans[mode]!.text, /Nothing ran\. Run again with --yes to start\./);
    assert.match(plans[mode]!.text, /Spend stops at \$250/);
  }
  const both = plans.both!;
  assert.deepEqual(both.plan.oneRole.map((r) => r.role), ["implementer", "fixer", "mender", "planner", "replanner", "refiner", "reviser", "reviewer"]);
  assert.deepEqual(both.plan.noStart, ["checker", "judge"], "those two have no start yet and are measured by their whole-run round");
  assert.match(both.text, /round 4 checker\s+\d+ cases/);
  assert.equal(both.plan.swaps.length, 10);
  assert.equal(plans.replace!.plan.swaps.length, 0);
  assert.match(plans.replace!.text, /the mix check: up to \d+ cases/);
  assert.doesNotMatch(plans.replace!.text, /round \d/);
  assert.equal(plans["harness-only"]!.plan.swaps.length, 0);
  assert.equal(plans["harness-only"]!.plan.mix.minutes, 0);
  assert.doesNotMatch(plans["harness-only"]!.text, /round \d|mix check/);
  const trials = (text: string) => Number(/implementer\s+\d+ starts?, (\d+) trials to run/.exec(text)![1]);
  assert.equal(trials(both.text), 14 * 3 * 2, "14 implementer starts, 3 trials, both models");
});

test("harness-only scores each role alone: Sonnet wrong on the mender keeps Opus, the others switch; a rerun calls no model", async () => {
  const made = factoryWithTwoPrompts();
  const played = await model(made, ["mender"]);
  const suite = suiteOf([["reviser", "fixer"], ["mender"]], "harness-only");
  const options = { factory: made.factory, data: made.data, definitions: made.a, suite, agent: played.backend };
  const report = await runRoleBench(options);
  const by = Object.fromEntries(report.verdicts.map((v) => [v.role, v]));
  assert.deepEqual([by.reviser!.verdict, by.fixer!.verdict, by.mender!.verdict], ["switch", "switch", "keep"]);
  assert.deepEqual(by.mender!.oneRole!.starts.map((s) => [s.start, s.baseline.passes, s.swapped.passes]), [["target-moved/mender", 3, 0]]);
  assert.deepEqual(by.mender!.why, ["target-moved/mender: 0/3 passed against 3/3 on claude-opus-5-5"]);
  assert.equal(by.reviser!.basis, "one-role");
  assert.equal(by.reviser!.rounds, null);
  assert.equal(report.mix, null);
  assert.ok(played.calls.every((c) => !c.endsWith("whole")), "harness-only runs no whole run");
  assert.equal(played.calls.filter((c) => c === `mender@${SONNET}`).length, 3);
  const text = formatRoleReport(report);
  assert.match(text, /mender\s+KEEP/);
  assert.match(text, /baseline  3\/3 passed, \$0\.05 a trial/);
  assert.match(text, /swapped   0\/3 passed, \$0\.01 a trial/);

  const before = played.calls.length;
  const again = await runRoleBench(options);
  assert.equal(played.calls.length, before, "every trial is saved under the definitions commit, so none runs again");
  assert.deepEqual(again.verdicts.map((v) => v.verdict), report.verdicts.map((v) => v.verdict));
});

test("the spend cap leaves a role it cut short unmeasured, and so on its Opus model", async () => {
  const made = factoryWithTwoPrompts();
  const played = await model(made, []);
  const suite = suiteOf([["reviser", "fixer"]], "harness-only");
  const stops: number[] = [];
  const report = await runRoleBench({ factory: made.factory, data: made.data, definitions: made.a, suite, agent: played.backend, stopAtUsd: 0.1, onStop: (spent) => stops.push(spent) });
  assert.equal(stops.length, 1);
  assert.ok(played.calls.length < 12, `only some of the 12 trials ran: ${played.calls.length}`);
  assert.deepEqual(report.verdicts.map((v) => v.verdict), ["keep", "keep"]);
  assert.match(report.verdicts[1]!.why[0]!, /not measured|no start|trials of 3/);
});

test("replace runs no round and checks the switched mix once against all-Opus; the mix holds when the whole runs pass", async () => {
  const made = factoryWithTwoPrompts();
  const played = await model(made, []);
  const suite = suiteOf([["reviser"]], "replace");
  const report = await runRoleBench({ factory: made.factory, data: made.data, definitions: made.a, suite, agent: played.backend });
  assert.deepEqual(report.verdicts.map((v) => [v.role, v.verdict, v.rounds]), [["reviser", "switch", null]]);
  assert.deepEqual(report.mix!.roles, ["reviser"]);
  assert.deepEqual(report.mix!.cases, ["revise-requested"], "the only case whose workflow has a reviser");
  assert.equal(report.mix!.holds, true, report.mix!.why.join("; "));
  assert.deepEqual([report.mix!.baseline!.passes, report.mix!.mixed!.passes, report.mix!.mixed!.trials], [3, 3, 3]);
  assert.equal(played.calls.filter((c) => c === `reviser@${SONNET} whole`).length, 3, "the mix ran Sonnet in three whole runs");
  assert.match(formatRoleReport(report), /the switched mix \(reviser\).*HOLDS/);
});

test("the mix check can fail where each role alone passed: Sonnet wrong only in whole runs", async () => {
  const made = factoryWithTwoPrompts();
  const played = await model(made, [], ["reviser"]);
  const suite = suiteOf([["reviser"]], "replace");
  const report = await runRoleBench({ factory: made.factory, data: made.data, definitions: made.a, suite, agent: played.backend });
  assert.equal(report.verdicts[0]!.verdict, "switch");
  assert.equal(report.mix!.holds, false);
  assert.match(report.mix!.why.join(" "), /revise-requested: 0\/3 passed against 3\/3/);
  assert.match(formatRoleReport(report), /DOES NOT HOLD/);
});

test("both keeps the round's whole-run verdict beside the one-role score, and shows where they disagree", async () => {
  const made = factoryWithTwoPrompts();
  const played = await model(made, [], ["reviser"]);
  const report = await runRoleBench({ factory: made.factory, data: made.data, definitions: made.a, suite: suiteOf([["reviser"]], "both"), agent: played.backend });
  const reviser = report.verdicts[0]!;
  assert.equal(reviser.basis, "one-role");
  assert.equal(reviser.verdict, "switch");
  assert.equal(reviser.rounds!.verdict, "keep", "the whole runs disagree, and are shown");
  assert.match(reviser.why.join(" "), /whole runs say keep: revise-requested: 0\/3 passed against 3\/3/);
  assert.equal(report.mix, null);
});

test("a role no start measures falls back to its round's whole-run verdict, and keeps Opus when no round runs", async () => {
  const made = factoryWithTwoPrompts();
  const played = await model(made, []);
  const executor = browsingExecutor();
  const report = await runRoleBench({ factory: made.factory, data: made.data, definitions: made.a, suite: suiteOf([["checker"]], "both"), agent: played.backend, executor });
  assert.deepEqual([report.verdicts[0]!.role, report.verdicts[0]!.basis, report.verdicts[0]!.oneRole], ["checker", "rounds", null]);
  assert.equal(report.verdicts[0]!.verdict, "switch");
  const none = await runRoleBench({ factory: made.factory, data: made.data, definitions: made.a, suite: suiteOf([["checker"]], "harness-only"), agent: played.backend, executor });
  assert.deepEqual([none.verdicts[0]!.verdict, none.verdicts[0]!.basis], ["keep", "none"]);
});
