// Helpers that write definitions as plain data. They never throw for a missing
// field: `validate` reports it, with the rest of the errors.
import type {
  AgentDef, Ask, Condition, Environment, FlowNode, Settle, GateCommand, Json, Limits, McpServer, Project, Schema, StepDef,
  VendorDelivery, Workflow,
} from "./types.ts";

interface StepOptions { timeout?: string; retries?: number; backoff?: string; revises?: string }

function compact<T>(value: T): T {
  return Object.fromEntries(Object.entries(value as object).filter(([, v]) => v !== undefined)) as T;
}

export const projectGates = { from: "project" } as const;

export function command(run: string, options: StepOptions & { network?: "open" } = {}): StepDef {
  return compact({ kind: "command" as const, run, ...options });
}

export function gate(gates: GateCommand[] | { from: "project" }, options: StepOptions & { record?: "baseline" } = {}): StepDef {
  return compact({ kind: "gate" as const, gates, ...options });
}

export function agent(definition: AgentDef, options: StepOptions & { in?: string[]; out?: Schema; pictures?: string; optional?: boolean; continues?: number; network?: "open" } = {}): StepDef {
  // The backend stops the agent at its minutes; the step's timeout is the backstop behind that.
  const timeout = options.timeout ?? (definition.limits?.minutes ? `${Math.ceil(definition.limits.minutes) + 1}m` : undefined);
  return compact({ kind: "agent" as const, agent: definition, ...options, in: options.in ?? [], timeout });
}

export function mcpTool(server: string, tool: string, options: StepOptions & { args?: { [k: string]: Json }; out?: Schema } = {}): StepDef {
  return compact({ kind: "mcp" as const, server, tool, ...options, args: options.args ?? {} });
}

export function human(question: string, options: StepOptions & { choices?: string[]; auto?: "unprotected" } = {}): StepDef {
  return compact({ kind: "human" as const, question, ...options, choices: options.choices ?? ["approve", "reject"] });
}

/** Looks at the change in a browser. A new version that does not start fails the step, which a loop sends to the fixer. */
export function browser(options: StepOptions & { in?: string[]; checks?: boolean; judge?: AgentDef } = {}): StepDef {
  return compact({ kind: "browser" as const, ...options, in: options.in ?? [] });
}

export function deliver(options: StepOptions & { in?: string[] } = {}): StepDef {
  return compact({ kind: "deliver" as const, ...options, in: options.in ?? [] });
}
export const openChangeRequest = deliver;

export function update(options: StepOptions = {}): StepDef {
  return compact({ kind: "update" as const, ...options });
}

/** Checks a site project's snapshot and page list before anything costs money. */
export function preflight(options: StepOptions = {}): StepDef {
  return compact({ kind: "preflight" as const, timeout: "2m", ...options });
}

/** Installs the site's locked dependencies and lists the updates offered, with the open network, after a site step. */
export function siteCheck(options: StepOptions = {}): StepDef {
  return compact({ kind: "site-check" as const, timeout: "30m", ...options });
}

/** Passes or fails a site update from its pending list, the compared capture and the judge's verdicts. */
export function siteVerdict(options: StepOptions = {}): StepDef {
  return compact({ kind: "site-verdict" as const, timeout: "1m", ...options });
}

/** Photographs every listed page of the site; with `compare`, names the pages that differ from that earlier capture. */
export function capture(options: StepOptions & { compare?: string } = {}): StepDef {
  return compact({ kind: "capture" as const, timeout: "30m", ...options });
}

/** Loads a site project's snapshot into the run and serves the site at http://localhost:8080. */
export function site(options: StepOptions = {}): StepDef {
  return compact({ kind: "site" as const, timeout: "30m", ...options });
}

/** Applies the pending WordPress core and plugin updates with the open network, after a site step. */
export function siteUpdate(options: StepOptions & { repair?: string } = {}): StepDef {
  return compact({ kind: "site-update" as const, timeout: "60m", ...options });
}

export function settle(options: Settle): FlowNode {
  return { settle: options };
}

