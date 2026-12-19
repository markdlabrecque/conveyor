// Intent: the captain's ask, "add one-role harness starts for the checker and the judge on the browser-checks case, run in
// the Docker executor with real Playwright": the checker's written checks must pass on the right page and fail on a wrong
// one; the judge gets a wrong check on a right page (verdict check-wrong) and a right check on a wrong page (verdict
// page-wrong); "show each check failing on a wrong output". The engine, Docker, the pinned Playwright image and the
// browser are real; only the model under test is played, from each start's own examples.
import assert from "node:assert/strict";
import { before, describe, it, type TestContext } from "node:test";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SqliteJournal } from "@foundry/kernel";
import { loadCases, loadStarts, runRole } from "@foundry/bench";
import { DockerExecutor } from "@foundry/sandbox";
import { factoryWithTwoPrompts } from "./support.ts";
import { exampleBackend } from "./role-support.ts";
import { scratch } from "../../kernel/test/scratch.ts";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
before(() => void delete process.env.NODE_TEST_CONTEXT);

const starts = (await loadStarts(await loadCases(ROOT))).filter((s) => s.case.id === "browser-checks");
const made = factoryWithTwoPrompts();
const executor = new DockerExecutor({ cacheDir: scratch("role-browser-cache") });

it("the browser-checks case has a checker start and the two judge starts, each pinned", () => {
  assert.deepEqual(starts.map((s) => [s.role, s.name]).sort(), [["checker", "checker"], ["judge", "judge-check-wrong"], ["judge", "judge-page-wrong"]]);
  assert.deepEqual(starts.filter((s) => !s.input).map((s) => s.id), [], "run foundry bench pin with the Docker executor");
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
});
