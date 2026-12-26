// Intent: the plan's runner rules - fixed backoff and retry from the start ref, a
// step timeout, the four end states, a human step that expires, a typed result
// that must match its schema, "deliver first looks up its idempotency key", and
// a scheduler with a global and a per-project limit, ordered by priority then age.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { command, human, Scheduler, workflow, type AgentBackend, type Workflow } from "@conveyor/kernel";
import { agentStandIn, forgeStandIn, library } from "./stand-ins.ts";
import { appears, clean, commitAll, git, runsIn, sandbox, write, type Sandbox } from "./support.ts";

const CLI = fileURLToPath(new URL("../../cli/src/conveyor.ts", import.meta.url));

function graph(box: Sandbox, flow: Workflow): string {
  const path = join(box.base, `${flow.id}.json`);
  writeFileSync(path, JSON.stringify(flow));
  return path;
}
const runGraph = (box: Sandbox, flow: Workflow) =>
  box.cli(["run", "--project", "greeter", "--ticket", box.ticket("GR-30"), "--graph", graph(box, flow)]);

test("a failed command is retried from the step's start tree, and no more often than asked", async () => {
  const box = sandbox();
  const flaky = "echo try >> ../../../tries; test ! -e left-over || exit 9; touch left-over; test $(wc -l < ../../../tries) -ge 2";
  const passed = runGraph(box, workflow("retries", { title: "Retries", steps: { fetch: command(flaky, { timeout: "1m", retries: 1, backoff: "10ms" }) }, flow: ["fetch"] }));
  assert.equal(runsIn(passed.out)[0]?.state, "delivered", passed.err + passed.out);
  const failed = runGraph(box, workflow("gives-up", { title: "Gives up", steps: { fetch: command("echo x >> ../../../count; false", { timeout: "1m", retries: 2, backoff: "10ms" }) }, flow: ["fetch"] }));
  assert.equal(runsIn(failed.out)[0]?.state, "failed");
  assert.equal(readFileSync(join(box.data, "count"), "utf8"), "x\nx\nx\n");
});

test("a step over its timeout is stopped with everything it started, and the run fails", () => {
  const box = sandbox();
  const result = runGraph(box, workflow("slow", { title: "Slow", steps: { build: command("(sleep 3; touch ../../../survived) & sleep 30", { timeout: "300ms" }) }, flow: ["build"] }));
  assert.match(result.out, /slow {2}failed {2}step "build" could not run/);
  // The background child held the output open: had it lived, the step would have waited for it and it would have written.
  assert.equal(existsSync(join(box.data, "survived")), false);
});

test("another process can cancel a run in the middle of a step", { timeout: 30_000 }, async (t) => {
  const box = sandbox();
  const flow = graph(box, workflow("long", { title: "Long", steps: { build: command("touch ../../../started; sleep 50", { timeout: "1m" }) }, flow: ["build"] }));
  const engine = spawn(process.execPath, [CLI, "run", "--project", "greeter", "--ticket", box.ticket("GR-31"), "--graph", flow, "--factory", box.factory, "--data", box.data], { env: clean() });
  let out = "";
  engine.stdout.on("data", (chunk) => (out += chunk));
  const exited = new Promise((resolve) => engine.on("close", resolve));
  t.after(() => void engine.kill("SIGKILL"));
  await appears(box.data, "started", t.signal);
  const { store } = library(box);
  const [run] = await store.runs();
  await store.close();
  assert.match(box.cli(["cancel", run!.runId]).out, /asked to stop/);
  await exited;
  assert.match(out, /long {2}cancelled/);
});

test("a gate nobody answers in time ends the run as needs_person", () => {
  const box = sandbox();
  const waiting = runGraph(box, workflow("ask", { title: "Ask", steps: { protect: human("Ship it?", { timeout: "1ms" }) }, flow: ["protect"] }));
  const [run] = runsIn(waiting.out);
  assert.equal(run?.state, "waiting");
  assert.match(box.cli(["gate", "answer", run!.id, "protect", "--choice", "approve"]).err, /has expired/);
  assert.match(box.cli(["run", "--resume"]).out, /ask {2}needs_person/);
});