export function loop(step: string, options: { onFail: string | string[]; max?: number; until?: Condition; asks?: Ask[]; giveUp?: Condition }): FlowNode {
  const onFail = typeof options.onFail === "string" ? [options.onFail] : [...options.onFail];
  return { loop: compact({ step, onFail, max: options.max, until: options.until, asks: options.asks, giveUp: options.giveUp }) };
}

export function branch(on: string, cases: { [value: string]: FlowNode[] }, options: { else?: FlowNode[] } = {}): FlowNode {
  return { branch: compact({ on, cases, else: options.else }) };
}

export function stop(state: "needs_person" | "failed" | "cancelled"): FlowNode {
  return { stop: state };
}

export function workflow(id: string, body: { title: string; steps: { [id: string]: StepDef }; flow: FlowNode[]; vendor?: VendorDelivery }): Workflow {
  return compact({ type: "workflow" as const, id, title: body.title, steps: body.steps, flow: body.flow, vendor: body.vendor });
}

/** Whether a workflow's change requests take `/convey revise` and the automatic catch-up: a vendor delivery takes neither. */
export function takesRevisions(flow: Workflow | undefined): boolean {
  return !flow?.vendor;
}

/** A workflow's human-readable name, or its slug when it has none. */
export function workflowTitle(w: Pick<Workflow, "id" | "title">): string {
  return (typeof w.title === "string" && w.title.trim()) || w.id;
}

export interface Changes {
  /** The variant's human-readable name; without one, it falls back to the slug. */
  title?: string;
  replace?: { [id: string]: StepDef };
  insert?: ({ id: string; step: StepDef } & ({ after: string } | { before: string }))[];
  remove?: string[];
  /** Kept from the base when left out. */
  vendor?: VendorDelivery;
}

/** Builds a variant of a workflow. Steps that keep their id compare across both in the metrics. */
export function extend(id: string, base: Workflow, changes: Changes): Workflow {
  const steps = { ...base.steps };
  let flow = structuredClone(base.flow);
  const need = (step: string) => {
    if (!(step in steps)) throw new Error(`extend ${id}: ${base.id} has no step "${step}"`);
  };
  for (const [step, def] of Object.entries(changes.replace ?? {})) {
    need(step);
    steps[step] = def;
  }
  for (const step of changes.remove ?? []) {
    need(step);
    delete steps[step];
    flow = rewrite(flow, (node) => {
      if (node === step) return [];
      if (typeof node === "object" && "loop" in node) {
        if (node.loop.step === step) return [];
        const onFail = node.loop.onFail.filter((s) => s !== step);
        if (onFail.length !== node.loop.onFail.length) {
          return onFail.length ? [{ loop: { ...node.loop, onFail } }] : [node.loop.step];
        }
      }
      return [node];
    });
  }
  for (const change of changes.insert ?? []) {
    if (change.id in steps) throw new Error(`extend ${id}: step id "${change.id}" is used twice`);
    const anchor = "after" in change ? change.after : change.before;
    need(anchor);
    steps[change.id] = change.step;
    let placed = false;
    flow = rewrite(flow, (node) => {
      const isAnchor = node === anchor || (typeof node === "object" && "loop" in node && node.loop.step === anchor);
      if (!isAnchor) return [node];
      placed = true;
      return "after" in change ? [node, change.id] : [change.id, node];
    });
    if (!placed) throw new Error(`extend ${id}: "${anchor}" is not a place in the flow of ${base.id}`);
  }
  return compact({ type: "workflow" as const, id, title: changes.title, steps, flow, vendor: changes.vendor ?? base.vendor });
}

function rewrite(flow: FlowNode[], change: (node: FlowNode) => FlowNode[]): FlowNode[] {
  return flow.flatMap((node) => {
    if (typeof node === "object" && "branch" in node) {
      const cases = Object.fromEntries(Object.entries(node.branch.cases).map(([v, arm]) => [v, rewrite(arm, change)]));
      const next = { ...node.branch, cases };
      if (next.else) next.else = rewrite(next.else, change);
      return change({ branch: next });
    }
    return change(node);
  });
}

