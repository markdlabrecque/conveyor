// Intent: CNV-34, the kernel gives every move the router can make and the most visits per step, so that what draws a
// workflow or adds up its cost never walks the flow itself.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { branch, command, END, gate, loadDefinitions, mostVisits, moves, settle, START, stop, update, workflow } from "@conveyor/kernel";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const step = command("true", { timeout: "1m" });
const pairs = (found: ReturnType<typeof moves>) => found.moves.map((m) => [m.from, m.to, m.why, ...(m.back ? ["back"] : [])]);

test("a settle runs fix, check, review, and a conflict goes straight to the fix", () => {
  const found = moves(workflow("w", {
    title: "W",
    steps: { update: update(), check: gate([{ name: "t", run: "true" }]), fix: step, review: step, deliver: step },
    flow: [settle({ update: "update", check: "check", fix: "fix", review: "review", until: { field: "review.blocking", op: "empty" }, max: 2 }), "deliver"],
  }));
  assert.deepEqual(found.spots.map((s) => [s.id, s.aside]), [["update", false], ["check", false], ["fix", true], ["review", true], ["deliver", false]]);
  assert.deepEqual(pairs(found), [
    [START, "update", "next"],
    ["update", "check", "merged"],
    ["update", "fix", "conflicts"],
    ["check", "fix", "fails"],
    ["fix", "check", "next", "back"],
    ["check", "review", "afterFix"],
    ["review", "fix", "notYet"],
    ["update", "deliver", "nothingNew"],
    ["check", "deliver", "next"],
    ["review", "deliver", "next"],
    ["deliver", END, "next"],
  ]);
  assert.equal(found.moves.find((m) => m.why === "fails")?.max, 2);
});

test("an empty arm passes its exit straight through, marked with its arm, and a stop is a spot of its own", () => {
  const found = moves(workflow("w", {
    title: "W",
    steps: { ask: step, publish: step },
    flow: ["ask", branch("ask.choice", { yes: [], no: [stop("cancelled")] }, { else: [] }), "publish"],
  }));
  assert.deepEqual(found.spots.map((s) => [s.id, s.kind, s.arms]), [["ask", "command", []], ["stop:1", "cancelled", [{ branch: 0, arm: 1 }]], ["publish", "command", []]]);
  assert.deepEqual(found.moves.map((m) => [m.from, m.to, m.arm]), [
    [START, "ask", undefined],
    ["ask", "stop:1", { on: "ask.choice", value: "no" }],
    ["ask", "publish", { on: "ask.choice", value: "yes" }],
    ["ask", "publish", { on: "ask.choice" }],
    ["publish", END, undefined],
  ]);
});

test("the most visits of the shipped workflow: rounds, the largest arm, and a person asked up to 3 times per run of a gate", async () => {
  const { definitions } = await loadDefinitions(ROOT, { dirty: true });
  const visits = mostVisits(definitions.workflows["ticket-to-merge-request"]!);
  assert.deepEqual(Object.fromEntries(visits), {
    // A question still open after its answer is asked again, at most 2 more times.
    baseline: 1, plan: 1, clarify: 3, refine: 3, approve: 3, replan: 2, implement: 1,
    // verify runs 3 times, and after each up to 3 yeses each run it again.
    verify: 12, fix: 2, protect: 9,
    review: 2, rework: 1, recheck: 4, protectCheck: 3,
    update: 1, remerged: 3, mend: 2, rereview: 2, deliver: 1,
  });
});
