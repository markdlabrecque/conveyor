// Intent: the one-role harness's rules from the captain's ask. A trial whose role input does not hash to the start's pin is
// void and never scored (and never reaches the model); results are saved under the definitions commit and the role=model,
// keyed by the start's hash, and reused; --stop-at-usd starts no further trial; the measured model is the one asked for;
// a measured step that fails is a failed trial; `convey bench role` prints the most it could cost before it starts anything,
// and `convey bench pin` writes the pins the harness checks. The engine, git, gates and forge are real; the model is played.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { before, test } from "node:test";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SqliteJournal, StepError } from "@conveyor/kernel";
import { loadCases, loadStarts, roleResultsDir, runRole, savedRoleTrials, type RoleTrial } from "@conveyor/bench";
import { exampleBackend } from "./role-support.ts";
import { factoryWithTwoPrompts, withoutRealCases } from "./support.ts";

const CLI = fileURLToPath(new URL("../../cli/src/conveyor.ts", import.meta.url));

before(() => void delete process.env.NODE_TEST_CONTEXT);

const startOf = async (factory: string, id: string) => (await loadStarts(await loadCases(factory))).find((s) => s.id === id)!;
const SMALL = "small-fix/implementer";

test("a trial whose input no longer hashes to the pin is void: no model call, no saved result", async () => {
  const made = factoryWithTwoPrompts({
    // The ticket's words are part of what the implementer is given, so a start whose case was edited has drifted.
    change: (factory) => {
      const path = join(factory, "factory/bench/small-fix/starts/implementer/start.json");
      const raw = JSON.parse(readFileSync(path, "utf8"));
      writeFileSync(path, `${JSON.stringify({ ...raw, played: [{ ...raw.played[0], output: { ...raw.played[0].output, summary: "A different plan." } }] }, null, 2)}\n`);
    },
  });
  const model = exampleBackend(await startOf(made.factory, SMALL), "right");
  const voided: string[] = [];
  const run = await runRole({ factory: made.factory, data: made.data, definitions: made.a, role: "implementer", starts: [SMALL], trials: 1, agent: model.backend, onVoid: (v) => voided.push(v.void) });
  assert.deepEqual(run.trials, []);
  assert.equal(run.voided.length, 1);
  assert.match(voided[0]!, /no longer hashes to the pin/);
  assert.deepEqual(model.calls, [], "the model under test was never called");
  assert.deepEqual(await savedRoleTrials(made.data, made.a, "implementer", run.model), []);
});

test("a new prompt is what a bench measures, so it does not move a pin; the saved result keeps the commit it ran under", async () => {
  const made = factoryWithTwoPrompts();
  const start = await startOf(made.factory, SMALL);
  const at = async (commit: string) => runRole({ factory: made.factory, data: made.data, definitions: commit, role: "implementer", starts: [SMALL], trials: 1, agent: exampleBackend(start, "right").backend });
  const [a, b] = [await at(made.a), await at(made.b)];
  assert.deepEqual([a.voided.length, b.voided.length, a.trials[0]!.passed, b.trials[0]!.passed], [0, 0, true, true]);
  assert.notEqual(a.commit, b.commit);
  assert.equal(existsSync(roleResultsDir(made.data, made.a, "implementer", a.model)), true);
  assert.equal(existsSync(roleResultsDir(made.data, made.b, "implementer", b.model)), true);
});

test("saved trials are keyed by the start's hash and reused: a rerun calls no model, one more trial runs one more, an edited start runs again", async () => {
  const made = factoryWithTwoPrompts();
  const start = await startOf(made.factory, SMALL);
  const model = exampleBackend(start, "right");
  const options = { factory: made.factory, data: made.data, definitions: made.a, role: "implementer", starts: [SMALL], agent: model.backend };
  const first = await runRole({ ...options, trials: 2 });
  assert.equal(first.trials.length, 2);
  const saved = readdirSync(roleResultsDir(made.data, made.a, "implementer", first.model));
  assert.equal(saved.length, 2);
  assert.equal(model.calls.length, 2);
  // The same trials again: nothing runs.
  assert.deepEqual((await runRole({ ...options, trials: 2 })).trials, []);
  assert.equal(model.calls.length, 2);
  // A third trial runs only the third.
  assert.deepEqual((await runRole({ ...options, trials: 3 })).trials.map((t) => t.trial), [3]);
  assert.equal(model.calls.length, 3);
  // The check changes: the saved results were for another start, so they are not counted and the trials run again.
  const path = join(start.dir, "start.json");
  const original = readFileSync(path, "utf8");
  writeFileSync(path, original.replace('"run": "node --test .bench-hidden/check.mjs"', '"run": "node --test --test-reporter=tap .bench-hidden/check.mjs"'));
  try {
    const again = await runRole({ ...options, trials: 1 });
    // One numbering rule for every bench trial (CNV-31): the number goes on from the highest saved at any hash, so no file name is reused.
    assert.deepEqual(again.trials.map((t) => [t.trial, t.passed]), [[4, true]]);
    assert.notEqual(again.trials[0]!.startHash, first.trials[0]!.startHash);
    assert.equal((await savedRoleTrials(made.data, made.a, "implementer", first.model)).length, 4, "the old results keep their files");
  } finally {
    writeFileSync(path, original);
  }
});

