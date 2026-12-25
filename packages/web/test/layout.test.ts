// Intent: the task's "draws a workflow's step graph": loops and branches keep
// their shape, with every step placed apart from the others.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { branch, command, gate, loadDefinitions, loop, route, settle, stop, update, workflow, type Condition, type FlowNode, type Json, type StepRecord, type Workflow } from "@conveyor/kernel";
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

test("a settle draws fix, check, review in the order the router runs them, and a conflict goes to the fix", () => {
  const step = command("true", { timeout: "1m" });
  const graph = layout(workflow("w", {
    title: "W",
    steps: { update: update(), remerged: gate([{ name: "t", run: "true" }]), mend: step, rereview: step },
    flow: [settle({ update: "update", check: "remerged", fix: "mend", review: "rereview", until: { field: "rereview.blocking", op: "empty" }, max: 2 })],
  }));
  assert.deepEqual(graph.nodes.map((n) => [n.id, n.col, n.row]), [["update", 0, 0], ["remerged", 0, 1], ["mend", 1, 2], ["rereview", 1, 3]]);
  assert.deepEqual(graph.edges.map((e) => [e.from, e.to, e.type, e.label]), [
    ["update", "remerged", "next", undefined],
    ["update", "mend", "fail", "conflicts"],
    ["remerged", "mend", "fail", "fails"],
    ["mend", "remerged", "back", undefined],
    ["remerged", "rereview", "next", undefined],
    ["rereview", "mend", "back", "not yet"],
  ]);
});

// A small seeded generator, so that the walks are the same on every run.
function mulberry32(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Makes outputs for each step: each field a condition reads from it is left out or set to a value that makes the
 * condition hold or not, or picks a branch arm, so that fields read together (a loop's goal, then a branch) come up together.
 */
function outputs(flow: Workflow, random: () => number): Map<string, () => Json> {
  const fields: { field: string; values: Json[] }[] = [{ field: "", values: [] }];
  const condition = (c: Condition | undefined) => c && fields.push({ field: c.field, values: [c.value ?? null, ["x"]] });
  const scan = (nodes: FlowNode[]) => {
    for (const node of nodes) {
      if (typeof node !== "object") continue;
      if ("settle" in node) condition(node.settle.until);
      else if ("loop" in node) {
        condition(node.loop.until);
        condition(node.loop.giveUp);
        for (const ask of node.loop.asks ?? []) condition(ask.when);
      } else if ("branch" in node) {
        const keys = Object.keys(node.branch.cases).map((k): Json => { try { return JSON.parse(k) as Json; } catch { return k; } });
        fields.push({ field: node.branch.on, values: keys });
        for (const arm of [...Object.values(node.branch.cases), node.branch.else ?? []]) scan(arm);
      }
    }
  };
  scan(flow.flow);
  const pick = <T>(list: T[]): T => list[Math.floor(random() * list.length)]!;
  const out = new Map<string, () => Json>();
  for (const [step, def] of Object.entries(flow.steps)) {
    if (def.kind === "update") {
      out.set(step, () => pick<Json>([{ moved: false }, { moved: true, conflicts: [] }, { moved: true, conflicts: ["x"] }]));
      continue;
    }
    const mine = fields.filter(({ field }) => [step, def.revises].includes(field.split(".")[0]));
    out.set(step, () => {
      const output: { [key: string]: Json } = random() < 0.5 ? { choice: "approve" } : {};
      for (const { field, values } of mine) {
        if (random() < 0.3) continue;
        const path = field.split(".").slice(1);
        let at = output;
        for (const key of path.slice(0, -1)) at = (at[key] ??= {}) as { [key: string]: Json };
        at[path.at(-1)!] = pick(values);
      }
      return output;
    });
  }
  return out;
}

test("the run graph matches the router for every shipped workflow", async () => {
  const { definitions } = await loadDefinitions(fileURLToPath(new URL("../../..", import.meta.url)), { dirty: true });
  const workflows = Object.values(definitions.workflows);
  assert.ok(workflows.length >= 5);
  for (const flow of workflows) {
    const graph = layout(flow);
    const kinds = new Map(graph.nodes.map((n) => [n.id, n.kind]));
    const name = (id: string) => id.startsWith("stop:") ? `stop:${kinds.get(id)}` : id;
    const drawn = new Set(graph.edges.map((e) => `${name(e.from)} -> ${name(e.to)}`));
    // Steps whose failure is repaired or asked about fail often, so that every round and every ask comes up; others,
    // whose failure ends the run, rarely.
    const failing = new Set(graph.edges.filter((e) => e.label === "fails" || e.label === "asks").map((e) => e.from));
    const random = mulberry32(34);
    const output = outputs(flow, random);
    const taken = new Set<string>();
    for (let walk = 0; walk < 3000; walk++) {
      const history: StepRecord[] = [];
      for (;;) {
        const decision = route(flow, history);
        const last = history.at(-1)?.step;
        if (decision.type === "end") {
          if (last && decision.reason === "the workflow stops here") taken.add(`${last} -> stop:${decision.state}`);
          break;
        }
        if (last) taken.add(`${last} -> ${decision.step}`);
        const failed = random() < (failing.has(decision.step) ? 0.5 : 0.03);
        history.push({ step: decision.step, status: failed ? "failed" : "succeeded", output: output.get(decision.step)!() });
      }
    }
    assert.deepEqual([...drawn].sort(), [...taken].sort(), flow.id);
  }
});
