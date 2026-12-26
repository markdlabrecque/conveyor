// Intent: CNV-66 - a human step with `auto: "unprotected"` is answered by the engine itself (`via: "auto"`) at its first
// visit when the newest plan lists no protected files, and the run goes on without waiting. A plan that lists one, and a
// re-plan after a rejection, wait as before. A question waits for its answer; a plan made again with no question goes on by
// itself; one that still has a question asks again, at most 2 more times, and then the run needs a person. Only
// "unprotected" is accepted, in TypeScript and YAML alike, and the shipped careful and browser workflows never go on by
// themselves. The engine, git and the journal are real; the model is played.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  Engine, human, loadDefinitions, replay, SqliteJournal, stats, validate, type AgentBackend, type Json, type Ticket, type Workflow,
} from "@conveyor/kernel";
import { commitAll, sandbox, write } from "./support.ts";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));

const FLOW = `import { agent, branch, human, loop, workflow } from "@conveyor/kernel";
import { implementer, planner } from "../agents/agents.ts";

const Plan = {
  type: "object", required: ["summary", "files", "needs_input"],
  properties: { summary: { type: "string" }, files: { type: "array", items: { type: "string" } }, needs_input: { type: "boolean" }, question: { type: "string" } },
};
const Change = { type: "object", required: ["summary"], properties: { summary: { type: "string" } } };

export default workflow("auto-plan", {
  title: "Auto plan",
  steps: {
    plan: agent(planner, { out: Plan }),
    clarify: human("{{plan.question}}", { choices: ["answer"], timeout: "7d" }),
    refine: agent(planner, { in: ["plan", "clarify"], out: Plan, revises: "plan" }),
    approve: human("Approve {{plan.summary}}? Protected files this plan lists: {{protected.files}}", { timeout: "7d", auto: "unprotected" }),
    replan: agent(planner, { in: ["plan", "approve"], out: Plan, revises: "plan" }),
    implement: agent(implementer, { in: ["plan"], out: Change }),
  },
  flow: [
    "plan",
    branch("plan.needs_input", {
      true: ["clarify", loop("refine", { onFail: "clarify", max: 2, until: { field: "refine.needs_input", op: "eq", value: false } })],
      false: [],
    }),
    loop("approve", { onFail: "replan", max: 2, until: { field: "approve.choice", op: "eq", value: "approve" } }),
    "implement",
  ],
});
`;

const USAGE = { inputTokens: 10, outputTokens: 10, costUsd: 0.001, turns: 1 };
/** A plan as the planner says it, call by call: the files it lists, and the question it still has. */
type Said = { files?: string[]; question?: string };

async function start(plans: Said[]) {
  const box = sandbox();
  write(box.factory, { "factory/workflows/auto-plan.ts": FLOW });
  commitAll(box.factory, "feat: a workflow whose plan may go on by itself");
  const calls: string[] = [];
  const agent: AgentBackend = {
    async run({ agent, workspace }): ReturnType<AgentBackend["run"]> {
      calls.push(agent.name);
      if (agent.name === "implementer") {
        writeFileSync(join(workspace.dir, "CHANGES.md"), "Titles are trimmed.\n");
        return { output: { summary: "Trimmed." }, usage: USAGE, transcript: "" };
      }
      const said = plans.shift() ?? {};
      const output: { [k: string]: Json } = { summary: "Trim the title", files: said.files ?? ["slug.js"], needs_input: !!said.question };
      if (said.question) output.question = said.question;
      return { output, usage: USAGE, transcript: "" };
    },
  };
  const engine = new Engine({ store: new SqliteJournal(join(box.data, "journal.sqlite")), dataDir: box.data, backends: { agent } });
  const runId = await engine.createRun({
    loaded: await loadDefinitions(box.factory), root: box.factory, project: "greeter", workflow: "auto-plan",
    ticket: { id: "AU-1", title: "Trim spaces from slugs", body: "", comments: [], labels: [], priority: 3 } as Ticket,
  });
  const state = await engine.drive(runId);
  const events = () => engine.store.events(runId);
  const answer = async (step: string, choice: string, comment = "") => {
    await engine.answerGate(runId, step, choice, comment);
    return engine.drive(runId);
  };
  const steps = async () => (await events()).filter((e) => e.type === "step.finished" && e.payload.final).map((e) => e.step);
  return { engine, runId, state, events, answer, steps, calls };
}

test("a plan with no protected files and no question goes on to implement without waiting, answered via auto", async () => {
  const run = await start([{}]);
  assert.equal(run.state, "delivered");
  assert.deepEqual(await run.steps(), ["plan", "approve", "implement"]);
  const events = await run.events();
  const gate = events.filter((e) => e.step === "approve" && e.type.startsWith("gate.")).map((e) => [e.type, e.payload.choice, e.payload.comment, e.payload.via]);
  assert.deepEqual(gate, [["gate.opened", undefined, undefined, undefined], ["gate.answered", "approve", "", "auto"]]);
  assert.equal(events.some((e) => e.type === "run.waiting"), false);
  const rows = (await stats(run.engine.store, ["approval"])).runs;
  assert.deepEqual(rows.map((r) => r.group.approval), ["auto"]);
  const calls = run.calls.length;
  assert.equal((await replay(run.engine, run.runId)).difference, null);
  assert.equal(run.calls.length, calls, "replay called the model");
});

