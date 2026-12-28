// Intent: the kernel's done-when list - two projects run two different
// workflows, one built with extend; a run from an exported graph matches a run
// from its TypeScript file; replaying a recorded run executes no step and
// reports the first differing step after a workflow edit - and the plan's rules
// for the runner: labels pick workflows, a loop is bounded, a human step waits,
// a run loads factory/ from a commit.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  addLinks, Engine, LINKS_RUN, loadDefinitions, replay, SqliteJournal, type AgentBackend, type Json, type Ticket,
} from "@conveyor/kernel";
import { commitAll, git, runsIn, sandbox, SLUG_BROKEN, SLUG_FIXED, write, type Sandbox } from "./support.ts";

async function journal<T>(box: Sandbox, read: (store: SqliteJournal) => Promise<T>): Promise<T> {
  const store = new SqliteJournal(join(box.data, "journal.sqlite"));
  try {
    return await read(store);
  } finally {
    await store.close();
  }
}

const trace = (box: Sandbox, runId: string) => journal(box, async (store) => (await store.events(runId))
  .filter((e) => e.type === "step.finished")
  .map((e) => ({ step: e.step, status: e.payload.status, output: e.payload.output })));

function start(box: Sandbox, project: string, ticket: string, ...more: string[]) {
  const result = box.cli(["run", "--project", project, "--ticket", ticket, ...more]);
  const [run] = runsIn(result.out);
  assert.ok(run, result.err + result.out);
  return { ...run, code: result.code };
}

const fixSlug = `cat > slug.js <<'EOF'\n${SLUG_FIXED}EOF`;

test("two projects run two different workflows, one built with extend", async () => {
  const box = sandbox();
  box.scripts(fixSlug);
  const greeter = start(box, "greeter", box.ticket("GR-1"));
  assert.equal(greeter.state, "delivered");
  assert.deepEqual((await trace(box, greeter.id)).map((r) => r.step), ["setup", "baseline", "implement", "verify"]);

  box.scripts("printf '\\n[Travel](travel.md)\\n' >> index.md");
  const handbook = start(box, "handbook", box.ticket("HB-7"));
  assert.equal(handbook.state, "waiting");
  const listed = box.cli(["gate", "list"]).out;
  assert.match(listed, /protect {2}\[approve\|reject\] {2}Publish the change for Trim spaces from slugs\?/);
  const answered = box.cli(["gate", "answer", handbook.id, "protect", "--choice", "approve"]);
  assert.match(answered.out, /docs-change {2}delivered/);
  const steps = (await trace(box, handbook.id)).map((r) => r.step);
  assert.deepEqual(steps, ["setup", "implement", "verify", "protect", "publish"]);

  // Each step that changed the tree left a ref to start the next one from.
  const workspace = join(box.data, "runs", greeter.id, "workspace");
  assert.equal(git(workspace, "show", "refs/conveyor/steps/3:slug.js"), SLUG_FIXED.trim());
  assert.notEqual(git(workspace, "rev-parse", "refs/conveyor/steps/3"), git(workspace, "rev-parse", "refs/conveyor/steps/2"));
});

test("a ticket label picks the project's other workflow, and a rejected gate cancels", async () => {
  const box = sandbox();
  const run = start(box, "greeter", box.ticket("GR-2", { labels: ["documentation"] }));
  assert.equal(run.state, "waiting");
  const answered = box.cli(["gate", "answer", run.id, "protect", "--choice", "reject", "--comment", "wrong page"]);
  assert.match(answered.out, /docs-change {2}cancelled/);
  assert.equal((await trace(box, run.id)).at(-1)!.step, "protect");
});

