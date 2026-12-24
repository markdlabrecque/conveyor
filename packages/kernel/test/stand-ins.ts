// Stand-ins for the step kinds later pieces implement. They edit the real
// workspace; only the model and the forge are replaced.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Engine, loadDefinitions, SqliteJournal, type AgentBackend, type Backends, type Deliverer, type Delivery, type Ticket } from "@conveyor/kernel";
import { SLUG_BROKEN, SLUG_FIXED, type Sandbox } from "./support.ts";

const USAGE = {
  planner: { inputTokens: 1000, outputTokens: 100, costUsd: 0.01, turns: 3 },
  implementer: { inputTokens: 2000, outputTokens: 500, costUsd: 0.05, turns: 10 },
  reviewer: { inputTokens: 800, outputTokens: 50, costUsd: 0.02, turns: 2 },
};

/** The ticket's labels say how its work goes: "breaks", "stays-broken", "blocked". */
export function agentStandIn(): AgentBackend {
  const seen = new Set<string>();
  return {
    async run({ agent, input, workspace, runId }): ReturnType<AgentBackend["run"]> {
      const labels = (input.ticket as unknown as Ticket).labels;
      const usage = USAGE[agent.name as keyof typeof USAGE];
      const transcript = `${agent.name} worked on ${(input.ticket as unknown as Ticket).id}\n`;
      if (agent.name === "reviewer") {
        const block = labels.includes("blocked") && !seen.has(runId);
        seen.add(runId);
        return { output: { blocking: block ? ["The double space case has no test."] : [] }, usage, transcript };
      }
      if (agent.name === "implementer") {
        const first = (input.inputs as { [k: string]: unknown }).verify === undefined;
        const broken = labels.includes("stays-broken") || (labels.includes("breaks") && first);
        writeFileSync(join(workspace.dir, "slug.js"), broken ? SLUG_BROKEN : SLUG_FIXED);
      }
      return { output: { summary: "Collapse runs of spaces into one dash." }, usage, transcript };
    },
  };
}

export function forgeStandIn(): Deliverer & { delivered: Map<string, Delivery> } {
  const delivered = new Map<string, Delivery>();
  return {
    delivered,
    find: async ({ key }) => delivered.get(key) ?? null,
    async deliver({ key, ticket }) {
      const delivery = { url: `file:///forge/changes/${delivered.size + 1}`, branch: `conveyor/${ticket.id.toLowerCase()}` };
      delivered.set(key, delivery);
      return delivery;
    },
  };
}

export function library(box: Sandbox, options: { backends?: Backends; now?: () => number; otlpEndpoint?: string; warn?: (m: string) => void } = {}) {
  const store = new SqliteJournal(join(box.data, "journal.sqlite"), options.now);
  const engine = new Engine({
    store,
    dataDir: box.data,
    backends: options.backends ?? { agent: agentStandIn(), deliver: forgeStandIn() },
    ...(options.otlpEndpoint && { otlpEndpoint: options.otlpEndpoint }),
    ...(options.warn && { warn: options.warn }),
  });
  const create = async (project: string, ticket: Partial<Ticket> & { id: string }) => {
    const loaded = await loadDefinitions(box.factory);
    return engine.createRun({
      loaded, root: box.factory, project, ticket: { title: "Trim spaces from slugs", ...ticket } as Ticket,
    });
  };
  return { store, engine, create };
}
