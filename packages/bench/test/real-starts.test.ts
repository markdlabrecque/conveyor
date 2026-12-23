// Intent: the captain's ask, "for each real-ticket bench case FOUN-197 adds, add a planner start and an implementer start to
// the one-role harness. The implementer's approved plan is the plan recorded in the live Conveyor journal for that ticket. The
// check is the case's hidden check; client code stays in the local bench data folder." The journal is a real SQLite file read
// the way the service's is, the repository a real git remote fetched into the data folder, and the engine, gates, forge and
// hidden check are real; only the model under test is played.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import type { AgentBackend, Json } from "@conveyor/kernel";
import { approvedPlan, loadCases, loadStarts, pinStarts, runRole, writeRealStarts } from "@conveyor/bench";
import { missed } from "../src/role/expects.ts";
import { commitAll, factoryWithTwoPrompts, git } from "./support.ts";

before(() => void delete process.env.NODE_TEST_CONTEXT);

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const RUN = "r-real-1";
const USAGE = { inputTokens: 100, outputTokens: 10, costUsd: 0.01, turns: 1 };

const PLAN = { summary: "Double the number.", steps: ["Multiply by two in double.js"], files: ["double.js", "test/double.test.js"], risks: [], needs_input: false };

/** A journal as the service writes one: a `steps` table of JSON rows keyed by run, step and visit. */
function journal(path: string, steps: { step: string; visit?: number; status?: string; startedAt?: number; output?: Json }[], run = RUN): string {
  const db = new DatabaseSync(path);
  db.exec("create table if not exists steps (run_id text, step_id text, visit integer, row text not null, primary key (run_id, step_id, visit))");
  for (const s of steps) {
    const row = { runId: run, step: s.step, visit: s.visit ?? 1, kind: "agent", status: s.status ?? "succeeded", startedAt: s.startedAt ?? 1, output: s.output ?? null };
    db.prepare("insert into steps values (?, ?, ?, ?)").run(run, s.step, row.visit, JSON.stringify(row));
  }
  db.close();
  return path;
}

const BOTH = ["real-double/planner", "real-double/implementer"];
const APPROVE: Json = { choice: "approve", comment: "" };
const APPROVED = [{ step: "plan", output: PLAN as Json, startedAt: 10 }, { step: "approve", startedAt: 20, output: APPROVE }];

function withRealCase() {
  let url = "";
  let pins!: { base: string; solution: string };
  const made = factoryWithTwoPrompts({
    change: (factory) => {
      url = join(factory, "..", "remote");
      mkdirSync(url, { recursive: true });
      git(url, "init", "--quiet", "--initial-branch=main");
      writeFileSync(join(url, "double.js"), "export const double = (n) => n;\n");
      const base = commitAll(url, "base");
      writeFileSync(join(url, "double.js"), "export const double = (n) => n * 2;\n");
      const solution = commitAll(url, "fix double");
      pins = { base, solution };
      const dir = join(factory, "factory/bench/real-double");
      mkdirSync(join(dir, "hidden"), { recursive: true });
      writeFileSync(join(dir, "hidden/check.mjs"), 'import { double } from "../double.js";\nif (double(21) !== 42) { console.error("double(21) is", double(21)); process.exit(1); }\n');
      writeFileSync(join(dir, "case.json"), JSON.stringify({
        id: "real-double", kind: "a real ticket", ticket: { id: "RL-1", title: "double does not double", body: "double(21) should be 42.", labels: [], priority: 2 },
        environment: "node-24", gates: [{ name: "test", run: "node --test" }], expect: { state: "delivered" }, answers: [{ step: "approve", choice: "approve" }],
        hidden: { run: "node .bench-hidden/check.mjs" }, reaches: ["planner", "implementer", "reviewer"], base,
        source: { url, run: RUN, solution, leaveOut: ["double.js"] },
      }, null, 2));
    },
  });
  return { made, url: () => url, pins: () => pins, startFile: (name: string) => join(made.factory, "factory/bench/real-double/starts", name, "start.json") };
}