test("a failing gate is repaired within the loop, and ends as needs_person when the rounds run out", async () => {
  const box = sandbox();
  box.scripts(`cat > slug.js <<'EOF'\n${SLUG_BROKEN}EOF`, fixSlug);
  const repaired = start(box, "greeter", box.ticket("GR-3"));
  assert.equal(repaired.state, "delivered");
  assert.deepEqual((await trace(box, repaired.id)).map((r) => `${r.step}:${r.status}`),
    ["setup:succeeded", "baseline:succeeded", "implement:succeeded", "verify:failed", "repair:succeeded", "verify:succeeded"]);

  box.scripts(`cat > slug.js <<'EOF'\n${SLUG_BROKEN}EOF`);
  const stuck = start(box, "greeter", box.ticket("GR-4"));
  assert.equal(stuck.state, "needs_person");
  assert.equal(stuck.code, 1);
  const records = await trace(box, stuck.id);
  assert.deepEqual(records.map((r) => r.step), ["setup", "baseline", "implement", "verify", "repair", "verify", "repair", "verify"]);
  assert.deepEqual((records.at(-1)!.output as { failures: string[] }).failures, ["test"]);
});

test("a gate that already failed on the base commit is not charged to the run", async () => {
  const box = sandbox();
  write(join(box.base, "greeter"), { "slug.js": SLUG_BROKEN });
  commitAll(join(box.base, "greeter"), "fix: a change that broke the build before the ticket");
  const run = start(box, "greeter", box.ticket("GR-5"));
  assert.equal(run.state, "delivered");
  const verify = (await trace(box, run.id)).at(-1)!.output as { passed: boolean; preexisting: string[] };
  assert.deepEqual([verify.passed, verify.preexisting], [true, ["test"]]);
});

test("a run from an exported graph matches a run from its TypeScript file", async () => {
  const box = sandbox();
  box.scripts(fixSlug);
  const exported = box.cli(["export", "fix-and-test"]);
  const graph = join(box.base, "graph.json");
  writeFileSync(graph, exported.out);
  const fromFile = start(box, "greeter", box.ticket("GR-6"));
  const fromGraph = start(box, "greeter", box.ticket("GR-6"), "--graph", graph);
  assert.deepEqual([fromFile.state, fromGraph.state], ["delivered", "delivered"]);
  const inputs = (runId: string) => journal(box, async (store) => (await store.events(runId))
    .filter((e) => e.type === "step.started").map((e) => e.payload.inputHash));
  assert.deepEqual(await inputs(fromGraph.id), await inputs(fromFile.id));
  const results = async (runId: string) => (await trace(box, runId)).map((r) => [r.step, r.status, (r.output as any).passed ?? (r.output as any).exitCode]);
  assert.deepEqual(await results(fromGraph.id), await results(fromFile.id));
});

test("replay executes no step and reports the first differing step after a workflow edit", async () => {
  const box = sandbox();
  const marks = join(box.data, "executed");
  box.scripts(`echo implement >> ${marks}`);
  const run = start(box, "greeter", box.ticket("GR-8"));
  const same = box.cli(["replay", run.id]);
  assert.deepEqual([same.code, same.out.trim()], [0, `${run.id}: the same, 4 step executions, none executed`]);

  const path = join(box.factory, "factory/workflows/fix-and-test.ts");
  const source = readFileSync(path, "utf8");
  writeFileSync(path, source.replace('command("sh ../../../change.sh", { timeout: "1m" })', 'command("sh ../../../change.sh", { timeout: "3m" })'));
  const edited = commitAll(box.factory, "chore: give implement longer");
  const changed = box.cli(["replay", run.id, "--definitions", edited]);
  assert.equal(changed.code, 1);
  assert.match(changed.out, /differs at execution 3: step "implement" would be given a different input \(definition\)/);

  writeFileSync(path, source.replace('"setup", "baseline", "implement"', '"setup", "implement", "baseline"'));
  const reordered = commitAll(box.factory, "chore: reorder");
  assert.match(box.cli(["replay", run.id, "--definitions", reordered]).out, /execution 2: the workflow now runs "implement" where "baseline" ran/);

  writeFileSync(path, source.replace('max: 2 })]', 'max: 2 }), "note"]').replace("steps: {", 'steps: {\n    note: command("true", { timeout: "1m" }),'));
  const longer = commitAll(box.factory, "chore: add a step");
  assert.match(box.cli(["replay", run.id, "--definitions", longer]).out, /goes on to "note" after the recorded end/);
  assert.equal(readFileSync(marks, "utf8"), "implement\n");
});

