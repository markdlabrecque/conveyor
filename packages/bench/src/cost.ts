// The most agent minutes a bench run could take, from the agents' own limits and how often the
// workflow's flow can run each agent step. It is a ceiling, not a forecast.
import type { Definitions, FlowNode, Workflow } from "@conveyor/kernel";
import type { BenchCase } from "./cases.ts";

type Counts = Map<string, number>;

function add(into: Counts, from: Counts, by = 1): void {
  for (const [step, n] of from) into.set(step, (into.get(step) ?? 0) + n * by);
}

/** How often each step can run at most: a loop's step runs once more than its rounds, and a branch counts its largest arm. */
function executions(flow: FlowNode[]): Counts {
  const total: Counts = new Map();
  for (const node of flow) {
    if (typeof node === "string") add(total, new Map([[node, 1]]));
    else if ("settle" in node) {
      const { update, check, fix, review, max } = node.settle;
      add(total, new Map([[update, 1], [check, 1 + max], [fix, max], [review, max]]));
    } else if ("loop" in node) {
      const { step, onFail, max = 1 } = node.loop;
      add(total, new Map([[step, 1 + max], ...onFail.map((s) => [s, max] as const)]));
    } else if ("branch" in node) {
      const arms = [...Object.values(node.branch.cases), ...(node.branch.else ? [node.branch.else] : [])].map(executions);
      const widest: Counts = new Map();
      for (const arm of arms) for (const [step, n] of arm) widest.set(step, Math.max(widest.get(step) ?? 0, n));
      add(total, widest);
    }
  }
  return total;
}

export interface AgentCost { step: string; agent: string; model: string; runs: number; minutes: number }

/** The most agent minutes one ticket can take in this workflow. */
export function ticketCeiling(workflow: Workflow): { minutes: number; agents: AgentCost[] } {
  const counts = executions(workflow.flow);
  const agents: AgentCost[] = [];
  for (const [step, def] of Object.entries(workflow.steps)) {
    const agent = def.kind === "agent" ? def.agent : def.kind === "browser" ? def.judge : undefined;
    if (!agent) continue;
    const runs = counts.get(step) ?? 0;
    // Tries that go on from one another each have their own minutes.
    const tries = 1 + (def.kind === "agent" ? def.continues ?? 0 : 0);
    agents.push({ step, agent: agent.name, model: agent.model, runs, minutes: runs * tries * (agent.limits?.minutes ?? 0) });
  }
  return { minutes: agents.reduce((s, a) => s + a.minutes, 0), agents };
}

export interface Ceiling { tickets: number; minutes: number; perCase: { id: string; minutes: number }[] }

/** A case's workflow: a shared one, else one project's own, with that project's id. */
export function caseWorkflow(definitions: Definitions, id: string): { workflow: Workflow; owner?: string } | undefined {
  if (Object.hasOwn(definitions.workflows, id)) return { workflow: definitions.workflows[id]! };
  for (const [owner, own] of Object.entries(definitions.projectWorkflows ?? {})) if (Object.hasOwn(own, id)) return { workflow: own[id]!, owner };
  return undefined;
}

export function ceiling(definitions: Definitions, cases: BenchCase[], trials: number): Ceiling {
  const perCase = cases.map((c) => {
    const workflow = caseWorkflow(definitions, c.workflow)?.workflow;
    if (!workflow) throw new Error(`case ${c.id}: workflow "${c.workflow}" does not exist at these definitions`);
    return { id: c.id, ...ticketCeiling(workflow) };
  });
  return {
    tickets: cases.length * trials,
    minutes: perCase.reduce((s, c) => s + c.minutes * trials, 0),
    perCase: perCase.map((c) => ({ id: c.id, minutes: c.minutes })),
  };
}
