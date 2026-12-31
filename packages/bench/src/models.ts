// A bench variant is a definitions commit plus the models swapped in for some agents. The swap is made on the loaded
// definitions, so no commit is needed to try another model for one role.
import { createHash } from "node:crypto";
import { DIAGNOSER, MODEL_ID, shortVersion, type AgentDef, type Definitions, type Workflow } from "@conveyor/kernel";

/** Agent name to the full model id that replaces its defined model. */
export type ModelOverrides = { [role: string]: string };

/**
 * The agents of every workflow, shared or a project's own, and the browser steps' judges; not the diagnoser, which no
 * trial asks, nor an agent only a vendor workflow (a site's security update) uses, which no bench case reaches.
 */
function agentsOf(definitions: Definitions): AgentDef[] {
  const workflows: Workflow[] = [...Object.values(definitions.workflows), ...Object.values(definitions.projectWorkflows ?? {}).flatMap((w) => Object.values(w))];
  const stepAgents = (w: Workflow) => Object.values(w.steps).flatMap((step) =>
    step.kind === "agent" ? [step.agent] : step.kind === "browser" && step.judge ? [step.judge] : []);
  const code = new Set(workflows.filter((w) => !w.vendor).flatMap(stepAgents).map((a) => a.name));
  const vendorOnly = new Set(workflows.filter((w) => w.vendor).flatMap(stepAgents).map((a) => a.name).filter((n) => !code.has(n)));
  const found = Object.values(definitions.agents).filter((a) => a.name !== DIAGNOSER);
  for (const w of workflows) found.push(...stepAgents(w));
  return found.filter((a) => !vendorOnly.has(a.name));
}

export function rolesOf(definitions: Definitions): string[] {
  return [...new Set(agentsOf(definitions).map((a) => a.name))].sort();
}

/** `role=model`, as `--model` gives it. */
export function parseModelFlags(flags: string[]): ModelOverrides {
  const out: ModelOverrides = {};
  for (const flag of flags) {
    const at = flag.indexOf("=");
    const role = flag.slice(0, at).trim();
    const model = flag.slice(at + 1).trim();
    if (at < 1 || !model) throw new Error(`--model takes <role>=<model>, not "${flag}"`);
    if (Object.hasOwn(out, role) && out[role] !== model) throw new Error(`--model names role "${role}" twice, with different models`);
    out[role] = model;
  }
  return out;
}

/** Definitions with each named role's model replaced; a role no agent has or a model that is not a full id is refused. */
export function withModels(definitions: Definitions, overrides: ModelOverrides): Definitions {
  const roles = Object.keys(overrides);
  if (!roles.length) return definitions;
  const copy = structuredClone(definitions);
  const known = rolesOf(copy);
  const unknown = roles.filter((r) => !known.includes(r));
  if (unknown.length) throw new Error(`no agent named ${unknown.join(", ")}; the roles are ${known.join(", ")}`);
  for (const [role, model] of Object.entries(overrides)) {
    if (!MODEL_ID.test(model)) throw new Error(`--model ${role}=${model}: "${model}" is not a full model id`);
  }
  for (const agent of agentsOf(copy)) if (Object.hasOwn(overrides, agent.name)) agent.model = overrides[agent.name]!;
  return copy;
}

/** The folder name and label of a variant: the commit alone, or the commit and its swaps in role order. */
export function variantKey(commit: string, overrides: ModelOverrides): string {
  return [commit, ...Object.keys(overrides).sort().map((r) => `${r}=${overrides[r]}`)].join("+");
}

/** A file or folder name for a variant's scratch files: two variants of one commit never share one. */
export function variantSlug(commit: string, overrides: ModelOverrides): string {
  const swaps = variantKey("", overrides);
  return swaps ? `${shortVersion(commit)}-${createHash("sha256").update(swaps).digest("hex").slice(0, 8)}` : shortVersion(commit);
}
