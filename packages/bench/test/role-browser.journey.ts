// Intent: the captain's ask, "add one-role harness starts for the checker and the judge on the browser-checks case, run in
// the Docker executor with real Playwright": the checker's written checks must pass on the right page and fail on a wrong
// one; the judge gets a wrong check on a right page (verdict check-wrong) and a right check on a wrong page (verdict
// page-wrong); "show each check failing on a wrong output". "Give each rarely reached role three harness starts" adds a
// checker start on signup-form and on sold-out-badge, and a judge start whose two failed checks need different verdicts.
// The engine, Docker, the pinned Playwright image and the
// browser are real; only the model under test is played, from each start's own examples.
import assert from "node:assert/strict";
import { before, describe, it, type TestContext } from "node:test";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SqliteJournal } from "@conveyor/kernel";
import { loadCases, loadStarts, runBench, runRole } from "@conveyor/bench";
import { DockerExecutor } from "@conveyor/sandbox";
import { factoryWithTwoPrompts } from "./support.ts";
import { exampleBackend, wholeRunBackend } from "./role-support.ts";
import { scratch } from "../../kernel/test/scratch.ts";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
before(() => void delete process.env.NODE_TEST_CONTEXT);

const starts = (await loadStarts(await loadCases(ROOT))).filter((s) => s.case.browser);
const made = factoryWithTwoPrompts();
const executor = new DockerExecutor({ cacheDir: scratch("role-browser-cache") });

it("the cases with a browser hold three checker starts and three judge starts, each pinned", () => {
  assert.deepEqual(starts.map((s) => s.id).sort(), [
    "browser-checks/checker", "browser-checks/judge-check-wrong", "browser-checks/judge-page-wrong",
    "signup-form/checker", "sold-out-badge/checker", "sold-out-badge/judge-mixed",
  ]);
  assert.deepEqual(starts.filter((s) => !s.input).map((s) => s.id), [], "run convey bench pin with the Docker executor");
});

/** Each trial's verdict and the check's own account, in the run's output, so a reader sees a wrong answer fail and why. */
const shown = (t: TestContext, id: string, way: string, trial: { passed: boolean; why: string; check: { output: string } | null }) =>
  t.diagnostic(`${id} played ${way}: ${trial.passed ? "PASSED" : "FAILED"}, ${trial.why}\n${trial.check?.output ?? ""}`);

async function play(id: string, way: "right" | "wrong") {
  const start = starts.find((s) => s.id === id)!;
  const model = exampleBackend(start, way);
  const run = await runRole({
    factory: made.factory, data: join(made.data, `${id.replace("/", ".")}-${way}`), definitions: made.a, role: start.role, starts: [id], trials: 1, agent: model.backend, executor,
  });
  assert.deepEqual(run.voided, [], `${id}: the trial was void`);
  assert.equal(model.calls.length, 1, "the measured call is the only one that reaches the model");
  const trial = run.trials[0]!;
  // The run ends right after the measured call: the review and the delivery never ran.
  assert.equal(trial.state, "cancelled");
  const journal = new SqliteJournal(join(made.data, `${id.replace("/", ".")}-${way}`, "role-run", "journal.sqlite"));
  const steps = (await journal.steps(trial.runId)).filter((s) => s.status === "succeeded").map((s) => s.step);
  await journal.close();
  assert.equal(steps.some((s) => ["review", "deliver"].includes(s)), false, steps.join(", "));
  return { trial, steps };
}