test("a replay that differs from the run's own definitions says the version that recorded it is needed", () => {
  const box = sandbox();
  box.scripts("true");
  const run = start(box, "greeter", box.ticket("GR-11"));
  const commit = git(box.factory, "rev-parse", "HEAD");
  // As another version of Conveyor would have recorded it: one part of the input that this version does not give.
  const db = new DatabaseSync(join(box.data, "journal.sqlite"));
  db.exec("DROP TRIGGER events_no_update");
  db.prepare(`UPDATE events SET payload = json_set(payload, '$.input.older', 1, '$.inputHash', 'older')
    WHERE run_id = ? AND type = 'step.started' AND step_id = 'implement'`).run(run.id);
  db.close();
  const own = box.cli(["replay", run.id]);
  assert.equal(own.code, 1);
  assert.match(own.out, /differs at execution 3: step "implement" would be given a different input \(older\)/);
  assert.match(own.out, new RegExp(`needs the version that recorded it \\(its definitions are from commit ${commit}\\)`));
  assert.doesNotMatch(box.cli(["replay", run.id, "--definitions", commit]).out, /version that recorded it/, "definitions that were named may be what differs");
});

test("a run loads factory/ from a commit; uncommitted files need --dirty and mark the run unpinned", async () => {
  const box = sandbox();
  write(box.factory, {
    "factory/projects/greeter.ts": readFileSync(join(box.factory, "factory/projects/greeter.ts"), "utf8").replace('run: "env -u NODE_TEST_CONTEXT node --test"', 'run: "false"'),
  });
  const pinned = start(box, "greeter", box.ticket("GR-9"));
  const dirty = start(box, "greeter", box.ticket("GR-10"), "--dirty");
  const head = git(box.factory, "rev-parse", "HEAD");
  const manifests = await journal(box, async (store) => Promise.all([pinned.id, dirty.id].map(async (id) => (await store.events(id))[0]!)));
  assert.deepEqual(manifests.map((e) => e.type), ["run.manifest", "run.manifest"]);
  assert.deepEqual(manifests.map((e) => [e.payload.manifest.definitions.commit, e.payload.manifest.definitions.pinned]), [[head, true], [null, false]]);
  assert.equal(manifests[0]!.payload.manifest.baseCommit, git(join(box.base, "greeter"), "rev-parse", "HEAD"));
  // The uncommitted gate "false" failed already at baseline in the dirty run only.
  assert.deepEqual(((await trace(box, pinned.id))[1]!.output as any).failures, []);
  assert.deepEqual(((await trace(box, dirty.id))[1]!.output as any).failures, ["test"]);
});

test("the journal refuses edits, and its tables rebuild from the events alone", async () => {
  const box = sandbox();
  start(box, "greeter", box.ticket("GR-11"));
  await journal(box, async (store) => {
    const before = [await store.runs(), await store.steps(), await store.gates()];
    await store.rebuild();
    assert.deepEqual([await store.runs(), await store.steps(), await store.gates()], before);
  });
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(box.data, "journal.sqlite"));
  assert.throws(() => db.exec("UPDATE events SET payload = '{}'"), /append-only/);
  assert.throws(() => db.exec("DELETE FROM events"), /append-only/);
  db.close();
});

// Intent: CNV-110 - a tracked run offers its planning step the other tickets on their way and links those it names.
const WAIT_PLAN = `import { agent, WaitFor, workflow } from "@conveyor/kernel";
import { implementer, planner } from "../agents/agents.ts";

const Plan = {
  type: "object", required: ["summary", "files", "wait_for"],
  properties: { summary: { type: "string" }, files: { type: "array", items: { type: "string" } }, wait_for: WaitFor },
};
const Change = { type: "object", required: ["summary"], properties: { summary: { type: "string" } } };

export default workflow("wait-plan", {
  title: "Wait plan",
  steps: { plan: agent(planner, { out: Plan }), implement: agent(implementer, { in: ["plan"], out: Change }) },
  flow: ["plan", "implement"],
});
`;

