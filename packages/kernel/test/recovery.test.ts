// Intent: FOUN-13's recovery piece. Only passing errors are tried again, with a
// fixed wait and a bounded count; delivery stays idempotent; a subscription
// usage limit parks the run, frees its workspace and goes on by itself after a
// restart; retry continues a failed run from a checkpoint without paying for
// finished steps; a daily cap holds new runs back and running ones finish; and
// replay of each calls no model.
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  classify, diagnose, diagnosisLines, Engine, loadDefinitions, LocalExecutor, replay, Scheduler, SqliteJournal, StepError, stats,
  type AgentBackend, type Deliverer, type Event, type Executor,
} from "@conveyor/kernel";
import { agentStandIn, forgeStandIn, library } from "./stand-ins.ts";
import { commitAll, runsIn, sandbox, write, type Sandbox } from "./support.ts";

/** The standard shape with a short fixed wait: planning, the work, a review, delivery. */
const RECOVERING = `import { agent, deliver, gate, loop, projectGates, workflow } from "@conveyor/kernel";
import { implementer, planner, reviewer } from "../agents/agents.ts";
const out = { type: "object", required: ["summary"], properties: { summary: { type: "string" } } };
const review = { type: "object", required: ["blocking"], properties: { blocking: { type: "array", items: { type: "string" } } } };
const again = { retries: 2, backoff: "10ms" };
export default workflow("recovering", {
  steps: {
    plan: agent(planner, { out, ...again }),
    implement: agent(implementer, { in: ["plan"], out, ...again }),
    verify: gate(projectGates, { timeout: "2m" }),
    fix: agent(implementer, { in: ["plan", "verify"], out, ...again }),
    review: agent(reviewer, { in: ["plan"], out: review, ...again }),
    deliver: deliver({ in: ["plan", "verify"], timeout: "5m", ...again }),
  },
  flow: ["plan", "implement", loop("verify", { onFail: "fix", max: 1 }), "review", "deliver"],
});
`;

function recovering(): Sandbox {
  const box = sandbox();
  const project = join(box.factory, "factory/projects/greeter.ts");
  write(box.factory, {
    "factory/workflows/recovering.ts": RECOVERING,
    "factory/projects/greeter.ts": readFileSync(project, "utf8").replace('workflow: "fix-and-test"', 'workflow: "recovering"'),
  });
  commitAll(box.factory, "feat: a workflow that retries");
  return box;
}

/** Counts the calls of each agent and lets a test decide what a call does before the stand-in answers. */
function counted(before: (agent: string, call: number) => void | Promise<void> = () => {}) {
  const inner = agentStandIn();
  const calls: { [agent: string]: number } = {};
  const backend: AgentBackend = {
    async run(request) {
      const n = (calls[request.agent.name] = (calls[request.agent.name] ?? 0) + 1);
      await before(request.agent.name, n);
      return inner.run(request);
    },
  };
  return { backend, calls };
}

const finishes = (events: Event[], step: string) => events.filter((e) => e.type === "step.finished" && e.step === step);

// Intent: "one 529 then success delivers"; the class is recorded in the journal.
test("one 529 from the model is tried again and the run delivers", async () => {
  const box = recovering();
  const { backend, calls } = counted((agent, call) => {
    if (agent === "implementer" && call === 1) throw new StepError("Claude Code failed: API Error: 529 Overloaded", "passing");
  });
  const forge = forgeStandIn();
  const { engine, store, create } = library(box, { backends: { agent: backend, deliver: forge } });
  const runId = await create("greeter", { id: "RC-1" });
  assert.equal(await engine.drive(runId), "delivered");
  assert.equal(calls.implementer, 2);
  const tries = finishes(await store.events(runId), "implement");
  assert.deepEqual(tries.map((e) => [e.payload.status, e.payload.final, e.payload.errorClass]), [["error", false, "passing"], ["succeeded", true, undefined]]);
  await store.close();
});

