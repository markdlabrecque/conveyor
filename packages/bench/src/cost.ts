// The most agent minutes a bench run could take, from the agents' own limits and how often the
// workflow's flow can run each agent step. It is a ceiling, not a forecast.
import { mostVisits, type Definitions, type Workflow } from "@conveyor/kernel";
import type { BenchCase } from "./cases.ts";

export interface AgentCost { step: string; agent: string; model: string; runs: number; minutes: number }

/** The most agent minutes one ticket can take in this workflow. */
export function ticketCeiling(workflow: Workflow): { minutes: number; agents: AgentCost[] } {
  const counts = mostVisits(workflow);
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
