// Intent: the captain's choice to keep the twelve new cases in the whole-run rounds and "add whole-run tests" for them
// (beside "give each rarely reached role three harness starts"). Each new case that needs no browser is played as a whole
// run through the real engine, git, gates, forge and hidden check, with the model played from the case's start: the right
// way is delivered, passes the hidden check and shows the role in the journal; the wrong way fails the hidden check.
// The two browser cases are played whole in role-browser.journey.ts on real Docker.
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { loadCases, loadStarts, runBench } from "@conveyor/bench";
import { factoryWithTwoPrompts } from "./support.ts";
import { wholeRunBackend } from "./role-support.ts";

before(() => void delete process.env.NODE_TEST_CONTEXT);

const NEW_CASES = [
  "test-fails-first", "lint-fails-first", "helper-renamed", "units-changed", "revise-two-threads", "revise-failed-check",
  "clarify-scope", "clarify-where", "plan-drop-file", "plan-reuse-helper",
];

const cases = await loadCases(new URL("../../..", import.meta.url).pathname);
const starts = await loadStarts(cases);

describe("each new case, played as a whole run", { concurrency: 5 }, () => {
  for (const id of NEW_CASES) {
    it(id, async (t) => {
      const c = cases.find((x) => x.id === id)!;
      const start = starts.find((s) => s.case.id === id && s.role === c.reaches[0])!;
      const play = async (way: "right" | "wrong") => {
        const made = factoryWithTwoPrompts();
        const model = wholeRunBackend(start, way);
        const [result] = await runBench({ factory: made.factory, data: made.data, definitions: made.a, trials: 1, cases: [id], agent: model.backend });
        return result!;
      };
      const right = await play("right");
      assert.equal(right.passed, true, `${right.why}\n${right.hidden?.output}`);
      assert.equal(right.state, "delivered");
      assert.equal(right.hidden!.exitCode, 0);
      for (const role of c.reaches) assert.ok(right.agents.includes(role), `${role} is not in ${right.agents}`);
      const wrong = await play("wrong");
      t.diagnostic(`wrong way: ${wrong.state}, ${wrong.why}`);
      assert.equal(wrong.passed, false, "the wrong way passed the hidden check");
      assert.equal(wrong.delivered, true, `the wrong way should be delivered and fail only the hidden check: ${wrong.why}`);
    });
  }
});
