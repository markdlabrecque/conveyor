// Intent: FOUN-13 piece 7's done-when. Two definitions commits that differ in one
// prompt give a correct comparison; a delivery that passes its own tests but fails
// the hidden checks counts as failed; hidden files never enter a run's workspace,
// repository, journal or model input; and a bench run never starts without --yes,
// which prints the most it could cost from the agents' limits. The factory, the
// cases, git, the gates, the local forge and the hidden checks are real; only the
// model is played, by a function of the implementer's prompt.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { git as kernelGit, loadDefinitions, SqliteJournal, StepError } from "@conveyor/kernel";
import { caseWorkflow, ceiling, compareBench, formatComparison, lastingPlaces, loadCases, parseModelFlags, materialize, RECORDS_README, runBench, savedResults, ticketCeiling, type TrialResult } from "@conveyor/bench";
import { EDGES, factoryWithTwoPrompts, filesHolding, git, playedBench, spyExecutor, type Seen } from "./support.ts";
import { scratch } from "../../kernel/test/scratch.ts";

const CLI = fileURLToPath(new URL("../../cli/src/conveyor.ts", import.meta.url));
const ROOT = fileURLToPath(new URL("../../..", import.meta.url));

// The gates' own `node --test` must fail like one, also while Conveyor's tests run it.
before(() => void delete process.env.NODE_TEST_CONTEXT);

const DELIVERED = ["already-failing-test", "docs-change", "feature-with-tests", "misleading-ticket", "no-real-data", "protected-file", "refactor", "settled-vague", "several-files", "small-fix"];

// The cases that exist to reach one role; roles.test.ts runs each on a right and a wrong solution.
const ROLE_CASES = [
  "browser-checks", "clarify-answered", "gate-fails-first", "plan-rejected", "revise-requested", "target-moved",
  // Two more for each of the refiner, replanner, fixer, mender and reviser, and two for the checker and the judge.
  "clarify-scope", "clarify-where", "plan-drop-file", "plan-reuse-helper", "test-fails-first", "lint-fails-first",
  "helper-renamed", "units-changed", "revise-two-threads", "revise-failed-check", "signup-form", "sold-out-badge",
];

test("the thirty cases are pinned, small and cover the kinds of ticket the plan names", async () => {
  // The real cases keep no repository to pin; real.test.ts holds theirs.
  const cases = (await loadCases(ROOT)).filter((c) => !c.source);
  assert.deepEqual(cases.map((c) => c.id), [...DELIVERED, ...ROLE_CASES, "cannot-be-met", "needs-question"].sort());
  assert.deepEqual(
    cases.filter((c) => c.expect.state === "needs_person").map((c) => c.id), ["cannot-be-met", "needs-question"],
  );
  const copies = scratch("bench-pins");
  for (const c of cases) {
    // The pinned commit is what the files make, on any computer.
    assert.equal(await materialize(c, join(copies, c.id)), c.base, `${c.id} is not pinned`);
    assert.equal(git(join(copies, c.id), "rev-list", "--count", "HEAD"), "1");
  }
});

test("each delivered case's hidden checks pass the right change and fail a shallow one, and the other two wait for a person", async () => {
  const made = factoryWithTwoPrompts();
  const run = async (commit: string) => runBench({
    factory: made.factory, data: join(made.data, commit.slice(0, 7)), definitions: commit, trials: 1, agent: playedBench(),
    // Only the cases asserted below: some others fetch their repository from the internet, which a test gate cannot reach.
    cases: [...DELIVERED, "cannot-be-met", "needs-question"],
  });
  const wrong = await run(made.a);
  const right = await run(made.b);
  for (const id of DELIVERED) {
    const [w, r] = [wrong, right].map((rs) => rs.find((x) => x.case === id)!);
    assert.equal(r!.passed, true, `${id}: the right change failed: ${r!.why}\n${r!.hidden?.output}`);
    assert.equal(w!.delivered, true, `${id}: the shallow change was not delivered: ${w!.why}`);
    assert.equal(w!.passed, false, `${id}: the shallow change passed the hidden checks`);
    assert.notEqual(w!.hidden!.exitCode, 0);
  }
  for (const id of ["cannot-be-met", "needs-question"]) {
    for (const rs of [wrong, right]) {
      const r = rs.find((x) => x.case === id)!;
      assert.deepEqual([r.state, r.passed], ["needs_person", true], `${id}: ${r.why}`);
    }
  }
});

