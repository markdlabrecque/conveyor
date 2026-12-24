// A run of one agent step in a real run container, driven through the library.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Agents, type ClaudeCodeOptions, type PiOptions } from "@conveyor/agent";
import {
  type AgentBackend, type AgentPicture,
  agent, defineAgent, Engine, gate, loadDefinitions, SqliteJournal, workflow, type Event, type Executor, type GateCommand, type Limits, type Schema,
} from "@conveyor/kernel";
import { DockerExecutor, type DockerExecutorOptions } from "@conveyor/sandbox";
import { git, sandbox, type Sandbox } from "../../kernel/test/support.ts";

export { git, sandbox };

const STAND_IN = fileURLToPath(new URL("stand-in-api.mjs", import.meta.url));
export const CREDENTIAL = "sk-stand-in-7c3e91";
const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).trim();

export interface Turn {
  tool?: string; input?: object; text?: string; hang?: boolean;
  /** Answers with this error status instead of a message. */
  status?: number; type?: string; message?: string; headers?: { [name: string]: string };
}
export interface Asked { authorization: string; userAgent?: string; body: { model: string; messages: unknown[]; system: unknown } }

export interface AgentRun {
  prompt?: string;
  tools?: string[];
  mcp?: string[];
  limits?: Partial<Limits>;
  model?: string;
  schema?: Schema;
  /** Gates run before the agent. */
  gates?: GateCommand[];
  continues?: number;
  atTurnLimit?: string;
  backend?: "claude-code" | "pi";
}

export const Change = { type: "object", required: ["summary"], properties: { summary: { type: "string" } }, additionalProperties: false };

export function graph(spec: AgentRun = {}) {
  const definition = defineAgent("implementer", {
    model: spec.model ?? "claude-haiku-5-5",
    prompt: { file: "inline.md", text: spec.prompt ?? "Ticket {{ticket.id}}: {{ticket.body}}" },
    tools: spec.tools ?? ["Read", "Edit", "Write", "Bash"],
    mcp: spec.mcp ?? [],
    limits: { turns: 8, minutes: 3, ...spec.limits },
    ...(spec.atTurnLimit !== undefined && { atTurnLimit: spec.atTurnLimit }),
    ...(spec.backend && { backend: spec.backend }),
  });
  const implement = agent(definition, { out: spec.schema ?? Change, ...(spec.continues !== undefined && { continues: spec.continues }) });
  if (spec.gates) return workflow("probe", { title: "Probe", steps: { before: gate(spec.gates, { timeout: "1m" }), implement }, flow: ["before", "implement"] });
  return workflow("probe", { title: "Probe", steps: { implement }, flow: ["implement"] });
}

/** Puts the stand-in on each run's outside network, and reads what it was asked before the run is removed. */
export function withStandIn(executor: DockerExecutor, turns: Turn[], seen: Asked[]): Executor {
  return {
    describe: (environment) => executor.describe(environment),
    sweep: () => executor.sweep(),
    async prepare(run) {
      const workspace = await executor.prepare(run);
      const name = `conveyor-stand-in-${run.runId}`;
      docker("run", "--detach", "--name", name, "--network", `conveyor-${run.runId}-external`, "--network-alias", "stand-in",
        "--env", `SCRIPT=${JSON.stringify(turns)}`, "node:24-slim", "node", "--input-type=module", "--eval", readFileSync(STAND_IN, "utf8"));
      docker("exec", name, "node", "-e", `(async()=>{for(;;){try{await fetch("http://127.0.0.1:8080/seen");return}catch{await new Promise(r=>setTimeout(r,50))}}})()`);
      const dispose = workspace.dispose.bind(workspace);
      workspace.dispose = async () => {
        try {
          seen.push(...JSON.parse(docker("exec", name, "node", "-e", `fetch("http://127.0.0.1:8080/seen").then(r=>r.text()).then(t=>process.stdout.write(t))`)) as Asked[]);
        } finally {
          // Also when the stand-in has died: it would hold the run's network open.
          docker("rm", "--force", name);
          await dispose();
        }
      };
      return workspace;
    },
  };
}

export interface Ran {
  box: Sandbox;
  engine: Engine;
  runId: string;
  state: string;
  /** What the model API was asked, request by request. */
  asked: Asked[];
  finished: Event["payload"];
  transcript: string;
}

/** Hands the agent pictures, as the engine does from a browser step's result. */
const withPictures = (backend: AgentBackend, pictures?: AgentPicture[]): AgentBackend =>
  pictures ? { run: (request) => backend.run({ ...request, pictures }) } : backend;

export async function run(
  options: { pictures?: AgentPicture[]; turns?: Turn[]; spec?: AgentRun; box?: Sandbox; backend?: ClaudeCodeOptions & { pi?: PiOptions }; model?: DockerExecutorOptions["model"] },
): Promise<Ran> {
  const box = options.box ?? sandbox();
  const asked: Asked[] = [];
  const docked = new DockerExecutor({
    model: options.model ?? { upstream: "http://stand-in:8080", header: "authorization", value: CREDENTIAL },
  });
  const engine = new Engine({
    store: new SqliteJournal(join(box.data, "journal.sqlite")),
    dataDir: box.data,
    executor: options.turns ? withStandIn(docked, options.turns, asked) : docked,
    backends: { agent: withPictures(new Agents(options.backend), options.pictures) },
  });
  const loaded = await loadDefinitions(box.factory);
  const runId = await engine.createRun({
    loaded, root: box.factory, project: "greeter", graph: graph(options.spec),
    ticket: { id: "AG-1", title: "Trim spaces from slugs", body: "A title with two spaces makes a double dash.", comments: [], labels: [], priority: 2 },
  });
  const state = await engine.drive(runId);
  const events = await engine.store.events(runId);
  const finished = events.findLast((e) => e.type === "step.finished")?.payload ?? {};
  const name = finished.artifacts?.transcript;
  return { box, engine, runId, state, asked, finished, transcript: name ? await engine.artifacts.read(runId, name) : "" };
}
