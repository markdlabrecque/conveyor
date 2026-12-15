// Intent: the standard workflow's done-when - a ticket file against the sample
// repository becomes a branch in the bare repository with passing gates and the
// merge request text; a ticket whose tests cannot pass ends as needs_person after
// 2 rounds with the failures attached; a failure already on the base commit is
// not charged to the run; replaying calls no model - and the plan's answer on
// human gates, that a person approves the plan first. The factory, the gates, git
// and the forge are the real ones; only the model is played, in the run's own
// directory. Containers have their journey beside this file.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";
import { Engine, loadDefinitions, replay, SqliteJournal, type Ticket } from "@foundry/kernel";
import { LocalForge, TicketDeliverer } from "@foundry/trackers";
import { BROKEN, box, commitAll, FIXED, git, playedModel, ticket, write, type Play } from "./support.ts";

// The gates' own `node --test` must fail like one, also while Foundry's tests run
// it. Removed once this file reports to the runner, which reads it on the way in.
before(() => void delete process.env.NODE_TEST_CONTEXT);

async function start(play: Play, options: { box?: ReturnType<typeof box>; ticket?: Ticket } = {}) {
  const made = options.box ?? box();
  const model = playedModel(play);
  const engine = new Engine({
    store: new SqliteJournal(join(made.data, "journal.sqlite")),
    dataDir: made.data,
    backends: { agent: model.backend, deliver: new TicketDeliverer((p) => new LocalForge(join(made.factory, p.tracker!.path as string))) },
  });
  const loaded = await loadDefinitions(made.factory);
  const runId = await engine.createRun({
    loaded, root: made.factory, project: "sample", ticket: options.ticket ?? ticket("slug-spaces"),
  });
  const state = await engine.drive(runId);
  const events = () => engine.store.events(runId);
  const approve = async (choice = "approve") => {
    await engine.answerGate(runId, "approve", choice);
    return engine.drive(runId);
  };
  return { box: made, engine, runId, state, approve, events, calls: model.calls };
}

const BRANCH = "foundry/sa-1-slugs-keep-extra-spaces-as-dashes";
const finished = async (run: Awaited<ReturnType<typeof start>>) =>
  (await run.events()).filter((e) => e.type === "step.finished" && e.payload.final);

