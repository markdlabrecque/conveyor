// What a step is given. Replay rebuilds it from recorded outputs and compares.
import { allowedPaths } from "./rules.ts";
import { lookup, render, stepReferences, templatePaths } from "./refs.ts";
import type { Json, Project, StepRecord, Ticket, Workflow } from "./types.ts";

export function stepInput(flow: Workflow, project: Project, ticket: Ticket, history: readonly StepRecord[], id: string, diff?: string): { [k: string]: Json } {
  const step = flow.steps[id]!;
  const outputs: { [k: string]: Json } = {};
  for (const record of history) {
    outputs[record.step] = record.output;
    const revised = flow.steps[record.step]?.revises;
    if (revised) outputs[revised] = record.output;
  }
  // The run's patch so far: it comes from the workspace, so the caller reads it.
  const source = { ...outputs, ticket: ticket as unknown as Json, ...(diff !== undefined && { diff }) };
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
    // Only a person's approval can allow a protected path: the ticket and the agents' words cannot.
    if (step.record !== "baseline") input.rules = ruleInput(flow, project, history);
    if (baseline && step.record !== "baseline") {
      const output = baseline.output as { failures?: Json; tests?: Json };
      input.baselineFailures = output.failures ?? [];
      // Test names and results only: they do not change from one run of a tree to the next.
      if (output.tests) input.baselineTests = output.tests;
    }
  }
  if (step.kind === "agent" || step.kind === "deliver") {
    input.ticket = source.ticket;
    input.inputs = Object.fromEntries(stepReferences(step).map((path) => [path, lookup(source, path) ?? null]));
  }
  if (step.kind === "deliver") {
    input.rules = ruleInput(flow, project, history);
    // The last word of every gate, so that the delivery reports the tree it ships.
    const checks: { [step: string]: Json } = {};
    for (const record of history) {
      if (flow.steps[record.step]?.kind !== "gate" || !record.output) continue;
      const out = record.output as { results: { name: string; exitCode: number }[]; preexisting: string[] } & { [k: string]: Json };
      checks[record.step] = {
        results: out.results.map(({ name, exitCode }) => ({ name, exitCode })), preexisting: out.preexisting,
        // What a person is told about the tests: all of it names and counts, none of it timings.
        unchecked: out.unchecked ?? [], unstable: out.unstable ?? [], removed: out.removed ?? [], newlySkipped: out.newlySkipped ?? [],
        preexistingTests: out.preexistingTests ?? [],
      };
    }
    input.checks = checks;
  }
  // A command that names the ticket is filled in; one that does not is run as written, and its input is as it was.
  if (step.kind === "command" && templatePaths(step.run).length) input.command = render(step.run, source);
  if (step.kind === "mcp") input.args = render(step.args, source);
  if (step.kind === "human") input.question = render(step.question, source);
  return input;
}

function ruleInput(flow: Workflow, project: Project, history: readonly StepRecord[]): Json {
  const comments = history.flatMap((r) => {
    const output = r.output as { choice?: Json; comment?: Json } | null;
    return flow.steps[r.step]?.kind === "human" && output?.choice === "approve" && typeof output.comment === "string" ? [output.comment] : [];
  });
  return { settings: (project.rules ?? {}) as unknown as Json, allowed: allowedPaths(comments) };
}