async function agentProject(box: Sandbox) {
  const path = join(box.factory, "factory/projects/greeter.ts");
  write(box.factory, { "factory/projects/greeter.ts": readFileSync(path, "utf8").replace('workflow: "fix-and-test"', 'workflow: "agent-change"') });
  commitAll(box.factory, "feat: use agents for greeter");
}

test("an agent result that does not match its schema fails the run and keeps its cost", async () => {
  const box = sandbox();
  await agentProject(box);
  const wrong: AgentBackend = {
    run: async () => ({ output: { plan: "no summary field" }, usage: { inputTokens: 900, outputTokens: 40, costUsd: 0.01, turns: 2 } }),
  };
  const { engine, store, create } = library(box, { backends: { agent: wrong, deliver: forgeStandIn() } });
  const runId = await create("greeter", { id: "GR-32" });
  assert.equal(await engine.drive(runId), "failed");
  const [plan] = await store.steps(runId);
  assert.deepEqual([plan!.status, plan!.costUsd], ["error", 0.01]);
  assert.match((await store.events(runId)).find((e) => e.type === "step.finished")!.payload.error, /does not match its schema: .*summary/);
  await store.close();
});

test("a retried delivery finds the earlier one instead of delivering twice", async () => {
  const box = sandbox();
  write(box.factory, {
    "factory/workflows/ship.ts": `import { deliver, workflow } from "@conveyor/kernel";\nexport default workflow("ship", { title: "Ship", steps: { deliver: deliver({ timeout: "1m", retries: 1, backoff: "10ms" }) }, flow: ["deliver"] });\n`,
    "factory/projects/greeter.ts": readFileSync(join(box.factory, "factory/projects/greeter.ts"), "utf8").replace('workflow: "fix-and-test"', 'workflow: "ship"'),
  });
  commitAll(box.factory, "feat: ship");
  const forge = forgeStandIn();
  let calls = 0;
  const losesAnswer = {
    find: forge.find,
    // The change request is opened and the connection drops before the answer arrives.
    deliver: async (request: Parameters<typeof forge.deliver>[0]) => {
      calls++;
      await forge.deliver(request);
      throw new Error("socket hang up");
    },
  };
  const { engine, store, create } = library(box, { backends: { deliver: losesAnswer } });
  const runId = await create("greeter", { id: "GR-33" });
  assert.equal(await engine.drive(runId), "delivered");
  assert.deepEqual([calls, forge.delivered.size], [1, 1]);
  await store.close();
});

test("a workflow with a step kind this engine cannot run is refused before the run starts", async () => {
  const box = sandbox();
  await agentProject(box);
  const without = library(box, { backends: { agent: agentStandIn() } });
  await assert.rejects(without.create("greeter", { id: "GR-34" }), /step "deliver" is of kind deliver, which this engine cannot run yet/);
  assert.deepEqual(await without.store.runs(), [], "no run was recorded");
  // A queued run that needs a backend stays queued for an engine that has it.
  const full = library(box);
  const runId = await full.create("greeter", { id: "GR-35" });
  const warned: string[] = [];
  const again = library(box, { backends: { agent: agentStandIn() }, warn: (message) => warned.push(message) });
  assert.equal(await again.engine.drive(runId), "queued");
  assert.match(warned.join("\n"), /is left alone: step "deliver"/);
  await Promise.all([without.store.close(), full.store.close(), again.store.close()]);
});

/** Plans are held open until the expected number are running at once. */
function held(expected: number) {
  const inside: { ticket: string; release: () => void }[] = [];
  const batches: string[][] = [];
  const inner = agentStandIn();
  const backend: AgentBackend = {
    async run(request) {
      if (request.agent.name !== "planner") return inner.run(request);
      await new Promise<void>((release) => {
        inside.push({ ticket: (request.input.ticket as { id: string }).id, release });
        if (inside.length >= expected) {
          batches.push(inside.map((i) => i.ticket).sort());
          for (const call of inside.splice(0)) call.release();
          expected = 1;
        }
      });
      return inner.run(request);
    },
  };
  return { backend, batches };
}