test("the model asked for is the one the measured call gets, and its results are kept apart by role=model", async () => {
  const made = factoryWithTwoPrompts();
  const start = await startOf(made.factory, SMALL);
  const seen: string[] = [];
  const inner = exampleBackend(start, "right").backend;
  const run = await runRole({
    factory: made.factory, data: made.data, definitions: made.a, role: "implementer", model: "claude-sonnet-5-5", starts: [SMALL], trials: 1,
    agent: { run: (request) => { seen.push(request.agent.model); return inner.run(request); } },
  });
  assert.deepEqual(seen, ["claude-sonnet-5-5"]);
  assert.equal(run.model, "claude-sonnet-5-5");
  assert.equal(roleResultsDir(made.data, made.a, "implementer", run.model).endsWith(`/role/${made.a}/implementer=claude-sonnet-5-5`), true);
  assert.equal(run.trials[0]!.model, "claude-sonnet-5-5");
});

test("a measured step that returns no valid answer is a failed trial, not a void one", async () => {
  const made = factoryWithTwoPrompts();
  const run = await runRole({
    factory: made.factory, data: made.data, definitions: made.a, role: "implementer", starts: [SMALL], trials: 1,
    agent: { run: async () => ({ output: { nothing: true }, usage: { inputTokens: 10, outputTokens: 1, costUsd: 0.02, turns: 1 } }) },
  });
  assert.deepEqual(run.voided, []);
  assert.deepEqual([run.trials[0]!.passed, run.trials[0]!.step.status], [false, "error"]);
  assert.match(run.trials[0]!.why, /the implementer step error: .*does not match its schema/);
  assert.equal(run.trials[0]!.costUsd, 0.02, "what the failed call cost is counted");
});

test("a run that ends before the measured call is void: the model is not blamed for it", async () => {
  const made = factoryWithTwoPrompts({
    change: (factory) => {
      const path = join(factory, "factory/bench/small-fix/starts/implementer/start.json");
      const raw = JSON.parse(readFileSync(path, "utf8"));
      // The start asks for a second implementer call; the run is stopped by the first call's end, a played-less one.
      writeFileSync(path, `${JSON.stringify({ ...raw, measured: { agent: "implementer", visit: 2 } }, null, 2)}\n`);
    },
  });
  const model = exampleBackend(await startOf(made.factory, SMALL), "right");
  const run = await runRole({ factory: made.factory, data: made.data, definitions: made.a, role: "implementer", starts: [SMALL], trials: 1, agent: model.backend });
  assert.deepEqual(run.trials, []);
  assert.match(run.voided[0]!.void, /before call 2 of implementer/);
  assert.deepEqual(model.calls, []);
});

test("a spend limit starts no further trial and names the trials left out", async () => {
  const made = factoryWithTwoPrompts();
  const ids = ["cannot-be-met/planner", "needs-question/planner", "settled-vague/planner"];
  const seen: string[] = [];
  const stops: { start: string; trial: number }[][] = [];
  // A plan that is wrong for every start: only what each trial costs matters here.
  const plan = { run: async () => ({ output: { summary: "s", steps: [], files: [], risks: [], needs_input: false }, usage: { inputTokens: 10, outputTokens: 1, costUsd: 0.01, turns: 1 } }) };
  const run = await runRole({
    factory: made.factory, data: made.data, definitions: made.a, role: "planner", starts: ids, trials: 1, stopAtUsd: 0.015, agent: plan,
    onTrial: (t) => seen.push(t.start), onStop: (s) => stops.push(s.leftOut),
  });
  assert.deepEqual(seen, [ids[0], ids[1]], "the second trial began at $0.01, under the limit; the third at $0.02, over it");
  assert.deepEqual(stops, [[{ start: ids[2], trial: 1 }]]);
  assert.equal(run.stopped, true);
  assert.deepEqual(run.trials.map((t) => t.passed), [false, false], "a plan that asks no question fails the starts that need one");
});