// Intent: "only passing errors retry": a result that is invalid, a limit reached and a refusal each end the step at once.
test("an invalid result, a limit reached and a refusal are not tried again", async () => {
  for (const [errorClass, state] of [["invalid", "failed"], ["limit", "failed"], ["refused", "failed"], ["engine", "failed"]] as const) {
    const box = recovering();
    const { backend, calls } = counted((agent) => {
      if (agent === "planner") throw new StepError(`a ${errorClass} error`, errorClass);
    });
    const { engine, store, create } = library(box, { backends: { agent: backend, deliver: forgeStandIn() } });
    const runId = await create("greeter", { id: "RC-2" });
    assert.equal(await engine.drive(runId), state);
    assert.equal(calls.planner, 1, errorClass);
    assert.equal(finishes(await store.events(runId), "plan")[0]!.payload.errorClass, errorClass);
    await store.close();
  }
});

test("the count of retries is bounded by the step", async () => {
  const box = recovering();
  const { backend, calls } = counted((agent) => {
    if (agent === "planner") throw new StepError("API Error: 529 Overloaded", "passing");
  });
  const { engine, store, create } = library(box, { backends: { agent: backend, deliver: forgeStandIn() } });
  const runId = await create("greeter", { id: "RC-3" });
  assert.equal(await engine.drive(runId), "failed");
  assert.equal(calls.planner, 3, "the first try and two retries");
  await store.close();
});

// Intent: "one failed push then success makes one change request".
test("a failed push is tried again and makes one change request", async () => {
  const box = recovering();
  const forge = forgeStandIn();
  let pushes = 0;
  const flaky: Deliverer = {
    find: forge.find,
    async deliver(request) {
      if (++pushes === 1) throw new Error("git push conveyor/rc-4: fatal: unable to access 'https://forge.example/repo.git': Could not resolve host");
      return forge.deliver(request);
    },
  };
  const { engine, store, create } = library(box, { backends: { agent: agentStandIn(), deliver: flaky } });
  const runId = await create("greeter", { id: "RC-4" });
  assert.equal(await engine.drive(runId), "delivered");
  assert.deepEqual([pushes, forge.delivered.size], [2, 1]);
  assert.equal(finishes(await store.events(runId), "deliver")[0]!.payload.errorClass, "passing");
  await store.close();
});

// Intent: "a provision or setup error ends the run as an engine error" is wrong for a passing one.
test("a passing error while the workspace is made is tried again; any other ends the run as an engine error", async () => {
  for (const [message, state, tries] of [["connect ECONNRESET registry.npmjs.org", "delivered", 2], ["the image has no git", "failed", 1]] as const) {
    const box = recovering();
    let prepared = 0;
    const local = new LocalExecutor();
    const executor: Executor = {
      prepare: async (spec) => {
        if (++prepared === 1) throw new Error(message);
        return local.prepare(spec);
      },
    };
    const store = new SqliteJournal(join(box.data, "journal.sqlite"));
    const engine = new Engine({ store, dataDir: box.data, executor, stageBackoffMs: 10, backends: { agent: agentStandIn(), deliver: forgeStandIn() } });
    const loaded = await loadDefinitions(box.factory);
    const runId = await engine.createRun({ loaded, root: box.factory, project: "greeter", ticket: { id: "RC-5", title: "Trim", body: "", comments: [], labels: [], priority: 3 } });
    assert.equal(await engine.drive(runId), state, message);
    assert.equal(prepared, tries);
    const stages = (await store.events(runId)).filter((e) => e.type === "stage.finished" && e.payload.stage === "provision");
    assert.equal(stages[0]!.payload.errorClass, state === "delivered" ? "passing" : "engine");
    if (state === "failed") {
      const finished = (await store.events(runId)).findLast((e) => e.type === "run.finished")!;
      assert.match(finished.payload.reason, /^engine error: the image has no git/);
      assert.equal(finished.payload.errorClass, "engine");
    }
    await store.close();
  }
});

