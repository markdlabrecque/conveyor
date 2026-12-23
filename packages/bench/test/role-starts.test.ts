// Intent: the captain's ask, "score every role, implementer included, with a one-role harness from a fixed start", with
// "show each start's check failing on a played wrong output and passing on a right one". Every committed start is run once
// through the harness with the model played by the start's own right answer and once by its wrong one. The engine, git, the
// gates, the local forge, the answer rules and the fresh-workspace checks are real; the model under test is played.
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { join } from "node:path";
import { loadCases, loadStarts, runRole } from "@conveyor/bench";
import { fileURLToPath } from "node:url";
import { factoryWithTwoPrompts } from "./support.ts";
import { exampleBackend } from "./role-support.ts";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
// The checks run `node --test`, which must run its files also while Conveyor's own tests run it.
before(() => void delete process.env.NODE_TEST_CONTEXT);

const starts = await loadStarts(await loadCases(ROOT));

// The roles and the fewest starts the plan asks for each; every rarely reached role has three.
const COUNTS = { implementer: 20, planner: 16, refiner: 3, replanner: 3, fixer: 3, mender: 3, reviser: 3, reviewer: 3, checker: 3, judge: 3 };

it("the committed starts are the ones the plan names, every one pinned", () => {
  const counted: { [role: string]: number } = {};
  for (const s of starts) counted[s.role] = (counted[s.role] ?? 0) + 1;
  for (const [role, least] of Object.entries(COUNTS)) assert.equal((counted[role] ?? 0) >= least, true, `${role} has ${counted[role] ?? 0} starts, the plan asks for ${least}`);
  assert.deepEqual(starts.filter((s) => !s.input).map((s) => s.id), [], "run convey bench pin");
});

const made = factoryWithTwoPrompts();

// The starts that need a browser are played on Docker with real Playwright, in role-browser.journey.ts.
describe("each start's check passes a right answer and fails a wrong one", { concurrency: 6 }, () => {
  // A real case's starts hold no examples, since its repository is fetched; real-starts.test.ts runs them through the harness.
  for (const start of starts.filter((s) => !s.case.source && !s.case.browser)) {
    it(`${start.id} (${start.role})`, async () => {
      const outcome = async (way: "right" | "wrong") => {
        const model = exampleBackend(start, way);
        const run = await runRole({
          factory: made.factory, data: join(made.data, `${start.id.replace("/", ".")}-${way}`), definitions: made.a, role: start.role, starts: [start.id], trials: 1, agent: model.backend,
        });
        assert.deepEqual(run.voided, [], `${start.id}: the trial was void`);
        assert.equal(model.calls.length, 1, "the measured call is the only one that reaches the model");
        return run.trials[0]!;
      };
      const right = await outcome("right");
      assert.equal(right.passed, true, `${start.id}: the right answer failed: ${right.why}\n${right.check?.output ?? ""}`);
      const wrong = await outcome("wrong");
      assert.equal(wrong.passed, false, `${start.id}: the wrong answer passed: ${wrong.why}`);
      assert.equal(wrong.state, "cancelled", "the run ended right after the measured step");
    });
  }
});