test("a ticket waits for its plan to be approved, then becomes a branch and a merge request", async () => {
  const run = await start({});
  assert.equal(run.state, "waiting");
  assert.deepEqual(run.calls.map((c) => c.agent), ["planner"], "nothing is implemented before the approval");
  const [gate] = await run.engine.store.gates(run.runId);
  assert.match(gate!.question, /Approve the plan for SA-1[\s\S]*Trim the title and join words with one dash\./);

  assert.equal(await run.approve(), "delivered");
  const forge = run.box.forge;
  assert.equal(git(forge, "show", `${BRANCH}:src/slug.js`), FIXED.trim());
  assert.equal(git(forge, "rev-list", "--count", `main..${BRANCH}`), "1");
  assert.equal(git(forge, "log", "-1", "--format=%an|%s", BRANCH), "Foundry|Slugs keep extra spaces as dashes");

  const text = readFileSync(join(forge, "change-requests", `${BRANCH.replace("/", "--")}.md`), "utf8");
  const [summary, forAgents] = text.split("<details><summary>For agents</summary>");
  assert.match(summary!, /# Slugs keep extra spaces as dashes\n\nSlugs no longer keep extra spaces\.\n\n- Ticket: SA-1\n- Gates passed: test, style\n/);
  for (const part of [`Run: ${run.runId}`, "Trim the title and join words", "- Change slug()", "| verify | test | 0 |", "| baseline | style | 0 |", "- Reads well.", "</details>"]) {
    assert.ok(forAgents!.includes(part), `the collapsed part has no "${part}"`);
  }
  // The reviewer is given the diff from the base commit, and nothing of the plan or the implementer's words.
  const review = run.calls.find((c) => c.agent === "reviewer")!;
  assert.match(review.input.inputs.diff, /\+ {2}return title\.toLowerCase\(\)\.trim\(\)/);
  assert.deepEqual(Object.keys(review.input.inputs), ["diff"]);

  const events = await run.events();
  const order = events.flatMap((e) => (e.type === "stage.finished" ? [e.payload.stage] : e.type === "step.finished" ? [e.step] : []));
  assert.deepEqual(order, [
    "snapshot", "provision", "setup", "baseline", "plan", "teardown",
    "provision", "setup", "approve", "implement", "verify", "review", "deliver", "teardown",
  ]);

  const calls = run.calls.length;
  assert.deepEqual((await replay(run.engine, run.runId)).difference, null);
  assert.equal(run.calls.length, calls, "replay called the model");
});

test("a ticket whose tests cannot pass needs a person after two fix rounds, with the failures attached", async () => {
  const run = await start({ writes: [BROKEN] }, { ticket: ticket("impossible") });
  assert.equal(await run.approve(), "needs_person");
  assert.deepEqual(run.calls.map((c) => c.agent), ["planner", "implementer", "fixer", "fixer"]);
  assert.match((await run.engine.store.run(run.runId))!.reason!, /"verify" still fails after 2 rounds/);
  const end = (await run.events()).findLast((e) => e.type === "run.finished")!;
  assert.equal(end.payload.stopped.step, "verify");
  assert.deepEqual(end.payload.stopped.output.failures, ["test"]);
  assert.match(end.payload.stopped.output.results[0].output, /Release Notes/);
  // The fixer is told which check failed and how.
  assert.match(JSON.stringify(run.calls[2]!.input.inputs.verify), /"failures":\["test"\]/);
  assert.equal(git(run.box.forge, "branch", "--list", "foundry/*"), "", "nothing was delivered");
  assert.deepEqual((await replay(run.engine, run.runId)).difference, null);
  assert.equal(run.calls.length, 4, "replay called the model");
});

test("a gate that already fails on the base commit is not charged to the run", async () => {
  const made = box();
  write(made.repo, { "src/old.js": "export const old = 1;   \n" });
  commitAll(made.repo, "chore: add a file with trailing spaces");
  const run = await start({}, { box: made });
  assert.equal(await run.approve(), "delivered");
  assert.deepEqual(run.calls.map((c) => c.agent), ["planner", "implementer", "reviewer"], "no fix round was spent");
  const verify = (await finished(run)).find((e) => e.step === "verify")!;
  assert.deepEqual([verify.payload.output.passed, verify.payload.output.preexisting], [true, ["style"]]);
  const text = readFileSync(join(made.forge, "change-requests", `${BRANCH.replace("/", "--")}.md`), "utf8");
  assert.match(text, /- Gates passed: test\n- Already failing before this change: style\n/);
});

test("a blocking review finding gets one fix round, and the gates run again", async () => {
  const run = await start({ blocking: [["src/slug.js: tabs are not handled"]] });
  assert.equal(await run.approve(), "delivered");
  assert.deepEqual(run.calls.map((c) => c.agent), ["planner", "implementer", "reviewer", "fixer", "reviewer"]);
  assert.deepEqual(run.calls[3]!.input.inputs.review, { blocking: ["src/slug.js: tabs are not handled"], notes: ["Reads well."] });
  assert.deepEqual((await finished(run)).map((e) => e.step).slice(-4), ["rework", "recheck", "review", "deliver"]);
});

test("a finding that stays after its fix round needs a person", async () => {
  const run = await start({ blocking: [["src/slug.js: wrong"], ["src/slug.js: still wrong"]] });
  assert.equal(await run.approve(), "needs_person");
  const end = (await run.events()).findLast((e) => e.type === "run.finished")!;
  assert.deepEqual(end.payload.stopped.output.blocking, ["src/slug.js: still wrong"]);
});

test("a plan's question waits for an answer and goes on; the first answer wins", async () => {
  const run = await start({ needsInput: "Dash or underscore?" });
  assert.equal(run.state, "waiting");
  const [gate] = await run.engine.store.gates(run.runId);
  assert.deepEqual([gate!.step, gate!.choices], ["clarify", ["answer"]]);
  assert.match(gate!.question, /Dash or underscore\?/);
  await run.engine.answerGate(run.runId, "clarify", "answer", "Dash.");
  await assert.rejects(run.engine.answerGate(run.runId, "clarify", "answer", "Underscore."), /is not waiting at "clarify"/);
  assert.equal(await run.engine.drive(run.runId), "waiting", "the answered plan still waits for approval");
  assert.match(run.calls.at(-1)!.input.inputs.clarify.comment, /^Dash\.$/);
  assert.equal(await run.approve(), "delivered");
  assert.deepEqual(run.calls.map((c) => c.agent), ["planner", "refiner", "implementer", "reviewer"]);
  // Later steps read the plan the answer led to.
  assert.match(run.calls[2]!.input.inputs.plan.summary, /given: Dash\./);
});

test("a rejected plan is made again from the reason, twice at most, then needs a person", async () => {
  const run = await start({});
  await run.engine.answerGate(run.runId, "approve", "reject", "Also cover tabs.");
  assert.equal(await run.engine.drive(run.runId), "waiting");
  assert.match(run.calls.at(-1)!.input.inputs.approve.comment, /^Also cover tabs\.$/);
  const gates = await run.engine.store.gates(run.runId);
  assert.match(gates.at(-1)!.question, /given: Also cover tabs\./, "the second gate shows the new plan");
  assert.equal(await run.approve(), "delivered");
  assert.match(run.calls.find((c) => c.agent === "implementer")!.input.inputs.plan.summary, /given: Also cover tabs\./);
  const calls = run.calls.length;
  assert.deepEqual((await replay(run.engine, run.runId)).difference, null);
  assert.equal(run.calls.length, calls, "replay called the model");

  const stubborn = await start({});
  await stubborn.engine.answerGate(stubborn.runId, "approve", "reject", "No.");
  await stubborn.engine.drive(stubborn.runId);
  await stubborn.engine.answerGate(stubborn.runId, "approve", "reject", "Still no.");
  await stubborn.engine.drive(stubborn.runId);
  assert.equal(await stubborn.approve("reject"), "needs_person");
  assert.deepEqual(stubborn.calls.map((c) => c.agent), ["planner", "replanner", "replanner"]);
  assert.match((await stubborn.engine.store.run(stubborn.runId))!.reason!, /"approve" still fails after 2 rounds/);
  assert.deepEqual((await replay(stubborn.engine, stubborn.runId)).difference, null);
});

test("a plan nobody answers in time ends as needs_person, not as another plan", async () => {
  const run = await start({});
  const gate = (await run.engine.store.gates(run.runId))[0]!;
  // Past the gate's expiry, as the engine reads it.
  const now = Date.now;
  Date.now = () => gate.expiresAt + 1;
  try {
    assert.equal(await run.engine.drive(run.runId), "needs_person");
  } finally {
    Date.now = now;
  }
  assert.deepEqual(run.calls.map((c) => c.agent), ["planner"]);
});

test("a branch another run delivered is left as it is, and a repository that is no forge is refused first", async () => {
  const made = box();
  const first = await start({}, { box: made });
  await first.approve();
  const head = git(made.forge, "rev-parse", BRANCH);
  const second = await start({}, { box: made });
  assert.equal(await second.approve(), "failed");
  assert.match((await finished(second)).at(-1)!.payload.error, /already has a change request from another run/);
  assert.equal(git(made.forge, "rev-parse", BRANCH), head);

  write(made.factory, { "factory/projects/sample.ts": readFileSync(join(made.factory, "factory/projects/sample.ts"), "utf8").replace("forge.git", "nowhere.git") });
  commitAll(made.factory, "chore: point at no forge");
  await assert.rejects(start({}, { box: made }), /nowhere\.git is not a bare git repository/);
  assert.equal(existsSync(join(made.factory, ".foundry/example/nowhere.git")), false);
});