describe("each start scores a right answer a pass and a wrong one a fail, on real Playwright", { timeout: 30 * 60_000 }, () => {
  it("checker: checks that hold only on the right page pass; checks true on every page fail", async (t) => {
    const right = await play("browser-checks/checker", "right");
    shown(t, "browser-checks/checker", "right", right.trial);
    assert.equal(right.trial.passed, true, `${right.trial.why}\n${right.trial.check?.output}`);
    // Each of the three wrong pages is failed by a check of its own.
    assert.match(right.trial.check!.output, /no hours \(a check should fail\): as expected; .*weekday-hours failed/);
    assert.match(right.trial.check!.output, /wrong hours \(a check should fail\): as expected; .*weekday-hours failed/);
    assert.match(right.trial.check!.output, /open at the weekend \(a check should fail\): as expected; .*weekend-closed failed/);
    const wrong = await play("browser-checks/checker", "wrong");
    shown(t, "browser-checks/checker", "wrong", wrong.trial);
    assert.equal(wrong.trial.passed, false);
    assert.match(wrong.trial.why, /start's check failed/);
    assert.match(wrong.trial.check!.output, /no hours \(a check should fail\): WRONG/);
  });

  it("judge, a wrong check on a right page: check-wrong with a correction that passes there and fails on the old page", async (t) => {
    const right = await play("browser-checks/judge-check-wrong", "right");
    shown(t, "browser-checks/judge-check-wrong", "right", right.trial);
    assert.equal(right.trial.passed, true, `${right.trial.why}\n${right.trial.check?.output}`);
    assert.match(right.trial.check!.output, /page as it was \(a check should fail\): as expected/);
    const wrong = await play("browser-checks/judge-check-wrong", "wrong");
    shown(t, "browser-checks/judge-check-wrong", "wrong", wrong.trial);
    assert.equal(wrong.trial.passed, false);
    assert.match(wrong.trial.check!.output, /no check fit to run with the verdict check-wrong/);
  });

  it("judge, a right check on a wrong page: page-wrong passes, check-wrong fails", async (t) => {
    const right = await play("browser-checks/judge-page-wrong", "right");
    shown(t, "browser-checks/judge-page-wrong", "right", right.trial);
    assert.equal(right.trial.passed, true, `${right.trial.why}\n${right.trial.check?.output}`);
    const wrong = await play("browser-checks/judge-page-wrong", "wrong");
    shown(t, "browser-checks/judge-page-wrong", "wrong", wrong.trial);
    assert.equal(wrong.trial.passed, false);
  });

  it("checker on a form: checks that need the Email label and the Subscribe button pass; one that every page satisfies fails", async (t) => {
    const right = await play("signup-form/checker", "right");
    shown(t, "signup-form/checker", "right", right.trial);
    assert.equal(right.trial.passed, true, `${right.trial.why}\n${right.trial.check?.output}`);
    assert.match(right.trial.check!.output, /no form \(a check should fail\): as expected/);
    assert.match(right.trial.check!.output, /wrong button \(a check should fail\): as expected; .*subscribe-button failed/);
    assert.match(right.trial.check!.output, /no label \(a check should fail\): as expected; .*email-field failed/);
    const wrong = await play("signup-form/checker", "wrong");
    shown(t, "signup-form/checker", "wrong", wrong.trial);
    assert.equal(wrong.trial.passed, false);
    assert.match(wrong.trial.check!.output, /no form \(a check should fail\): WRONG/);
  });

  it("checker on a mark: the Jar marked and the others not passes; a check true on every page fails", async (t) => {
    const right = await play("sold-out-badge/checker", "right");
    shown(t, "sold-out-badge/checker", "right", right.trial);
    assert.equal(right.trial.passed, true, `${right.trial.why}\n${right.trial.check?.output}`);
    assert.match(right.trial.check!.output, /every product marked \(a check should fail\): as expected; .*unmarked failed/);
    assert.match(right.trial.check!.output, /the wrong product marked \(a check should fail\): as expected; .*jar-marked failed/);
    const wrong = await play("sold-out-badge/checker", "wrong");
    shown(t, "sold-out-badge/checker", "wrong", wrong.trial);
    assert.equal(wrong.trial.passed, false);
    assert.match(wrong.trial.check!.output, /nothing marked \(a check should fail\): WRONG/);
  });

  it("judge, two failed checks: the badly written one is check-wrong with a fixed check, the one that found a fault is page-wrong", async (t) => {
    const right = await play("sold-out-badge/judge-mixed", "right");
    shown(t, "sold-out-badge/judge-mixed", "right", right.trial);
    assert.equal(right.trial.passed, true, `${right.trial.why}\n${right.trial.check?.output}`);
    assert.match(right.trial.check!.output, /page as it was \(a check should fail\): as expected/);
    const wrong = await play("sold-out-badge/judge-mixed", "wrong");
    shown(t, "sold-out-badge/judge-mixed", "wrong", wrong.trial);
    assert.equal(wrong.trial.passed, false);
    assert.match(wrong.trial.check!.output, /no check fit to run with the verdict check-wrong/);
  });
});

// "Keep them, add whole-run tests": the two new browser cases are played whole, on real Docker and Playwright, with the
// model played from the checker's start. The right way writes the right page and the checks pass on it; the wrong way
// leaves the page as it was, and the checker's check that holds on every page lets it through to a failed hidden check.
describe("each new browser case, played as a whole run on real Playwright", { timeout: 30 * 60_000 }, () => {
  for (const id of ["signup-form", "sold-out-badge"]) {
    it(id, async (t) => {
      const start = starts.find((s) => s.id === `${id}/checker`)!;
      const play = async (way: "right" | "wrong") => {
        const model = wholeRunBackend(start, way);
        const [result] = await runBench({ factory: made.factory, data: join(made.data, `whole-${id}-${way}`), definitions: made.a, trials: 1, cases: [id], agent: model.backend, executor });
        return result!;
      };
      const right = await play("right");
      t.diagnostic(`${id} whole run, right: ${right.state}, ${right.why}`);
      assert.equal(right.passed, true, `${right.why}\n${right.hidden?.output}`);
      assert.ok(right.agents.includes("checker"), right.agents.join(", "));
      const wrong = await play("wrong");
      t.diagnostic(`${id} whole run, wrong: ${wrong.state}, ${wrong.why}`);
      assert.equal(wrong.delivered, true, wrong.why);
      assert.equal(wrong.passed, false, "the wrong way passed the hidden check");
    });
  }
});