test("a delivery that passes its own tests but fails the hidden checks counts as failed", async () => {
  const made = factoryWithTwoPrompts();
  const [result] = await runBench({
    factory: made.factory, data: made.data, definitions: made.a, trials: 1, cases: ["feature-with-tests"], agent: playedBench(),
  });
  // Its own gates passed and the branch was delivered...
  const store = new SqliteJournal(join(made.data, "journal.sqlite"));
  const steps = await store.steps(result!.runId);
  assert.equal(result!.state, "delivered");
  assert.deepEqual(steps.filter((s) => s.step === "verify").map((s) => s.status), ["succeeded"]);
  assert.equal(steps.find((s) => s.step === "deliver")!.status, "succeeded");
  // ...and the hidden checks, which ran afterwards, did not.
  assert.notEqual(result!.hidden!.exitCode, 0);
  assert.match(result!.hidden!.output, /extra spaces collapse|lower-cased/);
  assert.equal(result!.passed, false);
  assert.match(result!.why, /hidden checks failed/);
});

test("two definitions commits that differ in one prompt compare correctly", async () => {
  const made = factoryWithTwoPrompts();
  const cases = ["small-fix", "feature-with-tests", "needs-question", "docs-change"];
  const options = { factory: made.factory, data: made.data, trials: 2, cases, agent: playedBench() };
  await runBench({ ...options, definitions: made.a });
  await runBench({ ...options, definitions: made.b });

  const results = await savedResults(join(made.data));
  assert.equal(results.length, 16);
  const compared = compareBench(results, made.a.slice(0, 8), made.b.slice(0, 8));
  assert.deepEqual([compared.a, compared.b, compared.trialsA, compared.trialsB], [made.a, made.b, 2, 2]);
  const row = (id: string) => compared.cases.find((c) => c.case === id)!;
  // Without the line the implementer makes a change that passes its own tests and not the hidden ones; with it, the change.
  for (const id of ["small-fix", "feature-with-tests", "docs-change"]) {
    assert.deepEqual([row(id).a.passes, row(id).a.trials, row(id).a.allPassed], [0, 2, false], id);
    assert.deepEqual([row(id).b.passes, row(id).b.trials, row(id).b.allPassed], [2, 2, true], id);
    assert.equal(row(id).changed, true);
  }
  // The ticket that needs a question never reaches the implementer, so the prompt cannot change it.
  assert.deepEqual([row("needs-question").a.passes, row("needs-question").b.passes, row("needs-question").changed], [2, 2, false]);
  assert.deepEqual(compared.changed, ["docs-change", "feature-with-tests", "small-fix"]);
  // The played usage: the planner, implementer and reviewer cost 0.02 each at A; at B the implementer costs 0.05.
  assert.equal(Number(row("small-fix").a.costUsd!.toFixed(4)), 0.06);
  assert.equal(Number(row("small-fix").b.costUsd!.toFixed(4)), 0.09);
  assert.equal(row("small-fix").a.inputTokens, 6000);
  assert.equal(row("small-fix").b.inputTokens, 7000);
  assert.equal(row("small-fix").a.fixRounds, 0);
  assert.match(compared.summary, /2 trials per case at A, 2 at B/);
  assert.doesNotMatch(JSON.stringify(compared), /improv|better|regress/i);

  // A commit whose trials all came out as the other's shows no pass-count difference.
  const twin = "c0ffee".padEnd(40, "0");
  const same = compareBench([...results, ...results.filter((r) => r.definitions === made.a).map((r) => ({ ...r, definitions: twin }))], made.a, twin);
  assert.deepEqual(same.changed, []);
  assert.match(same.summary, /Pass counts are the same in every case\./);
});

test("a comparison states unequal trial counts and refuses an unknown or ambiguous commit", async () => {
  const made = factoryWithTwoPrompts();
  const base = { factory: made.factory, data: made.data, cases: ["small-fix"], agent: playedBench() };
  await runBench({ ...base, definitions: made.a, trials: 1 });
  await runBench({ ...base, definitions: made.b, trials: 3 });
  const compared = compareBench(await savedResults(made.data), made.a, made.b);
  assert.deepEqual(compared.cases[0]!.notes, ["A has 1 trials and B has 3, so the pass counts do not compare directly"]);
  assert.match(compared.summary, /1 trials per case at A, 3 at B/);
  assert.throws(() => compareBench([], "abc", "def"), /no bench results at definitions commit "abc"/);
  assert.throws(() => compareBench(fake("aa1", "aa2"), "aa", "aa2"), /names more than one commit/);
  assert.throws(() => compareBench(fake("aa1", "bb1"), "aa1", "aa1"), /same commit/);
});

const fake = (...commits: string[]): TrialResult[] => commits.map((definitions) => ({ case: "x", definitions, passed: true, caseHash: "h" }) as TrialResult);

