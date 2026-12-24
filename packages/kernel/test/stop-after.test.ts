// Intent: the one-role bench ends a run right after one agent's call is recorded and keeps that step's commit, so a role
// can be measured alone from a fixed start. The engine, git and the workflow are real; the model is the kernel's stand-in.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { finals } from "@conveyor/kernel";
import { agentStandIn, forgeStandIn, library } from "./stand-ins.ts";
import { commitAll, git, sandbox, write, type Sandbox } from "./support.ts";

async function agentProject(box: Sandbox) {
  const path = join(box.factory, "factory/projects/greeter.ts");
  write(box.factory, { "factory/projects/greeter.ts": readFileSync(path, "utf8").replace('workflow: "fix-and-test"', 'workflow: "agent-change"') });
  commitAll(box.factory, "feat: use agents for greeter");
}

test("a run stopped after the implementer's first call ends cancelled with that step recorded and its commit kept, and nothing later runs", async () => {
  const box = sandbox();
  await agentProject(box);
  const { engine, store, create } = library(box, { backends: { agent: agentStandIn(), deliver: forgeStandIn() } });
  const runId = await create("greeter", { id: "GR-40" });
  assert.equal(await engine.drive(runId, { stopAfter: { agent: "implementer", visit: 1 } }), "cancelled");
  const events = await store.events(runId);
  const done = finals(events);
  assert.equal(done.at(-1)!.step, "implement");
  assert.deepEqual(done.map((e) => e.step).filter((s) => ["review", "deliver"].includes(s!)), []);
  assert.equal((await store.run(runId))!.reason, "stopped after call 1 of implementer");
  // The commit the step made is in the run's repository, with the implementer's file.
  const ref = done.at(-1)!.payload.ref as string;
  assert.equal(git(join(box.data, "runs", runId, "workspace"), "show", `${ref}:slug.js`).includes("replace"), true);
  await store.close();
});

test("a stop on the implementer's second call lets the first run and ends right after the second, keeping its fixed commit", async () => {
  const box = sandbox();
  await agentProject(box);
  const { engine, store, create } = library(box, { backends: { agent: agentStandIn(), deliver: forgeStandIn() } });
  // "breaks" makes the first implementer call leave a failing slug.js, so the run sends the implementer back once.
  const runId = await create("greeter", { id: "GR-42", labels: ["breaks"] });
  assert.equal(await engine.drive(runId, { stopAfter: { agent: "implementer", visit: 2 } }), "cancelled");
  const done = finals(await store.events(runId));
  // The workflow's second implementer call is its fix step.
  assert.deepEqual(done.map((e) => e.step).filter((st) => ["implement", "fix"].includes(st!)), ["implement", "fix"]);
  assert.equal(done.at(-1)!.step, "fix");
  assert.equal((await store.run(runId))!.reason, "stopped after call 2 of implementer");
  const ref = done.at(-1)!.payload.ref as string;
  assert.equal(git(join(box.data, "runs", runId, "workspace"), "show", `${ref}:slug.js`).includes("replace"), true);
  await store.close();
});

test("a call number the run never reaches stops nothing: the run goes on to its own end", async () => {
  const box = sandbox();
  await agentProject(box);
  const { engine, store, create } = library(box, { backends: { agent: agentStandIn(), deliver: forgeStandIn() } });
  const runId = await create("greeter", { id: "GR-41" });
  assert.equal(await engine.drive(runId, { stopAfter: { agent: "implementer", visit: 3 } }), "delivered");
  await store.close();
});
