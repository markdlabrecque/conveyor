// Intent: CNV-30 - one rule for which protected files approving a plan allows (`approvalAllows`), and one for an
// answer that loses a race (`answerWaiting`), used by every route that answers a waiting gate. A table of cases, with no
// stand-in tracker: the engine, git and the journal are real, and the planner is played.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import {
  answerWaiting, approvalAllows, Engine, loadDefinitions, SqliteJournal, type AgentBackend, type Json, type Project, type Ticket,
} from "@conveyor/kernel";
import { commitAll, sandbox, write } from "./support.ts";

const FLOW = `import { agent, branch, human, loop, workflow } from "@conveyor/kernel";
import { planner } from "../agents/agents.ts";

const Plan = {
  type: "object", required: ["summary", "files", "needs_input"],
  properties: { summary: { type: "string" }, files: { type: "array", items: { type: "string" } }, needs_input: { type: "boolean" }, question: { type: "string" } },
};

export default workflow("answer-plan", {
  title: "Answer plan",
  steps: {
    plan: agent(planner, { out: Plan }),
    clarify: human("{{plan.question}}", { choices: ["answer"], timeout: "7d" }),
    approve: human("Approve {{plan.summary}}?", { timeout: "7d" }),
    replan: agent(planner, { in: ["plan", "approve"], out: Plan, revises: "plan" }),
  },
  flow: [
    "plan",
    branch("plan.needs_input", { true: ["clarify"], false: [] }),
    loop("approve", { onFail: "replan", max: 2, until: { field: "approve.choice", op: "eq", value: "approve" } }),
  ],
});
`;

const USAGE = { inputTokens: 10, outputTokens: 10, costUsd: 0.001, turns: 1 };

const box = sandbox();
write(box.factory, { "factory/workflows/answer-plan.ts": FLOW });
commitAll(box.factory, "feat: a workflow whose plan waits");
const plans: { files: string[]; question?: string }[] = [];
const agent: AgentBackend = {
  async run(): ReturnType<AgentBackend["run"]> {
    const said = plans.shift() ?? { files: ["slug.js"] };
    const output: { [k: string]: Json } = { summary: "Trim the title", files: said.files, needs_input: !!said.question };
    if (said.question) output.question = said.question;
    return { output, usage: USAGE, transcript: "" };
  },
};
const engine = new Engine({ store: new SqliteJournal(join(box.data, "journal.sqlite")), dataDir: box.data, backends: { agent } });
const loaded = await loadDefinitions(box.factory);
const greeter = loaded.definitions.projects.greeter!;

/** A run waiting at its first gate, with a plan that lists these files. */
async function waiting(files: string[], question?: string) {
  plans.push({ files, ...(question && { question }) });
  const runId = await engine.createRun({
    loaded, root: box.factory, project: "greeter", workflow: "answer-plan",
    ticket: { id: "AN-1", title: "Trim spaces from slugs", body: "", comments: [], labels: [], priority: 3 } as Ticket,
  });
  assert.equal(await engine.drive(runId), "waiting");
  return runId;
}

const answeredComment = async (runId: string) => (await engine.store.events(runId)).findLast((e) => e.type === "gate.answered")?.payload.comment;

type Row = {
  name: string; files: string[]; protectedOk?: Project["protectedOk"] | "no project"; step: "approve" | "clarify"; choice: string; words: string;
  expectAllowed: string[]; expectComment: string;
};
const CI = ".gitlab-ci.yml";
const ROWS: Row[] = [
  { name: "approve, protected file listed, protectedOk unset", files: ["slug.js", CI], step: "approve", choice: "approve", words: "", expectAllowed: [CI], expectComment: `allow: ${CI}` },
  { name: "approve, protected file listed, thumbs-up", files: [CI], protectedOk: "thumbs-up", step: "approve", choice: "approve", words: "", expectAllowed: [CI], expectComment: `allow: ${CI}` },
  { name: "approve, protected file listed, typed", files: [CI], protectedOk: "typed", step: "approve", choice: "approve", words: "", expectAllowed: [], expectComment: "" },
  { name: "approve, typed, the person's own allow line counts", files: [CI], protectedOk: "typed", step: "approve", choice: "approve", words: `allow: ${CI}`, expectAllowed: [], expectComment: `allow: ${CI}` },
  { name: "approve, the project is no longer defined", files: [CI], protectedOk: "no project", step: "approve", choice: "approve", words: "", expectAllowed: [], expectComment: "" },
  { name: "approve, no protected file listed", files: ["slug.js"], step: "approve", choice: "approve", words: "Fine.", expectAllowed: [], expectComment: "Fine." },
  { name: "approve, a typed allow line is kept beside the added one", files: [CI], step: "approve", choice: "approve", words: "allow: other.txt", expectAllowed: [CI], expectComment: `allow: other.txt\nallow: ${CI}` },
  { name: "reject, protected file listed", files: [CI], step: "approve", choice: "reject", words: "Leave CI alone.", expectAllowed: [], expectComment: "Leave CI alone." },
  { name: "another gate, protected file listed", files: [CI], step: "clarify", choice: "answer", words: "Trim both ends.", expectAllowed: [], expectComment: "Trim both ends." },
];

for (const row of ROWS) {
  test(`answering a waiting gate: ${row.name}`, async () => {
    const runId = await waiting(row.files, row.step === "clarify" ? "Both ends?" : undefined);
    const project = row.protectedOk === "no project" ? undefined : { ...greeter, ...(row.protectedOk && { protectedOk: row.protectedOk }) };
    assert.deepEqual(approvalAllows(project, row.step, row.choice, await engine.store.events(runId)), row.expectAllowed);
    const result = await answerWaiting(engine, { runId, step: row.step, choice: row.choice, words: row.words, project });
    assert.deepEqual(result, { outcome: "applied", allowed: row.expectAllowed });
    assert.equal(await answeredComment(runId), row.expectComment);
  });
}

test("approving any step but the plan's, or with another choice, allows nothing", async () => {
  const runId = await waiting([CI]);
  const events = await engine.store.events(runId);
  assert.deepEqual(approvalAllows(greeter, "clarify", "approve", events), []);
  assert.deepEqual(approvalAllows(greeter, "approve", "reject", events), []);
  assert.deepEqual(approvalAllows(greeter, "approve", "approve", events), [CI]);
});

test("an answer that finds the gate already answered is taken, with the engine's error", async () => {
  const runId = await waiting([CI]);
  await engine.answerGate(runId, "approve", "reject", "First.");
  const result = await answerWaiting(engine, { runId, step: "approve", visit: 1, choice: "approve", words: "", project: greeter });
  assert.equal(result.outcome, "taken");
  assert.match((result as { error: Error }).error.message, /is not waiting at "approve"/);
  assert.equal(await answeredComment(runId), "First.");
});

test("an error while the gate is still open is thrown, and the gate still waits", async () => {
  const runId = await waiting([CI]);
  await assert.rejects(answerWaiting(engine, { runId, step: "approve", visit: 1, choice: "maybe", words: "", project: greeter }), /"maybe" is not one of: approve, reject/);
  assert.equal((await engine.store.gates(runId)).at(-1)?.choice, null);
  assert.equal((await engine.store.events(runId)).some((e) => e.type === "gate.answered"), false);
});