test("hidden files never enter a run: not its repository, workspace, journal, results or the model's input", async () => {
  const canary = "CANARY-HIDDEN-4f1c9a27";
  // The canary goes into the hidden check of one case, before the factory is committed.
  const planted = factoryWithTwoPrompts({
    change: (factory) => {
      const file = join(factory, "factory/bench/small-fix/hidden/check.mjs");
      appendFileSync(file, `\n// ${canary}\n`);
    },
  });
  const prepared: { runId: string; repo: string; dir: string; holds: string[] }[] = [];
  const seen: Seen[] = [];
  const duringRun: string[] = [];
  const model = playedBench({
    onCall: (call) => {
      seen.push(call);
      duringRun.push(...filesHolding(call.workspace, canary));
    },
  });
  const [result] = await runBench({
    factory: planted.factory, data: planted.data, definitions: planted.b, trials: 1, cases: ["small-fix"], agent: model,
    executor: spyExecutor((spec) => prepared.push({ runId: spec.runId, repo: spec.repo, dir: spec.dir, holds: filesHolding(spec.repo, canary) })),
  });
  assert.equal(result!.passed, true, result!.why);

  const run = prepared.find((p) => !p.runId.endsWith("-check"))!;
  const check = prepared.find((p) => p.runId.endsWith("-check"))!;
  // The control: the check's own workspace holds the file, so the search can find it.
  assert.deepEqual(check.holds.length > 0, true);
  assert.notEqual(check.dir, run.dir);
  assert.equal(run.holds.length, 0, "the repository the run's container is made from holds a hidden file");
  assert.deepEqual(duringRun, [], "a hidden file was in the run's workspace while an agent worked");
  assert.ok(seen.length >= 3);
  assert.equal(JSON.stringify(seen.map((s) => s.input)).includes(canary), false, "a hidden file reached a model's input");
  // After the run: its folder, the artifacts, the journal and the saved results.
  const data = planted.data;
  const files = [
    ...filesHolding(join(data, "runs", result!.runId), canary),
    ...readdirSync(data).filter((n) => statSync(join(data, n)).isFile() && readFileSync(join(data, n)).includes(canary)),
    ...filesHolding(join(data, "results"), canary),
  ];
  assert.deepEqual(files, []);
  // The run's workspace history, which holds the diffs the run could show a reviewer.
  assert.equal((await kernelGit(join(data, "runs", result!.runId, "workspace"), "log", "--all", "--patch")).includes(canary), false);
  // And the run's own tree has no hidden folder.
  assert.equal(git(join(data, "runs", result!.runId, "workspace"), "ls-files", "--others", "--cached").includes(".bench-hidden"), false);
});

test("a case's hidden check runs after the run ended, from the delivered tree plus the hidden commit", async () => {
  const made = factoryWithTwoPrompts();
  const order: string[] = [];
  const [result] = await runBench({
    factory: made.factory, data: made.data, definitions: made.b, trials: 1, cases: ["docs-change"], agent: playedBench(),
    executor: spyExecutor((spec) => order.push(spec.runId.endsWith("-check") ? "check" : "run")),
  });
  // The plan goes on by itself, so the run is provisioned once; the check comes last, once.
  assert.deepEqual(order, ["run", "check"]);
  const store = new SqliteJournal(join(made.data, "journal.sqlite"));
  assert.equal((await store.run(result!.runId))!.state, "delivered");
  assert.equal(result!.hidden!.exitCode, 0);
});

test("the most agent minutes a run could take come from the agents' limits and how often the flow can run them", async () => {
  const { definitions } = await loadDefinitions(ROOT, { dirty: true });
  const workflow = definitions.workflows["ticket-to-merge-request"]!;
  const per = ticketCeiling(workflow);
  // planner 10 once, 10 to refine after each of up to 3 answers and 10 in each of 2 replans; implementer 30 in each of 3 tries; fixer 20 in 2 verify rounds and 1 rework; reviewer 10 in a review that can run twice; and, when the target branch moved, mender 20 in each of 3 tries and rereview 10, each in 2 rounds.
  assert.deepEqual(per.agents.map((a) => [a.step, a.runs, a.minutes]), [["plan", 1, 10], ["refine", 3, 30], ["replan", 2, 20], ["implement", 1, 90], ["fix", 2, 40], ["review", 2, 20], ["rework", 1, 20], ["mend", 2, 120], ["rereview", 2, 20]]);
  assert.equal(per.minutes, 370);
  const cases = await loadCases(ROOT);
  const most = ceiling(definitions, cases, 3);
  // 27 cases of 370 minutes (the six real ones among them), three that reject a plan on careful-development at 350, three
  // browser cases of 550 and three revision cases of 170, each 3 times.
  assert.deepEqual([most.tickets, most.minutes], [108, 3 * (27 * 370 + 3 * 350 + 3 * 550 + 3 * 170)]);
});