// Intent: "a usage limit parks then resumes after a restart", and the container is released.
test("a usage limit parks the run, frees its workspace, and goes on by itself after a restart", async (t) => {
  // The clock stands still until the test moves it, so a slow computer cannot lift the limit early.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const box = recovering();
  const local = new LocalExecutor();
  let open = 0;
  const executor: Executor = {
    prepare: async (spec) => {
      const workspace = await local.prepare(spec);
      open++;
      const dispose = workspace.dispose.bind(workspace);
      workspace.dispose = async () => {
        open--;
        await dispose();
      };
      return workspace;
    },
  };
  const resumeAt = Date.now() + 5 * 3_600_000;
  const first = counted((agent, call) => {
    if (agent === "implementer" && call === 1) throw new StepError("You've hit your 5-hour limit", "limit", { resumeAt, usage: { inputTokens: 100, outputTokens: 10, costUsd: 0.03, turns: 1 } });
  });
  const open1 = new SqliteJournal(join(box.data, "journal.sqlite"));
  const engine = new Engine({ store: open1, dataDir: box.data, executor, backends: { agent: first.backend, deliver: forgeStandIn() } });
  const loaded = await loadDefinitions(box.factory);
  const runId = await engine.createRun({ loaded, root: box.factory, project: "greeter", ticket: { id: "RC-6", title: "Trim", body: "", comments: [], labels: [], priority: 3 } });
  assert.equal(await engine.drive(runId), "parked");
  assert.equal(open, 0, "the workspace is released");
  const row = (await open1.run(runId))!;
  assert.deepEqual([row.state, row.resumeAt, row.finishedAt], ["parked", resumeAt, null]);
  assert.match(row.reason!, /usage limit at "implement"/);
  // Not yet, to the last millisecond: the run is left alone, and no model is called.
  t.mock.timers.setTime(resumeAt - 1);
  assert.equal(await engine.drive(runId), "parked");
  assert.equal(first.calls.implementer, 1);
  await open1.close();

  // A new process, once the limit has lifted. Parked time is not a failure of the step.
  t.mock.timers.setTime(resumeAt);
  const second = counted();
  const store = new SqliteJournal(join(box.data, "journal.sqlite"));
  const restarted = new Engine({ store, dataDir: box.data, executor, backends: { agent: second.backend, deliver: forgeStandIn() } });
  const states = await new Scheduler(restarted).drain();
  assert.deepEqual([...states], [[runId, "delivered"]]);
  assert.equal(second.calls.planner, undefined, "the plan is not paid for again");
  assert.equal(second.calls.implementer, 1);
  const tries = finishes(await store.events(runId), "implement");
  assert.deepEqual(tries.map((e) => [e.payload.final, e.payload.parked ?? false]), [[false, true], [true, false]]);
  assert.equal((await store.steps(runId)).find((s) => s.step === "implement")!.costUsd > 0.03, true, "the parked try's cost is kept");
  assert.deepEqual((await replay(restarted, runId)).difference, null);
  await store.close();
});

// Intent: FOUN-133, "park runs during an outage ... with growing waits up to about 30 minutes, and start no new runs
// meanwhile". The error is the one Claude Code reports of the proxy's answer to a failed lookup.
const LOOKUP = "Claude Code failed: API Error: 502 Conveyor could not reach the model: getaddrinfo EAI_AGAIN api.anthropic.com";
test("an unreachable model parks the run with growing waits, holds new runs, and goes on by itself", async () => {
  const box = recovering();
  let failing = 3;
  const { backend, calls } = counted((agent) => {
    if (agent === "implementer" && failing-- > 0) throw new Error(LOOKUP);
  });
  const store = new SqliteJournal(join(box.data, "journal.sqlite"));
  const engine = new Engine({ store, dataDir: box.data, outageWaitMs: 400, backends: { agent: backend, deliver: forgeStandIn() } });
  const loaded = await loadDefinitions(box.factory);
  const create = (id: string) => engine.createRun({ loaded, root: box.factory, project: "greeter", ticket: { id, title: "Trim", body: "", comments: [], labels: [], priority: 3 } });
  const first = await create("OUT-1");
  assert.equal(await engine.drive(first), "parked");
  assert.match((await store.run(first))!.reason!, /^model unreachable at "implement": .*EAI_AGAIN/);
  const second = await create("OUT-2");
  assert.deepEqual([...(await new Scheduler(engine).drain([second]))], []);
  assert.match((await store.run(second))!.reason!, /^model unreachable: no new run starts/);

  for (let wake = 0; wake < 2; wake++) {
    await sleep(Math.max(0, (await store.run(first))!.resumeAt! - Date.now()) + 20);
    assert.equal(await engine.drive(first), "parked");
  }
  const parks = (await store.events(first)).filter((e) => e.type === "run.parked");
  // Each wait is measured from just before its event: 400 ms, then twice and four times as long.
  const waits = parks.map((e) => e.payload.resumeAt - e.at);
  assert.equal(waits.length, 3);
  assert.ok(waits[0]! <= 400 && waits[1]! > 400 && waits[1]! <= 800 && waits[2]! > 800 && waits[2]! <= 1600, String(waits));

  await sleep(Math.max(0, (await store.run(first))!.resumeAt! - Date.now()) + 20);
  const states = await new Scheduler(engine, { concurrency: 1 }).drain();
  assert.deepEqual([...states].sort(), [[first, "delivered"], [second, "delivered"]].sort());
  assert.equal(calls.planner, 2, "no plan is paid for twice");
  assert.equal(await store.outage(), false);
  await store.close();
});

