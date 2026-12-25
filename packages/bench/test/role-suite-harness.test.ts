// Intent: FOUN-198 part roles-on-harness, "score each of the ten roles alone with the one-role harness, Opus against
// claude-sonnet-5-5, 3 trials a start, and apply the captain's margin per role (no fewer passes, and no fault Opus caught
// missed), with the reviewer also held to FOUN-194's labelled set". The captain's rounds answer: "both", the rounds stay
// beside the one-role scores. Kept: the cost preview without --yes, the spend cap, saved results reused by definitions
// commit, and the per-role verdict. The engine, git, gates and forge are real; the model is played, and the played model's cost is set by its id.
import assert from "node:assert/strict";
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";
import type { AgentBackend } from "@conveyor/kernel";
import { decideOneRole, formatRoleReport, formatRolePlan, loadCases, loadStarts, loadSuite, planRoleBench, runRole, runRoleBench, savedRoleReport, type RoleSuite, type StartScore } from "@conveyor/bench";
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
async function model(made: ReturnType<typeof factoryWithTwoPrompts>, wrongOn: string[], wholeWrongOn: string[] = [], wrongAt: number[] = []) {
  const starts = await loadStarts(await loadCases(made.factory));
  const calls: string[] = [];
  let sonnetHarness = 0;
  const backend: AgentBackend = {
    async run(request) {
      const sonnet = request.agent.model === SONNET;
      if (sonnet && request.workspace.dir.includes("/role-run/")) sonnetHarness++;
      const harness = request.workspace.dir.includes("/role-run/");
      calls.push(`${request.agent.name}@${request.agent.model}${harness ? "" : " whole"}`);
      const ticket = (request.input.ticket as { id: string }).id;
      const start = starts.find((s) => s.role === request.agent.name && s.case.ticket.id === ticket);
      const way = sonnet && ((harness ? wrongOn : wholeWrongOn).includes(request.agent.name) || (harness && wrongAt.includes(sonnetHarness))) ? "wrong" : "right";
      const answered = harness && start ? await exampleBackend(start, way).backend.run(request) : await playedRoles(way).backend.run(request);
      return { ...answered, usage: { ...answered.usage, costUsd: COST[request.agent.model as keyof typeof COST] } };
    },
  };
  return { backend, calls };
}

/** These tests are about how the suite counts, saves and stops one start; the reviser's other two starts and their cases are taken out so that the counts stay a single start's. */
const ONLY_REVISE_REQUESTED = { change: (factory: string) => { for (const id of ["revise-two-threads", "revise-failed-check"]) rmSync(join(factory, "factory/bench", id), { recursive: true }); } };

const suiteOf = (roles: string[][], extra: Partial<RoleSuite> = {}): RoleSuite => ({
  baseline: OPUS, swapTo: SONNET, rounds: roles.map((r) => ({ roles: r })), trials: 3, margin: { passes: "no-fewer", faults: "none-missed" },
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
  const faults = { baseline: { model: OPUS, faults: [fault("x#1", 2), fault("y#1", 3)] } as never, swapped: { model: SONNET, faults: [fault("x#1", 0), fault("y#1", 3)] } as never, complete: true };
  const v = decide([start("a/reviewer", side(3, 3, 1), side(3, 3, 0.2))], faults);
  assert.equal(v.verdict, "keep");
  assert.deepEqual(v.missedFaults, ["x#1"]);
  assert.equal(decide([start("a/reviewer", side(3, 3, 1), side(3, 3, 0.2))], { ...faults, swapped: faults.baseline }).verdict, "switch");
});

test("a labelled fault set not fully reviewed on both models is not measured: the reviewer keeps Opus though every start passes", () => {
  const set = { baseline: { model: OPUS, faults: [fault("x#1", 3)] } as never, swapped: { model: SONNET, faults: [fault("x#1", 3)] } as never };
  const v = decide([start("a/reviewer", side(3, 3, 1), side(3, 3, 0.2))], { ...set, complete: false });
  assert.equal(v.verdict, "keep");
  assert.match(v.why[0]!, /labelled fault set is not fully reviewed/);
  assert.equal(decide([start("a/reviewer", side(3, 3, 1), side(3, 3, 0.2))], { ...set, complete: true }).verdict, "switch");
});

