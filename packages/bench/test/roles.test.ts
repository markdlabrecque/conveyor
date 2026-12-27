// Intent: FOUN-193 part 3, "add answer rules that answer a clarify question with text (refiner) and reject a plan with a
// reason (replanner), and cases that reach: refiner, replanner, mender (target branch moves mid-run), fixer (first
// implementation fails a gate), checker and judge (a ticket-to-merge-request-browser case), reviser (a revise-merge-request
// case). Each new hidden check must be seen to fail on a wrong solution and pass on a right one. Confirm with the bench
// journal that each role ran." The factory, the cases, git, the gates, the forge, the engine and the hidden checks are
// real; the model and the browser are played (roles-support.ts).
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";
import { SqliteJournal } from "@conveyor/kernel";
import { answerFor, loadCases, runBench, type AnswerRule } from "@conveyor/bench";
import { factoryWithTwoPrompts } from "./support.ts";
import { browsingExecutor, playedRoles, type Way } from "./roles-support.ts";

before(() => void delete process.env.NODE_TEST_CONTEXT);

/** Each new case: the agent it exists to reach, the steps the journal shows for it, and what the wrong way leaves. */
const ROLE_CASES = [
  { id: "clarify-answered", role: "refiner", step: "refine", hidden: /C\$4\.50/ },
  { id: "plan-rejected", role: "replanner", step: "replan", hidden: /overdue/ },
  { id: "target-moved", role: "mender", step: "mend", hidden: /\$12\.50|3 items/ },
  { id: "gate-fails-first", role: "fixer", step: "fix", hidden: /rock-roll-live|hello-world/ },
  { id: "browser-checks", role: "checker", step: "writeChecks", hidden: /opening hours|Monday/i },
  { id: "revise-requested", role: "reviser", step: "revise", hidden: /quantity/ },
];

async function play(id: string, way: Way, options: { asksNothing?: boolean } = {}) {
  const made = factoryWithTwoPrompts();
  const played = playedRoles(way, options);
  const executor = browsingExecutor();
  const [result] = await runBench({ factory: made.factory, data: made.data, definitions: made.a, trials: 1, cases: [id], agent: played.backend, executor });
  const store = new SqliteJournal(join(made.data, "journal.sqlite"));
  return { result: result!, steps: await store.steps(result!.runId), store, played, executor, made };
}

for (const { id, role, step, hidden } of ROLE_CASES) {
  test(`${id}: the right way passes its hidden check and the journal shows ${role} ran`, async () => {
    const { result, steps } = await play(id, "right");
    assert.equal(result.passed, true, `${result.why}\n${result.hidden?.output}`);
    assert.equal(result.state, "delivered");
    assert.equal(result.hidden!.exitCode, 0);
    assert.ok(result.agents.includes(role), `${role} is not in ${result.agents}`);
    assert.equal(steps.some((s) => s.step === step && s.status === "succeeded"), true, `no finished ${step} step in ${steps.map((s) => `${s.step}:${s.status}`)}`);
  });

  test(`${id}: a wrong way that passes the visible gates is delivered and fails the hidden check`, async () => {
    const { result } = await play(id, "wrong");
    assert.equal(result.delivered, true, result.why);
    assert.equal(result.passed, false, "the wrong way passed the hidden check");
    assert.notEqual(result.hidden!.exitCode, 0);
    assert.match(result.hidden!.output, hidden);
    assert.match(result.why, /hidden checks failed/);
  });
}

test("the refiner is given the words a rule answers the question with, and the replanner the reason a rule rejects with", async () => {
  const clarify = await play("clarify-answered", "right");
  const [cases] = [await loadCases(join(clarify.made.factory))];
  const rule = (id: string, step: string) => cases.find((c) => c.id === id)!.answers.find((r) => r.step === step)!;
  assert.deepEqual(clarify.result.answers.map((a) => [a.step, a.choice, a.text]), [
    ["clarify", "answer", rule("clarify-answered", "clarify").text],
  ]);
  // On the standard workflow the refined plan, with no question left and no protected file, is approved by the engine.
  assert.deepEqual(clarify.steps.filter((s) => s.step === "approve").map((s) => (s.output as { choice: string }).choice), ["approve"]);
  // The refiner's own step holds a plan built from those words: the right way repeats them.
  const refined = clarify.steps.find((s) => s.step === "refine")!;
  assert.match((refined.output as { summary: string }).summary, /Write the sign as C\$ straight before the number/);

  const rejected = await play("plan-rejected", "right");
  assert.deepEqual(rejected.result.answers.map((a) => [a.step, a.choice, a.rule]), [["approve", "reject", 0], ["approve", "approve", 1]]);
  const replanned = rejected.steps.find((s) => s.step === "replan")!;
  assert.match((replanned.output as { summary: string }).summary, /named overdue\(loans, today\)/);
  assert.equal(rejected.steps.filter((s) => s.step === "approve").length, 2);
});

