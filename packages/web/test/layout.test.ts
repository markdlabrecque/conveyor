// Intent: the task's "draws a workflow's step graph": loops and branches keep
// their shape, with every step placed apart from the others.
import assert from "node:assert/strict";
import { test } from "node:test";
import { branch, command, loop, stop, workflow } from "@conveyor/kernel";
import { layout } from "@conveyor/web";

test("a loop's repair sits beside its step and leads back; branch arms sit side by side", () => {
  const step = command("true", { timeout: "1m" });
  const graph = layout(workflow("w", {
    title: "W",
    steps: { verify: step, fix: step, ask: step, publish: step },
    flow: [loop("verify", { onFail: "fix", max: 2 }), "ask", branch("ask.choice", { yes: ["publish"], no: [stop("cancelled")] })],
  }));
  assert.deepEqual(graph.nodes.map((n) => [n.id, n.col, n.row]), [
    ["verify", 0, 0], ["fix", 1, 1], ["ask", 0, 2], ["publish", 0, 3], ["stop:1", 1, 3],
  ]);
  assert.deepEqual(graph.edges.map((e) => [e.from, e.to, e.type, e.label]), [
    ["verify", "fix", "fail", "fails"],
    ["fix", "verify", "back", undefined],
    ["verify", "ask", "next", undefined],
    ["ask", "publish", "next", "yes"],
    ["ask", "stop:1", "next", "no"],
  ]);
});