test("a plan that lists a protected file waits at approve, and a person's yes goes on", async () => {
  const run = await start([{ files: ["slug.js", ".gitlab-ci.yml"] }]);
  assert.equal(run.state, "waiting");
  const [gate] = await run.engine.store.gates(run.runId);
  assert.equal(gate!.step, "approve");
  assert.match(gate!.question, /Protected files this plan lists: \.gitlab-ci\.yml/);
  assert.equal(await run.answer("approve", "approve", "allow: .gitlab-ci.yml"), "delivered");
  assert.deepEqual((await stats(run.engine.store, ["approval"])).runs.map((r) => r.group.approval), ["person"]);
});

test("after a rejection, the plan made again waits for a person even with no protected file", async () => {
  const run = await start([{ files: [".gitlab-ci.yml"] }, {}]);
  assert.equal(run.state, "waiting");
  assert.equal(await run.answer("approve", "reject", "Leave CI alone."), "waiting");
  const gates = await run.engine.store.gates(run.runId);
  assert.deepEqual(gates.map((g) => [g.step, g.visit, g.choice]), [["approve", 1, "reject"], ["approve", 2, null]]);
  assert.equal(await run.answer("approve", "approve"), "delivered");
});

test("a question waits; a plan made again with no question goes on by itself", async () => {
  const run = await start([{ question: "Which file?" }, {}]);
  assert.equal(run.state, "waiting");
  assert.equal((await run.engine.store.gates(run.runId))[0]!.step, "clarify");
  assert.equal(await run.answer("clarify", "answer", "slug.js"), "delivered");
  assert.deepEqual(await run.steps(), ["plan", "clarify", "refine", "approve", "implement"]);
  assert.equal((await run.events()).find((e) => e.type === "gate.answered" && e.step === "approve")!.payload.via, "auto");
});

test("a question still open after its answer is asked again, at most 2 more times, then the run needs a person", async () => {
  const run = await start([{ question: "Which file?" }, { question: "Which file, really?" }, { question: "Still?" }, { question: "And now?" }]);
  assert.equal(run.state, "waiting");
  assert.equal(await run.answer("clarify", "answer", "slug.js"), "waiting");
  assert.equal(await run.answer("clarify", "answer", "slug.js, as I said"), "waiting");
  const asked = (await run.engine.store.gates(run.runId)).map((g) => [g.step, g.visit, g.question]);
  assert.deepEqual(asked, [["clarify", 1, "Which file?"], ["clarify", 2, "Which file, really?"], ["clarify", 3, "Still?"]]);
  assert.equal(await run.answer("clarify", "answer", "slug.js, the only file"), "needs_person");
  assert.deepEqual(await run.steps(), ["plan", "clarify", "refine", "clarify", "refine", "clarify", "refine"]);
  assert.equal(run.calls.includes("implementer"), false);
});

test("only auto: unprotected is accepted, on a step that can be approved, in TypeScript and in YAML", async () => {
  const box = sandbox();
  write(box.factory, {
    "factory/workflows/auto-wrong.yaml": `id: auto-wrong
title: Auto wrong
steps:
  protect: { kind: human, question: Go?, timeout: 1d, auto: always }
  protectCheck: { kind: human, question: Noted?, choices: [answer], timeout: 1d, auto: unprotected }
flow: [protect, protectCheck]
`,
  });
  commitAll(box.factory, "feat: a workflow that goes on by itself the wrong way");
  const errors = validate((await loadDefinitions(box.factory)).definitions);
  assert.ok(errors.includes('workflow "auto-wrong": step "protect" has an auto value other than "unprotected"'), errors.join("\n"));
  assert.ok(errors.includes('workflow "auto-wrong": step "protectCheck" can go on by itself only when it can be approved'), errors.join("\n"));
  assert.equal((human("Go?", { timeout: "1d", auto: "unprotected" }) as { auto?: string }).auto, "unprotected");
});

test("the shipped careful-development and browser workflows never approve by themselves", async () => {
  const { definitions } = await loadDefinitions(ROOT, { dirty: true });
  const auto = (flow: Workflow) => Object.values(flow.steps).filter((s) => (s as { auto?: string }).auto !== undefined).length;
  assert.equal(auto(definitions.workflows["careful-development"]!), 0);
  assert.equal(auto(definitions.workflows["ticket-to-merge-request-browser"]!), 0);
  assert.equal(auto(definitions.workflows["ticket-to-merge-request"]!), 1);
});
