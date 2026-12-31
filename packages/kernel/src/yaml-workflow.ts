// Workflows written as YAML: data only, no code runs. Each document is built through the helpers of define.ts, so it
// becomes the same plain data, with the same defaults, as the TypeScript that says the same. See docs/workflows-yaml.md.
import { parseAllDocuments } from "yaml";
import {
  agent, branch, browser, capture, command, defineAgent, deliver, extend, gate, human, loop, mcpTool, preflight, projectGates, site, siteCheck, siteUpdate, siteVerdict, update, withBrowser, workflow,
} from "./define.ts";
import type { AgentDef, FlowNode, StepDef, VendorDelivery, Workflow } from "./types.ts";

export interface YamlContext {
  /** The agents a step may name: factory/agents/ and the agents of the workflows loaded before. */
  agents: { [name: string]: AgentDef };
  /** The workflow an `extends` names. */
  workflow(id: string): Workflow | undefined;
}

type Fields = { [key: string]: any };
const COMMON = ["timeout", "retries", "backoff", "revises", "optional"];
const KINDS: { [kind: string]: string[] } = {
  command: ["run", "network"], gate: ["gates", "record"], agent: ["agent", "in", "out", "continues", "pictures", "network"], mcp: ["server", "tool", "args", "out"],
  human: ["question", "choices", "auto"], deliver: ["in"], update: [], preflight: [], site: [], "site-update": ["repair"], "site-check": [], "site-verdict": [], capture: ["compare"], browser: ["in", "checks", "judge"],
};
const AGENT = ["name", "model", "prompt", "tools", "mcp", "limits", "atTurnLimit", "backend"];
const TOP = ["type", "id", "title", "steps", "flow", "extends", "browser", "replace", "insert", "remove", "vendor"];

const isMap = (value: unknown): value is Fields => typeof value === "object" && value !== null && !Array.isArray(value);

function only(value: unknown, keys: string[], what: string): Fields {
  if (!isMap(value)) throw new Error(`${what} must be a mapping`);
  for (const key of Object.keys(value)) if (!keys.includes(key)) throw new Error(`${what}: unknown key "${key}"`);
  return value;
}