/** The model under test, played: a planner that gives the recorded plan or one that misses the file, an implementer that makes the delivered change or only a note. */
function model(remote: string, solution: string, role: "planner" | "implementer", way: "right" | "wrong"): { backend: AgentBackend; calls: string[] } {
  const calls: string[] = [];
  const backend: AgentBackend = {
    async run({ agent, workspace }): ReturnType<AgentBackend["run"]> {
      calls.push(agent.name);
      assert.equal(agent.name, role);
      if (role === "planner") return { usage: USAGE, output: way === "right" ? PLAN : { ...PLAN, files: ["README.md"] } };
      if (way === "right") {
        git(workspace.dir, "fetch", "--quiet", remote, solution);
        git(workspace.dir, "checkout", "FETCH_HEAD", "--", ".");
      } else writeFileSync(join(workspace.dir, "NOTE.md"), "Doubling is on the list.\n");
      return { usage: USAGE, output: { summary: "Made the change.", tests_added: [], notes: [], made_up: [] } };
    },
  };
  return { backend, calls };
}

describe("the real starts are written from the journal's approved plan", () => {
  test("a planner start expects the files the hidden check is about; the implementer plays the recorded plan and runs the hidden check", async () => {
    const real = withRealCase();
    const db = journal(join(real.made.base, "journal.sqlite"), APPROVED);
    assert.deepEqual(await writeRealStarts({ factory: real.made.factory, journal: db, cases: ["real-double"] }), ["real-double/planner", "real-double/implementer"]);
    const planner = JSON.parse(readFileSync(real.startFile("planner"), "utf8"));
    assert.deepEqual(planner, { role: "planner", measured: { agent: "planner", visit: 1 }, played: [], check: { expects: { asks: false, files: ["double.js"] } } });
    const implementer = JSON.parse(readFileSync(real.startFile("implementer"), "utf8"));
    assert.deepEqual(implementer, {
      role: "implementer", measured: { agent: "implementer", visit: 1 }, played: [{ agent: "planner", visit: 1, output: PLAN }],
      check: { run: "node .bench-hidden/check.mjs", caseHidden: true },
    });
    const loaded = (await loadStarts(await loadCases(real.made.factory))).filter((s) => s.case.id === "real-double");
    assert.deepEqual(loaded.map((s) => s.id), ["real-double/implementer", "real-double/planner"]);
    assert.equal(existsSync(join(real.made.factory, "factory/bench/real-double/repo")), false, "the client's repository is never committed");
  });

  test("the newest plan of the run is the approved one, whether it came from plan, refine or replan", () => {
    const real = withRealCase();
    const later = { ...PLAN, summary: "Reworked after the answer." };
    const db = journal(join(real.made.base, "journal.sqlite"), [
      { step: "plan", output: PLAN as Json, startedAt: 10 }, { step: "refine", output: later as Json, startedAt: 30 }, { step: "approve", startedAt: 40, output: APPROVE },
      { step: "plan", visit: 2, status: "failed", output: { summary: "never finished" }, startedAt: 50 },
    ]);
    assert.deepEqual(approvedPlan(db, RUN), later);
  });

  test("a rejected plan is not an approved one: a replan after a rejection counts only once a later approve step says approve", async () => {
  const real = withRealCase();
  const replanned = { ...PLAN, summary: "Replanned after the rejection." };
  const rejected = [
    { step: "plan", output: PLAN as Json, startedAt: 10 }, { step: "approve", startedAt: 20, output: { choice: "reject", comment: "Add a test." } as Json },
    { step: "replan", output: replanned as Json, startedAt: 30 },
  ];
  const at = (name: string, steps: Parameters<typeof journal>[1]) => journal(join(real.made.base, `${name}.sqlite`), steps);
  await assert.rejects(writeRealStarts({ factory: real.made.factory, journal: at("rejected", rejected), cases: ["real-double"] }), /never had its plan approved/);
  assert.deepEqual(approvedPlan(at("approved-later", [...rejected, { step: "approve", visit: 2, startedAt: 40, output: APPROVE }]), RUN), replanned);
});

test("a run that was never approved, has no plan, is not in the journal, or whose plan asks a question is refused", async () => {
    const real = withRealCase();
    const at = (name: string, steps: Parameters<typeof journal>[1]) => journal(join(real.made.base, `${name}.sqlite`), steps);
    await assert.rejects(writeRealStarts({ factory: real.made.factory, journal: join(real.made.base, "none.sqlite"), cases: ["real-double"] }), /no journal at/);
    await assert.rejects(writeRealStarts({ factory: real.made.factory, journal: at("empty", []), cases: ["real-double"] }), /no steps for run r-real-1/);
    await assert.rejects(writeRealStarts({ factory: real.made.factory, journal: at("unapproved", [{ step: "plan", output: PLAN as Json }]), cases: ["real-double"] }), /never had its plan approved/);
    await assert.rejects(writeRealStarts({ factory: real.made.factory, journal: at("noplan", [{ step: "approve", output: APPROVE }]), cases: ["real-double"] }), /no finished plan/);
    const asking = { ...PLAN, needs_input: true, question: "Which?" };
    await assert.rejects(writeRealStarts({ factory: real.made.factory, journal: at("asks", [{ step: "plan", output: asking as Json }, { step: "approve", startedAt: 5, output: APPROVE }]), cases: ["real-double"] }), /asks a question/);
    await assert.rejects(writeRealStarts({ factory: real.made.factory, journal: at("other", APPROVED), cases: ["small-fix"] }), /no case with a source named small-fix/);
    assert.equal(existsSync(join(real.made.factory, "factory/bench/real-double/starts")), false, "a refused write leaves nothing");
  });

  test("a recorded plan that misses the files the hidden check is about is refused, since the planner start could not pass it", async () => {
    const real = withRealCase();
    const db = journal(join(real.made.base, "journal.sqlite"), [{ step: "plan", output: { ...PLAN, files: ["README.md"] } as Json, startedAt: 1 }, { step: "approve", startedAt: 2, output: APPROVE }]);
    await assert.rejects(writeRealStarts({ factory: real.made.factory, journal: db, cases: ["real-double"] }), /does not list double\.js/);
  });

  test("writing again changes nothing and keeps the pins; a changed plan is rewritten and loses its pin", async () => {
    const real = withRealCase();
    const db = journal(join(real.made.base, "journal.sqlite"), APPROVED);
    await writeRealStarts({ factory: real.made.factory, journal: db, cases: ["real-double"] });
    const path = real.startFile("implementer");
    writeFileSync(path, `${JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), input: "a".repeat(64) }, null, 2)}\n`);
    assert.deepEqual(await writeRealStarts({ factory: real.made.factory, journal: db, cases: ["real-double"] }), []);
    assert.equal(JSON.parse(readFileSync(path, "utf8")).input, "a".repeat(64));
    const edited = journal(join(real.made.base, "edited.sqlite"), [{ step: "plan", output: { ...PLAN, summary: "Double it, with a test." } as Json, startedAt: 10 }, { step: "approve", startedAt: 20, output: APPROVE }]);
    assert.deepEqual(await writeRealStarts({ factory: real.made.factory, journal: edited, cases: ["real-double"] }), ["real-double/implementer"]);
    assert.equal(JSON.parse(readFileSync(path, "utf8")).input, undefined);
  });
});

