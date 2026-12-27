// Intent: CNV-30 - `convey gate answer` approves a waiting plan as the ticket's routes do: approving allows the protected
// files the plan lists and prints them, except in a project with protectedOk "typed", where nothing is added.
import assert from "node:assert/strict";
import { test } from "node:test";
import { sandbox } from "../../kernel/test/support.ts";
import { answeredComment, waitingPlan } from "../../kernel/test/waiting-plan.ts";

test("convey gate answer approving a plan allows the protected files it lists", { timeout: 60_000 }, async () => {
  const box = sandbox();
  const runId = await waitingPlan(box, ["slug.js", ".gitlab-ci.yml"]);
  const result = box.cli(["gate", "answer", runId, "approve", "--choice", "approve"]);
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, new RegExp(`${runId}: approving the plan allows \\.gitlab-ci\\.yml`));
  assert.equal(await answeredComment(box, runId), "allow: .gitlab-ci.yml");
});

test("convey gate answer in a typed project adds no allow line", { timeout: 60_000 }, async () => {
  const box = sandbox();
  const runId = await waitingPlan(box, [".gitlab-ci.yml"], true);
  const result = box.cli(["gate", "answer", runId, "approve", "--choice", "approve"]);
  assert.equal(result.code, 0, result.err);
  assert.doesNotMatch(result.out, /allows/);
  assert.equal(await answeredComment(box, runId), "");
});