test("the preview prints the one-role runs and the rounds, still missing only, and starts nothing", async () => {
  const made = factoryWithTwoPrompts();
  const suite = await loadSuite(ROOT);
  const plan = await planRoleBench({ factory: made.factory, data: made.data, suite, definitions: made.a });
  const text = formatRolePlan(plan, suite, suite.capUsd);
  assert.match(text, /Nothing ran\. Run again with --yes to start\./);
  assert.match(text, /Spend stops at \$250/);
  assert.deepEqual(plan.oneRole.map((r) => r.role), ["implementer", "fixer", "mender", "planner", "replanner", "refiner", "checker", "judge", "reviser", "reviewer"]);
  assert.deepEqual(plan.noStart, [], "every role has a start now");
  assert.match(text, /round 4 checker\s+\d+ cases/);
  assert.equal(plan.swaps.length, 10);
  const implementers = (await loadStarts(await loadCases(ROOT))).filter((s) => s.role === "implementer").length;
  assert.equal(Number(/implementer\s+\d+ starts?, (\d+) trials to run/.exec(text)![1]), implementers * 3 * 2, "every implementer start, 3 trials, both models");
});

test("each role is scored alone: Sonnet wrong on the reviser's start keeps Opus there, and a rerun, with the rounds, calls no model", async () => {
  const made = factoryWithTwoPrompts(ONLY_REVISE_REQUESTED);
  const played = await model(made, ["reviser"]);
  const suite = suiteOf([["reviser"]]);
  const options = { factory: made.factory, data: made.data, definitions: made.a, suite, agent: played.backend };
  const report = await runRoleBench(options);
  const reviser = report.verdicts[0]!;
  assert.deepEqual([reviser.role, reviser.verdict, reviser.basis], ["reviser", "keep", "one-role"]);
  assert.deepEqual(reviser.oneRole!.starts.map((s) => [s.start, s.baseline.passes, s.swapped.passes]), [["revise-requested/reviser", 3, 0]]);
  assert.equal(reviser.oneRole!.why[0], "revise-requested/reviser: 0/3 passed against 3/3 on claude-opus-5-5");
  assert.equal(played.calls.filter((c) => c === `reviser@${SONNET}`).length, 3);
  assert.equal(played.calls.filter((c) => c === `reviser@${OPUS}`).length, 3);
  assert.equal(played.calls.filter((c) => c === `reviser@${OPUS} whole`).length, 3, "the rounds ran, beside the one-role scores");
  const text = formatRoleReport(report);
  assert.match(text, /reviser\s+KEEP/);
  assert.match(text, /baseline  3\/3 passed, \$0\.05 a trial/);
  assert.match(text, /swapped   0\/3 passed, \$0\.01 a trial/);

  const before = played.calls.length;
  const again = await runRoleBench(options);
  assert.equal(played.calls.length, before, "every one-role and whole-run trial is saved under the definitions commit, so none runs again");
  assert.deepEqual(again.verdicts.map((v) => v.verdict), ["keep"]);
  const plan = await planRoleBench(options);
  assert.equal(plan.minutes, 0, "the preview of a rerun counts only what is missing");
});

test("a bigger suite runs only the whole-run trials still missing, and both sides keep equal counts", async () => {
  const made = factoryWithTwoPrompts(ONLY_REVISE_REQUESTED);
  const played = await model(made, []);
  const options = { factory: made.factory, data: made.data, definitions: made.a, agent: played.backend };
  await runRoleBench({ ...options, suite: suiteOf([["reviser"]], { trials: 2 }) });
  const report = await runRoleBench({ ...options, suite: suiteOf([["reviser"]], { trials: 3 }) });
  assert.equal(played.calls.filter((c) => c === `reviser@${OPUS} whole`).length, 3, "three whole runs in all, not 2 + 3");
  assert.equal(played.calls.filter((c) => c === `reviser@${SONNET} whole`).length, 3);
  assert.deepEqual([report.verdicts[0]!.rounds.baseline!.trials, report.verdicts[0]!.rounds.swapped!.trials, report.verdicts[0]!.rounds.verdict], [3, 3, "switch"]);
});

test("only the first trials a suite asks for count: Sonnet's 4 passes in 5 saved trials score as its first 3, 2 of 3, and keep Opus", async () => {
  const made = factoryWithTwoPrompts(ONLY_REVISE_REQUESTED);
  const played = await model(made, [], [], [3]);
  const start = "revise-requested/reviser";
  await runRole({ factory: made.factory, data: made.data, definitions: made.a, role: "reviser", model: SONNET, starts: [start], trials: 5, agent: played.backend });
  const report = await runRoleBench({ factory: made.factory, data: made.data, definitions: made.a, suite: suiteOf([["reviser"]]), agent: played.backend });
  const reviser = report.verdicts[0]!.oneRole!;
  assert.deepEqual(reviser.starts.map((s) => [s.baseline.passes, s.baseline.trials, s.swapped.passes, s.swapped.trials]), [[3, 3, 2, 3]]);
  assert.equal(reviser.verdict, "keep");
});