describe("the one-role harness scores the real starts through the engine", () => {
  test("pinned from the fetched repository, the implementer start passes the delivered change and fails a note, and the planner start passes the recorded plan and fails one that misses the file", async () => {
    const real = withRealCase();
    await writeRealStarts({ factory: real.made.factory, journal: journal(join(real.made.base, "journal.sqlite"), APPROVED), cases: ["real-double"] });
    const { made } = real;
    assert.deepEqual((await pinStarts({ factory: made.factory, data: made.data, definitions: made.a, starts: BOTH })).changed.sort(), ["real-double/implementer", "real-double/planner"]);
    assert.deepEqual((await pinStarts({ factory: made.factory, data: made.data, definitions: made.a, starts: BOTH })).changed, [], "a second pin changes nothing");
    for (const name of ["planner", "implementer"]) assert.match(JSON.parse(readFileSync(real.startFile(name), "utf8")).input, /^[0-9a-f]{64}$/);

    const run = async (role: "planner" | "implementer", way: "right" | "wrong") => {
      const played = model(real.url(), real.pins().solution, role, way);
      const result = await runRole({ factory: made.factory, data: join(made.data, `${role}-${way}`), definitions: made.a, role, starts: [`real-double/${role}`], trials: 1, agent: played.backend });
      assert.deepEqual(result.voided, []);
      assert.deepEqual(played.calls, [role], "only the measured call reaches the model");
      assert.equal(result.trials[0]!.state, "cancelled", "the run ends right after the measured step");
      return result.trials[0]!;
    };
    const right = await run("implementer", "right");
    assert.equal(right.passed, true, `${right.why}\n${right.check?.output}`);
    const wrong = await run("implementer", "wrong");
    assert.equal(wrong.passed, false);
    assert.match(wrong.check!.output, /double\(21\) is 21/);
    assert.equal((await run("planner", "right")).passed, true);
    const missing = await run("planner", "wrong");
    assert.equal(missing.passed, false);
    assert.match(missing.why, /does not list double\.js/);
    assert.ok(existsSync(join(made.data, "implementer-right", "sources")), "the repository is fetched into the data folder");
  });

  test("the implementer's played plan reaches its input: a plan edited after the pin voids the trial before the model is called", async () => {
    const real = withRealCase();
    await writeRealStarts({ factory: real.made.factory, journal: journal(join(real.made.base, "journal.sqlite"), APPROVED), cases: ["real-double"] });
    const { made } = real;
    await pinStarts({ factory: made.factory, data: made.data, definitions: made.a, starts: BOTH });
    const path = real.startFile("implementer");
    const start = JSON.parse(readFileSync(path, "utf8"));
    start.played[0].output.steps = ["Do something else"];
    writeFileSync(path, `${JSON.stringify(start, null, 2)}\n`);
    const played = model(real.url(), real.pins().solution, "implementer", "right");
    const result = await runRole({ factory: made.factory, data: join(made.data, "drift"), definitions: made.a, role: "implementer", starts: ["real-double/implementer"], trials: 1, agent: played.backend });
    assert.equal(result.trials.length, 0);
    assert.match(result.voided[0]!.void, /no longer hashes to the pin/);
    assert.deepEqual(played.calls, []);
  });
});

