// The metrics, the README and the committed definitions.
import { readFile } from "node:fs/promises";
import {
  bothNames, byEitherName,
  compare, DEFAULT_LIMITS, factoryVersion, formatMetric, isVersionId, loadDefinitions, parseSince, shortVersion, stats, workflowOf, workflowsOf, workflowTitle,
  type Definitions, type Group, type Workflow,
} from "@conveyor/kernel";
import { brief } from "./page.ts";
import { chatSpending } from "./runs.ts";
import type { Source } from "./source.ts";

const heading = (group: { [key: string]: string }) => Object.entries(group).map(([k, v]) => `${k}=${k === "commit" ? shortVersion(v) : v}`).join(" ") || "all runs";

export interface MetricArgs { by?: Group[]; since?: string; project?: string; workflow?: string; run?: string; compare?: [string, string] }

export async function metrics(source: Source, args: MetricArgs): Promise<string> {
  const filter = {
    ...(args.since && { since: parseSince(args.since) }),
    ...(args.project && { project: args.project }),
    ...(args.workflow && { workflow: args.workflow }),
    ...(args.run && { run: args.run }),
  };
  const lines: string[] = [];
  if (args.compare) {
    const result = await compare(source.store, args.compare[0], args.compare[1], args.by, filter, { root: source.root, data: source.dataDir });
    lines.push(`Metrics as convey stats --compare gives them. A = ${shortVersion(result.a)}, B = ${shortVersion(result.b)}. costUsd, tokens and times are means per run or step execution, never totals.`);
    if (result.files) lines.push(`Files that differ between A and B: ${result.files.join(", ") || "none"}.`);
    const since = filter.since ?? -Infinity;
    const tickets = (commit: string) => source.store.runs().then((runs) => new Set(runs
      .filter((r) => (r.definitions ?? "unpinned") === commit && r.createdAt >= since && (!filter.run || r.runId === filter.run)
        && (!filter.project || bothNames(filter.project).includes(r.project)) && (!filter.workflow || r.workflow === filter.workflow))
      .map((r) => `${r.project} ${r.ticket}`)));
    const [a, b] = [await tickets(result.a), await tickets(result.b)];
    if (![...a].some((t) => b.has(t))) lines.push("Warning: the two versions share no ticket, so a difference between them says nothing about the versions.");
    for (const [title, rows] of [["runs", result.runs], ["steps", result.steps]] as const) {
      lines.push("", `${title} (A, then B)`);
      for (const row of rows) {
        lines.push(`  ${heading(row.group)}`);
        const [first, second] = [row.a, row.b] as unknown as (Record<string, number | null> | null)[];
        for (const name of Object.keys((first ?? second)!)) lines.push(`    ${name}: ${formatMetric(name, first?.[name] ?? null)} | ${formatMetric(name, second?.[name] ?? null)}`);
      }
    }
  } else {
    const result = await stats(source.store, args.by, filter);
    lines.push("Metrics as convey stats gives them; money is list price.", "costUsd, tokens and times are the mean per run, or per execution of a step, never a total.", `spent by every run in the last 24 hours: $${result.spentLast24hUsd.toFixed(4)}`);
    for (const [title, rows] of [["runs", result.runs], ["steps", result.steps]] as const) {
      lines.push("", title);
      if (!rows.length) lines.push("  none match");
      for (const row of rows) {
        lines.push(`  ${heading(row.group)}`);
        for (const [name, value] of Object.entries(row.metrics)) lines.push(`    ${name}: ${formatMetric(name, value)}`);
      }
    }
  }
  return lines.join("\n");
}

// The README of the Conveyor that is running, not of a factory repository elsewhere.
const README = new URL("../../../README.md", import.meta.url);

export async function guide({ section }: { section?: string }): Promise<string> {
  const sections = (await readFile(README, "utf8")).split(/^(?=## )/m).map((text, i) => ({
    title: i ? text.slice(3, text.indexOf("\n")).trim() : "Introduction", text: text.trim(),
  }));
  const list = sections.map((s) => `- ${s.title} (${s.text.length} characters)`).join("\n");
  if (!section) return `Sections of Conveyor's guide; call guide with section to read one.\n${list}`;
  const wanted = section.toLowerCase();
  const found = sections.find((s) => s.title.toLowerCase() === wanted) ?? sections.find((s) => s.title.toLowerCase().includes(wanted));
  return found ? found.text : `No section "${brief(section, 100)}". The sections are:\n${list}`;
}

const cache = new Map<string, Definitions>();

