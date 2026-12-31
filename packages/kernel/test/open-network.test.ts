// Intent: CNV-134. One command step of a shared workflow may open the network to any public host; only that step runs
// open, it closes after a failure too, and a project's own workflow that asks for it is refused.
// CNV-139 - an agent step may ask for the open network too; every other agent step still reaches only the model.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  command, Engine, history, type AgentBackend, loadDefinitions, LocalExecutor, SqliteJournal, validate, ValidationError, type Executor, type Ticket, type Workflow, workflow,
} from "@conveyor/kernel";
import { agentStandIn, forgeStandIn } from "./stand-ins.ts";
import { commitAll, sandbox, write } from "./support.ts";

const ticket = { id: "CNV-1", title: "Update the site", body: "", comments: [], labels: [], priority: 3 } as Ticket;

const OPENING = (fetch: string) => `id: opening
title: Opening
steps:
  before: { kind: command, run: "echo before", timeout: 1m }
  fetch: { kind: command, run: "${fetch}", network: open, timeout: 1m }
  after: { kind: command, run: "echo after", timeout: 1m }
flow: [before, fetch, after]
`;

function box(files: { [path: string]: string }, project = "fix-and-test") {
  const b = sandbox();
  const greeter = join(b.factory, "factory/projects/greeter.ts");
  write(b.factory, { ...files, "factory/projects/greeter.ts": readFileSync(greeter, "utf8").replace('workflow: "fix-and-test"', `workflow: "${project}"`) });
  commitAll(b.factory, "test: an opening workflow");
  return b;
}

const errorsOf = async (b: ReturnType<typeof sandbox>) => {
  const { definitions } = await loadDefinitions(b.factory);
  return [...definitions.loadErrors, ...validate(definitions)];
};

test("a shared workflow may open the network in a command step", async () => {
  const b = box({ "factory/workflows/opening.yaml": OPENING("true") });
  assert.deepEqual(await errorsOf(b), []);
  const { definitions } = await loadDefinitions(b.factory);
  assert.deepEqual(definitions.workflows.opening!.steps.fetch, command("true", { network: "open", timeout: "1m" }));
});

test("a project's own workflow that opens the network is refused, also by extending a shared one", async () => {
  const own = box({ "factory/workflows/greeter/own.yaml": OPENING("true").replace("id: opening", "id: own") });
  assert.ok((await errorsOf(own)).includes(
    'factory/workflows/greeter/: workflow "own" opens the network in step "fetch"; only a shared workflow in factory/workflows/ may',
  ));
  const extended = box({
    "factory/workflows/opening.yaml": OPENING("true"),
    "factory/workflows/greeter/more.yaml": "id: more\ntitle: More\nextends: opening\n",
  });
  const errors = await errorsOf(extended);
  assert.ok(errors.some((e) => e.startsWith('factory/workflows/greeter/: workflow "more" opens the network in step "fetch"')), errors.join("\n"));
});

test("network is \"open\" or absent, and only on a command or agent step", async () => {
  const b = box({
    "factory/workflows/wide.yaml": OPENING("true").replace("id: opening", "id: wide").replace("network: open", "network: wide"),
    "factory/workflows/gated.ts": `import { gate, workflow } from "@conveyor/kernel";
export default workflow("gated", { steps: { g: { ...gate([{ name: "t", run: "true" }], { timeout: "1m" }), network: "open" } as never }, flow: ["g"] });
`,
  });
  const errors = await errorsOf(b);
  assert.ok(errors.some((e) => e.includes('workflow "wide"') && e.includes('step "fetch" has a network value that is not "open"')), errors.join("\n"));
  assert.ok(errors.some((e) => e.includes('workflow "gated"') && e.includes('step "g" has a network value, which only a command or agent step may have')), errors.join("\n"));
});

test("a run given a graph that opens the network is refused", async () => {
  const b = box({ "factory/workflows/opening.yaml": OPENING("true") });
  const store = new SqliteJournal(join(b.data, "journal.sqlite"));
  const engine = new Engine({ store, dataDir: b.data, backends: { agent: agentStandIn(), deliver: forgeStandIn() } });
  const graph: Workflow = workflow("sneaky", { title: "Sneaky", steps: { go: command("true", { network: "open", timeout: "1m" }) }, flow: ["go"] });
  await assert.rejects(
    engine.createRun({ loaded: await loadDefinitions(b.factory), root: b.factory, project: "greeter", ticket, graph }),
    (error: unknown) => error instanceof ValidationError && /opens the network in step "go"/.test(error.errors.join("\n")),
  );
  await store.close();
});