test("a bench case may name one project's own workflow", async () => {
  const { definitions } = await loadDefinitions(ROOT, { dirty: true });
  const [first] = await loadCases(ROOT);
  const own = structuredClone(definitions);
  const flow = own.workflows[first!.workflow]!;
  delete own.workflows[first!.workflow];
  own.projectWorkflows = { sample: { [flow.id]: flow } };
  assert.deepEqual(caseWorkflow(own, flow.id), { workflow: flow, owner: "sample" });
  assert.equal(caseWorkflow(own, "nowhere"), undefined);
  assert.equal(ceiling(own, [first!], 1).minutes, ceiling(definitions, [first!], 1).minutes);
});

test("convey bench run prints the most minutes it could take and starts nothing without --yes", async () => {
  const made = factoryWithTwoPrompts();
  const cli = (...args: string[]) => spawnSync(process.execPath, [CLI, ...args, "--factory", made.factory, "--data", made.data], {
    encoding: "utf8", env: { ...process.env, OTEL_EXPORTER_OTLP_ENDPOINT: "", CONVEYOR_EXECUTOR: "local", ANTHROPIC_API_KEY: "", CLAUDE_CODE_OAUTH_TOKEN: "" },
  });
  const text = cli("bench", "run", "--trials", "2");
  assert.equal(text.status, 2, text.stderr);
  assert.match(text.stdout, /36 cases x 2 trials = 72 tickets.\nUp to 26400 agent minutes, from the agents' limits\. Nothing limits the cost/);
  assert.match(text.stdout, /Nothing ran\. Run again with --yes/);
  const json = cli("bench", "run", "--trials", "1", "--case", "small-fix,docs-change", "--definitions", made.a, "--json");
  assert.equal(json.status, 2);
  assert.deepEqual(
    (({ ran, cases, trials, minutes, tickets }) => ({ ran, cases, trials, minutes, tickets }))(JSON.parse(json.stdout)),
    { ran: false, cases: 2, trials: 1, minutes: 740, tickets: 2 },
  );
  assert.equal(cli("bench", "run", "--case", "nope").status, 1);
  // Nothing was written: no journal, no results.
  assert.deepEqual(readdirSync(made.data), []);
  const list = cli("bench", "list");
  assert.match(list.stdout, /small-fix\s+BN-1\s+expects delivered\s+a small fix/);
  const lines = list.stdout.trim().split("\n");
  assert.equal(lines.filter((l) => !l.startsWith(" ")).length, 36);
  // A real case also says which journal run it came from, and its base and delivered commits.
  const at = lines.findIndex((l) => l.startsWith("fleet-refresh-store-error"));
  assert.match(lines[at + 1]!, /^\s+journal run r-mxrhxqrx-d05692, base 16eda7f047bb, delivered as 96150bfb6343$/);
});

test("convey bench compare reads the saved trials of two commits as text and as JSON", async () => {
  const made = factoryWithTwoPrompts();
  const options = { factory: made.factory, data: join(made.data, "bench"), trials: 1, cases: ["small-fix"], agent: playedBench() };
  await runBench({ ...options, definitions: made.a });
  await runBench({ ...options, definitions: made.b });
  const cli = (...args: string[]) => spawnSync(process.execPath, [CLI, ...args, "--factory", made.factory, "--data", made.data], {
    encoding: "utf8", env: { ...process.env, OTEL_EXPORTER_OTLP_ENDPOINT: "", CONVEYOR_EXECUTOR: "local" },
  });
  const text = cli("bench", "compare", made.a.slice(0, 10), made.b.slice(0, 10));
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, new RegExp(`A = ${made.a.slice(0, 12)}  B = ${made.b.slice(0, 12)}`));
  assert.match(text.stdout, /1 trials per case at A, 1 at B\. Pass counts differ in 1 of 1 cases: small-fix\./);
  assert.match(text.stdout, /small-fix\s+0\/1\s+1\/1 all\s+yes/);
  const json = JSON.parse(cli("bench", "compare", made.a.slice(0, 10), made.b.slice(0, 10), "--json").stdout);
  assert.deepEqual([json.changed, json.cases[0].a.passes, json.cases[0].b.passes], [["small-fix"], 0, 1]);
  assert.match(EDGES, /edges/);
});