// Intent: retry continues "from a recorded checkpoint, reusing finished steps, as new journal events; nothing is rewritten".
test("retry from implement pays for no second plan, rewrites nothing, and replays", async () => {
  const box = recovering();
  let broken = true;
  const standIn = agentStandIn();
  const calls: { [agent: string]: number } = {};
  const backend: AgentBackend = {
    async run(request) {
      calls[request.agent.name] = (calls[request.agent.name] ?? 0) + 1;
      // While broken, no change fixes the gates: the run ends needs_person.
      const answered = await standIn.run({ ...request, input: { ...request.input, ticket: { ...(request.input.ticket as object), labels: broken ? ["stays-broken"] : [] } } });
      return answered;
    },
  };
  const forge = forgeStandIn();
  const { engine, store, create } = library(box, { backends: { agent: backend, deliver: forge } });
  const runId = await create("greeter", { id: "RC-7" });
  assert.equal(await engine.drive(runId), "needs_person");
  const before = await store.events(runId);
  const planCost = (await store.steps(runId)).find((s) => s.step === "plan")!.costUsd;

  await assert.rejects(engine.retry(runId, { from: "deliver" }), /step "deliver" has not finished/);
  broken = false;
  assert.deepEqual(await engine.retry(runId, { from: "implement" }), { keep: 1, from: "implement" });
  assert.equal(await engine.drive(runId), "delivered");
  assert.equal(calls.planner, 1, "no second plan");
  assert.equal((await store.steps(runId)).find((s) => s.step === "plan")!.costUsd, planCost);
  const after = await store.events(runId);
  assert.deepEqual(after.slice(0, before.length), before, "nothing before the retry is rewritten");
  assert.equal(after[before.length]!.type, "run.retried");
  assert.equal(forge.delivered.size, 1);
  assert.deepEqual((await replay(engine, runId)).difference, null);
  assert.equal(calls.planner, 1, "replay calls no model");
  await assert.rejects(engine.retry(runId), /has finished as delivered|delivered; only a failed/);
  await store.close();
});

test("retry without a step goes on at the step that failed, and a run that did not stop on a failed step needs --from", async () => {
  const box = recovering();
  let down = true;
  const { backend, calls } = counted((agent) => {
    if (agent === "reviewer" && down) throw new StepError("the review was refused", "refused");
  });
  const { engine, store, create } = library(box, { backends: { agent: backend, deliver: forgeStandIn() } });
  const runId = await create("greeter", { id: "RC-8" });
  assert.equal(await engine.drive(runId), "failed");
  down = false;
  const { keep, from } = await engine.retry(runId);
  assert.equal(from, "review");
  assert.equal(keep, (await store.events(runId)).filter((e) => e.type === "step.finished" && e.payload.final).length - 1);
  assert.equal(await engine.drive(runId), "delivered");
  assert.deepEqual([calls.planner, calls.implementer, calls.reviewer], [1, 1, 2]);
  await store.close();
});

