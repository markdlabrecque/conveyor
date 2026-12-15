// What a step is given. Replay rebuilds it from recorded outputs and compares.
import { lookup, render, stepReferences } from "./refs.ts";
import type { Json, Project, StepRecord, Ticket, Workflow } from "./types.ts";

export function stepInput(flow: Workflow, project: Project, ticket: Ticket, history: readonly StepRecord[], id: string): { [k: string]: Json } {
  const step = flow.steps[id]!;
  const outputs: { [k: string]: Json } = {};
  for (const record of history) outputs[record.step] = record.output;
  const source = { ...outputs, ticket: ticket as unknown as Json };
  const input: { [k: string]: Json } = { definition: step as unknown as Json };

  if (step.kind === "gate") {
    const gates = Array.isArray(step.gates) ? step.gates : project.gates;
    input.gates = gates as unknown as Json;
    const baseline = history.findLast((r) => {
      const def = flow.steps[r.step];
      return def?.kind === "gate" && def.record === "baseline";
    });
    // Only which gates failed: their output text holds timings, which would make
    // two runs of one tree look different.
    if (baseline && step.record !== "baseline") {
      input.baselineFailures = (baseline.output as { failures?: Json }).failures ?? [];
    }
  }
  if (step.kind === "agent" || step.kind === "deliver") {
    input.ticket = source.ticket;
    input.inputs = Object.fromEntries(stepReferences(step).map((path) => [path, lookup(source, path) ?? null]));
  }
  if (step.kind === "mcp") input.args = render(step.args, source);
  if (step.kind === "human") input.question = render(step.question, source);
  return input;
}