/** The definitions of the factory's last commit, or of a plain folder as it is now; never of a version a caller names. */
async function committed(root: string, data: string, given?: Source["definitions"]): Promise<{ definitions: Definitions; commit: string }> {
  if (given) {
    const loaded = await given();
    return { definitions: loaded.definitions, commit: loaded.commit ?? "" };
  }
  const head = await factoryVersion(root);
  const key = `${root} ${head}`;
  let definitions = cache.get(key);
  if (!definitions) cache.set(key, definitions = (await loadDefinitions(root, { commit: head, data })).definitions);
  return { definitions, commit: head };
}

const sorted = <T>(table: { [id: string]: T }) => Object.entries(table).sort(([a], [b]) => (a < b ? -1 : 1)).map(([, v]) => v);
const stepsOf = (workflow: Workflow) => Object.entries(workflow.steps)
  .map(([id, step]) => `${id} (${step.kind}${step.kind === "agent" ? ` ${step.agent.name}` : ""}${step.timeout ? `, ${step.timeout}` : ""})`).join(", ");

export async function settings(source: Source, { project }: { project?: string }): Promise<string> {
  const { definitions, commit } = await committed(source.root, source.dataDir, source.definitions);
  const projects = sorted(definitions.projects);
  const found = project ? byEitherName(definitions.projects, project) : undefined;
  if (project && !found) {
    throw new Error(`no project "${brief(project, 100)}"; there are ${projects.map((p) => p.id).join(", ")}`);
  }
  const chosen = found ? [found] : projects;
  const workflows = project ? workflowsOf(chosen[0]!) : Object.keys(definitions.workflows).sort();
  const agents = sorted(definitions.agents);
  const chat = await source.chat?.();
  const lines = [
    `${isVersionId(commit) ? `Settings of the plain factory folder as it is now, version ${shortVersion(commit)}` : `Settings committed at ${shortVersion(commit)}`}.${source.dailyCapUsd === undefined ? "" : ` Daily cap of the runs: $${source.dailyCapUsd}.`}${project ? "" : " Call settings with project for one project's gate commands."}`,
    ...definitions.loadErrors.map((e) => `load error: ${brief(e, 300)}`),
    ...(chat ? ["", "chat (the Ask panel)", `model ${chat.model}, at most ${chat.turns} turns, $${chat.usd} and ${chat.minutes} minutes a question`, chatSpending(chat)] : []),
    "", "projects",
  ];
  for (const p of chosen) {
    const tracker = p.tracker as { kind: string; repository?: string; path?: string } | undefined;
    lines.push(`${p.id}${p.paused ? " (paused)" : ""}: workflow ${p.workflow}, branch ${p.branch ?? "default"}, environment ${p.environment}, workflows: ${workflowsOf(p).join(", ")}, tracker ${tracker ? `${tracker.kind} ${tracker.repository ?? tracker.path}` : "none"}`);
    if (p.labels) lines.push(`  labels that pick another workflow: ${Object.entries(p.labels).map(([l, w]) => `${l} -> ${w}`).join(", ")}`);
    lines.push(`  plan approval: ${p.approval ?? "command"}, approvers: ${p.approvers?.join(", ") || "none (only the CLI and MCP answer)"}, dependencies: ${p.dependencies ?? "fetch-only"}, browser step: ${p.browser ? "yes" : "no"}`);
    lines.push(project ? "  gates:" : `  gates: ${p.gates?.map((g) => g.name).join(", ") || "none"}`);
    if (project) for (const gate of p.gates ?? []) lines.push(`    ${gate.name}: ${gate.run}`);
    if (p.rules) lines.push(`  change rules: ${JSON.stringify(p.rules)}`);
    const limits = byEitherName(definitions.environments, p.environment)?.limits;
    if (limits) lines.push(`  container limits: ${JSON.stringify(limits)}`);
  }
  lines.push("", `change rules block by default; default limits: ${JSON.stringify(DEFAULT_LIMITS)}`, "", "agents");
  for (const a of agents) {
    lines.push(`${a.name}: ${a.model}, ${a.limits ? `at most ${a.limits.turns} turns, ${a.limits.minutes} minutes` : "no limits of its own"}, tools ${a.tools.join(", ") || "none"}`);
  }
  lines.push("", "workflows");
  for (const id of workflows) {
    const workflow = project ? workflowOf(definitions, project, id) : definitions.workflows[id];
    if (workflow) lines.push(`${id} (${workflowTitle(workflow)}): ${stepsOf(workflow)}`);
  }
  return lines.join("\n");
}