// Intent: "the cap holds the next run", "running ones finish", "the reason is visible in run_list, stats and the web page".
test("the daily cap starts no new run, lets running ones finish, and says why", async () => {
  const box = recovering();
  // The stand-in's agents cost 0.08 a run at list price, so the cap is reached only once both runs have spent.
  // Neither delivers before both have, and the one that delivers last is still running when the third is held,
  // whichever that is and however slow it is. A third delivery means nothing was held, and lets it go to fail below.
  const forge = forgeStandIn();
  const [bothSpent, thirdLookedAt] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let deliveries = 0;
  const ordered: Deliverer = {
    find: forge.find,
    async deliver(request) {
      const nth = ++deliveries;
      if (nth === 2) bothSpent.resolve();
      if (nth === 3) thirdLookedAt.resolve();
      await (nth === 1 ? bothSpent : thirdLookedAt).promise;
      return forge.deliver(request);
    },
  };
  const { engine, store, create } = library(box, { backends: { agent: agentStandIn(), deliver: ordered } });
  const append = store.append.bind(store);
  store.append = async (runId, event) => {
    const appended = await append(runId, event);
    if (event.type === "run.held") thirdLookedAt.resolve();
    return appended;
  };
  const [a, b, c] = [await create("greeter", { id: "CAP-1" }), await create("greeter", { id: "CAP-2" }), await create("greeter", { id: "CAP-3" })];
  const states = await new Scheduler(engine, { concurrency: 2, dailyCapUsd: 0.1 }).drain();
  assert.deepEqual([...states].sort(), [[a, "delivered"], [b, "delivered"]].sort(), "both that had started finished");
  const held = (await store.run(c))!;
  assert.deepEqual([held.state, held.finishedAt], ["queued", null]);
  assert.match(held.reason!, /^daily cap \$0\.1 reached: \$0\.16 spent in the last 24 hours at list price/);
  assert.equal((await store.events(c)).filter((e) => e.type === "run.held").length, 1);
  const measured = await stats(store, ["workflow"]);
  assert.equal(measured.runs[0]!.metrics.held, 1);
  assert.equal(Math.round(measured.spentLast24hUsd * 100), 16);

  // The same hold, looked at again, is not said twice; with the cap lifted the run goes.
  await new Scheduler(engine, { dailyCapUsd: 0.1 }).drain();
  assert.equal((await store.events(c)).filter((e) => e.type === "run.held").length, 1);
  assert.deepEqual([...(await new Scheduler(engine).drain())], [[c, "delivered"]]);
  assert.equal((await store.run(c))!.reason, "the flow finished", "the hold is gone once the run starts");
  await store.close();
});

test("no cap, the default, holds nothing back", async () => {
  const box = recovering();
  const { engine, store, create } = library(box);
  await create("greeter", { id: "CAP-4" });
  await create("greeter", { id: "CAP-5" });
  assert.deepEqual([...(await new Scheduler(engine, { concurrency: 1 }).drain()).values()], ["delivered", "delivered"]);
  await store.close();
});

test("a classified error is read from what a backend threw, or from its message", async () => {
  const now = Date.parse("2026-12-14T20:00:00Z");
  assert.deepEqual(classify(new Error("API Error: 529 Overloaded. This is a server-side issue"), now), { errorClass: "passing" });
  assert.deepEqual(classify(new Error("GitHub POST /repos/o/r/pulls: 502 Bad Gateway"), now), { errorClass: "passing" });
  assert.deepEqual(classify(new Error("git push o/r: fatal: unable to access: Could not resolve host: github.com"), now), { errorClass: "passing" });
  assert.deepEqual(classify(new Error("npm error code ETIMEDOUT"), now), { errorClass: "passing" });
  assert.deepEqual(classify(new Error("timed out after 5m"), now), { errorClass: "limit" });
  assert.deepEqual(classify(new Error("the result does not match its schema: summary"), now), { errorClass: "invalid" });
  assert.deepEqual(classify(new Error("Claude usage limit reached|1797322800"), now), { errorClass: "limit", resumeAt: 1797322800000 });
  assert.deepEqual(classify(new Error("a gate exploded"), now), { errorClass: "engine" });
  assert.deepEqual(classify(new Error("GitHub POST /repos/o/r/pulls: 422 Validation failed"), now), { errorClass: "engine" });
});

