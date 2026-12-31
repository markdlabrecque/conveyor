// Intent: CNV-156 - a run that stops for a cause no written rule knows is explained once, as it ends, by the diagnoser
// (a stand-in model here). Its lines are kept as run.diagnosed and shown in place of the fallback; any failure leaves the
// fallback and the same end. Known causes, cancels and runs whose bundle has no diagnoser make no call.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  diagnose, diagnosisLines, explainInput, factsOf, fallback, fitted, LINE_MAX, replay, type AgentBackend, type Event, type Json,
} from "@conveyor/kernel";
import { agentStandIn, forgeStandIn, library, type DiagnoserPlay } from "./stand-ins.ts";
import { commitAll, sandbox, write, type Sandbox } from "./support.ts";

const ANSWER = { what: ["The change script stopped with an error of its own.", "It ran out of widgets."], fix: ["Give the script more widgets, then retry the run."] };

function withDiagnoser(box: Sandbox): void {
  write(box.factory, {
    "factory/agents/diagnoser.ts": `import { defineAgent, file } from "@conveyor/kernel";
export const diagnoser = defineAgent("diagnoser", { model: "claude-sonnet-5-5", prompt: file("diagnoser.md"), tools: [], limits: { turns: 3, minutes: 5 } });
`,
    "factory/agents/diagnoser.md": "Ticket {{ticket.id}}: {{ticket.title}}\nStep {{step}}: {{reason}}\n{{error}}\n{{output}}\n",
  });
  commitAll(box.factory, "chore: add the diagnoser");
}

/** The greeter project on the agent workflow. */
function onAgents(box: Sandbox): void {
  const file = join(box.factory, "factory/projects/greeter.ts");
  write(box.factory, { "factory/projects/greeter.ts": readFileSync(file, "utf8").replace('workflow: "fix-and-test"', 'workflow: "agent-change"') });
  commitAll(box.factory, "chore: greeter on agents");
}

/** A run of the command workflow whose change script ends as `change` says, with the diagnoser playing `play`. */
async function ran(change: string, play: DiagnoserPlay, options: { diagnoser?: boolean; diagnosisMs?: number } = {}) {
  const box = sandbox();
  if (options.diagnoser !== false) withDiagnoser(box);
  box.scripts(change);
  const asked: { [k: string]: Json }[] = [];
  const warnings: string[] = [];
  const { store, engine, create } = library(box, {
    backends: { agent: agentStandIn({ ...play, asked }), deliver: forgeStandIn() }, warn: (m) => warnings.push(m), ...(options.diagnosisMs && { diagnosisMs: options.diagnosisMs }),
  });
  const runId = await create("greeter", { id: "GR-56", body: "Trim the title. Secret body text." });
  const state = await engine.drive(runId);
  const events = await store.events(runId);
  return { box, store, engine, runId, state, events, asked, warnings };
}

const UNKNOWN = "echo 'the frobnicator ran out of widgets'; exit 3";

test("an unknown cause gets the model's lines in the journal, diagnose(), the comment form and the CLI", { timeout: 60_000 }, async () => {
  const { box, runId, state, events, asked } = await ran(UNKNOWN, { answer: ANSWER });
  assert.equal(state, "failed");
  assert.equal(asked.length, 1);
  const types = events.map((e) => e.type);
  const told = events.find((e) => e.type === "run.diagnosed")!;
  assert.ok(told, "a run.diagnosed event");
  assert.equal(types.indexOf("run.diagnosed") + 1, types.indexOf("run.finished"), types.join(" "));
  assert.equal(told.payload.model, "claude-sonnet-5-5");
  assert.deepEqual(told.payload.usage, { inputTokens: 300, outputTokens: 40, costUsd: 0.003, turns: 1 });
  assert.deepEqual(diagnose(events), ANSWER);
  assert.deepEqual(diagnosisLines(diagnose(events)!, "bold"), ["**What happened**", "", ...ANSWER.what.map((l) => `- ${l}`), "", "**Possible fix**", "", `- ${ANSWER.fix[0]}`]);
  const cli = box.cli(["cancel", runId]);
  assert.equal(cli.code, 0, cli.err);
  assert.ok(cli.out.includes(diagnosisLines(ANSWER, "plain").join("\n")), cli.out);
  assert.deepEqual(asked[0], explainInput(factsOf(events)!, { id: "GR-56", title: "Trim spaces from slugs" }));
});

test("a known cause makes no model call and keeps the rule's lines", { timeout: 60_000 }, async () => {
  const gate = await ran("echo 'export const slug = (t) => t;' > slug.js", { answer: ANSWER });
  assert.equal(gate.state, "needs_person");
  assert.deepEqual(gate.asked, []);
  assert.match(diagnose(gate.events)!.what[0]!, /the gate test still fails/);

  const box = sandbox();
  withDiagnoser(box);
  onAgents(box);
  const asked: { [k: string]: Json }[] = [];
  const stand = agentStandIn({ answer: ANSWER, asked });
  const agent: AgentBackend = {
    run: async (request) => {
      if (request.agent.name === "planner") throw new Error("the agent reached its limit of 60 turns");
      return stand.run(request);
    },
  };
  const { store, engine, create } = library(box, { backends: { agent, deliver: forgeStandIn() } });
  const runId = await create("greeter", { id: "GR-57" });
  assert.equal(await engine.drive(runId), "failed");
  assert.deepEqual(asked, []);
  assert.match(diagnose(await store.events(runId))!.what[0]!, /limit of 60 turns/);
});