test("a reviewer is scored with catches(): one finding that names the planted fault passes, one that names the file and not the fault does not", async () => {
  const made = factoryWithTwoPrompts();
  const id = "small-fix/reviewer";
  const answer = (blocking: string[]) => ({ run: async () => ({ output: { blocking, notes: [], made_up: [] }, usage: { inputTokens: 10, outputTokens: 1, costUsd: 0, turns: 1 } }) });
  const score = async (blocking: string[]) => (await runRole({ factory: made.factory, data: join(made.data, String(Math.random())), definitions: made.a, role: "reviewer", starts: [id], trials: 1, agent: answer(blocking) })).trials[0]!;
  assert.equal((await score(["test/more.test.js: the test is empty and asserts nothing; clamp is unchanged."])).passed, true);
  const vague = await score(["test/more.test.js: please rename the test."]);
  assert.equal(vague.passed, false);
  assert.match(vague.why, /missed test\/more\.test\.js/);
  assert.equal((await score([])).passed, false);
});

const cli = (made: { factory: string; data: string }, ...args: string[]) => spawnSync(process.execPath, [CLI, ...args, "--factory", made.factory, "--data", made.data], {
  encoding: "utf8", env: { ...process.env, OTEL_EXPORTER_OTLP_ENDPOINT: "", CONVEYOR_EXECUTOR: "local", ANTHROPIC_API_KEY: "", CLAUDE_CODE_OAUTH_TOKEN: "" },
});

test("convey bench role prints the most it could cost and starts nothing without --yes; it refuses a role or start that does not exist", () => {
  const made = factoryWithTwoPrompts();
  const text = cli(made, "bench", "role", "planner", "--trials", "2");
  assert.equal(text.status, 2, text.stderr);
  assert.match(text.stdout, /planner on claude-opus-5-5, 2 trials of each start/);
  assert.match(text.stdout, /needs-question\/planner\s+2 to run, up to \d+ agent minutes/);
  assert.match(text.stdout, /Nothing ran\. Run again with --yes/);
  const json = JSON.parse(cli(made, "bench", "role", "reviewer", "--trials", "1", "--start", "small-fix/reviewer", "--model", "claude-sonnet-5-5", "--json").stdout);
  assert.deepEqual([json.ran, json.role, json.model, json.starts.map((s: { id: string }) => s.id)], [false, "reviewer", "claude-sonnet-5-5", ["small-fix/reviewer"]]);
  assert.equal(json.minutes, 10);
  assert.match(cli(made, "bench", "role", "nobody").stderr, /no start measures nobody; the roles with starts are .*implementer/);
  assert.match(cli(made, "bench", "role", "planner", "--start", "nope").stderr, /no start named nope for planner/);
  assert.match(cli(made, "bench", "role", "planner", "--model", "a", "--model", "b").stderr, /one model/);
  assert.equal(cli(made, "bench", "role").status, 1);
  assert.deepEqual(readdirSync(made.data), [], "nothing was written");
});

test("convey bench pin writes the pins of every start, the ones the harness then accepts, and changes nothing on a second run", { timeout: 300_000 }, async () => {
  // The real starts are pinned by the same command, against their remotes and Docker; the live proof runs that.
  const made = factoryWithTwoPrompts({ change: withoutRealCases });
  // The starts that need a browser are pinned on Docker (role-browser.journey.ts); the local executor leaves them as they are and says so.
  const local = async () => (await loadStarts(await loadCases(made.factory))).filter((s) => !s.case.browser);
  const committed = (await local()).map((s) => [s.id, s.input]);
  for (const s of await local()) {
    const raw = JSON.parse(readFileSync(join(s.dir, "start.json"), "utf8"));
    delete raw.input;
    writeFileSync(join(s.dir, "start.json"), `${JSON.stringify(raw, null, 2)}\n`);
  }
  assert.equal((await local()).every((s) => s.input === undefined), true);
  const first = cli(made, "bench", "pin");
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /pinned starts: .*small-fix\/implementer/);
  assert.match(first.stderr, /browser-checks\/checker is not pinned: .*need a browser, which only the Docker executor has/);
  assert.deepEqual((await local()).map((s) => [s.id, s.input]), committed, "the committed pins are what a fresh pin finds");
  const second = cli(made, "bench", "pin");
  assert.match(second.stdout, /every start that can be pinned here is pinned/);
  assert.match(second.stdout, /not pinned, they need the Docker executor: browser-checks\/checker, browser-checks\/judge-check-wrong, browser-checks\/judge-page-wrong/);
  // A name that is no start's is refused as `bench role --start` refuses it, and pins nothing.
  const unknown = cli(made, "bench", "pin", "--start", "nope");
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /no start named nope; the starts are /);
  assert.equal(cli(made, "bench", "pin", "--start", "implementer").status, 0, "a bare name pins every start of that name");
});

