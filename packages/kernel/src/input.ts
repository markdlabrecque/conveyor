// What a step is given. Replay rebuilds it from recorded outputs and compares.
import { browsingText } from "./browse.ts";
import { allowedPaths, changeLimits, protectedFiles, type ChangeLimits } from "./rules.ts";
import { lookup, render, stepReferences, templatePaths } from "./refs.ts";
import type { Ask, FlowNode, Json, Project, RuleSettings, StepDef, StepRecord, Ticket, Workflow } from "./types.ts";

/** The limit a step is told: an agent that can say the work is too big for it, in a project that blocks a larger change. */
export function limitsTold(step: StepDef, project: Project): ChangeLimits | null {
  return step.kind === "agent" && (step.out?.properties as { too_big?: Json } | undefined)?.too_big ? changeLimits(project.rules ?? {}) : null;
}

/** `diff` and `size` are read from the workspace by the caller: the run's patch, and what a revised change request holds. */
export function stepInput(flow: Workflow, project: Project, ticket: Ticket, history: readonly StepRecord[], id: string, diff?: string, size?: Json): { [k: string]: Json } {
  const step = flow.steps[id]!;
  const outputs: { [k: string]: Json } = {};
  for (const record of history) {
    // A step that may fail hands on nothing when it does, not even a result that was not fit.
    const output = record.status === "error" && flow.steps[record.step]?.optional ? null : record.output;
    outputs[record.step] = output;
    const revised = flow.steps[record.step]?.revises;
    if (revised) outputs[revised] = output;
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
  if (step.kind === "browser") input.inputs = Object.fromEntries(stepReferences(step).map((path) => [path, lookup(source, path) ?? null]));
  if (step.kind === "agent" || step.kind === "deliver") {
    input.ticket = source.ticket;
    // Which protected files a person has allowed, so that an agent is told in plain words what that does and does not mean.
    const allowed = (ruleInput(flow, project, history) as { allowed: string[] }).allowed;
    if (step.kind === "agent" && allowed.length) input.allowedProtected = allowed;
    // Told before the work, so that it is not first found after the money is spent.
    const limits = limitsTold(step, project);
    if (limits) input.changeLimits = limits as unknown as Json;
    if (limits && size !== undefined) input.changeSize = size;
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
  if (step.kind === "human") {
    // The plan's files that are protected paths, found by code with the rules' own matcher: a question may show them.
    const files = (outputs.plan as { files?: string[] } | null | undefined)?.files;
    const found = protectedFiles((project.rules ?? {}) as RuleSettings, Array.isArray(files) ? files : []);
    input.question = render(step.question, { ...source, protected: { files: found.length ? found.join(", ") : "none" }, browsing: { text: browsingText(project, outputs.plan) } });
  }
  return input;
}

function ruleInput(flow: Workflow, project: Project, history: readonly StepRecord[]): Json {
  const comments = history.flatMap((r) => {
    const output = r.output as { choice?: Json; comment?: Json } | null;
    return flow.steps[r.step]?.kind === "human" && output?.choice === "approve" && typeof output.comment === "string" ? [output.comment] : [];
  });
  // A person's yes to a protected file the plan did not list allows exactly the files that were asked about.
  const asks = asksOf(flow.flow);
  const asked = history.flatMap((r, i) => {
    const ask = asks.find((a) => a.step === r.step);
    if (!ask || (r.output as { choice?: Json } | null)?.choice !== "approve") return [];
    const gate = history.slice(0, i).findLast((h) => h.step === ask.gate)?.output as { askProtected?: string[] } | null;
    return gate?.askProtected ?? [];
  });
  return { settings: (project.rules ?? {}) as unknown as Json, allowed: [...allowedPaths(comments), ...asked] };
}

function asksOf(nodes: FlowNode[]): Ask[] {
  return nodes.flatMap((node) => {
    if (typeof node === "string" || "stop" in node) return [];
    if ("loop" in node) return node.loop.asks ?? [];
    return [...Object.values(node.branch.cases), ...(node.branch.else ? [node.branch.else] : [])].flatMap(asksOf);
  });
}