const real = (await loadCases(ROOT)).filter((c) => c.source);
const starts = await loadStarts(real);

describe("the six committed real starts", () => {

  test("each real case has a pinned planner and a pinned implementer start, and holds no repository", () => {
    assert.equal(real.length, 6);
    for (const c of real) {
      const own = starts.filter((s) => s.case.id === c.id);
      assert.deepEqual(own.map((s) => s.name).sort(), ["implementer", "planner"], c.id);
      for (const s of own) assert.match(s.input ?? "", /^[0-9a-f]{64}$/, `${s.id} is not pinned`);
      assert.deepEqual(readdirSync(c.dir).sort(), ["case.json", "hidden", "starts"], c.id);
      for (const s of own) assert.deepEqual(readdirSync(s.dir), ["start.json"], `${s.id} holds more than its description`);
    }
  });

  test("the implementer's check is the case's hidden check, and its played plan is one the planner start passes", () => {
    for (const c of real) {
      const planner = starts.find((s) => s.id === `${c.id}/planner`)!;
      const implementer = starts.find((s) => s.id === `${c.id}/implementer`)!;
      assert.deepEqual(implementer.check, { run: c.hidden!.run, caseHidden: true }, c.id);
      assert.deepEqual(planner.check.expects, { asks: false, files: c.source!.leaveOut }, c.id);
      assert.equal(implementer.played.length, 1);
      assert.deepEqual([implementer.played[0]!.agent, implementer.played[0]!.visit], ["planner", 1]);
      assert.deepEqual(missed(implementer.played[0]!.output, planner.check.expects!), [], c.id);
    }
  });
});