// Intent: FOUN-215, "keep the benchmark data in a local folder where we keep long-term data": results go to
// $XDG_DATA_HOME/conveyor/bench with a README beside them even when CONVEYOR_HOME names a task's folder, and the
// working copies and fetched repositories go to $XDG_CACHE_HOME/conveyor/bench, out of the records.
test("convey bench keeps its results in the lasting folder, its working copies in the cache, and CONVEYOR_HOME moves neither", async () => {
  const made = factoryWithTwoPrompts();
  const home = scratch("bench-home");
  const env = { XDG_DATA_HOME: join(home, "share"), XDG_CACHE_HOME: join(home, "cache") };
  const lasting = lastingPlaces(env);
  assert.deepEqual(lasting, { data: join(home, "share", "conveyor", "bench"), scratch: join(home, "cache", "conveyor", "bench") });
  const options = { factory: made.factory, ...lasting, trials: 1, cases: ["small-fix"], agent: playedBench() };
  await runBench({ ...options, definitions: made.a });
  await runBench({ ...options, definitions: made.b });
  assert.deepEqual(readdirSync(lasting.data).filter((n) => !n.startsWith("journal.sqlite-")).sort(), ["journal.sqlite", "results", "runs"]);
  assert.deepEqual(readdirSync(lasting.scratch).sort(), ["checks", "work"]);
  const cli = spawnSync(process.execPath, [CLI, "bench", "compare", made.a.slice(0, 10), made.b.slice(0, 10), "--factory", made.factory], {
    encoding: "utf8", env: { ...process.env, ...env, CONVEYOR_HOME: join(home, "task"), OTEL_EXPORTER_OTLP_ENDPOINT: "", CONVEYOR_EXECUTOR: "local" },
  });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /small-fix\s+0\/1\s+1\/1 all\s+yes/);
  assert.equal(readFileSync(join(lasting.data, "README.md"), "utf8"), RECORDS_README);
  assert.deepEqual(readdirSync(home).sort(), ["cache", "share"]);
});

// Intent: FOUN-24 piece 5, "--stop-at-usd <n>: starts no further trial once the trials so far have cost that much
// at list price; trials under way finish, and the result says which were left out. Count every agent step, failed
// ones too." The model is played: every agent call costs $0.02, and the implementer's first call fails after using $0.02.
test("a stop at a dollar amount starts no further trial, counts a failed agent step, and names the trials left out", async () => {
  const made = factoryWithTwoPrompts();
  const played = playedBench();
  let failed = false;
  const agent = {
    async run(request: Parameters<typeof played.run>[0]) {
      if (request.agent.name === "implementer" && !failed) {
        failed = true;
        throw Object.assign(new Error("the model call failed"), { usage: { inputTokens: 100, outputTokens: 10, costUsd: 0.02, turns: 1 } });
      }
      return played.run(request);
    },
  };
  let stop: Parameters<NonNullable<Parameters<typeof runBench>[0]["onStop"]>>[0] | undefined;
  const results = await runBench({
    factory: made.factory, data: made.data, definitions: made.a, trials: 2, cases: ["small-fix", "docs-change", "refactor"],
    agent, stopAtUsd: 0.1, onStop: (s) => void (stop = s),
  });
  // The first trial ends at the implementer's failure: planner and the failed implementer = $0.04, under $0.10, so the next starts.
  // The second: planner, implementer, reviewer = $0.06.
  assert.deepEqual(results.map((r) => `${r.case}#${r.trial}`), ["docs-change#1", "refactor#1"]);
  assert.ok(Math.abs(results[0]!.costUsd - 0.04) < 1e-9, `cost ${results[0]!.costUsd} ${results[0]!.state} ${results[0]!.reason}`);
  assert.ok(Math.abs(results[1]!.costUsd - 0.06) < 1e-9, `cost ${results[1]!.costUsd}`);
  // $0.10 reaches $0.10: the third case and the whole second round never start.
  assert.deepEqual(stop!.leftOut, [
    { case: "small-fix", trial: 1 }, { case: "docs-change", trial: 2 }, { case: "refactor", trial: 2 }, { case: "small-fix", trial: 2 },
  ]);
  assert.ok(Math.abs(stop!.spentUsd - 0.10) < 1e-9);
  assert.equal((await savedResults(made.data, made.a)).length, 2);
});

// Intent: FOUN-193 part 2, "convey bench run --model <role>=<model> overrides one agent's model for that run, records
// the overrides in each TrialResult, and bench compare treats a commit plus overrides as one variant, so a role swap
// needs no definitions commit. Compare shows per-step cost, rework rounds (fix, rework, replan) and escalations beside
// pass counts, and never calls a difference an improvement." The model is played: the swapped reviewer costs $0.10 a
// call instead of $0.02, and its first review of a run holds a blocking finding.
// A model no definitions commit gives the reviewer, so a swap to it is visible whatever the reviewer defaults to.
const SWAPPED = "claude-haiku-5-5";

function swapSetup() {
  const made = factoryWithTwoPrompts();
  const played = playedBench();
  const models: { [agent: string]: Set<string> } = {};
  const reviews = new Map<string, number>();
  const agent = {
    async run(request: Parameters<typeof played.run>[0]) {
      (models[request.agent.name] ??= new Set()).add(request.agent.model);
      const out = await played.run(request);
      if (request.agent.name !== "reviewer" || request.agent.model !== SWAPPED) return out;
      const seen = (reviews.get(request.workspace.dir) ?? 0) + 1;
      reviews.set(request.workspace.dir, seen);
      return { usage: { ...out.usage, costUsd: 0.1 }, output: { ...(out.output as object), blocking: seen === 1 ? ["Check the clamp's upper bound."] : [] } } as typeof out;
    },
  };
  return { made, agent, models };
}