export function defineAgent(
  name: string,
  spec: { model: string; prompt: { file: string; text?: string }; tools?: string[]; mcp?: string[]; limits?: Limits; atTurnLimit?: string; backend?: "claude-code" | "pi" },
): AgentDef {
  return compact({ type: "agent" as const, name, ...spec, tools: spec.tools ?? [], mcp: spec.mcp ?? [] });
}

/** A prompt file, relative to factory/agents/. The loader puts its text into the data. */
export function file(path: string): { file: string } {
  return { file: path };
}

export function project(id: string, spec: Omit<Project, "type" | "id">): Project {
  return compact({ type: "project" as const, id, ...spec });
}

export function environment(id: string, spec: Omit<Environment, "type" | "id">): Environment {
  return compact({ type: "environment" as const, id, ...spec });
}

export function mcpServer(name: string, spec: Omit<McpServer, "type" | "name">): McpServer {
  return compact({ type: "mcp" as const, name, ...spec });
}

/**
 * A workflow with the browser step added: after its `verify` loop, and again after its `review` loop, which may have
 * reworked the code. Each time, a new version that does not start goes to `fix` and the gates, up to 2 rounds, and then
 * to a person. `reads` are the steps whose output the browser step is given; `fix` is the fixer's step.
 * The gates after a browser fix run what `verify` runs, so they take its time limit.
 */
export function withBrowser(base: Workflow, id: string, options: { title: string; reads: string[]; fix: StepDef; checker?: StepDef; fixChecks?: StepDef; judge?: AgentDef }): Workflow {
  const again = (step: string, fix: string, recheck: string, checks = false): FlowNode =>
    loop(step, {
      onFail: [fix, recheck], max: 2, until: { field: `${step}.broken`, op: "eq", value: false },
      // A fix that changed no file leaves nothing for another round to find.
      ...(checks && { giveUp: { field: `${step}.stuck`, op: "eq" as const, value: true } }),
    });
  const recheck = { timeout: base.steps.verify?.timeout };
  const steps: { [id: string]: StepDef } = {
    ...base.steps,
    browse: browser({ in: options.reads, timeout: "25m" }),
    fixBrowse: options.fix,
    recheckBrowse: gate(projectGates, recheck),
    rebrowse: { ...browser({ in: [...options.reads, "browse"], timeout: "25m" }), revises: "browse" },
    fixRebrowse: options.fix,
    recheckRebrowse: gate(projectGates, recheck),
  };
  // Ticket checks: written once by a checker agent from the ticket, the approved points, the code and the pictures, never
  // from the implementer's notes; run after the first look, and again on what the review's rework left.
  const checked = options.checker && options.fixChecks;
  if (checked) {
    Object.assign(steps, {
      writeChecks: options.checker,
      checks: browser({ in: [...options.reads, "browse", "writeChecks?", "checks?"], checks: true, judge: options.judge, timeout: "40m" }),
      fixChecks: options.fixChecks,
      recheckChecks: gate(projectGates, recheck),
      rechecks: { ...browser({ in: [...options.reads, "browse", "writeChecks?", "checks?"], checks: true, judge: options.judge, timeout: "40m" }), revises: "checks" },
      fixRechecks: options.fixChecks,
      recheckRechecks: gate(projectGates, recheck),
    });
  }
  const loops = (node: FlowNode, step: string) => typeof node === "object" && "loop" in node && node.loop.step === step;
  return workflow(id, {
    title: options.title,
    vendor: base.vendor,
    steps,
    flow: base.flow.flatMap((node): FlowNode[] =>
      loops(node, "verify") ? [node, again("browse", "fixBrowse", "recheckBrowse"), ...(checked ? [branch("browse.outcome", { verified: ["writeChecks", again("checks", "fixChecks", "recheckChecks", true)] }, { else: [] })] : [])]
        : loops(node, "review") ? [node, again("rebrowse", "fixRebrowse", "recheckRebrowse"), ...(checked ? [branch("browse.outcome", { verified: [again("rechecks", "fixRechecks", "recheckRechecks", true)] }, { else: [] })] : [])] : [node]),
  });
}