test("the scheduler starts the most urgent ticket first, then the oldest", async () => {
  const box = sandbox();
  await agentProject(box);
  const { backend, batches } = held(1);
  const { engine, store, create } = library(box, { backends: { agent: backend, deliver: forgeStandIn() } });
  await create("greeter", { id: "older", priority: 3 });
  await create("greeter", { id: "newer", priority: 3 });
  await create("greeter", { id: "urgent", priority: 1 });
  await new Scheduler(engine, { concurrency: 1 }).drain();
  assert.deepEqual(batches, [["urgent"], ["older"], ["newer"]]);
  await store.close();
});

// Intent: FOUN-124, part revisions-first - revisions and catch-ups go before new tickets of the same priority.
test("at one priority a revision or catch-up starts before an older new ticket", async () => {
  const box = sandbox();
  await agentProject(box);
  const { backend, batches } = held(1);
  const { engine, store, create } = library(box, { backends: { agent: backend, deliver: forgeStandIn() } });
  const head = git(join(box.base, "greeter"), "rev-parse", "HEAD");
  await create("greeter", { id: "new", priority: 3 });
  await create("greeter", { id: "revision", priority: 3, revise: { head, round: 1 } });
  await create("greeter", { id: "catch-up", priority: 3, revise: { head, round: 1, catchUp: "agent" } });
  await create("greeter", { id: "urgent", priority: 1 });
  await new Scheduler(engine, { concurrency: 1 }).drain();
  assert.deepEqual(batches, [["urgent"], ["revision"], ["catch-up"], ["new"]]);
  await store.close();
});

test("a project's limit leaves room for another project's run", async () => {
  const box = sandbox();
  await agentProject(box);
  const greeter = join(box.factory, "factory/projects/greeter.ts");
  write(box.factory, {
    "factory/projects/greeter.ts": readFileSync(greeter, "utf8").replace("labels:", "limits: { concurrent: 1 },\n  labels:"),
    "factory/projects/slugs.ts": `import { project } from "@conveyor/kernel";\nexport default project("slugs", { repo: "../greeter", environment: "node-24", gates: [{ name: "test", run: "env -u NODE_TEST_CONTEXT node --test" }], workflow: "agent-change" });\n`,
  });
  commitAll(box.factory, "feat: a second project, and one run at a time for greeter");
  const { backend, batches } = held(2);
  const { engine, store, create } = library(box, { backends: { agent: backend, deliver: forgeStandIn() } });
  await create("greeter", { id: "greeter-1", priority: 1 });
  await create("greeter", { id: "greeter-2", priority: 1 });
  await create("slugs", { id: "slugs-1", priority: 3 });
  const states = await new Scheduler(engine, { concurrency: 2 }).drain();
  assert.deepEqual(batches[0], ["greeter-1", "slugs-1"]);
  assert.deepEqual([...states.values()], ["delivered", "delivered", "delivered"]);
  assert.equal(git(join(box.base, "greeter"), "status", "--porcelain"), "", "runs never touch the target repository");
  await store.close();
});

// Intent: "a run submitted while the scheduler is finishing its last pass is driven at once". The reads of the run
// list are the pass that drives the first run, the pass that finds nothing left, and the last look for parked runs.
test("a run submitted during any of the scheduler's reads of the run list is driven", { timeout: 30_000 }, async () => {
  const box = sandbox();
  await agentProject(box);
  for (const nth of [1, 2, 3]) {
    const forge = forgeStandIn();
    const second = Promise.withResolvers<void>();
    const { engine, store, create } = library(box, {
      backends: {
        agent: agentStandIn(),
        deliver: {
          find: forge.find,
          async deliver(request) {
            if (request.ticket.id === `second-${nth}`) second.resolve();
            return forge.deliver(request);
          },
        },
      },
    });
    const runIds = [await create("greeter", { id: `first-${nth}` }), await create("greeter", { id: `second-${nth}` })];
    const scheduler = new Scheduler(engine);
    const runs = store.runs.bind(store);
    let reads = 0;
    store.runs = async () => {
      const rows = await runs();
      if (++reads === nth) scheduler.submit(runIds[1]!);
      return rows;
    };
    scheduler.submit(runIds[0]!);
    await second.promise;
    for (const runId of runIds) {
      await scheduler.settled(runId);
      assert.equal((await store.run(runId))!.state, "delivered", `submitted during read ${nth}`);
    }
    await store.close();
  }
});