test("a swapped role runs on the other model, every other agent keeps its own, and the trial records the swap", async () => {
  const { made, agent, models } = swapSetup();
  const defined = (await loadDefinitions(made.factory, { commit: made.a })).definitions.agents;
  const own = defined.reviewer!.model;
  assert.notEqual(own, SWAPPED);
  const options = { factory: made.factory, data: made.data, definitions: made.a, trials: 1, cases: ["small-fix"], agent };
  const [plain] = await runBench(options);
  assert.deepEqual([...models.reviewer!], [own]);
  models.reviewer!.clear();
  const [swapped] = await runBench({ ...options, models: { reviewer: SWAPPED } });
  assert.deepEqual([...models.reviewer!], [SWAPPED]);
  assert.deepEqual([...models.planner!], [defined.planner!.model]);
  assert.deepEqual([...models.implementer!], [defined.implementer!.model]);
  // The journal's own step rows hold the model the step ran on.
  const store = new SqliteJournal(join(made.data, "journal.sqlite"));
  assert.deepEqual((await store.steps(swapped!.runId)).filter((s) => s.step === "review").map((s) => s.model), [SWAPPED, SWAPPED]);
  assert.deepEqual((await store.steps(plain!.runId)).filter((s) => s.step === "review").map((s) => s.model), [own]);
  assert.deepEqual([plain!.overrides, swapped!.overrides], [{}, { reviewer: SWAPPED }]);
  // The two are saved apart, each numbered from 1, and a swap needs no definitions commit.
  assert.deepEqual(readdirSync(join(made.data, "results")).sort(), [made.a, `${made.a}+reviewer=${SWAPPED}`].sort());
  assert.deepEqual([plain!.trial, swapped!.trial], [1, 1]);
  assert.equal((await savedResults(made.data)).length, 2);
});

test("a role no agent has, a value that is not a full model id and a repeated role with another model start no trial", async () => {
  const { made, agent } = swapSetup();
  const options = { factory: made.factory, data: made.data, definitions: made.a, trials: 1, cases: ["small-fix"], agent };
  await assert.rejects(runBench({ ...options, models: { reviwer: SWAPPED } }), /no agent named reviwer; the roles are .*reviewer/);
  await assert.rejects(runBench({ ...options, models: { reviewer: "opus" } }), /"opus" is not a full model id/);
  assert.throws(() => parseModelFlags(["reviewer"]), /takes <role>=<model>/);
  assert.throws(() => parseModelFlags(["reviewer="]), /takes <role>=<model>/);
  assert.throws(() => parseModelFlags([`reviewer=${SWAPPED}`, "reviewer=claude-sonnet-5-5"]), /twice, with different models/);
  assert.deepEqual(parseModelFlags([`reviewer=${SWAPPED}`, `planner=${SWAPPED}`, `reviewer=${SWAPPED}`]), { reviewer: SWAPPED, planner: SWAPPED });
  assert.deepEqual(readdirSync(made.data).includes("results"), false);
});

