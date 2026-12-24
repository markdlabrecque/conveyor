// Intent: the captain's "I want this system to be observable and measurable" and
// the plan's measures, grouped by workflow, step, project, model and definitions
// commit, with two commits set side by side. Every number below is worked out
// from the runs' own paths and the stand-in model's stated usage.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";
import { compare, stats, type SqliteJournal } from "@conveyor/kernel";
import { library } from "./stand-ins.ts";
import { commitAll, sandbox, steppingClock, write } from "./support.ts";

let box: ReturnType<typeof sandbox>;
let store: SqliteJournal;
let first: string;
let second: string;

const close = (actual: number | null | undefined, expected: number) =>
  assert.ok(actual != null && Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`);

before(async () => {
  box = sandbox();
  const project = join(box.factory, "factory/projects/greeter.ts");
  write(box.factory, { "factory/projects/greeter.ts": readFileSync(project, "utf8").replace('workflow: "fix-and-test"', 'workflow: "agent-change"') });
  first = commitAll(box.factory, "feat: use agents for greeter");
  const run = library(box, { now: steppingClock() });
  store = run.store;
  for (const [id, labels] of [["GR-1", []], ["GR-2", ["breaks", "blocked"]], ["GR-3", ["stays-broken"]]] as const) {
    await run.engine.drive(await run.create("greeter", { id, labels: [...labels] }));
  }
  const docs = await run.create("handbook", { id: "HB-1" });
  await run.engine.drive(docs);
  await run.engine.answerGate(docs, "approve", "approve");
  await run.engine.drive(docs);

  write(box.factory, { "factory/agents/planner.md": "Plan the smallest change the ticket asks for.\n" });
  second = commitAll(box.factory, "feat: ask for smaller plans");
  await run.engine.drive(await run.create("greeter", { id: "GR-4" }));
});

const of = <T extends { group: { [k: string]: string } }>(rows: T[], want: { [k: string]: string }): T => {
  const row = rows.find((r) => Object.entries(want).every(([k, v]) => r.group[k] === v));
  assert.ok(row, `no row for ${JSON.stringify(want)}`);
  return row;
};

test("run measures: delivery, first-try verify, review blocks, fix rounds, cost, tokens", async () => {
  const { runs } = await stats(store, ["workflow", "commit"]);
  const m = of(runs, { workflow: "agent-change", commit: first }).measures;
  assert.deepEqual([m.runs, m.delivered, m.needsPerson, m.failed, m.cancelled], [3, 2, 1, 0, 0]);
  close(m.deliveryRate, 2 / 3);
  close(m.verifyFirstTryRate, 1 / 3);
  // Three reviews ran and one of them named a finding.
  close(m.reviewBlockRate, 1 / 3);
  // GR-2 took one verify round and one review round, GR-3 two verify rounds.
  close(m.fixRounds, (0 + 2 + 2) / 3);
  close(m.costUsd, (0.08 + 0.2 + 0.16) / 3);
  close(m.inputTokens, (3800 + 8600 + 7000) / 3);
});

test("step measures, by step and by model", async () => {
  const byStep = (await stats(store, ["commit", "step"], { workflow: "agent-change" })).steps;
  const plan = of(byStep, { commit: first, step: "plan" }).measures;
  assert.deepEqual([plan.executions, plan.succeeded, plan.attempts], [3, 3, 3]);
  // The clock moves one second per event: a step's start and finish are neighbours.
  assert.equal(plan.durationMs, 1000);
  assert.deepEqual([plan.costUsd, plan.inputTokens, plan.outputTokens, plan.turns], [0.01, 1000, 100, 3]);
  const verify = of(byStep, { commit: first, step: "verify" }).measures;
  assert.deepEqual([verify.executions, verify.failed], [6, 4]);

  const byModel = (await stats(store, ["model"], { project: "greeter" })).steps;
  assert.equal(of(byModel, { model: "claude-fable-5-2", step: "plan" }).measures.executions, 4);
  assert.equal(of(byModel, { model: "claude-sonnet-5-5", step: "review" }).measures.executions, 4);
});

test("the wait at a human gate is measured, and the filters narrow the runs", async () => {
  const { runs, steps } = await stats(store, ["project", "step"], { project: "handbook" });
  // Opened, the run noted that it waits, its workspace was torn down (two events), then answered.
  assert.equal(of(runs, { project: "handbook" }).measures.gateWaitMs, 4000);
  assert.equal(of(steps, { project: "handbook", step: "approve" }).measures.gateWaitMs, 4000);
  assert.deepEqual((await stats(store, ["workflow"], { since: Date.parse("2027-01-01") })).runs, []);
});

test("two definitions commits sit side by side, in the library and the command line", async () => {
  const result = await compare(store, first.slice(0, 10), second.slice(0, 10));
  const row = of(result.runs, { workflow: "agent-change" });
  close(row.a!.deliveryRate, 2 / 3);
  close(row.b!.deliveryRate, 1);
  const out = box.cli(["stats", "--compare", first, second]).out;
  assert.match(out, /deliveryRate +67% +100%/);
  assert.match(box.cli(["stats", "--by", "workflow,commit"]).out, new RegExp(`workflow=agent-change commit=${second.slice(0, 12)}`));
});