function list(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${what} must be a list`);
  return value;
}

/** The documents of a YAML file, as data. Several are separated by `---`. */
export function yamlDocuments(text: string): unknown[] {
  const docs = parseAllDocuments(text, { uniqueKeys: true, prettyErrors: true, schema: "core", merge: false });
  return docs.map((doc, i) => {
    const error = doc.errors[0];
    if (error) throw new Error(`${docs.length > 1 ? `document ${i + 1}: ` : ""}${error.message}`);
    return doc.toJS({ maxAliasCount: 100 });
  });
}

function agentOf(value: unknown, what: string, ctx: YamlContext): AgentDef {
  if (typeof value === "string") {
    const known = ctx.agents[value];
    if (!known) throw new Error(`${what}: agent "${value}" is not defined`);
    // A copy, which the loader's prompt pass fills by itself.
    return structuredClone(known);
  }
  const { name, ...spec } = only(value, AGENT, `${what}: agent`);
  return defineAgent(name, spec as Parameters<typeof defineAgent>[1]);
}

function step(id: string, value: unknown, ctx: YamlContext): StepDef {
  const what = `step "${id}"`;
  const kind = isMap(value) ? value.kind : undefined;
  if (typeof kind !== "string" || !Object.hasOwn(KINDS, kind)) throw new Error(`${what}: unknown kind ${JSON.stringify(kind)}`);
  const { kind: _, ...o } = only(value, ["kind", ...COMMON, ...KINDS[kind]!], what);
  const { run, gates, agent: named, server, tool, question, judge, ...rest } = o;
  switch (kind) {
    case "command": return command(run, rest);
    case "gate": return gate(gates === "project" ? projectGates : gates, rest);
    case "agent": return agent(agentOf(named, what, ctx), rest);
    case "mcp": return mcpTool(server, tool, rest);
    case "human": return human(question, rest);
    case "deliver": return deliver(rest);
    case "update": return update(rest);
    case "preflight": return preflight(rest);
    case "site": return site(rest);
    case "site-update": return siteUpdate(rest);
    case "site-check": return siteCheck(rest);
    case "site-verdict": return siteVerdict(rest);
    case "capture": return capture(rest);
    default: return browser({ ...rest, judge: judge === undefined ? undefined : agentOf(judge, what, ctx) });
  }
}

function steps(value: unknown, what: string, ctx: YamlContext): { [id: string]: StepDef } {
  if (!isMap(value)) throw new Error(`${what} must be a mapping`);
  return Object.fromEntries(Object.entries(value).map(([id, s]) => [id, step(id, s, ctx)]));
}

function nodes(value: unknown, where: string): FlowNode[] {
  return list(value, where).map((n, i) => node(n, `${where}[${i}]`));
}

function node(value: unknown, where: string): FlowNode {
  if (typeof value === "string") return value;
  const [key] = isMap(value) && Object.keys(value).length === 1 ? Object.keys(value) : [];
  const body = key === undefined ? undefined : (value as Fields)[key];
  if (key === "branch") {
    const { on, cases, else: otherwise } = only(body, ["on", "cases", "else"], `${where}: branch`);
    if (!isMap(cases)) throw new Error(`${where}: branch cases must be a mapping`);
    const arms = Object.fromEntries(Object.entries(cases).map(([v, arm]) => [v, nodes(arm, `${where}: case "${v}"`)]));
    return branch(on, arms, { else: otherwise === undefined ? undefined : nodes(otherwise, `${where}: else`) });
  }
  if (key === "loop") {
    const { step: looped, ...options } = only(body, ["step", "onFail", "max", "until", "asks", "giveUp"], `${where}: loop`);
    if (typeof options.onFail !== "string" && !Array.isArray(options.onFail)) throw new Error(`${where}: loop needs onFail, a step or a list`);
    return loop(looped, options as Parameters<typeof loop>[1]);
  }
  if (key === "settle") return { settle: only(body, ["update", "check", "fix", "review", "until", "max"], `${where}: settle`) as never };
  if (key === "stop") return { stop: body };
  throw new Error(`${where}: not a flow node (a step id, branch, loop, settle or stop)`);
}

/** Builds one YAML document into a workflow. */
export function yamlWorkflow(doc: unknown, ctx: YamlContext): Workflow {
  const d = only(doc, TOP, "a workflow");
  if (d.type !== undefined && d.type !== "workflow") throw new Error(`type must be "workflow", not ${JSON.stringify(d.type)}`);
  if (typeof d.id !== "string" || typeof d.title !== "string") throw new Error("a workflow needs an id and a title");
  const vendor = d.vendor === undefined ? undefined : only(d.vendor, ["result", "risk"], "vendor") as VendorDelivery;
  if (d.extends === undefined) {
    for (const key of ["browser", "replace", "insert", "remove"]) if (d[key] !== undefined) throw new Error(`workflow "${d.id}": "${key}" needs "extends"`);
    return workflow(d.id, { title: d.title, steps: steps(d.steps, "steps", ctx), flow: nodes(d.flow, "flow"), vendor });
  }
  if (d.steps !== undefined || d.flow !== undefined) throw new Error(`workflow "${d.id}": has either "extends" or "steps" and "flow", not both`);
  let base = ctx.workflow(d.extends);
  if (!base) throw new Error(`workflow "${d.id}" extends unknown workflow "${d.extends}"`);
  if (d.browser !== undefined) {
    const b = only(d.browser, ["reads", "fix", "checker", "fixChecks", "judge"], "browser");
    const optional = (id: string) => b[id] === undefined ? undefined : step(id, b[id], ctx);
    base = withBrowser(base, d.id, {
      title: d.title, reads: b.reads, fix: step("fix", b.fix, ctx), checker: optional("checker"), fixChecks: optional("fixChecks"),
      judge: b.judge === undefined ? undefined : agentOf(b.judge, "browser", ctx),
    });
  }
  const insert = d.insert === undefined ? undefined : list(d.insert, "insert").map((i) => {
    const { id, step: s, ...anchor } = only(i, ["id", "step", "after", "before"], "insert");
    return { id, step: step(id, s, ctx), ...anchor } as { id: string; step: StepDef; after: string };
  });
  return extend(d.id, base, { title: d.title, replace: d.replace === undefined ? undefined : steps(d.replace, "replace", ctx), insert, remove: d.remove, vendor });
}