test("a failing, silent or unusable model leaves the fallback and the same end", { timeout: 60_000 }, async () => {
  const plain = await ran(UNKNOWN, {}, { diagnoser: false });
  const end = (events: Event[]) => events.findLast((e) => e.type === "run.finished")!.payload;
  const silent = (signal: AbortSignal) => new Promise<Json>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  for (const answer of [undefined, silent, {}, { what: ["Only half."] }, { what: 3, fix: ["x"] }] as DiagnoserPlay["answer"][]) {
    const run = await ran(UNKNOWN, answer === undefined ? {} : { answer }, { diagnosisMs: 300 });
    assert.equal(run.asked.length, 1);
    assert.equal(run.state, "failed");
    assert.deepEqual(end(run.events).reason, end(plain.events).reason);
    assert.equal(end(run.events).state, "failed");
    assert.ok(!run.events.some((e) => e.type === "run.diagnosed"));
    assert.deepEqual(diagnose(run.events), fallback(factsOf(run.events)!));
    assert.match(run.warnings.join("\n"), /no diagnosis was made/);
  }
});

test("paths and secrets are taken out of what the model is given and of what it answers", { timeout: 60_000 }, async () => {
  const token = `ghp_${"a1B2".repeat(9)}`;
  const long = "x".repeat(9000);
  const answer = {
    what: [`It read /home/pat/.config/app.json with ${token}.`, "y ".repeat(200), "A third line."],
    fix: ["Put the token in the project's secrets.", "Then retry.", "And a third."],
  };
  const { asked, events } = await ran(`echo ${long}; echo 'failed at /home/pat/work/app.js with ${token}'; exit 4`, { answer });
  const given = JSON.stringify(asked[0]);
  assert.doesNotMatch(given, /\/home\/pat|ghp_/);
  assert.doesNotMatch(given, /Secret body text/);
  assert.match(given, /redacted/);
  assert.ok((asked[0]!.inputs as { output: string }).output.length <= 8000);
  const shown = diagnose(events)!;
  assert.equal(shown.what.length, 2);
  assert.equal(shown.fix.length, 2);
  for (const line of [...shown.what, ...shown.fix]) {
    assert.ok(line.length <= LINE_MAX, line);
    assert.doesNotMatch(line, /\/home\/pat|ghp_/);
  }
  assert.equal(fitted({ what: "One.", fix: "Two." })?.what[0], "One.");
});

test("no diagnoser, a cancel on request and stopAfter make no call", { timeout: 60_000 }, async () => {
  const none = await ran(UNKNOWN, { answer: ANSWER }, { diagnoser: false });
  assert.equal(none.state, "failed");
  assert.deepEqual(none.asked, []);
  assert.equal((await none.engine.bundle(none.runId)).diagnoser, undefined);

  const box = sandbox();
  withDiagnoser(box);
  onAgents(box);
  const asked: { [k: string]: Json }[] = [];
  const { engine, create } = library(box, { backends: { agent: agentStandIn({ answer: ANSWER, asked }), deliver: forgeStandIn() } });
  const cancelled = await create("greeter", { id: "GR-58", labels: [] });
  assert.equal((await engine.bundle(cancelled)).diagnoser?.name, "diagnoser");
  assert.equal(await engine.cancel(cancelled), "cancelled");
  const stopped = await create("greeter", { id: "GR-59", labels: ["stays-broken"] });
  assert.equal(await engine.drive(stopped, { stopAfter: { agent: "implementer", visit: 1 } }), "cancelled");
  assert.deepEqual(asked, []);
});

test("an old journal keeps the fallback, and a diagnosed run replays with no difference", { timeout: 60_000 }, async () => {
  const old = [
    { type: "run.manifest", payload: { manifest: { project: "greeter" } } },
    { type: "step.finished", step: "implement", payload: { visit: 1, final: true, kind: "command", status: "failed", output: { exitCode: 3, output: "boom" } } },
    { type: "run.finished", payload: { state: "failed", reason: 'step "implement" failed' } },
  ].map((e, i) => ({ runId: "r-old", seq: i + 1, at: i, step: null, attempt: null, ...e }) as Event);
  assert.deepEqual(diagnose(old), fallback(factsOf(old)!));

  const { engine, runId } = await ran(UNKNOWN, { answer: ANSWER });
  assert.equal((await replay(engine, runId)).difference, null);
});

test("a token or path across the 8,000-character cut is redacted before the cut", { timeout: 60_000 }, async () => {
  const token = `ghp_${"a1B2".repeat(9)}`;
  // the token starts 10 characters before the cut point, so only its tail would stay if cut first
  const { asked } = await ran(`printf '%s' "${token}" ; printf '%s\\n' "$(head -c 7980 /dev/zero | tr '\\0' x) /home/pat/work/app.js"; exit 4`, {});
  const given = JSON.stringify(asked[0]);
  assert.doesNotMatch(given, /ghp_|a1B2a1B2|pat\/work|\/home\/pat/);
});
