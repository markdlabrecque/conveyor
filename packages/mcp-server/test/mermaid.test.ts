// Intent: CNV-34, the MCP chart draws the moves the kernel works out: a settle's conflict goes to the fix, and a review
// that is not yet done goes back to it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { command, gate, settle, update, workflow } from "@conveyor/kernel";
import { mermaid } from "../src/mermaid.ts";

test("a settle's chart shows the conflict edge and the review going back to the fix", () => {
  const step = command("true", { timeout: "1m" });
  const chart = mermaid(workflow("w", {
    title: "W",
    steps: { update: update(), check: gate([{ name: "t", run: "true" }]), fix: step, review: step },
    flow: [settle({ update: "update", check: "check", fix: "fix", review: "review", until: { field: "review.blocking", op: "empty" }, max: 2 })],
  }));
  const edges = chart.split("\n").filter((line) => line.includes("->")).map((line) => line.trim());
  assert.deepEqual(edges, [
    "start --> s0",
    's0 -->|"merged cleanly"| s1',
    's0 -->|"conflicts"| s2',
    's1 -.->|"fails, at most 2 rounds"| s2',
    "s2 -.-> s1",
    's1 -.->|"after a fix"| s3',
    's3 -.->|"not yet"| s2',
    's0 -->|"nothing new"| end_delivered',
    "s1 --> end_delivered",
    "s3 --> end_delivered",
  ]);
});