test("the target branch moves while the run is made: the update step merges it in with conflicts, and the mender resolves them", async () => {
  const { steps, result } = await play("target-moved", "right");
  const update = steps.find((s) => s.step === "update")!.output as { moved: boolean; conflicts: string[] };
  assert.equal(update.moved, true);
  assert.deepEqual(update.conflicts.sort(), ["src/summary.js", "test/summary.test.js"]);
  // The mender runs after the implementer, and before the delivery.
  assert.deepEqual(steps.map((s) => s.step).filter((s) => ["implement", "update", "mend", "deliver"].includes(s)), ["implement", "update", "mend", "deliver"]);
  assert.equal(result.passed, true, result.why);
});

test("the fixer is reached only after a gate failed: the first verify fails, the second passes", async () => {
  const { steps } = await play("gate-fails-first", "right");
  assert.deepEqual(steps.filter((s) => s.step === "verify").map((s) => s.status), ["failed", "succeeded"]);
  assert.deepEqual(steps.filter((s) => s.step === "fix").map((s) => s.status), ["succeeded"]);
});

test("the checker's check fails on the new page, the judge's second look corrects it, and the corrected check proves the change", async () => {
  const { steps, executor } = await play("browser-checks", "right");
  const checks = steps.find((s) => s.step === "checks")!.output as { results: { standing: string; why?: string; corrected?: string }[]; corrections?: unknown[] };
  assert.equal(checks.results[0]!.standing, "proof");
  assert.match(checks.results[0]!.why!, /comma/);
  assert.equal(checks.corrections!.length, 1);
  // Old and new versions were each looked at for the check, then the new one again, then the corrected check on both.
  assert.deepEqual(executor.looks.filter((l) => l.includes("checks")), [
    "old:checks hours-listed", "new:checks hours-listed", "new:checks hours-listed", "old:checks hours-listed", "new:checks hours-listed",
  ]);
});

test("a revision is one more commit on the branch of the delivered change request", async () => {
  const { result, steps } = await play("revise-requested", "right");
  assert.equal(result.branch, "foundry/bn-18-add-a-cart-total");
  assert.equal(steps.find((s) => s.step === "deliver")!.status, "succeeded");
});

test("a case whose role never ran has tested nothing: the trial fails even when its hidden check passes", async () => {
  // The planner asks no question, so the refiner is never reached; the played implementer writes the answer the rule would have given.
  const made = factoryWithTwoPrompts();
  const played = playedRoles("right", { asksNothing: true });
  const backend = {
    run: (request: Parameters<typeof played.backend.run>[0]) => {
      return played.backend.run({ ...request, input: { ...request.input, inputs: { ...(request.input.inputs as object), plan: { summary: "Write C$ before the price." } } } });
    },
  };
  const [result] = await runBench({ factory: made.factory, data: made.data, definitions: made.a, trials: 1, cases: ["clarify-answered"], agent: backend });
  assert.equal(result!.hidden!.exitCode, 0, "the hidden check should pass here");
  assert.equal(result!.passed, false);
  assert.match(result!.why, /the journal shows no run of refiner/);
  assert.deepEqual(result!.agents, ["planner", "implementer", "reviewer"]);
});

test("an answer rule carries its words and only answers its own visit of the step", () => {
  const rules: AnswerRule[] = [
    { step: "approve", choice: "reject", visit: 1, text: "name it overdue" },
    { step: "approve", choice: "approve" },
    { step: "clarify", choice: "answer", text: "C$" },
  ];
  const approve = { step: "approve", question: "Approve?", choices: ["approve", "reject"] };
  assert.deepEqual(answerFor(rules, { ...approve, visit: 1 }), { choice: "reject", rule: 0, text: "name it overdue" });
  assert.deepEqual(answerFor(rules, { ...approve, visit: 2 }), { choice: "approve", rule: 1 });
  assert.deepEqual(answerFor(rules, { step: "clarify", visit: 1, question: "Which?", choices: ["answer"] }), { choice: "answer", rule: 2, text: "C$" });
  // A question no rule answers is left for a person; a plan no rule approves is rejected, with no reason.
  assert.equal(answerFor([], { step: "clarify", visit: 1, question: "Which?", choices: ["answer"] }), null);
  assert.deepEqual(answerFor([], { ...approve, visit: 1 }), { choice: "reject", rule: null });
});

test("a rule that rejects or answers with no words is refused when the cases load", async () => {
  const made = factoryWithTwoPrompts({
    change: (factory) => {
      const file = join(factory, "factory/bench/clarify-answered/case.json");
      const raw = JSON.parse(readFileSync(file, "utf8"));
      delete raw.answers[0].text;
      writeFileSync(file, JSON.stringify(raw, null, 2));
    },
  });
  await assert.rejects(loadCases(made.factory), /answers\[0\] chooses "answer" and needs the text a person would say/);
});