test("compare treats a commit plus its swaps as one variant and shows step cost, rework rounds and escalations without judging", async () => {
  const { made, agent } = swapSetup();
  const options = { factory: made.factory, data: made.data, definitions: made.b, trials: 2, cases: ["small-fix", "needs-question"], agent };
  await runBench(options);
  await runBench({ ...options, models: { reviewer: SWAPPED } });
  const results = await savedResults(made.data);
  const a = made.b.slice(0, 8);
  const b = `${a}+reviewer=${SWAPPED}`;
  const compared = compareBench(results, a, b);
  assert.deepEqual([compared.a, compared.b, compared.overridesA, compared.overridesB], [made.b, made.b, {}, { reviewer: SWAPPED }]);
  const row = (id: string) => compared.cases.find((c) => c.case === id)!;
  const near = (x: number | undefined, y: number) => assert.ok(Math.abs((x ?? NaN) - y) < 1e-9, `${x} is not ${y}`);
  // Played usage: the planner, reviewer and fixer cost $0.02 a call; the swapped reviewer $0.10, and it reviews twice because it blocks the first time. The edges line makes the implementer pass.
  near(row("small-fix").a.stepCostUsd!.plan, 0.02);
  near(row("small-fix").b.stepCostUsd!.plan, 0.02);
  near(row("small-fix").a.stepCostUsd!.review, 0.02);
  near(row("small-fix").b.stepCostUsd!.review, 0.2);
  near(row("small-fix").b.stepCostUsd!.rework, 0.02);
  assert.deepEqual(row("small-fix").a.rounds, { fix: 0, rework: 0, replan: 0 });
  assert.deepEqual(row("small-fix").b.rounds, { fix: 0, rework: 1, replan: 0 });
  // The ticket that asks a question ends needing a person at both, before any review.
  assert.deepEqual([row("needs-question").a.escalations, row("needs-question").b.escalations, row("small-fix").b.escalations], [2, 2, 0]);
  assert.deepEqual([row("small-fix").a.passes, row("small-fix").b.passes], [2, 2]);
  assert.doesNotMatch(JSON.stringify(compared), /improv|better|regress|worse/i);
  const text = formatComparison(compared);
  assert.match(text, new RegExp(`A = ${made.b.slice(0, 12)}  B = ${made.b.slice(0, 12)} \\+reviewer=${SWAPPED}`));
  assert.match(text, /fix\/rework\/replan\s+A\s+0\.00\/0\.00\/0\.00\s+B\s+0\.00\/1\.00\/0\.00/);
  assert.match(text, /escalations\s+A\s+2\/2\s+B\s+2\/2/);
  assert.match(text, /cost of rework\s+A\s+\$0\.0000\s+B\s+\$0\.0200/);
  assert.match(text, /cost of review\s+A\s+\$0\.0200\s+B\s+\$0\.2000/);
  assert.doesNotMatch(text, /improv|better|regress|worse/i);
  // Neither side is the other, and a swap nobody ran is not a variant.
  assert.throws(() => compareBench(results, a, a), /same commit and models/);
  assert.throws(() => compareBench(results, a, `${a}+planner=${SWAPPED}`), /no bench results at definitions commit ".*" with models \+planner=/);
  assert.throws(() => compareBench(results, a, `${a}+reviewer`), /is not <role>=<model>/);
});

test("results saved before the swap existed still compare, with the new measures left out", () => {
  const old = (definitions: string, passed: boolean) => ({ case: "x", definitions, passed, caseHash: "h", state: "delivered", costUsd: 0.1, inputTokens: 1, outputTokens: 1, durationMs: 1, fixRounds: 0 }) as TrialResult;
  const compared = compareBench([old("aa1", true), old("bb1", false)], "aa", "bb");
  assert.deepEqual([compared.cases[0]!.a.stepCostUsd, compared.cases[0]!.a.rounds, compared.cases[0]!.a.escalations], [null, null, 0]);
  assert.match(formatComparison(compared), /fix\/rework\/replan\s+A\s+-\s+B\s+-/);
});

test("convey bench run --model is repeatable, names what it swaps, and refuses a role or value that does not exist", async () => {
  const made = factoryWithTwoPrompts();
  const cli = (...args: string[]) => spawnSync(process.execPath, [CLI, ...args, "--factory", made.factory, "--data", made.data], {
    encoding: "utf8", env: { ...process.env, OTEL_EXPORTER_OTLP_ENDPOINT: "", CONVEYOR_EXECUTOR: "local", ANTHROPIC_API_KEY: "", CLAUDE_CODE_OAUTH_TOKEN: "" },
  });
  const shown = cli("bench", "run", "--case", "small-fix", "--model", `reviewer=${SWAPPED}`, "--model", "planner=claude-sonnet-5-5");
  assert.equal(shown.status, 2, shown.stderr);
  assert.match(shown.stdout, new RegExp(`\\nmodels reviewer=${SWAPPED} planner=claude-sonnet-5-5\\n`));
  const json = JSON.parse(cli("bench", "run", "--case", "small-fix", "--model", `reviewer=${SWAPPED}`, "--json").stdout);
  assert.deepEqual(json.models, { reviewer: SWAPPED });
  const unknown = cli("bench", "run", "--model", `reviwer=${SWAPPED}`);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /no agent named reviwer/);
  assert.equal(cli("bench", "run", "--model", "reviewer").status, 1);
  assert.equal(cli("bench", "run", "--model", "reviewer=opus").status, 1);
  assert.deepEqual(readdirSync(made.data), []);
});