test("the spend cap starts nothing more once it is spent: no later stage adds a trial", async () => {
  const made = factoryWithTwoPrompts(ONLY_REVISE_REQUESTED);
  const played = await model(made, []);
  const stops: number[] = [];
  const report = await runRoleBench({ factory: made.factory, data: made.data, definitions: made.a, suite: suiteOf([["reviser"]]), agent: played.backend, stopAtUsd: 0.15, onStop: (spent) => stops.push(spent) });
  assert.deepEqual(played.calls, [`reviser@${OPUS}`, `reviser@${OPUS}`, `reviser@${OPUS}`], "three Opus trials spend the $0.15 cap exactly; no Sonnet trial, round or review starts after it");
  assert.equal(stops.length, 1);
  assert.ok(Math.abs(stops[0]! - 0.15) < 1e-9);
  assert.equal(report.verdicts[0]!.verdict, "keep");
  assert.match(report.verdicts[0]!.why[0]!, /only 3 baseline and 0 swapped trials of 3/);
});

test("a reviewer whose labelled set the cap cut short keeps Opus though its starts pass and cost less", async () => {
  const made = factoryWithTwoPrompts({ change: (factory) => cpSync(join(ROOT, "packages/trackers/test/fixtures/reviews"), join(factory, "packages/trackers/test/fixtures/reviews"), { recursive: true }) });
  const played = await model(made, []);
  // The three starts on both models cost $0.54; the first labelled review then costs more than what the cap has left.
  const ask = async () => ({ blocking: [], notes: [], costUsd: 1, durationMs: 1 });
  const report = await runRoleBench({ factory: made.factory, data: made.data, definitions: made.a, suite: suiteOf([["reviewer"]]), agent: played.backend, ask, stopAtUsd: 0.6 });
  const reviewer = report.verdicts[0]!;
  assert.deepEqual(reviewer.oneRole!.starts.map((s) => [s.baseline.passes, s.swapped.passes]), [[3, 3], [3, 3], [3, 3]]);
  assert.equal(reviewer.verdict, "keep");
  assert.match(reviewer.why.join(" "), /labelled fault set is not fully reviewed/);
});

test("the whole-run round's verdict is shown beside the one-role score where they disagree", async () => {
  const made = factoryWithTwoPrompts();
  const played = await model(made, [], ["reviser"]);
  const report = await runRoleBench({ factory: made.factory, data: made.data, definitions: made.a, suite: suiteOf([["reviser"]]), agent: played.backend });
  const reviser = report.verdicts[0]!;
  assert.equal(reviser.basis, "one-role");
  assert.equal(reviser.verdict, "switch");
  assert.equal(reviser.rounds.verdict, "keep", "the whole runs disagree, and are shown");
  assert.match(reviser.why.join(" "), /whole runs say keep: revise-requested: 0\/3 passed against 3\/3/);
});

test("a role no start measures falls back to its round's whole-run verdict", async () => {
  // The checker has three starts in the committed factory: take them away, so that the role is one nothing measures alone.
  const made = factoryWithTwoPrompts({ change: (factory) => { for (const id of ["browser-checks", "signup-form", "sold-out-badge"]) rmSync(join(factory, "factory/bench", id, "starts/checker"), { recursive: true }); } });
  const played = await model(made, []);
  const report = await runRoleBench({ factory: made.factory, data: made.data, definitions: made.a, suite: suiteOf([["checker"]]), agent: played.backend, executor: browsingExecutor() });
  assert.deepEqual([report.verdicts[0]!.role, report.verdicts[0]!.basis, report.verdicts[0]!.oneRole, report.verdicts[0]!.verdict], ["checker", "rounds", null, "switch"]);
});

// Intent: CNV-31 bug 2. Labelled reviews that all fail, as with an expired sign-in, end the review stage; the run still
// writes its report, and the reviewer keeps its model, as its labelled set was never fully reviewed.
test("labelled reviews that keep failing stop the run but it still writes its report, and the reviewer keeps Opus", async () => {
  const made = factoryWithTwoPrompts({ change: (factory) => cpSync(join(ROOT, "packages/trackers/test/fixtures/reviews"), join(factory, "packages/trackers/test/fixtures/reviews"), { recursive: true }) });
  const played = await model(made, []);
  let asked = 0;
  const ask = async () => { asked++; throw new Error("not signed in"); };
  const stops: number[] = [];
  const report = await runRoleBench({ factory: made.factory, data: made.data, definitions: made.a, suite: suiteOf([["reviewer"]]), agent: played.backend, ask, onStop: (spent) => stops.push(spent) });
  assert.equal(asked, 3, "three failures in a row end the reviews");
  assert.equal(stops.length, 1);
  const reviewer = report.verdicts[0]!;
  assert.equal(reviewer.verdict, "keep");
  assert.match(reviewer.why.join(" "), /labelled fault set is not fully reviewed/);
  assert.notEqual(await savedRoleReport(made.data, report.definitions), null);
});