/** GRT-1 and GRT-3 queued, then GRT-2 driven on wait-plan; the played planner makes GRT-3 wait for GRT-2 and names `wait`. */
async function planned(tracked: boolean, wait: { ticket: string; why: string }[]) {
  const box = sandbox();
  const greeter = join(box.factory, "factory/projects/greeter.ts");
  write(box.factory, {
    "factory/projects/greeter.ts": readFileSync(greeter, "utf8").replace("labels:", `tracker: { kind: "github", repository: "o/greeter" },\n  labels:`),
    "factory/workflows/wait-plan.ts": WAIT_PLAN,
  });
  commitAll(box.factory, "feat: a plan that can say what it waits for");
  const store = new SqliteJournal(join(box.data, "journal.sqlite"));
  const loaded = await loadDefinitions(box.factory);
  const inputs: { [agent: string]: { [k: string]: Json } } = {};
  let calls = 0;
  const usage = { inputTokens: 1, outputTokens: 1, costUsd: 0, turns: 1 };
  const agent: AgentBackend = {
    run: async ({ agent: def, input }) => {
      calls++;
      inputs[def.name] = input;
      if (def.name !== "planner") return { output: { summary: "Trimmed" } as Json, usage, transcript: "" };
      await addLinks(store, loaded.definitions, "GRT-3", ["GRT-2"], "cli");
      return { output: { summary: "Trim the slug", files: ["slug.js"], wait_for: wait } as Json, usage, transcript: "" };
    },
  };
  const warnings: string[] = [];
  const engine = new Engine({ store, dataDir: box.data, backends: { agent }, warn: (m) => warnings.push(m) });
  const ticket = (id: string) => ({ id, title: `Ticket ${id}`, body: "", comments: [], labels: [], priority: 3 }) as Ticket;
  for (const id of ["GRT-1", "GRT-3"]) await engine.createRun({ loaded, root: box.factory, project: "greeter", ticket: ticket(id) });
  const runId = await engine.createRun({
    loaded, root: box.factory, project: "greeter", workflow: "wait-plan", ticket: ticket("GRT-2"), ...(tracked && { tracked: true as const }),
  });
  const state = await engine.drive(runId);
  const events = await store.events(runId);
  const planners = (await store.events(LINKS_RUN)).filter((e) => e.type === "link.added" && e.payload.via === "planner");
  return { store, engine, runId, state, events, planners, inputs, warnings, calls: () => calls };
}

test("a tracked run links the offered tickets its plan waits for and stops before the next step", async () => {
  const run = await planned(true, [
    { ticket: "GRT-1", why: "needs the trimmed slug" }, { ticket: "GRT-9", why: "not offered" }, { ticket: "GRT-3", why: "a cycle" },
  ]);
  try {
    assert.deepEqual((run.inputs.planner!.inFlight as { ticket: string }[]).map((i) => i.ticket).sort(), ["GRT-1", "GRT-3"]);
    assert.deepEqual(run.planners.map((e) => e.payload), [{
      blocked: { project: "greeter", ticket: "GRT-2" }, blocker: { project: "greeter", ticket: "GRT-1" }, via: "planner", why: "needs the trimmed slug",
    }]);
    assert.equal(run.warnings.filter((w) => /GRT-3.*would make a cycle/.test(w)).length, 1);
    assert.ok(!run.warnings.some((w) => w.includes("GRT-9")));
    assert.equal(run.state, "cancelled");
    assert.deepEqual(run.events.find((e) => e.type === "run.cancel_requested")?.payload, { relink: ["GRT-1"] });
    assert.ok(!run.events.some((e) => e.type === "step.started" && e.step === "implement"));
    assert.equal(run.inputs.implementer, undefined);
    assert.equal(run.events[0]!.payload.manifest.tracked, true);
    const calls = run.calls();
    assert.equal((await replay(run.engine, run.runId)).difference, null);
    assert.equal(run.calls(), calls);
  } finally {
    await run.store.close();
  }
});

test("an untracked run offers no tickets and links none", async () => {
  const run = await planned(false, [{ ticket: "GRT-1", why: "needs the trimmed slug" }]);
  try {
    assert.ok(!("inFlight" in run.inputs.planner!));
    assert.deepEqual(run.planners, []);
    assert.ok(!("tracked" in run.events[0]!.payload.manifest));
    assert.equal(run.state, "delivered");
    assert.ok(run.events.some((e) => e.type === "step.started" && e.step === "implement"));
    assert.equal((await replay(run.engine, run.runId)).difference, null);
  } finally {
    await run.store.close();
  }
});