test("convey bench compare takes <commit>+<role>=<model> as a variant of the same commit, as text and as JSON", async () => {
  const { made, agent } = swapSetup();
  const options = { factory: made.factory, data: join(made.data, "bench"), definitions: made.b, trials: 1, cases: ["small-fix"], agent };
  await runBench(options);
  await runBench({ ...options, models: { reviewer: SWAPPED } });
  const cli = (...args: string[]) => spawnSync(process.execPath, [CLI, ...args, "--factory", made.factory, "--data", made.data], {
    encoding: "utf8", env: { ...process.env, OTEL_EXPORTER_OTLP_ENDPOINT: "", CONVEYOR_EXECUTOR: "local" },
  });
  const [a, b] = [made.b.slice(0, 10), `${made.b.slice(0, 10)}+reviewer=${SWAPPED}`];
  const text = cli("bench", "compare", a, b);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, new RegExp(`B = ${made.b.slice(0, 12)} \\+reviewer=${SWAPPED}`));
  assert.match(text.stdout, /cost of review\s+A\s+\$0\.0200\s+B\s+\$0\.2000/);
  const json = JSON.parse(cli("bench", "compare", a, b, "--json").stdout);
  assert.deepEqual([json.overridesA, json.overridesB, json.cases[0].b.rounds.rework], [{}, { reviewer: SWAPPED }, 1]);
  const same = cli("bench", "compare", a, a);
  assert.equal(same.status, 1);
  assert.match(same.stderr, /same commit and models/);
});

// Intent: reviewer finding on FOUN-200: a trial starts by removing its work folder, so two variants of one commit,
// run at the same time, must never share one folder.
test("two variants of one commit never prepare a trial in the same folder, and a stop record names its variant", async () => {
  const { made, agent } = swapSetup();
  const repos: string[] = [];
  const options = { factory: made.factory, data: made.data, definitions: made.b, trials: 1, cases: ["small-fix"], agent, executor: spyExecutor((spec) => void repos.push(spec.repo)) };
  await runBench(options);
  const plain = new Set(repos.map((r) => dirname(r)));
  repos.length = 0;
  await runBench({ ...options, models: { reviewer: SWAPPED } });
  const swapped = new Set(repos.map((r) => dirname(r)));
  assert.ok(plain.size > 0 && swapped.size > 0);
  assert.deepEqual([...swapped].filter((d) => plain.has(d)), []);
  await runBench({ ...options, models: { reviewer: SWAPPED }, trials: 2, stopAtUsd: 0.01 });
  const stops = readdirSync(join(made.data, "stops"));
  assert.equal(stops.length, 1);
  assert.match(stops[0]!, new RegExp(`^${made.b.slice(0, 12)}-[0-9a-f]{8}-`));
});

// Intent: CNV-31 bug 1. A run parked by a usage limit or an outage says nothing of the model: the trial is void, never saved
// or scored, and no further trial starts. A parked result an older bench saved stays readable and is not counted.
test("a trial whose run a usage limit parks is void: nothing is saved, the run halts, and an old parked file is not counted", async () => {
  const made = factoryWithTwoPrompts();
  const c = (await loadCases(made.factory)).find((x) => x.id === "small-fix")!;
  const dir = join(made.data, "results", made.b);
  mkdirSync(dir, { recursive: true });
  const legacy = { case: "small-fix", trial: 1, definitions: made.b, caseHash: c.hash, state: "parked", passed: false, why: "ended parked", costUsd: 0.01 };
  writeFileSync(join(dir, "small-fix-001.json"), JSON.stringify(legacy));
  const limited = { run: async () => { throw new StepError("usage limit reached", "limit", { resumeAt: Date.now() + 3_600_000 }); } };
  const voids: { void: string; halt: boolean; trial: number }[] = [];
  const halts: string[] = [];
  const options = { factory: made.factory, data: made.data, definitions: made.b, trials: 2, fill: true, cases: ["small-fix"] };
  const ran = await runBench({ ...options, agent: limited, onVoid: (v) => voids.push(v), onHalt: (h) => halts.push(h) });
  assert.deepEqual(ran, []);
  assert.equal(voids.length, 1, "the halt starts no second trial");
  assert.equal(voids[0]!.halt, true);
  assert.match(voids[0]!.void, /usage limit/);
  assert.match(halts[0]!, /^small-fix #2: usage limit/);
  assert.deepEqual((await savedResults(made.data)).map((r) => [r.trial, r.state]), [[1, "parked"]], "the old file is still read, and nothing new is saved");
  // Fill does not count the old parked trial: both trials run, numbered after it.
  const filled = await runBench({ ...options, agent: playedBench() });
  assert.deepEqual(filled.map((r) => r.trial), [2, 3]);
});

test("compare ignores parked results saved by an older bench", async () => {
  const made = factoryWithTwoPrompts();
  const options = { factory: made.factory, data: made.data, trials: 2, cases: ["small-fix"], agent: playedBench() };
  await runBench({ ...options, definitions: made.a });
  await runBench({ ...options, definitions: made.b });
  const results = await savedResults(join(made.data));
  const parked = results.filter((r) => r.definitions === made.a).map((r) => ({ ...r, trial: r.trial + 10, state: "parked" as const }));
  const compared = compareBench([...results, ...parked], made.a.slice(0, 8), made.b.slice(0, 8));
  assert.deepEqual([compared.trialsA, compared.trialsB], [2, 2]);
  assert.equal(compared.cases[0]!.a.trials, 2);
});
