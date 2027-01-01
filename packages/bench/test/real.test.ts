// Intent: FOUN-193 part 4, "Replay about six real past Conveyor tickets as bench cases ... each a bench case pinned at its
// starting commit with a hidden check written from the delivered result. Each case must rebuild on demand from pinned
// inputs on this computer, so it replays any time. Client repositories and data stay in the local bench data folder, never
// committed to the Conveyor repository; the committed case only names how to fetch the base. Show each hidden check failing
// on a wrong solution." Git, the engine, the executor's hidden-check run and the forge are real; the remote is a repository
// on this disk, which `git fetch` reads as it would a hosted one, and the model is played.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { byEitherName, loadDefinitions, type AgentBackend } from "@conveyor/kernel";
import { benchDefinitions, checkCases, fetchSource, loadCases, materialize, runBench, treeFor, waysOf } from "@conveyor/bench";
import { commitAll, factoryWithTwoPrompts, git } from "./support.ts";
import { scratch } from "../../kernel/test/scratch.ts";

before(() => void delete process.env.NODE_TEST_CONTEXT);

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const SHA = /^[0-9a-f]{40}$/;

/** A repository standing in for a hosted one: a base commit with a bug, and the commit that fixed it and added a note. */
function remote(dir: string): { base: string; solution: string } {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "--quiet", "--initial-branch=main");
  writeFileSync(join(dir, "double.js"), "export const double = (n) => n;\n");
  const base = commitAll(dir, "base");
  writeFileSync(join(dir, "double.js"), "export const double = (n) => n * 2;\n");
  writeFileSync(join(dir, "NOTE.md"), "Doubling works.\n");
  const solution = commitAll(dir, "fix double");
  return { base, solution };
}

const CHECK = 'import { double } from "../double.js";\nif (double(21) !== 42) { console.error("double(21) is", double(21)); process.exit(1); }\n';

/** The case folder for that remote: no repo folder, a source, a hidden check of the fix, and `double.js` left out of a wrong solution. */
function writeCase(factory: string, id: string, url: string, pins: { base: string; solution: string }, extra: object = {}): string {
  const dir = join(factory, "factory/bench", id);
  mkdirSync(join(dir, "hidden"), { recursive: true });
  writeFileSync(join(dir, "hidden/check.mjs"), CHECK);
  writeFileSync(join(dir, "case.json"), JSON.stringify({
    id, kind: "a real ticket", ticket: { id: "RL-1", title: "double does not double", body: "double(21) should be 42.", labels: [], priority: 2 },
    environment: "node-24", gates: [{ name: "test", run: "node --test" }], expect: { state: "delivered" }, answers: [{ step: "approve", choice: "approve" }],
    hidden: { run: "node .bench-hidden/check.mjs" }, reaches: ["planner", "implementer", "reviewer"], base: pins.base,
    source: { url, run: "r-test", solution: pins.solution, leaveOut: ["double.js"] }, ...extra,
  }, null, 2));
  return dir;
}

function withRemote(id = "replay-local") {
  let pins!: { base: string; solution: string };
  let url = "";
  const made = factoryWithTwoPrompts({
    change: (factory) => {
      url = join(factory, "..", "remote");
      pins = remote(url);
      writeCase(factory, id, url, pins);
    },
  });
  return { made, id, url, pins };
}

test("the six real cases name where to fetch their base and hold no copy of any repository", async () => {
  const real = (await loadCases(ROOT)).filter((c) => c.source);
  assert.equal(real.length, 6);
  assert.deepEqual(new Set(real.map((c) => c.environment)), new Set(["foundry", "fleet", "seymour", "registry"]));
  for (const c of real) {
    assert.match(c.base, SHA, c.id);
    assert.match(c.source!.solution, SHA, c.id);
    assert.notEqual(c.base, c.source!.solution, c.id);
    assert.equal(existsSync(join(c.dir, "repo")), false, `${c.id} holds a repository`);
    assert.ok(existsSync(join(c.dir, "hidden")), c.id);
    assert.deepEqual(readdirSync(c.dir).sort(), ["case.json", "hidden", "starts"], `${c.id} holds more than its description, its hidden check and its starts`);
    assert.doesNotMatch(c.source!.url, /\/\/[^/]*@/, `${c.id}: a credential in its url`);
  }
});