// Intent: "convey retry <run> [--from <step>]" and "--daily-cap" on the command line.
test("convey retry goes on with a failed run, and --daily-cap says why a run did not start", async () => {
  const box = sandbox();
  write(box.data, { broken: "" });
  box.scripts("test ! -e ../../../broken");
  const failed = box.cli(["run", "--project", "greeter", "--ticket", box.ticket("CLI-1")]);
  const [run] = runsIn(failed.out);
  assert.equal(run!.state, "failed", failed.out + failed.err);
  assert.match(failed.out, new RegExp(`goes on with: convey retry ${run!.id}`));
  // CNV-155: the CLI says why it stopped, in the kernel's lines, before what it goes on with.
  const store = new SqliteJournal(join(box.data, "journal.sqlite"));
  const lines = diagnosisLines(diagnose(await store.events(run!.id))!, "plain").join("\n");
  await store.close();
  assert.match(lines, /^  What happened\n    The run stopped at "implement"\.\n    The error: exit code 1/);
  assert.ok(failed.out.includes(`${lines}\n  goes on with: convey retry ${run!.id}`), failed.out);
  assert.match(box.cli(["retry", run!.id, "--from", "verify"]).err, /step "verify" has not finished/);
  rmSync(join(box.data, "broken"));
  const retried = box.cli(["retry", run!.id]);
  assert.match(retried.out, /goes on from "implement", reusing 2 finished steps/);
  assert.equal(runsIn(retried.out)[0]?.state, "delivered", retried.out + retried.err);
  assert.match(box.cli(["retry", run!.id]).err, /delivered; only a failed or needs_person run can be retried/);
  assert.match(box.cli(["run", "--resume", "--daily-cap=0"]).err, /--daily-cap takes a number of dollars above 0, or "none"/);
});

// Intent: "A ticket whose implementer reaches its turn limit continues from the work it has". The numbers are those of the
// run it was seen in: 60 turns and $2.33.
const OUT_OF_TURNS = { limit: "turns", usage: { inputTokens: 100, outputTokens: 10, costUsd: 2.33, turns: 60 } } as const;

/** An implementer that leaves one more line in WORK.md each call and runs out of turns while `stops` says so. */
function worker(stops: (call: number) => StepError | null) {
  const inner = agentStandIn();
  const seen: { work: string; continues: { from: string; error: string } | undefined }[] = [];
  const backend: AgentBackend = {
    async run(request) {
      if (request.agent.name !== "implementer") return inner.run(request);
      const file = join(request.workspace.dir, "WORK.md");
      const work = existsSync(file) ? readFileSync(file, "utf8") : "";
      seen.push({ work, continues: request.continues });
      writeFileSync(file, `${work}${seen.length}\n`);
      const stopped = stops(seen.length);
      if (stopped) throw stopped;
      return inner.run(request);
    },
  };
  return { backend, seen };
}

function continuing(continues: number): Sandbox {
  const box = recovering();
  write(box.factory, {
    "factory/workflows/recovering.ts": RECOVERING.replace('implement: agent(implementer, { in: ["plan"], out,', `implement: agent({ ...implementer, limits: { turns: 60, minutes: 30 } }, { in: ["plan"], out, continues: ${continues},`),
  });
  commitAll(box.factory, "feat: an implementer that goes on");
  return box;
}
const outOfTurns = (usd = 2.33) => new StepError("the agent reached its limit of 60 turns", "limit", { ...OUT_OF_TURNS, usage: { ...OUT_OF_TURNS.usage, costUsd: usd } });

// Also "Remove the cap from spend on all Conveyor projects": the first try costs more than the $5 that once ended the step.
test("out of turns, the step goes on from its files whatever it has cost, also past a passing error", async () => {
  const box = continuing(2);
  const { backend, seen } = worker((call) => call === 1 ? outOfTurns(9) : call === 2 ? new StepError("API Error: 529 Overloaded", "passing") : null);
  const { engine, store, create } = library(box, { backends: { agent: backend, deliver: forgeStandIn() } });
  const runId = await create("greeter", { id: "RC-9" });
  assert.equal(await engine.drive(runId), "delivered");
  const base = (await engine.manifest(runId)).baseCommit;
  const goingOn = { from: base, error: "the agent reached its limit of 60 turns" };
  assert.deepEqual(seen, [
    { work: "", continues: undefined },
    { work: "1\n", continues: goingOn },
    { work: "1\n", continues: goingOn },
  ]);
  assert.deepEqual((await replay(engine, runId)).difference, null);
  await store.close();
});