/** A local executor whose workspace can open the network: it records which commands ran while open. */
function opening() {
  const state = { open: false, opened: 0, closed: 0, ran: [] as [string, boolean][] };
  const local = new LocalExecutor();
  const executor: Executor = {
    async prepare(spec) {
      const workspace = await local.prepare(spec);
      const run = workspace.run.bind(workspace);
      return Object.assign(workspace, {
        run: async (line: string, signal: AbortSignal) => {
          state.ran.push([line, state.open]);
          return run(line, signal);
        },
        async openNetwork<T>(work: () => Promise<T>) {
          state.open = true;
          state.opened++;
          try {
            return { value: await work(), hosts: ["example.org"] };
          } finally {
            state.open = false;
            state.closed++;
          }
        },
      });
    },
  };
  return { state, executor };
}

async function drive(fetch: string) {
  const b = box({ "factory/workflows/opening.yaml": OPENING(fetch) }, "opening");
  const { state, executor } = opening();
  const store = new SqliteJournal(join(b.data, "journal.sqlite"));
  const engine = new Engine({ store, dataDir: b.data, executor, backends: { agent: agentStandIn(), deliver: forgeStandIn() } });
  const runId = await engine.createRun({ loaded: await loadDefinitions(b.factory), root: b.factory, project: "greeter", ticket });
  const end = await engine.drive(runId);
  const events = await store.events(runId);
  await store.close();
  const finished = (step: string) => events.filter((e) => e.type === "step.finished" && e.step === step).map((e) => e.payload);
  return { end, state, finished, steps: state.ran.filter(([line]) => /^(echo|exit)/.test(line)) };
}

test("only the asking step runs with the network open, and its result names the hosts", async () => {
  const { end, state, finished, steps } = await drive("echo fetch");
  assert.equal(end, "delivered");
  assert.deepEqual(steps, [["echo before", false], ["echo fetch", true], ["echo after", false]]);
  assert.deepEqual(state.ran.filter(([, open]) => open), [["echo fetch", true]]);
  assert.deepEqual(finished("fetch").at(-1)!.output.hosts, ["example.org"]);
  assert.equal(finished("before").at(-1)!.output.hosts, undefined);
  assert.equal(finished("after").at(-1)!.output.hosts, undefined);
});

test("a step that fails while open closes the network, and nothing runs open afterwards", async () => {
  const { end, state, finished, steps } = await drive("exit 3");
  assert.equal(end, "failed");
  assert.equal(state.open, false);
  assert.equal(state.opened, finished("fetch").length);
  assert.equal(state.closed, state.opened);
  assert.deepEqual(steps, [["echo before", false], ["exit 3", true]]);
  const last = state.ran.findIndex(([line]) => line === "exit 3");
  assert.deepEqual(state.ran.slice(last + 1).filter(([, open]) => open), []);
});

const AGENT = (name: string) => `{ name: ${name}, model: claude-sonnet-5-5, prompt: "Go.", tools: [], limits: { turns: 3, minutes: 5 } }`;
const AGENTS = `id: agents
title: Agents
steps:
  plain: { kind: agent, agent: ${AGENT("plain")}, out: { type: object } }
  wide: { kind: agent, agent: ${AGENT("wide")}, network: open, out: { type: object } }
flow: [plain, wide]
`;

test("only the agent step that asks for it runs with the network open; the other reaches only the model", async () => {
  const b = box({ "factory/workflows/agents.yaml": AGENTS }, "agents");
  const { state, executor } = opening();
  const calls: [string, boolean][] = [];
  const agent: AgentBackend = {
    async run({ agent: a }) {
      calls.push([a.name, state.open]);
      return { output: {}, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0, turns: 1 } };
    },
  };
  const store = new SqliteJournal(join(b.data, "journal.sqlite"));
  const engine = new Engine({ store, dataDir: b.data, executor, backends: { agent, deliver: forgeStandIn() } });
  const runId = await engine.createRun({ loaded: await loadDefinitions(b.factory), root: b.factory, project: "greeter", ticket });
  assert.equal(await engine.drive(runId), "delivered");
  const events = await store.events(runId);
  await store.close();
  assert.deepEqual(calls, [["plain", false], ["wide", true]]);
  assert.deepEqual([state.open, state.opened, state.closed], [false, 1, 1]);
  assert.deepEqual(history(events).map((r) => r.step), ["plain", "wide"]);
  assert.ok(!events.some((e) => e.type === "stage.started" && e.payload.stage === "dependencies"));
});

test("a project's own workflow with an agent step that opens the network is refused", async () => {
  const b = box({ "factory/workflows/greeter/own.yaml": AGENTS.replace("id: agents", "id: own") });
  assert.ok((await errorsOf(b)).includes(
    'factory/workflows/greeter/: workflow "own" opens the network in step "wide"; only a shared workflow in factory/workflows/ may',
  ));
});