// Intent: CNV-165, "Environments that bench cases still need (fleet, registry, seymour, conveyor) move to a fixtures folder
// under factory/bench/, and the bench reads them from there."
test("the factory ships no bench-only environment, and the bench still finds every case's environment", async () => {
  const made = factoryWithTwoPrompts();
  const shipped = (await loadDefinitions(made.factory)).definitions.environments;
  for (const id of ["fleet", "seymour", "registry", "conveyor"]) assert.equal(byEitherName(shipped, id), undefined, `the factory ships ${id}`);
  const { definitions } = await benchDefinitions({ factory: made.factory });
  assert.deepEqual(definitions.loadErrors, []);
  const cases = await loadCases(made.factory);
  assert.ok(!cases.some((c) => c.id === "fixtures"), "the fixtures folder is read as a case");
  const envs = new Set(cases.map((c) => c.environment));
  for (const id of ["foundry", "fleet", "seymour", "registry"]) assert.ok(envs.has(id), id);
  for (const id of envs) assert.ok(byEitherName(definitions.environments, id)?.dockerfileText ?? byEitherName(definitions.environments, id)?.image, `no environment ${id}`);
});

test("a case is refused when its repository is both kept and fetched, or its pins are not full commit ids", async () => {
  const { made, id, url, pins } = withRemote();
  const dir = join(made.factory, "factory/bench", id);
  const refuses = async (change: () => void, message: RegExp) => {
    const saved = readFileSync(join(dir, "case.json"), "utf8");
    change();
    await assert.rejects(loadCases(made.factory), message);
    writeFileSync(join(dir, "case.json"), saved);
    rmSync(join(dir, "repo"), { recursive: true, force: true });
  };
  await refuses(() => mkdirSync(join(dir, "repo")), /keeps no repo folder/);
  await refuses(() => writeCase(made.factory, id, url, { ...pins, base: pins.base.slice(0, 12) }), /pins its base as a full commit id/);
  await refuses(() => writeCase(made.factory, id, url, { ...pins, solution: "main" }), /source\.solution is the full commit id/);
  await refuses(() => writeCase(made.factory, id, "https://user:secret@example.org/x.git", pins), /holds a credential/);
  assert.equal((await loadCases(made.factory)).find((c) => c.id === id)!.source!.url, url);
});

test("a real case's base is fetched once into the bench data folder and rebuilt from there with no remote", async () => {
  const { made, id, url, pins } = withRemote();
  const c = (await loadCases(made.factory)).find((x) => x.id === id)!;
  const first = join(made.base, "first");
  // git's own trace says which remotes a command reached.
  const traced = async <T>(work: () => Promise<T>): Promise<{ value: T; trace: string }> => {
    const file = join(made.base, `trace-${Math.random().toString(36).slice(2)}`);
    process.env.GIT_TRACE = file;
    try {
      const value = await work();
      return { value, trace: readFileSync(file, "utf8") };
    } finally {
      delete process.env.GIT_TRACE;
    }
  };
  const one = await traced(() => materialize(c, first, made.data));
  assert.equal(one.value, pins.base);
  assert.ok(one.trace.includes(url), "the first rebuild did not fetch from the remote");
  assert.equal(git(first, "rev-parse", "HEAD"), pins.base);
  assert.equal(git(first, "status", "--porcelain"), "");
  assert.equal(readFileSync(join(first, "double.js"), "utf8"), "export const double = (n) => n;\n");
  assert.ok(existsSync(join(made.data, "sources")));

  // The remote is gone: the replay needs only what is in the data folder, and does not ask for the remote.
  rmSync(url, { recursive: true, force: true });
  const second = join(made.base, "second");
  const two = await traced(() => materialize(c, second, made.data));
  assert.equal(two.value, pins.base);
  assert.equal(two.trace.includes(url), false, "the second rebuild reached for the remote");
  assert.equal(git(second, "rev-parse", "HEAD"), pins.base);
  await assert.rejects(materialize(c, second), /fetched into the bench data folder/);
});

test("a commit the remote does not hold, or a remote that cannot be reached, fails naming the case, commit and remote", async () => {
  const { made, id, url } = withRemote();
  const c = (await loadCases(made.factory)).find((x) => x.id === id)!;
  const missing = "1".repeat(40);
  await assert.rejects(fetchSource(c, made.data, missing), (error: Error) => error.message.includes(id) && error.message.includes("111111111111") && error.message.includes(url));
  const gone = { ...c, source: { ...c.source!, url: join(made.base, "nowhere") } };
  await assert.rejects(fetchSource(gone, join(made.data, "other"), c.base), /is not in .*nowhere/);
  assert.equal(readdirSync(join(made.data, "other", "sources")).length, 1, "the failed fetch left its folder, which the next try reuses");
});