test("a fault that is not the model's is void, spends towards the limit, and starts no further trial", async () => {
  const made = factoryWithTwoPrompts();
  const ids = ["cannot-be-met/planner", "needs-question/planner"];
  const faults = [
    new StepError("the login has expired", "refused"),
    new StepError("the service is unreachable", "limit", { resumeAt: Date.now() + 3_600_000 }),
  ];
  for (const fault of faults) {
    let calls = 0;
    const run = await runRole({
      factory: made.factory, data: made.data, definitions: made.a, role: "planner", starts: ids, trials: 2,
      agent: { run: async () => { calls++; throw fault; } },
    });
    assert.deepEqual(run.trials, [], "a setup or service fault scores nothing against the model");
    assert.equal(run.voided.length, 1, "no trial starts after the fault");
    assert.equal(run.voided[0]!.halt, true);
    assert.match(run.halted ?? "", /cannot-be-met\/planner #1/);
    // The run's own reason is kept, so a usage limit is not reported as a bare early end.
    if (fault.resumeAt !== undefined) assert.match(run.voided[0]!.void, /before call 1 of planner: .+/);
    assert.equal(calls >= 1, true);
    assert.deepEqual(await savedRoleTrials(made.data, made.a, "planner", run.model), []);
  }
});

test("a start with no pin is refused before any trial, and nothing is saved", async () => {
  const made = factoryWithTwoPrompts({
    change: (factory) => {
      const path = join(factory, "factory/bench/small-fix/starts/implementer/start.json");
      const { input: _pin, ...raw } = JSON.parse(readFileSync(path, "utf8"));
      writeFileSync(path, `${JSON.stringify(raw, null, 2)}\n`);
    },
  });
  const model = exampleBackend(await startOf(made.factory, SMALL), "right");
  await assert.rejects(
    runRole({ factory: made.factory, data: made.data, definitions: made.a, role: "implementer", starts: [SMALL], trials: 1, agent: model.backend }),
    /small-fix\/implementer has no pin; run convey bench pin first/,
  );
  assert.deepEqual(model.calls, []);
  assert.deepEqual(await savedRoleTrials(made.data, made.a, "implementer", "claude-sonnet-5-5"), []);
});

test("a result keeps the measured call's turns and its own time", async () => {
  const made = factoryWithTwoPrompts();
  const start = await startOf(made.factory, SMALL);
  const model = exampleBackend(start, "right");
  const slow = { run: async (request: Parameters<typeof model.backend.run>[0]) => { await new Promise((r) => setTimeout(r, 300)); return { ...(await model.backend.run(request)), usage: { inputTokens: 1000, outputTokens: 100, costUsd: 0.01, turns: 7 } }; } };
  const run = await runRole({ factory: made.factory, data: made.data, definitions: made.a, role: "implementer", starts: [SMALL], trials: 1, agent: slow });
  const t = run.trials[0] as RoleTrial;
  const journal = new SqliteJournal(join(made.data, "role-run", "journal.sqlite"));
  const row = (await journal.steps(t.runId)).find((r) => r.step === "implement")!;
  await journal.close();
  assert.equal(t.turns, 7);
  // The call's own step row, not the trial: the played planner, the clone and the checks fall outside it.
  assert.equal(t.durationMs, row.finishedAt! - row.startedAt);
  assert.equal(t.durationMs >= 300, true);
});

test("a start whose role is not the agent it measures is refused, as --model would swap the one and measure the other", async () => {
  const made = factoryWithTwoPrompts({
    change: (factory) => {
      const path = join(factory, "factory/bench/small-fix/starts/implementer/start.json");
      writeFileSync(path, `${JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), role: "fixer" }, null, 2)}\n`);
    },
  });
  await assert.rejects(loadStarts(await loadCases(made.factory)), /role fixer must be the measured agent, implementer/);
});