// Intent: "When a subscription usage limit parks a Conveyor run in the middle of an agent step, the run goes on from the files
// already written instead of starting that step over and paying for it twice". The step may go on once when out of turns,
// and does so after the park: the limit is not the step's, so it takes none of those tries.
test("a step parked by a usage limit goes on from its files after a restart, whatever it has cost", async () => {
  for (const spent of [2.33, 9]) {
    const box = continuing(1);
    const resumeAt = Date.now() + 1000;
    const limit = "You've hit your 5-hour limit";
    const { backend, seen } = worker((call) =>
      call === 1 ? new StepError(limit, "limit", { resumeAt, usage: { ...OUT_OF_TURNS.usage, costUsd: spent } }) : call === 2 ? outOfTurns(0.5) : null);
    const before = library(box, { backends: { agent: backend, deliver: forgeStandIn() } });
    const runId = await before.create("greeter", { id: "RC-12" });
    assert.equal(await before.engine.drive(runId), "parked");
    await before.store.close();

    await sleep(Math.max(0, resumeAt - Date.now()) + 50);
    const { engine, store } = library(box, { backends: { agent: backend, deliver: forgeStandIn() } });
    const state = await engine.drive(runId);
    const base = (await engine.manifest(runId)).baseCommit;
    assert.deepEqual(seen.slice(0, 2), [
      { work: "", continues: undefined },
      { work: "1\n", continues: { from: base, error: limit } },
    ]);
    // Out of turns after the park, it goes on once more.
    assert.deepEqual([state, seen.length], ["delivered", 3]);
    assert.deepEqual((await replay(engine, runId)).difference, null);
    await store.close();
  }
});

test("the step still ends at its turn limit when it may not go on or changed nothing", async () => {
  for (const [name, continues, idle, calls] of [["count", 1, false, 2], ["no work", 2, true, 1]] as const) {
    const box = continuing(continues);
    const working = worker(() => outOfTurns());
    let idleCalls = 0;
    const backend: AgentBackend = idle ? {
      run: async (request) => {
        if (request.agent.name !== "implementer") return working.backend.run(request);
        idleCalls++;
        throw outOfTurns();
      },
    } : working.backend;
    const { engine, store, create } = library(box, { backends: { agent: backend, deliver: forgeStandIn() } });
    const runId = await create("greeter", { id: "RC-10" });
    assert.equal(await engine.drive(runId), "failed", name);
    assert.equal(idle ? idleCalls : working.seen.length, calls, name);
    await store.close();
  }
});

test("a retry goes on from the files a limit left, also when the workspace then fails, and --from starts over", async () => {
  for (const from of [undefined, "implement"]) {
    const box = continuing(0);
    const { backend, seen } = worker((call) => call === 1 ? new StepError("the agent reached its limit of 30 minutes", "limit") : null);
    const local = new LocalExecutor();
    let prepared = 0;
    const executor: Executor = {
      prepare: async (spec) => {
        if (++prepared === 2) throw new Error("the image has no git");
        return local.prepare(spec);
      },
    };
    const store = new SqliteJournal(join(box.data, "journal.sqlite"));
    const engine = new Engine({ store, dataDir: box.data, executor, backends: { agent: backend, deliver: forgeStandIn() } });
    const loaded = await loadDefinitions(box.factory);
    const runId = await engine.createRun({ loaded, root: box.factory, project: "greeter", ticket: { id: "RC-11", title: "Trim", body: "", comments: [], labels: [], priority: 3 } });
    assert.equal(await engine.drive(runId), "failed");
    assert.equal((await engine.retry(runId, from ? { from } : {})).continues, from ? undefined : true);
    assert.equal(await engine.drive(runId), "failed", "an engine error before the step");
    await engine.retry(runId);
    assert.equal(await engine.drive(runId), "delivered");
    assert.deepEqual(seen.map((s) => s.work), ["", from ? "" : "1\n"]);
    assert.deepEqual((await replay(engine, runId)).difference, null);
    await store.close();
  }
});