test("the trees of a real case: nothing done is the base, delivered is the solution, wrong is the solution without what the check is about", async () => {
  const { made, id, pins } = withRemote();
  const c = (await loadCases(made.factory)).find((x) => x.id === id)!;
  assert.deepEqual(waysOf(c), [{ way: "nothing", wanted: "fail" }, { way: "delivered", wanted: "pass" }, { way: "wrong", wanted: "fail" }]);
  const trees: { [way: string]: string } = {};
  for (const way of ["nothing", "delivered", "wrong"] as const) {
    trees[way] = join(made.base, `tree-${way}`);
    await treeFor(c, way, made.data, trees[way]);
  }
  assert.equal(git(trees.nothing!, "rev-parse", "HEAD"), pins.base);
  assert.equal(git(trees.delivered!, "rev-parse", "HEAD"), pins.solution);
  assert.equal(readFileSync(join(trees.wrong!, "double.js"), "utf8"), "export const double = (n) => n;\n");
  assert.equal(readFileSync(join(trees.wrong!, "NOTE.md"), "utf8"), "Doubling works.\n");
  assert.deepEqual(waysOf({ source: { ...c.source!, leaveOut: [] } }).map((w) => w.way), ["nothing", "delivered"]);
});

test("the hidden check of a real case fails with nothing done and on a wrong solution, and passes on the delivered change", async () => {
  const { made, id } = withRemote();
  const seen: string[] = [];
  const results = await checkCases({ factory: made.factory, data: made.data, definitions: made.a, cases: [id], onResult: (r) => seen.push(r.way) });
  assert.deepEqual(seen, ["nothing", "delivered", "wrong"]);
  assert.deepEqual(results.map((r) => [r.way, r.exitCode === 0, r.ok]), [["nothing", false, true], ["delivered", true, true], ["wrong", false, true]]);
  assert.match(results[0]!.output, /double\(21\) is 21/);
  await assert.rejects(checkCases({ factory: made.factory, data: made.data, definitions: made.a, cases: ["small-fix"] }), /no case with a source named small-fix/);
});

test("a hidden check that passes on a wrong solution is reported as not ok", async () => {
  const { made, id } = withRemote();
  writeFileSync(join(made.factory, "factory/bench", id, "hidden/check.mjs"), "process.exit(0);\n");
  const results = await checkCases({ factory: made.factory, data: made.data, definitions: made.a, cases: [id] });
  assert.deepEqual(results.map((r) => [r.way, r.ok]), [["nothing", false], ["delivered", true], ["wrong", false]]);
});

test("checking a case again runs the hidden check as it is now, not the workspace of the last check", async () => {
  const { made, id } = withRemote();
  const options = { factory: made.factory, data: made.data, definitions: made.a, cases: [id] };
  assert.deepEqual((await checkCases(options)).map((r) => r.ok), [true, true, true]);
  writeFileSync(join(made.factory, "factory/bench", id, "hidden/check.mjs"), "process.exit(0);\n");
  assert.deepEqual((await checkCases(options)).map((r) => [r.way, r.ok]), [["nothing", false], ["delivered", true], ["wrong", false]]);
});

/** The model, played: it makes the change the ticket was delivered as, or only writes a note, which the gates accept and the check does not. */
function playedFrom(remote: string, solution: string, way: "right" | "wrong"): AgentBackend {
  return {
    async run({ agent, workspace }): ReturnType<AgentBackend["run"]> {
      const usage = { inputTokens: 100, outputTokens: 10, costUsd: 0.01, turns: 1 };
      if (agent.name === "planner") return { usage, output: { summary: "Make the change.", steps: ["Fix double"], files: [], risks: [], needs_input: false } };
      if (agent.name === "reviewer") return { usage, output: { blocking: [], notes: [], made_up: [] } };
      if (way === "right") {
        git(workspace.dir, "fetch", "--quiet", remote, solution);
        git(workspace.dir, "checkout", "FETCH_HEAD", "--", ".");
      } else {
        writeFileSync(join(workspace.dir, "NOTE.md"), "Doubling is on the list.\n");
      }
      return { usage, output: { summary: "Made the change.", tests_added: [], notes: [], made_up: [] } };
    },
  };
}

test("a real case replays through the engine from a fresh data folder: the delivered change passes, a note that fixes nothing is delivered and fails", async () => {
  const { made, id, url, pins } = withRemote();
  const run = (way: "right" | "wrong", data: string) => runBench({
    factory: made.factory, data, definitions: made.a, trials: 1, cases: [id], agent: playedFrom(url, pins.solution, way),
  });
  const right = (await run("right", join(made.data, "right")))[0]!;
  assert.equal(right.passed, true, `${right.why}\n${right.hidden?.output}`);
  assert.deepEqual(right.agents.filter((a) => ["planner", "implementer", "reviewer"].includes(a)).sort(), ["implementer", "planner", "reviewer"]);
  const wrong = (await run("wrong", join(made.data, "wrong")))[0]!;
  assert.equal(wrong.delivered, true, wrong.why);
  assert.equal(wrong.passed, false);
  assert.notEqual(wrong.hidden!.exitCode, 0);
  assert.match(wrong.hidden!.output, /double\(21\) is 21/);
  // The data folder holds the fetched repository, and the trial's own folders are gone.
  assert.ok(existsSync(join(made.data, "right", "sources")));
  assert.equal(readdirSync(join(made.data, "right", "work")).length, 0);
});
