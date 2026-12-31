// Intent: CNV-157 - the model call that explains an unfamiliar failure counts in the run's totals and in the day's spend,
// without being a step; once the daily cap is reached no call is made and the general fallback shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { diagnose, factsOf, fallback, runFigures, stats, type Event, type Json } from "@conveyor/kernel";
import { agentStandIn, forgeStandIn, library } from "./stand-ins.ts";
import { commitAll, sandbox, write } from "./support.ts";

const ANSWER = { what: ["The change script stopped with an error of its own."], fix: ["Give the script more widgets, then retry the run."] };
const UNKNOWN = "echo 'the frobnicator ran out of widgets'; exit 3";
const CALL = { inputTokens: 300, outputTokens: 40, costUsd: 0.003 };

/** A library on the command workflow whose change script fails for a cause no rule knows, with or without a diagnoser. */
function setUp(options: { diagnoser?: boolean; dailyCapUsd?: number } = {}) {
  const box = sandbox();
  if (options.diagnoser !== false) {
    write(box.factory, {
      "factory/agents/diagnoser.ts": `import { defineAgent, file } from "@conveyor/kernel";
export const diagnoser = defineAgent("diagnoser", { model: "claude-sonnet-5-5", prompt: file("diagnoser.md"), tools: [], limits: { turns: 3, minutes: 5 } });
`,
      "factory/agents/diagnoser.md": "Ticket {{ticket.id}}: {{ticket.title}}\nStep {{step}}: {{reason}}\n{{error}}\n{{output}}\n",
    });
    commitAll(box.factory, "chore: add the diagnoser");
  }
  box.scripts(UNKNOWN);
  const asked: { [k: string]: Json }[] = [];
  const warnings: string[] = [];
  const lib = library(box, {
    backends: { agent: agentStandIn({ answer: ANSWER, asked }), deliver: forgeStandIn() }, warn: (m) => warnings.push(m),
    ...(options.dailyCapUsd !== undefined && { dailyCapUsd: options.dailyCapUsd }),
  });
  return { ...lib, asked, warnings };
}

const near = (got: number | null, want: number) => assert.ok(got !== null && Math.abs(got - want) < 1e-9, `${got} is not ${want}`);
const end = (events: Event[]) => events.findLast((e) => e.type === "run.finished")!.payload;

test("the diagnosis call's cost and tokens are in the run's totals and the day's spend, but it is no step", { timeout: 60_000 }, async () => {
  const { store, engine, create, asked } = setUp();
  const runId = await create("greeter", { id: "GR-60" });
  assert.equal(await engine.drive(runId), "failed");
  assert.equal(asked.length, 1);
  const steps = await store.steps(runId);
  const stepSum = (key: "costUsd" | "inputTokens" | "outputTokens") => steps.reduce((a, s) => a + s[key], 0);
  const check = async () => {
    assert.deepEqual((await store.run(runId))!.outsideSteps, CALL);
    near(await store.spent(0), stepSum("costUsd") + CALL.costUsd);
    const [figures] = await runFigures(store);
    near(figures!.costUsd, stepSum("costUsd") + CALL.costUsd);
    near(figures!.inputTokens, stepSum("inputTokens") + CALL.inputTokens);
    near(figures!.outputTokens, stepSum("outputTokens") + CALL.outputTokens);
    const all = await stats(store);
    near(all.runs[0]!.metrics.costUsd, stepSum("costUsd") + CALL.costUsd);
    near(all.runs[0]!.metrics.inputTokens, stepSum("inputTokens") + CALL.inputTokens);
    near(all.spentLast24hUsd, stepSum("costUsd") + CALL.costUsd);
    const byStep = await stats(store, ["step"]);
    assert.ok(!byStep.steps.some((r) => r.group.step === "diagnoser"), JSON.stringify(byStep.steps.map((r) => r.group)));
    assert.ok(!(await store.steps()).some((s) => s.step === "diagnoser"));
    assert.equal((await store.steps()).length, steps.length);
  };
  await check();
  await store.rebuild();
  await check();
});

test("with the daily cap reached no call is made, the fallback shows and the run ends the same", { timeout: 60_000 }, async () => {
  const plain = setUp({ diagnoser: false });
  const plainId = await plain.create("greeter", { id: "GR-61" });
  assert.equal(await plain.engine.drive(plainId), "failed");
  const plainEnd = end(await plain.store.events(plainId));

  const { store, engine, create, asked, warnings } = setUp({ dailyCapUsd: 0.002 });
  const first = await create("greeter", { id: "GR-62" });
  assert.equal(await engine.drive(first), "failed");
  assert.equal(asked.length, 1);
  near(await store.spent(0), CALL.costUsd);

  const second = await create("greeter", { id: "GR-63" });
  assert.equal(await engine.drive(second), "failed");
  assert.equal(asked.length, 1, "no second call");
  const events = await store.events(second);
  assert.ok(!events.some((e) => e.type === "run.diagnosed"));
  assert.deepEqual(diagnose(events), fallback(factsOf(events)!));
  assert.equal(end(events).state, plainEnd.state);
  assert.equal(end(events).reason, plainEnd.reason);
  assert.match(warnings.join("\n"), /no diagnosis was made: the daily cap of \$0\.002 is reached/);
  assert.equal((await store.run(second))!.outsideSteps, undefined);
  near(await store.spent(0), CALL.costUsd);
});

test("a run with no diagnosis call reports the plain step sums", { timeout: 60_000 }, async () => {
  const { store, engine, create, asked } = setUp({ diagnoser: false });
  const runId = await create("greeter", { id: "GR-64" });
  assert.equal(await engine.drive(runId), "failed");
  assert.equal(asked.length, 0);
  assert.equal((await store.run(runId))!.outsideSteps, undefined);
  const steps = await store.steps(runId);
  const cost = steps.reduce((a, s) => a + s.costUsd, 0);
  near((await runFigures(store))[0]!.costUsd, cost);
  near((await runFigures(store))[0]!.inputTokens, steps.reduce((a, s) => a + s.inputTokens, 0));
  near((await stats(store)).runs[0]!.metrics.costUsd, cost);
  near(await store.spent(0), cost);
});
